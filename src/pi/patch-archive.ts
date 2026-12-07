/** Publish the unpushed patch to GitHub; a bundle in the state directory is what agent-inbox#1504 closed a ticket over. */
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export interface PatchRequest {
  /** As the sweep's `checkoutsIn` finds them: most tickets nest the clone (`repo/`), and the branch lives there. */
  checkouts: readonly string[]
  branch: string
  dir: string
  ticketId?: string
}

export interface PublishedPatch {
  url: string
  cloneUrl: string
  remote: string
  ref: string
  sha: string
  branch: string
}

export interface LocalPatch { file: string; sha: string; branch: string }

export type SavedPatch = PublishedPatch | LocalPatch

export interface PatchFailure {
  error: string
}

export type BranchRequest = Omit<PatchRequest, 'dir'>

export const isSaved = (r: SavedPatch | PatchFailure): r is SavedPatch => !('error' in r && typeof (r as PatchFailure).error === 'string')
export const isPublished = (patch: SavedPatch): patch is PublishedPatch => typeof (patch as PublishedPatch).url === 'string'
const isFound = (r: BranchLocation | PatchFailure): r is BranchLocation => !('error' in r && typeof (r as PatchFailure).error === 'string')

const fail = (error: string): PatchFailure => ({ error })

/** A branch is positional git input, so an option-shaped name is the injection to refuse. */
const SAFE_BRANCH = /^[A-Za-z0-9._+,@/-]{1,200}$/
const unsafeBranch = (branch: string): string | undefined => {
  if (!SAFE_BRANCH.test(branch)) return `a name git cannot take as a branch (${branch.slice(0, 40) || 'empty'})`
  if (branch.startsWith('-')) return 'a branch name starting with `-`'
  if (branch.includes('..')) return 'a branch name containing `..`'
  return undefined
}

export interface RescueRemote {
  repo: string
  tokenFile: string
  base?: string
}

const SAFE_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/
const SAFE_PATH = /^[A-Za-z0-9._/-]+$/

/** `../evil` is `owner/name` shaped, and a dot-segment is a path, not a repository. */
const safeRepo = (repo: string): boolean => SAFE_REPO.test(repo) && repo.split('/').every(s => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s))

export const rescueRef = (target: string, branch: string): string =>
  `patches/${target.replace(/[^A-Za-z0-9._-]+/g, '-')}/${branch.replace(/[^A-Za-z0-9._+-]+/g, '-').replace(/\.lock$/, '')}`

/** Named by path, never inlined, and stored logins are cleared: a patch never leaves as the operator. */
const credentialConfig = (tokenFile: string): string =>
  `credential.helper=!f() { echo username=x-access-token; echo "password=$(cat '${tokenFile}')"; }; f`

interface BranchLocation {
  checkout: string
  ref: string
  sha: string
}

async function locateBranch(checkouts: readonly string[], branch: string, at: (dir: string, args: string[], timeout?: number) => Promise<{ stdout: string }>): Promise<BranchLocation | PatchFailure> {
  const ref = `refs/heads/${branch}`
  for (const dir of checkouts) {
    try {
      await at(dir, ['rev-parse', '--verify', '--quiet', ref])
      const sha = (await at(dir, ['rev-parse', ref])).stdout.trim()
      if (!/^[0-9a-f]{7,40}$/.test(sha)) return fail(`git answered ${sha.slice(0, 40) || 'nothing'} for ${branch}`)
      return { checkout: dir, ref, sha }
    } catch { /* the branch is not in this checkout */ }
  }
  return fail(`no local branch ${branch} in this ticket's workspace`)
}

/** A copy that is not verified is a receipt that lies, so a failed verify deletes the file. */
export async function archivePatch(request: PatchRequest, git: GitRunner = run): Promise<SavedPatch | PatchFailure> {
  const branch = request.branch.trim()
  const unsafe = unsafeBranch(branch)
  if (unsafe) return fail(`refused ${unsafe}`)
  const at = (dir: string, args: string[], timeout = 60_000) => git('git', ['-C', dir, ...args], { timeout })
  const found = await locateBranch(request.checkouts, branch, at)
  if (!isFound(found)) return found
  try {
    mkdirSync(request.dir, { recursive: true, mode: 0o700 })
  } catch (error) {
    return fail(`cannot write ${request.dir}: ${String(error).split('\n')[0]}`)
  }
  const file = join(request.dir, `${found.sha.slice(0, 12)}.bundle`)
  try {
    await at(found.checkout, ['bundle', 'create', file, found.ref], 300_000)
  } catch (error) {
    rmSync(file, { force: true })
    return fail(`git bundle create failed: ${String(error).split('\n').slice(-1)[0]}`)
  }
  try {
    await at(found.checkout, ['bundle', 'verify', file])
  } catch (error) {
    rmSync(file, { force: true })
    return fail(`the saved patch did not verify: ${String(error).split('\n').slice(-1)[0]}`)
  }
  return { file, sha: found.sha, branch }
}

export type GitRunner = (bin: string, args: string[], options: { timeout: number }) => Promise<{ stdout: string }>

/** The bundle is transport: a blob:none clone cannot push objects it never fetched. */
export async function publishPatch(request: BranchRequest, remote: RescueRemote, git: GitRunner = run): Promise<PublishedPatch | PatchFailure> {
  const branch = request.branch.trim()
  const unsafe = unsafeBranch(branch)
  if (unsafe) return fail(`refused ${unsafe}`)
  if (!safeRepo(remote.repo.trim())) return fail(`${remote.repo.slice(0, 80)} is not an owner/name repository`)
  if (!SAFE_PATH.test(remote.tokenFile)) return fail('the rescue credential path is not usable')
  const at = (dir: string, args: string[], timeout = 60_000) => git('git', ['-C', dir, ...args], { timeout })
  const found = await locateBranch(request.checkouts, branch, at)
  if (!isFound(found)) return found
  const repo = remote.repo.trim()
  const base = (remote.base ?? 'https://github.com').replace(/\/$/, '')
  const ref = rescueRef(repo, branch)
  const stage = mkdtempSync(join(tmpdir(), `sa-patch-${(request.ticketId ?? 'ticket').replace(/[^A-Za-z0-9._-]/g, '')}-`))
  const bundle = join(stage, `${found.sha.slice(0, 12)}.bundle`)
  try {
    try {
      await at(found.checkout, ['bundle', 'create', bundle, found.ref], 300_000)
      await at(found.checkout, ['bundle', 'verify', bundle])
    } catch (error) {
      return fail(`no bundle to publish: ${String(error).split('\n').slice(-1)[0]}`)
    }
    const scratch = join(stage, 'scratch')
    try {
      await git('git', ['init', '-q', scratch], { timeout: 60_000 })
      await at(scratch, ['-c', 'gc.auto=0', 'fetch', '-q', bundle, `${found.ref}:refs/heads/${ref}`], 300_000)
      await at(scratch, ['-c', 'credential.helper=', '-c', credentialConfig(remote.tokenFile),
        'push', '-q', `${base}/${repo}.git`, `refs/heads/${ref}:refs/heads/${ref}`], 300_000)
    } catch (error) {
      return fail(`push to ${repo} failed: ${String(error).split('\n').slice(-1)[0]}`)
    }
    return { url: `${base}/${repo}/tree/${ref}`, cloneUrl: `${base}/${repo}.git`, remote: repo, ref, sha: found.sha, branch }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

/** GitHub first: the state-directory bundle is the fallback a person has to be warned about, not the outcome. */
export async function publishThenArchive(
  request: BranchRequest,
  remote: string | undefined,
  tokenFile: string | undefined,
  dir: (request: BranchRequest) => string,
  onWarn: (error: string) => void,
  git: GitRunner = run,
): Promise<SavedPatch | PatchFailure> {
  if (remote && tokenFile) {
    const published = await publishPatch(request, { repo: remote, tokenFile }, git)
    if (isSaved(published)) return published
    onWarn(published.error)
  }
  return archivePatch({ ...request, dir: dir(request) }, git)
}
