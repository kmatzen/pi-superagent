/** The Assessor port: renders each Candidate and sends it to the judge, one at a time; the judge's
 *  `ticket_decide` call brings the answer back. */
import { UserError, type Assessor, type AssessmentOutcome, type Candidate, type Engine, type Ticket } from '../core/index.ts'
import { inferredRuleIds } from './router.ts'
import { ACK_FORMAT } from './firstpost.ts'
import { threadUrl } from './pulls.ts'

export interface SessionPilot {
  // Must not block the engine's loop: request() runs inside an engine command.
  deliver(text: string, meta: { evalId: string }): void
}

export interface AssessorOptions {
  /** Optional override; the default prompt states the facts and the four answers. */
  render?(candidate: Candidate): string
  /**
   * Answers recorded for trigger sets judged before. Measured 2026-11-11: the engine re-asked a thread's
   * Eval every pass, the judge gave the same ignore each time, and the fleet burned ~39,000 judge calls a
   * day re-asking "get green" against the ticket that already owned it. A seen set for answers, not a cache
   * of truth: a new trigger id on the thread is a new question and goes to the judge.
   */
  memo?: { get(key: string): string | undefined; set(key: string, reason: string): void }
  /** Where a delivery or an answer threw. The slot is freed either way; this only says so in the log. */
  onStuck?: (where: 'deliver' | 'decide', evalId: string, error: unknown) => void
}

/** What a judge sees is the trigger set and the strength; that is what an answer belongs to. */
export const memoKey = (c: Candidate): string => `${[...c.triggers].map(t => t.id).sort().join('|')}|${c.strength}`

/** Released evals, newest last: 16 spans a judge cycle and bounds a router that runs for weeks. */
const RELEASED_KEPT = 16

export const renderCandidate = (c: Candidate): string => {
  const ticketLine = (t: Ticket): string => {
    const latest = t.assignments?.at(-1)
    const rep = latest?.report
    const status = t.ended ? `ended` : rep ? `open, latest report=${rep.state}: ${rep.summary.slice(0, 200)}` : 'open'
    return `- ${t.id} ${t.title} (${status})`
  }
  const hasOpenParked = c.tickets.some(t => !t.ended && t.assignments?.at(-1)?.state === 'ended' && t.assignments?.at(-1)?.endedReason === 'released')
  return [
  `Assess eval ${c.evalId} (policy ${c.policyVersion}, ${c.strength}).`,
  `Thread ${c.thread.key}`,
  ...c.triggers.map(t => `[${t.actor.id}${t.human ? '' : ' (not human)'} ${t.at}] ${t.text}`),
  ...(c.triggers.some(t => t.meta?.sweep === true)
    // The judge must know nobody spoke: "a person wants this" is the reason it accepts most GitHub candidates.
    ? [hasOpenParked
      ? 'The ready sweep sent this periodic reevaluation, not a person: a worker slot is free and an open ticket on this thread is parked with no running worker. '
        + 'Reevaluate what should happen next: answer accept (with rules: ["swept-ready-ask"]) to resume the open ticket with a fresh worker when work can proceed now; '
        + 'answer ignore when it still waits on a person or external blocker, or when its work is done.'
      : 'The ready sweep sent this, not a person: a worker slot is free and no worker is on this thread. '
        + 'accept is the answer when the issue is work an agent can take now; ignore when it needs a person first, '
        + 'when its work is done, or when it is chatter. Name the rule you matched, rules: ["swept-ready-ask"].']
    // The merge floor's wake carries the login of whoever merged the link before, so the judge must know the router wrote it.
    : c.triggers.some(t => t.meta?.via === 'merge-floor')
      ? ['The merge floor sent this, from the router, not the person its author line names: a link in this stack '
        + 'landed, and the floor is a lease the router holds. accept is the answer for the work the wake names; '
        + 'nobody spoke here, and no person changed their mind in this text.']
      : []),
  c.tickets.length ? `Tickets already on this thread:\n${c.tickets.map(ticketLine).join('\n')}` : 'No tickets on this thread yet.',
  'Answer with ticket_decide: accept (title, scope, bar, reason, acknowledgement for the asker, rules you matched, '
  + 'name, note for the worker), ignore (reason), stop (ticketId, reason), or unavailable (reason). '
  + 'The bar is the acceptance its worker is judged against: quote the one the ask states, and name one in a line '
  + 'when the ask states none — an accept that yields no bar is refused and no worker starts. '
  + 'Ignore is the answer for chatter, and for a request someone else already owns.\n'
  + `The acknowledgement is the first post on the asker's issue, and an accept is refused without it rendering in blocks: ${ACK_FORMAT}`,
  // Rendered from the registry the gate reads, so prompt and gate cannot drift (agent-inbox#2137).
  `The rules of an accept name ids from the rule registry the router enforces; a rules list naming anything else is refused — no mandate, no ticket, no worker. Admissible rule ids: ${inferredRuleIds().join(', ')}.`,
  ].join('\n')
}

/** GitHub threads carry only `#<issue>`; the judge should see the URL it describes and what counts as a request. */
export const renderCandidateFor = (repo?: string) => (c: Candidate): string => {
  const base = renderCandidate(c)
  const url = c.thread.key.startsWith('github:') ? threadUrl(c.thread.key.slice('github:'.length), repo ?? '') : undefined
  if (!url) return base
  return `${base.replace(`Thread ${c.thread.key}`, `Thread ${c.thread.key} (${url})`)}
`
    + 'This is GitHub: a person writing to the agent. accept is the answer for a concrete action '
    + 'the person asks the agent to take, including a request that calls itself a test. '
    + 'An artifact on its own — an alert, a sentry or monitoring link, a log, a screenshot, an issue or pull '
    + 'request number — IS the request: the person wants it diagnosed and resolved, so answer accept with that '
    + 'as the scope, name the rules you inferred (rules: ["artifact-implies-request"]) so the policy admits an '
    + 'inferred accept, and title the ticket after the thing to fix. '
    // inbox#1390 opened as a bare Slack permalink, and the accept invented its subject: a link carries no ask.
    + 'A link whose text never came with it — a Slack permalink, a doc link — is the pointer, not the ask: you '
    + 'cannot read what it holds. Answer unavailable naming "the ask is text behind a link I cannot open" so a '
    + 'person sees the gap; never title a ticket after a subject you guessed. '
    // #208 review: a login-gated alert link is named by both rules above, so the tie-break has to be in the prompt.
    + 'Which rule applies is reachability, not the link\'s host: when the ask is readable in the text you were '
    + 'given — alert text, a log, an issue body — the artifact rule stands and you accept; answer unavailable '
    + 'only when the URL is all you have and you cannot open its page. '
    + 'ignore is the answer for '
    + 'chatter, for messages addressed to a person, and for a request whose ticket is already open.'
}

export class SessionAssessor implements Assessor {
  private readonly pending = new Map<string, Candidate>()
  // One candidate in the conversation at a time. The engine hands over every due eval in one command, and
  // a burst of 41 (measured) once arrived as 41 messages in a running turn: pi steered them all into it,
  // the model answered out of order, and the tail expired. Queued, each costs ~15 s and gets its own turn.
  private readonly queue: string[] = []
  private inFlight: string | null = null
  /** The candidates this assessor let go, newest last: the late answer to a superseded card names one of these. */
  private readonly released = new Map<string, Candidate>()
  /** Evals already answered: without this, a duplicate answer would decide the copy that replaced them. */
  private readonly answered: string[] = []

  constructor(private readonly engine: () => Engine, private readonly pilot: SessionPilot,
              private readonly options: AssessorOptions = {}) {}

  // Idempotent per evalId: the engine re-runs a command after a crash, and a judged-twice candidate is a
  // double acknowledgement the operator reads.
  request(candidate: Candidate): void {
    if (this.pending.has(candidate.evalId)) return
    const memo = this.options.memo
    const key = memo && memoKey(candidate)
    const seen = key ? memo!.get(key) : undefined
    if (memo && key && seen !== undefined) {
      // Answer it as the judge answered last time, outside this engine command: the engine re-asks the same
      // set in a loop, and a loop must cost no model turn.
      this.engine().candidateDelivered(candidate.evalId)
      const trigger = candidate.triggers[0]
      if (trigger) queueMicrotask(() => { try { this.engine().decide(trigger.id, { kind: 'ignore', reason: seen, evalId: candidate.evalId }) } catch { /* the engine moved on; its next ask stands */ } })
      return
    }
    this.pending.set(candidate.evalId, candidate)
    if (this.inFlight === null) this.send(candidate)
    else this.queue.push(candidate.evalId)
  }

  private send(candidate: Candidate): void {
    this.inFlight = candidate.evalId
    try {
      this.pilot.deliver(this.options.render?.(candidate) ?? renderCandidate(candidate), { evalId: candidate.evalId })
      this.engine().candidateDelivered(candidate.evalId)
    } catch (error) {
      // Left held, this slot jams every later candidate behind it, and an undelivered eval has no deadline to expire on.
      this.options.onStuck?.('deliver', candidate.evalId, error)
      this.release(candidate.evalId)
    }
  }

  /** The next question goes out only after the current one is answered, so a turn carries one eval. */
  private drain(): void {
    if (this.inFlight !== null) return
    while (this.queue.length) {
      const id = this.queue.shift()!
      const next = this.pending.get(id)
      if (next) return this.send(next)
    }
  }

  get inFlightEval(): string | null { return this.inFlight }

  threadOf(evalId: string): string | undefined { return this.pending.get(evalId)?.thread.key ?? this.supersededOf(evalId)?.thread.key }

  /** The Candidate still outstanding for an eval: its accept is derived from the text of its triggers. */
  candidateOf(evalId: string): Candidate | undefined { return this.pending.get(evalId) }

  /** The Candidate of a released, unanswered eval; only the engine knows whether its card is the one being decided (#257). */
  supersededOf(evalId: string): Candidate | undefined {
    return this.answered.includes(evalId) ? undefined : this.released.get(evalId)
  }

  release(evalId: string): void {
    const candidate = this.pending.get(evalId)
    this.pending.delete(evalId)
    if (candidate) {
      this.released.set(evalId, candidate)
      while (this.released.size > RELEASED_KEPT) this.released.delete(this.released.keys().next().value as string)
    }
    if (this.inFlight === evalId) { this.inFlight = null; this.drain() }
  }

  // The ticket_decide tool lands here; only the engine decides whether an answer still counts.
  decide(evalId: string, outcome: AssessmentOutcome): void {
    // A late answer naming a released eval is the re-filed card's race: route it to the engine, which decides. (#257)
    const candidate = this.pending.get(evalId) ?? this.supersededOf(evalId)
    if (!candidate) throw new UserError('evalFinished', { eval: evalId })
    const trigger = candidate.triggers[0]
    if (!trigger) throw new UserError('notAdmissible', { reason: 'this eval carries no trigger' })
    if (this.options.memo && outcome.kind === 'ignore') this.options.memo.set(memoKey(candidate), typeof outcome.reason === 'string' ? outcome.reason : 'the same triggers were ignored before')
    // The answer is spent whether the engine takes it or refuses it; rethrow the refusal, free the slot on the way out.
    try {
      this.engine().decide(trigger.id, { ...outcome, evalId })
      this.answered.push(evalId)
      while (this.answered.length > RELEASED_KEPT) this.answered.shift()
    } catch (error) {
      this.options.onStuck?.('decide', evalId, error)
      throw error
    } finally {
      this.release(evalId)
    }
  }

  /** The panel's waiting list: who has not answered, and how big the ask is. */
  waiting(): Array<{ evalId: string; triggers: number; thread: string }> {
    return [...this.pending.values()].map(c => ({ evalId: c.evalId, triggers: c.triggers.length, thread: c.thread.key }))
  }
}
