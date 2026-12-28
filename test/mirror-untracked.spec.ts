import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { suiteGhCalls } from './setup.ts'

/**
 * The classes on inbox#1235, pinned. The count the ticket carries is a snapshot of a moving board, so what
 * has to be stable is the decision: given a repository's state and the board's mirror index, one reason wins.
 * The script is a .mjs, so it is loaded by URL — tsc sees `any`, vitest runs it as the shipped file.
 */
type Mod = {
  classify: (a: {
    item: { repo: string; num: number }
    meta: { archived: boolean; has_issues: boolean } | null
    mirroredRepos: Set<string>
    board: Map<string, { open: Set<number>; closed: Set<number> }>
    boardRepo?: string
  }) => string | null
  mirrorTarget: (title: string | null, body: string | null) => string | null
}

let mod: Mod

beforeAll(async () => {
  mod = await import(pathToFileURL(join(import.meta.dirname, '..', 'scripts', 'measure-mirror-untracked.mjs')).href) as Mod
})

const item = { repo: 'acme/widgets', num: 12 }
const readable = { archived: false, has_issues: true }
const empty = new Map<string, { open: Set<number>; closed: Set<number> }>()
const mirrored = new Set(['acme/widgets'])
const entry = (open: number[], closed: number[]) =>
  new Map([['acme/widgets#12', { open: new Set(open), closed: new Set(closed) }]])

const decide = (over: Partial<Parameters<Mod['classify']>[0]> = {}) =>
  mod.classify({ item, meta: readable, mirroredRepos: mirrored, board: empty, ...over })

describe('the reason a mirrored board cannot carry an open item', () => {
  it('is no-read-access when the probe identity gets 404 on the repository', () => {
    expect(decide({ meta: null })).toBe('no-read-access')
  })

  it('is tracked (null) while a board mirror of the item is open', () => {
    expect(decide({ board: entry([901], []) })).toBeNull()
  })

  it('is repo-archived before anything else, because a read-only repository can be neither labelled nor closed', () => {
    expect(decide({ meta: { archived: true, has_issues: true }, mirroredRepos: mirrored, board: entry([], [902]) }))
      .toBe('repo-archived')
  })

  it('is issues-disabled when the repository turned issues off, even with a closed mirror pointing at it', () => {
    expect(decide({ meta: { archived: false, has_issues: false }, board: entry([], [903]) })).toBe('issues-disabled')
  })

  it('is repo-not-mirrored when no board mirror names the repository at all', () => {
    expect(decide({ mirroredRepos: new Set(['acme/other']) })).toBe('repo-not-mirrored')
  })

  it('is board-mirror-closed when the board finished the work and upstream is still open', () => {
    expect(decide({ board: entry([], [904]) })).toBe('board-mirror-closed')
  })

  it('is item-unlabelled when the repository is mirrored and this item carries no mirror', () => {
    expect(decide()).toBe('item-unlabelled')
  })

  it('is on-the-board for the board repository itself, which the mirror does not mirror', () => {
    expect(decide({ item: { repo: 'acme/board', num: 7 }, boardRepo: 'acme/Board' })).toBe('on-the-board')
  })

  it('matches the repository case-insensitively, the way GitHub does', () => {
    expect(decide({ item: { repo: 'ACME/Widgets', num: 12 }, boardRepo: 'acme/other' })).toBe('item-unlabelled')
  })
})

describe('the upstream item a board mirror stands for', () => {
  it('reads the Mirrored-from header, which is the mirror\'s own statement of its target', () => {
    expect(mod.mirrorTarget('[widgets#12] Title', '## Mirrored from Acme/Widgets #12\n\nbody')).toBe('acme/widgets#12')
  })

  it('does not credit a mirror to an item the body merely mentions after the header', () => {
    const body = '## Mirrored from Acme/Widgets #12\n\nBlocking https://github.com/acme/other/issues/99'
    expect(mod.mirrorTarget('[widgets#12] Title', body)).toBe('acme/widgets#12')
  })

  it('falls back to the first upstream link when the header is absent', () => {
    expect(mod.mirrorTarget('Title', 'Upstream https://github.com/acme/widgets/issues/12 has the detail.'))
      .toBe('acme/widgets#12')
  })

  it('names nothing for a board issue that points at no upstream item', () => {
    expect(mod.mirrorTarget('Board housekeeping', 'No upstream here.')).toBeNull()
  })
})

describe('the credential files a script accepts from argv (agent-inbox#2151)', () => {
  const measure = fileURLToPath(new URL('../scripts/measure-mirror-untracked.mjs', import.meta.url))
  const seatUp = fileURLToPath(new URL('../scripts/paid-seat-up.mjs', import.meta.url))
  const dirs: string[] = []
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'mirror-secret-')); dirs.push(d); return d }
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

  // Shape-true, value fake, the way git-credentials.spec.ts writes one.
  const SECRET = `ghp_${'x'.repeat(36)}`

  const ghCalls = () =>
    (existsSync(suiteGhCalls) ? readFileSync(suiteGhCalls, 'utf8').split('\n').filter(Boolean).length : 0)
  const run = (script: string, argv: string[], env: NodeJS.ProcessEnv = process.env) =>
    spawnSync(process.execPath, [script, ...argv], { encoding: 'utf8', env })

  /** A gh stand-in that answers every query, so a run past the mode check can finish its count. */
  const answeringGh = (dir: string): NodeJS.ProcessEnv => {
    const bin = join(dir, 'bin')
    mkdirSync(bin, { recursive: true })
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho \'{"login":"alice","total_count":0,"items":[]}\'\n')
    chmodSync(join(bin, 'gh'), 0o755)
    return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` }
  }

  it('refuses an --author token readable beyond its owner, before a single API call, and never echoes the value', () => {
    const dir = tmp()
    const token = join(dir, 'alice-token')
    writeFileSync(token, `${SECRET}\n`)
    chmodSync(token, 0o644)
    const before = ghCalls()
    const out = run(measure, ['--author', `alice:${token}`, '--board', 'acme/board'])
    expect(out.status, out.stderr).not.toBe(0)
    expect(out.stderr, 'names the file, the mode, and the rule').toMatch(/readable beyond its owner/)
    expect(out.stderr).toContain(token)
    expect(`${out.stdout}${out.stderr}`, 'the value stays in the file when the run refuses').not.toContain(SECRET)
    expect(ghCalls(), 'the mode check runs before the credential is used').toBe(before)

    // Re-run at 0600: the check passes and the count runs to its report.
    chmodSync(token, 0o600)
    const again = run(measure, ['--author', `alice:${token}`, '--board', 'acme/board'], answeringGh(dir))
    expect(again.status, again.stderr).toBe(0)
    expect(again.stdout).toContain('NOT tracked: 0')
    expect(again.stdout).not.toContain(SECRET)
  })

  it('refuses --probe-token-file readable beyond its owner by the same rule', () => {
    const dir = tmp()
    const probe = join(dir, 'mirror-reader-token')
    writeFileSync(probe, `${SECRET}\n`)
    chmodSync(probe, 0o644)
    const out = run(measure, ['--author', 'alice', '--board', 'acme/board', '--probe-token-file', probe])
    expect(out.status, out.stderr).not.toBe(0)
    expect(out.stderr).toMatch(/readable beyond its owner/)
    expect(out.stderr).toContain(probe)
    expect(`${out.stdout}${out.stderr}`).not.toContain(SECRET)
  })

  it('refuses a paid-seat-up --seat readable beyond its owner, with the paid-seat wording, and proceeds at 0600', () => {
    const dir = tmp()
    const seat = join(dir, 'seat.json')
    writeFileSync(seat, JSON.stringify({ login: 'k@e.com', access: SECRET }))
    chmodSync(seat, 0o644)
    const out = run(seatUp, ['--seat', seat, '--agent-dir', join(dir, 'paid')])
    expect(out.status, out.stderr).not.toBe(0)
    expect(out.stderr, 'the seat file is named with its mode').toContain(seat)
    expect(out.stderr)
      .toMatch(/is readable beyond its owner \(mode 644\); chmod 600 it — it holds a paid seat's token/)
    expect(`${out.stdout}${out.stderr}`, 'the seat token is never printed').not.toContain(SECRET)

    chmodSync(seat, 0o600)
    const again = run(seatUp, ['--seat', seat, '--agent-dir', join(dir, 'paid')])
    expect(again.status, again.stderr).toBe(0)
    expect(again.stdout).toContain('paid lane seat: k@e.com')
    expect(again.stdout).not.toContain(SECRET)
  })
})
