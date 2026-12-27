/** The worker's side of the chain lock (agent-inbox#1315): a tool, so the refusal is words the worker reads mid-run. */
import type { AcquireResult, CheckResult, RebaseLock, RebaseLocks } from './stack.ts'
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
    return `lock held: chain ${result.chain}, branch ${branch}, fence ${result.fence}. Nobody else can take this chain while you hold it. `
      + `Rebase and push now. A lock goes stale ${minutes(20 * 60_000)} after its last word: call this tool with action=renew `
      + 'if your rebase runs long, action=check with your fence immediately before you push (a lock lost in the meantime means your rebase is over someone else\'s), '
      + 'and action=release when your push is up, so the next link is not left waiting.' + tookOver
  }
  if (!result.lock) {
    return `not renewed: no lock is held on chain ${result.chain}, so nothing is yours to renew. Take it with action=acquire first.`
  }
  const stale = result.lock.touchedAt !== result.lock.at
  return `refused: chain ${result.chain} is being rebased by someone else — ${held(result.lock)}. `
    + `Do not rebase, force-push, or touch ${branch}: a second rebase of the same chain overwrites the first, and the `
    + `first worker is pushing into it right now (${minutes(Math.max(0, nowMs - Date.parse(result.lock.touchedAt)))} ${stale ? 'since its last word' : 'since it took the lock'}). `
    + `The guard enforces this: while they hold the chain, a bash \`git rebase\` or force-push is refused for you too — `
    + `skipping the tool does not skip the lock. `
    + `Its link lands before yours — the chain rebases in the order its links land. `
    + `Report waiting with wakeInMinutes, and take the lock after ${utc(result.takeableAt ?? result.lock.touchedAt)}, `
    + `when a lock left untouched for ${minutes(20 * 60_000)} becomes takeable.`
}

export function releaseMessage(result: { released: boolean; chain: string; heldBy?: string; staleFence?: boolean }, branch: string): string {
  if (result.staleFence) {
    return `not released: your lock on chain ${result.chain} is a generation old${result.heldBy ? ` — ${result.heldBy} holds it now` : ''}. Your work is done; the chain is not yours to give back.`
  }
  if (!result.released) {
    return `not released: chain ${result.chain} is held by ${result.heldBy}, not by you. Your work is done — a lock you no longer hold is theirs to give up, and taking it back from them is the collision this prevents.`
  }
  return `released: chain ${result.chain} is free, and ${branch} is yours to leave. Report the result; the worker on the link above is woken when your pull request merges.`
}

/** Read with a push already queued: name the new holder, name the rebase as the stale part, give one next action. */
export function checkMessage(result: CheckResult, branch: string): string {
  if (result.current) return `lock is yours: chain ${result.chain} at fence ${result.fence}. Push ${branch}.`
  const fence = result.fence === undefined ? '' : ` (your lock, fence ${result.fence},)`
  if (result.holder) {
    return `STOP — do not push ${branch}. Chain ${result.chain} is not yours any more${fence} it belongs to ${result.holder}`
      + `${result.tookOverAt ? ` since ${utc(result.tookOverAt)}` : ''}, who took it after 20 quiet minutes. Your rebase sits on a base that has moved:`
      + ' force-pushing it overwrites their work. Report waiting with wakeInMinutes, or take the chain with action=acquire once theirs lands,\n'
      + 'and rebase onto the current base before you push again.'
  }
  return `STOP — do not push ${branch} as it stands. Your lock on chain ${result.chain} ran out${fence} nobody has taken the chain,`
    + ' so nothing collides yet, but 20 minutes passed without a word and your base may have moved. Call action=acquire (the chain is free),'
    + ' re-read your base, rebase if it moved, then push.'
}

export function chainRebaseLockTool(locks: RebaseLocks, who: ChainIdentity, now: () => number = () => Date.now()): ReportTool {
  return {
    name: 'chain_rebase_lock', label: 'Take the chain rebase lock',
    description: 'Take the exclusive rebase lock on a stacked pull-request chain before rebasing it. Two workers cannot hold one '
      + 'chain: the second is refused and must not touch the branch. Use it whenever a stacked pull request (its description says '
      + '"Stacked on #N") needs a rebase onto its base. basePr is the pull request number it is stacked on — from that prose — and '
      + 'baseBranch the branch it rebases onto when the stack names a branch, not a number. Call action=acquire first, action=renew '
      + 'if the rebase runs long, action=check with the fence it granted immediately before you push, action=release when your push '
      + 'is up. A lock nobody renews for 20 minutes is takeable by the next worker, so a crash cannot strand the chain — and if it '
      + 'runs out under you, action=check is what tells you before the push, not after.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['acquire', 'renew', 'check', 'release'] },
        branch: { type: 'string', description: 'The branch you are about to rebase.' },
        repo: { type: 'string', description: 'owner/name; defaults to this ticket\'s repository.' },
        pr: { type: 'number', description: 'Your own pull request number, once it has one.' },
        basePr: { type: 'number', description: 'The pull request yours is stacked on, from its description.' },
        baseBranch: { type: 'string', description: 'The branch it rebases onto, when the stack names a branch.' },
        fence: { type: 'number', description: 'The fence from your acquire/renew grant, for action=check.' },
      },
      required: ['action', 'branch'],
    },
    execute: (_id, args) => {
      const a = args as unknown as { action: string; branch: string; repo?: string; pr?: number; basePr?: number; baseBranch?: string; fence?: number }
      const repo = (a.repo ?? who.repo ?? '').trim()
      if (!repo) {
        return { isError: true, content: [{ type: 'text' as const, text: 'a chain lock needs the repository: pass repo as owner/name.' }] }
      }
      const req = { repo, thread: who.thread, holder: who.holder, branch: String(a.branch ?? '').trim(),
        ...(a.pr ? { pr: Number(a.pr) } : {}), ...(a.basePr ? { basePr: Number(a.basePr) } : {}),
        ...(a.baseBranch ? { baseBranch: a.baseBranch } : {}),
        ...(a.fence !== undefined && Number.isFinite(Number(a.fence)) ? { fence: Number(a.fence) } : {}) }
      const text = a.action === 'release' ? releaseMessage(locks.release(req), req.branch)
        : a.action === 'check' ? checkMessage(locks.check(req), req.branch)
        : acquireMessage(a.action === 'renew' ? locks.renew(req) : locks.acquire(req), req.branch, now())
      // A refusal is the tool doing its job, not an error to retry: the run must read the sentence, so it is the
      // answer, not `isError`.
      return { content: [{ type: 'text', text }] }
    },
  }
}

/** A worker's bash command that rewrites shared history: a rebase, or the force-push that lands it over theirs. */
export const REBASE_COMMAND = /\bgit\s+rebase\b/
export const FORCE_PUSH_COMMAND = /\bgit\s+push\b[^;&|]*(--force(-with-lease)?\b|\s-f\b)/

/** The lock made unconditional (agent-inbox#2126): a worker that skipped the tool rebased over the holder, so the
 *  guard denies that bash call unless `heldBy` names this session — the same holder id the tool records, which is
 *  why worker-role hands the tool and the guard one identity. */
export function unlockedRebaseGuard(pi: { on(event: string, handler: (event?: unknown) => unknown): unknown },
                                    locks: RebaseLocks, who: ChainIdentity): void {
  pi.on('tool_call', (event?: unknown) => {
    const call = event as { toolName?: string; input?: Record<string, unknown> }
    if (call.toolName !== 'bash') return
    const command = typeof call.input?.command === 'string' ? call.input.command : ''
    if (!REBASE_COMMAND.test(command) && !FORCE_PUSH_COMMAND.test(command)) return
    if (locks.heldBy(who.holder)) return
    return { block: true, reason: `refused: ${who.holder} holds no chain rebase lock, and this command rebases or force-pushes. `
      + 'Two workers rebasing one stacked chain overwrite each other, and the second force-push lands a diff no CI built together. '
      + 'Call chain_rebase_lock with action=acquire first (your branch, and basePr/baseBranch for what it sits on): the guard '
      + 'stands down the moment the chain is yours, and action=release gives it back when your push is up.' }
  })
}
