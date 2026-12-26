/** Trigger ingestion, thread correlation, subscription fan-out, evaluation queuing, and the ready sweep. */
import { key } from './ids.ts'
import { UserError } from './errors.ts'
import { askSignature, isoTime, liveTicket, mandateWithdrawn, parkedWaiting, payloadSignature, stoppedAsDuplicate, threadKey, threadMandateWithdrawn, waitsForPerson } from './model.ts'
import { CASCADE_BOUND, cascadeRecord, ruleMatched } from './coverage.ts'
import type { ActorRef, CascadeRecord, ChannelRef, Decision, Thread, ThreadRef, Ticket, Trigger } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'
import type { Tickets } from './tickets.ts'

export type ReceiveResult = 'stored' | 'duplicate' | 'filtered' | 'repeat' | 'cascade'

/**
 * One open issue a Source lists on its board, as the ready sweep is offered it. The sweep builds its own Trigger
 * from these facts, which is what keeps `human: false` out of any caller's hands: see `Intake.sweep`.
 */
export interface SweepCandidate {
  thread: ThreadRef
  /** The Source's `updated_at`: the age the sweep ranks on, and the Trigger's own `at`. */
  updatedAt: string
  /**
   * The Source's own state for the thread (a GitHub issue's title and body, hashed). When it moves past the
   * revision the last Decision answered, the thread is eligible now: an edit is a new question, and the cooldown
   * exists to stop the router re-asking an old one. Absent, the sweep's clock governs alone, as before.
   */
  revision?: string
  actor: ActorRef
  text: string
  channel?: ChannelRef
  /** Source-native details its `scope` reads; the sweep adds `via` and `sweep` to them. */
  meta?: Record<string, unknown>
}

/** One pass of the ready sweep, as the Engine's tick presents it. */
export interface SweepPass {
  /** Free worker slots: `maxWorkers - running`. A trigger with no slot behind it is a request nobody will take. */
  slots: number
  /** A Thread with activity newer than this is live conversation the comment and review paths already heard. */
  cursor: string
  day: string
  board: readonly SweepCandidate[]
  /** The per-issue cooldown, read and spent through callbacks because the counter lives in the caller's store. */
  cooled?: (thread: string, day: string) => boolean
  spend?: (thread: string, day: string) => void
  /**
   * Whether the thread's parked worker has no wake-up left to wait for (nothing scheduled, or its time passed). The
   * wake table lives in the caller's store; absent, no parked thread is eligible.
   */
  wakePassed?: (thread: string) => boolean
  /**
   * Re-arms this thread has already spent today on an ENDED ticket (see `SWEEP_REARM_BOUND`). The counter lives in
   * the caller's store; absent, the thread reads as never re-armed, which is what a one-pass caller wants.
   */
  rearmUsed?: (thread: string, day: string) => number
  /** Spend one re-arm on this thread today. */
  spendRearm?: (thread: string, day: string) => void
  /** The per-issue re-arm bound for the day; `SWEEP_REARM_BOUND` when absent. */
  rearmBound?: number
  reevalMs?: number
  lastSweptAt?: (thread: string) => string | undefined
  markSwept?: (thread: string, at: string) => void
  contextFor?: (candidate: SweepCandidate) => string | undefined
  /**
   * The per-login source budget (§4): has this feed spent its declared daily share of launches? True demotes the
   * candidate in the queue order and names `sourceBudgetSpent` at the front — never a removal from the board,
   * which is the difference between a bound and the gate this replaced (T4).
   */
  overBudget?: (actor: string) => boolean
}

/** What one sweep pass did: `passed` answers why a free slot stayed free, the question the panel gets asked. */
export interface SweepResult {
  swept?: string
  /** The sweep re-asked a thread whose worker parked `waiting` by calling its own ticket's worker back: no judge ask. */
  reasked?: string
  ticketId?: string
  skipped?: 'no-slots' | 'eval-busy' | 'no-eligible-issue'
  /** The thread swept was parked on a `waiting` worker past its wake, not an ask nobody has ever been put on. */
  parked?: boolean
  /**
   * The thread swept was a re-arm: its tickets have all ENDED, so the ask restarts work nobody is on rather than
   * asking about an issue that never had a ticket. Carried so the pass line can say which kind of ask it was.
   */
  rearmed?: boolean
  passed?: { thread: string; reason: string }[]
}

/**
 * Re-arms per issue per day for a thread whose tickets have all ended (the operator's rule, 2026-12-04: "if someone
 * is working on an issue, then fine. But if no one is, then the superagent needs to get it moving"). Two, then the
 * sweep stops re-arming it and says so in the pass line, so a hard issue cannot loop a worker into a slot every
 * pass. Measured on the box at 20:20Z that day: 7 issues skipped as `ticketEnded` while the lane ran 1 of 14 slots.
 */
export const SWEEP_REARM_BOUND = 2

/** Newest payloads per Thread: 8 bounds the row and outlives an incident's alert cycle. */
const PAYLOADS_KEPT = 8

/** The sweep's order: the oldest ask first, ties by thread key, so a pass is deterministic. A feed that has spent
 *  its day's budget goes behind the ones that have not — order, never exclusion. */
export const sweepRank = (board: readonly SweepCandidate[], overBudget?: (actor: string) => boolean): SweepCandidate[] =>
  [...board].sort((a, b) => (Number(overBudget?.(a.actor.id) === true) - Number(overBudget?.(b.actor.id) === true))
    || a.updatedAt.localeCompare(b.updatedAt)
    || threadKey(a.thread).localeCompare(threadKey(b.thread)))

/** The word a board reader gets for a judge's answer, in the five the tick line and the panel count. */
export const VERDICT_BUCKET: Record<Decision['kind'], string> = {
  ignore: 'park', accept: 'staffed', reopen: 'staffed', stop: 'stopped', unavailable: 'unanswered',
}

/**
 * A pass-over that stands on a judge's answer names it: `park:noPassBar`, not `sweptToday`. The held pool
 * agent-inbox#1826 asked to be surfaced is actionable only when the count names the Decision behind it.
 */
export const verdictReason = (base: string, decided: Thread['decided'],
                             decision: (id: string) => Decision | undefined): string => {
  if (base !== 'sweptToday' || !decided) return base
  return `${VERDICT_BUCKET[decided.kind]}:${decision(decided.decisionId) ? ruleMatched(decision(decided.decisionId)!) : 'unknown'}`
}

/**
 * Ingests incoming triggers from Sources, deduplicating and filtering them against SourceScope before recording thread correlations.
 * Fans listened triggers out to subscribed tickets via Tickets and queues for Eval, on its primary thread, every trigger no
 * ticket's worker decides (see `followupOwners`).
 * Engine delegates trigger reception to this part.
 */
export class Intake extends EnginePart {
  constructor(options: EngineOptions, private readonly tickets: Tickets) { super(options) }

  receive(received: Trigger): ReceiveResult {
    // The door `resumes` below opens is a person's: it wakes a ticket its author stopped. A trigger carrying the
    // sweep's marker asks on the router's own account, so one that also claims to be human is refused here, on
    // every path — the sweep's emitter, a Source, a replay — not only where the sweep builds its own.
    if (received.meta?.sweep === true && received.human) throw new UserError('sweepNotHuman', { thread: threadKey(received.threads[0] ?? { source: received.source, id: '' }) })
    // The same door for a board event: `triage` buys an inferred admission, so it may never ride on a person's words.
    if (received.meta?.triage === true && received.human) throw new UserError('sweepNotHuman', { thread: threadKey(received.threads[0] ?? { source: received.source, id: '' }) })
    // Normalize source timestamps (such as GitHub whole seconds) to canonical ISO form.
    const trigger = { ...received, at: isoTime(received.at) }
    if (!trigger.threads.length) throw new Error('A trigger must belong to at least one thread')
    if (this.repo.triggers.get(trigger.id)) return 'duplicate'
    const at = this.now()
    const filter = this.options.scope.scope(trigger)
    if (!filter.listened) {
      this.repo.triggers.save(trigger); this.repo.triggers.saveDisposition(trigger.id, { filtered: { code: filter.reason }, fanout: [], at })
      return 'filtered'
    }
    this.repo.triggers.save(trigger)
    // A restatement of an ask this Thread's last Decision answered buys no judge turn, no ticket Input and no wake:
    // measured 2026-12-04, 157 deliveries and 140 decisions in six hours, and the judge named the copy on 94 of them.
    // New words the answer never saw pass, so does every restatement of an ask whose Decision was `unavailable` (the
    // queue's own failure, which clears the cover in `Evals.record`), and so does the next day's, which is the lane's
    // contract. `lastAt` stays put: a copy is no activity.
    const answered = this.thread(trigger.threads[0]!).decided
    if (trigger.meta?.reeval !== true && answered?.at.slice(0, 10) === this.now().slice(0, 10) && answered.signatures.includes(askSignature(trigger))) {
      this.repo.triggers.saveDisposition(trigger.id, { fanout: [], at, repeat: { of: answered.decisionId, kind: answered.kind } })
      this.emit('trigger.repeat', { triggerId: trigger.id, threadKey: threadKey(trigger.threads[0]!),
        decisionId: answered.decisionId, kind: answered.kind })
      return 'repeat'
    }
    // One ask arriving as many issues: the sibling's Decision answers it, named as the trigger, and the bound is
    // what stops a suppression from ending the issue. (The operator's cascade exception, 2026-12-07.)
    const fresh = this.thread(trigger.threads[0]!)
    const payload = payloadSignature(trigger)
    if (!fresh.decided) {
      const used = fresh.cascades?.day === at.slice(0, 10) ? fresh.cascades.used : 0
      const cascade = cascadeRecord({ text: trigger.text, payload, at, usedToday: used,
        answered: this.repo.threads.list().flatMap(other => other.key === fresh.key || !other.decided
          || !other.payloads?.includes(payload) ? []
          : [{ thread: other.key, decisionId: other.decided.decisionId, at: other.decided.at }]) })
      if (cascade) {
        fresh.payloads = [...new Set([...(fresh.payloads ?? []), payload])].slice(-PAYLOADS_KEPT)
        fresh.cascades = { day: at.slice(0, 10), used: used + 1 }
        fresh.cascaded = cascade
        this.repo.threads.save(fresh)
        this.repo.triggers.saveDisposition(trigger.id, { fanout: [], at, cascade })
        this.emit('trigger.cascade', { triggerId: trigger.id, threadKey: fresh.key, ...cascade })
        return 'cascade'
      }
    }
    const keys = trigger.threads.map(threadKey)
    // Track reached tickets and whether they were reached only via context threads (a ticket's own thread makes `context` false).
    const reached = new Map<string, { ticket: Ticket; context: boolean }>()
    for (const ref of trigger.threads) {
      const thread = this.thread(ref)
      if (!thread.lastAt || trigger.at > thread.lastAt) thread.lastAt = trigger.at
      thread.correlated = [...new Set([...thread.correlated, ...keys.filter(other => other !== thread.key)])]
      thread.payloads = [...new Set([...(thread.payloads ?? []), payload])].slice(-PAYLOADS_KEPT)
      for (const ticketId of thread.subscriptions) {
        const ticket = this.repo.tickets.get(ticketId)
        // Only a person's message on a non-context thread resumes an ended ticket; bots and CI do not (the Executor re-reads
        // threads when it resumes). A stop withdraws the Mandate only when a person asked for the stop from the panel, or
        // when the repeat guard stopped a loop: the router's conversation stop ends the thread, not the mandate, and the
        // person who closed the issue is the one who reopens it. One predicate, in model.ts, is this door and `wake`'s.
        const followed = !!thread.context?.includes(ticketId)
        const resumes = trigger.human && !!ticket && !mandateWithdrawn(ticket) && !followed
        if (!ticket || (!liveTicket(ticket) && !resumes)) continue
        reached.set(ticketId, { ticket, context: followed && (reached.get(ticketId)?.context ?? true) })
      }
      this.repo.threads.save(thread)
    }
    for (const [ticketId, { ticket, context: followed }] of reached) {
      this.tickets.addInput(ticket, { id: key('input', ticketId, 'trigger', trigger.id), kind: 'trigger', triggerId: trigger.id, at,
        ...trigger.human ? { human: true } : {}, ...followed ? { context: true } : {} })
    }
    const fanout = [...reached.keys()], context = fanout.filter(id => reached.get(id)!.context)
    const disposition = { fanout, ...context.length ? { context } : {}, at }
    this.repo.triggers.saveDisposition(trigger.id, disposition)
    // A person's message that no ticket decides, such as one that reached only tickets a person stopped or that follow the
    // Thread for context, and every bot's, goes to Eval.
    if (!this.owners(trigger).length) this.queueForEval(trigger)
    for (const ticketId of fanout) this.tickets.wake(ticketId)
    this.emit('trigger.received', { triggerId: trigger.id, threads: trigger.threads.map(threadKey) })
    return 'stored'
  }

  /**
   * The ready sweep: free slots, an empty eval queue, and open asks nobody is on. Intake is activity-driven, so an
   * issue quiet past the cursor produces no trigger and gets no worker: measured 2026-11-24, six ready issues idle
   * 62 to 84 hours on five free slots. One synthetic Trigger per pass enters the same Eval path a person's message
   * uses, so the judge — not this method — decides what an unowned issue deserves, and `ignore` is an answer.
   *
   * The Trigger is built here because `human` on it is not a parameter: `resumes` in `receive` is the door a
   * person's message walks through to wake a ticket its author stopped, and a sweep trigger with faked provenance
   * would open it. `SweepCandidate` has no `human` field, the check below is the guard (third pin after the unit
   * test and `formal/Intake.tla` C7), and `mandateWithdrawn` makes a stopped thread terminal, not merely ticketless.
   */
  sweep(pass: SweepPass): SweepResult {
    if (pass.slots <= 0) return { skipped: 'no-slots' }
    // The bound agent-inbox#1022 exists for, and its default 1 keeps every pin that test sets. What the default
    // also does is let one standing eval stop every pass: measured 2026-12-04, 51 of 60 passes ended
    // `skipped=eval-busy` with 0 dispatches, 3 free slots, and 8 ready tickets queued. The knob trades judge
    // pressure for dispatch; 2 lets the sweep use a slot the judge is not sitting on.
    const bound = this.options.sweepEvalBound ?? 1
    if (this.repo.threads.active().length >= bound) return { skipped: 'eval-busy' }
    const passed: { thread: string; reason: string }[] = []
    // The thread swept was a parked one past its wake, not an ask nobody has ever been put on.
    let parked = false
    // The thread swept had only ended tickets on it: work nobody is on, which the sweep exists to get moving.
    let rearmed = false
    const nowIso = this.now()
    const nowMs = Date.parse(nowIso)
    const reevalWindowMs = pass.reevalMs && pass.reevalMs > 0 ? pass.reevalMs : undefined
    const reevalDue = (thread: string, storedLastAt?: string): boolean => {
      if (!reevalWindowMs) return false
      const prev = pass.lastSweptAt?.(thread) ?? storedLastAt
      return !prev || (nowMs - Date.parse(prev)) >= reevalWindowMs
    }
    const sweptRecently = (thread: string): boolean => {
      if (!reevalWindowMs) return pass.cooled?.(thread, pass.day) === true
      const prev = pass.lastSweptAt?.(thread)
      return !!prev && (nowMs - Date.parse(prev)) < reevalWindowMs
    }
    for (const candidate of sweepRank(pass.board, pass.overBudget)) {
      const thread = threadKey(candidate.thread)
      const stored = this.repo.threads.get(thread)
      // A pass-over that stands on a judge's answer says which one, in the words the tick line counts.
      const bump = (reason: string): void => {
        passed.push({ thread, reason: verdictReason(reason, stored?.decided, id => this.repo.decisions.get(id)) })
      }
      // A public board lists strangers' issues, and the write-access scope is what keeps one from reaching a judge,
      // let alone a shell on this machine: ask it before spending the day's cooldown on an issue that cannot pass.
      const scope = this.options.scope.scope({ source: candidate.thread.source, meta: { ...candidate.meta, via: 'sweep', sweep: true } })
      if (!scope.listened) { passed.push({ thread, reason: `outOfScope:${scope.reason}` }); continue }
      // Newer than the sweep cursor is live conversation: the comment and review paths already heard it.
      if (stored?.lastAt && stored.lastAt > pass.cursor) { passed.push({ thread, reason: 'liveActivity' }); continue }
      // A raised bound is global, so the per-thread exclusion comes with it: the sweep never puts a second ask on
      // a thread the judge is already deciding. At the default bound the global check above already covers it.
      if (bound > 1 && stored && ((stored.pending?.length ?? 0) > 0 || stored.evaluating)) {
        passed.push({ thread, reason: 'evalInFlight' }); continue
      }
      const onThread = stored ? this.ticketsOnThread(stored) : []
      if (onThread.some(ticket => threadMandateWithdrawn(ticket))) { passed.push({ thread, reason: 'ticketStopped' }); continue }
      const relevant = onThread.filter(ticket => !stoppedAsDuplicate(ticket))
      // The Source states its own state, and it moved past the revision the last answer spoke to: a new question,
      // so the cooldowns below — which exist to stop the router re-asking one question — do not apply (design §2).
      // A Decision that recorded no revision answered a thread this Source states no state for (a person's comment,
      // an issue opened before the revision lane shipped): absence is not evidence of a change.
      const revised = !!candidate.revision && stored?.decided?.revision !== undefined
        && stored.decided.revision !== candidate.revision
      let reeval = false
      if (relevant.length && relevant.every(parkedWaiting)) {
        if (!pass.wakePassed?.(thread)) { passed.push({ thread, reason: 'wakePending' }); continue }
        if (!revised && sweptRecently(thread)) { bump('sweptToday'); continue }
        // The ticket is still open, so its worker is the one to ask: a judge accept on a thread that already has an
        // open ticket is overruled, so the ask would spend the day and start nobody. The router calls it back on its
        // own account, which is what a free slot buys this thread.
        const open = relevant.find(liveTicket)
        if (open) {
          if (!this.tickets.recall(open.id)) { passed.push({ thread, reason: 'parkedRefused' }); continue }
          pass.spend?.(thread, pass.day)
          pass.markSwept?.(thread, nowIso)
          return { reasked: thread, ticketId: open.id, parked: true, passed }
        }
        // Ended with that last word: the thread is unowned work again, and the judge decides what it deserves.
        parked = true
      } else if (relevant.some(ticket => liveTicket(ticket))) {
        const open = relevant.find(liveTicket)!
        const latest = open.assignments.at(-1)
        const parkedOnPerson = latest?.state === 'ended' && latest.endedReason === 'released' && waitsForPerson(open)
        if (!parkedOnPerson || !reevalWindowMs) { if (!revised) { bump('liveTicket'); continue } }
        else if (!reevalDue(thread, latest.report?.at ?? open.updatedAt) && !revised) { bump('sweptToday'); continue }
        reeval = true
      }
      else if (relevant.length) {
        // A wake still ahead of it is somebody watching: `schedulesWake` keeps that appointment alive across the end,
        // so the wake lane, not the sweep, owns the thread until its time passes.
        if (pass.wakePassed?.(thread) === false) { passed.push({ thread, reason: 'wakePending' }); continue }
        if (reevalWindowMs) {
          if (!revised && sweptRecently(thread)) { bump('sweptToday'); continue }
          reeval = true
        } else {
          const bound = pass.rearmBound ?? SWEEP_REARM_BOUND
          if ((pass.rearmUsed?.(thread, pass.day) ?? 0) >= bound) { passed.push({ thread, reason: 'rearmExhausted' }); continue }
          rearmed = true
        }
      }
      if (!rearmed && !reeval) {
        if (!revised && sweptRecently(thread)) { bump('sweptToday'); continue }
        if (reevalWindowMs && stored?.decided) {
          if (!reevalDue(thread, stored.decided.at) && !revised) { bump('sweptToday'); continue }
          reeval = true
        }
      }
      // The budget is the last gate, so the reason names the real blocker first, and it changes the queue: the
      // thread stays on the board, and the starved lane prints `sourceBudgetSpent` (design §4, T4).
      if (pass.overBudget?.(candidate.actor.id)) { passed.push({ thread, reason: 'sourceBudgetSpent' }); continue }
      const extraContext = pass.contextFor?.(candidate)
      const text = extraContext ? `${candidate.text}\n\n${extraContext}` : candidate.text
      const bucket = reevalWindowMs ? Math.floor(nowMs / reevalWindowMs) : undefined
      const trigger: Trigger = {
        id: rearmed
          ? `sweep:${thread}:${pass.day}:rearm:${pass.rearmUsed?.(thread, pass.day) ?? 0}`
          : revised
            // The revision's bytes name the ask, so a replayed listing cannot re-earn the judge turn.
            ? `sweep:${thread}:rev:${candidate.revision}`
            : bucket !== undefined
            ? `sweep:${thread}:reeval:${bucket}`
            : `sweep:${thread}:${pass.day}`,
        source: candidate.thread.source,
        threads: [candidate.thread],
        actor: candidate.actor,
        // Pinned: a sweep trigger is the router asking, never a person speaking.
        human: false,
        at: candidate.updatedAt,
        text,
        ...(candidate.channel ? { channel: candidate.channel } : {}),
        meta: { ...candidate.meta, via: 'sweep', sweep: true, ...(candidate.revision ? { revision: candidate.revision } : {}),
          ...(reeval || revised ? { reeval: true } : {}) },
      }
      this.receive(trigger)
      if (rearmed) pass.spendRearm?.(thread, pass.day)
      else pass.spend?.(thread, pass.day)
      pass.markSwept?.(thread, nowIso)
      this.emit('trigger.swept', { triggerId: trigger.id, threadKey: thread, passed, ...(rearmed ? { rearmed: true } : {}), ...(reeval ? { reeval: true } : {}) })
      return { swept: thread, ...(parked ? { parked: true } : {}), ...(rearmed ? { rearmed: true } : {}), passed }
    }
    return { skipped: 'no-eligible-issue', passed }
  }
}
