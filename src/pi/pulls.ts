/** A ticket's pull requests: their threads, their state, and what people say on those outside the watched repository. */
import { createHash } from 'node:crypto'
import { isListed } from './authors.ts'
import { CURSOR_LAG_MS, REPLY_MARKER, type IngestSurface, type IssueComment, type PositionStore, type PrReview } from './source-github.ts'
import { countCredentials, redactCredentials } from './git-credentials.ts'
import { isUnreadablePull } from './gh-api.ts'
import type { Ticket, ThreadRef, Trigger } from '../core/index.ts'

export interface PullRef { repo: string; number: number }

export interface PullState {
  open: boolean
  merged: boolean
  /** GitHub's own verdict, and `null` while GitHub is still computing it. `false` is a merge conflict: nobody
   *  spoke on the thread, so no comment path fires, and a finished, unmergeable pull request sits unseen. */
  mergeable?: boolean | null
  createdAt: string
  closedAt?: string
  /** For the status a person reads: GitHub's title, draft flag, merge readiness (`mergeable_state`), and who merged. */
  title?: string
  draft?: boolean
  mergeableState?: string
  mergedBy?: string
  /** The commit the checks run on, and the commit a review is about: the same head is the same work. It comes
   *  free with the pull read, and it is the key a check state belongs to. */
  headSha?: string
  /** The branches this pull points at, free with the same read: a sibling based on this head lands after it, and the report path orders the stack by them (agent-inbox#2131). */
  baseRef?: string
  headRef?: string
  /** Auto-merge is armed, so green checks land the pull request by themselves. */
  autoMergeArmed?: boolean
  /** Comments people left on it: the conversation count, inline review comments included. */
  comments?: number
  /** GitHub's own last-touch stamp, which a submitted review moves. */
  updatedAt?: string
  /** The last check state this router saw and the SHA it belongs to: remembered so a finished CI cannot fire twice. */
  checks?: { sha: string; state: ChecksState }
}

/** GitHub's rollup of a commit's checks. `none` = GitHub has no checks on it, so nothing will ever finish. */
export type ChecksState = 'pending' | 'passed' | 'failed' | 'none'

export interface ReviewComment { path: string; line?: number; body: string; url: string }

export interface PullApi {
  /** Undefined when GitHub has no such pull request. A read this account cannot make — a private repository it
   *  cannot see, which GitHub answers with 404 — throws: the state is unknown, not absent. */
  pull(repo: string, number: number): Promise<PullState | undefined>
  comments(repo: string, number: number, since?: string): Promise<IssueComment[]>
  reviews(repo: string, number: number): Promise<PrReview[]>
  /** One review's comments on the code. */
  reviewComments?(repo: string, number: number, reviewId: number): Promise<ReviewComment[]>
  /** The combined check state of one commit, asked only for a head whose state is not already known. */
  checks?(repo: string, sha: string): Promise<ChecksState>
}

// URLs only: `#5` or `owner/repo#5` may be an issue, whose thread never merges, so its ticket would wait forever.
export function parsePull(text: string): PullRef | undefined {
  const match = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?(?:[?#].*)?$/i.exec(text.trim())
  return match ? { repo: match[1]!, number: Number(match[2]) } : undefined
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()

/** A pull request in the watched repository is the source's own `#N` thread, so its comments and reviews arrive there. */
export const threadOfPull = (pull: PullRef, home: string): ThreadRef =>
  ({ source: 'github', id: same(pull.repo, home) ? `#${pull.number}` : `${pull.repo.toLowerCase()}#${pull.number}` })

/** Any GitHub thread id, an issue's or a pull request's: `#N` in the watched repository, `owner/repo#N` elsewhere. */
export function parseThread(id: string, home: string): PullRef | undefined {
  const match = /^(?:([\w.-]+\/[\w.-]+))?#(\d+)$/.exec(id)
  if (!match || (!match[1] && !home)) return undefined
  return { repo: match[1] ?? home, number: Number(match[2]) }
}

/**
 * The pull requests tickets are waiting on. A review read costs one call per pull, so the router reads these
 * and nothing else; it lives here because a follow's thread takes two shapes in the database
 * (`github:o/r#12`, and `github:#12` for the home repository) and that parsing must not be repeated at the
 * call site, where a missed shape silently returns an empty set and no review is ever read again.
 */
export function followedPulls(tickets: readonly Ticket[], home: string): PullRef[] {
  const out: PullRef[] = []
  for (const ticket of tickets) {
    for (const follow of ticket.follows ?? []) {
      if (follow.closed) continue
      const ref = follow.thread.startsWith('github:') ? parseThread(follow.thread.slice('github:'.length), home) : undefined
      if (ref && !out.some(p => p.repo === ref.repo && p.number === ref.number)) out.push(ref)
    }
  }
  return out
}

export const pullUrl = (pull: PullRef): string => `https://github.com/${pull.repo}/pull/${pull.number}`
/** GitHub sends /issues/N on to /pull/N, so this one link serves both. */
export const threadUrl = (id: string, home: string): string | undefined => {
  const target = parseThread(id, home)
  return target && `https://github.com/${target.repo}/issues/${target.number}`
}

export interface FollowerOptions {
  home: string
  api: PullApi
  openThreads(): ReadonlySet<string> | undefined
  positions: PositionStore
  self: string
  bots?: ReadonlySet<string>
  closed(thread: ThreadRef, pull: PullRef, outcome: 'merged' | 'closed', at: string, state?: PullState): void
  /** Every state a read returned, open or closed: the live status a ticket's tracker shows. */
  observed?(thread: ThreadRef, pull: PullRef, state: PullState): void
  /** A follow records a close GitHub denies: the pull request is open. Reopen the follow on the tickets waiting on
   *  it and return how many it reopened. Called on every read that finds a pull request open, so it is a no-op
   *  unless a recorded close is false; it posts nothing, because the router writing on a thread is what recruits a
   *  session (#309), and a repair of the router's own bookkeeping is not news to anyone. */
  reopened(thread: ThreadRef, pull: PullRef): number
  receive(trigger: Trigger): void
  warn(event: string, fields: Record<string, unknown>): void
  /** A followed pull request this account can **never** read: GitHub answers 404 for the repository, so the read
   *  fails identically forever. Called on every pass that finds it, so the router can say it where the operator
   *  reads — a ticket parked on such a pull request ends by nothing, and the log is not where they look. */
  blind?(thread: ThreadRef, pull: PullRef, problem: string): void
  /** A followed pull request's checks reached a final state on a head SHA (inbox#667). Detection lives in the
   *  pass that already reads the pull; who the outcome is for is the caller's, because only a ticket that asked for
   *  a check gets a session — CI churn recruited one worker 48 times on ticket #205. */
  checksSettled?(thread: ThreadRef, pull: PullRef, checks: { sha: string; state: ChecksState }, state: PullState): void
  /** Every checks answer, `pending` included — only settled ones reach `checksSettled`, so nothing stored said `pending`. */
  checksSeen?(thread: ThreadRef, pull: PullRef, checks: { sha: string; state: ChecksState }, state: PullState): void
  now?: () => number
  /** How often a thread is read: the pull poll's cadence, the watched repository's own threads included. A thread
   *  in the watched repository rides it only when the poll's open-thread list does not answer that thread — while
   *  the list answers it, the read is free and the poll has already made it. Three calls each read, against GitHub's
   *  hourly limit. */
  everyMs?: number
  /**
   * How long a thread that this account cannot read stays out of the queue. Measured 2026-11-10: 330 read
   * failures in 4000 log lines, 42 on one thread, because a 404 is a permanent answer for a private
   * repository and the follower asked again every interval, and again after each of the day's 96 restarts.
   * The burn is what tripped the hourly API limit, and a tripped limit blinds the reads that DO matter.
   * It is now also the gap between probes of a parked thread: the park itself is in the position store, so the
   * restart that used to erase the backoff no longer re-asks the question.
   */
  cooldownMs?: number
  /** How often one stuck merge conflict is repeated to its ticket. Default 6 h. */
  conflictEveryMs?: number
  /**
   * Most pull requests one pass reads, whatever is due. The 120 s budget above is wall-clock, so it binds only
   * while the loop keeps its cadence; when a tick is entered late, every follow is due at once and the pass pays
   * the whole fan-out (measured 2026-11-09: 41 follows, 12.1 s per pass). The cap makes a pass's cost a property
   * of this number, not of the backlog, and the rotation below guarantees the deferred reads go first next pass.
   */
  maxReads?: number
  /** Wall-clock ceiling on starting new reads in one pass: a `gh` call that hangs cannot hold the tick open. */
  budgetMs?: number
  /** Reads to run at once; unset, `readsAtOnce(due)`. The ceiling is a shared-box dial, not a tuning knob. */
  maxAtOnce?: number
}

// Four `gh` round trips (~0.9 s each) at a time finished a pass inside one tick when seven pulls were live, and
// the cap overlaps calls so it adds none (measured live 2026-11-07). It was never a number for 41 follows: at 4
// the pass is ~31 sequential round trips, which is the 12.1 s above. Scale it with the fan-out, and clamp at 16
// because this box is shared with the workers every `gh` call competes with.
const readsAtOnce = (due: number): number => Math.min(16, Math.max(4, Math.ceil(due / 8)))

/** What a finished rollup means for a ticket that is waiting on it (inbox#667). */
export type CheckReason = 'checks_failed' | 'checks_passed'

export interface CheckWakePorts {
  /** The time this ticket's worker asked for a check, undefined when it asked for nothing. */
  scheduled(ticketId: string): string | undefined
  /** The event is the check, so the timer goes. */
  spend(ticketId: string): void
  /** This ticket already got this news on this head SHA, so it is not recruited twice. */
  fired(ticketId: string, sha: string, reason: CheckReason): boolean
  mark(ticketId: string, sha: string, reason: CheckReason): void
  recruit(ticket: Ticket, pull: PullRef, checks: { sha: string; state: ChecksState }, reason: CheckReason, scheduledAt: string): void
  log(ticketId: string, reason: CheckReason, url: string): void
}

/**
 * Hand a finished check state to the tickets waiting on it, returning how many it called back. The operator's rules
 * (inbox#667) live here and nowhere else, and the timer a woken ticket had scheduled is spent, so the
 * fallback is left for what no event can see: a remote job, a person.
 */
export function wakeOnChecks(tickets: readonly Ticket[], thread: ThreadRef, pull: PullRef,
                             checks: { sha: string; state: ChecksState }, state: PullState, ports: CheckWakePorts): number {
  const reason: CheckReason | undefined = checks.state === 'failed' ? 'checks_failed'
    : checks.state === 'passed' && !state.autoMergeArmed ? 'checks_passed' : undefined
  if (!reason) return 0
  const key = `github:${thread.id}`
  let woke = 0
  for (const ticket of tickets) {
    if (ticket.ended || !ticket.follows?.some(f => f.thread === key && !f.closed)) continue
    const at = ports.scheduled(ticket.id)
    if (!at || ports.fired(ticket.id, checks.sha, reason)) continue
    ports.mark(ticket.id, checks.sha, reason)
    ports.spend(ticket.id)
    ports.recruit(ticket, pull, checks, reason, at)
    ports.log(ticket.id, reason, pullUrl(pull))
    woke += 1
  }
  return woke
}


/**
 * A state read that threw, in the position store, because the answer that causes it — a private repository this
 * account cannot see, which GitHub answers 404 — outlives every restart. Measured 2026-11-19 → 11-21: the
 * in-memory backoff this replaces cost one read and one WARN per unreadable thread per router start (92 WARNs in
 * 24 h out of 7 threads and 25 starts), and reset to zero on the restart that ended the backoff.
 */
export interface UnreadableRead {
  /** Consecutive failures: a read that works deletes this record, so the count is a streak, not a lifetime total. */
  fails: number
  /** Readable again at this pass time; 0 while the streak is short, because a blip is due on the next interval. */
  nextProbeAt: number
  /** The park was announced: the one escalation per park, so a probe that fails again says nothing. */
  announced?: boolean
  /** The last failure was the 404 on a repository this account cannot see: nothing this thread does can change that
   *  answer, so its recorded state is a note from a read that failed, never an observation. */
  blind?: boolean
}

/** The streak that stops being read as a bad minute: three is a network, four is a repository this account cannot see. */
export const PARK_AFTER_FAILURES = 4

export const unreadableKey = (id: string): string => `pulls:${id}:unreadable`

/** What one pass did, so the tick's log line can name its own cost. */
export interface ReconcileReport {
  /** Pull requests past their budget when the pass started. */
  due: number
  read: number
  /** Past their budget, left for a later pass by `maxReads` or `budgetMs`; a stalled cadence defers, it never drops. */
  deferred: number
  /** Reads running at once in this pass. */
  atOnce: number
}

/** Moving off the old id cursor, the reviews submitted this long ago are read again once: the ones it skipped are new. */
const REVIEW_CATCH_UP_MS = 6 * 3_600_000

/** A comment that opens with an HTML marker is one a tool keeps updating (a CI dashboard, a coverage bot), whoever's
 *  token posted it: it is automation, not the person, and it must not resume a ticket the way a person can. */
const MACHINE_WRITTEN = /^\s*<!--[\s\S]*?-->/

export class PullFollower {
  private readonly polled = new Map<string, number>()
  private readonly unreadable = new Set<string>()
  /** Threads whose blip has been complained about in this process; a parked thread is silent until it recovers. */
  private readonly unread = new Set<string>()
  /** Threads whose recorded close this process has already re-checked. A close is a fact about the past, so one
   *  look per start is enough to catch the ones a failed read wrote; re-checking them every poll would buy nothing.
   *  Measured 2026-12-04 (#311), this set DID stop the repeat probe: what cost a read per pass was the follow the
   *  repair reopened, because the read of a watched-repository thread carried no cadence stamp. */
  private readonly probed = new Set<string>()
  /** Threads whose failed check read is already complained about: once, not every poll. */
  private readonly unreadChecks = new Set<string>()

  constructor(private readonly options: FollowerOptions) {}

  /** Closed pull requests end their tickets' wait; talk on those outside the watched repository becomes triggers. */
  async reconcile(tickets: readonly Ticket[]): Promise<ReconcileReport> {
    const { home } = this.options
    const now = this.options.now?.() ?? Date.now()
    const followed = new Map<string, PullRef>()
    for (const ticket of tickets) {
      for (const follow of ticket.follows ?? []) {
        if (follow.closed || !follow.thread.startsWith('github:')) continue
        const id = follow.thread.slice('github:'.length)
        const pull = parseThread(id, home)
        if (pull) followed.set(id, pull)
      }
    }
    const open = this.options.openThreads()
    // The cadence every read of a thread rides: the pull poll's. A thread in the watched repository is exempt from
    // it only while the poll's own open-thread list answers that thread — that is the read the source already paid
    // for, and the only reason the watched repository was ever left ungated. When the list does not answer it, the
    // read is a real `gh` call, and an ungated one is a read per pass: 159 reads of one unchanged pull request in
    // 40 passes (measured 2026-12-04, the #311 gate). The list answers issues, and — the comment below this loop
    // says it itself — a pull request thread missing from it proves nothing.
    const cadence = this.options.everyMs ?? 120_000
    const cadenceReached = (id: string): boolean => now - (this.polled.get(id) ?? -Infinity) >= cadence
    const due: Array<{ id: string; pull: PullRef; local: boolean; reopen?: boolean }> = []
    for (const [id, pull] of followed) {
      const local = id.startsWith('#')
      if (local && (!open || open.has(id))) continue
      if (!cadenceReached(id)) continue
      // A parked thread is not due: the answer that put it there (a repository this account cannot read) does not
      // change between passes, and its one probe per `cooldownMs` is what notices access being granted.
      if (!local && this.parked(id, now)) continue
      due.push({ id, pull, local })
    }
    // A follow recorded closed is not in `followed`, so nothing reads it again: a close a read *failed* to make —
    // the 404 GitHub answers for a repository this account cannot see — is written into the ticket for good.
    // Measured 2026-11-09 on the live board: 21 live tickets hold a closed follow on a pull request that is open,
    // with no open follow left, so they are followed by nothing, end by nothing, and no review on their own pull
    // request is ever read; 39 ended tickets took the same false close as their terminal end. A close recorded as
    // `merged` is not a suspect: that outcome needs a read that succeeded and read `merged_at`. Re-check each thread
    // once, on the first pass that sees it, and reopen the ones GitHub denies.
    const recorded = new Map<string, PullRef>()
    for (const ticket of tickets) {
      for (const follow of ticket.follows ?? []) {
        if (follow.closed?.outcome !== 'closed' || !follow.thread.startsWith('github:')) continue
        const id = follow.thread.slice('github:'.length)
        const probedBefore = this.probed.has(id)
        // A thread this process already probed is not probed again (a close is a fact about the past), and a thread
        // the ticket follows open is read by the loop above, not repaired.
        const pull = !probedBefore && !followed.has(id) ? parseThread(id, home) : undefined
        if (pull) recorded.set(id, pull)
      }
    }
    for (const [id, pull] of recorded) {
      this.probed.add(id)
      if (this.parked(id, now)) continue
      // The watched repository answers this from the poll already in hand: a thread open there denies the close, so
      // that reopen costs no API call. Its absence proves nothing — the list answers issues, and a pull request
      // thread missing from it is not a closed pull request — so the rest are read, once each, on the cadence.
      if (id.startsWith('#') && open?.has(id)) { this.heal(id, pull); continue }
      // The repair outranks a routine read (it is the row followed by nothing and ended by nothing), and the
      // cadence is what stops it from becoming a read per pass: the pass that probed is the pass that reads.
      if (!cadenceReached(id)) continue
      due.push({ id, pull, local: id.startsWith('#'), reopen: true })
    }
    // The watched repository's own threads cost nothing extra (the source has already read them), so they are
    // never the part a cap defers. The rest go least-recently-read first: with a per-pass cap, that rotation is
    // what guarantees a deferred pull request is read on a pass soon, not starved by a busier one forever.
    // A recorded close awaiting repair goes to the head of the queue, above that rotation: on the first pass after
    // a start nothing carries a `polled` stamp, so a repair sorting only by staleness ties with every follow and
    // lands last of a full fan-out, and the row it is repairing is the one followed by nothing and ended by nothing.
    const stamp = (id: string): number => this.polled.get(id) ?? -1
    const local = due.filter(entry => entry.local)
    const external = due.filter(entry => !entry.local)
      .sort((a, b) => (a.reopen ? 0 : 1) - (b.reopen ? 0 : 1) || stamp(a.id) - stamp(b.id))
    const maxReads = this.options.maxReads ?? 16
    const budgetMs = this.options.budgetMs ?? 10_000
    const queue = [...local, ...external.slice(0, maxReads)]
    const skipped = external.length - Math.min(external.length, maxReads)
    if (queue.length === 0) return { due: due.length, read: 0, deferred: skipped, atOnce: 0 }
    // The width follows the fan-out, not the cap: 41 due reads get six at a time, which is three rounds of the
    // 16 a pass is allowed, and 7 get four as they always did.
    const atOnce = Math.min(this.options.maxAtOnce ?? readsAtOnce(due.length), queue.length)
    let read = 0
    // Side by side, because serially seven follows serialized one tick out to 20 s (measured live 2026-11-07, every 120 s) and every worker launch in that window waited on GitHub.
    const clock = () => this.options.now?.() ?? Date.now()
    await Promise.all(Array.from({ length: atOnce }, async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        // The budget is the pass's, not the pull's: past it the rest is deferred to a pass that reads them
        // first, which is the difference between a slow tick and a tick that never ends.
        if (!next.local && clock() - now >= budgetMs) { queue.unshift(next); break }
        // Polled when the read starts, not when it is scheduled: a read this pass deferred stays due, and a
        // timestamp for a read that never ran is how a follow goes twenty minutes without one look. Stamped for the
        // watched repository too — that stamp is the only thing gating its reads once the open-thread list stops
        // answering the thread, and an unstamped thread is read on every pass (#311).
        this.polled.set(next.id, now)
        read += 1
        await this.read(next.id, next.pull, next.local, now, next.reopen)
      }
    }))
    return { due: due.length, read, deferred: skipped + queue.length, atOnce }
  }

  /** Parked = past the streak threshold and before its probe time. Both halves matter: the blips stay quick. */
  private parked(id: string, now: number): boolean {
    const rec = this.options.positions.get<UnreadableRead>(unreadableKey(id))
    return (rec?.fails ?? 0) >= PARK_AFTER_FAILURES && (rec?.nextProbeAt ?? 0) > now
  }

  /**
   * Whether the last failed read of this thread was the 404 on a repository this account cannot see: a recorded
   * outcome for such a thread is a note a failed read left, not something the router watched, so a terminal end must
   * not state it as one. Durable in the position store, so a restart cannot clear the answer.
   */
  isBlind(id: string): boolean {
    return this.options.positions.get<UnreadableRead>(unreadableKey(id))?.blind === true
  }

  /**
   * Count a failed state read, and say something twice at most: once per blip streak, once when the thread parks.
   * Parked probes are silent because GitHub's 404 for a repository it cannot see is the same answer every probe.
   */
  private failed(id: string, local: boolean, now: number, error: unknown): void {
    const key = unreadableKey(id)
    const before = this.options.positions.get<UnreadableRead>(key)
    const fails = (before?.fails ?? 0) + 1
    const ms = this.options.cooldownMs ?? 30 * 60_000
    // Parking costs one read per `cooldownMs` from here, so a repository granted mid-day is back within one probe.
    const parked = !local && ms > 0 && fails >= PARK_AFTER_FAILURES
    const blind = isUnreadablePull(error)
    const target = parseThread(id, this.options.home)
    // The park is the router's quiet; a ticket parked behind it needs the door, so the caller hears it on every pass
    // and journals what it said. Parked probes land here too, which is what re-tells a ticket that arrives late.
    if (blind && target) this.options.blind?.({ source: 'github', id }, target, String(error).slice(0, 200))
    if (parked && !before?.announced) {
      this.options.positions.set(key, { fails, nextProbeAt: now + ms, announced: true, ...(blind ? { blind: true } : {}) })
      this.unread.add(id)
      this.options.warn('pull.thread_unreadable', {
        thread: id, ...(target ? { url: pullUrl(target) } : {}), fails,
        retryMinutes: Math.round(ms / 60_000), error: String(error).slice(0, 200),
      })
      return
    }
    this.options.positions.set(key, {
      fails, nextProbeAt: parked ? now + ms : 0,
      ...(before?.announced ? { announced: true } : {}), ...(blind ? { blind: true } : {}),
    })
    // A park already announced says nothing more, across restarts: the durable flag is what makes "one escalation"
    // mean one, where the per-process set below only silences a blip for the process that saw it.
    if (before?.announced || this.unread.has(id)) return
    // Once per thread per process, with the backoff on the same line: the router already counts this event.
    this.unread.add(id)
    this.options.warn('pull.read_failed', {
      thread: id, error: String(error).slice(0, 200), fails,
      backoffMinutes: ms > 0 ? Math.round(ms / 60_000) : 0,
    })
  }

  /** The tickets holding a close on this thread that GitHub says is open get their wait back. */
  private heal(id: string, pull: PullRef): void {
    const thread = threadOfPull(pull, this.options.home)
    const tickets = this.options.reopened(thread, pull)
    if (tickets <= 0) return
    // The wait just changed, so the next pass reads it: `polled` holds the throttle of the read that recorded the
    // false close, and holding a ticket to that clock would leave its reopened pull request unread for the interval.
    this.polled.delete(thread.id)
    this.options.warn('pull.reopened', { thread: thread.id, url: pullUrl(pull), tickets })
  }

  /** `reopen` marks a thread read only because its recorded close is suspect: finding it closed confirms that
   *  close, so it ends nothing — the wait was already ended when it was written down. */
  private async read(id: string, pull: PullRef, local: boolean, now: number, reopen = false): Promise<void> {
    let state: PullState | undefined
    try {
      state = await this.options.api.pull(pull.repo, pull.number)
    } catch (error) {
      // Unknown is not closed. Ending the wait on a read that failed posts "closed without merging, so this ticket
      // ends" on a pull request that is open and ready — measured 2026-11-09, twice in one day, on the router's
      // own fix, because its account cannot see the private repository that pull lives in.
      this.failed(id, local, now, error)
      return
    }
    // A read that worked ends the park, and says so: the silence before it is deliberate, so recovery is not.
    const wasParked = (this.options.positions.get<UnreadableRead>(unreadableKey(id))?.fails ?? 0) >= PARK_AFTER_FAILURES
    this.options.positions.delete?.(unreadableKey(id))
    if (this.unread.delete(id) || wasParked) this.options.warn('pull.read_readable', { thread: id })
    if (state) this.options.observed?.({ source: 'github', id }, pull, state)
    // A pull request GitHub no longer has cannot be merged, so the ticket's wait ends here. `undefined` is GitHub's
    // answer for one *to a reader that can see the repository*: a repository this account cannot read throws above
    // and returns here as an untouched follow, because 404 is also what GitHub says about a private repository.
    if (!state || !state.open) {
      if (!reopen) this.options.closed({ source: 'github', id }, pull, state?.merged ? 'merged' : 'closed', state?.closedAt ?? new Date(now).toISOString(), state)
      return
    }
    // Open: any ticket holding a close on this thread holds one that never happened.
    this.heal(id, pull)
    await this.conflict(id, pull, state, now)
    await this.checks(id, pull, state)
    // The reopened follow is in `followed` from the next pass; reading its talk here as well would read it twice.
    if (reopen || local) return
    await this.listen(id, pull, state.createdAt)
  }

  /** A pull request that stopped merging cleanly is a fact the ticket never hears from a comment: no person
   *  spoke, so nothing launched a worker. Measured 2026-11-10 — one fleet pull request sat unmergeable for
   *  16 hours and a second for 15, work finished and unreachable, because the follower reads talk for review
   *  and merge state for closing, and a conflict is neither. One notice, then silence for `conflictEveryMs`:
   *  a conflict repeated every 120 s launches a worker every 120 s on news that has not changed. */
  private conflict(id: string, pull: PullRef, state: PullState, now: number): void {
    const key = `pulls:${id}:conflict`
    if (state.mergeable !== false) {
      if (this.options.positions.get<string>(key) !== 'clean') this.options.positions.set(key, 'clean')
      return
    }
    const last = Number(this.options.positions.get<string>(key) ?? 0)
    if (now - last < (this.options.conflictEveryMs ?? 6 * 60 * 60_000)) return
    this.options.positions.set(key, String(now))
    this.options.receive(this.trigger(id, pull, 'github', 'None', new Date(now).toISOString(),
      'GitHub reports this pull request no longer merges cleanly: it has a merge conflict against its base. '
        + 'Rebase or merge the base branch, resolve the conflict, push the branch, and report the new head.',
      'conflict', `conflict:${id}:${now}`))
  }

  /** Checks of the head commit, asked at most once per SHA once they are final: 41 follows read every 120 s is
   *  already 1230 GitHub reads an hour, so a check read on every pass spends the hourly limit on pulls that
   *  finished yesterday (measured 2026-11-10, #303). The last state is the position store, not memory, so a
   *  restart cannot re-ask a finished SHA and fire its wake a second time. */
  private async checks(id: string, pull: PullRef, state: PullState): Promise<void> {
    const read = this.options.api.checks
    const sha = state.headSha
    if (!read || !sha) return
    const key = `pulls:${id}:checks`
    const seen = this.options.positions.get<{ sha: string; state: ChecksState }>(key)
    if (seen && seen.sha === sha && seen.state !== 'pending') return
    let latest: ChecksState
    try {
      latest = await read.call(this.options.api, pull.repo, sha)
    } catch (error) {
      if (!this.unreadChecks.has(id)) {
        this.unreadChecks.add(id)
        this.options.warn('pull.checks_unreadable', { thread: id, sha: sha.slice(0, 10), error: String(error).slice(0, 200) })
      }
      return
    }
    if (this.unreadChecks.delete(id)) this.options.warn('pull.checks_readable', { thread: id })
    this.options.positions.set(key, { sha, state: latest })
    this.options.checksSeen?.({ source: 'github', id }, pull, { sha, state: latest }, state)
    // `pending` is not an outcome, and `none` is an outcome that never arrives: both keep the ticket's timer.
    if (latest === 'pending' || latest === 'none') return
    this.options.checksSettled?.({ source: 'github', id }, pull, { sha, state: latest }, state)
  }

  private async listen(id: string, pull: PullRef, createdAt: string): Promise<void> {
    const sinceKey = `pulls:${id}:since`
    const reviewKey = `pulls:${id}:review`
    try {
      const since = this.options.positions.get<string>(sinceKey) ?? createdAt
      let newest = since
      for (const c of await this.options.api.comments(pull.repo, pull.number, since)) {
        if (c.at > newest) newest = c.at
        if (this.ours(c.author, c.body)) continue
        // GitHub's `since` is last-update time, so an edited comment comes back; one created before the cursor was
        // already read. Its new body made a new trigger id: a CI dashboard edited in place reached a worker as a fresh
        // message from the operator on every CI run (2026-11-12).
        if (Date.parse(c.at) < Date.parse(since)) continue
        this.options.receive(this.trigger(id, pull, c.author, c.association, c.at,
          this.mask(c.body, id, 'comment'), 'comment',
          `github:${id}:${createHash('sha1').update(`${c.author}\u0000${c.at}\u0000${c.body}`).digest('hex').slice(0, 16)}`))
      }
      // Committed once the engine holds what it produced: a crash before this line replays, and ids make replays free.
      // The cursor sits CURSOR_LAG_MS behind real time (see source-github.ts), so a same-second comment that
      // surfaces after this read is still ahead of the cursor on the next poll; the dedup makes the re-read free.
      if (newest !== since) {
        const settled = Math.min(Date.parse(newest) + 1, (this.options.now?.() ?? Date.now()) - CURSOR_LAG_MS)
        this.options.positions.set(sinceKey, new Date(Math.max(Date.parse(since), settled)).toISOString())
      }
      // By submission time: GitHub numbers a review when it is started, so an id cursor skipped a person's review submitted
      // after the fleet's own (2026-11-12). Trigger ids carry the review id, so a re-read inside the lag is a dropped duplicate.
      const reviewSince = `${reviewKey}-since`
      const nowMs = this.options.now?.() ?? Date.now()
      const reviewedTo = this.options.positions.get<string>(reviewSince)
        ?? (this.options.positions.get<number>(reviewKey) !== undefined ? new Date(nowMs - REVIEW_CATCH_UP_MS).toISOString() : undefined)
      let latest = reviewedTo
      for (const r of await this.options.api.reviews(pull.repo, pull.number)) {
        if (reviewedTo && Date.parse(r.at) <= Date.parse(reviewedTo)) continue
        if (!latest || Date.parse(r.at) > Date.parse(latest)) latest = r.at
        if (this.ours(r.author, r.body)) continue
        const said = `${pull.repo}#${pull.number}: ${r.author} ${r.state.toLowerCase().replace(/_/g, ' ')}${r.body ? `\n\n${this.mask(r.body, id, 'review').slice(0, 4000)}` : ''}`
          + await this.onTheCode(pull, r.id)
        this.options.receive(this.trigger(id, pull, r.author, r.association, r.at, said, 'review', `github:${id}:review:${r.id}`))
      }
      if (latest && latest !== reviewedTo) {
        const settled = Math.min(Date.parse(latest) + 1, nowMs - CURSOR_LAG_MS)
        this.options.positions.set(reviewSince, new Date(Math.max(reviewedTo ? Date.parse(reviewedTo) : 0, settled)).toISOString())
      }
      if (this.unreadable.delete(id)) this.options.warn('pull.listen_readable', { thread: id })
    } catch (error) {
      // Once per pull request, not once per poll: 720 identical lines a day bury the one that is new.
      if (!this.unreadable.has(id)) {
        this.unreadable.add(id)
        this.options.warn('pull.listen_failed', { thread: id, error: String(error).slice(0, 200) })
      }
    }
  }

  /** A review's comments on the code are most of what a person says in it: its summary alone read "changes requested"
   *  with no words, and workers left points unanswered (operator, 2026-11-12). Numbered, so a report can answer each. */
  private async onTheCode(pull: PullRef, reviewId: number): Promise<string> {
    if (!this.options.api.reviewComments) return ''
    try {
      const rows = await this.options.api.reviewComments(pull.repo, pull.number, reviewId)
      if (!rows.length) return ''
      return `\n\n${rows.length} comment${rows.length === 1 ? '' : 's'} on the code, numbered so your report can answer each:\n`
        + rows.map((c, i) => `${i + 1}. ${c.path}${c.line ? `:${c.line}` : ''}: ${this.mask(c.body, `${pull.repo}#${pull.number}`, 'review').slice(0, 1500)}${c.url ? `\n   ${c.url}` : ''}`).join('\n')
    } catch {
      return `\n\nIts comments on the code could not be read here; read every one with \`gh api repos/${pull.repo}/pulls/${pull.number}/reviews/${reviewId}/comments\`.`
    }
  }

  /** Mask before storing: this text is what a worker is handed, and ids keep hashing the raw body so a re-read stays a free duplicate. */
  private mask(text: string, thread: string, where: IngestSurface): string {
    const count = countCredentials(text)
    if (!count) return text
    this.options.warn('pull.ingest_credential_masked', { thread, where, count })
    return redactCredentials(text)
  }

  private ours(author: string, body: string): boolean {
    return author === this.options.self || body.includes(REPLY_MARKER)
  }

  private trigger(id: string, pull: PullRef, author: string, association: string, at: string, text: string,
                  via: 'comment' | 'review' | 'conflict', triggerId: string): Trigger {
    return {
      id: triggerId,
      source: 'github',
      threads: [{ source: 'github', id }],
      actor: { source: 'github', id: author },
      human: !isListed(author, this.options.bots) && !MACHINE_WRITTEN.test(text),
      at,
      text,
      // The repository rides in the address: the outbox posts to the repository a channel names, not the watched one.
      channel: { source: 'github', thread: id, address: { repo: pull.repo, issue: String(pull.number) } },
      meta: { via, association, author, repo: pull.repo },
    }
  }
}
