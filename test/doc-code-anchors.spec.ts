import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

/**
 * Nothing in CI read the `src/pi/extension.ts:155-158` claims in the design docs, so 46 of the repo's
 * 58 anchors pointed at lines their own quoted name had left. The checker is scripts/doc-anchors.mjs.
 */
const ROOT = join(import.meta.dirname, '..')
const SCRIPT = join(ROOT, 'scripts', 'doc-anchors.mjs')
const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const run = (root: string, ...args: string[]) => spawnSync('node', [SCRIPT, '--root', root, ...args], { encoding: 'utf8' })
const say = (r: ReturnType<typeof run>) => `${r.stdout}${r.stderr}`
const json = (root: string) => JSON.parse(run(root, '--json').stdout) as {
  anchors: number
  claims: number
  stale: { doc: string; line: number; target: string; from: number; word: string | null; actual: number | null; fix: string; reason: string }[]
  wrongClaims: { doc: string; line: number; target: string; reported: number; actual: number; fix: string }[]
}

/** A fixture repo, because "the checker found nothing" and "the code has no anchors" must not look the same. */
const fixture = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), 'doc-anchors-'))
  dirs.push(dir)
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
  return dir
}

const thingLines = Array.from({ length: 40 }, (_, i) => (i + 1 === 20 ? 'export function gateClosed(): boolean { return true }' : i + 1 === 30 ? 'const parkedWaiting = true' : `// line ${i + 1}`))
const THING = thingLines.join('\n') + '\n'

const FIXTURE = {
  'src/thing.ts': THING,
  'formal/Model.tla': '---- MODULE Model ----\n\n\\* the gate\nGate == TRUE\n\nVar == BOOLEAN\n\nv2 == TRUE\n\nv3 == TRUE\n\nv4 == TRUE\n\nv5 == TRUE\n\nv6 == TRUE\n\nv7 == TRUE\n\nv8 == TRUE\n\nv9 == TRUE\n\nv10 == TRUE\n\nv11 == TRUE\n\nv12 == TRUE\n\nv13 == TRUE\n\nv14 == TRUE\n\nv15 == TRUE\n\nv16 == TRUE\n\nv17 == TRUE\n\nv18 == TRUE\n\nv19 == TRUE\n\nv20 == TRUE\n\nv21 == TRUE\n\nv22 == TRUE\n\nv23 == TRUE\n\nv24 == TRUE\n\nv25 == TRUE\n\nv26 == TRUE\n\nv27 == TRUE\n\nv28 == TRUE\n\nv29 == TRUE\n\nv30 == TRUE\n\nv31 == TRUE\n\nv32 == TRUE\n\nv33 == TRUE\n\nv34 == TRUE\n\nv35 == TRUE\n====\n',
  'docs/fresh.md': [
    'A citation beside its name: `gateClosed` (`src/thing.ts:20`) is on its own line.',
    '',
    'A range that covers it: `gateClosed` (`src/thing.ts:18-22`) is inside.',
    '',
    'A wrapped span: `gateClosed =',
    'running >= capacity` (`src/thing.ts:20`) still quotes the line above its citation.',
    '',
    'The name on the line above:',
    '`gateClosed`',
    '(`src/thing.ts:20`) reconstructs it.',
    '',
    'A formal model: `Gate` (`formal/Model.tla:4`) is the declaration.',
    '',
    'A doc citing a doc: `parkedWaiting` (`docs/other.md:3`) names it.',
    '',
    'A true length claim: the file `src/thing.ts` is 40 lines and it is small.',
    '',
    'The window is ±5: `gateClosed` (`src/thing.ts:16`) is close enough.',
    '',
    'A fenced sample is not a citation:',
    '```',
    'const x = require("src/thing.ts:1")',
    '```',
    '',
  ].join('\n'),
  'docs/other.md': ['# Other', '', 'The `parkedWaiting` flag is what a park sets.', ''].join('\n'),
  'docs/broken.md': [
    'Moved away: `gateClosed` (`src/thing.ts:5`) is not there any more.',
    '',
    'Past the end: `gateClosed` (`src/thing.ts:999`) is past the end of the file.',
    '',
    'A name that is gone: `noSuchName` (`src/thing.ts:12`) never existed.',
    '',
    'A file that is gone: `gateClosed` (`src/gone.ts:3`) was deleted.',
    '',
    'A false length claim: the file `src/thing.ts` is 999 lines and it is not.',
    '',
    'A stray backtick turns prose into code: ` binds the next name: `gateClosed` (`src/thing.ts:12`).',
    '',
  ].join('\n'),
}

describe('doc → code anchors', () => {
  it('the repo’s docs cite lines their own quoted name still sits on', () => {
    const human = run(ROOT)
    const found = json(ROOT)
    expect(found.anchors, 'the checker must find the repo’s citations — zero anchors means the regex stopped matching prose').toBeGreaterThan(40)
    expect(found.stale, human.stdout).toEqual([])
  })

  it('every "N lines" claim in the docs matches the file it names', () => {
    const human = run(ROOT)
    expect(json(ROOT).wrongClaims, human.stdout).toEqual([])
  })

  it('a checker that finds nothing is not a passing checker: the fixture names each failure', () => {
    const dir = fixture(FIXTURE)
    const found = json(dir)
    const human = run(dir).stdout
    expect(found.stale.map((s) => `${s.doc}:${s.line} ${s.reason}`)).toEqual([
      'docs/broken.md:1 `gateClosed` sits at src/thing.ts:20',
      'docs/broken.md:3 line 999 is past the end of a 40-line file',
      'docs/broken.md:5 src/thing.ts never mentions `noSuchName`',
      'docs/broken.md:7 target file does not exist',
      'docs/broken.md:11 src/thing.ts never mentions `binds`',
    ])
    // Every stale entry carries the paste-ready replacement, not just the gap (agent-inbox#2217).
    expect(found.stale.map((s) => s.fix)).toEqual([
      'src/thing.ts:20',
      'src/thing.ts:20',
      'rewrite the prose: `noSuchName` is not in src/thing.ts',
      'rewrite the prose: the target file does not exist',
      'rewrite the prose: `binds` is not in src/thing.ts',
    ])
    expect(found.stale.find((s) => s.doc === 'docs/fresh.md')).toBeUndefined()
    expect(found.wrongClaims).toEqual([{ doc: 'docs/broken.md', line: 9, target: 'src/thing.ts', reported: 999, actual: 40, fix: '40 lines' }])
    expect(human).toContain('5 stale anchor(s) of 12')
    expect(human).toContain('1 stale "N lines" claim(s) of 2')
    expect(human).toContain('doc')
    expect(human).toContain('noSuchName')
    expect(human).toContain('paste this')
    expect(human).toContain('src/thing.ts:20')
    expect(human).toContain('40 lines')
  })

  it('--write relocates an anchor to the line its quoted name moved to', () => {
    const dir = fixture(FIXTURE)
    const out = run(dir, '--write').stdout
    expect(out).toContain('relocated 2 anchor(s)')
    expect(out).not.toContain('docs/fresh.md')
    const doc = readFileSync(join(dir, 'docs/broken.md'), 'utf8')
    expect(doc).toContain('`gateClosed` (`src/thing.ts:20`) is not there')
    expect(doc).toContain('`gateClosed` (`src/thing.ts:20`) is past the end')
    expect(out).toContain('Not fixable by a line number')
    expect(out).toContain('noSuchName')
    expect(json(dir).stale.map((s) => s.reason).sort()).toEqual(['src/thing.ts never mentions `binds`', 'src/thing.ts never mentions `noSuchName`', 'target file does not exist'])
  })

  it('a regenerated doc goes green, and drift after it turns red again', () => {
    const { 'docs/broken.md': broken, ...freshOnly } = FIXTURE
    expect(broken).toContain('Moved away')
    const dir = fixture(freshOnly)
    expect(run(dir).status, say(run(dir))).toBe(0)
    writeFileSync(join(dir, 'src', 'thing.ts'), '// ten lines of drift\n'.repeat(10) + THING)
    const after = run(dir)
    expect(after.status).toBe(1)
    expect(after.stdout).toContain('src/thing.ts')
    expect(after.stdout).toContain('30')
    expect(after.stdout).toContain('src/thing.ts:30')
    expect(after.stdout).toContain('50 lines')
    cpSync(join(ROOT, 'scripts', 'doc-anchors.mjs'), join(dir, 'scripts', 'doc-anchors.mjs'))
    expect(run(dir, '--write').stdout).toContain('relocated')
    expect(json(dir).stale).toEqual([])
    expect(json(dir).wrongClaims.map((c) => `${c.target} ${c.reported} vs ${c.actual}`)).toEqual(['src/thing.ts 40 vs 50'])
    writeFileSync(join(dir, 'docs', 'fresh.md'), readFileSync(join(dir, 'docs', 'fresh.md'), 'utf8').replace('is 40 lines', 'is 50 lines'))
    expect(run(dir).status, say(run(dir))).toBe(0)
  })
})
