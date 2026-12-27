import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'

// agent-inbox#2183: unlabelled PRs racing onto a hot file — the sweep_state.py pattern (agent-inbox#2175).
const ROOT = join(import.meta.dirname, '..')
const SCRIPT = join(ROOT, 'scripts', 'merge-serialisation.mjs')

const prRow = (number: number, createdAt: string, paths: string[], labels: string[] = []) => ({
  number, createdAt, files: paths.map((path) => ({ path })), labels: labels.map((name) => ({ name })),
})

// The stub answers `pr list` only, so a future gh call added to the script fails loudly here, not silently.
function stubGh(board: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'merge-ser-gh-'))
  const boardFile = join(dir, 'board.json')
  writeFileSync(boardFile, JSON.stringify(board))
  const gh = join(dir, 'gh')
  writeFileSync(gh, '#!/bin/sh\nif [ "$1 $2" = "pr list" ]; then cat "$MERGE_SER_BOARD"; exit 0; fi\nexit 1\n')
  chmodSync(gh, 0o755)
  return gh
}

function check(board: unknown[], number: number, env: Record<string, string> = {}, cwd = ROOT) {
  const gh = stubGh(board)
  return spawnNode(['check'], {
    GH_BIN: gh,
    MERGE_SER_BOARD: `${dirname(gh)}/board.json`,
    PR_NUMBER: String(number),
    ...env,
  }, cwd)
}

function spawnNode(argv: string[], env: Record<string, string>, cwd = ROOT) {
  return spawnSync('node', [SCRIPT, ...argv], { encoding: 'utf8', cwd, env: { ...process.env, ...env } })
}

const say = (r: ReturnType<typeof spawnNode>) => `${r.stdout}${r.stderr}`

// Repo-local git identity: the shared box's global identity must not end up on fixture commits.
function gitRepo(files: Record<string, string>): { dir: string, base: string } {
  const dir = mkdtempSync(join(tmpdir(), 'merge-ser-git-'))
  const git = (...args: string[]) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`)
    return r.stdout.trim()
  }
  git('init', '-q')
  git('config', 'user.email', 'fixture@example.invalid')
  git('config', 'user.name', 'fixture')
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true })
    writeFileSync(join(dir, rel), body)
  }
  git('add', '-A')
  git('commit', '-qm', 'base')
  return { dir, base: git('rev-parse', 'HEAD') }
}

const commit = (dir: string, files: Record<string, string>) => {
  for (const [rel, body] of Object.entries(files)) writeFileSync(join(dir, rel), body)
  for (const args of [['add', '-A'], ['commit', '-qm', 'change']]) {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr.trim()}`)
  }
}

const HOT = 'src/pi/extension.ts'
const CODE_LINES = Array.from({ length: 20 }, (_, i) => `const value${i} = ${i};`)
const ORIGINAL = CODE_LINES.join('\n') + '\n'
const REFORMATTED = CODE_LINES.map((l) => `    ${l}`).join('\n') + '\n'

describe('serialisation gate', () => {
  it('the newer of two PRs on one path fails, naming the older PR, its date, and the label form to add', () => {
    const board = [prRow(101, '2026-12-20T10:00:00Z', [HOT]), prRow(102, '2026-12-22T09:00:00Z', [HOT])]
    const r = check(board, 102)
    expect(r.status, say(r)).toBe(1)
    expect(say(r)).toContain('#101')
    expect(say(r)).toContain('2026-12-20T10:00:00Z')
    expect(say(r)).toContain(HOT)
    expect(say(r), 'the failure must state the fix, not just the conflict').toContain(`merge-group:${HOT}:<n>`)
  })

  it('the older PR passes: the gate stops the newer arrival, it never quarantines the queue head', () => {
    const board = [prRow(101, '2026-12-20T10:00:00Z', [HOT]), prRow(102, '2026-12-22T09:00:00Z', [HOT])]
    const r = check(board, 101)
    expect(r.status, say(r)).toBe(0)
  })

  it('two PRs on disjoint files both pass, in both run orders', () => {
    const board = [prRow(101, '2026-12-20T10:00:00Z', [HOT]), prRow(102, '2026-12-22T09:00:00Z', ['src/pi/worker-role.ts'])]
    expect(check(board, 101).status, say(check(board, 101))).toBe(0)
    expect(check(board, 102).status, say(check(board, 102))).toBe(0)
  })

  it('an older PR carrying merge-group:<path>:<n> passes the newer one: the label is the declared order', () => {
    // A declared order lifts serialisation; the format-scope duty on the shared path stays on, so the fixture carries a clean diff and CI's GIT_BASE_REF.
    const { dir, base } = gitRepo({ [HOT]: ORIGINAL })
    commit(dir, { [HOT]: ORIGINAL.replace('const value7 = 7;', 'const value7 = 7 + 1;') })
    const board = [prRow(101, '2026-12-20T10:00:00Z', [HOT], [`merge-group:${HOT}:1`]), prRow(102, '2026-12-22T09:00:00Z', [HOT])]
    const r = check(board, 102, { GIT_BASE_REF: base }, dir)
    expect(r.status, say(r)).toBe(0)
  })

  it('a merge-group label for a different path does not license this path', () => {
    const board = [
      prRow(101, '2026-12-20T10:00:00Z', [HOT], ['merge-group:docs/operator-guide.md:1']),
      prRow(102, '2026-12-22T09:00:00Z', [HOT]),
    ]
    expect(check(board, 102).status).toBe(1)
  })
})

describe('format-scope rule', () => {
  it('a whole-file reformat of a merge-group file fails: -w numstat is 0 0 while the diff says 20 20', () => {
    const { dir, base } = gitRepo({ [HOT]: ORIGINAL })
    commit(dir, { [HOT]: REFORMATTED })
    const r = spawnNode(['format-scope', '--base', base, '--paths', HOT], {}, dir)
    expect(r.status, say(r)).toBe(1)
    expect(say(r)).toContain(HOT)
    expect(say(r)).toContain('whitespace-only')
  })

  it('a one-line content change to the same file passes', () => {
    const { dir, base } = gitRepo({ [HOT]: ORIGINAL })
    commit(dir, { [HOT]: ORIGINAL.replace('const value7 = 7;', 'const value7 = 7 + 1;') })
    const r = spawnNode(['format-scope', '--base', base, '--paths', HOT], {}, dir)
    expect(r.status, say(r)).toBe(0)
  })

  it('check mode applies it to a merge-group path the PR touches, from the board labels alone', () => {
    const { dir, base } = gitRepo({ [HOT]: ORIGINAL })
    commit(dir, { [HOT]: REFORMATTED })
    const board = [prRow(102, '2026-12-22T09:00:00Z', [HOT], [`merge-group:${HOT}:2`])]
    const r = check(board, 102, { GIT_BASE_REF: base }, dir)
    expect(r.status, say(r)).toBe(1)
    expect(say(r)).toContain('format-scope')
    expect(say(r)).toContain(HOT)
  })
})
