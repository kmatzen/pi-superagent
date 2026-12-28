import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

/**
 * (R \\ D) ⊆ I, for R = `PI_SUPERAGENT_*` keys read from the environment in src/ + scripts/ (by regex),
 * D = keys named in config.example.env, I = the declared-internal list below. Measured on main
 * (agent-inbox#2146): 27 keys were read and named nowhere — among them `PI_SUPERAGENT_PANEL_TOKEN_ALL`,
 * which widens the panel token to every endpoint — while the typo `PI_SUPERAGENT_MAX_WORKER=14` exported,
 * applied to nothing, and said nothing. The last test closes that direction.
 */

const ROOT = join(import.meta.dirname, '..')
const EXAMPLE = join(ROOT, 'config.example.env')
const SCRIPT = join(ROOT, 'scripts', 'superagent')

/** Launcher plumbing, never an operator knob: the router stamps these into every child, so they reach the
 *  environment from the launcher, not from config.env. src/pi/extension.ts carries the same list; the test
 *  named "ships the same set" pins them equal. */
const INTERNAL = [
  'PI_SUPERAGENT_ROLE',            // router | worker — what the running process is
  'PI_SUPERAGENT_STATE',           // the state directory, from --state/launcher
  'PI_SUPERAGENT_SESSION_ID',      // the router's stable pi session id, written by scripts/superagent
  'PI_SUPERAGENT_HERDR_BIN',       // the herdr binary path the launcher resolved
  'PI_SUPERAGENT_WORKER_SESSION',  // the assignment id of one worker, stamped per worker
  'PI_SUPERAGENT_WORKER_DIR',      // this worker's run directory, stamped per worker
  'PI_SUPERAGENT_WORKSPACE',       // this worker's workspace, stamped per worker
  'PI_SUPERAGENT_TICKET',          // the ticket id one worker runs, stamped per worker
  'PI_SUPERAGENT_ISSUE',           // the issue number of that ticket, stamped per worker
  'PI_SUPERAGENT_ENV_OVERRIDE',    // the documented one-command escape hatch; named per command, not per file
  'PI_SUPERAGENT_SDK_PATH',        // an explicit pi SDK entry file, passed through by the launcher
  'PI_SUPERAGENT_REPO',            // the board a dev script (measure-mirror-untracked) measures
  'PI_SUPERAGENT_PAID_GRANT',      // one minted grant id, handed to exactly one worker
]

/** The read shapes this gate counts: TS `env.KEY` / `env["KEY"]`, bash `$KEY` and `${KEY...}`. Writes to a
 *  child's environment (a key in an object literal) are not reads and match none of these. */
const READ_PATTERNS = [
  /(?:process\.)?env\.(PI_SUPERAGENT_[A-Z0-9_]+)/g,
  /(?:process\.)?env\[\s*["'](PI_SUPERAGENT_[A-Z0-9_]+)["']\s*\]/g,
  /\$\{?(PI_SUPERAGENT_[A-Z0-9_]+)/g,
]

/** A loop `env[key]` reads keys no literal names; the file declares them as string literals next to the loop. */
const DYNAMIC_SUBSCRIPT = /env\[\s*[A-Za-z_$][\w$]*\s*\]/

const readKeys = (): Map<string, string[]> => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
    .flatMap(entry => entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)])
  const files = [...walk(join(ROOT, 'src')), ...walk(join(ROOT, 'scripts'))]
    .filter(file => { try { return statSync(file).isFile() && !file.endsWith('.map') } catch { return false } })
  const read = new Map<string, string[]>()
  const note = (key: string, file: string): void => {
    const where = read.get(key) ?? []
    if (!where.includes(file)) read.set(key, [...where, file.slice(ROOT.length + 1)])
  }
  for (const file of files) {
    const body = readFileSync(file, 'utf8')
    for (const pattern of READ_PATTERNS) for (const m of body.matchAll(pattern)) note(m[1]!, file)
    if (DYNAMIC_SUBSCRIPT.test(body)) {
      for (const m of body.matchAll(/["'](PI_SUPERAGENT_[A-Z0-9_]+)["']/g)) note(m[1]!, file)
    }
  }
  return read
}

const documentedKeys = (): Set<string> => {
  const keys = new Set<string>()
  for (const m of readFileSync(EXAMPLE, 'utf8').matchAll(/^\s*#?\s*(PI_SUPERAGENT_[A-Z0-9_]+)\s*=/gm)) keys.add(m[1]!)
  return keys
}

const R = readKeys()
const D = documentedKeys()

describe('documented knobs equal the knobs the code reads (agent-inbox#2146)', () => {
  it('computes a knob set big enough to be the audit\'s, so this test cannot pass by matching nothing', () => {
    // A regex that matched no reads would pass every assertion below by vacuity; the floor is the audit's
    // measurement (99 read / 82 documented) minus the room main has moved since.
    expect(R.size, `R = ${R.size} keys read in src/ + scripts/ — the audit measured 99 on its tree`).toBeGreaterThan(80)
    expect(D.size, `D = ${D.size} keys named in config.example.env — the audit measured 82`).toBeGreaterThan(60)
    for (const key of ['PI_SUPERAGENT_MAX_WORKERS', 'PI_SUPERAGENT_TICK_MS']) {
      expect(R.has(key), `${key} is read, and the regex must see it`).toBe(true)
      expect(D.has(key), `${key} is documented, and the file scan must see it`).toBe(true)
    }
    expect(R.has('PI_SUPERAGENT_PANEL_TOKEN_ALL'), 'the key the audit named is read from the environment').toBe(true)
  })

  it('reads no knob that config.example.env neither documents nor declares internal', () => {
    const internal = new Set(INTERNAL)
    const undocumented = [...R.keys()].filter(key => !D.has(key) && !internal.has(key)).sort()
    const detail = undocumented.map(key => `${key} (read in ${R.get(key)!.join(', ')})`)
    expect(
      detail,
      `every knob the code reads is an operator's lever, a declared internal, or a key nobody documented. `
      + `Document each in config.example.env with its default, or declare it internal here and in `
      + `src/pi/extension.ts (a knob read from the environment and named nowhere is how `
      + `PI_SUPERAGENT_PANEL_TOKEN_ALL widened the panel token from an undocumented variable):\n${detail.join('\n')}`,
    ).toEqual([])
  })

  it('declares internals that are live: read by the code, not documented as settings', () => {
    const stale = INTERNAL.filter(key => !R.has(key)).sort()
    expect(stale, 'a declared internal nothing reads is a free pass for a resurrected key; delete it').toEqual([])
    const documentedInternals = INTERNAL.filter(key => D.has(key)).sort()
    expect(documentedInternals, 'one key, one home: a declared internal is not also a documented setting').toEqual([])
  })

  it('ships the same set as the list scripts/superagent checks config.env against', () => {
    // scripts/superagent checks config.env against this export, not a hand-kept copy of it — a second list
    // drifting from the code is the fault that file's own comments name.
    void (async () => {
      const mod = await import('../src/pi/extension.ts') as unknown as Record<string, unknown>
      const known = mod.KNOWN_ENV_KEYS as string[] | undefined
      expect(known, 'src/pi/extension.ts must export KNOWN_ENV_KEYS: the keys config.env may carry').toBeDefined()
      const expected = [...new Set([...R.keys(), ...INTERNAL])].sort()
      expect([...new Set(known!)].sort(), 'KNOWN_ENV_KEYS is exactly R ∪ I — no extra, no stale').toEqual(expected)
      const internal = mod.INTERNAL_ENV_KEYS as string[] | undefined
      expect([...new Set(internal ?? [])].sort(), 'the internal list extension.ts exports is the one declared here').toEqual([...INTERNAL].sort())
    })()
  })

  it('names an unknown config.env key on start, with the nearest setting this build reads', () => {
    const state = mkdtempSync(join(tmpdir(), 'config-knobs-state-'))
    const bin = mkdtempSync(join(tmpdir(), 'config-knobs-bin-'))
    try {
      symlinkSync(process.execPath, join(bin, 'node'))
      writeFileSync(join(state, 'config.env'), 'PI_SUPERAGENT_MAX_WORKER=14\nPI_SUPERAGENT_MAX_WORKERS=12\n', { mode: 0o600 })
      // node-only PATH: the loader (the code under test) runs fully, then start dies at its binary probe.
      const r = spawnSync('bash', [SCRIPT, '--state', state, 'start'], {
        encoding: 'utf8', timeout: 90_000,
        env: { PATH: `${bin}:/usr/bin:/bin`, HOME: state, LANG: 'C' },
      })
      const said = r.stderr.split('\n').filter(line => line.includes('is not a setting this build reads'))
      expect(said.join('\n')).toContain(
        'superagent: PI_SUPERAGENT_MAX_WORKER is not a setting this build reads (did you mean PI_SUPERAGENT_MAX_WORKERS?)',
      )
      expect(said, 'only the unknown key is named; PI_SUPERAGENT_MAX_WORKERS is a setting this build reads').toHaveLength(1)
    } finally {
      rmSync(state, { recursive: true, force: true })
      rmSync(bin, { recursive: true, force: true })
    }
  })
})
