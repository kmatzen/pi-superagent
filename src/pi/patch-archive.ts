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

export interface PublishTarget {
  tokenFile: string
  /** The GitHub host the owning repository lives on; GitHub Enterprise names itself here. */
  base?: string
  /** The ticket the published branch belongs to: it names the ref and titles the pull request. */
  ticket?: string
  /** `ghCall` from gh-api.ts, so the pull request opens with the credential that pushed. */
  api?: (args: string[], stdin?: string) => Promise<string>
}

const SAFE_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/
const SAFE_PATH = /^[A-Za-z0-9._/-]+$/

/** `../evil` is `owner/name` shaped, and a dot-segment is a path, not a repository. */
const safeRepo = (repo: string): boolean => SAFE_REPO.test(repo) && repo.split('/').every(s => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s))

const slug = (text: string): string => text.replace(/[^A-Za-z0-9._+-]+/g, '-').replace(/\.lock$/, '').replace(/^-+|-+$/g, '')

/** Under `fleet/`, so a published branch never lands on a human's ref or a release line. */
export const rescueRef = (ticket: string, branch: string): string => `fleet/${slug(ticket)}/${slug(branch)}`

/** The repository that owns the code, read from the clone's own origin: work returns there, never to a third place. */
export const originRepo = (url: string): string | undefined => {
  const text = url.trim()
  // A local path is refused on purpose: naming a GitHub repository from a parent directory is the silent wrong destination.
  if (!/^(https?:\/\/|ssh:\/\/|git:\/\/|git@)/.test(text)) return undefined
  const repo = text.replace(/\.git$/, '').replace(/\/+$/, '').split(/[/:]/).filter(Boolean).slice(-2).join('/')
  return safeRepo(repo) ? repo : undefined
}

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
export async function publishPatch(request: BranchRequest, target: PublishTarget, git: GitRunner = run): Promise<PublishedPatch | PatchFailure> {
  const branch = request.branch.trim()
  const unsafe = unsafeBranch(branch)
  if (unsafe) return fail(`refused ${unsafe}`)
  if (!SAFE_PATH.test(target.tokenFile)) return fail('the publish credential path is not usable')
  const at = (dir: string, args: string[], timeout = 60_000) => git('git', ['-C', dir, ...args], { timeout })
  const found = await locateBranch(request.checkouts, branch, at)
  if (!isFound(found)) return found
  const origin = await at(found.checkout, ['remote', 'get-url', 'origin'])
  const repo = originRepo(origin.stdout)
  if (!repo) return fail(`${found.checkout} has no GitHub origin to publish to`)
  const base = (target.base ?? 'https://github.com').replace(/\/+$/, '')
  const ref = rescueRef(request.ticketId ?? 'ticket', branch)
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
    const url = `${base}/${repo}`
    try {
      await git('git', ['init', '-q', scratch], { timeout: 60_000 })
      await at(scratch, ['-c', 'gc.auto=0', 'fetch', '-q', bundle, `${found.ref}:refs/heads/${ref}`], 300_000)
      await at(scratch, ['-c', 'credential.helper=', '-c', credentialConfig(target.tokenFile),
        'push', '-q', `${url}.git`, `refs/heads/${ref}:refs/heads/${ref}`], 300_000)
    } catch (error) {
      return fail(`push to ${repo} failed: ${String(error).split('\n').slice(-1)[0]}`)
    }
    const pull = target.api ? await openPull(target.api, repo, ref, branch, target.ticket) : undefined
    return { url: pull ?? `${url}/tree/${ref}`, cloneUrl: `${url}.git`, remote: repo, ref, sha: found.sha, branch }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

/** Open the pull request the published branch deserves; a branch on GitHub is delivery even if this fails. */
async function openPull(api: (args: string[], stdin?: string) => Promise<string>, repo: string, ref: string,
  branch: string, ticket?: string): Promise<string | undefined> {
  try {
    const base = (await api(['api', `repos/${repo}`, '--jq', '.default_branch'])).trim()
    if (!/^[A-Za-z0-9._/-]{1,100}$/.test(base)) return undefined
    const title = `Publish ${branch} from ${ticket ?? 'a fleet ticket'}`
    const body = `Published by the fleet router: the worker held commits on \`${branch}\` and no credential that could push them.\n\n`
      + `Ticket: ${ticket ?? 'unknown'}\nThe router pushed the branch and opened this request, so the work is on GitHub and reviewable.\n\n`
      + 'agent-authored, operator identity by request'
    const out = (await api(['api', '-X', 'POST', `repos/${repo}/pulls`, '-f', `title=${title}`, '-f', `head=${ref}`,
      '-f', `base=${base}`, '-f', `body=${body}`, '--jq', '.html_url'])).trim()
    return /^https:\/\/github\.com\//.test(out) ? out : undefined
  } catch {
    return undefined
  }
}

/** GitHub first: the state-directory bundle is the fallback a person has to be warned about, not the outcome. */
export async function publishThenArchive(
  request: BranchRequest,
  target: PublishTarget | undefined,
  dir: (request: BranchRequest) => string,
  onWarn: (error: string) => void,
  git: GitRunner = run,
): Promise<SavedPatch | PatchFailure> {
  if (target?.tokenFile) {
    const published = await publishPatch(request, target, git)
    if (isSaved(published)) return published
    onWarn(published.error)
  }
  return archivePatch({ ...request, dir: dir(request) }, git)
}
