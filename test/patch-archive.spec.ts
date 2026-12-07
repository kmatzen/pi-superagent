import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { archivePatch, isSaved, publishPatch, publishThenArchive, rescueRef, isPublished, type GitRunner } from '../src/pi/patch-archive.ts'
import { checkoutsIn } from '../src/pi/extension.ts'

const run = promisify(execFile)
const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'pi-patch-')); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const git = (dir: string, ...args: string[]): string => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim()

/** A checkout with one commit on a branch and an origin: what a `patch-and-receipt` worker leaves behind. */
function workspaceWith(branch = 'fix/report-freshness', nested = false) {
  const ws = tmp()
  const repo = nested ? join(ws, 'repo') : ws
  const base = join(ws, 'upstream')
  const upstream = join(base, 'fleet', 'patches.git')
  mkdirSync(join(base, 'fleet'), { recursive: true })
  execFileSync('git', ['init', '-q', '--bare', upstream], { stdio: 'pipe' })
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'main tip')
  git(repo, 'remote', 'add', 'origin', 'https://github.com/fleet/patches.git')
  git(repo, 'switch', '-q', '-c', branch)
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'the fix a human has to push')
  return { ws, repo, dest: join(ws, 'state', 'patches', 'T1'), sha: git(repo, 'rev-parse', branch), upstream, base }
}

/** The fake a publish needs: it answers git, and records what it was asked to run. */
function fakeGit(seen: string[][], origin: string, sha: string, onPush?: (args: string[]) => void): GitRunner {
  return async (_bin, args) => {
    seen.push(args)
    if (args.includes('push')) { onPush?.(args); return { stdout: '' } }
    if (args.includes('get-url')) return { stdout: `${origin}\n` }
    if (args.includes('create')) writeFileSync(args[args.indexOf('create') + 1]!, 'bundle\n')
    if (args[1] === 'rev-parse' && args.includes('--verify')) return { stdout: '' }
    return { stdout: `${sha}\n` }
  }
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
    expect(again).toEqual({ file: join(dest, `${sha.slice(0, 12)}.bundle`), sha, branch: 'fix/report-freshness' })
    expect(readFileSync((again as { file: string }).file).length, 'the second pass left a readable copy').toBeGreaterThan(0)
    expect((first as { file: string }).file).toBe((again as { file: string }).file)
  })
})

describe('publishing the unpushed work to the repository that owns it (agent-inbox#1504)', () => {
  const TARGET = { tokenFile: '/state/github-token' }
  const scratchBefore = () => readdirSync(tmpdir()).filter(n => n.startsWith('sa-patch-'))

  it('pushes the branch to the owning repository under fleet/<ticket>/, and leaves no file on the box', async () => {
    const { ws, upstream, base } = workspaceWith()
    const published = await publishPatch({ checkouts: checkoutsIn(ws), branch: 'fix/report-freshness', ticketId: 'T1' },
      { ...TARGET, base })
    if (!isSaved(published)) throw new Error(JSON.stringify(published))
    const ref = rescueRef('T1', 'fix/report-freshness')
    expect(published.remote, 'the repository comes from the clone, not from a dump-site config').toBe('fleet/patches')
    expect(published.ref).toBe(ref)
    expect(published.url).toBe(`${base}/fleet/patches/tree/${ref}`)
    expect(git(upstream, 'log', '--format=%s', '-1', ref)).toBe('the fix a human has to push')
    expect(scratchBefore(), 'the bundle is transport: a publish leaves no bundle behind').toEqual(scratchBefore())
  })

  it('opens the pull request the branch deserves, and reports that url', async () => {
    const { ws, base } = workspaceWith()
    const calls: string[][] = []
    const api = async (args: string[]): Promise<string> => {
      calls.push(args)
      if (args.includes('POST')) return 'https://github.com/fleet/patches/pull/77\n'
      return 'main\n'
    }
    const published = await publishPatch({ checkouts: checkoutsIn(ws), branch: 'fix/report-freshness', ticketId: 'T1' },
      { ...TARGET, base, ticket: 'agent-inbox#1504', api })
    if (!isSaved(published)) throw new Error(JSON.stringify(published))
    expect(published.url).toBe('https://github.com/fleet/patches/pull/77')
    const post = calls.find(a => a.includes('POST'))!
    expect(post.join(' ')).toContain(`head=${rescueRef('T1', 'fix/report-freshness')}`)
    expect(post.join(' ')).toContain('base=main')
    expect(post.join(' ')).toContain('agent-inbox#1504')
  })

  it('still counts the branch as delivery when the pull request fails to open', async () => {
    const { ws, base } = workspaceWith()
    const published = await publishPatch({ checkouts: checkoutsIn(ws), branch: 'fix/report-freshness', ticketId: 'T1' },
      { ...TARGET, base, api: async () => { throw new Error('403 pulls denied') } })
    if (!isSaved(published)) throw new Error(JSON.stringify(published))
    expect(isPublished(published)).toBe(true)
    expect((published as { url: string }).url).toContain('/tree/fleet/T1/fix-report-freshness')
  })

  it('names the credential by file and clears the stored logins, so the work never leaves as the operator', async () => {
    const { ws, upstream, base } = workspaceWith()
    const seen: string[][] = []
    const published = await publishPatch({ checkouts: checkoutsIn(ws), branch: 'fix/x', ticketId: 'T1' },
      { ...TARGET, base: 'https://git.corp.example' },
      fakeGit(seen, 'https://github.com/fleet/patches.git', 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2'))
    if (!isSaved(published)) throw new Error(JSON.stringify(published))
    expect(published.url).toBe(`https://git.corp.example/fleet/patches/tree/${rescueRef('T1', 'fix/x')}`)
    const push = seen.find(a => a.includes('push'))!
    expect(push).toContain('credential.helper=')
    expect(push.join(' ')).toContain("cat '/state/github-token'")
    expect(push.join(' '), 'the token value never enters the command').not.toContain('ghp_')
  })

  it('refuses a clone whose origin is not a repository, and never pushes', async () => {
    const { ws, repo, sha } = workspaceWith()
    git(repo, 'remote', 'set-url', 'origin', '/srv/scratch/checkout')
    const seen: string[][] = []
    const bad = await publishPatch({ checkouts: checkoutsIn(ws), branch: 'fix/x', ticketId: 'T1' }, TARGET,
      fakeGit(seen, '/srv/scratch/checkout', sha))
    expect(isSaved(bad)).toBe(false)
    expect((bad as { error: string }).error).toContain('no GitHub origin')
    expect(seen.some(a => a.includes('push')), 'a clone with no owning repository never gets a push').toBe(false)
  })

  it('falls back to the state-directory copy when the owning repository refuses the push', async () => {
    const { ws, upstream, dest, sha } = workspaceWith()
    const warns: string[] = []
    const refused = fakeGit([], 'https://github.com/fleet/patches.git', sha, () => { throw new Error('remote: Permission to fleet/patches.git denied (403)') })
    const saved = await publishThenArchive({ checkouts: checkoutsIn(ws), branch: 'fix/report-freshness', ticketId: 'T1' },
      { ...TARGET, base: 'https://github.com' }, () => dest, e => warns.push(e), refused)
    if (!isSaved(saved)) throw new Error(JSON.stringify(saved))
    expect(isPublished(saved), 'a refused push is the file, and the receipt has to say so').toBe(false)
    expect((saved as { file: string }).file).toBe(join(dest, `${sha.slice(0, 12)}.bundle`))
    expect(warns.join(' ')).toContain('Permission')
  })

  it('publishes without the archive when the owning repository answers, and writes no state-directory file', async () => {
    const { ws, upstream, dest, sha, base } = workspaceWith()
    const ok = await publishThenArchive({ checkouts: checkoutsIn(ws), branch: 'fix/report-freshness', ticketId: 'T1' },
      { ...TARGET, base }, () => dest, () => { throw new Error('warned on a published patch') },
      fakeGit([], 'https://github.com/fleet/patches.git', sha))
    if (!isSaved(ok)) throw new Error(JSON.stringify(ok))
    expect(isPublished(ok), JSON.stringify(ok)).toBe(true)
    expect(existsSync(dest), 'a published patch writes no bundle file').toBe(false)
  })
})
