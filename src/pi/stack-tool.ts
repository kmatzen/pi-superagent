/** The worker's side of the chain lock (agent-inbox#1315): a tool, so the refusal is words the worker reads mid-run. */
import type { AcquireResult, RebaseLock, RebaseLocks } from './stack.ts'
import type { ReportTool } from './report-tool.ts'

export interface ChainIdentity {
  /** The worker's own ticket thread (`#62`), from the router's env — a worker knows its issue number, not the router's ticket id. */
  thread: string
  /** Who the lock is recorded against, in the words a refusal says back. */
  holder: string
  /** The repository a stack lives in when the worker names none. */
  repo?: string
}

const minutes = (ms: number): string => `${Math.max(1, Math.round(ms / 60_000))} min`

const utc = (at: string): string => `${at.slice(11, 16)} UTC`

const held = (lock: RebaseLock): string => `held by ${lock.holder}, which took it${lock.at === lock.touchedAt ? '' : ' and last renewed it'} at ${utc(lock.touchedAt)}`

/**
 * What a grant, a refusal, and a release say. The refusal has to be actionable in one read: which chain is
 * held, by whom, and the instruction not to touch the branch — a worker that reads "busy" and proceeds is
 * the collision this lock exists to stop.
 */
export function acquireMessage(result: AcquireResult, branch: string, nowMs: number): string {
  if (result.granted && result.lock) {
    const tookOver = result.tookOver
      ? ` It was held by ${result.tookOver}, who said nothing for ${minutes(20 * 60_000)}, so it is yours now — check their branch for a rebase already in flight before you push.`
      : ''
    return `lock held: chain ${result.chain}, branch ${branch}. Nobody else can take this chain while you hold it. `
      + `Rebase and push now. A lock goes stale ${minutes(20 * 60_000)} after its last word: call this tool with action=renew `
      + 'if your rebase runs long, and action=release when your push is up, so the next link is not left waiting.' + tookOver
  }
  if (!result.lock) {
    return `not renewed: no lock is held on chain ${result.chain}, so nothing is yours to renew. Take it with action=acquire first.`
  }
  const stale = result.lock.touchedAt !== result.lock.at
  return `refused: chain ${result.chain} is being rebased by someone else — ${held(result.lock)}. `
    + `Do not rebase, force-push, or touch ${branch}: a second rebase of the same chain overwrites the first, and the `
    + `first worker is pushing into it right now (${minutes(Math.max(0, nowMs - Date.parse(result.lock.touchedAt)))} ${stale ? 'since its last word' : 'since it took the lock'}). `
    + `Its link lands before yours — the chain rebases in the order its links land. `
    + `Report waiting with wakeInMinutes, and take the lock after ${utc(result.takeableAt ?? result.lock.touchedAt)}, `
    + `when a lock left untouched for ${minutes(20 * 60_000)} becomes takeable.`
}

export function releaseMessage(result: { released: boolean; chain: string; heldBy?: string }, branch: string): string {
  if (!result.released) {
    return `not released: chain ${result.chain} is held by ${result.heldBy}, not by you. Your work is done — a lock you no longer hold is theirs to give up, and taking it back from them is the collision this prevents.`
  }
  return `released: chain ${result.chain} is free, and ${branch} is yours to leave. Report the result; the worker on the link above is woken when your pull request merges.`
}

export function chainRebaseLockTool(locks: RebaseLocks, who: ChainIdentity, now: () => number = () => Date.now()): ReportTool {
  return {
    name: 'chain_rebase_lock', label: 'Take the chain rebase lock',
    description: 'Take the exclusive rebase lock on a stacked pull-request chain before rebasing it. Two workers cannot hold one '
      + 'chain: the second is refused and must not touch the branch. Use it whenever a stacked pull request (its description says '
      + '"Stacked on #N") needs a rebase onto its base. basePr is the pull request number it is stacked on — from that prose — and '
      + 'baseBranch the branch it rebases onto when the stack names a branch, not a number. Call action=acquire first, action=renew '
      + 'if the rebase runs long, action=release when your push is up. A lock nobody renews for 20 minutes is takeable by the next '
      + 'worker, so a crash cannot strand the chain.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['acquire', 'renew', 'release'] },
        branch: { type: 'string', description: 'The branch you are about to rebase.' },
        repo: { type: 'string', description: 'owner/name; defaults to this ticket\'s repository.' },
        pr: { type: 'number', description: 'Your own pull request number, once it has one.' },
        basePr: { type: 'number', description: 'The pull request yours is stacked on, from its description.' },
        baseBranch: { type: 'string', description: 'The branch it rebases onto, when the stack names a branch.' },
      },
      required: ['action', 'branch'],
    },
    execute: (_id, args) => {
      const a = args as unknown as { action: string; branch: string; repo?: string; pr?: number; basePr?: number; baseBranch?: string }
      const repo = (a.repo ?? who.repo ?? '').trim()
      if (!repo) {
        return { isError: true, content: [{ type: 'text' as const, text: 'a chain lock needs the repository: pass repo as owner/name.' }] }
      }
      const req = { repo, thread: who.thread, holder: who.holder, branch: String(a.branch ?? '').trim(),
        ...(a.pr ? { pr: Number(a.pr) } : {}), ...(a.basePr ? { basePr: Number(a.basePr) } : {}),
        ...(a.baseBranch ? { baseBranch: a.baseBranch } : {}) }
      const text = a.action === 'release'
        ? releaseMessage(locks.release(req), req.branch)
        : acquireMessage(a.action === 'renew' ? locks.renew(req) : locks.acquire(req), req.branch, now())
      // A refusal is the tool doing its job, not an error to retry: the run must read the sentence, so it is the
      // answer, not `isError`.
      return { content: [{ type: 'text', text }] }
    },
  }
}
