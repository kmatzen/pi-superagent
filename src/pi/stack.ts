/**
 * A stacked pull-request chain: one exclusive rebase lock per chain, and the wake that tells the link above
 * that the link below landed (agent-inbox#1315).
 *
 * A stack says its landing order in prose — `cubist#62`: "Stacked on #61 (base branch)" — and every link's
 * worker decides on its own when to rebase. Nothing stopped two workers rebasing the same link at once (each
 * force-pushing over the other's rebase) and nothing told the next link that the one below had landed, so a
 * person relayed that news by hand: measured 2026-12-02, the cited pair landed 2 h 39 m apart.
 *
 * The router's own store is the lock keeper, on the lease the core already has (`Locks`, core/lock.ts) taken
 * inside `SqliteRepositories.atomic` — a `BEGIN IMMEDIATE` transaction — which is what makes it exclusive across
 * processes: the router's, and every worker's. No new service, no new process, and no second lock primitive.
 * A worker holds the lock only while it is rebasing; the bound below is what stops a dead holder from
 * stranding the chain.
 */
import { Locks } from '../core/index.ts'
import { SqliteRepositories } from './store.ts'
import type { PullRef } from './pulls.ts'

/**
 * How long a lock may go untouched before the next worker may take it: 20 minutes. A living holder renews by
 * acquiring again, and a renew moves the clock, so the bound only ever fires on a holder that stopped
 * speaking — killed, crashed, or a worker that forgot to release. It is the worker's own longest ordinary
 * step (a rebase, a push, a report) with room to spare, and short enough that a chain never waits a shift.
 */
export const REBASE_LOCK_STALE_MS = 20 * 60_000

/** How far up a chain the root walk climbs before it gives up: a stack deeper than this is a cycle, not a stack. */
export const MAX_CHAIN_HOPS = 12

export const LOCKS_KEY = 'router:stack-locks'
export const LINKS_KEY = 'router:stack-links'

/** The part of the store this file needs; `SqliteRepositories` satisfies it, and a test can hand a Map. */
export interface StackStore {
  kv: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void; delete(key: string): void }
  /** Serializes the read-then-write of one acquire. Optional so an in-memory test store can omit it. */
  atomic?<T>(work: () => T): T
}

/** One link of a chain, as its own worker stated it. Keyed by `linkKey`. */
export interface ChainLink {
  key: string
  repo: string
  /** The ticket's thread (`#62`), which is how the router finds the ticket again: a worker knows its issue number,
   *  not the router's ticket id. */
  thread: string
  /** The branch this link rebases. */
  branch: string
  chain: string
  /** This link's own pull request, once it has one. */
  pr?: number
  /** The pull request it is stacked on, from the prose. Absent means its base is the trunk: the chain's root. */
  basePr?: number
  baseBranch?: string
  /** Who holds it: the words the refusal says back. */
  holder: string
  at: string
  touchedAt: string
}

/** The lock itself, keyed by chain. One record per chain is the whole exclusion. */
export interface RebaseLock {
  chain: string
  holder: string
  thread: string
  branch: string
  /** When this holder took it. */
  at: string
  /** When this holder last spoke. The stale bound is measured from here, so a living holder cannot be taken. */
  touchedAt: string
  /** When the lease runs out and the next worker may take the chain. */
  takeableAt?: string
  /** Its generation, passed back at `check`; absent on records written before fencing, which fall back to the name. */
  fence?: number
  /** The holder this one displaced, and when: the audit trail of a takeover. */
  tookOver?: { from: string; at: string }
}

export interface AcquireResult {
  granted: boolean
  chain: string
  lock?: RebaseLock
  /** Set on a refusal: the chain, the holder, and the minute the lock becomes takeable. */
  heldForMs?: number
  takeableAt?: string
  tookOver?: string
  /** Pass it back at `check` before the push. */
  fence?: number
}

/** What `check` says about one worker's own lock, at the minute before it takes the step it took the lock for. */
export interface CheckResult {
  current: boolean
  chain: string
  holder?: string
  /** The chain is open, and the caller's rebase is still stale: open is not safe. */
  open?: boolean
  tookOverAt?: string
  fence?: number
}

export const lower = (s: string): string => s.toLowerCase()

/** A link's identity: its pull request when it has one, its ticket before that. */
export const linkKey = (ref: { repo: string; pr?: number | undefined; thread?: string | undefined }): string =>
  ref.pr ? `pr:${lower(ref.repo)}#${ref.pr}` : `thread:${ref.thread ?? ''}`

/**
 * The chain a link belongs to: the identity every worker rebasing that chain reaches on its own. It is the
 * topmost link the router knows, so `#63` (stacked on `#62`, which is stacked on `#61`) and `#62` both land on
 * `repo#61`. A link whose base has no record stops the walk there — the base is the top of what is known — and
 * a link with no base PR at all is keyed by its base branch, which is what a trunk-based chain names in prose.
 * `base` is the verified base — what `verifyBase` read off GitHub, not the worker's prose: a chain keyed on a
 * typed number is a chain nobody else resolves to, the collision this file exists to stop (agent-inbox#2127).
 */
export function resolveChain(links: Record<string, ChainLink>, repo: string,
                             base: { basePr?: number | undefined; baseBranch?: string | undefined; branch: string }): string {
  const norm = lower(repo)
  if (!base.basePr) return `${norm}:${lower(base.baseBranch ?? base.branch)}`
  let pr = base.basePr
  const seen = new Set<number>()
  for (let hop = 0; hop < MAX_CHAIN_HOPS; hop++) {
    const up = links[`pr:${norm}#${pr}`]
    if (!up || seen.has(pr)) break
    seen.add(pr)
    if (!up.basePr || !up.pr) return `${norm}#${up.pr ?? pr}`
    pr = up.basePr
  }
  return `${norm}#${pr}`
}

/** The floor's name in the router's lock table: one per chain, so the chain is what two workers collide on. */
export const rebaseLockName = (chain: string): string => `rebase:${chain}`

/** The refs the chain tool reads for a pull request: where its branch sits (`base.ref`) and what it carries (`head.ref`). */
export interface PullRefs {
  baseRef?: string
  headRef?: string
}

/**
 * The base as the tool states it after checking the worker's number against GitHub: `base` is what `resolveChain`
 * gets, and `chain` pins the key the base link's own worker locks on, so the stack and its root collide on one
 * key. `ok: false` carries the base GitHub reports — the PR whose head branch it is, when known — to correct in one read.
 */
export type VerifiedBase =
  | { ok: true; base: { basePr?: number; baseBranch?: string }; baseRef: string; chain?: string }
  | { ok: false; statedPr?: number; statedBranch?: string; baseRef: string; basePr?: number }

/**
 * Check the stated base against the base GitHub reports for the worker's pull request (agent-inbox#2127): a
 * mistyped prose number is *granted* today, keying the lock on a chain nobody is rebasing — two workers, one
 * branch, both told "nobody else can take this chain", so the chain keys from the read. `undefined` is a gh
 * outage: the stated words stand, because an unreadable GitHub must not strand a chain with locks to hand out.
 */
export function verifyBase(links: Record<string, ChainLink>, repo: string, read: PullRefs | undefined,
                           arg: { basePr?: number; baseBranch?: string }, statedHeadRef?: string): VerifiedBase | undefined {
  if (!read?.baseRef) return undefined
  const baseRef = read.baseRef
  const base = lower(baseRef)
  const onBase = Object.values(links).find(l => lower(l.repo) === lower(repo) && l.pr && l.branch && lower(l.branch) === base)
  const mismatch = (stated: { statedPr?: number; statedBranch?: string }): VerifiedBase =>
    ({ ok: false, ...stated, baseRef, ...(onBase?.pr ? { basePr: onBase.pr } : {}) })
  if (arg.baseBranch && lower(arg.baseBranch) !== base) return mismatch({ statedBranch: arg.baseBranch })
  if (arg.basePr && statedHeadRef && lower(statedHeadRef) !== base) return mismatch({ statedPr: arg.basePr })
  return { ok: true, base: onBase?.pr ? { basePr: onBase.pr } : { baseBranch: baseRef },
    baseRef, ...(onBase?.chain ? { chain: onBase.chain } : {}) }
}

/**
 * The lock keeper. The lease is `Locks` (core/lock.ts) — the same floor the merge floor stands on — taken inside
 * the store's write lock, so two workers asking in the same second cannot both be told yes. What this file adds is
 * the chain: the identity every worker rebasing that stack reaches on its own, the record of which link is stacked
 * on which, and the words a refusal says back. `locks` is that narration; the lease under it is the authority.
 */
export class RebaseLocks {
  private readonly leases: Locks

  constructor(private readonly store: StackStore, private readonly clock: () => string = () => new Date().toISOString(),
              private readonly warn?: (event: string, fields: Record<string, unknown>) => void) {
    this.leases = new Locks(store.kv, clock)
  }

  get links(): Record<string, ChainLink> { return this.store.kv.get<Record<string, ChainLink>>(LINKS_KEY) ?? {} }
  get locks(): Record<string, RebaseLock> { return this.store.kv.get<Record<string, RebaseLock>>(LOCKS_KEY) ?? {} }

  private write(links: Record<string, ChainLink>, locks: Record<string, RebaseLock>): void {
    this.store.kv.set(LINKS_KEY, links)
    this.store.kv.set(LOCKS_KEY, locks)
  }

  /** The lease's own words for a holder this file has no record of, so a refusal still names a name. */
  private said(chain: string, owner: string, at: string, until: string): RebaseLock {
    return { chain, holder: owner, thread: '', branch: '', at, touchedAt: at, takeableAt: until }
  }

  /** The chain a request lands on, as the next acquire would compute it. */
  chainOf(req: { repo: string; basePr?: number | undefined; baseBranch?: string | undefined; branch: string }): string {
    return resolveChain(this.links, req.repo, req)
  }

  /**
   * Take the chain's lock. The floor is the core's `Locks`, taken inside the store's write lock: held by the
   * caller (granted), refused with the holder's name and the minute the lease runs out, or granted as a takeover
   * of a lease nobody renewed for `REBASE_LOCK_STALE_MS`. The record of the link is written in the same
   * transaction, so the chain the merge wake reads is the chain the lock was taken on.
   */
  acquire(req: { repo: string; thread: string; holder: string; branch: string; pr?: number; basePr?: number; baseBranch?: string;
                 /** The chain the tool resolved from the GitHub read; it wins over the prose the args carry. */ chain?: string }): AcquireResult {
    const run = (): AcquireResult => {
      const now = this.clock()
      const links = this.links
      const chain = req.chain ?? resolveChain(links, req.repo, req)
      const name = rebaseLockName(chain)
      const locks = this.locks
      const held = this.leases.held(name)
      const ms = Date.parse(now)
      if (held && held.owner !== req.holder) {
        const record = locks[chain]
        return { granted: false, chain, lock: record ?? this.said(chain, held.owner, held.at, held.until),
          heldForMs: ms - Date.parse(held.at), takeableAt: held.until }
      }
      const tookOver = locks[chain] && locks[chain]!.holder !== req.holder && !held ? locks[chain]!.holder : undefined
      const lease = this.leases.acquire(name, req.holder, `${req.branch} rebases ${chain}`, REBASE_LOCK_STALE_MS)
      // The lease is gone between the read and the take: someone won it in this transaction's window.
      if (!lease) return { granted: false, chain, ...(this.leases.held(name) ? { takeableAt: this.leases.held(name)!.until } : {}) }
      const heldRecord = locks[chain]
      const lock: RebaseLock = {
        chain, holder: req.holder, thread: req.thread, branch: req.branch,
        // A takeover by the same holder keeps the original `at`: the chain has been its work all along.
        at: heldRecord && heldRecord.holder === req.holder ? heldRecord.at : now,
        touchedAt: now, takeableAt: lease.until, fence: lease.fence,
        ...(tookOver ? { tookOver: { from: tookOver, at: now } } : {}),
      }
      locks[chain] = lock
      links[linkKey({ repo: req.repo, pr: req.pr, thread: req.thread })] = {
        key: linkKey({ repo: req.repo, pr: req.pr, thread: req.thread }), repo: req.repo, thread: req.thread,
        branch: req.branch, chain, holder: req.holder, at: heldRecord?.at ?? now, touchedAt: now,
        ...(req.pr ? { pr: req.pr } : {}), ...(req.basePr ? { basePr: req.basePr } : {}),
        ...(req.baseBranch ? { baseBranch: req.baseBranch } : {}),
      }
      this.write(links, locks)
      if (tookOver) this.warn?.('stack.lock_taken_over', { chain, from: tookOver, by: req.holder, staleMs: REBASE_LOCK_STALE_MS })
      return { granted: true, chain, lock, fence: lease.fence, ...(tookOver ? { tookOver } : {}) }
    }
    return this.store.atomic ? this.store.atomic(run) : run()
  }

  /** The holder's own heartbeat: extends its lease and says the chain is still its work. */
  renew(req: { repo: string; thread: string; holder: string; branch: string; pr?: number; basePr?: number; baseBranch?: string; chain?: string }): AcquireResult {
    const run = (): AcquireResult => {
      const now = this.clock()
      const chain = req.chain ?? resolveChain(this.links, req.repo, req)
      const name = rebaseLockName(chain)
      const locks = this.locks
      const held = this.leases.held(name)
      const record = locks[chain]
      if (!held && !record) return { granted: false, chain }
      if (held && held.owner !== req.holder) {
        return { granted: false, chain, lock: record ?? this.said(chain, held.owner, held.at, held.until),
          heldForMs: Date.parse(now) - Date.parse(held.at), takeableAt: held.until }
      }
      const tookOver = record && record.holder !== req.holder && !held ? record.holder : undefined
      const lease = this.leases.acquire(name, req.holder, `${req.branch} rebases ${chain}`, REBASE_LOCK_STALE_MS)
      // The lease is gone between the read and the take: someone won it in this transaction's window.
      if (!lease) return { granted: false, chain, ...(this.leases.held(name) ? { takeableAt: this.leases.held(name)!.until } : {}) }
      locks[chain] = { chain, holder: req.holder, thread: req.thread, branch: req.branch, at: now, touchedAt: now,
        takeableAt: lease.until, fence: lease.fence, ...(tookOver ? { tookOver: { from: tookOver, at: now } } : {}) }
      this.store.kv.set(LOCKS_KEY, locks)
      if (tookOver) this.warn?.('stack.lock_taken_over', { chain, from: tookOver, by: req.holder, staleMs: REBASE_LOCK_STALE_MS })
      return { granted: true, chain, lock: locks[chain], fence: lease.fence, ...(tookOver ? { tookOver } : {}) }
    }
    return this.store.atomic ? this.store.atomic(run) : run()
  }

  /** The holder's commit-point probe: a lease runs out 20 minutes after its last word, and a rebase that outlived
   *  it ends in a force-push, not a release. Reads, never renews: a check that renewed would park a holder forever. */
  check(req: { repo: string; holder: string; thread?: string; pr?: number; branch?: string; basePr?: number | undefined;
               baseBranch?: string | undefined; fence?: number }): CheckResult {
    // The caller's link record names the chain it locked; recomputing needs prose the worker does not carry to its push.
    const chain = (req.thread ? this.links[linkKey({ repo: req.repo, pr: req.pr, thread: req.thread })]?.chain : undefined)
      ?? this.chainOf({ repo: req.repo, basePr: req.basePr, baseBranch: req.baseBranch, branch: req.branch ?? '' })
    const name = rebaseLockName(chain)
    const mine = this.leases.current(name, req.holder, req.fence)
    if (mine) return { current: true, chain, fence: mine.fence }
    const held = this.leases.held(name)
    const record = this.locks[chain]
    this.warn?.('stack.check_stale', { chain, by: req.holder, fence: req.fence, now: held?.owner ?? 'nobody' })
    return { current: false, chain, ...(held ? { holder: held.owner } : { open: true }),
      ...(record?.tookOver ? { tookOverAt: record.tookOver.at } : {}),
      ...(req.fence !== undefined ? { fence: req.fence } : {}) }
  }

  /**
   * Give the chain back. Only the holder releases it — a worker that lost the lock to a takeover must not be
   * able to free the chain out from under the worker that now holds it.
   */
  release(req: { repo: string; holder: string; chain?: string; basePr?: number | undefined; baseBranch?: string | undefined; branch: string; fence?: number }):
    { released: boolean; chain: string; heldBy?: string; staleFence?: boolean } {
    const run = (): { released: boolean; chain: string; heldBy?: string; staleFence?: boolean } => {
      const chain = req.chain ?? this.chainOf({ repo: req.repo, basePr: req.basePr, baseBranch: req.baseBranch, branch: req.branch })
      const locks = this.locks
      const held = this.leases.held(rebaseLockName(chain))
      if (held && held.owner !== req.holder) return { released: false, chain, heldBy: held.owner }
      const record = locks[chain]
      if (req.fence !== undefined && record?.fence !== undefined && record.fence !== req.fence) {
        return { released: false, chain, ...(record.holder ? { heldBy: record.holder } : {}), staleFence: true }
      }
      this.leases.release(rebaseLockName(chain), req.holder)
      delete locks[chain]
      this.store.kv.set(LOCKS_KEY, locks)
      return { released: true, chain }
    }
    return this.store.atomic ? this.store.atomic(run) : run()
  }

  /** The chain a merged link belongs to, as its own worker recorded it. */
  chainOfPull(pull: PullRef): ChainLink | undefined {
    return this.links[linkKey({ repo: pull.repo, pr: pull.number })]
  }

  /** The merge landed the link: its lock is spent, whether or not its worker is still around to hand it back. */
  releaseForPull(pull: PullRef): void {
    const run = (): void => {
      const link = this.chainOfPull(pull)
      if (!link) return
      const locks = this.locks
      if (locks[link.chain]?.thread !== link.thread) return
      this.leases.release(rebaseLockName(link.chain), locks[link.chain]!.holder)
      delete locks[link.chain]
      this.store.kv.set(LOCKS_KEY, locks)
    }
    if (this.store.atomic) this.store.atomic(run); else run()
  }
}

/** Open the keeper on the router's own database file. A worker closes it when its session ends. */
export function openRebaseLocks(file: string, clock?: () => string,
                                warn?: (event: string, fields: Record<string, unknown>) => void): RebaseLocks & { close(): void } {
  const repos = new SqliteRepositories(file)
  const locks = new RebaseLocks(repos, clock, warn)
  return Object.assign(locks, { close: () => { try { repos.close() } catch { /* already gone */ } } })
}

/** One thread to wake, with every one of its links that this merge unblocked. */
export interface StackWake {
  thread: string
  links: ChainLink[]
}

export interface StackWakePorts {
  /** A ticket that ended has nobody to call back. */
  live(thread: string): boolean
  wake(wake: StackWake, merged: PullRef, at: string): void
}

/**
 * The links sitting directly above a merged pull request: the ones whose stated base is the link that landed.
 * Their workers are the ones that cannot see the news on their own — a stack's prose names the link below, and
 * nothing in GitHub says "your base moved".
 */
export function linksAbove(links: Record<string, ChainLink>, merged: PullRef): ChainLink[] {
  return Object.values(links).filter(l => l.repo.toLowerCase() === lower(merged.repo) && l.basePr === merged.number)
}

/**
 * Call the workers above a merge, one wake per thread: three links of one ticket stacked on one merged link
 * collapse into a single wake, not a storm (the fan-out that made the router's own merge notice a per-pass
 * problem, `mergedPart`). Returns the wakes it sent, so the caller can log and test them.
 */
export function wakeStackAbove(links: Record<string, ChainLink>, merged: PullRef, ports: StackWakePorts,
                               at: string = new Date().toISOString()): StackWake[] {
  const byThread = new Map<string, ChainLink[]>()
  for (const link of linksAbove(links, merged)) {
    if (!link.thread || !ports.live(link.thread)) continue
    byThread.set(link.thread, [...(byThread.get(link.thread) ?? []), link])
  }
  const sent: StackWake[] = []
  for (const [thread, group] of [...byThread.entries()].sort()) {
    const wake: StackWake = { thread, links: group }
    ports.wake(wake, merged, at)
    sent.push(wake)
  }
  return sent
}
