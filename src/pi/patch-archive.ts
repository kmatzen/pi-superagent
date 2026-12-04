/**
 * The patch a worker's credential could not push, copied out of the workspace before the box sweeps it
 * (agent-inbox#1304).
 *
 * A `patch-and-receipt` report ends its ticket: the receipt names the branch, the workspace and the one push
 * command, and the issue closes. From that moment the only copy of the work is a directory on a disk the fleet
 * is told to keep under a floor — measured on 2026-12-05, the janitor deleted the workspace of this very ticket
 * and its patch went to an ad-hoc archive directory nobody reads. The state directory is not swept, so the
 * bundle goes there, at the step that ends the ticket, and the receipt names it.
 */
import { execFile } from 'node:child_process'
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

export type GitRunner = (bin: string, args: string[], options: { timeout: number }) => Promise<{ stdout: string }>

export interface PatchRequest {
  /** Every git checkout in the ticket's workspace, as the sweep's `checkoutsIn` finds them: the layout most
   *  tickets use nests the clone (`repo/`, `worktrees/<repo>/<branch>`), and the branch lives there, not at the root. */
  checkouts: readonly string[]
  /** The branch the worker named in `ticket_report`. */
  branch: string
  /** Where to write the bundle: `<stateDir>/patches/<ticket>`. */
  dir: string
}

export interface SavedPatch {
  file: string
  sha: string
}

/** Why no copy exists. Said in the log; the receipt keeps the branch and workspace it says today. */
export interface PatchFailure {
  error: string
}

export const isSaved = (r: SavedPatch | PatchFailure): r is SavedPatch => 'file' in r && typeof (r as SavedPatch).file === 'string'

const fail = (error: string): PatchFailure => ({ error })

/** A branch is positional git input, so an option-shaped name is the injection to refuse. The allowlist is the
 *  answer: what git's own ref syntax permits of letters, and nothing that a flag parser can be handed. */
const SAFE_BRANCH = /^[A-Za-z0-9._+,@/-]{1,200}$/
const unsafeBranch = (branch: string): string | undefined => {
  if (!SAFE_BRANCH.test(branch)) return `a name git cannot take as a branch (${branch.slice(0, 40) || 'empty'})`
  if (branch.startsWith('-')) return 'a branch name starting with `-`'
  if (branch.includes('..')) return 'a branch name containing `..`'
  return undefined
}

/**
 * `git bundle create` of the one branch, then `git bundle verify` on the file it wrote: a bundle that verifies is
 * one `git clone` can read, and a copy that is not verified is a receipt that lies. A failed verify deletes the
 * file, so no path the router hands a person points at a broken archive.
 */
export async function archivePatch(request: PatchRequest, git: GitRunner = run): Promise<SavedPatch | PatchFailure> {
  const branch = request.branch.trim()
  const unsafe = unsafeBranch(branch)
  if (unsafe) return fail(`refused ${unsafe}`)
  const ref = `refs/heads/${branch}`
  const at = (dir: string, args: string[], timeout = 60_000) => git('git', ['-C', dir, ...args], { timeout })
  let checkout: string | undefined
  for (const dir of request.checkouts) {
    try {
      await at(dir, ['rev-parse', '--verify', '--quiet', ref])
      checkout = dir
      break
    } catch { /* the branch is not in this checkout */ }
  }
  if (!checkout) return fail(`no local branch ${branch} in this ticket's workspace`)
  const sha = (await at(checkout, ['rev-parse', ref])).stdout.trim()
  if (!/^[0-9a-f]{7,40}$/.test(sha)) return fail(`git answered ${sha.slice(0, 40) || 'nothing'} for ${branch}`)
  try {
    mkdirSync(request.dir, { recursive: true, mode: 0o700 })
  } catch (error) {
    return fail(`cannot write ${request.dir}: ${String(error).split('\n')[0]}`)
  }
  const file = join(request.dir, `${sha.slice(0, 12)}.bundle`)
  // A branch's whole history, not a thin bundle: a thin one needs the source repository, which is the directory
  // being deleted, and a patch that clones only while its workspace lives is not a copy.
  try {
    await at(checkout, ['bundle', 'create', file, ref], 300_000)
  } catch (error) {
    rmSync(file, { force: true })
    return fail(`git bundle create failed: ${String(error).split('\n').slice(-1)[0]}`)
  }
  try {
    await at(checkout, ['bundle', 'verify', file])
  } catch (error) {
    rmSync(file, { force: true })
    return fail(`the saved patch did not verify: ${String(error).split('\n').slice(-1)[0]}`)
  }
  return { file, sha }
}
