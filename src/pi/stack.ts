/**
 * A stacked pull-request chain: one exclusive rebase lock per chain, and the wake that tells the link above
 * that the link below landed (agent-inbox#1315).
 *
 * A stack says its landing order in prose — `cubist#62`: "Stacked on #61 (base branch)" — and every link's
 * worker decides on its own when to rebase. Nothing stopped two workers rebasing the same link at once (each
 * force-pushing over the other's rebase) and nothing told the next link that the one below had landed, so a
 * person relayed that news by hand: measured 2026-12-02, the cited pair landed 2 h 39 m apart.
 *
 * The router's own store is the lock keeper. `SqliteRepositories.atomic` is a `BEGIN IMMEDIATE` transaction,
 * so a read-then-write acquire here is exclusive across processes — the router's, and every worker's — with no
 * new service and no new process. A worker holds the lock only while it is rebasing; the bound below is what
 * stops a dead holder from stranding the chain.
 */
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
  kv: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void }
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

const iso = (ms: number): string => new Date(ms).toISOString()

/**
 * The lock keeper. Every method is one transaction on the router's store, so two workers asking in the same
 * second cannot both be told yes: the second reads the record the first wrote.
 */
export class RebaseLocks {
  constructor(private readonly store: StackStore, private readonly clock: () => string = () => new Date().toISOString(),
              private readonly warn?: (event: string, fields: Record<string, unknown>) => void) {}

  get links(): Record<string, ChainLink> { return this.store.kv.get<Record<string, ChainLink>>(LINKS_KEY) ?? {} }
  get locks(): Record<string, RebaseLock> { return this.store.kv.get<Record<string, RebaseLock>>(LOCKS_KEY) ?? {} }

  private write(links: Record<string, ChainLink>, locks: Record<string, RebaseLock>): void {
    this.store.kv.set(LINKS_KEY, links)
    this.store.kv.set(LOCKS_KEY, locks)
  }

  /** The chain a request lands on, as the next acquire would compute it. */
  chainOf(req: { repo: string; basePr?: number | undefined; baseBranch?: string | undefined; branch: string }): string {
    return resolveChain(this.links, req.repo, req)
  }

  /**
   * Take the chain's lock. Held by the caller: granted, refused with the holder's name and the minute the lock
   * is takeable, or granted as a takeover of a lock nobody touched for `REBASE_LOCK_STALE_MS`. The record of
   * the link is written in the same transaction, so the chain the merge wake reads is the chain the lock was taken on.
   */
  acquire(req: { repo: string; thread: string; holder: string; branch: string; pr?: number; basePr?: number; baseBranch?: string }): AcquireResult {
    const run = (): AcquireResult => {
      const now = this.clock()
      const links = this.links
      const chain = resolveChain(links, req.repo, req)
      const locks = this.locks
      const held = locks[chain]
      const ms = Date.parse(now)
      if (held && held.holder !== req.holder && ms - Date.parse(held.touchedAt) < REBASE_LOCK_STALE_MS) {
        return { granted: false, chain, lock: held, heldForMs: ms - Date.parse(held.touchedAt),
          takeableAt: iso(Date.parse(held.touchedAt) + REBASE_LOCK_STALE_MS) }
      }
      const tookOver = held && held.holder !== req.holder ? held.holder : undefined
      const lock: RebaseLock = {
        chain, holder: req.holder, thread: req.thread, branch: req.branch,
        // A takeover by the same holder keeps the original `at`: the chain has been its work all along.
        at: held && (held.holder === req.holder) ? held.at : now,
        touchedAt: now,
        ...(tookOver ? { tookOver: { from: tookOver, at: now } } : {}),
      }
      locks[chain] = lock
      links[linkKey({ repo: req.repo, pr: req.pr, thread: req.thread })] = {
        key: linkKey({ repo: req.repo, pr: req.pr, thread: req.thread }), repo: req.repo, thread: req.thread,
        branch: req.branch, chain, holder: req.holder, at: held?.at ?? now, touchedAt: now,
        ...(req.pr ? { pr: req.pr } : {}), ...(req.basePr ? { basePr: req.basePr } : {}),
        ...(req.baseBranch ? { baseBranch: req.baseBranch } : {}),
      }
      this.write(links, locks)
      if (tookOver) this.warn?.('stack.lock_taken_over', { chain, from: tookOver, by: req.holder, staleMs: REBASE_LOCK_STALE_MS })
      return { granted: true, chain, lock, ...(tookOver ? { tookOver } : {}) }
    }
    return this.store.atomic ? this.store.atomic(run) : run()
  }

  /** The holder's own heartbeat: moves the stale clock and says the chain is still its work. */
  renew(req: { repo: string; thread: string; holder: string; branch: string; pr?: number; basePr?: number; baseBranch?: string }): AcquireResult {
    const run = (): AcquireResult => {
      const now = this.clock()
      const chain = resolveChain(this.links, req.repo, req)
      const locks = this.locks
      const held = locks[chain]
      if (!held) return { granted: false, chain }
      if (held.holder !== req.holder && Date.parse(now) - Date.parse(held.touchedAt) < REBASE_LOCK_STALE_MS) {
        return { granted: false, chain, lock: held, heldForMs: Date.parse(now) - Date.parse(held.touchedAt),
          takeableAt: iso(Date.parse(held.touchedAt) + REBASE_LOCK_STALE_MS) }
      }
      const tookOver = held.holder !== req.holder ? held.holder : undefined
      locks[chain] = { ...held, holder: req.holder, branch: req.branch, thread: req.thread, touchedAt: now,
        ...(tookOver ? { tookOver: { from: tookOver, at: now } } : {}) }
      this.store.kv.set(LOCKS_KEY, locks)
      if (tookOver) this.warn?.('stack.lock_taken_over', { chain, from: tookOver, by: req.holder, staleMs: REBASE_LOCK_STALE_MS })
      return { granted: true, chain, lock: locks[chain], ...(tookOver ? { tookOver } : {}) }
    }
    return this.store.atomic ? this.store.atomic(run) : run()
  }

  /**
   * Give the chain back. Only the holder releases it — a worker that lost the lock to a takeover must not be
   * able to free the chain out from under the worker that now holds it.
   */
  release(req: { repo: string; holder: string; chain?: string; basePr?: number | undefined; baseBranch?: string | undefined; branch: string }):
    { released: boolean; chain: string; heldBy?: string } {
    const run = (): { released: boolean; chain: string; heldBy?: string } => {
      const chain = req.chain ?? this.chainOf({ repo: req.repo, basePr: req.basePr, baseBranch: req.baseBranch, branch: req.branch })
      const locks = this.locks
      const held = locks[chain]
      if (!held) return { released: true, chain }
      if (held.holder !== req.holder) return { released: false, chain, heldBy: held.holder }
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
      if (locks[link.chain]?.thread === link.thread) {
        delete locks[link.chain]
        this.store.kv.set(LOCKS_KEY, locks)
      }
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
