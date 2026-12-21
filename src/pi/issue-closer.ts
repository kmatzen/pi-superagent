/** A finished ticket closes its issue: an open one is a request intake hears again (2026-11-09: #255 was dispatched
 *  a fourth time nine hours after its merge). A comment on a closed issue, or a reopen, still starts work.
 *  A gate that refuses the close says so, journals it, and is asked again (agent-inbox#1757: 67 hours of silence).
 */
import type { Ticket } from '../core/index.ts'
import type { EngineLog } from './log.ts'
import { parseThread, pullUrl, type PullApi } from './pulls.ts'

export interface IssueCloserOptions {
  tickets: { get(id: string): Ticket | undefined; open(): readonly Ticket[]; list?: () => readonly Ticket[] }
  kv: { get<T>(key: string): T | undefined; set(key: string, value: unknown): void }
  /** Absent when the router has no GitHub to write to: then nothing closes. */
  closeIssue?: (issue: number) => Promise<void>
  pullApi: PullApi
  /** The watched repository, `owner/name`: a bare `#7` thread lives in it. */
  home: string
  flushReplies: () => Promise<void>
  log: EngineLog
  keepIssuesOpen?: boolean
  now: () => string
  /** A check the ticket's last worker asked for, still to run: the issue stays open until it reports. */
  pendingCheck?: (ticketId: string) => boolean
  /** The ticket's work reached no GitHub, only a file on this box: closing the issue buries it (agent-inbox#1504). */
  undelivered?: (ticketId: string) => boolean
  /** How long a close that waits on an open pull request waits before GitHub is asked again. Default 10 min. */
  recheckMs?: number
  sweepMs?: number
  /** The thread notice for a refused close. One per (ticket, gate): a gate that keeps refusing stays quiet. */
  notify?: (ticket: Ticket, noticeId: string, text: string) => void
}

const CLOSED_KEY = 'closed-issues'
const WAITING_KEY = 'closing-waits'
const DEFERRAL_KEY = 'close-deferrals'
const RECHECKED_KEY = 'close-rechecked-at'

/** The other four codes are deferrals: real work held, so they are logged, said once, and re-asked. */
export type CloseGate =
  | { code: 'localPatch' }
  | { code: 'pendingCheck' }
  | { code: 'openPulls'; pulls: readonly string[] }
  | { code: 'newerTicket' }
  | { code: 'notEnded' }
  | { code: 'endedByPerson' }
  | { code: 'notGithubIssue' }
  | { code: 'keepIssuesOpen' }
  | { code: 'closedAlready' }

/** The four refusals that hold real work, and so are said on the thread. */
const DEFERRALS = new Set(['localPatch', 'pendingCheck', 'openPulls', 'newerTicket'])

export function gateText(gate: CloseGate): string {
  switch (gate.code) {
    case 'localPatch':
      return 'a branch of this work is on the fleet box and on no GitHub, so closing the issue would bury it. '
        + 'Push the branch, or say here to drop it, and the issue closes.'
    case 'pendingCheck':
      return 'a check the last worker asked for is still to run. The issue closes when that check reports.'
    case 'openPulls':
      return `these pull requests are still open: ${gate.pulls.join(', ')}. The issue closes when they all end.`
    case 'newerTicket':
      return 'a newer ticket works this issue now, and closing it would stop that work.'
    case 'notEnded': return 'the ticket has not ended.'
    case 'endedByPerson': return 'a person stopped the ticket, which is their call, not a finished result.'
    case 'notGithubIssue': return 'this ticket\'s thread is not an issue of the watched repository.'
    case 'keepIssuesOpen': return 'this router is configured to leave issues open.'
    case 'closedAlready': return 'the issue is already closed for this end.'
  }
}

export type CloseVerdict = { issue: number; gate: undefined } | { issue: undefined; gate: CloseGate }

export class IssueCloser {
  private readonly queued: string[] = []

  constructor(private readonly o: IssueCloserOptions) {}

  finish(ticketId: string): void {
    const ticket = this.o.tickets.get(ticketId)
    if (!ticket) return
    const { issue, gate } = this.verdict(ticket)
    if (issue !== undefined) {
      if (!this.queued.includes(ticketId)) this.queued.push(ticketId)
      return
    }
    if (!DEFERRALS.has(gate.code)) return
    this.recordDeferral(ticket, gate)
  }

  /** What `finish()` would refuse for this ticket now, so a receipt never promises a close this class will decline. */
  deferral(ticketId: string): string | undefined {
    const ticket = this.o.tickets.get(ticketId)
    if (!ticket) return undefined
    const { issue, gate } = this.verdict(ticket)
    if (issue !== undefined || !DEFERRALS.has(gate.code)) return undefined
    return gateText(gate)
  }

  /** A close a pull request still holds is kept and asked again: dropped, it waited forever, because a finished
   *  ticket is no longer followed and nothing else notices the merge. */
  async flush(): Promise<void> {
    if (!this.o.closeIssue) return
    const nowMs = Date.parse(this.o.now())
    const waits = this.o.kv.get<Record<string, string>>(WAITING_KEY) ?? {}
    const due = Object.entries(waits)
      .filter(([, at]) => nowMs - Date.parse(at) >= (this.o.recheckMs ?? 600_000)).map(([id]) => id)
    // `list()` parses every ticket, the read this store moved into SQL: the sweep runs on its own clock, not the tick's.
    const swept = this.sweepDue(nowMs)
    const batch = [...new Set([...this.queued.splice(0), ...due, ...(swept ? this.requeueFinished() : [])])]
    if (!batch.length) return
    // The words first, then the door: the thread reads as an answer that ended, not a request that vanished.
    await this.o.flushReplies()
    for (const ticketId of batch) {
      const ticket = this.o.tickets.get(ticketId)
      if (!ticket) continue
      const { issue, gate } = this.verdict(ticket)
      if (issue === undefined) {
        if (DEFERRALS.has(gate.code)) this.recordDeferral(ticket, gate)
        delete waits[ticketId]
        this.o.kv.set(WAITING_KEY, waits)
        continue
      }
      try {
        // `#7` names an issue and a pull request in the same repository, and PATCH state=closed on the pull
        // number closes the pull request: only a number GitHub does not know as a pull is safe to close here.
        if (await this.o.pullApi.pull(this.o.home, issue)) {
          this.o.log.line('info', 'issue.close_skipped', { ticket: ticketId, issue: `#${issue}`, why: 'the thread is a pull request' })
          delete waits[ticketId]
          continue
        }
        const blocking = await this.openPullsOn(ticket)
        if (blocking.length > 0) {
          this.recordDeferral(ticket, { code: 'openPulls', pulls: blocking })
          this.o.log.line('info', 'issue.close_deferred', { ticket: ticketId, issue: `#${issue}`, gate: 'openPulls',
            detail: blocking.join(' ').slice(0, 160) })
          waits[ticketId] = this.o.now()
          continue
        }
        await this.o.closeIssue(issue)
        this.o.kv.set(CLOSED_KEY, { ...this.closedHere(), [ticketId]: this.o.now() })
        delete waits[ticketId]
        this.forgetDeferrals(ticketId)
        this.o.log.line('info', 'issue.closed', { ticket: ticketId, issue: `#${issue}`, outcome: this.o.tickets.get(ticketId)?.ended?.outcome })
      } catch (error) {
        this.o.log.line('warn', 'issue.close_failed', { ticket: ticketId, issue: `#${issue}`, error: String(error).slice(0, 200) })
        waits[ticketId] = this.o.now()
      }
      this.o.kv.set(WAITING_KEY, waits)
    }
    this.o.kv.set(WAITING_KEY, waits)
  }

  private closedHere(): Record<string, string> { return this.o.kv.get<Record<string, string>>(CLOSED_KEY) ?? {} }

  /** `open()` omits ended tickets, so a refusal taken inside a report is never heard again: sweep the full list. */
  private sweepDue(nowMs: number): boolean {
    if (!this.o.tickets.list) return false
    const at = Date.parse(this.o.kv.get<string>(RECHECKED_KEY) ?? '')
    if (Number.isFinite(at) && nowMs - at < (this.o.sweepMs ?? 21_600_000)) return false
    this.o.kv.set(RECHECKED_KEY, this.o.now())
    return true
  }

  private requeueFinished(): string[] {
    const list = this.o.tickets.list
    if (!list) return []
    const closed = this.closedHere()
    const out: string[] = []
    for (const ticket of list()) {
      if (!ticket.ended || closed[ticket.id]) continue
      if (this.verdict(ticket).issue !== undefined && !this.queued.includes(ticket.id)) out.push(ticket.id)
    }
    return out
  }

  /** One notice per (ticket, gate), journaled: a standing gate must not become a standing comment. */
  private recordDeferral(ticket: Ticket, gate: CloseGate): void {
    const journal = this.o.kv.get<Record<string, string>>(DEFERRAL_KEY) ?? {}
    const key = `${ticket.id}:${gate.code}`
    const channel = ticket.channels[0]
    const issue = channel?.source === 'github' ? Number((channel.address as { issue?: string } | undefined)?.issue) || 0 : 0
    if (issue) this.o.log.line('info', 'issue.close_deferred', { ticket: ticket.id, issue: `#${issue}`,
      gate: gate.code, ...(gate.code === 'openPulls' ? { detail: gate.pulls.join(' ').slice(0, 160) } : {}) })
    if (journal[key]) return
    journal[key] = this.o.now()
    this.o.kv.set(DEFERRAL_KEY, journal)
    if (!issue || !this.o.notify) return
    this.o.notify(ticket, `close-defer:${key}`,
      `#${issue} stays open: ${gateText(gate)} This is the router's own decision, recorded so the thread does not `
      + 'read as a finished ticket with a forgotten issue.')
  }

  private forgetDeferrals(ticketId: string): void {
    const journal = this.o.kv.get<Record<string, string>>(DEFERRAL_KEY)
    if (!journal) return
    const kept = Object.fromEntries(Object.entries(journal).filter(([k]) => !k.startsWith(`${ticketId}:`)))
    if (Object.keys(kept).length !== Object.keys(journal).length) this.o.kv.set(DEFERRAL_KEY, kept)
  }

  private verdict(ticket: Ticket): CloseVerdict {
    const gate = this.gate(ticket)
    return gate === undefined ? { issue: this.issueOf(ticket)!, gate: undefined } : { issue: undefined, gate }
  }

  private issueOf(ticket: Ticket): number | undefined {
    const channel = ticket.channels[0]
    const address = channel?.address as { issue?: string; repo?: string } | undefined
    if (channel?.source !== 'github' || !address?.issue || address.repo) return undefined
    return Number(address.issue) || undefined
  }

  private gate(ticket: Ticket): CloseGate | undefined {
    if (this.o.keepIssuesOpen) return { code: 'keepIssuesOpen' }
    if (!ticket.ended) return { code: 'notEnded' }
    // Work still owed: a pull request that has not landed is the ticket waiting on a person, not finished.
    if (ticket.ended.by !== 'executor') return { code: 'endedByPerson' }
    if (this.issueOf(ticket) === undefined) return { code: 'notGithubIssue' }
    const blocking = (ticket.follows ?? []).filter(f => !f.closed).map(f => f.thread)
    if (blocking.length) return { code: 'openPulls', pulls: blocking }
    const closedAt = this.closedHere()[ticket.id]
    if (closedAt && closedAt >= ticket.ended.at) return { code: 'closedAlready' }
    if (this.o.pendingCheck?.(ticket.id)) return { code: 'pendingCheck' }
    if (this.o.undelivered?.(ticket.id)) return { code: 'localPatch' }
    // A newer ticket owns the issue now; closing it would stop that ticket's work.
    if (this.o.tickets.open().some(t => t.id !== ticket.id && t.channels[0]?.thread === ticket.channels[0]?.thread)) {
      return { code: 'newerTicket' }
    }
    return undefined
  }

  /** Operator, 2026-11-10: an issue stays open until every linked pull request is merged or closed. GitHub answers,
   *  not the ticket's memory (a failed read can record a close), and an unknown is not a merge. One exception: a pull a
   *  person abandoned is never asked again, because GitHub answers "open" to that one forever. */
  private async openPullsOn(ticket: Ticket | undefined): Promise<string[]> {
    const blocking: string[] = []
    for (const follow of ticket?.follows ?? []) {
      if (!follow.thread.startsWith('github:') || follow.closed?.outcome === 'abandoned') continue
      const pull = parseThread(follow.thread.slice('github:'.length), this.o.home)
      if (!pull) continue
      try {
        const state = await this.o.pullApi.pull(pull.repo, pull.number)
        if (!state || state.open) blocking.push(pullUrl(pull))
      } catch { blocking.push(pullUrl(pull)) }
    }
    return blocking
  }
}
