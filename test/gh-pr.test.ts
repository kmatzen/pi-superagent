import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The test that fails on current main: scripts/gh-pr does not exist there, so every spawn below ends in ENOENT.
const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'gh-pr')

/** A bin dir whose `gh` answers `repo view` with the given default branch and records every call's argv. */
function stubGh(defaultBranch: string): { bin: string, calls: () => string[] } {
  const bin = mkdtempSync(join(tmpdir(), 'gh-pr-stub-'))
  const log = join(bin, 'gh.calls')
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\n'
    + `printf '%s\\n' "$*" >> '${log}'\n`
    + `if [ "$1" = repo ] && [ "$2" = view ]; then printf '%s\\n' ${defaultBranch}; exit 0; fi\n`
    + 'exit 0\n')
  chmodSync(join(bin, 'gh'), 0o755)
  return {
    bin,
    calls: () => {
      try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) } catch { return [] }
    },
  }
}

/** Runs in an empty directory, never this repo: a stray real gh call must not find a remote. */
function ghPr(bin: string, ...args: string[]) {
  return spawnSync(SCRIPT, args, {
    encoding: 'utf8',
    cwd: mkdtempSync(join(tmpdir(), 'gh-pr-cwd-')),
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ''}` },
  })
}

describe('scripts/gh-pr pins the base to the default branch', () => {
  it('refuses --base feature/x on a repo whose default is main, exits 1 naming defaultBranch, and never reaches gh pr create', () => {
    // The refusal must name the default branch: not knowing it was the author's whole error in #77.
    const gh = stubGh('main')
    const r = ghPr(gh.bin, 'create', '--base', 'feature/x', '--title', 'Adds the guard')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('defaultBranch: main')
    expect(r.stderr).toContain('feature/x')
    expect(gh.calls()).toEqual(["repo view --json defaultBranchRef -q .defaultBranchRef.name"])
  })

  it('refuses a base that is not the default even when the body carries a merge-after note: prose never licenses a sibling base', () => {
    const gh = stubGh('main')
    const r = ghPr(gh.bin, 'create', '--base', 'feature/x', '--body', 'merge after #76')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('defaultBranch: main')
    expect(gh.calls().some(c => c.startsWith('pr create'))).toBe(false)
  })

  it('with no --base sets main and puts the ordering note in the body, so dependency order is a note, not the base ref', () => {
    const gh = stubGh('main')
    const r = ghPr(gh.bin, 'create', '--after', '#76', '--title', 'Adds the guard', '--body', 'Wraps gh pr create.')
    expect(r.status).toBe(0)
    const create = gh.calls().find(c => c.startsWith('pr create'))
    expect(create, 'gh pr create was never called').toBeDefined()
    expect(create).toContain('--base main')
    const bodyFile = create!.match(/--body-file (\S+)/)![1]!
    const body = readFileSync(bodyFile, 'utf8')
    expect(body).toContain('merge after #76')
    expect(body).toContain('Wraps gh pr create.')
  })

  it('passes an explicit --base equal to the default through, and forwards --repo so the default is resolved from that repo', () => {
    const gh = stubGh('main')
    const r = ghPr(gh.bin, 'create', '--repo', 'kmatzen/pi-superagent', '--base', 'main', '--title', 'T')
    expect(r.status).toBe(0)
    // gh repo view takes the repository as a positional argument; the real gh 2.45 rejected the flag form of the first draft.
    expect(gh.calls()).toContain('repo view kmatzen/pi-superagent --json defaultBranchRef -q .defaultBranchRef.name')
    expect(gh.calls().find(c => c.startsWith('pr create'))).toContain('--base main')
  })

  it('keeps the merge-after note exactly once when the body already carries it', () => {
    // Idempotence, because agents retry: composing the note twice reads like two dependencies.
    const gh = stubGh('main')
    const r = ghPr(gh.bin, 'create', '--after', '76', '--body', 'Context line.\n\nmerge after #76')
    expect(r.status).toBe(0)
    const create = gh.calls().find(c => c.startsWith('pr create'))!
    const body = readFileSync(create.match(/--body-file (\S+)/)![1]!, 'utf8')
    expect(body.match(/merge after #76/g)).toHaveLength(1)
    expect(body).toContain('Context line.')
  })

  it('appends the note to a --body-file, preserving the author\'s file as written', () => {
    const gh = stubGh('main')
    const dir = mkdtempSync(join(tmpdir(), 'gh-pr-body-'))
    const file = join(dir, 'body.md')
    writeFileSync(file, '## What\n\nThe guard.\n')
    const r = ghPr(gh.bin, 'create', '--after', '#76', '--body-file', file)
    expect(r.status).toBe(0)
    const create = gh.calls().find(c => c.startsWith('pr create'))!
    const body = readFileSync(create.match(/--body-file (\S+)/)![1]!, 'utf8')
    expect(body).toContain('## What')
    expect(body).toContain('merge after #76')
  })

  it('refuses a --after that is not a pull request number, before resolving anything', () => {
    // "merge after trunk" would seed the body with the same category of confusion the guard exists to end.
    const gh = stubGh('main')
    const r = ghPr(gh.bin, 'create', '--after', 'trunk', '--title', 'T')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('pull request number')
    expect(gh.calls()).toEqual([])
  })

  it('refuses when the default branch cannot be resolved, instead of guessing a base', () => {
    const bin = mkdtempSync(join(tmpdir(), 'gh-pr-empty-'))
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexit 0\n')
    chmodSync(join(bin, 'gh'), 0o755)
    const r = ghPr(bin, 'create', '--title', 'T')
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('defaultBranch')
  })
})
