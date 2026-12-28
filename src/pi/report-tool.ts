import { parsePull } from './pulls.ts'
import { LEAD_WORDS, REPORT_EXAMPLES, REPORT_WRITING, SHAPE_RULE_TEXT, VOICE_REFUSED, voiceProblems } from './voice.ts'
import { ageOf, type LiveChildProbe } from './worker-stall.ts'
import type { SpendEnvelope } from './delegation.ts'

export type { SpendEnvelope }

export interface ReportTool {
  name: string
  label: string
  description: string
  parameters: Record<string, unknown>
  execute(id: string, args: Record<string, unknown>): { content: Array<{ type: 'text'; text: string }>; isError?: boolean }
}

/** A tool that must ask something outside the worker's process — the merge surface, read from GitHub — answers on
 *  a promise. The harness awaits a tool's answer, so the read is the worker's own boundary, not a note it can ignore. */
export interface AsyncReportTool extends Omit<ReportTool, 'execute'> {
  execute(id: string, args: Record<string, unknown>): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>
}

/** Who ended a run: the worker, a crash, a run with no report ('silent'), or a launch that failed. */
export type ReportOrigin = 'worker' | 'crash' | 'silent' | 'launch'

/**
 * Whether the router took the report. `dropped` is the answer a worker never used to get: the ticket it
 * reported on had no live worker, so nothing was recorded and no reply was posted, and the tool still said
 * `reported`. Measured 2026-11-09 on #255 — a report at 08:59:23Z ended the run, a queued copy of the mandate
 * surfaced at ~09:01Z, the worker ran again and reported, and the issue gained no comment. Every later run of
 * that ticket started from the belief that the previous one had spoken.
 */
export type ReportOutcome = 'recorded' | 'dropped'

export type Reporter = (state: string, summary: string, question?: string | null, origin?: ReportOrigin,
                        pullRequests?: readonly string[], wakeInMinutes?: number, notes?: string,
                        branch?: string) => ReportOutcome | void

/** How soon a fresh worker may be called back to check what a worker left running, in minutes. */
export const WAKE_MIN = 5
export const WAKE_MAX = 360

/** Minutes the wake must land past the stated ETA: a 95-minute job wakes at 100, not at a guessed round 30. */
export const WAKE_BUFFER_MINUTES = 5

/** The spend autonomy ruling (agent-inbox#2079): under this ceiling, inside the deployment envelope, a spend ask
 *  is a rails defect, so the ask path refuses it. The ceiling is under, not at: a report of exactly 100 asks. */
export const SPEND_CEILING_USD = 100

/** The classes an ask may declare. Only `spend` is delegable; every other category is an approval class the
 *  ruling preserved, and stays an ask at any size. Classification reads these fields, never the report's tone. */
export const REPORT_CATEGORIES = ['spend', 'environment', 'credential', 'route', 'provider', 'outbound', 'seal-rewrite'] as const

/** The tool's word for the ask (`blocked`) and the board's word for it (`needs_decision`): the gate guards both. */
const ASK_STATES = new Set(['blocked', 'needs_decision'])

/** How many failing calls the shape gate refuses before posting with the hints — mirrors MAX_JUDGE_REFUSALS
 *  (report-judge.ts): the gate teaches, it does not censor, so a ticket is never held open forever on shape. */
export const MAX_SHAPE_REFUSALS = 2

const usd = (n: number): string => `$${n.toFixed(2)}`

export interface ReportToolDeps {
  /** The assignment's process tree read at report time. The worker role wires its own scope; a process hosting no worker leaves it out. */
  liveChild?: LiveChildProbe
  /** The deployment's remaining spend room, read at report time from the ledger and cap the paid guard uses. Unwired means no proof of delegation, so no ask is refused. */
  spendEnvelope?: () => SpendEnvelope
}

const NOT_RECORDED = 'not recorded: this ticket has no running worker, so nothing was written to it and no reply was posted. '
  + 'End your turn now. A comment on the issue starts the work again; reporting again reaches nobody.'

/** Refused here, not in the router: `pullRequests` entries the router's `parsePull` rejects used to be skipped
 *  with one `pull.unreadable` WARN, so a `ready` report whose only URL was malformed completed its ticket with
 *  the pull request untracked and unreviewed — exit 0, no receipt, no signal. The worker is in its run at this
 *  boundary and can re-report; the router's warn is one process later and reaches nobody. Same parser, so the
 *  report is never stricter than the follow: trailing slash and query string stay valid, and a non-github.com
 *  host stays a rejection — by design, and now said out loud. */
const PULL_URL_HELP = 'report the URL gh pr create printed, e.g. https://github.com/<owner>/<repo>/pull/<number>'

/** A ready report that names a path on the box as its deliverable closes the ticket over work GitHub never got. */
const BOX_PATH = /(?:~|\/(?:home|Users|var)\/)[^\s`,)\]]*/
const ARCHIVE_NAMED = /\.bundle\b|git bundle create|format-patch/i
const PUSH_BY_A_PERSON = /\b(?:must|needs?|ready for|for a person|someone with rights|please|you)\b[^.\n]{0,40}\bpush\b|\bpush(?: it)?\b[^.\n]{0,30}\b(?:branch|for me|origin)\b/i
const LOCAL_DELIVERY_HELP = 'a ready report means GitHub holds the work. Push the branch and report the pull request URL; '
  + 'fork the repository if its upstream will not take your push. When nothing you can push to exists, report blocked and '
  + 'name the grant you lack: the router publishes a branch you commit in the workspace, so an archive buys nothing. '
  + 'Measured on agent-inbox#1504: a bundle in the state directory, a closed ticket, no branch on GitHub. '
  + 'Nothing was reported; call ticket_report again.'

export function reportTool(report: Reporter, deps: ReportToolDeps = {}): ReportTool {
  // Counted per tool instance; the worker role registers one per run (worker-role.ts), so the budget is per worker, not per call.
  let shapeRefusals = 0
  return {
    name: 'ticket_report', label: 'Report the ticket result',
    description: 'Report the result of this ticket. Call it once, at the end. state=blocked requires one yes/no question for the operator. '
      + 'state=waiting means something you started still runs (training, CI, a deploy): state expectedDurationMinutes (or dueAt, ISO 8601) '
      + 'for that work, and set wakeInMinutes to when a fresh worker '
      + `should check on it (${WAKE_MIN}-${WAKE_MAX}) — the wake must cover the ETA plus a ${WAKE_BUFFER_MINUTES}-minute buffer, and a round 30/60/90 the ETA does not explain is refused (a 95-minute job wakes at 100). `
      + 'Say in notes what to check. '
      + 'summary is posted on the issue for the person who asked. It is checked before it is posted: a summary that fails the '
      + `plain-language shape check is refused for the first ${MAX_SHAPE_REFUSALS} calls, then it posts with the hints appended. `
      + SHAPE_RULE_TEXT + ' ' + REPORT_WRITING + '\n' + REPORT_EXAMPLES + '\n'
      + 'notes is private: what the next worker on this ticket needs (where things are, commands, what to check). It is never posted. '
      + 'pullRequests lists the URLs of the pull requests this work opened; leave it out when the work changed no repository. '
      + 'Every entry must be the URL gh pr create printed, on github.com — an entry the router cannot follow refuses the report. '
      + 'branch names the local branch carrying committed work the fleet could not push, so the receipt can hand it to a person.',
    parameters: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: ['ready', 'waiting', 'blocked', 'failed', 'cancelled'] },
        summary: { type: 'string', description: 'Public explanation of the result, why it matters, and what happens next. Include the context and links needed to understand any decision.' },
        question: { type: 'string', description: 'For blocked work: one concrete yes/no decision, naming the action and target. Explain the recommendation and what is waiting in summary; required approval stays pending.' },
        pullRequests: { type: 'array', items: { type: 'string' } },
        wakeInMinutes: { type: 'number', description: `Minutes until a fresh worker checks on what is still running (${WAKE_MIN}-${WAKE_MAX}). For state=waiting it must cover expectedDurationMinutes (or dueAt) plus the ${WAKE_BUFFER_MINUTES}-minute buffer; a round wake the ETA does not explain is refused.` },
        expectedDurationMinutes: { type: 'number', description: `For a waiting report: minutes the work you left running is expected to take. The gate refuses a wakeInMinutes earlier than this plus the ${WAKE_BUFFER_MINUTES}-minute buffer, and refuses a round wake this duration does not explain.` },
        dueAt: { type: 'string', description: `For a waiting report: ISO 8601 timestamp when the awaited work is due, an alternative to expectedDurationMinutes (which wins if both are given). With no wakeInMinutes, the wake is derived as dueAt minus now plus the ${WAKE_BUFFER_MINUTES}-minute buffer.` },
        notes: { type: 'string' },
        branch: { type: 'string' },
        spendEstimateUSD: { type: 'number', description: 'For an ask: the campaign money the action would spend. Under the delegated ceiling and inside the deployment envelope, the ask is refused — decide, buy, report.' },
        category: { type: 'string', enum: [...REPORT_CATEGORIES], description: 'For an ask: what class of action it is. Only `spend` is delegable; every other category keeps its approval requirement at any size.' },
      },
      required: ['state', 'summary'],
    },
    execute: (_id, args) => {
      const a = args as unknown as { state: string; summary: string; question?: string; pullRequests?: unknown; wakeInMinutes?: unknown; notes?: unknown; branch?: unknown; spendEstimateUSD?: unknown; category?: string; expectedDurationMinutes?: unknown; dueAt?: unknown }
      const pulls = Array.isArray(a.pullRequests) ? a.pullRequests.filter((p): p is string => typeof p === 'string') : []
      const unreadable = pulls.filter(url => !parsePull(url))
      if (unreadable.length) {
        return {
          isError: true,
          content: [{ type: 'text', text: `not a pull request URL: ${unreadable.map(u => u.slice(0, 200)).join(', ')} — ${PULL_URL_HELP}. Nothing was reported; fix the entry and call ticket_report again.` }],
        }
      }
      // agent-inbox#2134: the brief told the worker its summary "is checked before it is posted and refused" while
      // the checker sat exported and unimported (2026-12-03: "word-shape rules are advice"). Re-armed: the first
      // MAX_SHAPE_REFUSALS failing calls are refused with the checker's own reasons and record nothing, so the
      // worker can fix the shape and re-report; after that the report posts with the hints appended.
      const shape = voiceProblems(a.summary ?? '', a.question ?? null, { leadWords: LEAD_WORDS })
      let shapeHints = ''
      if (shape.length) {
        if (shapeRefusals < MAX_SHAPE_REFUSALS) {
          shapeRefusals += 1
          return { isError: true, content: [{ type: 'text', text: VOICE_REFUSED(shape) }] }
        }
        shapeHints = `\n\nWord-shape hints from the plain-language check: ${shape.join('; ')}`
      }
      // The engine refuses a question on a ready result; saying so here lets the worker fix it in this turn, where the
      // router's refusal reached no one (2026-11-12: a ready report asking for owner approval was dropped unread).
      if (a.question && a.state === 'ready') {
        return {
          isError: true,
          content: [{ type: 'text', text: 'a ready result cannot carry a question: report blocked with the question if you need a person, or put the follow-up in the summary. Nothing was reported; call ticket_report again.' }],
        }
      }
      const suppliedWake = typeof a.wakeInMinutes === 'number' && Number.isFinite(a.wakeInMinutes) ? a.wakeInMinutes : undefined
      const refuse = (why: string) => ({ isError: true, content: [{ type: 'text' as const, text: `${why} Nothing was reported; call ticket_report again.` }] })
      // agent-inbox#2087: prose said “not a round 30” and the range-only gate passed a guessed 30 like a computed 100; the ETA is a measured field now.
      if (a.state === 'waiting') {
        if (a.expectedDurationMinutes !== undefined
          && !(typeof a.expectedDurationMinutes === 'number' && Number.isFinite(a.expectedDurationMinutes) && a.expectedDurationMinutes >= 0)) {
          return refuse('expectedDurationMinutes must be a non-negative number of minutes: the gate measures the wake against it.')
        }
        if (a.dueAt !== undefined && (typeof a.dueAt !== 'string' || !Number.isFinite(Date.parse(a.dueAt)))) {
          return refuse('dueAt must be an ISO 8601 timestamp (e.g. 2026-12-27T18:00:00Z): the wake is measured from it.')
        }
      }
      const etaMinutes = typeof a.expectedDurationMinutes === 'number' && Number.isFinite(a.expectedDurationMinutes)
        ? a.expectedDurationMinutes
        : (typeof a.dueAt === 'string' && Number.isFinite(Date.parse(a.dueAt))
          ? Math.max(0, Math.ceil((Date.parse(a.dueAt) - Date.now()) / 60_000))
          : undefined)
      // A derived wake is the tool's own arithmetic; the predicates below judge a worker's typed number.
      const derivedWake = a.state === 'waiting' && suppliedWake === undefined && etaMinutes !== undefined
      const wake = derivedWake ? Math.max(WAKE_MIN, etaMinutes + WAKE_BUFFER_MINUTES) : suppliedWake
      if (a.state === 'ready') {
        const published = `${a.summary ?? ''}\n${a.question ?? ''}\n${a.notes ?? ''}`
        const named = ARCHIVE_NAMED.test(published)
        const handed = !pulls.length && BOX_PATH.test(published) && PUSH_BY_A_PERSON.test(published)
        if (named || handed) {
          return refuse(`ready refused: the report ${named ? 'names a git bundle or patch archive as the deliverable' : 'hands a person a path on this box to push'}, and that is not delivery. ${LOCAL_DELIVERY_HELP}`)
        }
        // agent-inbox#2037: `ready` frees the slot a live child keeps hot (git 715ca8f: one `ssh`, 3 h 32 m); `waiting` is left open so a parked worker is never pushed to kill the child it awaits.
        const child = deps.liveChild?.()
        if (child) {
          return refuse(`ready refused: pid ${child.pid} (\`${child.command}\`, ${ageOf(child.ageSeconds)} old) is a process this run started and has not closed, and a ready report frees the slot while it keeps the machine. `
            + 'Stop it, then call ticket_report again; if the work it is doing belongs to the ticket, report waiting with wakeInMinutes instead.')
        }
      }
      if (a.state === 'waiting' && wake === undefined) {
        return refuse(`waiting needs wakeInMinutes: when a fresh worker should check on what you left running (${WAKE_MIN}-${WAKE_MAX}).`)
      }
      if (wake !== undefined && (wake < WAKE_MIN || wake > WAKE_MAX)) return refuse(`wakeInMinutes must be ${WAKE_MIN}-${WAKE_MAX}.`)
      if (wake !== undefined && a.state !== 'waiting' && a.state !== 'blocked') {
        return refuse('only a waiting or blocked report schedules a wake-up: if something you started still runs, report waiting.')
      }
      if (a.state === 'waiting' && wake !== undefined) {
        if (etaMinutes === undefined) {
          return refuse('waiting needs expectedDurationMinutes (or dueAt): how long the work you left running is expected to take, so the wake is measured against an ETA instead of the round number at hand. ')
        }
        const minimum = etaMinutes + WAKE_BUFFER_MINUTES
        // wake 30 with ETA 30 is the justified round number: the ETA is on the grid and the wake lands at/after it.
        const roundWakeJustified = wake % 30 === 0 && etaMinutes % 30 === 0 && wake >= etaMinutes
        if (!derivedWake && wake < minimum && !roundWakeJustified) {
          return refuse(`wakeInMinutes ${wake} wakes a fresh worker before the stated ETA is due: expectedDurationMinutes ${etaMinutes} + ${WAKE_BUFFER_MINUTES}-minute buffer = ${minimum}. Set wakeInMinutes to ${minimum} or later; an early wake is a paid no-op session.`)
        }
        if (!derivedWake && wake % 30 === 0 && etaMinutes % 30 !== 0) {
          return refuse(`wakeInMinutes ${wake} is a round number the stated duration does not explain: expectedDurationMinutes ${etaMinutes} + ${WAKE_BUFFER_MINUTES}-minute buffer computes ${minimum}. Wake at ${minimum} — ${wake} is the guess “not a round 30” named.`)
        }
      }
      // agent-inbox#2079: "under US$100 of campaign money: decide, buy, report" lived in AGENTS.md prose, and prose
      // on the ask path is a wish — workers filed decision requests for spends the operator had already delegated
      // ("why did i have to ask for it?", at $0 of $100 spent). The gate reads the report's structured fields, never
      // its tone, and the envelope is the paid guard's own source; no envelope wired means no proof of delegation.
      const est = typeof a.spendEstimateUSD === 'number' && Number.isFinite(a.spendEstimateUSD) ? a.spendEstimateUSD : undefined
      if (ASK_STATES.has(a.state) && a.category === 'spend' && est !== undefined) {
        const envelope = deps.spendEnvelope?.()
        if (envelope?.enabled && est <= envelope.remainingUSD && est < SPEND_CEILING_USD) {
          return refuse(`spend ask refused: ${usd(est)} is inside the envelope the operator delegated — inside envelope: decide, buy, report. `
            + `The delegated ceiling is ${usd(SPEND_CEILING_USD)} and ${usd(envelope.remainingUSD)} remains of this deployment's cap, so the ask is the rails defect the ruling names. `
            + 'Buy it, and report what you spent, with its ceiling, in the summary. '
            + 'Asking stays correct above the ceiling, above the remaining envelope, and for every non-spend category (environment, credential, route, provider, outbound, seal-rewrite).')
        }
      }
      const notes = typeof a.notes === 'string' && a.notes.trim() ? a.notes.trim().slice(0, 8000) : undefined
      const branch = typeof a.branch === 'string' && a.branch.trim() ? a.branch.trim().slice(0, 200) : undefined
      const outcome = report(a.state, a.summary, a.question ?? null, undefined, pulls.length ? pulls : undefined, wake, notes, branch)
      // A reporter that answers nothing (the worker pane's file bridge) cannot know the verdict; say the plain
      // thing. The router process says `dropped` loudly in its own log, which is where the operator reads it.
      return { content: [{ type: 'text', text: outcome === 'dropped' ? NOT_RECORDED : `reported${shapeHints}` }] }
    },
  }
}
