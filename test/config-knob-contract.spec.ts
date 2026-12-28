import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { configFrom } from '../src/pi/extension.ts'

/**
 * The domains `config.example.env` promises in its comments (`0 disables`, `default 20`), asked of the parser that
 * reads each knob: a documented `0` that throws is the pi-superagent#192 outage, not a red test (docs/design-capacity-liveness.md).
 */

const ROOT = join(import.meta.dirname, '..')
const EXAMPLE = join(ROOT, 'config.example.env')
const SCRIPT = join(ROOT, 'scripts', 'superagent')

/** The least environment that makes `configFrom` read knobs at all: a router with a state directory. */
const base: Record<string, string> = { PI_SUPERAGENT_ROLE: 'router', PI_SUPERAGENT_STATE: '/state' }

interface Knob {
  key: string
  /** The value the example line shows. The file's own header: "Each commented-out line shows a setting's default." */
  value: string
  comment: string
  line: number
}

/** A knob's promises are the run of `#` lines directly over its line; a blank line closes the block. */
function readKnobs(file: string): Knob[] {
  const knobs: Knob[] = []
  let block: string[] = []
  readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
    const declaration = line.match(/^\s*#?\s*(PI_SUPERAGENT_[A-Z0-9_]+)\s*=\s*(.*)$/)
    if (declaration) {
      const key = declaration[1]!, rest = declaration[2] ?? ''
      const note = rest.match(/#\s*(.*)$/)
      knobs.push({
        key,
        value: rest.replace(/\s*#.*$/, '').trim(),
        comment: [...block, note ? note[1]! : ''].join(' ').trim(),
        line: i + 1,
      })
      block = []
      return
    }
    if (/^\s*#/.test(line)) { block.push(line.replace(/^\s*#\s?/, '')); return }
    if (!line.trim()) block = []
  })
  return knobs
}

/** A clause giving `0` a meaning of its own puts `0` in the domain; prose about "0 bytes" of disk matches none. */
const ZERO_IS_A_VALUE = /(?:^|[^0-9.])0 (?:disables|turns [^.;]*? off|fails [^.;]+|to (?:revert|disable|turn)[^.;]*)/

/** A default stated with a unit, the way the file states them: `default 20`, `(default 15 min; ...)`. */
const STATED_DEFAULT = /defaults?\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|min|minutes?|h|hours?)\b/i

const read = (extra: Record<string, string>): Record<string, unknown> =>
  configFrom({ ...base, ...extra }) as unknown as Record<string, unknown>
const plain = read({})

/** Diffing the config names the reader: a hand-kept list is how a documented knob reaches `configFrom` never. */
function fieldsMovedBy(key: string, value: string): string[] {
  const withKnob = read({ [key]: value })
  return Object.keys(withKnob).filter(field => JSON.stringify(withKnob[field]) !== JSON.stringify(plain[field]))
}

const readerFiles = (() => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
    .flatMap(entry => entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)])
  const sources = [...walk(join(ROOT, 'src')), ...walk(join(ROOT, 'scripts'))]
    .filter(file => { try { return statSync(file).isFile() && !file.endsWith('.map') } catch { return false } })
  const bodies = sources.map(file => [file, readFileSync(file, 'utf8')] as const)
  return (key: string): string[] => {
    const named = new RegExp(`\\b${key}(?!\\w)`)
    return bodies.filter(([, body]) => named.test(body)).map(([file]) => file.slice(ROOT.length + 1))
  }
})()

const knobs = readKnobs(EXAMPLE)
const zeroKnobs = knobs.filter(knob => ZERO_IS_A_VALUE.test(knob.comment))

describe('the domains config.example.env states are the domains the code accepts (agent-inbox#2035)', () => {
  it('documents no knob that nothing reads', () => {
    const unread = knobs
      .filter(knob => readerFiles(knob.key).length === 0)
      .map(knob => `${knob.key} (config.example.env:${knob.line})`)
    expect(unread, 'a knob the manual names and no reader reads is a setting an operator can only lose').toEqual([])
  })

  it('has a documented 0 to check, so this test cannot pass by finding nothing', () => {
    expect(zeroKnobs.map(knob => knob.key).sort(), 'the knobs whose comment gives 0 a meaning').toEqual([
      'PI_SUPERAGENT_JUDGE_READY_MS',
      'PI_SUPERAGENT_JUDGE_RETRIES',
      'PI_SUPERAGENT_SWEEP_REEVAL_MINUTES',
      'PI_SUPERAGENT_WORKER_LEASE_MINUTES',
      'PI_SUPERAGENT_WORKER_STALL_MINUTES',
    ])
  })

  for (const knob of zeroKnobs) {
    const promise = (knob.comment.match(ZERO_IS_A_VALUE) ?? [''])[0]!.trim().replace(/[).,;]+$/, '')

    it(`takes the 0 ${knob.key}'s own comment promises: "${promise}"`, () => {
      // A documented 0 that throws is a router that never boots, not a red test.
      expect(() => read({ [knob.key]: '0' }), `${knob.key}=0 is the documented lever; it has to boot the router`).not.toThrow()
      const withKnob = read({ [knob.key]: '0' })
      const moved = fieldsMovedBy(knob.key, '0')
      expect(moved, `0 has to reach one RouterConfig field, found: ${moved.join(', ') || 'none'}`).toHaveLength(1)
      const field = moved[0]!
      expect(withKnob[field], `${field} must carry the 0 the operator wrote — read as off, not refused, not dropped`).toBe(0)
    })

    it(`refuses what is not the documented 0 for ${knob.key}, and names it`, () => {
      // The domain is `0` plus the positive numbers, not "anything": a broken clock is the reason for the refusal.
      for (const outside of ['-1', 'twenty']) {
        expect(() => read({ [knob.key]: outside }), `${knob.key}=${outside} is outside its documented domain`).toThrow(new RegExp(knob.key))
      }
    })
  }

  it('takes the value every knob documents as its default', () => {
    const refused = knobs
      .filter(knob => /^\d+(?:\.\d+)?$/.test(knob.value))
      .filter(knob => fieldsMovedBy(knob.key, knob.value).length > 0)
      .filter(knob => { try { read({ [knob.key]: knob.value }); return false } catch { return true } })
      .map(knob => `${knob.key}=${knob.value} (config.example.env:${knob.line})`)
    expect(refused, 'the documented default of a knob is the one value that cannot be out of its domain').toEqual([])
  })

  it('states each default in the unit its key name declares', () => {
    const msOf = (n: number, unit: string): number =>
      /^ms$/.test(unit) ? n : /^s/.test(unit) ? n * 1000 : /^min|^m$/.test(unit) ? n * 60_000 : n * 3_600_000
    const unitOfKey = (key: string): 'ms' | 'min' | 'h' | 'other' =>
      /_MS$/.test(key) ? 'ms' : /_MINUTES?$|_MIN$/.test(key) ? 'min' : /_HOURS$/.test(key) ? 'h' : 'other'
    const disagree = knobs.flatMap(knob => {
      const stated = knob.comment.match(STATED_DEFAULT)
      const unit = unitOfKey(knob.key)
      const shown = knob.value.match(/^(\d+(?:\.\d+)?)$/)
      if (!stated || !shown || unit === 'other') return []
      const [, number, rawUnit] = stated
      const inKnobUnit = msOf(Number(number), rawUnit!.toLowerCase()) / msOf(1, unit)
      return inKnobUnit === Number(shown[1]) ? []
        : [`${knob.key}: comment says ${number} ${rawUnit} (= ${inKnobUnit} ${unit}), the line shows ${knob.value} (config.example.env:${knob.line})`]
    })
    expect(disagree, 'a manual that states a default in one unit and ships it in another is a manual nobody can use').toEqual([])
  })
})

describe('scripts/superagent refuses an out-of-domain knob by name, and never silently', () => {
  const dirs: string[] = []
  const call = (extra: Record<string, string> = {}) => {
    const state = mkdtempSync(join(tmpdir(), 'knob-contract-state-'))
    dirs.push(state)
    return spawnSync('bash', [SCRIPT, 'status'], {
      encoding: 'utf8',
      env: { ...process.env, PI_SUPERAGENT_STATE: state, PI_SUPERAGENT_ALLOW_DIRTY: '1', ...extra },
    })
  }
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

  it('names the knob whose value it cannot use, quotes the value, and refuses the command', () => {
    for (const [key, outside] of [
      ['PI_SUPERAGENT_GRACE', '45s'],
      ['PI_SUPERAGENT_READY_WAIT', 'sixty'],
      ['PI_SUPERAGENT_RESTART_COOLDOWN_MIN', 'thirty'],
    ] as const) {
      const run = call({ [key]: outside })
      expect(run.stderr, `a value the start script cannot use has to name itself: ${run.stderr}`).toContain(key)
      expect(run.stderr, `and quote the value that was set, so the operator finds the line: ${run.stderr}`).toContain(`"${outside}"`)
      expect(run.stderr, 'and print no number it did not read (agent-inbox#2150)').not.toMatch(/using the default/)
      expect(run.status, 'a value the script cannot use refuses the command; a substituted default is behaviour nobody configured').not.toBe(0)
    }
  }, 20_000)

  it('takes the values its knobs document, and says nothing about them', () => {
    for (const [key, inside] of [
      ['PI_SUPERAGENT_GRACE', '0'], // 0 seconds: close the tab at once, a value the operator can mean
      ['PI_SUPERAGENT_RESTART_COOLDOWN_MIN', '1'], // the floor: the watchdog has no cooldown setting below a minute
      ['PI_SUPERAGENT_READY_WAIT', '90'],
    ] as const) {
      const run = call({ [key]: inside })
      expect(run.stderr, `${key}=${inside} is inside the knob's domain, so the script has no reason to speak`).not.toContain(key)
    }
  }, 20_000)

  it('refuses the zeros that mean "no guard": READY_WAIT 0 fails every start, COOLDOWN 0 is the restart loop', () => {
    for (const key of ['PI_SUPERAGENT_READY_WAIT', 'PI_SUPERAGENT_RESTART_COOLDOWN_MIN'] as const) {
      const run = call({ [key]: '0' })
      expect(run.stderr, `0 is outside ${key}'s domain — it reads as "no wait" / "no cooldown" and undoes the guard`).toContain(key)
      expect(run.stderr, `and quote the refused 0: ${run.stderr}`).toContain('"0"')
      expect(run.status, 'the refusal is the exit, not a warning beside a normal run').not.toBe(0)
    }
  }, 20_000)
})
