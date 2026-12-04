import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { archivePatch, isSaved } from '../src/pi/patch-archive.ts'
import { checkoutsIn } from '../src/pi/extension.ts'

const run = promisify(execFile)
const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'pi-patch-')); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const git = (dir: string, ...args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()

/** A checkout with one commit on the branch: what a `patch-and-receipt` worker leaves behind. */
function workspaceWith(branch = 'fix/report-freshness', nested = false): { ws: string; dest: string; sha: string } {
  const ws = tmp()
  const repo = nested ? join(ws, 'repo') : ws
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'main tip')
  git(repo, 'switch', '-q', '-c', branch)
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'the fix a human has to push')
  return { ws, dest: join(ws, 'state', 'patches', 'T1'), sha: git(repo, 'rev-parse', branch) }
}

describe('the unpushed patch archive (agent-inbox#1304)', () => {
  it('saves the branch as a bundle a person can clone, and names its head', async () => {
    const { ws, dest, sha } = workspaceWith()
    const saved = await archivePatch({ checkouts: checkoutsIn(ws), branch: 'fix/report-freshness', dir: dest })
    expect(isSaved(saved), JSON.stringify(saved)).toBe(true)
    const file = (saved as { file: string }).file
    expect(existsSync(file)).toBe(true)
    expect(statSync(file).size, 'an empty bundle is a receipt that lies').toBeGreaterThan(0)
    expect(file).toContain(`${sha.slice(0, 12)}.bundle`)
    expect(git(ws, 'bundle', 'list-heads', file)).toBe(`${sha} refs/heads/fix/report-freshness`)
    // The proof a person cares about: the copy clones on its own, workspace gone.
    const clone = join(tmp(), 'clone')
    execFileSync('git', ['clone', '-q', '--branch', 'fix/report-freshness', file, clone], { stdio: 'pipe' })
    expect(git(clone, 'log', '--format=%s', '-1')).toBe('the fix a human has to push')
  })

  it('finds the branch in the nested clone the box layout uses, not only at the workspace root', async () => {
    const { ws, dest, sha } = workspaceWith('feat/preflight-followon', true)
    const saved = await archivePatch({ checkouts: checkoutsIn(ws), branch: 'feat/preflight-followon', dir: dest })
    expect(isSaved(saved), JSON.stringify(saved)).toBe(true)
    expect(git(ws, 'bundle', 'list-heads', (saved as { file: string }).file)).toContain(sha)
  })

  it('says so when the workspace holds no such branch, and writes nothing', async () => {
    const { ws, dest } = workspaceWith()
    const failed = await archivePatch({ checkouts: checkoutsIn(ws), branch: 'fix/never-committed', dir: dest })
    expect(isSaved(failed)).toBe(false)
    expect((failed as { error: string }).error).toContain('fix/never-committed')
    expect(existsSync(dest), 'no directory, so no archive a person goes looking in').toBe(false)
  })

  it('refuses a branch name shaped like a git flag before git ever runs', async () => {
    let ran = 0
    const spy = async (): Promise<{ stdout: string }> => { ran += 1; return { stdout: '' } }
    for (const branch of ['-b', '--upload-pack=touch /tmp/pwned', 'fix/..x', 'fix/$(id)', 'fix a b', 'fix^2', 'fix~1', '']) {
      const failed = await archivePatch({ checkouts: ['/does/not/exist'], branch, dir: tmp() }, spy)
      expect(isSaved(failed), `refused: ${branch}`).toBe(false)
      expect((failed as { error: string }).error, `refused: ${branch}`).toContain('refused')
    }
    expect(ran, 'a name the module refuses never reaches git').toBe(0)
  })

  it('deletes a bundle that does not verify, so no receipt names a broken copy', async () => {
    const { ws, dest } = workspaceWith()
    let written = ''
    // The runner is the real git; only the bytes on disk are sabotaged, the way a truncated write would be.
    const corrupt = async (bin: string, args: string[], o: { timeout: number }): Promise<{ stdout: string }> => {
      const out = await run(bin, args, o)
      if (args.includes('create')) {
        written = args[args.indexOf('create') + 1]!
        writeFileSync(written, 'not a bundle\n')
      }
      return out
    }
    const failed = await archivePatch({ checkouts: checkoutsIn(ws), branch: 'fix/report-freshness', dir: dest }, corrupt)
    expect(isSaved(failed)).toBe(false)
    expect((failed as { error: string }).error).toContain('did not verify')
    expect(existsSync(written), 'the unverified file is gone').toBe(false)
  })

  it('is idempotent: the same head reported twice names the same file', async () => {
    const { ws, dest, sha } = workspaceWith()
    const first = await archivePatch({ checkouts: checkoutsIn(ws), branch: 'fix/report-freshness', dir: dest })
    const again = await archivePatch({ checkouts: checkoutsIn(ws), branch: 'fix/report-freshness', dir: dest })
    expect(again).toEqual({ file: join(dest, `${sha.slice(0, 12)}.bundle`), sha })
    expect(readFileSync((again as { file: string }).file).length, 'the second pass left a readable copy').toBeGreaterThan(0)
    expect((first as { file: string }).file).toBe((again as { file: string }).file)
  })
})
