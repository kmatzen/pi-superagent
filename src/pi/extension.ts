/** The package entry point: the router in the session the start script launches, the worker role inside a
 *  worker, and inert everywhere else. */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { rm, statfs } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const runGit = promisify(execFile)
import { join, resolve } from 'node:path'
import { Engine, endedByItsPulls, latestReport, Locks, ownerOnThread, passBar, reasonText, routingCoverage, runningAssignment, triageCounts, UserError, declineMessage, isDecline, type AssessmentOutcome, type Assignment, type Assessor, type Candidate, type CoverageReport, type TriageState, type Decision, type OutboundMessage, type Policy, type Reason, type SweepResult, type ThreadRef, type Ticket, type TicketInput, type Trigger } from '../core/index.ts'
import { SqliteRepositories } from './store.ts'
import {GithubSource, WON_SLOT_KEY, publishBody, wonSlotReason, type GithubApi, type IssueState} from './source-github.ts'
import { ghApi, ghCall, ghPulls } from './gh-api.ts'
import { followedPulls, parsePull, parseThread, pullUrl, PullFollower, threadOfPull, wakeOnChecks, type ChecksState, type CheckWakePorts, type PullApi, type PullRef, type PullState, type ReconcileReport } from './pulls.ts'
import { mergeFloor, type MergeFloorPorts } from './merge-stack.ts'
import { PullTracker } from './tracker.ts'
import { FreshnessGate } from './freshness.ts'
import { CommentOutbox } from './outbox.ts'
import { ACK_FORMAT, ACK_REFUSED, BAR_PARKED, BAR_REFUSED, MAX_ACK_REFUSALS, MAX_BAR_REFUSALS, NO_BAR_NOTICE, fallbackAcknowledgement, runOnProblems } from './firstpost.ts'
import { IssueCloser } from './issue-closer.ts'
import { PiExecutor } from './executor.ts'
import { renderCandidateFor, SessionAssessor, type SessionPilot } from './assessor.ts'
import { openJudge, type Judge } from './judge.ts'
import { purgeWorkerHomes } from './git-credentials.ts'
import { openLog } from './log.ts'
import { armRouterSignals } from './signal-guard.ts'
import { openWorkerView } from './worker-view.ts'
import { herdrCli, type Herdr } from './herdr.ts'
import { HerdrWorkers } from './herdr-workers.ts'
import { cpus, totalmem } from 'node:os'
import { capWorkerGroup, groupLimits, installShim, limitsBrief, limitsFor, scopesWork, type GroupLimits } from './worker-limits.ts'
import { ageOf, networkChildOfWorker, type NetworkChildProbe } from './worker-stall.ts'
import { reportTool, type ReportOrigin } from './report-tool.ts'
import { chainRebaseLockTool } from './stack-tool.ts'
import { LINKS_KEY, RebaseLocks, wakeStackAbove } from './stack.ts'
import { pullEndText, receiptText, type PullReport, type ReportedRun } from './receipts.ts'
import { declaredTargetRepo, targetRepoBrief, type TargetRepo } from './target-repo.ts'
import { archivePatch, isPublished, isSaved, publishThenArchive, type PatchFailure, type SavedPatch } from './patch-archive.ts'
import { isListed } from './authors.ts'
import { workerRole } from './worker-role.ts'
import { createPanelServer } from './server.ts'
import { checkoutRepository, guardExtension, prepareWorkspace, setupProblems } from './workspace.ts'
import { briefFor, ghAccounts, loadSdk, paidBrief, policyOf, pullBrief, pushCredentialBrief, scopeOf, type RouterConfig, type SdkSurface } from './router.ts'
import { parsePaidModelLabel, parsePaidModelLabels, readSpendEnvelope, spendCapOf, type PaidGrant } from './delegation.ts'
import { mintBrief, mintPaidGrant, paidLaneEnv, readPaidSeat, type Mint } from './paid-mint.ts'
import { paidPolicy, type Grant } from './paid-lane.ts'
import { ghPushProbe, namedRepos, parseTokenMap, preflightRefusal, pushAccessCache, selectTokenFile, selectWorkCredential, type PullMode, type PushAccess, type WorkCredential } from './push-access.ts'
import { escapeControlTokens, unescapeControlTokens } from './chatml.ts'

/**
 * A standing ask re-earns its launch a bounded number of times per day. The counter lives in the store,
 * not in labels: a label the router adds and removes without memory is a surface that lies to the board.
 * Measured 2026-11-10: the one-shot grant left 5 standing asks queued 57 hours with 8 free slots, and an
 * unbounded re-grant would turn a stuck ask into a launch loop. Cap 2 per issue per day.
 */
/**
 * The qualification for a standing ask to re-earn its launch: there is work on the thread, it is not
 * finished, its worker's assignment ended by release, and no agent is live on it. A ticket whose worker reported
 * `ready` on a pull request still open is delivered work, not a queue entry; a ticket with a worker is running.
 * Written after the live check 2026-11-10 proved the label journal cannot answer this question.
 */
export const standingAskEntitled = (
  ticket: { id?: string, ended?: unknown,
    assignments: readonly { state: string, endedReason?: string, report?: { state?: string } }[],
    follows?: readonly { closed?: unknown }[] } | undefined,
  liveWorkers: readonly { ticketId?: string }[],
): boolean => {
  if (!ticket || ticket.ended) return false
  const last = ticket.assignments[ticket.assignments.length - 1]
  if (!last || last.state !== 'ended' || last.endedReason !== 'released') return false
  // The core writes 'released' (core/tickets.ts). An earlier draft of this rule tested 'release',
  // matched nothing, and the re-grant fired in tests and never on the board. The live check found it.
  // A report that awaits a human parks the work on a person, not on the fleet: `ready` with a pull request out
  // for review, or `blocked` awaiting an answer. The queue label kept these out of the re-grant by accident;
  // labels are obsolete (operator, 2026-11-10), so the predicate has to say it on purpose. A worker that reported
  // ready and then died must not be replaced by a second worker opening a competing pull request.
  if (awaitsAHumanState(last.report?.state ?? '')) return false
  // The same park from the other side: delivered work under review, which a fresh worker would compete with (2026-11-10).
  // Not a draft a lost run left open: four tickets sat orphaned behind theirs for six hours (2026-11-12).
  if (last.report?.state === 'ready' && (ticket.follows ?? []).some(f => !f.closed)) return false
  return !liveWorkers.some(w => ticket.id !== undefined && w.ticketId === ticket.id)
}

/**
 * Launches one issue gets from the standing queue per day when the operator sets nothing; the setting is
 * `PI_SUPERAGENT_REGRANT_CAP`. Measured 2026-11-23: eight threads stuck at 2 of 2 with `starved=8
 * oldestStarvedH=65.6`, and no knob — the lane was widened by editing this file, and the next install lost it.
 */
export const REGRANT_CAP = 2
/** Evaluations in flight that stand the ready sweep down. `PI_SUPERAGENT_SWEEP_EVAL_BOUND`, default 1: any eval. */
export const SWEEP_EVAL_BOUND = 1

/** Revision asks one issue may cause per day: a feed that rewrites its own descriptions buys one judge ask per rewrite. `PI_SUPERAGENT_REVISION_ASK_BOUND`. */
export const REVISION_ASK_BOUND = 4
export const REVISION_KEY = 'router:revision'
/** Launches one login's feed may cause per day, past which the queue demotes it. `PI_SUPERAGENT_SOURCE_STAFF_BOUND`. */
export const SOURCE_STAFF_BOUND = 4
export const SOURCE_STAFF_KEY = 'router:sourceStaff'
/** The paid-model grants the deployment declares, in the `paid-model=<model>:<usd>` words the mint and the
 *  worker brief speak. A card on the board grants no money (design §5): the ceiling is deployment config. */
export const paidGrantLabels = (cfg: RouterConfig): string[] =>
  (cfg.paidModelGrants ?? []).map(g => `paid-model=${g.model}:${g.capUsd}`)

/** The deployment's paid-model grants, from `model:usd,model:usd`. One parser, so a fixture that sets the env the
 *  deployment sets gets the grants the deployment gets. An item that names no model and cap is dropped, not a
 *  startup failure: the paid lane refuses a malformed grant per ticket, where a person sees it. */
export const parsePaidGrants = (value: string | undefined): PaidGrant[] =>
  (value ?? '').split(',').map(item => item.trim()).filter(Boolean)
    .map(item => parsePaidModelLabel(`paid-model=${item}`))
    .filter((g): g is PaidGrant => !!g)

/**
 * Unanswered judge work the standing queue will grant into (`PI_SUPERAGENT_REGRANT_JUDGE_BACKLOG`): a grant is a
 * Trigger and a Trigger buys a judge turn. Measured 2026-12-04, six hours of a healthy router — 89 grants issued
 * while the judge was reaped 3 times, a re-open cost 323 s and an answered turn 27-56 s, so one 45 s beat drains
 * one turn, and 4 is three beats of judge time.
 */
export const REGRANT_JUDGE_BACKLOG = 4

/** Queued Triggers, each thread's in-flight Eval, plus `prompts` the router could not feed the session (the wedge). */
export const judgeBacklog = (threads: readonly { pending?: string[], evaluating?: unknown }[], prompts = 0): number =>
  threads.reduce((n, t) => n + (t.pending?.length ?? 0) + (t.evaluating ? 1 : 0), prompts)

/** At the limit the lane stands down; a deferral spends no grant, so the ask launches on the pass the queue drains. */
export const regrantDefers = (queued: number, limit = REGRANT_JUDGE_BACKLOG): boolean => queued >= limit

/** May a thread be re-granted? An open ticket: by its work's state. No ticket ever: yes, it is starved work, unless
 *  its request is with the judge now. Only ended tickets: no, the work is decided (finished, awaiting its pull
 *  requests, or stopped) and would be duplicated. */
export const regrantable = (
  open: Parameters<typeof standingAskEntitled>[0],
  everTicketed: () => boolean,
  liveWorkers: readonly { ticketId?: string }[],
  judging: () => boolean = () => false,
): boolean => open ? standingAskEntitled(open, liveWorkers) : !everTicketed() && !judging()
export const REGRANT_KEY = 'router:regrant'
/** The ready sweep's day counter, kept apart from `REGRANT_KEY` so taking a slot on a quiet issue spends no re-grant. */
export const SWEEP_KEY = 'router:sweep'
/** The sweep's read position: the moment its last pass read the board up to (see `Intake.sweep`'s cursor rule). */
export const SWEEP_CURSOR_KEY = 'router:sweep:cursor'
/** Per-thread timestamp of the last sweep reevaluation, so quiet open issues cycle back through the judge. */
export const SWEEP_REEVAL_KEY = 'router:sweep:reeval'
/** Default cadence (minutes) for periodic judge reevaluation of quiet open issues. `PI_SUPERAGENT_SWEEP_REEVAL_MINUTES`; 0 disables. */
export const SWEEP_REEVAL_DEFAULT_MINUTES = 60
/** One sweep per issue per day when periodic reevaluation is disabled. */
export const SWEEP_CAP = 1
/**
 * Re-arms per issue per day, for an issue whose tickets have all ENDED (agent-inbox board rule, 2026-12-04: "if
 * someone is working on an issue, then fine. But if no one is, then the superagent needs to get it moving"). Kept
 * apart from `SWEEP_KEY` so an ended ticket's re-arm does not eat the day's one ordinary sweep.
 */
export const SWEEP_REARM_KEY = 'router:sweep:rearm'
export const SWEEP_REARM_BOUND = 2
/**
 * The appointment a `waiting` report gets when it names none, in hours (`PI_SUPERAGENT_WAKE_DEFAULT_HOURS`): long
 * enough for a build or a training run to finish, short enough that a park is found the same day (agent-inbox#1127).
 */
export const WAKE_DEFAULT_HOURS = 6
/** Workers on a run at once when the operator sets nothing. `PI_SUPERAGENT_MAX_WORKERS`. */
export const MAX_WORKERS_DEFAULT = 4
/** Minutes a settled, quiet worker holds its slot before idle parking. `PI_SUPERAGENT_WORKER_IDLE_PARK_MINUTES`. */
export const WORKER_IDLE_PARK_DEFAULT_MINUTES = 20
/** No-artifact turns that stop a worker. `PI_SUPERAGENT_WORKER_SPIN_TURNS`. */
export const WORKER_SPIN_DEFAULT_TURNS = 12
/** Minutes a silent run holds its slot before the lease takes it. `PI_SUPERAGENT_WORKER_LEASE_MINUTES`. */
export const WORKER_LEASE_DEFAULT_MINUTES = 20
/**
 * The appointment a report leaves behind: the one its worker named, the default for a `waiting` end that named none,
 * and none for any other report, which ends the watch (agent-inbox#1127).
 */
export const wakeAtOf = (state: string, wakeAt: string | undefined, at: string, hours = WAKE_DEFAULT_HOURS): string | undefined =>
  wakeAt ?? (state === 'waiting' ? new Date(Date.parse(at) + hours * 3_600_000).toISOString() : undefined)
/** Sweeps spent today, from the same day-keyed counter shape the re-grant lane uses: the panel's `swept` number. */
export const sweepCount = (counters: RegrantCounters | undefined, day: string): number =>
  counters?.day === day ? Object.values(counters.perIssue).reduce((used, n) => used + n, 0) : 0
/** `SweepResult.passed` counted per reason, first-seen order: the histogram the `sweep.passed` line carries. */
export const sweepReasonCounts = (passed: SweepResult['passed']): Record<string, number> => {
  const counts: Record<string, number> = {}
  for (const p of passed ?? []) counts[p.reason] = (counts[p.reason] ?? 0) + 1
  return counts
}
/** Issues past the day's re-arm bound — the threads the lane stopped re-arming, in the `rearmExhausted=` token. */
export const rearmExhaustedCount = (counters: RegrantCounters | undefined, day: string, bound = SWEEP_REARM_BOUND): number =>
  counters?.day === day ? Object.values(counters.perIssue).filter(used => used >= bound).length : 0
/** The `sweep.passed` fields: a re-arm returns `swept` (src/core/intake.ts:256-256) and emits `sweep.emitted`, so its counts come from the day's counters, never `out.rearmed`. */
export const sweepPassFields = (out: SweepResult, day: string, rearms: RegrantCounters | undefined) => ({
  day, skipped: out.skipped, passed: out.passed?.length ?? 0, reasons: sweepReasonCounts(out.passed),
  rearmed: sweepCount(rearms, day), rearmExhausted: rearmExhaustedCount(rearms, day),
})
/** The `routing.coverage` fields: what the board is owed, and which threads owe a decision nobody recorded. */
export const coverageFields = (report: CoverageReport) => ({
  open: report.totals.open, decided: report.totals.decided, suppressed: report.totals.suppressed,
  gaps: report.totals.gaps, unsaid: report.totals.unsaid,
  gapThreads: report.gaps.slice(0, 8).map(row => `${row.thread}${row.verdict === 'unsaid' ? ' (unsaid)' : ''}`),
  suppressedBy: report.rows.filter(row => row.cascade).slice(0, 8).map(row => `${row.thread}<-${row.cascade!.trigger}`),
})
/**
 * Whether a sweep pass read the board, which is the only thing that moves the sweep's read position:
 * `no-eligible-issue` walked every candidate; `no-slots` and `eval-busy` return before the board is read.
 * A frozen position makes `liveActivity` permanent — activity is older than the cursor only if the cursor
 * moves — and a worker parked `waiting` behind it is unreachable by the lane that recalls it (measured
 * 2026-12-05, agent-inbox#1482: 427 passes, the position pinned at 03:02, 20 threads a pass skipped).
 */
export const sweepReadBoard = (skipped: SweepResult['skipped']): boolean =>
  skipped === undefined || skipped === 'no-eligible-issue'
export interface RegrantCounters { day: string, perIssue: Record<string, number>, cappedOn?: Record<string, string>,
  /** Threads whose deferral the day already said, so a board-wide backlog is not thousands of identical lines. */
  deferredOn?: Record<string, string> }
/** Grants this issue already spent today. Counters from another day read as zero, which is what the day rollover means. */
export const regrantUsed = (counters: RegrantCounters | undefined, key: string, day: string): number =>
  counters?.day === day ? counters.perIssue[key] ?? 0 : 0
export const regrantPlan = (counters: RegrantCounters | undefined, key: string, day: string,
                            cap = REGRANT_CAP): RegrantCounters | undefined => {
  const used = regrantUsed(counters, key, day)
  return used >= cap ? undefined
    : { day, perIssue: { ...(counters?.day === day ? counters.perIssue : {}), [key]: used + 1 } }
}


export interface PiLike {
  registerTool(tool: RegisteredTool): void
  // pi reads only these two and steers mid-turn on any other value (agent-session.js:1640), which is how 'text' injected unchosen.
  sendUserMessage(text: string, options?: { deliverAs?: 'steer' | 'followUp' }): void
  on(event: string, handler: (payload?: unknown) => void): () => void
}

export interface RegisteredTool {
  name: string
  label: string
  description: string
  parameters: Record<string, unknown>
  // pi calls `definition.execute(toolCallId, params, signal, onUpdate, ctx)`. A tool registered with any
  // other key name registers cleanly, shows up in the model's tool list, and fails every call with
  // `definition.execute is not a function` — which is how the router judged nothing for 188 evals.
  execute(id: string, args: Record<string, unknown>): Promise<{ content: Array<{ type: 'text'; text: string }> }> | { content: Array<{ type: 'text'; text: string }> }
}

export const DECIDE_SCHEMA = {
  type: 'object',
  properties: {
    evalId: { type: 'string' },
    kind: { type: 'string', enum: ['accept', 'ignore', 'stop', 'unavailable'] },
    title: { type: 'string' }, scope: { type: 'string' }, reason: { type: 'string' },
    bar: { type: 'string', description: 'The acceptance its worker is judged against: the ask\'s own pass bar, or one line naming the change that must be in and the check that proves it.' },
    acknowledgement: { type: 'string', description: ACK_FORMAT }, rules: { type: 'array', items: { type: 'string' } },
    name: { type: 'string' }, note: { type: 'string' }, ticketId: { type: 'string' },
  },
  required: ['evalId', 'kind', 'reason'],
}

const STR = { type: 'object', properties: {}, additionalProperties: false }

/** What an eval was asked about, in the asker's words: the text a pass bar is derived from. */
const askText = (candidate: Candidate | undefined): string => (candidate?.triggers ?? []).map(item => item.text).join('\n\n')

export interface ExtensionDeps {
  config: RouterConfig
  sdk?: SdkSurface
  herdr?: Herdr
  now?: () => string
  githubApi?: GithubApi
  pullApi?: PullApi
  /** Tests read worker files and check worker liveness in milliseconds, not seconds. */
  workerTiming?: { pollMs?: number; livenessMs?: number }
  /** Tests: whether systemd user scopes work here (the default probes the host). */
  scopesWork?: () => boolean
  /** Size of a settled workspace for the sweep's budget; tests slow it down. */
  sizeOf?: (dir: string) => Promise<number>
  /** Tests: caps every worker together (the default sets the slice's limits through systemctl). */
  capWorkerGroup?: (group: GroupLimits) => boolean
  /** Tests set the freshness gate's read window to zero so one tick is one read; production leaves it alone. */
  freshnessTiming?: { memoMs?: number }
  /** Tests read a followed pull request every pass instead of every 120 s; production leaves it alone. */
  pullTiming?: { everyMs?: number }
  /** Tests replace the copy of a patch the worker's credential could not push; production writes a git bundle. */
  patchArchive?: (request: { ticketId: string; branch: string; workspace: string }) => Promise<SavedPatch | PatchFailure>
  /** Tests hand the blocked-turn rule a child of their own; production reads the worker's own process tree. */
  networkChildOf?: NetworkChildProbe
}

export interface RunningRouter {
  tick(): Promise<void>
  stop(): void
  workers(): ReturnType<PiExecutor['workers']>
  tools: RegisteredTool[]
  engine: Engine
  assessor: SessionAssessor
  setPaused(v: boolean): void
  isPaused(): boolean
  /** Workers on a run (against the cap), parked between runs, and queued: the panel's load line. */
  load(): { running: number; parked: number; queued: number; maxWorkers: number; starved: number; oldestStarvedH: number; unanswered: number; declined: number; swept: number, freeGb?: number, triage?: Record<string, number> }
  /** The judge: last decision's age in seconds, its counters, and whether the watchdog calls it stalled. */
  judgeState(): Record<string, unknown>
}

const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] })

/** Why a pass is not moving, in the one file that is readable when the router's own pane is not. */
export interface TickHealth {
  /** The contract `superagent status` counts: a stalled tick is an error, and it fails the health check. */
  state: 'ok' | 'error'
  /** The stall, in the words `superagent status` prints: the file is read by a human over a wall. */
  detail?: string
  at: string
  n: number
  ms: number
  intervalMs: number
  /** Milliseconds since the last finished pass, read against `intervalMs`: this is the stall as a number. */
  sinceLastMs: number
  stage?: string
  stageMs?: number
  launchPending?: number
}

/** `superagent status` reads this file and splits it by block: a tick block in error, or a file nobody
 *  rewrote, is the beat stopped (exit 2, the health check restarts the router); any other block in error is a
 *  part (exit 4, the check reports and does not restart). It prints the file's first 200 characters, so the
 *  tick block goes second, before the source block, and its `detail` field is short enough to survive the cut.
 *  A healthy tick writes `"state": "ok"`, which fails nothing. */
export function writeHealth(dir: string, source: { state: string; detail?: string } | null, tick?: TickHealth,
                     launch?: { state: string; detail: string } | null,
                     judge?: Record<string, unknown> | null,
                     disk?: DiskHealth | null): void {
  writeFileSync(`${dir}/health.json`, JSON.stringify({
    runtime: { state: 'ready', at: new Date().toISOString() },
    ...(tick ? { tick } : {}),
    ...(source ? { source } : {}),
    ...(launch ? { launch } : {}),
    ...(judge ? { judge } : {}),
    ...(disk ? { disk } : {}),
  }, null, 1))
}

/**
 * What the judge has said about the ask on one open board issue: the Decisions recorded for its thread, in the
 * order recorded (the store's own rowid order), and whether a fresh ask is with the judge right now — an Eval in
 * progress, or Triggers queued for one.
 */
export interface AskHistory { decisions: readonly Decision[]; judging: boolean }

/**
 * Has the judge answered this ask by refusing it? Its last recorded Decision is its answer, and `ignore` is the
 * refusal: no ticket, no worker, and no free slot that unblocks anything. `unavailable` is the judge failing to
 * answer, not an answer, so that ask keeps waiting; an accept and a stop leave a ticket behind, which the caller
 * reads on its own; and a new Trigger on the thread puts the question back to the judge (agent-inbox#1428).
 */
export const judgeRefused = (ask: AskHistory): boolean =>
  !ask.judging && ask.decisions.at(-1)?.kind === 'ignore'

/**
 * The starvation numbers the tick line and the panel publish. Definitions: `docs/design-capacity-liveness.md`.
 * Two questions, two numbers, because one number answered both silently and disagreed with an audit twice.
 * `starved` = open work nobody has ever been put on (what a free slot unblocks). `unanswered` = open work with no
 * worker on it now. Every open issue counts. An ask the judge has refused counts as neither kind of waiting: it is
 * published separately as `declined`, so the number the fleet can act on is the one that can reach zero.
 */
export const starvationOf = (input: {
  /** The board listing, as the source last read it. */
  board: readonly { issue: number; updatedAt: string }[]
  /** The open tickets, and every ticket (open and ended). */
  open: readonly Ticket[]
  all: readonly Ticket[]
  /** The judge's history of the ask on a thread, keyed by a ticket channel's thread (`#465`). */
  askOf: (thread: string) => AskHistory
  now?: number
}): { starved: number; oldestStarvedH: number; unanswered: number; declined: number } => {
  const threads = (t: Ticket) => t.channels.map(c => c.thread)
  const threadOf = (issue: number) => `#${issue}`
  const open = input.open
  const claimed = new Set(open.filter(t => { const a = t.assignments.at(-1); return a && a.state !== 'pending' }).flatMap(threads))
  // Ended tickets count as put-on: finished work waits on a person, not a slot (2026-11-12: two read as waiting).
  const live = new Set(open.flatMap(threads))
  const finished = new Set(input.all.filter(t => t.ended).flatMap(threads).filter(thread => !live.has(thread)))
  const onIt = new Set(open.filter(t => ['running', 'pending', 'ready', 'blocked'].includes(t.assignments.at(-1)?.state ?? '')).flatMap(threads))
  const unclaimed = input.board.filter(i => !claimed.has(threadOf(i.issue)) && !finished.has(threadOf(i.issue)))
  // Measured 2026-12-04 (agent-inbox#1428): six of the fourteen asks a reading called starved were refusals the
  // judge had already given, so the published number had a floor no worker could drain, and 468 readings in six
  // hours all read above zero. They are decided work, and they are counted as such here, not dropped.
  const declined = unclaimed.filter(i => judgeRefused(input.askOf(threadOf(i.issue))))
  const refused = new Set(declined.map(i => threadOf(i.issue)))
  const waiting = unclaimed.filter(i => !refused.has(threadOf(i.issue)))
  const hours = (iso: string) => ((input.now ?? Date.now()) - Date.parse(iso)) / 3.6e6
  const oldest = waiting.reduce((m, i) => Math.max(m, hours(i.updatedAt)), 0)
  return {
    starved: waiting.length,
    oldestStarvedH: Math.round(oldest * 10) / 10,
    unanswered: input.board.filter(i => !onIt.has(threadOf(i.issue))).length,
    declined: declined.length,
  }
}

export function createRouterExtension(pi: PiLike, deps: ExtensionDeps): RunningRouter {
  const cfg = deps.config
  const repos = new SqliteRepositories(`${cfg.dataDir}/tickets.db`)
  const log = openLog(cfg.dataDir)
  // The mint writes here and the worker's guard reads the same file; a worker holds no token of its own (#1566).
  const paidLedger = join(cfg.dataDir, 'paid-ledger.jsonl')
  const paidSeat = readPaidSeat(process.env.PI_SUPERAGENT_PAID_SEAT_FILE ?? '')
  // AC11: a lane that cannot name the seat it spends is delivered to workers as `off`, never as `on`.
  const paidEnabled = process.env.PI_SUPERAGENT_PAID === 'on' && paidSeat.problems.length === 0
  const paidDeliver = (): Record<string, string> => paidEnabled
    ? { ...paidLaneEnv(process.env), PI_SUPERAGENT_PAID_LEDGER: paidLedger }
    : (process.env.PI_SUPERAGENT_PAID === 'on' ? { PI_SUPERAGENT_PAID: 'off' } : {})
  // The refusal rides into the tab as `off`, so the worker's trail says the lane was refused, not that it never existed.
  // The router owns health.json from its first moment: a router that has not polled yet is ready, and the
  // health check must find a file, not an absence.
  writeHealth(cfg.dataDir, null)
  // The worker cap and the beat are logged here because a stall line reports `running` and `cap` and nothing
  // else in the trail carries the configured cap; a reader should not have to open config.env to read a log.
  log.line('info', 'router.start', {
    dataDir: cfg.dataDir, panelPort: cfg.panelPort ?? 0,
    sdkPath: cfg.sdkPath ?? 'package-name', githubRepo: cfg.githubRepo ?? '',
    githubAs: cfg.githubTokenFile ? 'token file' : 'gh login',
    maxWorkers: cfg.maxConcurrent ?? MAX_WORKERS_DEFAULT, tickMs: cfg.tickMs ?? 30_000,
    regrantCap: cfg.regrantCap ?? REGRANT_CAP, revisionAskBound: cfg.revisionAskBound ?? REVISION_ASK_BOUND,
    sourceStaffBound: cfg.sourceStaffBound ?? SOURCE_STAFF_BOUND,
    regrantJudgeBacklog: cfg.regrantJudgeBacklog ?? REGRANT_JUDGE_BACKLOG,
    paidLane: process.env.PI_SUPERAGENT_PAID === 'on'
      ? (paidEnabled ? `on, seat ${paidSeat.login}` : `refused: ${paidSeat.problems.join('; ')}`) : 'off',
  })
  if (process.env.PI_SUPERAGENT_PAID === 'on' && !paidEnabled) {
    log.line('warn', 'paid.lane.refused', { reason: paidSeat.problems.join('; ') })
  }
  const issueOf = (m: OutboundMessage): string | undefined =>
    m.channel.source === 'github' ? (m.channel.address as { issue?: string } | undefined)?.issue : undefined
  const repoOf = (m: OutboundMessage): string | undefined => (m.channel.address as { repo?: string } | undefined)?.repo
  const outbox = new CommentOutbox({
    accepts: m => m.channel.source === 'github' && Boolean(githubApi && issueOf(m)),
    post: async (m, body, retry) => {
      const issue = Number(issueOf(m))
      const repo = repoOf(m)
      if (!issue || !githubApi) return
      try {
        // GitHub may have taken the last attempt before the process died: on a retry, look first. The
        // comparison is against the body as it will be posted — credentials masked — because the masked text is
        // what GitHub has, and comparing the unmasked original would post a duplicate on every retry.
        const seen = retry && githubApi.commentsFor ? await githubApi.commentsFor(issue, repo) : []
        const posted = publishBody(body)
        if (seen.some(c => c.body.trimEnd() === posted)) return
        await githubApi.postComment(issue, body, repo)
      } catch (error) {
        log.line('warn', 'outbox.github_failed', { issue, repo, error: String(error).slice(0, 200) })
        throw error
      }
    },
  }, repos.kv, () => Date.now(), 12,
     (m, tries, error) => log.line('error', 'outbox.given_up', { thread: m.channel.thread, tries, error }))
  // Every `gh` process this pass spawns, counted: the fan-out is the tick's cost, and until #303 nothing had
  // ever counted it. Reset per pass and reported on the tick line.
  let ghCalls = 0
  const accounts = ghAccounts(cfg, () => { ghCalls += 1 })
  // The sweeps ask GitHub, as the account workers push with, whether a branch is there before keeping its checkout.
  const onGithub = pushedTo(ghCall(accounts.pulls))
  const githubApi = deps.githubApi ?? (cfg.githubRepo ? ghApi({
    // Reviews are read as the account that opens the pull requests: the watched account is not in the
    // organization that hosts them, and a pull request it cannot see is a review the ticket never gets.
    repo: cfg.githubRepo, ...accounts.watched,
    // The reviews a ticket waits on are the ones on the pull requests it follows.
    onPullUnreadable: (ref, problem) => log.line('warn', 'pull.reviews_readability', { ref, problem: problem ?? 'readable again' }),
    // A worker's report that quotes `git remote -v` carries the checkout's credential, and this is the write
    // that publishes it to GitHub. It is masked on the way out; the log says that it happened, never what.
    onCredentialRedacted: (count, where) => log.line('warn', 'github.credential_redacted', { where, count }),
    followed: () => followedPulls(repos.tickets.open(), cfg.githubRepo ?? ''),
  }) : undefined)
  // Open work with no live ticket: the queue `running=8 cap=8` hides. Measured 2026-11-10: four asks sat
  // unstarted, the oldest 45 hours, while every published number read healthy. The source owns the board, so it
  // hands it over on every poll rather than the metric making a second API call.
  let openBoard: readonly IssueState[] = []
  const starvation = (): { starved: number; oldestStarvedH: number; unanswered: number; declined: number } =>
    starvationOf({
      board: openBoard, open: repos.tickets.open(), all: repos.tickets.list(),
      // The judge's answer lives on the thread, keyed by source, which is where the counter stopped reading.
      askOf: (thread) => { const t = repos.threads.get(`github:${thread}`); return {
        decisions: repos.decisions.byThread(`github:${thread}`),
        judging: !!t?.evaluating || (t?.pending.length ?? 0) > 0,
      } },
    })
  /** The judge's unanswered work this pass: read once per poll, because the lane asks per open issue. */
  let judgeQueued = 0
  /** One judge ask per issue per day for its body changing: the valve on a feed that rewrites its own cards. */
  const revisionAsk = (issue: number, actor: string, day: string): boolean => {
    const key = `#${issue}`
    const counters = repos.kv.get<RegrantCounters>(REVISION_KEY)
    const bound = cfg.revisionAskBound ?? REVISION_ASK_BOUND
    const next = regrantPlan(counters, key, day, bound)
    if (!next) {
      if (counters?.cappedOn?.[key] !== day) {
        log.line('info', 'revision.declined', { thread: key, issue, actor, day, bound })
        repos.kv.set(REVISION_KEY, { day, perIssue: counters?.perIssue ?? {},
          cappedOn: { ...(counters?.cappedOn ?? {}), [key]: day } })
      }
      return false
    }
    repos.kv.set(REVISION_KEY, next)
    log.line('info', 'revision.asked', { thread: key, issue, actor, day })
    return true
  }
  const github = githubApi
    ? new GithubSource(githubApi, {
        repo: cfg.githubRepo ?? '', self: cfg.githubSelf ?? cfg.self, bots: cfg.bots,
        onOpen: (open) => { openBoard = open },
        // A mask the operator never hears about is a paste left unrevoked: log the count, never the value.
        onCredentialMasked: (count, where) => log.line('warn', 'github.ingest_credential_masked', { where, count }),
        // The standing queue, given its launch back: the source offers every open issue that is not an ask to
        // the operator, this decides whether the work qualifies, and the counter decides how often.
        revisionAsk,
        regrant: (issue, key) => {
          const onThread = (t: Ticket): boolean => t.channels[0]?.thread === key
          const ask = repos.tickets.open().find(onThread)
          // A new issue's request sits with the judge for a poll or two, and granting it then spent the day's cap.
          const judging = (): boolean => { const thread = repos.threads.get(`github:${key}`); return !!thread?.evaluating || !!thread?.pending.length }
          if (!regrantable(ask, () => repos.tickets.list().some(onThread), executor.workers(), judging)) return false
          const day = (deps.now ? deps.now() : new Date().toISOString()).slice(0, 10)
          const cap = cfg.regrantCap ?? REGRANT_CAP
          const counters = repos.kv.get<RegrantCounters>(REGRANT_KEY)
          const next = regrantPlan(counters, key, day, cap)
          // A capped line with no counter read exactly like a healthy lane: eight threads were each at 2 of 2.
          if (!next) {
            // Said once per thread per day: the queue polls every 45 seconds, and six threads that re-read their
            // own body logged 480 refusals in an hour, which the operator read as the batch churning (2026-11-24).
            if (counters?.cappedOn?.[key] !== day) {
              log.line('info', 'regrant.capped', { thread: key, issue, day, used: regrantUsed(counters, key, day), cap })
              repos.kv.set(REGRANT_KEY, { day, perIssue: counters?.perIssue ?? {},
                cappedOn: { ...(counters?.cappedOn ?? {}), [key]: day } })
            }
            return false
          }
          // A grant buys a judge turn: a backed-up judge defers it, and the deferral spends no grant (agent-inbox#1410).
          const backlogLimit = cfg.regrantJudgeBacklog ?? REGRANT_JUDGE_BACKLOG
          if (regrantDefers(judgeQueued, backlogLimit)) {
            if (counters?.deferredOn?.[key] !== day) {
              log.line('info', 'regrant.deferred', { thread: key, issue, day, queued: judgeQueued, limit: backlogLimit })
              repos.kv.set(REGRANT_KEY, { day, perIssue: counters?.perIssue ?? {}, cappedOn: counters?.cappedOn ?? {},
                deferredOn: { ...(counters?.deferredOn ?? {}), [key]: day } })
            }
            return false
          }
          repos.kv.set(REGRANT_KEY, next)
          const wonSlot = wonSlotReason((ask?.undelivered.length ?? 0) > 0)
          repos.kv.set(WON_SLOT_KEY, { ...(repos.kv.get<Record<string, string>>(WON_SLOT_KEY) ?? {}), [key]: wonSlot })
          log.line('info', 'regrant.granted', { thread: key, issue, ticket: ask?.id, day, wonSlot })
          return ask?.assignments.at(-1)?.id ?? `${day}.${next.perIssue[key]}`
        },
      }, repos.kv)
    : undefined
  github?.bootstrap()
  let paused = false

  /** Whether a Decision's answer reached the ask's page: the refusal is the only answer with no post of its own, so it is the one the outbox is asked about. */
  const answerReachedBoard = (decision: Decision | undefined): boolean => {
    if (!decision || !isDecline(decision)) return true
    const notice = declineMessage(decision, repos.triggers.get(decision.triggerIds[0] ?? ''))
    return notice ? outbox.status(notice.id) === 'sent' : true
  }

  /**
   * The ready sweep's pass, between intake and the judge: free slots, a judge with nothing queued, open asks nobody
   * is on (agent-inbox#963). One trigger per pass, one per issue per day; the judge decides the rest.
   */
  const readySweep = (): void => {
    if (!github) return
    const at = deps.now ? deps.now() : new Date().toISOString()
    const day = at.slice(0, 10)
    const counters = repos.kv.get<RegrantCounters>(SWEEP_KEY)
    const rearmCounters = repos.kv.get<RegrantCounters>(SWEEP_REARM_KEY)
    const reevalAt = repos.kv.get<Record<string, string>>(SWEEP_REEVAL_KEY) ?? {}
    const reevalMinutes = cfg.sweepReevalMinutes ?? SWEEP_REEVAL_DEFAULT_MINUTES
    const reevalMs = reevalMinutes > 0 ? reevalMinutes * 60_000 : undefined
    const out = engine.sweepReady({
      slots: executor.capacity - executor.running,
      cursor: repos.kv.get<string>(SWEEP_CURSOR_KEY) ?? at,
      day,
      board: github.sweepBoard(),
      overBudget: actor => regrantUsed(repos.kv.get<RegrantCounters>(SOURCE_STAFF_KEY), actor, day)
        >= (cfg.sourceStaffBound ?? SOURCE_STAFF_BOUND),
      cooled: (thread, day) => regrantUsed(counters, thread, day) >= SWEEP_CAP,
      ...(reevalMs ? {
        reevalMs,
        lastSweptAt: thread => reevalAt[thread],
        markSwept: (thread, when) => {
          const next = { ...reevalAt, [thread]: when }
          repos.kv.set(SWEEP_REEVAL_KEY, next)
        },
      } : {}),
      // A worker parked `waiting` with a wake still ahead of it is watched; one whose wake has passed, or that never
      // got one, is idle work the pass may ask about again (agent-inbox#1127). The wake rides on its ticket, ended
      // or not — the merge that ends the ticket does not cancel the check the wake is for (#387).
      wakePassed: thread => {
        const rows = wakes()
        const now = deps.now ? Date.parse(deps.now()) : Date.now()
        // A channel spells its thread `#468`; the sweep's key spells it `github:#468`.
        return !repos.tickets.list().some(t => rows[t.id] && Date.parse(rows[t.id]!.at) > now
          && t.channels.some(channel => `${channel.source}:${channel.thread}` === thread))
      },
      spend: (thread, day) => {
        const next = regrantPlan(counters, thread, day, SWEEP_CAP)
        if (next) repos.kv.set(SWEEP_KEY, next)
      },
      // An issue whose tickets have all ended gets its work put back in the lane, bounded so a hard issue cannot
      // loop: past the day's re-arm bound the pass line says `rearmExhausted` and the thread is left alone.
      rearmBound: SWEEP_REARM_BOUND,
      rearmUsed: (thread, day) => regrantUsed(rearmCounters, thread, day),
      spendRearm: (thread, day) => {
        const next = regrantPlan(rearmCounters, thread, day, SWEEP_REARM_BOUND)
        if (next) repos.kv.set(SWEEP_REARM_KEY, next)
      },
    })
    if (sweepReadBoard(out.skipped)) repos.kv.set(SWEEP_CURSOR_KEY, at)
    // Every open issue owes a recorded decision, and a pass that leaves one with none says so on the log the panel
    // reads: #1530 was answered three times in three minutes and read, from its board page, as never answered at all.
    const coverage = routingCoverage({ board: github.sweepBoard(), thread: key => repos.threads.get(key),
      decision: id => repos.decisions.get(id), now: at, spoken: answerReachedBoard })
    if (coverage.totals.gaps + coverage.totals.suppressed + coverage.totals.unsaid > 0) log.line('info', 'routing.coverage', coverageFields(coverage))
    // Every open issue in exactly one of five counts, each named by the judge's answer it stands on (§3).
    lastTriage = triageCounts(coverage, key => {
      const t = repos.tickets.list().find(x => x.channels[0]?.thread === key.replace(/^github:/, ''))
      if (!t) return 'none'
      if (t.ended) return 'ended'
      return runningAssignment(t) ? 'staffed' : 'open'
    })
    const thread = out.swept ?? out.reasked
    if (!thread) {
      // The sibling of `sweep.emitted`, so a pass that starts nobody explains itself in the same file (agent-inbox#1084).
      log.line('info', 'sweep.passed', { ...sweepPassFields(out, day, rearmCounters), triage: lastTriage })
      return
    }
    // Named on the panel's ticket row and in the log, because the question a sweep raises is "why is this running?".
    repos.kv.set(WON_SLOT_KEY, { ...(repos.kv.get<Record<string, string>>(WON_SLOT_KEY) ?? {}), [thread]: 'swept' })
    log.line('info', out.swept ? 'sweep.emitted' : 'sweep.reasked', { thread, day, passed: out.passed?.length ?? 0,
      ...(out.ticketId ? { ticket: out.ticketId } : {}), ...(out.parked ? { parked: true } : {}),
      ...(out.rearmed ? { rearmed: true } : {}) })
  }

  // Judgement prompts go to a headless session. Sending them into this session is what made the operator's
  // pane look wedged: one model turn per candidate, every keystroke queued behind it.
  let judge: Judge | undefined
  let judgeFailed = false
  const judgeQueue: string[] = []
  /** Reap-and-reopen tries inside one window: past them the pane is the answer, and a person runs `superagent restart`. */
  const JUDGE_REOPENS = 3
  /** The router's one clock: the injected `deps.now`, the clock the engine stamps its Evals with, the only one a test can move. */
  const routerNowMs = (): number => Date.parse(deps.now ? deps.now() : new Date().toISOString())
  /** A lifetime reopen allowance self-destructs: 2026-12-15 spent 3 in 19 min and left no judge for 4 h 54 m. */
  const reopenWindowMs = cfg.judgeReopenWindowMs ?? 30 * 60_000
  const judgeReopenAt: number[] = []
  // INVARIANT (kmatzen/pi-superagent#263): `judgeReopenAt` and `paneFallbackSince` are stamped by `routerNowMs()` and
  // aged by nothing else — the readers take no clock argument, so a beat's `Date.now()` cannot age a stamp it did not
  // make. 41 days apart that difference is negative, nothing ages out, `exhausted` is permanent, and only the suite
  // can see it: on a box the beat's clock and the wall clock are one clock.
  const reopenTries = (): number => {
    const now = routerNowMs()
    while (judgeReopenAt.length > 0 && now - judgeReopenAt[0]! > reopenWindowMs) judgeReopenAt.shift()
    return judgeReopenAt.length
  }
  const recoveryState = (): 'ok' | 'burst' | 'exhausted' => {
    const tries = reopenTries()
    return tries === 0 ? 'ok' : tries < JUDGE_REOPENS ? 'burst' : 'exhausted'
  }
  /** Set with the spent window's one line, so the refusals that follow are silent. */
  let reopenSaid = false
  // Opening a session takes 20-45 seconds measured, and every eval that arrives in that window used to
  // start its own: the log showed eight judges open at once and the panel unable to answer a request.
  let judgeOpening: Promise<void> | undefined
  // Without the clear, a settled failed promise kept `reopenJudge` shut for the life of the process (#1761).
  const openTheJudge = (): Promise<void> => judgeOpening ??= doOpenJudge().finally(() => { judgeOpening = undefined })
  const evalIdOf = (body: string): string => /Assess eval (\S+)/.exec(body)?.[1] ?? ''
  /** The candidate's own thread line: a delivery log line without it can only be attributed from the store. */
  const evalThreadOf = (body: string): string => /\nThread (\S+)/.exec(body)?.[1] ?? ''
  // The numbers the 47-minute wedge on 2026-11-25 was read from by hand afterwards (agent-inbox#1022): 182
  // prompts, 80 runs, 69 settles, and no line in the trail that said "nothing has decided for 47 minutes".
  // `turnsFailed` is the verdict on a turn; `noDecision` is the same count under the name health.json published first.
  const judgeStats = { prompts: 0, absorbed: 0, runs: 0, settled: 0, turnsFailed: 0, noDecision: 0 }
  /** pi's event names are not the counter names: this is the one mapping, so a new event cannot be silently uncounted. */
  const ACTIVITY_KEY = { prompt: 'prompts', absorbed: 'absorbed', run_end: 'runs', settled: 'settled' } as const
  /** Turns that ended with no decision, in a row, and when the streak began: 2026-12-11's 6h03m drought was 294 of these against 0 decisions. */
  let consecutiveNoDecision = 0
  let noDecisionStreakSince = 0
  /** The last decision the engine recorded, and the evals delivered since. Together they are the stall. */
  // Persisted because the 2026-12-11 20:43Z restart reset the clock to boot, and health read `lastDecisionAgeSec: 90` beside a 4h drought.
  const DECISION_CLOCK_KEY = 'router:judge-last-decision'
  const carriedDecision = repos.kv.get<{ at: string; kind: string }>(DECISION_CLOCK_KEY)
  let lastDecisionAt = carriedDecision ? (Date.parse(carriedDecision.at) || Date.now()) : Date.now()
  let lastDecisionKind = carriedDecision?.kind ?? ''
  /** The last judgement the judge ANSWERED, persisted, so a restart does not restart its age. */
  const LAST_DECISION_KEY = 'router:last-decision'
  // An eval closed `unavailable` is the engine tidying a row, not triage answering: it stamped the clock through the 6h03m silence while health read `ok`.
  const storedDecision = repos.kv.get<{ at: string; kind: string }>(LAST_DECISION_KEY)
  let lastAnswerAt = storedDecision ? Date.parse(storedDecision.at) : 0
  let lastAnswerKind = storedDecision?.kind ?? ''
  let deliveriesSinceDecision = 0
  /** Judgements the operator's pane answered with no judge open, and when that began. A pane decides in a minute,
   *  so it leaves no eval owed for `judgeStallMs` — the only condition that reopened a judge (agent-inbox#1390). */
  let paneFallbacks = 0
  let paneFallbackSince = 0
  /** What the pane was handed and never answered (64 in one window, 3 evals owed with `queued: 0`, #1761). */
  const PANE_MEMORY = 8
  const fedToPane = new Map<string, string>()
  const requeueOwed = (reason: string): number => {
    const back = new Set<string>()
    const inFlight = assessor.inFlightEval
    if (inFlight) back.add(inFlight)
    for (const body of judgeQueue.splice(0)) { const id = evalIdOf(body); if (id) back.add(id) }
    for (const id of back) { log.line('warn', 'judge.eval_requeued', { eval: id, reason }); assessor.release(id) }
    return back.size
  }
  /** The assessor holding the candidate is the one "still owed" test that cannot double-answer the pane. */
  const askStarved = (live: Judge, reason: string): number => {
    let asked = 0
    for (const [evalId, body] of [...fedToPane]) {
      fedToPane.delete(evalId)
      if (!assessor.candidateOf(evalId)) continue
      log.line('warn', 'judge.eval_requeued', { eval: evalId, reason, target: 'judge' })
      live.prompt(body)
      asked += 1
    }
    return asked
  }
  /** The re-enqueue, said once with the count it moved: the box logged 71 pane handoffs and 0 re-asks (#1761). */
  const sayOwed = (count: number, target: 'judge' | 'pane' | 'engine', session: string, reason: string): void =>
    log.line('warn', 'judge.owed_requeued', { count, target, session, reason })
  const OWED_TO_JUDGE = 'the session that replaces the decider is fed the evals the lane owes'
  const OWED_TO_PANE = 'the decider session cannot open'
  /** The pane is the lane's owed set: an eviction releases its eval to the engine, because a dropped eval has no run_end to retry on (#1761). */
  const feedPane = (body: string, reason: string): void => {
    const evalId = evalIdOf(body)
    paneFallbacks += 1
    paneFallbackSince ||= routerNowMs()
    if (evalId) fedToPane.set(evalId, body)
    while (fedToPane.size > PANE_MEMORY) {
      const evicted = fedToPane.keys().next().value as string
      fedToPane.delete(evicted)
      if (assessor.candidateOf(evicted)) {
        log.line('warn', 'judge.eval_requeued', { eval: evicted, reason: `${reason}: the pane's memory is full`, target: 'engine' })
        assessor.release(evicted)
      }
    }
    log.line('warn', 'eval.deliver', { eval: evalId, thread: evalThreadOf(body), bytes: body.length, target: 'pane-fallback', paneFallbacks })
    pi.sendUserMessage(body, { deliverAs: 'followUp' })
  }
  /** `failed` is the probe's verdict and the pane's only trigger; a stall reap leaves it false so the eval its
   *  release drains queues for the replacement — both flags are read by that delivery (64 pane cards, #1761). */
  const reapJudge = (reason: string, failed = false): void => {
    const dead = judge
    judge = undefined
    judgeOpening = undefined
    judgeFailed = failed
    dead?.dispose()
    // Every judgement the dead session held goes back, in the one place that knows both its id and its queue.
    const requeued = requeueOwed(reason)
    log.line('error', 'judge.reaped', { reason, session: dead?.sessionId ?? 'none', requeued, failed })
  }
  const doOpenJudge = async (): Promise<void> => {
    if (judge) return
    try {
      const sdk = deps.sdk ?? await loadSdk(cfg)
      judge = await openJudge(sdk, {
        cwd: cfg.dataDir, tools: [decideTool], ...(cfg.judgeThinking ? { thinking: cfg.judgeThinking } : {}), log,
        ...(cfg.judgeReadyMs === undefined ? {} : { readyTimeoutMs: cfg.judgeReadyMs }),
        ...(cfg.judgeExtensions?.length ? { extensionPaths: cfg.judgeExtensions } : {}),
        ...(cfg.judgeRetries === undefined ? {} : { maxRetries: cfg.judgeRetries }),
        ...(cfg.judgeRetryDelayMs === undefined ? {} : { retryDelayMs: cfg.judgeRetryDelayMs }),
        ...(cfg.judgeSettleGraceMs === undefined ? {} : { settleGraceMs: cfg.judgeSettleGraceMs }),
        // A prompt with no run means the model lane is deaf: hand its evals back, and the pane decides (#1022).
        onUnready: reason => reapJudge(reason, true),
        onActivity: what => { judgeStats[ACTIVITY_KEY[what]] += 1 },
        // `agent_end` was the proof the judge works, and a turn the gateway cuts fires `agent_end` and never settles: proof is a turn that settled and decided (#239).
        onTurn: turn => {
          if (turn.decided && turn.settled) {
            judgeReopenAt.length = 0; reopenSaid = false; paneFallbackSince = 0
            consecutiveNoDecision = 0; noDecisionStreakSince = 0
            return
          }
          judgeStats.turnsFailed += 1; judgeStats.noDecision += 1
          consecutiveNoDecision += 1
          noDecisionStreakSince ||= Date.now() // measured from the streak's first failure, so set once
          log.line('warn', 'judge.turn_failed', {
            ms: turn.ms, settled: turn.settled, code: turn.failure?.code ?? '',
            reason: !turn.settled ? 'no agent_settled' : 'no ticket_decide',
            turnsFailed: judgeStats.turnsFailed, consecutive: consecutiveNoDecision,
            eval: assessor.inFlightEval ?? '', reopens: judgeReopenAt.length,
          })
          // The reap is the release path: it hands the in-flight eval and the queue back, and the deadline requeues them.
          if (consecutiveNoDecision >= JUDGE_REOPENS) reapJudge(`${consecutiveNoDecision} consecutive runs ended with no decision`)
        },
        // A turn that ended without ticket_decide holds the one in-flight slot until the eval's deadline;
        // free it now, and the engine's expiry requeues the eval.
        onSettled: () => {
          const unanswered = assessor.inFlightEval
          if (!unanswered) return
          log.line('warn', 'judge.settled_without_decision', { eval: unanswered })
          assessor.release(unanswered)
        },
      })
      // A session that opened is not a failed judge: its predecessor's flag sent every card of the open to the pane.
      judgeFailed = false
      for (const body of judgeQueue.splice(0)) judge.prompt(body)
      const owed = askStarved(judge, OWED_TO_JUDGE)
      if (owed) sayOwed(owed, 'judge', judge.sessionId, OWED_TO_JUDGE)
    } catch (error) {
      judgeFailed = true
      log.line('error', 'judge.open_failed', { error: String(error).slice(0, 220), queued: judgeQueue.length })
      const cards = judgeQueue.splice(0)
      for (const body of cards) feedPane(body, OWED_TO_PANE)
      if (cards.length) sayOwed(cards.length, 'pane', '', OWED_TO_PANE)
    }
  }
  /** The window's stamp, on the clock `reopenTries` ages it by: the pairing #263 broke. */
  const reopenJudge = (reason: string): void => {
    if (judge || judgeOpening) return
    const now = routerNowMs()
    const tries = reopenTries()
    if (tries >= JUDGE_REOPENS) {
      // Said once, not once per judgement: the fallback path asks on every delivery (2026-11-24, 480 lines an hour).
      if (!reopenSaid) {
        reopenSaid = true
        log.line('warn', 'judge.reopen_exhausted', { attempts: tries, reason, windowMs: reopenWindowMs,
          nextTryInSec: Math.max(0, Math.round((judgeReopenAt[0]! + reopenWindowMs - now) / 1000)) })
      }
      return
    }
    reopenSaid = false
    judgeReopenAt.push(now)
    judgeFailed = false
    log.line('warn', 'judge.reopen', { attempt: tries + 1, reason, windowMs: reopenWindowMs })
    void openTheJudge()
  }
  /** Fed nothing while evals are owed = never asked, which no reap fixes; every beat, because the stall latches. */
  const JUDGE_STARVE_MS = 60_000
  const noteStarvedJudge = (now: number): void => {
    const live = judge
    if (!live || live.wedged || live.asked > 0 || fedToPane.size === 0) return
    const starveMs = Math.min(JUDGE_STARVE_MS, judgeStallMs)
    if (now - live.openedAt < starveMs) return
    const asked = askStarved(live, `the session was fed nothing for ${Math.round((now - live.openedAt) / 1000)}s`)
    if (asked > 0) log.line('warn', 'judge.starved', { session: live.sessionId, asked,
      ageSec: Math.round((now - live.openedAt) / 1000), recovery: recoveryState() })
  }
  /** Ask a session that was never asked before reaping it: four reaps of unfed sessions burned the budget on 2026-12-15. */
  const recoverJudge = (reason: string, now = Date.now()): void => {
    const live = judge
    if (live && !live.wedged && live.asked === 0) {
      if (askStarved(live, 'the stall watchdog found a session that had never been asked') > 0) {
        log.line('warn', 'judge.starved', { session: live.sessionId, ageSec: Math.round((now - live.openedAt) / 1000), reason })
        return
      }
    }
    if (live) reapJudge(reason)
    reopenJudge(reason)
  }
  /** The window the readiness probe gives a session's first run; `noteJudge` and the delivery share it. */
  const JUDGE_READY_MS = 120_000
  const readyMs = (): number => cfg.judgeReadyMs ?? JUDGE_READY_MS
  const pilot: SessionPilot = {
    deliver: body => {
      const evalId = evalIdOf(body)
      deliveriesSinceDecision += 1
      const live = judge
      // The probe is what declares a fed session not ready, and it reaps the session as it does: a live session
      // takes the prompt, and a session that is absent, wedged, or never opened is the `session none` the card prints.
      if (live && !live.wedged) {
        log.line('info', 'eval.deliver', { eval: evalId, thread: evalThreadOf(body), bytes: body.length, target: 'judge' })
        live.prompt(body)
        return
      }
      // Never park a judgement in the operator's pane while the judge is merely starting: it is answered
      // twice, and the pane is the thing that must stay usable. The pane is the fallback only when the
      // judge cannot open at all, or failed the readiness probe.
      if (!judgeFailed && (judgeOpening || !live)) {
        judgeQueue.push(body)
        log.line('info', 'eval.deliver', { eval: evalId, thread: evalThreadOf(body), bytes: body.length, target: 'judge-starting' })
        void openTheJudge()
        return
      }
      // No decider answers: its evals leave with it, this card joins the ones owed, and the replacement is fed all of them.
      if (live) reapJudge('the delivery found the session wedged')
      feedPane(body, OWED_TO_PANE)
      // The watchdog reopens a judge only for an eval owed past `judgeStallMs`, and a pane that answers in a
      // minute leaves none owed, so the fallback asks here, bounded by the same `JUDGE_REOPENS` allowance a reap gets.
      reopenJudge(`${paneFallbacks} judgement(s) answered in the operator's pane with no judge session`)
    },
  }
  /** What a decision is worth to the watchdog: the engine's own record, whoever answered (judge, memo, person). */
  const engineTimeout = (decisionId: string): boolean =>
    decisionId !== '' && (repos.decisions.get(decisionId)?.reason ?? []).some(reason => reason.code === 'timeout')
  const noteDecision = (kind: string, decisionId = ''): void => {
    // An expiring Eval's `unavailable` tidies a row, it is not an answer: 14 masked the 2 h 15 m silence of 2026-12-15.
    if (kind === 'unavailable' && engineTimeout(decisionId)) {
      log.line('warn', 'judge.eval_expired', { decision: decisionId })
      return
    }
    lastDecisionAt = Date.now()
    lastDecisionKind = kind
    deliveriesSinceDecision = 0
    // The streak measures the absence of decisions, so any decision ends it, whoever answered.
    consecutiveNoDecision = 0
    noDecisionStreakSince = 0
    repos.kv.set(DECISION_CLOCK_KEY, { at: new Date(lastDecisionAt).toISOString(), kind })
    if (kind === 'unavailable') return
    lastAnswerAt = Date.now()
    lastAnswerKind = kind
    // Persisted: a restart reset the age to zero, and the first stall window after every restart was blind.
    repos.kv.set(LAST_DECISION_KEY, { at: new Date(lastAnswerAt).toISOString(), kind })
  }
  /** The Evals the engine waits on and the age of the oldest, aged from the first attempt: a requeue must not restart the stall clock. */
  const owedSince = new Map<string, number>()
  const unansweredEvals = (now: number): { ageMs: number; count: number } => {
    let ageMs = 0
    let count = 0
    const owed = new Map<string, number>()
    for (const thread of repos.threads.active()) {
      const evaluation = thread.evaluating
      if (!evaluation) continue
      const attempt = Date.parse(evaluation.delivered ?? evaluation.startedAt)
      if (Number.isNaN(attempt)) continue
      const since = Math.min(attempt, owedSince.get(thread.key) ?? attempt)
      owed.set(thread.key, since)
      count += 1
      ageMs = Math.max(ageMs, now - since)
    }
    owedSince.clear()
    for (const [thread, since] of owed) owedSince.set(thread, since)
    return { ageMs, count }
  }
  /** One reading of both clocks, each with the age of the instant it prints; the recorded one is stamped by an expiring eval (#1700). */
  const judgeClocks = (now: number): {
    answered: { at: string; kind: string; ageSec: number } | null
    recorded: { at: string; kind: string; ageSec: number }
  } => ({
    answered: lastAnswerAt
      ? { at: new Date(lastAnswerAt).toISOString(), kind: lastAnswerKind, ageSec: Math.max(0, Math.round((now - lastAnswerAt) / 1000)) }
      : null,
    recorded: { at: new Date(lastDecisionAt).toISOString(), kind: lastDecisionKind, ageSec: Math.max(0, Math.round((now - lastDecisionAt) / 1000)) },
  })
  /** The judge's state in one object, for the panel, `/api/state` and health.json: ages of one instant. */
  const judgeState = (): Record<string, unknown> => {
    const now = Date.now()
    const clocks = judgeClocks(now)
    return {
      session: judge?.sessionId ?? '',
      ready: judge?.ready === true,
      wedged: judge?.wedged === true,
      asked: judge?.asked ?? 0,
      sessionAgeSec: judge ? Math.max(0, Math.round((now - judge.openedAt) / 1000)) : -1,
      recovery: recoveryState(),
      prompts: judgeStats.prompts, absorbed: judgeStats.absorbed, runs: judgeStats.runs, settled: judgeStats.settled,
      noDecision: judgeStats.noDecision,
      consecutiveNoDecision,
      noDecisionAgeSec: noDecisionStreakSince ? Math.max(0, Math.round((now - noDecisionStreakSince) / 1000)) : 0,
      decisionClockCarried: !!carriedDecision,
      queued: judgeQueue.length,
      paneFallbacks,
      paneFallbackAgeSec: paneFallbackSince ? Math.max(0, Math.round((routerNowMs() - paneFallbackSince) / 1000)) : 0,
      lastDecisionAt: clocks.recorded.at,
      lastDecisionKind: clocks.recorded.kind,
      lastDecisionAgeSec: clocks.recorded.ageSec,
      lastAnswerAt: clocks.answered?.at ?? '',
      lastAnswerKind: clocks.answered?.kind ?? '',
      deliveriesSinceDecision,
      ...unansweredFields(now),
      stalled: judgeStallAt > 0,
    }
  }

  let engine!: Engine
  let executorRef: PiExecutor | undefined
  // Answers to trigger sets judged before, so an engine that re-asks costs no model turn (assessor.ts).
  const ignoredKey = 'assessor-ignored'
  const ignoredMemo = {
    get: (key: string) => (repos.kv.get<Record<string, string>>(ignoredKey) ?? {})[key],
    set: (key: string, reason: string) => {
      const rows = repos.kv.get<Record<string, string>>(ignoredKey) ?? {}
      rows[key] = reason.slice(0, 400)
      const keys = Object.keys(rows)
      for (const stale of keys.slice(0, Math.max(0, keys.length - 2000))) delete rows[stale]
      repos.kv.set(ignoredKey, rows)
    },
  }
  const assessor: SessionAssessor = new SessionAssessor(() => engine, pilot, { render: renderCandidateFor(cfg.githubRepo), memo: ignoredMemo,
    onStuck: (where, evalId, error) => log.line('error', 'assessor.stuck', { where, eval: evalId, error: String(error).slice(0, 200) }) })
  // The engine calls its executor from inside its commands. Each call runs once the command has committed,
  // so a worker never acts on a write that could still roll back.
  const afterCommit = (what: string, run: () => void | Promise<void>): void => {
    setImmediate(() => {
      // A gate that reads GitHub is a promise: a rejection here must cost a dispatch, never the whole pass.
      try { Promise.resolve(run()).catch(error => log.line('error', 'executor.port_failed', { what, error: String(error).slice(0, 200) })) }
      catch (error) { log.line('error', 'executor.port_failed', { what, error: String(error).slice(0, 200) }) }
    })
  }
  const policy = (): Policy => ({ ...policyOf(cfg), ...(paused ? { paused: true } : {}) })

  const home = cfg.githubRepo ?? ''
  const pullApi = deps.pullApi ?? ghPulls(accounts.pulls)
  /**
   * The pre-dispatch freshness gate (#311): a ticket whose last receipt is `ready`/`blocked` on a pull request it
   * opened gets two reads before it gets a session. Measured on the live router 2026-11-09: `#213` ran seven
   * workers in 15 hours and `#289` thirteen, each woken by an intake trigger whose only novelty was the
   * `updated_at` the router's own receipt had just written on the issue, with the pull request unreviewed at the
   * same head and nobody answering the ask.
   */
  const freshness = new FreshnessGate({
    home,
    api: {
      pull: (repo, number) => pullApi.pull(repo, number),
      // The watched repository answers its own threads; a pull request in another answers its own comments.
      comments: async (issue, repo) => !repo || repo.toLowerCase() === home.toLowerCase()
        ? await githubApi?.commentsFor?.(issue, repo) ?? []
        : await pullApi.comments(repo, issue),
    },
    positions: repos.kv, self: cfg.githubSelf ?? cfg.self, bots: cfg.bots,
    warn: (event, fields) => log.line('warn', event, fields),
    now: () => Date.parse((deps.now ?? (() => new Date().toISOString()))()),
    ...(deps.freshnessTiming?.memoMs === undefined ? {} : { memoMs: deps.freshnessTiming.memoMs }),
    ...(cfg.freshnessRedispatchHours ? { redispatchHours: cfg.freshnessRedispatchHours } : {}),
  })
  /** Whether to hold this dispatch, said in the log so a quiet ticket has a reason a person can read. */
  const staleDispatch = async (ticket: Ticket, via: string): Promise<boolean> => {
    if (!(await freshness.stale(ticket))) return false
    log.line('info', 'dispatch.stale', {
      ticket: ticket.id, thread: ticket.channels[0]?.thread ?? ticket.id, via,
      state: latestReport(ticket)?.state, pulls: freshness.urls(ticket).join(','),
    })
    return true
  }

  /** The five counts the beat publishes, from the last sweep pass that read the board. */
  let lastTriage: Record<TriageState, number> | undefined
  /** The automation lane's daily share, spent by the launch it causes (design §4). An inferred accept is the
   *  sweep's ask starting work, so it is the one event that means "this feed put a worker in a slot"; a person's
   *  own ask is explicit strength and spends nothing. */
  const noteSourceStaff = (decisionId: string): void => {
    const decision = repos.decisions.get(decisionId)
    if (!decision || decision.kind !== 'accept' || decision.strength !== 'inferred') return
    const actor = decision.mandate?.actor.id
    if (!actor) return
    const day = (deps.now ? deps.now() : new Date().toISOString()).slice(0, 10)
    const bound = cfg.sourceStaffBound ?? SOURCE_STAFF_BOUND
    const counters = repos.kv.get<RegrantCounters>(SOURCE_STAFF_KEY)
    const next = regrantPlan(counters, actor, day, bound)
    if (next) repos.kv.set(SOURCE_STAFF_KEY, next)
    log.line('info', 'triage.source_budget', { actor, day, used: regrantUsed(next ?? counters, actor, day), bound })
  }

  engine = new Engine({
    repo: repos,
    scope: scopeOf(cfg),
    policy,
    sweepEvalBound: cfg.sweepEvalBound ?? SWEEP_EVAL_BOUND,
    assessor,
    // The engine's record, not the judge tool's call: a memo-answered eval decides work and reaches no tool,
    // and a watchdog keyed on the tool alone alarms on a fleet that is deciding fine.
    emit: event => {
      if (event.type === 'decision.recorded') {
        noteDecision(event.data.kind, event.data.decisionId)
        noteSourceStaff(event.data.decisionId)
      }
      // One line per drop, so the count the operator wants is a grep: the judge's turns are the currency here.
      else if (event.type === 'trigger.repeat') log.line('info', 'trigger.repeat', { trigger: event.data.triggerId,
        thread: event.data.threadKey, decided: event.data.decisionId, kind: event.data.kind })
      // An answer that named a superseded eval is the one the operator reads as a refusal: say where it went instead.
      else if (event.type === 'eval.supersededDecision') log.line('info', 'eval.superseded_decision', {
        eval: event.data.evalId, decided: event.data.decidedEvalId, thread: event.data.threadKey })
    },
    executor: {
      start: (ticket, assignment) => afterCommit('start', async () => {
        // A poll can launch the assignment before this callback, and a crash can already have replaced it.
        const fresh = repos.tickets.get(ticket.id)
        const latest = fresh?.assignments.at(-1)
        if (!fresh || !latest || fresh.ended || latest.id !== assignment.id || latest.state !== 'pending') return
        // Withheld, not dropped: the Assignment stays pending, the Inputs stay queued, and the first move on the
        // pull request or a new answer on the ask starts it on a later pass.
        if (await staleDispatch(fresh, 'engine')) return
        executorRef?.start(fresh, latest)
      }),
      deliver: (ticket, assignment) => afterCommit('deliver', () => {
        const fresh = repos.tickets.get(ticket.id)
        if (!fresh) return
        // Say it out loud: a delivery that the worker's model never read is the difference between a worker
        // that ignored a review and one that was never told, and only the trail can tell them apart later.
        log.line('info', 'input.delivered', { ticket: ticket.id, thread: fresh.channels[0]?.thread ?? ticket.id, waiting: fresh.undelivered.length })
        executorRef?.deliver(fresh, assignment)
      }),
      stop: (ticket, assignment, reason) => afterCommit('stop', () => executorRef?.stop(ticket, assignment, reason)),
    },
    outbox,
    now: deps.now ?? (() => new Date().toISOString()),
  })

  const renderInput = (input: TicketInput): string | undefined => input.kind === 'trigger'
    // Control tokens in a person's message, an issue body, or an agent post reach the worker's context
    // through this render: armor them at the boundary (agent-inbox#1085).
    ? (repos.triggers.get(input.triggerId) ? escapeControlTokens(`${repos.triggers.get(input.triggerId)!.actor.id}: ${repos.triggers.get(input.triggerId)!.text}`) : undefined)
    // A text Input is the operator's own words: rendering it as `[text]` would deliver the literal
    // string to the worker and mark the answer read.
    : input.kind === 'text' ? escapeControlTokens(input.text) : `[${input.kind}]`

  // The release rule, in one place: a settled report frees the agent, whoever filed it. It lived twice — in
  // this callback and in the silence sweep, which files through the domain and so never reached this code —
  // and the second copy is what freed the 6 tickets that the first one could not see (measured 2026-11-09).
  /**
   * Say a watchdog's ask on the ticket's own thread, not only on the panel: measured 2026-12-09
   * (pi-superagent#234), the one report a hung worker made posted no comment, so on GitHub the ticket read
   * as a fleet that had stopped working on it, and the panel — the only place it spoke — is one screen on the box.
   */
  const sayOnThread = (ticketId: string, id: string, text: string): void => {
    const ticket = repos.tickets.get(ticketId)
    const channel = ticket?.channels[0]
    if (!ticket || ticket.ended || !channel) return
    outbox.send({ id, channel, kind: 'notice', ticketId, text })
  }
  const latestAssignmentOf = (ticketId: string) => repos.tickets.get(ticketId)?.assignments.at(-1)

  const releaseIfWaiting = (ticketId: string, assignmentId: string, state: string): void => {
    const ticket = repos.tickets.get(ticketId)
    if (!ticket || ticket.ended) return
    engine.release(ticketId, assignmentId)
    executorRef?.release(ticket)
    log.line('info', 'worker.released', { ticket: ticketId, assignment: assignmentId, state })
  }

  // Kept across restarts: rendered from an empty map, every status comment lost its titles and states for a pass.
  const PULL_STATES = 'router:pull-states'
  const pullStates = new Map<string, PullState>(Object.entries(repos.kv.get<Record<string, PullState>>(PULL_STATES) ?? {}))
  // The follower's `checksSeen`: a running build, not an outcome, so it is stored and never wakes anybody.
  const recordChecks = (id: string, checks: { sha: string; state: ChecksState }): void => {
    const before = pullStates.get(id)
    if (!before || (before.checks?.sha === checks.sha && before.checks.state === checks.state)) return
    pullStates.delete(id)
    pullStates.set(id, { ...before, checks })
    for (const stale of [...pullStates.keys()].slice(0, Math.max(0, pullStates.size - 500))) pullStates.delete(stale)
    repos.kv.set(PULL_STATES, Object.fromEntries(pullStates))
  }
  const tracker = new PullTracker({
    kv: repos.kv, home: cfg.githubRepo ?? '', state: id => pullStates.get(id),
    ...(githubApi?.upsertComment ? { write: (issue: number, comment: number | undefined, body: string, repo?: string) => githubApi.upsertComment!(issue, comment, body, repo) } : {}),
    log: (event, fields) => log.line(event.endsWith('failed') ? 'warn' : 'info', event, fields),
    now: () => new Date(deps.now ? deps.now() : Date.now()),
  })
  const refreshTracker = (ticketId: string): void => {
    const ticket = repos.tickets.get(ticketId)
    if (ticket) void tracker.refresh(ticket)
  }

  // inbox#667: the router can see this ticket's CI, so its next check is the checks finishing, not a timer.
  const checksPending = (ticket: Ticket): boolean => (ticket.follows ?? []).some(follow =>
    !follow.closed && follow.thread.startsWith('github:')
      && pullStates.get(follow.thread.slice('github:'.length))?.checks?.state === 'pending')
  /** How long the report-time pull read may take before the receipt goes out on the worker's own words. */
  const PULL_READ_MS = 5_000
  /**
   * The state of the pull requests a report names, read as the report goes out (kmatzen/pi-superagent#180).
   * Measured 2026-12-01: the tracker's PR 432 merged at 03:16:39Z and the receipt posted at 03:24:14Z told the operator
   * "PR 432 sits open waiting for your merge click" — a report states the state of the read it was written from,
   * and the worker's read predated its own merge. The router already reads these pulls a moment later for the
   * freshness gate; this is that read, taken in front of the receipt and stated in it.
   *
   * Fails open: a pull this account cannot see, a GitHub hiccup, a read that hangs past `PULL_READ_MS`, all
   * answer `unknown`/empty, and the receipt is the one this code wrote before the read existed. A remembered
   * state is never upgraded to a merge it did not see.
   */
  const namedPullStates = (urls: readonly string[]): Promise<readonly PullReport[]> => {
    const reads = Promise.all(urls.map(async (url): Promise<PullReport> => {
      const ref = parsePull(url)
      if (!ref) return { url, state: 'unknown' }
      try {
        const state = await pullApi.pull(ref.repo, ref.number)
        if (!state) return { url, state: 'unknown' }
        return {
          url,
          state: state.merged ? 'merged' : state.open ? 'open' : 'closed',
          ...(state.merged && state.closedAt ? { mergedAt: state.closedAt } : {}),
          ...(state.merged && state.mergedBy ? { mergedBy: state.mergedBy } : {}),
        }
      } catch {
        return { url, state: 'unknown' }
      }
    }))
    return Promise.race([
      reads,
      new Promise<readonly PullReport[]>(resolve => { setTimeout(() => resolve([]), PULL_READ_MS).unref?.() }),
    ])
  }
  // One report, one copy: committed work the worker's credential could not push lives in a directory the disk
  // sweep walks when the box runs out of room, and the ticket that reports it is about to close. Measured on this
  // ticket's own workspace, 2026-12-05: the janitor deleted it and the finished patch went to an ad-hoc archive
  // directory no receipt names. The state directory is not swept, so the copy goes there (agent-inbox#1304).
  const productionPatchArchive = (req: { ticketId: string; branch: string; workspace: string }): Promise<SavedPatch | PatchFailure> =>
    publishThenArchive({ checkouts: checkoutsIn(req.workspace), branch: req.branch, ticketId: req.ticketId },
      cfg.githubTokenFile ? { tokenFile: cfg.githubTokenFile, ticket: req.ticketId, api: ghCall(accounts.pulls) } : undefined,
      () => join(cfg.dataDir, 'patches', req.ticketId),
      error => log.line('warn', 'patch.publish_failed', { ticket: req.ticketId, branch: req.branch, error }))
  const savePatch = deps.patchArchive ?? productionPatchArchive

  const LOCAL_PATCH = 'router:local-patch'
  const localPatches = (): Record<string, string> => repos.kv.get<Record<string, string>>(LOCAL_PATCH) ?? {}
  const notePatch = (ticketId: string, saved: SavedPatch): SavedPatch => {
    const rows = localPatches()
    const file = isPublished(saved) ? undefined : saved.file
    if (rows[ticketId] === file) return saved
    if (file) rows[ticketId] = file
    else delete rows[ticketId]
    repos.kv.set(LOCAL_PATCH, rows)
    return saved
  }

  // One message per assignment, ending and text; a failed launch drops the text, since it retries every poll.
  // `patch` is the copy in flight: the receipt names its path, so the receipt goes out when the copy answers.
  // The close it precedes is a tick away and `IssueCloser.flush` drains replies first, so the words still land
  // before the door, and git's work stays off the router's event loop (the 47 s sync-git tick is the scar).
  const announce = (ticket: Ticket, assignmentId: string, origin: ReportOrigin, run: ReportedRun, relaunched: boolean,
                     patch?: Promise<SavedPatch | undefined>, pullReads?: Promise<readonly PullReport[]>): void => {
    const channel = ticket.channels[0]
    if (!channel) return
    const said = origin === 'launch' ? ''
      : createHash('sha1').update(JSON.stringify([run.state, run.summary, run.question ?? null, run.pullRequests ?? [], run.branch ?? null])).digest('hex').slice(0, 12)
    const send = (saved?: SavedPatch, reads: readonly PullReport[] = []): void => {
      outbox.send({ id: `report:${assignmentId}:${origin}:${said}`, channel, kind: 'reply', ticketId: ticket.id,
        // The receipt is egress to a human-facing issue: restore control tokens the boundary escaped, so
        // quoted context reads as its author wrote it (agent-inbox#1085).
        text: unescapeControlTokens(receiptText(channel.thread, origin,
          { ...run, ...(run.branch ? { workspace: `${cfg.worktreeRoot}/${ticket.id}` } : {}), ...(saved ? { patch: saved } : {}) },
          relaunched, tracker.url(ticket.id), checksPending(ticket), reads)) })
    }
    // Synchronous when nothing is in flight: the receipt of a report that closes its issue must be on the thread
    // before the door closes, and a promise — even a resolved one — puts it after (the close is in this tick).
    if (!patch && !pullReads) send()
    else void Promise.all([patch ?? Promise.resolve(undefined), pullReads ?? Promise.resolve([])])
      .then(([saved, reads]) => send(saved, reads), () => send())
  }
  // One fresh worker per crash, per ticket per process; the engine's retry requeues comments the dead one never read.
  const relaunched = new Set<string>()
  // A worker that has asked and waits for a person is not work in progress: 5 of them held tabs and slots for
  // hours while 13 tickets queued (measured 2026-11-08). Free the agent when it posts the question; a reply starts
  // a fresh one, and the issue is its memory. `ready` is excluded: that report ends the ticket, and ending it
  // needs the worker's own turn-end bookkeeping (measured: releasing on ready left the ticket unended).
  // One rule, one definition. The quiet rule and the stalled sweep below ask the same question of a
  // report, and this predicate used to exist twice, 1000 lines apart, with identical bodies.
  const awaitsAHuman = awaitsAHumanState

  const reported = (ticket: Ticket, assignmentId: string, origin: ReportOrigin, run: ReportedRun): void => {
    let fresh = false    // A crash of a worker that had already reported `ready`, `blocked`, or `waiting` is not unfinished work: the
    // delivery exists, or a person is the only blocker. Relaunching those re-ran shipped changes (measured
    // 2026-11-10: after four panes closed, all four tickets relaunched, two of them already merged-ready PRs).
    const saidItsPiece = run.state === 'ready' || awaitsAHuman(run.state)
    if (origin === 'crash' && !relaunched.has(ticket.id) && !saidItsPiece) {
      relaunched.add(ticket.id)
      try {
        engine.retryTicket(ticket.id)
        fresh = true
        log.line('info', 'worker.relaunched', { ticket: ticket.id, after: assignmentId })
      } catch (error) {
        log.line('warn', 'worker.relaunch_failed', { ticket: ticket.id, error: String(error).slice(0, 200) })
      }
    }
    if (origin === 'crash' && saidItsPiece) {
      log.line('info', 'worker.relaunch_skipped', { ticket: ticket.id, assignment: assignmentId, state: run.state })
      releaseIfWaiting(ticket.id, assignmentId, run.state)
    }
    // A report that ends the ticket with a branch and no pull request is `patch-and-receipt`: the work is
    // committed on a box that will sweep it, and no pull request exists to track it. Copy it out at this step,
    // and the receipt the person reads names the durable path (agent-inbox#1304).
    const patch = origin === 'worker' && run.branch && !run.pullRequests?.length
      ? savePatch({ ticketId: ticket.id, branch: run.branch, workspace: `${cfg.worktreeRoot}/${ticket.id}` })
        .then(saved => {
          if (isSaved(saved)) {
            notePatch(ticket.id, saved)
            log.line('info', isPublished(saved) ? 'patch.published' : 'patch.local_only',
              { ticket: ticket.id, branch: run.branch, where: isPublished(saved) ? saved.url : saved.file, sha: saved.sha.slice(0, 12) })
            return saved
          }
          log.line('warn', 'patch.archive_failed', { ticket: ticket.id, branch: run.branch, error: saved.error })
          return undefined
        })
        .catch((error: unknown) => {
          log.line('warn', 'patch.archive_failed', { ticket: ticket.id, branch: run.branch, error: String(error).slice(0, 200) })
          return undefined
        })
      : undefined
    // A report that names pull requests gets their state read in front of its receipt: the ask a worker writes
    // about a pull request that merged while it worked is the ask this ticket exists to stop (#180).
    const reads = origin === 'worker' && run.pullRequests?.length ? namedPullStates(run.pullRequests) : undefined
    if (reads) void reads.then(rows => {
      const merged = rows.filter(r => r.state === 'merged').map(r => r.url)
      if (merged.length) log.line('info', 'report.pull_merged_at_report', { ticket: ticket.id, pulls: merged.join(',') })
    })
    announce(ticket, assignmentId, origin, run, fresh, patch, reads)
    if (run.pullRequests?.length) { tracker.ordered(repos.tickets.get(ticket.id) ?? ticket, run.pullRequests); refreshTracker(ticket.id) }
    // The operator's rule 2026-11-08 and its 2026-11-09 extension: a worker gives up its agent, tab and slot
    // whenever a person is the only thing it can be waiting for — it asked, it needs an answer, or it finished
    // its turn and its own pull request waits for a human merge. A ticket the report ENDED needs none of this:
    // ending disposes the worker through `stop`. formal/Ticket.tla R1/R3/R5 are the claims.
    if (origin === 'worker' && (awaitsAHuman(run.state) || run.state === 'ready')) {
      releaseIfWaiting(ticket.id, assignmentId, run.state)
    }
    // The latest report decides whether anyone is called back: a wake-up replaces the last one, and a report without one ends it.
    if (origin === 'worker') { scheduleWake(ticket.id, run); keepNotes(ticket.id, run.notes) }
    pullEnded(ticket.id)
    // The report the person reads has gone out; these two bound what a finished ticket can do next.
    if (origin === 'worker') capRepeats(repos.tickets.get(ticket.id) ?? ticket, run)
    // A settled report writes the freshness baseline down at the moment it lands, so the FIRST dispatch that
    // repeats it is the withheld one. Measured 2026-11-09: #213's three sessions in 25 minutes and #289's
    // thirteen were runs 2 and onward — a ticket whose receipt says "the pull request waits for a merge", with
    // that pull request untouched and nobody answering, is in the state its own receipt reported.
    if (origin === 'worker' && (awaitsAHuman(run.state) || run.state === 'ready')) {
      // Synchronous on purpose: `note` registers the baseline it is about to read before it awaits anything, so a
      // pass that lands in this same tick measures itself against this report and not against a missing record.
      const settled = repos.tickets.get(ticket.id)
      if (settled && !settled.ended) void freshness.note(settled)
    }
    finishIssue(ticket.id)
  }
  // A worker's working notes go to the next worker on its ticket and never to the issue: told to put what to check next in
  // the summary, a worker posted its to-do list as the ticket's update (2026-11-13).
  const NOTES = 'router:notes'
  const notesLeft = (): Record<string, { at: string; notes: string }> => repos.kv.get<Record<string, { at: string; notes: string }>>(NOTES) ?? {}
  const keepNotes = (ticketId: string, notes: string | undefined): void => {
    const rows = notesLeft()
    if (!notes && !rows[ticketId]) return
    if (notes) rows[ticketId] = { at: new Date().toISOString(), notes }
    else delete rows[ticketId]
    repos.kv.set(NOTES, rows)
  }
  // Someone always watches what a worker leaves running (operator, 2026-11-12): a report can call a fresh worker back
  // at a set time, and the router keeps that appointment without a session or a slot held in between.
  const WAKES = 'router:wakes'
  const wakes = (): Record<string, { at: string; note: string }> => repos.kv.get<Record<string, { at: string; note: string }>>(WAKES) ?? {}

  // inbox#667: the event that replaces the timer above. A worker that reported `waiting` scheduled a check at
  // HH:MM; when the router already knows that outcome it calls the worker back now and spends the timer — 82 of 155
  // status reports in one 24 h window were a session spent re-reading a check that had finished an hour earlier.
  // The rules are `wakeOnChecks` in pulls.ts; this is its ports: the wake table, the fired journal, the recruit.
  const CHECK_EVENTS = 'router:check-wakes'
  const firedChecks = (): Record<string, string> => repos.kv.get<Record<string, string>>(CHECK_EVENTS) ?? {}
  const checkWakePorts: CheckWakePorts = {
    scheduled: ticketId => wakes()[ticketId]?.at,
    spend: ticketId => {
      const rows = wakes()
      delete rows[ticketId]
      repos.kv.set(WAKES, rows)
    },
    fired: (ticketId, sha, reason) => Boolean(firedChecks()[`${ticketId}:${sha}:${reason}`]),
    mark: (ticketId, sha, reason) => {
      const fired = firedChecks()
      fired[`${ticketId}:${sha}:${reason}`] = deps.now ? deps.now() : new Date().toISOString()
      // Without a bound this journal of every head SHA ever settled grows for the life of the database.
      for (const stale of Object.keys(fired).sort().slice(0, Math.max(0, Object.keys(fired).length - 500))) delete fired[stale]
      repos.kv.set(CHECK_EVENTS, fired)
    },
    recruit: (ticket, pull, checks, reason, scheduledAt) => {
      const channel = ticket.channels[0]
      if (!channel) return
      const short = checks.sha.slice(0, 10)
      const command = `gh pr checks --repo ${pull.repo} ${pull.number}`
      const news = reason === 'checks_failed'
        ? `The checks on ${pullUrl(pull)} finished FAILED at head ${short}. Read them with \`${command}\`, fix what they name, push, and report.`
        : `The checks on ${pullUrl(pull)} finished PASSED at head ${short}, and auto-merge is not armed, so a person has `
          + 'to merge it. Report the result, or make the follow-on change the pull request needs.'
      const note = wakes()[ticket.id]?.note ?? ''
      // Checks settling at an unchanged head is news the gate's two reads cannot see, and the event wake exists
      // to spend a timer on it: the gate that withholds this dispatch would mute the wake it was built after.
      freshness.gate(ticket, () => engine.receive({
        id: `wake:${ticket.id}:checks:${checks.sha}:${reason}`, source: channel.source,
        threads: [{ source: channel.source, id: channel.thread }],
        actor: { source: channel.source, id: 'router' }, human: true,
        at: deps.now ? deps.now() : new Date().toISOString(),
        text: `Event, not a timer: ${news}\n\nThe last worker on this ticket asked for a check at ${scheduledAt.slice(11, 16)} UTC, and said:\n\n${note}`,
        channel, meta: { via: 'checks', author: '' },
      }))
    },
    log: (ticketId, reason, url) => log.line('info', 'wake.event', { ticket: ticketId, reason, url }),
  }
  // A worker that reports `waiting` after its CI already went red must not wait for its own timer: the outcome sits
  // in the states the last pull read left behind, so the wake fires the moment the timer is scheduled.
  const wakeFromKnownChecks = (ticketId: string): void => {
    const ticket = repos.tickets.get(ticketId)
    if (!ticket || ticket.ended) return
    for (const follow of ticket.follows ?? []) {
      if (follow.closed || !follow.thread.startsWith('github:')) continue
      const id = follow.thread.slice('github:'.length)
      const state = pullStates.get(id)
      const checks = state?.checks
      const pull = parseThread(id, home)
      if (!checks || !pull || checks.state === 'pending' || checks.state === 'none') continue
      wakeOnChecks([ticket], { source: 'github', id }, pull, checks, state, checkWakePorts)
      return
    }
  }
  const scheduleWake = (ticketId: string, run: ReportedRun): void => {
    const rows = wakes()
    // A `waiting` end with no wake of its own is a park with nobody watching it (agent-inbox#1127): the worker said
    // what it waits for and left no appointment, so the ticket sat unread for days. The default is the appointment.
    const at = wakeAtOf(run.state, run.wakeAt, deps.now ? deps.now() : new Date().toISOString(), cfg.wakeDefaultHours)
    if (!at && !rows[ticketId]) return
    if (at) rows[ticketId] = { at, note: run.summary.slice(0, 1200) }
    else delete rows[ticketId]
    repos.kv.set(WAKES, rows)
    log.line('info', at ? (run.wakeAt ? 'wake.scheduled' : 'wake.defaulted') : 'wake.cleared',
      { ticket: ticketId, ...(at ? { at } : {}), state: run.state })
    if (at) wakeFromKnownChecks(ticketId)
  }
  const fireWakes = (): void => {
    const rows = wakes()
    const now = deps.now ? Date.parse(deps.now()) : Date.now()
    const due = Object.entries(rows).filter(([, row]) => Date.parse(row.at) <= now)
    if (!due.length) return
    for (const [ticketId, row] of due) {
      delete rows[ticketId]
      const ticket = repos.tickets.get(ticketId)
      const channel = ticket?.channels[0]
      // A merge that ends the ticket leaves what its worker started still running, and the issue was promised the check;
      // only a stop by a person or the router cancels it (2026-11-13: #387's check of a prod deploy was dropped).
      const byItsPulls = !!ticket && endedByItsPulls(ticket)
      if (!ticket || !channel || (ticket.ended && !byItsPulls)) { log.line('info', 'wake.dropped', { ticket: ticketId, why: 'the ticket was stopped' }); continue }
      // Two doors, one voice: a timer is the router, never a person — `human: true` here would walk intake's
      // `resumes` door, which is how a timer would override a stop (#1127). Both doors call the worker back on the
      // ticket itself: the open park, and the merge that left a check behind (#387).
      // The appointment is the promise, so the freshness gate holds nothing on this pass: it compares a pull
      // request, and a timer expiring moves nothing on one.
      freshness.gate(ticket, () => engine.receive({
        id: `wake:${ticketId}:${row.at}`, source: channel.source, threads: [{ source: channel.source, id: channel.thread }],
        actor: { source: channel.source, id: 'router' }, human: false, at: new Date(now).toISOString(),
        text: `Wake-up: the last worker on this ticket asked for a check at ${row.at.slice(11, 16)} UTC, and said:\n\n${row.note}\n\n`
          + 'Check on what it left running now. While it still runs, report waiting with a new wakeInMinutes; when it is done, '
          + 'report the result, and stop or release anything still held.',
        channel, meta: { via: 'wake', author: '' },
      }))
      const recalled = engine.recallTicket(ticketId)
      log.line('info', 'wake.fired', { ticket: ticketId, thread: channel.thread, at: row.at, recalled })
    }
    repos.kv.set(WAKES, rows)
  }

  const closer = new IssueCloser({
    tickets: repos.tickets, kv: repos.kv, pullApi, home, log, pendingCheck: ticketId => !!wakes()[ticketId],
    undelivered: ticketId => !!localPatches()[ticketId],
    ...(githubApi?.closeIssue ? { closeIssue: (issue: number) => githubApi.closeIssue!(issue) } : {}),
    flushReplies: async () => { outbox.flush(); await outbox.drained() },
    ...(cfg.keepIssuesOpen ? { keepIssuesOpen: true } : {}),
    ...(cfg.closeRecheckMs === undefined ? {} : { recheckMs: cfg.closeRecheckMs }),
    now: deps.now ?? (() => new Date().toISOString()),
  })
  const finishIssue = (ticketId: string): void => closer.finish(ticketId)

  /**
   * The blast-radius bound: a ticket that keeps reporting with nothing new to act on must stop recruiting.
   * On 2026-11-09 #227 reported the same sentence 93 times in 20 hours, and #255 reported five times in nine
   * hours — each time in new words, and flipping from `ready` to `blocked`: "Nothing to merge: this pull
   * request landed…", "The mandate is already satisfied…", "Close this ticket: its pull request merged…".
   * Wording is not the signature. The signature is a report that landed with **no new inbound speech on the
   * thread since the previous report**: the worker was recruited by speech the router wrote itself, so it can
   * only re-prove what it proved last time. N of those (`PI_SUPERAGENT_REPORT_CAP`, default 3) and the ticket
   * says so on itself and stops recruiting sessions.
   *
   * Two things make the streak, and both must hold: the same report state, and quiet on the thread. A report
   * that changed state, or a person's comment, restarts the count — three in a row is the loop, three spread
   * across real progress is a worker that kept working. The count is the router's journal, not the ticket's
   * assignments: an Assignment keeps its LAST report, so the 93 receipts of one worker session are one report
   * in the ticket. Only a worker's own report counts: a launch that fails on every poll is the router retrying,
   * and its contract is to keep trying and say so once, not to give up on a ticket a person asked for.
   */
  const capKey = 'report-conclusions'
  type CapRow = { state: string; times: number; at: string }
  const capRows = (): Record<string, CapRow> => repos.kv.get<Record<string, CapRow>>(capKey) ?? {}
  // GitHub's clock and the router's are not the same clock, and a comment that arrived a moment before a
  // report is speech the worker acted on. Generous by two minutes: this window only ever resets the count.
  const SPEECH_GRACE_MS = 120_000
  /**
   * Did a person say anything on this ticket's thread after `after`? The router's own writing is not speech
   * (it is the receipt the worker is answering again), a re-grant is not speech (the router asked, not a person), and a
   * pull request's edge is not speech either: #205 sat 2h13m waiting on CI and reported 48 times because
   * every check that finished, every recompute of `mergeable`, fired a pull Trigger that woke the worker.
   * Words from a person on the thread are the only thing that restarts the count.
   */
  const inboundSpeech = (ticket: Ticket, after: string): boolean =>
    (ticket.inputs ?? []).some(input => {
      if (input.kind !== 'trigger' || !input.human) return false
      if (Date.parse(input.at) <= Date.parse(after) - SPEECH_GRACE_MS) return false
      const trigger = repos.triggers.get(input.triggerId)
      if (!trigger || trigger.source === 'pull') return false
      const author = String(trigger.meta?.author ?? trigger.actor?.id ?? '')
      if (author && isListed(author, new Set([cfg.githubSelf ?? cfg.self, ...(cfg.bots ?? [])]))) return false
      // 'label' is how a grant was spelled by triggers stored before the labels were deleted (2026-11-11).
      // 'checks' is this router's own event wake, not speech: a red build must not renew the ticket's licence to recruit.
      return !['grant', 'label', 'checks'].includes(String(trigger.meta?.via ?? 'comment'))
    })
  const capRepeats = (ticket: Ticket, run: ReportedRun): void => {
    const cap = cfg.reportCap ?? 3
    if (run.state === 'progress' || run.state === 'waiting') return
    const at = deps.now?.() ?? new Date().toISOString()
    const rows = capRows()
    const prior = rows[ticket.id]
    const times = prior && prior.state === run.state && !inboundSpeech(ticket, prior.at) ? prior.times + 1 : 1
    repos.kv.set(capKey, Object.fromEntries(Object.entries({ ...rows, [ticket.id]: { state: run.state, times, at } as CapRow })
      .filter(([, row]) => Date.parse(row.at) > Date.parse(at) - 30 * 86_400_000)))
    if (times < cap) return
    const channel = ticket.channels[0]
    if (!channel) return
    const said = `${run.state}: ${run.summary}`.slice(0, 160)
    outbox.send({
      id: `repeat:${ticket.id}:${createHash('sha1').update(said).digest('hex').slice(0, 12)}`,
      channel, kind: 'notice', ticketId: ticket.id,
      text: `${channel.thread}: the same result has been reported ${times} times — ${run.summary}. Nothing new arrived on this thread `
        + 'between the reports, so no further session runs this ticket. It is stopped: to ask again, comment here, and the judge decides whether to start new work.',
    })
    if (!ticket.ended) {
      // A stop by the router on a repeating loop, and it is deliberately the strong kind: `wake` refuses to
      // resume a stopped ticket, so neither the router's receipt, a re-grant, nor a pull request's CI churn can
      // put a session back on it. A person's comment goes to the judge, which may open a new ticket: that is the
      // deliberate act, and the only door (the panel has pause and stop, no un-stop).
      try {
        engine.stopTicket(ticket.id, `the same result was reported ${times} times, so the ticket stops here`, 'loop')
        log.line('info', 'ticket.repeat_stopped', { ticket: ticket.id, times, state: run.state })
      } catch { /* it ended by its own report, which is the same quiet */ }
    }
    // A finished conclusion that repeated closes the issue too: closing is what makes the quiet last.
    finishIssue(ticket.id)
  }

  // The engine ends a ticket with its pull request but posts nothing, so the issue hears it here, once per ticket.
  const pullEnded = (ticketId: string, question?: string): void => {
    const ticket = repos.tickets.get(ticketId)
    const outcome = ticket?.ended?.outcome
    const channel = ticket?.channels[0]
    if (!ticket || !channel || ticket.ended?.by !== 'executor' || (outcome !== 'merged' && outcome !== 'closed')) return
    const pulls = (ticket.follows ?? []).filter(f => f.own && f.closed)
      .flatMap(f => { const pull = parseThread(f.thread.replace(/^github:/, ''), home)
        // To the thread's reader the pull request did not merge, whoever ended the wait on it.
        // `confirmed` says whether this account could see it at all: an unreadable repository's state is a record, and
        // a terminal end that states it as an observation is how a merged pull request got posted as closed (#309).
        return pull ? [{ url: pullUrl(pull), outcome: f.closed!.outcome === 'merged' ? 'merged' as const : 'closed' as const,
          confirmed: !follower.isBlind(f.thread.replace(/^github:/, '')) }] : [] })
    // One note per end: a ticket resumed on a reopened issue ends again, and its first end's note id silenced the second (2026-11-13, #387).
    outbox.send({ id: `pull-end:${ticket.id}:${ticket.ended.at}`, channel, kind: 'notice', ticketId: ticket.id,
      text: pullEndText(channel.thread, pulls, wakes()[ticket.id]?.at, question) })
    // The merge was the work landing: with the pull request done, the ticket has nothing left to wait on.
    finishIssue(ticket.id)
  }
  // A merge that leaves other pull requests open wakes the worker for the follow-on change (operator, 2026-11-12).
  const mergedPart = (ticketId: string, thread: ThreadRef, pull: PullRef, at: string, by: string | undefined): void => {
    const ticket = repos.tickets.get(ticketId)
    if (!ticket || ticket.ended) return
    // The fleet's own merge happened inside a run that already knows it.
    if (by && isListed(by, new Set([cfg.githubSelf ?? cfg.self]))) return
    const left = (ticket.follows ?? []).filter(f => f.own && !f.closed)
      .flatMap(f => { const ref = parseThread(f.thread.replace(/^github:/, ''), home); return ref ? [pullUrl(ref)] : [] })
    if (!left.length) return
    engine.receive({
      id: `github:${thread.id}:merged`, source: 'github', threads: [thread],
      actor: { source: 'github', id: by ?? 'github' }, human: true, at,
      text: `${pullUrl(pull)} was merged${by ? ` by ${by}` : ''}. Still open on this ticket: ${left.join(', ')}. Make the follow-on`
        + ' change the open ones need because of this merge, such as a version pin or a rebase, push it, and report; if they'
        + ' need nothing, report ready and say what is left for a person.',
      channel: { source: 'github', thread: thread.id, address: { repo: pull.repo, issue: String(pull.number) } },
      meta: { via: 'merge', author: by ?? '', repo: pull.repo },
    })
    log.line('info', 'pull.merged_part', { ticket: ticketId, thread: thread.id, left: left.length })
  }
  // A stacked chain says its landing order in prose, and every link's worker decides on its own when to rebase
  // (agent-inbox#1315). The merge is already in this process — `mergedBy` and `closed` see it — so telling the link
  // above that the link below landed costs the read that made it, and removes the person who relayed it by hand
  // (measured 2026-12-02: the cited pair landed 2 h 39 m apart).
  const stack = new RebaseLocks(repos, () => (deps.now ? deps.now() : new Date().toISOString()),
    (event, fields) => log.line('warn', event, fields))
  const threadTicket = (thread: string): Ticket | undefined =>
    repos.tickets.open().find(t => t.channels.some(c => c.thread === thread))
  /** The worker for the link above a merged link, called back the way a `waiting` appointment is: an ordinary
   *  ticket wake on its own thread. One wake per ticket, whatever number of its links sat above the merge. */
  const stackMergeWake = (pull: PullRef, at: string, by: string | undefined, skip: ReadonlySet<string>): void => {
    const woke = wakeStackAbove(stack.links, pull, {
      live: thread => !!threadTicket(thread) && !skip.has(thread),
      wake: ({ thread, links }, merged, when) => {
        const ticket = threadTicket(thread)
        const channel = ticket?.channels[0]
        if (!ticket || !channel) return
        const mine = links.map(l => `${l.branch}${l.pr ? ` (${pullUrl({ repo: l.repo, number: l.pr })})` : ''}`).join(', ')
        freshness.gate(ticket, () => engine.receive({
          id: `wake:${ticket.id}:stack:${pull.repo}#${pull.number}`, source: channel.source,
          threads: [{ source: channel.source, id: channel.thread }],
          actor: { source: channel.source, id: 'router' }, human: false, at: when,
          text: `${pullUrl(pull)} merged${by ? ` by ${by}` : ''}, and it is the base of your link: ${mine}. ` + 'Your base moved: take the chain lock with `chain_rebase_lock` (action=acquire, '
            + `basePr=${merged.number}), rebase onto it, push, and report. If the lock is refused, another worker is rebasing this `
            + 'chain right now — do not touch the branch; report waiting with a new wakeInMinutes.',
          channel, meta: { via: 'wake', author: by ?? '' },
        }))
        log.line('info', 'stack.merge_wake', { ticket: ticket.id, thread, merged: pullUrl(pull), links: links.length })
      },
    }, at)
    // The landed link is out of the chain: its lock is spent whether or not its worker is alive to hand it back.
    stack.releaseForPull(pull)
    if (woke.length) log.line('info', 'stack.chain_freed', { merged: pullUrl(pull), woke: woke.length })
  }

  // The threads the merge floor woke in this merge, so a stack the graph knows is not woken twice for one event.
  const floored = new Set<string>()
  // The merge floor: a stack lands one link at a time, and the lease in the store says which link's turn it is.
  const mergeLocks = new Locks(repos.kv, () => (deps.now ? deps.now() : new Date().toISOString()))
  const mergeFloorPorts: MergeFloorPorts = {
    tickets: () => repos.tickets.open(),
    edges: () => repos.edges.list(),
    locks: mergeLocks,
    leaseMs: () => cfg.mergeFloorMs ?? 45 * 60_000,
    now: () => (deps.now ? deps.now() : new Date().toISOString()),
    log: (event, fields) => log.line('info', event, fields),
    wake: (ticket, text, merged) => {
      const channel = ticket.channels[0]
      if (!channel) return
      // The merge floor spoke to this link, so the chain wake below stays quiet for it: one merge is one wake.
      floored.add(ticket.channels[0]!.thread)
      engine.receive({
        id: `merge-floor:${ticket.id}:${merged.ticketId}`, source: channel.source,
        threads: [{ source: channel.source, id: channel.thread }],
        actor: { source: 'github', id: merged.by ?? 'github' }, human: true, at: merged.at, text,
        channel, meta: { via: 'merge-floor', merged: merged.url },
      })
    },
  }
  // Marks telling each (ticket, pull request) pair that its pull request is unreadable, so a restart says it once.
  const BLIND_KEY = 'pull-blind-notices'
  const CLOSED_NOTICE_KEY = 'conversation-closed-notices'
  const follower = new PullFollower({
    home, api: pullApi,
    openThreads: () => github?.openThreads(), positions: repos.kv,
    self: cfg.githubSelf ?? cfg.self, bots: cfg.bots,
    // Every other sweep reads the router's clock; a 120 s cadence on the wall clock is one no test of a close can reach.
    now: () => (deps.now ? Date.parse(deps.now()) : Date.now()),
    // The fan-out is bounded per pass, not left to the 120 s budget, which binds only while the loop keeps its
    // cadence (measured 2026-11-09: 41 follows due at once, 12.1 s per pass).
    ...(cfg.pullReadsPerTick === undefined ? {} : { maxReads: cfg.pullReadsPerTick }),
    ...(cfg.pullReadBudgetMs === undefined ? {} : { budgetMs: cfg.pullReadBudgetMs }),
    ...(deps.pullTiming?.everyMs === undefined ? {} : { everyMs: deps.pullTiming.everyMs }),
    receive: trigger => { engine.receive(trigger) },
    warn: (event, fields) => log.line('warn', event, fields),
    // A pull request this account can never read is the operator's to unblock, and the ticket is where they read.
    // The follower calls this every pass it finds the 404; the journal, not the pass, is what keeps the quiet, and a
    // router post is speech on a thread — speech is what recruits a session (#309).
    blind: (thread, pull, problem) => {
      const key = `github:${thread.id}`
      const journal = repos.kv.get<Record<string, string>>(BLIND_KEY) ?? {}
      const at = deps.now ? deps.now() : new Date().toISOString()
      let said = 0
      for (const ticket of repos.tickets.open()) {
        const channel = ticket.channels[0]
        const mark = `${ticket.id}|${thread.id}`
        if (!channel || journal[mark] || !ticket.follows?.some(f => f.thread === key && !f.closed)) continue
        outbox.send({
          id: `pull-blind:${ticket.id}:${thread.id}`, channel, kind: 'notice', ticketId: ticket.id,
          text: `${channel.thread}: I cannot follow ${pullUrl(pull)}, so this ticket can never end on it. GitHub `
            + `answers 404 for \`${pull.repo}\`, which is what it says of a repository the account I run as `
            + `(${cfg.githubSelf ?? cfg.self}) cannot read — I cannot tell when this pull request merges, and I will `
            + `not guess. Two doors: grant that account read access to \`${pull.repo}\`, or comment here when the work `
            + `has landed and I will take your word for it.\n\n${problem}`,
        })
        journal[mark] = at
        said++
        log.line('warn', 'pull.blind_notice', { ticket: ticket.id, thread: thread.id, url: pullUrl(pull) })
      }
      if (said) repos.kv.set(BLIND_KEY, Object.fromEntries(Object.entries(journal)
        .filter(([, when]) => Date.parse(when) > Date.parse(at) - 30 * 86_400_000)))
    },
    observed: (thread, _pull, state) => {
      // GitHub answers `unknown` while it recomputes after a push: the last known verdict stands until it answers.
      const before = pullStates.get(thread.id)
      const after: PullState = { ...before, ...state,
        ...(state.mergeableState === 'unknown' && before?.mergeableState ? { mergeableState: before.mergeableState } : {}) }
      if (JSON.stringify(after) === JSON.stringify(before)) return
      pullStates.delete(thread.id)
      pullStates.set(thread.id, after)
      for (const stale of [...pullStates.keys()].slice(0, Math.max(0, pullStates.size - 500))) pullStates.delete(stale)
      repos.kv.set(PULL_STATES, Object.fromEntries(pullStates))
    },
    // Remembered for the schedule-time wake above, and handed to every ticket that follows this thread and asked for a check.
    checksSettled: (thread, pull, checks, state) => {
      const before = pullStates.get(thread.id)
      pullStates.delete(thread.id)
      pullStates.set(thread.id, { ...before, ...state, checks })
      for (const stale of [...pullStates.keys()].slice(0, Math.max(0, pullStates.size - 500))) pullStates.delete(stale)
      repos.kv.set(PULL_STATES, Object.fromEntries(pullStates))
      wakeOnChecks(repos.tickets.open(), thread, pull, checks, state, checkWakePorts)
    },
    checksSeen: (thread, _pull, checks) => recordChecks(thread.id, checks),
    closed: (thread, pull, outcome, at, state) => {
      const key = `github:${thread.id}`
      const waiting = repos.tickets.open().filter(t => t.follows?.some(f => f.thread === key && !f.closed))
      // The engine's end clears `attention`, and this note is the last thing anybody reads on that thread.
      const asked = new Map(waiting.map(t => [t.id, t.attention?.question]))
      engine.threadClosed(thread, outcome, at)
      log.line('info', 'pull.closed', { thread: thread.id, outcome, url: pullUrl(pull), tickets: waiting.length })
      for (const t of waiting) {
        pullEnded(t.id, asked.get(t.id))
        if (outcome === 'merged') {
          mergedPart(t.id, thread, pull, at, state?.mergedBy)
          // This link landed, so the floor moves: one wake, to the next link in the stack and nobody else.
          // The lease is exclusive only under the store's write lock (lock.ts), and this poll is async, so the floor moves in a transaction of its own.
          repos.atomic(() => mergeFloor(mergeFloorPorts, { ticketId: t.id, url: pullUrl(pull), at,
            ...(state?.mergedBy ? { by: state.mergedBy } : {}) }))
        }
        refreshTracker(t.id)
      }
      // Once per merged pull, not per ticket that waited on it: the chain above it is not the ticket's own business.
      // The merge floor woke the links it knows from the ticket graph first; this covers the chains known only from
      // a pull request's prose, and never speaks twice to the same thread.
      if (outcome === 'merged') { stackMergeWake(pull, at, state?.mergedBy, floored); floored.clear() }
    },
    // The other half of `closed`: a close written down by a read that failed (GitHub answers 404 for a private
    // repository the account cannot see) leaves a live ticket holding a closed follow on a pull request that is
    // open, with nothing left to follow. Re-binding the thread clears the recorded close, so the ticket is waited
    // on, ended by, and hears review on its pull request again. Live tickets only: an ended ticket's terminal end is
    // the operator's to undo, and reopening 39 of them in one start would recruit 39 sessions unasked (#309 ask 3).
    reopened: (thread, pull) => {
      const key = `github:${thread.id}`
      const holding = repos.tickets.open().filter(t => t.follows?.some(f => f.thread === key && f.closed?.outcome === 'closed'))
      for (const t of holding) {
        try { engine.bindThread(t.id, thread, true) }
        catch (error) { log.line('warn', 'pull.reopen_failed', { ticket: t.id, thread: thread.id, url: pullUrl(pull), error: String(error).slice(0, 200) }) }
      }
      return holding.length
    },
  })
  // A ticket's conversation in ANOTHER repository is a thread this source never polls, so its close went unseen:
  // 14 open tickets on threads closed since 2026-11-19, 5 asking a person about a thread nobody could reopen
  // (inbox#936). Bind it and its close ends the ticket, like the ticket's own pull requests do. The probe
  // below is not ceremony: `owner/repo#7` is an issue too, and a ticket bound to it would end on the merge of a
  // pull request that has nothing to do with it.
  const knownPulls = new Map<string, PullRef>()
  const notPulls = new Set<string>()
  /** One `gh` round trip per answer, so a pass asks about a few; a failed read caches nothing. */
  const CHANNEL_PROBES_PER_TICK = 4
  const followConversations = async (): Promise<void> => {
    let probes = 0
    for (const ticket of repos.tickets.open()) {
      for (const channel of ticket.channels) {
        if (channel.source !== 'github' || channel.thread.startsWith('#')) continue
        const ref = parseThread(channel.thread, home)
        if (!ref) continue
        const thread = threadOfPull(ref, home)
        const key = thread.id
        if (ticket.follows?.some(f => f.thread.toLowerCase() === `github:${key}`)) continue
        let pull = knownPulls.get(key)
        if (pull === undefined && !notPulls.has(key)) {
          if (probes >= CHANNEL_PROBES_PER_TICK) continue
          probes += 1
          try {
            if (await pullApi.pull(ref.repo, ref.number)) { knownPulls.set(key, ref); pull = ref } else notPulls.add(key)
          } catch { continue }
        }
        if (!pull) continue
        try {
          engine.bindThread(ticket.id, threadOfPull(pull, home), true)
          log.line('info', 'pull.channel_followed', { ticket: ticket.id, thread: key })
        } catch (error) {
          log.line('warn', 'pull.channel_follow_failed', { ticket: ticket.id, thread: key, error: String(error).slice(0, 200) })
        }
      }
    }
  }
  // Bound before the engine reads the report: a ready report completes a ticket that follows no open pull request.
  const follow = (ticket: Ticket, urls: readonly string[]): readonly string[] => {
    const followed: string[] = []
    for (const url of urls) {
      const pull = parsePull(url)
      if (!pull) { log.line('warn', 'pull.unreadable', { ticket: ticket.id, ref: url.slice(0, 200) }); continue }
      try {
        engine.bindThread(ticket.id, threadOfPull(pull, home), true)
        followed.push(pullUrl(pull))
        log.line('info', 'pull.followed', { ticket: ticket.id, url: pullUrl(pull) })
      } catch (error) {
        log.line('warn', 'pull.follow_failed', { ticket: ticket.id, url: pullUrl(pull), error: String(error).slice(0, 200) })
      }
    }
    return followed
  }
  // Scope limits only where the host can enforce them; anywhere else workers run unconfined, and the log says so.
  const limits = cfg.workers === 'herdr' ? limitsFor(cfg.workerLimits ?? {}, totalmem(), cpus().length, cfg.maxConcurrent ?? MAX_WORKERS_DEFAULT) : null
  const limitBin = limits && (deps.scopesWork ?? scopesWork)() ? installShim(cfg.dataDir, limits) : undefined
  if (limits && limitBin) log.line('info', 'worker.limits', { memoryMaxBytes: limits.memoryMaxBytes, cpuPercent: limits.cpuPercent, tasksMax: limits.tasksMax })
  else if (limits) log.line('warn', 'worker.limits_unavailable', { reason: 'no systemd user scopes on this host; workers run unconfined' })
  const group = limits && limitBin ? groupLimits(totalmem(), cpus().length) : undefined
  const grouped = group ? (deps.capWorkerGroup ?? capWorkerGroup)(group) : false
  if (group && grouped) log.line('info', 'worker.group_limits', { memoryMaxBytes: group.memoryMaxBytes, cpuPercent: group.cpuPercent })
  else if (group) log.line('warn', 'worker.group_limits_unavailable', { reason: 'systemctl set-property failed; each worker keeps its own cap only' })
  const herdr = deps.herdr ?? herdrCli(cfg.herdrBin)
  const herdrWorkers = cfg.workers === 'herdr'
    ? new HerdrWorkers({ herdr, stateDir: cfg.dataDir, log,
      ...(cfg.herdrWorkspace ? { workspaceLabel: cfg.herdrWorkspace } : {}), ...deps.workerTiming, ...(cfg.workerStartMs ? { startTimeoutMs: cfg.workerStartMs } : {}) })
    : undefined

  // The person's own words, verbatim and in order: fresh workers rebuilt the plan from the original request and a skim
  // of the thread, and kept missing the later instructions that replaced it (operator, 2026-11-13).
  // Lane A's ask is a person's sentence, so the mint reads the same human speech `personWords` delivers, newest
  // last: a machine's comment and the router's own writing are not an authorization (agent-inbox#1566, AC15).
  const paidAsks = (ticket: Ticket): string[] => {
    const machine = new Set([cfg.githubSelf ?? cfg.self, ...(cfg.bots ?? [])])
    const ids = new Set([...(ticket.origin?.triggerIds ?? []), ...ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])])
    return [...ids].flatMap(id => {
      const trigger = repos.triggers.get(id)
      const author = String(trigger?.meta?.author ?? trigger?.actor?.id ?? '')
      if (!trigger?.human || !['issue', 'comment', 'review'].includes(String(trigger.meta?.via ?? 'comment')) || isListed(author, machine)) return []
      return [{ at: trigger.at, text: trigger.text }]
    }).sort((a, b) => a.at.localeCompare(b.at)).map(w => w.text)
  }

  // Lane A's mint, run once per assignment: the brief is rendered before the launch, and both read this answer.
  // The mint is the router's, because a worker that could mint its own grant could spend its own money; it is
  // keyed to the assignment, so a relaunch resumes the delegation it bought and a later worker inherits none.
  const paidMints = new Map<string, Mint>()
  const paidMintFor = (ticket: Ticket, assignment: Assignment): Mint | undefined => {
    const key = `${ticket.id}/${assignment.id}`
    const seen = paidMints.get(key)
    if (seen) return seen
    const thread = ticket.channels[0]?.thread ?? ticket.id
    const labels = paidGrantLabels(cfg)
    if (!labels.length || !cfg.allowDelegation) return undefined
    const mint = mintPaidGrant(paidLedger, {
      // The thread, not the internal id: a ticket accepted before its first poll keeps a hash the person cannot
      // read, and the id rewrite must not move the ask a grant is recorded against (agent-inbox#1450).
      ticket: thread, session: assignment.id, labels, asks: paidAsks(ticket),
      seatLogin: paidSeat.login, policy: paidPolicy(process.env), now: new Date().toISOString(),
      ...(process.env.PI_SUPERAGENT_PAID_GRANTS_PER_TICKET_DAY
        ? { perTicketDay: Number(process.env.PI_SUPERAGENT_PAID_GRANTS_PER_TICKET_DAY) } : {}),
    })
    // One entry per assignment, and the router runs for weeks: the last few hundred are what a brief and a
    // launch of the same assignment can both read, which is the whole reason the answer is kept.
    if (paidMints.size > 400) paidMints.delete(paidMints.keys().next().value as string)
    paidMints.set(key, mint)
    if (mint.ok) {
      log.line('info', mint.minted ? 'paid.grant' : 'paid.grant.resumed', {
        ticket: thread, grant: mint.grant.id, model: mint.grant.model, capUsd: mint.grant.capUsd,
      })
    } else log.line('warn', 'paid.grant.refused', { ticket: thread, reason: mint.reason })
    return mint
  }

  const personWords = (ticket: Ticket): string => {
    const machine = new Set([cfg.githubSelf ?? cfg.self, ...(cfg.bots ?? [])])
    // The request it was accepted from, then everything that reached it since.
    const ids = new Set([...(ticket.origin?.triggerIds ?? []), ...ticket.inputs.flatMap(input => input.kind === 'trigger' ? [input.triggerId] : [])])
    const said = [...ids].flatMap(id => {
      const trigger = repos.triggers.get(id)
      const author = String(trigger?.meta?.author ?? trigger?.actor?.id ?? '')
      if (!trigger?.human || !['issue', 'comment', 'review'].includes(String(trigger.meta?.via ?? 'comment')) || isListed(author, machine)) return []
      return [{ at: trigger.at, author, text: trigger.text.trim().slice(0, 2000) }]
    }).sort((a, b) => a.at.localeCompare(b.at))
    const kept: typeof said = []
    for (let i = said.length - 1, room = 12_000; i >= 0 && room >= said[i]!.text.length; room -= said[i]!.text.length, i--) kept.unshift(said[i]!)
    if (!kept.length) return ''
    return '\n\nWhat people have said on this ticket, word for word and oldest first. Where an instruction differs from an earlier one '
      + 'or from the original request, the newest wins:\n'
      + kept.map(w => `- ${w.at.slice(0, 16).replace('T', ' ')} UTC, ${w.author}: ${w.text.replace(/\s*\n\s*/g, ' ')}`).join('\n')
  }

  let diskCritical = false
  // Trim the previous worker's scratch as this one starts: 17 GB of it, left behind, filled the box (2026-11-28).
  const capScratchAtLaunch = async (dir: string): Promise<string> => {
    const scratch = join(dir, WORKER_TMP)
    const took = existsSync(scratch) ? await capScratch(scratch, scratchCapBytesOf(cfg), deps.sizeOf) : { removed: [], bytes: 0 }
    if (took.bytes) {
      log.line('info', 'scratch.capped', {
        workspace: dir, freedMb: Math.round(took.bytes / 1024 ** 2), names: took.removed.slice(0, 8),
        capGb: scratchCapBytesOf(cfg) / 1024 ** 3,
      })
    }
    return workerTmp(dir)
  }

  // One credential per target repository, and one probe of what it can do: measured 2026-12-01, five tickets on a
  // personal repository ran to completion and then stalled at a push the deployment already knew was refused.
  // A clone carries its owner's credential: without it a personal-repo push takes the gh login and the worker reports a patch for a person (agent-inbox#1506).
  const tokenRules = parseTokenMap(cfg.workerTokenMap)
  const credentialHelper = process.env.PI_SUPERAGENT_CREDENTIAL_HELPER?.trim()
    || join(process.env.HOME ?? '', '.pi/agent/scripts/git-credential-owner')
  const targetRepo = (ticket: Ticket): string | undefined => {
    const channel = ticket.channels[0]
    const repo = channel?.source === 'github' ? (channel.address as { repo?: string } | undefined)?.repo : undefined
    return repo ?? cfg.githubRepo
  }
  const probeAccess = pushAccessCache(ghPushProbe(cfg.ghBin))
  const modes = new Map<string, PullMode>()
  // The pair the preflight verified as pushable: the launch and the brief must hand over that pair, not the board's.
  const works = new Map<string, WorkCredential>()
  // The declaration is read off the row the poll already fetched, so it costs no second read (#1929).
  const declaredRepo = (ticket: Ticket): TargetRepo => {
    const number = Number((ticket.channels[0]?.address as { issue?: string } | undefined)?.issue ?? '')
    const row = Number.isInteger(number) && number > 0 ? openBoard.find(i => i.issue === number) : undefined
    return declaredTargetRepo({
      labels: row?.labels ?? [], labelDescriptions: row?.labelDescriptions ?? {},
      texts: [row?.title, row?.body, ticket.title, ticket.mandate?.scope],
    })
  }
  const targets = new Map<string, TargetRepo>()
  const preflight = async (ticket: Ticket): Promise<string | undefined> => {
    const board = targetRepo(ticket)
    if (cfg.blockedCommands?.includes('gh')) return undefined
    const target = declaredRepo(ticket)
    targets.set(ticket.id, target)
    const named = namedRepos([ticket.title, ticket.mandate?.scope]).filter(r => r !== board)
    // A declared repository outranks a name the preflight scraped out of prose, and only a covered repo moves a credential.
    const work = selectWorkCredential(board, target.repo ? [target.repo, ...named.filter(r => r !== target.repo?.toLowerCase())] : named,
      tokenRules, cfg.workerTokenFile)
    const access = await probeAccess(work.repo ?? '', work.file)
    const checked: PushAccess[] = [access]
    for (const candidate of named) {
      if (candidate.toLowerCase() === work.repo) continue
      const found = await probeAccess(candidate, selectTokenFile(candidate, tokenRules, cfg.workerTokenFile))
      if (found.verdict !== 'unreachable') checked.push(found)
    }
    const mode: PullMode | undefined = checked.every(c => c.push === true) ? 'pull-request'
      : checked.some(c => c.push === false) ? 'patch-and-receipt' : undefined
    if (mode) modes.set(ticket.id, mode)
    // A ticket-named credential moves only on GitHub's word that it can push; a read-only mapping stays patch-and-receipt.
    if (access.push === true) works.set(ticket.id, work)
    // `repo=` answers with the ticket's declaration, never the board's name: a fact-shaped wrong answer is what starved #1917.
    log.line('info', 'worker.preflight', {
      ticket: ticket.id, repo: target.repo ?? 'UNDECLARED',
      ...(target.by ? { declaredBy: target.by } : {}),
      ...(target.repo ? {} : { labels: target.labels, ...(target.rejected ? { rejected: target.rejected } : {}) }),
      board, mode: mode ?? 'unchanged',
      repos: checked.map(c => `${c.repo}:${c.verdict}`),
      credential: work.file ? work.file.split('/').pop() ?? null : null, detail: access.detail.slice(0, 200),
    })
    return preflightRefusal(work.repo, access)
  }

  const executor = new PiExecutor(engine, {
    launch: async ({ ticket, assignment, report }) => {
      const channel = ticket.channels[0]
      // A ticket with no workspace is the ticket's failure, with the command's own output as the summary.
      const tokenFile = works.get(ticket.id)?.file ?? selectTokenFile(targetRepo(ticket), tokenRules, cfg.workerTokenFile)
      const token = tokenFile ? workerToken(tokenFile, (event, fields) => log.line('warn', event, fields)) : undefined
      // The paid-model grants ride on the ticket's labels, read off the poll that listed the issue (#1566).
      const paidLabels = paidGrantLabels(cfg)
      const paidGrant = paidMintFor(ticket, assignment)
      const workspace = prepareWorkspace({
        root: cfg.worktreeRoot, ticketId: ticket.id, stateDir: cfg.dataDir,
        ...(cfg.prepare ? { prepare: cfg.prepare } : {}),
        ...(cfg.blockedCommands ? { blockedCommands: cfg.blockedCommands } : {}),
      })
      // In asks-only mode the watched repository is the ask board: cloning it put a checkout with no code in
      // it in front of every worker, and a ticket naming no repository then ran for a day in an empty directory.
      if (cfg.githubRepo && !cfg.prepare && !cfg.watchRepoIsAsks) await checkoutRepository(workspace, cfg.githubRepo, ticket.id, credentialHelper)
      if (herdrWorkers) {
        return herdrWorkers.launch({
          ticket, thread: channel?.thread ?? ticket.id, workspace: workspace.dir, report,
          env: {
            // The bot's token is the worker's `gh` identity (operator, 2026-11-10), named by its file: the worker
            // role reads it, because the arguments of `herdr tab create` are readable by every local user.
            ...(token && tokenFile ? { PI_SUPERAGENT_WORKER_TOKEN_FILE: tokenFile } : {}),
            ...(cfg.blockedCommands?.length ? { PI_SUPERAGENT_BLOCKED: cfg.blockedCommands.join(',') } : {}),
            ...(cfg.allowDelegation ? { PI_SUPERAGENT_ALLOW_DELEGATION: '1' } : {}),
            ...(paidLabels.length && cfg.allowDelegation ? {
              PI_SUPERAGENT_PAID_MODEL: '1',
              PI_SUPERAGENT_PAID_MODEL_GRANTS: paidLabels.join(','),
              PI_SUPERAGENT_TICKET: ticket.id,
              ...(cfg.paidModelLimitUsd ? { PI_SUPERAGENT_PAID_MODEL_LIMIT_USD: String(cfg.paidModelLimitUsd) } : {}),
            } : {}),
            // The lane's keys ride on the router's answer, not the worker's; the seat token stays in a file no
            // worker reads (G9). The grant id and its session key ride only with a minted grant.
            ...paidDeliver(),
            ...(paidGrant?.ok ? { PI_SUPERAGENT_PAID_GRANT: paidGrant.grant.id, PI_SUPERAGENT_WORKER_SESSION: assignment.id } : {}),
            // The board's repository, whose issues only the router closes: the worker role refuses a closing keyword for one.
            ...(cfg.githubRepo ? { PI_SUPERAGENT_HOME_REPO: cfg.githubRepo } : {}),
            // Set only when the ticket DECLARED a repo, so no tool can print the board's name as if the ticket said it (#1929).
            ...(targets.get(ticket.id)?.repo ? { PI_SUPERAGENT_TARGET_REPO: targets.get(ticket.id)!.repo } : {}),
            // The judge reads the ticket's own page, so it needs the number the router already knows. A
            // number scraped from the mandate text can belong to another ticket the mandate quotes.
            ...((channel?.address as { issue?: string } | undefined)?.issue && channel?.source === 'github'
              ? { PI_SUPERAGENT_ISSUE: (channel.address as { issue: string }).issue } : {}),
            ...(cfg.claimsFile ? { PI_SUPERAGENT_CLAIMS_FILE: cfg.claimsFile } : {}),
            // agent-inbox#2164: the fleet's green-command declaration, for a repo whose own `.project-doctor.json` carries none.
            ...(cfg.greenCommand ? { PI_SUPERAGENT_GREEN_COMMAND: cfg.greenCommand } : {}),
            // The merge surface (agent-inbox#1430): this ticket's work lands by merging a pull request, so a
            // `ready` report has to cite the merge as GitHub reads it — the test line, green checks at the head,
            // and the arming. The mode is the preflight's own answer (push allowed means it lands as a pull
            // request); a ticket that lands as a patch and a receipt has no merge to cite and gets no gate.
            ...(modes.get(ticket.id) === 'pull-request' ? { PI_SUPERAGENT_MERGE_SURFACE: 'true' } : {}),
            // The chain lock's keeper is this router's own store, and the worker opens it directly (agent-inbox#1315):
            // named by directory, never by a copy of the data — the file is the lock.
            PI_SUPERAGENT_STATE: cfg.dataDir,
            ...(limitBin ? { PATH: `${limitBin}:${process.env.PATH ?? ''}` } : {}),
            // Scratch on the big disk, swept with the ticket: /tmp here is a 512 MB tmpfs that workers filled (2026-11-18).
            TMPDIR: await capScratchAtLaunch(workspace.dir),
          },
        })
      }
      // In-process workers: only tests come this way, since configFrom always chooses herdr.
      const sdk = deps.sdk ?? await loadSdk(cfg)
      // The guard rides in as an inline extension because pi enforces policy at its tool_call hook; the
      // `toolGuard` option this used to pass does not exist, so pi ignored it and workers had every tool.
      const resourceLoader = new sdk.DefaultResourceLoader({
        cwd: workspace.dir, agentDir: sdk.getAgentDir(),
        extensionFactories: [guardExtension({
          blocked: cfg.blockedCommands ?? [], workspace: workspace.dir, allowDelegation: cfg.allowDelegation ?? false,
        })],
      })
      await resourceLoader.reload()
      const { session } = await sdk.createAgentSession({
        cwd: workspace.dir,
        sessionManager: sdk.SessionManager.inMemory(workspace.dir),
        customTools: [reportTool(report, {
          // agent-inbox#2079: the spend gate reads the deployment's own envelope — this dir's paid ledger and the configured cap.
          spendEnvelope: () => readSpendEnvelope(cfg.dataDir, spendCapOf(cfg.paidModelLimitUsd), new Date().toISOString()),
        }), chainRebaseLockTool(stack, {
          thread: channel?.thread ?? ticket.id,
          holder: `the worker on ${channel?.thread ?? ticket.id}`,
          ...(cfg.githubRepo ? { repo: cfg.githubRepo } : {}),
        })],
        resourceLoader,
      })
      const view = openWorkerView({ dir: join(cfg.dataDir, 'workers'), log }, {
        ticketId: ticket.id, thread: channel?.thread ?? ticket.id, title: ticket.title, sessionId: session.sessionId, workspace: workspace.dir,
      })
      const unwatch = session.subscribe(event => view.event(event as { type: string } & Record<string, unknown>))
      log.line('info', 'worker.opened', { ticket: ticket.id, session: session.sessionId, workspace: workspace.dir, watch: view.path })
      return {
        sessionId: session.sessionId,
        workspace: workspace.dir,
        watch: view.path,
        // pi refuses a prompt mid-turn unless it is told to steer or queue it.
        prompt: (body: string, mode: 'steer' | 'followUp') => {
          session.prompt(body, { streamingBehavior: mode }).catch((error: unknown) =>
            log.line('error', 'worker.prompt_failed', { ticket: ticket.id, mode, error: String(error).slice(0, 200) }))
        },
        subscribe: (listener) => session.subscribe(event => {
          if (event.type === 'agent_start') listener({ type: 'turnStarted' })
          else if (event.type === 'agent_settled') listener({ type: 'settled' })
          else if (event.type === 'turn') {
            const reasoning = (event as { reasoning?: unknown }).reasoning
            listener({ type: 'turn', effects: (event as { effects?: unknown }).effects === true,
              ...(typeof reasoning === 'string' ? { reasoning: reasoning.slice(0, 4000) } : {}) })
          }
          else listener({ type: 'activity' })
        }),
        abort: () => session.abort(),
        dispose: () => { unwatch(); view.close('stopped'); session.dispose() },
      }
    },
  }, {
    worktreeFor: ticket => `${cfg.worktreeRoot}/${ticket.id}`,
    preflight,
    briefFor: (ticket, assignment) => {
      const left = notesLeft()[ticket.id]
      // The paid grant the board gave this ticket, in the worker's own brief: a cap it cannot read is a cap it
      // breaks, and the sentence it may send is the one line the worker must not compose for itself (AC9, AC15).
      const paidBriefFor = (t: typeof ticket): string => {
        const labels = paidGrantLabels(cfg)
        const ceiling = labels.length && cfg.allowDelegation ? paidBrief(parsePaidModelLabels(labels), cfg.paidModelLimitUsd) : ''
        const mint = paidMintFor(t, assignment)
        return [ceiling, mint ? mintBrief(mint) : ''].filter(Boolean).join('\n')
      }
      const words = personWords(ticket) + (left
        ? `\n\nNotes the last worker on this ticket left for whoever continues it (private, never posted):\n${left.notes}` : '')
      // A worker started after a failed attempt shares that attempt's workspace, and must look before redoing it.
      const before = ticket.assignments.filter(a => a.report?.state === 'failed').at(-1)?.report
      const brief = briefFor(ticket, `${cfg.worktreeRoot}/${ticket.id}`) + (before
        ? `\nA previous worker on this ticket stopped (${before.summary}); anything it changed is still in the workspace, so check it before starting over.`
        : '')
        + (limits && limitBin ? `\n${limitsBrief(limits, grouped ? group : undefined)}` : '')
        + (paidBriefFor(ticket) ? `\n${paidBriefFor(ticket)}` : '')
      const address = ticket.channels[0]?.source === 'github' ? ticket.channels[0].address as { issue?: string; repo?: string } : undefined
      const issue = address?.issue
      const repo = address?.repo ?? cfg.githubRepo
      // Without gh the worker cannot open a pull request, so it is not asked to. Without a token of its own it
      // cannot push either, and the old brief sent it to try: measured, gh answers "please run gh auth login".
      // With a token that reads the repository but cannot push to it, the preflight's mode says so at the start.
      const pulls = cfg.blockedCommands?.includes('gh') ? ''
        : !(works.get(ticket.id)?.file ?? selectTokenFile(repo, tokenRules, cfg.workerTokenFile)) ? `\n${pullBrief(undefined, false)}`
        : `\n${pullBrief(issue && repo ? `${repo}#${issue}` : undefined,
          modes.get(ticket.id) ?? (cfg.workerTokenFile ? 'pull-request' : false))}`
        // Only the credential that can write the code repository delivers a pull request, so the brief names it.
        + (works.get(ticket.id)?.fromTicket && works.get(ticket.id)?.repo && works.get(ticket.id)?.file
          ? `\n${pushCredentialBrief(works.get(ticket.id)!.repo!, works.get(ticket.id)!.file!)}` : '')
      // The mandate scope, the title, the person's words, the last worker's notes and its failure summary all
      // ride out here, so the whole rendered brief is armored in one place: idempotent, so the engine's own
      // prose (which carries no control tokens) passes through untouched (agent-inbox#1085).
      const target = targets.get(ticket.id) ?? declaredRepo(ticket)
      const full = (head: string): string => escapeControlTokens(head + pulls + words)
      if (!issue || !repo) return full(`${brief}\n${targetRepoBrief(target)}`)
      // A comment the worker posts itself carries no reply footer, so the router would read it as the
      // operator asking again on this thread.
      const clone = cfg.watchRepoIsAsks
        ? 'Your workspace holds no checkout of code: the watched repository carries asks, not the repository this '
          + 'request changes. Clone the repository the request names into your workspace before you change anything, '
          + 'and if it names none, report blocked and say what you need. '
        : ''
      return full(`${brief}\nThe request is GitHub issue ${repo}#${issue}: read it with \`gh issue view ${issue} --repo ${repo} --comments\`. `
        + clone + 'Do not comment on the issue yourself; ticket_report is how your result reaches it.'
        + `\n\n${targetRepoBrief(target, repo)}`)
    },
    renderInput,
    reported,
    follow,
    reportDropped: fields => log.line('warn', 'worker.report_dropped', fields),
    stillWanted: (ticket, assignment) => {
      const fresh = repos.tickets.get(ticket.id)
      const latest = fresh?.assignments.at(-1)
      if (fresh && !fresh.ended && latest?.id === assignment.id && latest.state !== 'ended') return fresh
      log.line('info', 'worker.launch_skipped', { ticket: ticket.id, assignment: assignment.id,
        why: !fresh || fresh.ended ? 'ticket ended' : latest?.id === assignment.id ? 'assignment ended' : 'assignment replaced' })
      return undefined
    },
    ...(cfg.maxConcurrent ? { maxConcurrent: cfg.maxConcurrent } : {}),
    launchBlocked: () => diskCritical,
    networkChildOf: deps.networkChildOf ?? networkChildOfWorker,
    laneWon: (ticket, _assignment, lane) => {
      const key = ticket.channels[0]?.thread ?? ''
      const wonSlot = wonSlotReason((repos.tickets.open().find(t => t.id === ticket.id)?.undelivered.length ?? 0) > 0)
      repos.kv.set(WON_SLOT_KEY, { ...(repos.kv.get<Record<string, string>>(WON_SLOT_KEY) ?? {}), [key]: wonSlot })
      log.line('info', 'launch.granted', { ticket: ticket.id, thread: key, lane, wonSlot })
    },
  })
  executorRef = executor

  const ackRefusals = new Map<string, number>()
  const barRefusals = new Map<string, number>()
  /** The judge's reason is its own prose; the router's overrules replace it with a coded Reason. Both log as text. */
  const reasonLine = (reason: string | Reason | undefined): string => (typeof reason === 'string' ? reason : reason ? reasonText(reason) : '').slice(0, 300)
  const decideTool: RegisteredTool = {
    name: 'ticket_decide', label: 'Judge a candidate',
    description: 'Answer one eval the engine delivered: accept (title, scope, bar, reason, acknowledgement), ignore, stop (ticketId), '
      + 'or unavailable. The acknowledgement is the first post on the person\'s issue and is refused unless it renders in blocks. '
      + 'The bar is the acceptance its worker is judged against; an accept that yields none is refused.',
    parameters: DECIDE_SCHEMA,
    execute: (_id, args) => {
      const a = args as unknown as { evalId: string; kind: AssessmentOutcome['kind'] } & Record<string, string>
      // One open ticket per thread: its messages belong to its worker. The judge once accepted a second
      // ticket on a thread whose first ticket was right there in its prompt.
      const thread = assessor.threadOf(a.evalId)
      // The answer can name a copy of the card whose eval was released; its text feeds the gates, the engine decides (#257).
      const candidate = assessor.candidateOf(a.evalId) ?? assessor.supersededOf(a.evalId)
      const owner = a.kind === 'accept' && thread
        ? repos.tickets.open().find(t => t.channels.some(c => `${c.source}:${c.thread}` === thread))
        : undefined
      if (owner) {
        const isReeval = candidate?.triggers.some(t => t.meta?.reeval === true) === true
        const latest = owner.assignments.at(-1)
        const workerLive = liveTickets().has(owner.id)
        const parked = latest?.state === 'ended' && latest.endedReason === 'released' && !workerLive
        if (isReeval && parked) {
          let retryable = true
          freshness.gate(owner, () => {
            engine.note(owner.id, `Judge reevaluation resumed this parked ticket: ${(a.reason ?? a.note ?? 'work can proceed now').slice(0, 600)}`)
            try { engine.retryTicket(owner.id) }
            catch (error) {
              retryable = false
              log.line('warn', 'eval.reeval_resume_refused', { eval: a.evalId, thread, ticket: owner.id, error: String(error).slice(0, 200) })
              assessor.decide(a.evalId, { kind: 'ignore', reason: { code: 'routed', values: { ticket: owner.id } } })
              ackRefusals.delete(a.evalId)
            }
          })
          if (!retryable) return text(`ignored: ${owner.id} is not retryable`)
          log.line('info', 'eval.reeval_resumed', { eval: a.evalId, thread, ticket: owner.id, reason: reasonLine(a.reason) })
          assessor.decide(a.evalId, { kind: 'ignore', reason: { code: 'routed', values: { ticket: owner.id } } })
          ackRefusals.delete(a.evalId)
          return text(`resumed ${owner.id}`)
        }
        log.line('warn', 'eval.accept_overruled', { eval: a.evalId, thread, ticket: owner.id, worker: workerLive })
        a.kind = 'ignore' as AssessmentOutcome['kind']
        a.reason = ownerOnThread(owner.id, workerLive) as unknown as string
      }
      // Keep the Markdown wall check, not the wording formula that made writers discard useful context.
      if (a.kind === 'accept' && a.acknowledgement) {
        const problems = runOnProblems(a.acknowledgement)
        if (problems.length) {
          const tries = (ackRefusals.get(a.evalId) ?? 0) + 1
          if (tries <= MAX_ACK_REFUSALS) {
            ackRefusals.set(a.evalId, tries)
            log.line('warn', 'ack.refused', { eval: a.evalId, tries, problems: problems.join('; ').slice(0, 300) })
            return text(ACK_REFUSED(problems))
          }
          a.acknowledgement = fallbackAcknowledgement(a.title ?? '')
          ackRefusals.delete(a.evalId)
          log.line('warn', 'ack.replaced', { eval: a.evalId, title: (a.title ?? '').slice(0, 120) })
        }
      }
      // A mandate with no pass bar launches a worker that cannot be shown done. The engine derives the mandate's
      // bar from the ask's text; this is the judge's chance to state it, then the asker's notice (agent-inbox#1313).
      if (a.kind === 'accept' && !(a.bar ?? '').trim() && !passBar(askText(candidate))) {
        const tries = (barRefusals.get(a.evalId) ?? 0) + 1
        if (tries <= MAX_BAR_REFUSALS) {
          barRefusals.set(a.evalId, tries)
          log.line('warn', 'accept.bar_refused', { eval: a.evalId, tries })
          return text(BAR_REFUSED)
        }
        barRefusals.delete(a.evalId)
        // Park it where the person will see it: the refusal is the Decision, this is the word on their issue.
        const asker = candidate?.triggers.find(item => item.human && !!item.channel)
        if (asker) {
          try { engine.reply({ purpose: 'answer', triggerId: asker.id, text: NO_BAR_NOTICE }) }
          catch (error) { log.line('warn', 'accept.bar_notice_failed', { eval: a.evalId, error: String(error).slice(0, 200) }) }
        }
        log.line('warn', 'accept.no_pass_bar', { eval: a.evalId, thread: assessor.threadOf(a.evalId) ?? '' })
        assessor.decide(a.evalId, { kind: 'unavailable', reason: { code: 'noPassBar' } })
        return text(BAR_PARKED)
      }
      assessor.decide(a.evalId, a as unknown as AssessmentOutcome)
      ackRefusals.delete(a.evalId)
      log.line('info', 'eval.decided', { eval: a.evalId, kind: a.kind, reason: reasonLine(a.reason) })
      return text(`decided ${a.kind}`)
    },
  }
  void openTheJudge()

  // Core asks the assessor only when an eval starts, and never expires one whose candidate was not
  // delivered: an eval in flight when the last process died waits forever unless this one asks again.
  const now = new Date().toISOString()
  let reasked = 0
  for (const thread of repos.threads.active()) {
    const evaluation = thread.evaluating
    if (!evaluation || (evaluation.delivered && evaluation.deadline <= now)) continue
    const candidate = engine.candidate(evaluation.primary ?? evaluation.triggerIds[0] ?? '')
    if (candidate) { assessor.request(candidate); reasked += 1 }
  }
  log.line('info', 'evals.reasked', { count: reasked })

  const tools: RegisteredTool[] = [
    decideTool,
    {
      name: 'tickets_open', label: 'List open tickets',
      description: 'Every open ticket with its state and what it waits for.',
      parameters: STR,
      execute: () => text(repos.tickets.open().map(t => ({
        id: t.id, title: t.title, thread: t.channels[0]?.thread,
        assignment: t.assignments.at(-1)?.state ?? 'queued',
        waiting: t.attention ? (t.attention as { question?: string }).question ?? 'a person' : null,
      }))),
    },
    {
      name: 'ticket_show', label: 'Show one ticket',
      description: 'One ticket as history: its triggers, decision, assignments and reports.',
      parameters: { type: 'object', properties: { ticketId: { type: 'string' } }, required: ['ticketId'] },
      execute: (_id, args) => {
        const t = repos.tickets.get((args as unknown as { ticketId: string }).ticketId)
        return text(t ?? 'no such ticket')
      },
    },
    {
      name: 'tickets_ready_front', label: 'Ready front of the graph',
      description: 'One read over the parent/child graph: every linked ticket, its wave, the tickets that block it, and which can go now.',
      parameters: STR,
      execute: () => text(engine.readyFront()),
    },
    {
      name: 'ticket_link', label: 'State parentage or landing order',
      description: 'Record real parentage and order between tickets: {kind:"parent",from:<parentId>,to:<childId>}; '
        + '{kind:"blocks",from:<blockerId>,to:<blockedId>} so the second lands after the first; {kind:"unblock",...} drops a block. '
        + 'Refused on a self-link, a child with a parent already, and any link closing a cycle. A link wakes nothing: it says '
        + 'where work sits, not who works on it.',
      parameters: {
        type: 'object',
        properties: { kind: { type: 'string', enum: ['parent', 'blocks', 'unblock'] }, from: { type: 'string' }, to: { type: 'string' } },
        required: ['kind', 'from', 'to'],
      },
      execute: (_id, args) => {
        const a = args as unknown as { kind: 'parent' | 'blocks' | 'unblock'; from: string; to: string }
        try {
          if (a.kind === 'parent') return text(engine.linkChild(a.from, a.to))
          if (a.kind === 'blocks') return text(engine.blockWork(a.from, a.to))
          return text(engine.unblockWork(a.from, a.to) ? `unblocked ${a.to}` : `no block from ${a.from} on ${a.to} to drop`)
        } catch (error) {
          return text(error instanceof UserError ? `refused: ${error.message}` : String(error))
        }
      },
    },
    {
      name: 'stack_locks', label: 'Chain rebase locks',
      description: 'Every stacked chain the router has seen: who holds its rebase lock, how long, and which link is stacked on which. '
        + 'Read-only; a lock goes stale 20 minutes after its last word, so a chain is never stranded by a dead worker.',
      parameters: STR,
      execute: () => {
        const now = deps.now ? Date.parse(deps.now()) : Date.now()
        const links = repos.kv.get<Record<string, { key: string; thread: string; branch: string; chain: string; basePr?: number; pr?: number }>>(LINKS_KEY) ?? {}
        return text({
          locks: Object.values(stack.locks).map(l => ({ chain: l.chain, holder: l.holder, branch: l.branch, thread: l.thread,
            heldMinutes: Math.round((now - Date.parse(l.at)) / 60_000), quietMinutes: Math.round((now - Date.parse(l.touchedAt)) / 60_000) })),
          links: Object.values(links).map(l => ({ chain: l.chain, thread: l.thread, branch: l.branch, pr: l.pr ?? null, basePr: l.basePr ?? null })),
        })
      },
    },
    {
      name: 'engine_tick', label: 'Run one pass now',
      description: 'Poll GitHub, judge what is due, start queued work, and post receipts.',
      parameters: STR,
      execute: async () => { await tickNow(); return text(paused ? 'paused: tick skipped' : 'tick done') },
    },
    {
      name: 'engine_pause', label: 'Pause or resume processing',
      description: 'Pause stops new work; running workers keep going. Resume with false.',
      parameters: { type: 'object', properties: { paused: { type: 'boolean' } }, required: ['paused'] },
      execute: (_id, args) => { paused = Boolean((args as unknown as { paused: boolean }).paused); return text(`paused=${paused}`) },
    },
  ]
  for (const tool of tools) pi.registerTool(tool)

  let sweeps = 0
  // Removed on stop: every /reload builds a router, and each one used to leave its two listeners behind.
  const onUncaught = (error: unknown): void => log.line('error', 'uncaught', { error: String(error).slice(0, 300) })
  const onRejection = (error: unknown): void => log.line('error', 'unhandled_rejection', { error: String(error).slice(0, 300) })
  process.on('uncaughtException', onUncaught)
  process.on('unhandledRejection', onRejection)

  /**
   * One pass of the loop. `mine` is the generation that owns the cadence guard: a pass the beat abandoned keeps
   * running, and a pass that no longer owns the guard must not describe the loop (see the closing block).
   */
  async function tick(mine: number): Promise<void> {
    if (paused) return
    const started = Date.now()
    const gapMs = started - lastTickEnd
    // Only the pass holding the guard names the stage the loop is parked in; a superseded pass reaching its next
    // await would move the label out from under the stall report that is describing it.
    const enter = (name: string): void => { if (mine === generation) enterStage(name) }
    const callsAtStart = ghCalls
    let pollMs = 0
    let reconcileMs = 0
    let evaluateMs = 0
    let drainMs = 0
    let drain = { settled: true, pending: 0 }
    let pulls: ReconcileReport = { due: 0, read: 0, deferred: 0, atOnce: 0 }
    // The startup sweep, the takeover of surviving workers, and the orphan retire all live behind this one
    // await, and every pass waits on it: named as a stage so a router that never gets past it says so (#303).
    enter('recovery')
    await recovered
    // A ticket that finished closes its issue at the top of a pass, after the pass that queued the close has
    // flushed its receipt: the person reads the words on the issue before the door closes (see flushCloses).
    // It posts to GitHub, so it is a named stage: a pass parked here says so instead of looking idle (#303).
    enter('closes')
    await closer.flush()
    let triggers: Trigger[] = []
    if (github) {
      // Read here, once, for the grants this pass's poll is about to ask for: the re-grant lane asks per open issue.
      judgeQueued = judgeBacklog(repos.threads.active(), judgeQueue.length)
      const pollAt = Date.now()
      enter('poll')
      // A failing poll is not a quiet tick: a router that cannot hear GitHub looks healthy forever, so three
      // failures in a row go into health.json, where `superagent status` turns them into exit code 4: an alarm
      // for a person, not a restart, because restarting the router does not bring the source back.
      try {
        triggers = await github.poll()
      } catch (error) {
        pollFailures += 1
        log.line('error', 'github.poll_failed', { error: String(error).slice(0, 200), failures: pollFailures, ms: Date.now() - pollAt, gh: ghCalls - callsAtStart })
        if (pollFailures >= 3) {
          sourceHealth = { state: 'error', detail: `github polls failing (${pollFailures}): ${String(error).slice(0, 160)}` }
          publishHealth(tickHealth('error', { detail: sourceHealth.detail }))
        }
        return
      }
      if (pollFailures) { pollFailures = 0; sourceHealth = null; publishHealth() }
      pollMs = Date.now() - pollAt
    }
    for (const trigger of triggers) engine.receive(trigger)
    fireWakes()
    // One worker per thread: the sweep runs after intake so it sees the ticket the poll just opened, and it
    // stops the younger duplicate, which releases its agent, its tab and its slot like any other stop.
    // A running assignment with no worker is the one state every worker-walking sweep cannot see, so it gets its
    // own sweep, on the same 15-minute window as the quiet rule: long enough that a launch in flight is never
    // swept, short enough that a corpse holds a slot for minutes, not hours.
    for (const id of stalledTickets(repos.tickets.open(), executor.workers(), Date.now(), 15 * 60_000)) {
      const a = repos.tickets.get(id)?.assignments.at(-1)
      if (!a) continue
      log.line('warn', 'assignment.stalled', { ticket: id, assignment: a.id, state: a.state, startedAt: a.startedAt })
      releaseIfWaiting(id, a.id, 'stale')
    }
    for (const id of duplicateLiveTickets(repos.tickets.open(), executor.workers())) {
      log.line('warn', 'ticket.duplicate_swept', { ticket: id })
      try { engine.stopTicket(id, 'duplicate live ticket on the same thread; the older ticket keeps the job', 'duplicate') } catch {
        // A ticket that refuses to stop (already ended between the scan and here) is the outcome we wanted.
      }
    }
    const reconcileAt = Date.now()
    enter('follows')
    await followConversations()
    // The question has to be read before the end, which clears it: the closing note is the thread's last word.
    const asked = new Map(repos.tickets.open().filter(t => t.attention).map(t => [t.id, t.attention?.question]))
    for (const id of engine.closeAnsweredAsks(deps.now?.())) {
      pullEnded(id, asked.get(id))
      refreshTracker(id)
      log.line('info', 'ticket.ask_moot', { ticket: id, outcome: repos.tickets.get(id)?.ended?.outcome })
    }
    enter('reconcile')
    try {
      pulls = await follower.reconcile(repos.tickets.open())
    } catch (error) {
      // The rest of the pass still runs: judgements, launches and replies must not wait on one pull request.
      log.line('error', 'pull.reconcile_failed', { error: String(error).slice(0, 200) })
    }
    reconcileMs = Date.now() - reconcileAt
    for (const open of repos.tickets.open()) if ((open.follows?.length ?? 0) > 1) void tracker.refresh(open)
    // The conversation a ticket lives in can end on GitHub: a merge closes the issue it names, and
    // closing without merging is a person saying no. Either way the ticket stops and says so, unless it
    // follows its own pull request, whose close ends it (above).
    const openThreads = github?.openThreads()
    enter('conversations')
    if (openThreads) {
      // One closed conversation says it ONCE. A thread can carry more than one ticket — a re-dispatch leaves the
      // first row bound to the same issue — and this notice was keyed per ticket, so measured 2026-11-09 the board
      // read "Stopped: this conversation closed on GitHub" twice within 46 ms and a third time 30 s later: three
      // sentences for one fact. Every ticket is still stopped; only the speech is keyed by the thread, which is the
      // thing that closed. A router post is speech on a thread, and speech is what recruits a session (#309).
      const closedSaid = repos.kv.get<Record<string, string>>(CLOSED_NOTICE_KEY) ?? {}
      const saidAt = deps.now ? deps.now() : new Date().toISOString()
      let closedSpoke = false
      for (const ticket of repos.tickets.open()) {
        const channel = ticket.channels[0]
        if (!channel || channel.source !== 'github' || !channel.thread.startsWith('#')) continue
        if (openThreads.has(channel.thread)) {
          // Open again, so its next close is a new fact: drop the mark, rather than let a 30-day window be the
          // reason a reopened issue that closes a second time is silent about it.
          if (closedSaid[channel.thread]) { delete closedSaid[channel.thread]; closedSpoke = true }
          continue
        }
        // A merge closes the issue it names: the ticket ends with its pull request once the work finishes, not as a stop.
        if (ticket.follows?.some(f => f.own && f.closed)) continue
        // Absence from the open list is the hint; GitHub's answer on this issue is the fact. Measured
        // 2026-11-09: a thread missing from the list stopped a live ticket whose issue was open all along, and
        // the stopped ticket then took no comment, so a person's reply reached nothing.
        const state = github?.issueState ? await github.issueState(Number(channel.thread.slice(1))) : 'closed'
        if (state !== 'closed') {
          if (state === 'unknown') log.line('warn', 'conversation.state_unknown', { ticket: ticket.id, thread: channel.thread })
          continue
        }
        try {
          engine.stopTicket(ticket.id, 'the conversation closed on GitHub', 'conversation')
          const said = Boolean(closedSaid[channel.thread])
          if (!said) {
            closedSaid[channel.thread] = saidAt
            closedSpoke = true
            outbox.send({
              // The outbox is idempotent by id, and a reopened conversation resumes the SAME ticket, so an id keyed
              // by the ticket would make the second close of a thread undeliverable. The pass's stamp is the event.
              id: `closed:${channel.thread}:${saidAt}`,
              channel,
              kind: 'notice', ticketId: ticket.id,
              text: 'Stopped: this conversation closed on GitHub. Reopen it, or comment on it, and the work resumes.',
            })
          }
          log.line('info', 'ticket.conversation_closed', { ticket: ticket.id, thread: channel.thread, said })
        } catch {
          // A stop raced with this poll; the ticket is already ended, which is the same outcome.
        }
      }
      if (closedSpoke) {
        repos.kv.set(CLOSED_NOTICE_KEY, Object.fromEntries(Object.entries(closedSaid)
          .filter(([, when]) => Date.parse(when) > Date.parse(saidAt) - 30 * 86_400_000)))
      }
    }
    // evaluateDue runs on every pass: it is the only thing that expires a stuck eval, and gating it once left
    // 54 stale judgements in flight forever. The judge's load is bounded by the assessor, one question at a time.
    sweeps += 1
    // Before `evaluateDue`, so the sweep's trigger is judged in this pass: queued behind it, it waits a whole tick.
    enter('sweep')
    readySweep()
    enter('evaluate')
    const evaluateAt = Date.now()
    engine.evaluateDue()
    evaluateMs = Date.now() - evaluateAt
    enter('launch')
    for (const ticket of repos.tickets.open()) {
      const assignment = ticket.assignments.at(-1)
      if (assignment && assignment.state === 'pending') {
        if (!(await staleDispatch(ticket, 'poll'))) executor.start(ticket, assignment)
      }
      // The answer to a released worker is the request that starts the next one (formal/Ticket.tla R2): wake
      // appends the fresh Assignment and the resumed marker, and the next poll launches it.
      else if (assignment && assignment.state === 'ended' && assignment.endedReason === 'released'
        && ticket.undelivered.length && !executor.workers().some(w => w.ticketId === ticket.id)) {
        // Asked and not answered, delivered and not moved: the ask is still what the last receipt said it was, so
        // this pass does not wake it, and the Inputs wait where they are.
        if (!(await staleDispatch(ticket, 'wake'))) engine.wake(ticket.id)
      }
    }
    // The other half of the conversation door. Intake attaches a person's message to a ticket the router stopped
    // because its conversation closed, and `wake` starts a worker on it — but the loop above visits open tickets
    // only, so the attachment had no partner: measured 2026-11-10, #350's reply at 00:21:59 became an Input on a
    // ticket that nothing visited, and the ask died there with the label that spent it. `wake` holds the guard.
    for (const stopped of repos.tickets.active()) {
      if (stopped.ended?.kind !== 'conversation' || !stopped.undelivered.length) continue
      if (executor.workers().some(w => w.ticketId === stopped.id)) continue
      engine.wake(stopped.id)
    }
    // A turn silent while the worker's own tree sits on an `ssh` is blocked on a connection whose far side will
    // never answer, not work: agent-inbox#1688 measured one `ssh` alive 3 h 32 m after its command answered.
    const stalled = new Map(executor.blockedOnChild(cfg.workerStallMinutes ?? cfg.workerQuietMinutes ?? 15,
      cfg.workerStallReportMinutes ?? 60).map(s => [s.ticketId, s]))
    for (const [ticketId, run] of stalled) {
      log.line('info', 'worker.stalled', {
        ticket: ticketId, session: run.sessionId, child: run.child.comm, command: run.child.command,
        childPid: run.child.pid, childAgeSeconds: run.child.ageSeconds,
        quietSeconds: run.quietSeconds, stallReports: run.stallReports, said: run.due,
      })
      const assignment = latestAssignmentOf(ticketId)
      if (!assignment || !run.due) continue
      engine.report(ticketId, {
        state: 'blocked',
        summary: `the worker has been inside \`${run.child.command}\` for ${ageOf(run.child.ageSeconds)} with no output from it`,
        question: 'reply here, or stop it on the panel; the work it launched on the far side is unaffected',
      } as never)
      sayOnThread(ticketId, `stall:${assignment.id}:${run.stallReports}`,
        `Blocked: this ticket's worker has been inside \`${run.child.command}\` for ${ageOf(run.child.ageSeconds)} `
        + 'with no output. A connection in that state has usually printed its result already and is holding a '
        + 'pipe the far side will never close, so the command it launched runs on untouched. '
        + 'Nothing is stopped: its session, tab and workspace are kept, and a report it files later still lands. '
        + 'Reply here to steer it. On the panel, retry starts a fresh worker on the same workspace; stop ends the ticket for good.')
    }
    // Quiet for 15 minutes: a question on the panel AND on the thread, and the worker stays bound. Silence is a long
    // command as often as a hang, and a released worker's late report is never read (2026-11-11: 6 of 10 traced
    // releases lost one, 4 `ready`). It reached the panel only until 2026-12-09: pi-superagent#234.
    for (const quiet of executor.quiet(cfg.workerQuietMinutes ?? 15)) {
      const assignment = latestAssignmentOf(quiet.ticketId)
      if (!assignment) continue
      // `quiet()` has already spent this silent stretch, so skipping here is what stops a second comment.
      if (stalled.has(quiet.ticketId)) continue
      const summary = `the worker sent no event for ${Math.round(quiet.quietSeconds / 60)} minutes in ${quiet.workspace}`
      engine.report(quiet.ticketId, {
        state: 'blocked', summary,
        question: 'steer it, stop it, or accept the work it has done',
      } as never)
      sayOnThread(quiet.ticketId, `quiet:${assignment.id}:${createHash('sha1').update(summary).digest('hex').slice(0, 12)}`,
        `Quiet: this ticket's worker has sent no event for ${Math.round(quiet.quietSeconds / 60)} minutes in ${quiet.workspace}. `
        + 'Nothing is stopped: its session, tab and workspace are kept, and a report it files later still lands. '
        + 'Reply here to steer it. On the panel, retry starts a fresh worker on the same workspace; stop ends the ticket for good.')
    }
    // The operator's deadline, not the router's: report and let a person decide. A worker mid-legitimate
    // work must never be terminated by a clock the router owns, so this speaks and does not kill. It speaks for a
    // leased run too, and again every repeat window: the lease frees the lane by clearing `busy`, and a once-per-run
    // report keyed on `busy` is the blind spot pi-superagent#234 was filed for.
    for (const late of executor.overdue(cfg.workerDeadlineHours ?? 6, cfg.workerDeadlineRepeatMinutes ?? 60)) {
      const assignment = latestAssignmentOf(late.ticketId)
      if (!assignment) continue
      // The blocked rule speaks for this run, and the deadline resumes the moment its child goes away.
      if (stalled.has(late.ticketId)) continue
      engine.report(late.ticketId, {
        state: 'blocked',
        summary: `the worker has run ${Math.round(late.ageSeconds / 3600)} hours in ${late.workspace} without finishing`,
        question: 'accept the work, steer it, or stop it on the panel',
      } as never)
      sayOnThread(late.ticketId, `deadline:${assignment.id}:${late.deadlineReports}`,
        `Overdue: this ticket's worker has run ${Math.round(late.ageSeconds / 3600)} hours in ${late.workspace} without finishing`
        + (late.leased ? ', and its slot has been leased to the queue' : '') + '. '
        + 'Nothing is stopped: this deadline speaks and never kills, and it repeats every '
        + `${cfg.workerDeadlineRepeatMinutes ?? 60} minutes while the worker runs. `
        + 'Reply here to steer it. On the panel, retry starts a fresh worker on the same workspace; stop ends the ticket for good.')
    }
    // Idle slot reclamation (agent-inbox#1085): a parked worker quiet past the threshold is not work in
    // progress. Measured 2026-11-28: one sat `busy: false` for 58 minutes while 20 asks starved, and a
    // person's `stop-ticket` freed two launches within 40 s — the slot was real and held by nothing.
    // Releasing keeps the worktree and the ticket; the released assignment is the resume path (a message
    // on the thread wakes a fresh worker into the same workspace), and the panel's `running` drops at once.
    for (const idle of executor.idleParked(cfg.workerIdleParkMinutes ?? WORKER_IDLE_PARK_DEFAULT_MINUTES)) {
      const parked = repos.tickets.get(idle.ticketId)
      const assignment = parked?.assignments.at(-1)
      if (!parked || !assignment) continue
      releaseIfWaiting(idle.ticketId, assignment.id, 'idle')
      log.line('info', 'worker.idle_parked', { ticket: idle.ticketId, assignment: assignment.id,
        quietSeconds: idle.quietSeconds, thresholdMinutes: cfg.workerIdleParkMinutes ?? WORKER_IDLE_PARK_DEFAULT_MINUTES })
      const channel = parked.channels[0]
      if (channel) outbox.send({ id: `idle:${assignment.id}`, channel, kind: 'notice', ticketId: idle.ticketId,
        text: `Parked: this ticket's worker ran dry — ${Math.round(idle.quietSeconds / 60)} minutes with no turn. `
          + 'Its slot is released to the queue and its tab closed; the workspace and every change in it are kept. '
          + 'Comment here to start a fresh worker on the same workspace.' })
    }
    // The swamp guard (agent-inbox#1085): turns that write, test, commit and open nothing are reasoning
    // eating a slot. Measured the same day: 17 h, 60 assistant turns, no artifact — hand-built tokenizer
    // fixtures the mandate never asked for. Stop once, quote the last reasoning block, let a person redirect;
    // the worktree is preserved by the release, and the streak flag makes this fire exactly once per streak.
    for (const spin of executor.spinning(cfg.workerSpinTurns ?? WORKER_SPIN_DEFAULT_TURNS)) {
      const spinning = repos.tickets.get(spin.ticketId)
      const assignment = spinning?.assignments.at(-1)
      if (!spinning || !assignment) continue
      releaseIfWaiting(spin.ticketId, assignment.id, 'spinning')
      log.line('info', 'worker.spinning', { ticket: spin.ticketId, assignment: assignment.id, turns: spin.spinTurns })
      const channel = spinning.channels[0]
      if (channel) outbox.send({ id: `spin:${assignment.id}`, channel, kind: 'notice', ticketId: spin.ticketId,
        text: `Stopped the worker: ${spin.spinTurns} turns in a row wrote no file, ran no test, made no commit and opened no pull request. `
          + 'What it was reasoning about last:\n\n'
          + (spin.reasoning ? spin.reasoning.split('\n').map(line => `> ${line}`).join('\n') : '> (it emitted no text to quote)')
          + '\n\nThe workspace and every change in it are kept. Comment here to redirect it.' })
    }
    // The lease takes the slot, not the worker: a run silent this long leaves the lane, keeps its session, and
    // reclaims the slot on its next event, so the queue drains behind a worker a person has not answered. It says so
    // on the thread: a leased worker is the state every later watchdog rule used to go deaf to, so the person who can
    // answer is the one who has to see it (pi-superagent#234).
    for (const leased of executor.lease(cfg.workerLeaseMinutes ?? WORKER_LEASE_DEFAULT_MINUTES)) {
      log.line('info', 'worker.leased', {
        ticket: leased.ticketId, agent: leased.watch, quietMinutes: Math.round(leased.quietSeconds / 60),
      })
      const assignment = latestAssignmentOf(leased.ticketId)
      if (!assignment) continue
      sayOnThread(leased.ticketId, `lease:${assignment.id}:${leased.leases}`,
        `Leased: this ticket's worker went quiet for ${Math.round(leased.quietSeconds / 60)} minutes mid-turn, so its worker slot `
        + 'went back to the queue. Nothing is stopped: its session, tab, workspace and every change in it are kept, and a '
        + 'report it files later still lands. Reply here to steer it. On the panel, retry starts a fresh worker on the '
        + 'same workspace; stop ends the ticket for good.')
    }
    outbox.flush()
    // The disk floor is checked every beat, and swept only when breached: the startup pass only runs at startup.
    void checkDisk()
    // Leaked `engine` tabs are swept the same way: a start whose pi died leaves its tab, and only a sweep that
    // runs while the router is up can close the ones a restart made after the router booted.
    void sweepEngineTabs()
    // The launches this pass queued get a bounded start, and no more. `executor.idle()` is the launch queue's
    // tail and that queue is gated on a free worker slot, so awaiting it made the loop enterable only when the
    // fleet went quiet — hourly, at 20 workers against a cap of 8. That is the stall #303 was filed for.
    enter('drain')
    const drainAt = Date.now()
    drain = await executor.drain(launchDrainMs)
    drainMs = Date.now() - drainAt
    outbox.flush()
    // The liveness line, and the only place the cadence is visible: `gapMs` is the beat, and the stages are
    // where a slow pass spent itself. One `ms=` field carried all of it, which is why the 6 h stall took six
    // hours to see and the 15 s pass took a board to notice (measured 2026-11-09).
    const finished = Date.now()
    // Superseded: the beat gave this pass up and a newer one owns the guard. Its numbers are true of itself and
    // false of the loop, so publishing them would be the silent-success shape all over again — a loop that has
    // finished nothing, logging a finished pass and writing `"state": "ok"` over its own alarm. The record that
    // it landed at all is `tick.late_finish`, in `startTick`.
    if (mine !== generation) return
    lastTickEnd = finished
    noteLaunches(finished)
    noteJudge(finished)
    log.line('info', 'tick', {
      n: sweeps, inflight: repos.threads.active().filter(t => t.evaluating).length,
      judgeQueued,
      running: executor.running, parked: executor.parked, cap: executor.capacity,
      open: repos.tickets.open().length, ms: finished - started,
      ...starvation(), triage: lastTriage,
      gapMs, pollMs, reconcileMs, evaluateMs, drainMs,
      gh: ghCalls - callsAtStart, ghTotal: ghCalls,
      pullsDue: pulls.due, pullsRead: pulls.read, pullsDeferred: pulls.deferred, readsAtOnce: pulls.atOnce,
      launchPending: drain.pending, drained: drain.settled,
    })
    publishHealth(tickHealth('ok', { ms: finished - started }))
  }

  // An assignment marked running with no session in this process is a ghost: the worker died with the
  // previous router, and 'running' would block the queue forever.
  const recover = async (ticket: ReturnType<typeof repos.tickets.open>[number]): Promise<void> => {
    const assignment = ticket.assignments.at(-1)
    if (assignment?.state !== 'running') return
    try {
      // A herdr worker runs in its own process and outlives the router: take it over instead of starting another.
      const survivor = herdrWorkers ? await herdrWorkers.find(ticket.id) : undefined
      if (survivor && herdrWorkers) {
        const outcome = executor.adopt(ticket, assignment, send => herdrWorkers.attach(survivor, send, { adopted: true }))
        if (outcome === 'adopted') {
          log.line('info', 'worker.adopted', { ticket: ticket.id, agent: survivor.agent, tab: survivor.tabId })
          return
        }
        if (outcome === 'busy') return  // this process already holds a worker on that ticket
        // No slot: retire this survivor like a worker that died. The report goes first, because `interrupted`
        // ends an assignment with nothing settled on it, and an ended assignment refuses a report.
        log.line('warn', 'worker.adopt_refused', {
          ticket: ticket.id, agent: survivor.agent, tab: survivor.tabId, running: executor.running, cap: executor.capacity,
        })
        engine.report(ticket.id, { state: 'failed', question: null, summary: executor.capacity === 1
          ? 'the router restarted with its only worker slot full, so this worker was retired; a fresh one starts when a slot frees'
          : `the router restarted with all ${executor.capacity} worker slots full, so this worker was retired; a fresh one starts when a slot frees` } as never)
        engine.assignmentInterrupted(ticket.id, assignment.id)
        engine.retryTicket(ticket.id)
        return
      }
      engine.assignmentInterrupted(ticket.id, assignment.id)
      // The engine keeps an assignment whose last report is settled, assuming a live session holds it;
      // after a restart nothing holds it, so the router says so on the ticket instead of pretending.
      const kept = repos.tickets.open().find(item => item.id === ticket.id)?.assignments.at(-1)
      if (kept?.state === 'running' && !executor.workers().some(w => w.ticketId === ticket.id)) {
        engine.report(ticket.id, {
          state: 'failed', summary: 'the worker did not survive the router restart; nothing is running', question: null,
        } as never)
        // A fresh Assignment, as a crash gets: the dead one's start time made a relaunch waiting for a slot read as
        // stale, and the sweep released it into an orphan (2026-11-11). Once per process: this runs at startup.
        engine.retryTicket(ticket.id)
      }
    } catch (error) {
      log.line('error', 'recover.failed', { ticket: ticket.id, error: String(error).slice(0, 200) })
      console.error('superagent: recovery of', ticket.id, 'failed:', String(error).slice(0, 180))
    }
  }
  const recovered = (async () => {
    for (const ticket of repos.tickets.open()) await recover(ticket)
    // Ninety days: the ticket row is the engine's working set, and the issue on GitHub is the record.
    const pruned = repos.pruneClosedTickets(new Date(Date.now() - 90 * 86_400_000).toISOString())
    if (pruned) log.line('info', 'tickets.pruned', { removed: pruned, olderThanDays: 90 })
    // The per-worker HOMEs are gone from the code; their directory, token copy included, goes too — but the homes
    // are the inventory of who held the token, so the delete now follows a revocation naming it (agent-inbox#2116).
    purgeWorkerHomes(cfg.dataDir, { log: (level, event, fields) => log.line(level, event, fields) })
    if (!herdrWorkers) return
    const adopted = new Set(executor.workers().map(w => w.sessionId))
    // Every tick waits on this: a herdr hiccup during the sweep must not wedge the router for its whole life.
    try {
      for (const r of await herdrWorkers.retireOrphans(adopted)) log.line('info', 'worker.retired', { ticket: r.ticketId, agent: r.agent, tab: r.tabId })
      for (const tab of await herdrWorkers.closeStaleTabs(cfg.herdrWorkspace ?? 'superagent')) log.line('info', 'worker.stale_tab_closed', { tab })
      for (const tab of await herdrWorkers.closeDeadEngineTabs(cfg.herdrWorkspace ?? 'superagent')) log.line('info', 'engine.tab_closed', { tab })
    } catch (error) {
      log.line('error', 'recover.sweep_failed', { error: String(error).slice(0, 200) })
    }
  })()
  // Beside the passes, not in front of them: after a reboot each `du` took up to 30 s on a cold disk, and the router ran
  // no pass and answered no panel for four minutes (2026-11-13).
  void recovered.then(async () => {
    const beganSweep = Date.now()
    const swept = await sweepWorktrees(cfg.worktreeRoot, () => new Set(repos.tickets.open().map(t => t.id)), cfg.keepWorktrees ?? 20,
      (cfg.workBudgetGb ?? 200) * 1024 ** 3, deps.sizeOf,
      { minFreeBytes: minFreeBytes(cfg), live: liveTickets(), pushed: onGithub, merged: mergedDirs(), scratchCapBytes: scratchCapBytesOf(cfg) })
    if (swept.straysRemoved.length) {
      log.line('info', 'worktree.strays_pruned', {
        count: swept.straysRemoved.length, names: swept.straysRemoved.slice(0, 8),
        root: cfg.worktreeRoot, note: 'worker scratch older than a day, deleted from the work root',
      })
    }
    if (swept.strays) log.line('warn', 'worktree.strays', { strays: swept.strays, root: cfg.worktreeRoot })
    if (swept.removed || swept.keptWork) {
      log.line('info', 'worktree.swept', {
        ...swept, keptWorkIds: swept.keptWorkIds.slice(0, 8), seconds: Math.round((Date.now() - beganSweep) / 1000),
        kept: cfg.keepWorktrees ?? 20,
        note: swept.keptWork ? 'settled checkouts with commits on no remote are never deleted' : undefined })
    }
  }).catch((error: unknown) => log.line('error', 'worktree.sweep_failed', { error: String(error).slice(0, 200) }))
  // Free space, not the number of worktrees, is what kills a box, and a router that runs for days never ran the
  // startup pass again: lookbook 2026-11-17 reached 377 MB free with 42 of 49 workspaces on OPEN tickets, and the
  // full disk wrote a 0-byte worker cursor that crashed every restart for 8 hours. One cheap `statfs` per beat;
  // the sweep runs at most once per window, and only while the floor is breached.
  const PRESSURE_SWEEP_MS = 15 * 60_000
  /** Tickets a worker session is sitting in right now: that checkout is in use, so it is never a pressure target. */
  const liveTickets = (): ReadonlySet<string> =>
    new Set([...executor.workers().map(w => w.ticketId), ...(herdrWorkers?.openTickets() ?? [])])
  let sweeping = false
  let lastPressureSweep = 0
  let lastTmpSweep = 0
  /** The disk as health.json, the panel and `superagent status` see it; null until the first reading lands. */
  let diskState: DiskHealth | null = null
  const DISK_LOW_KEY = 'router:disk-alert'
  /** One board notice per day, the judge stall's rule: an issue per period is how an alarm stops being read. */
  const reportLowDisk = (d: DiskHealth): void => {
    const day = (deps.now ? deps.now() : new Date().toISOString()).slice(0, 10)
    const said = repos.kv.get<{ day: string; issue?: number }>(DISK_LOW_KEY)
    if (said?.day === day) return
    if (!githubApi) { log.line('warn', 'disk.low_unreportable', { reason: 'no github source' }); return }
    const body = diskLowAlertBody(d, cfg.worktreeRoot)
    const title = `fleet: disk at ${d.freeGb} GB free, under the ${d.floorGb} GB floor (${cfg.githubRepo ?? 'no repo'})`
    const saidOn = cfg.alertIssue
      ? githubApi.postComment(cfg.alertIssue, body, cfg.alertRepo).then(() => cfg.alertIssue)
      : githubApi.createIssue?.(title, body, cfg.alertRepo) ?? Promise.reject(new Error('this github api cannot file an issue'))
    void saidOn.then(issue => {
      repos.kv.set(DISK_LOW_KEY, { day, issue })
      log.line('info', 'disk.low_reported', { issue, day, freeGb: d.freeGb })
    }).catch((error: unknown) => log.line('warn', 'disk.low_report_failed', { error: String(error).slice(0, 200) }))
  }
  const sayDiskLow = diskLowEmitter(cfg.diskLowEveryMs ?? PRESSURE_SWEEP_MS, d => {
    log.line('warn', 'disk.low', { ...d, workRoot: cfg.worktreeRoot })
    reportLowDisk(d)
  })
  // `disk.low` names the box, never a job, and a sweep may not take a running job's files: measure each running folder so the size reaches the ticket that grew it. (agent-inbox#1414)
  const folderWatchMs = cfg.folderWatchMs ?? FOLDER_WATCH_DEFAULT_MS
  const sayFolderGrowth = folderGrowthWarner(cfg.folderWarnEveryMs ?? folderWatchMs, growth => {
    log.line('warn', 'disk.folder_growth', {
      ...growth, folderMb: Math.round(growth.bytes / 1024 ** 2), grewMb: Math.round(growth.grewBytes / 1024 ** 2),
      workRoot: cfg.worktreeRoot,
    })
    const channel = repos.tickets.get(growth.job)?.channels[0]
    if (!channel) return
    const at = (deps.now ? deps.now() : new Date().toISOString()).slice(0, 16)
    outbox.send({
      id: `folder:${growth.job}:${at}`, channel, kind: 'notice', ticketId: growth.job,
      text: `**This job's working folder is what took the box under its free-space floor.**\n\n` +
        `- ${growth.detail.charAt(0).toUpperCase()}${growth.detail.slice(1)}.\n`
        + '- The router sweeps settled checkouts, per-ticket scratch and the shared caches; it never deletes a '
        + 'running job\'s files, so this growth stops when someone moves big output outside the workspace (a '
        + 'remote build, a path outside the checkout) and deletes what the run no longer reads.\n'
        + '- `engine.log` carries this as `disk.folder_growth`, and `superagent status` shows the free space.',
    })
  })
  let watchingFolders = false
  let lastFolderWatch = 0
  const watchFolders = async (floorBytes: number, free: number): Promise<void> => {
    if (watchingFolders) return
    watchingFolders = true
    try {
      const sizeOf = deps.sizeOf ?? dirBytes
      const samples = new Map<string, FolderSample>()
      for (const job of liveTickets()) {
        const dir = join(cfg.worktreeRoot, job)
        if (existsSync(dir)) samples.set(job, { bytes: await sizeOf(dir), free })
      }
      sayFolderGrowth(samples, floorBytes)
    } catch (error) {
      log.line('warn', 'disk.folder_watch_failed', { error: String(error).slice(0, 200) })
    } finally { watchingFolders = false }
  }
  // One statfs per beat. Below half the floor no new worker starts: on 2026-11-18 the box reached 0 bytes with 8
  // workers running and 68 queued, and every launch is a clone plus an install. Launches resume once a sweep frees it.
  const checkDisk = async (): Promise<void> => {
    const min = minFreeBytes(cfg)
    if (min <= 0) return
    const free = await freeBytesOf(cfg.worktreeRoot)
    diskState = diskHealth(free, min, (deps.now ? deps.now() : new Date().toISOString()))
    if (diskState) sayDiskLow(diskState)
    // Off the beat, and on its own window: one cold `du` took 30 s and held the whole pass (2026-11-13).
    if (Date.now() - lastFolderWatch >= folderWatchMs) {
      lastFolderWatch = Date.now()
      void watchFolders(min, free)
    }
    const critical = free < min / 2
    if (critical !== diskCritical) {
      diskCritical = critical
      log.line(critical ? 'warn' : 'info', critical ? 'disk.launches_paused' : 'disk.launches_resumed',
        { freeGb: Math.round(free / 1024 ** 3), floorGb: Math.round(min / 1024 ** 3) })
    }
    if (free < min) await pressureSweep()
    const tmp = await statfs(tmpdir()).catch(() => undefined)
    if (tmp && tmp.bavail < tmp.blocks / 10 && Date.now() - lastTmpSweep >= PRESSURE_SWEEP_MS) {
      lastTmpSweep = Date.now()
      const swept = await sweepTmp()
      const after = await statfs(tmpdir()).catch(() => tmp)
      log.line('info', 'tmp.pressure_sweep', { ...swept, freeMb: Math.round(after.bavail * after.bsize / 1024 ** 2) })
    }
  }
  /** The ticket directories whose work is on GitHub by its own word: see `mergedWorktrees`. Read at each sweep. */
  const mergedDirs = (): ((dir: string) => boolean) => {
    const ids = mergedWorktrees(repos.tickets.list())
    return (dir: string): boolean => ids.has(dir)
  }
  const pressureSweep = async (): Promise<void> => {
    const min = minFreeBytes(cfg)
    if (sweeping || Date.now() - lastPressureSweep < PRESSURE_SWEEP_MS) return
    sweeping = true
    const began = Date.now()
    lastPressureSweep = began
    try {
      // Caches first: they are rebuilt by the next install, and they were 32 of the 47 GB that refilled the box
      // on 2026-11-18 — outside the work root, where the checkout sweep below never looks.
      const before = await freeBytesOf(cfg.worktreeRoot)
      const caches = await clearCaches(runGit, deps.sizeOf)
      const afterCaches = await freeBytesOf(cfg.worktreeRoot)
      const swept = await sweepWorktrees(cfg.worktreeRoot, () => new Set(repos.tickets.open().map(t => t.id)),
        cfg.keepWorktrees ?? 20, Infinity, deps.sizeOf, {
          minFreeBytes: min, live: liveTickets(), inUse: () => ticketsInUse(cfg.worktreeRoot), pushed: onGithub,
          merged: mergedDirs(), scratchCapBytes: scratchCapBytesOf(cfg),
          running: new Set([...executor.workers().filter(w => w.busy).map(w => w.ticketId), ...(await herdrWorkers?.workingTickets() ?? [])]),
        })
      log.line('info', 'worktree.pressure_sweep', {
        ...swept, keptWorkIds: swept.keptWorkIds.slice(0, 8), floorGb: Math.round(min / 1024 ** 3),
        beforeGb: Math.round(before / 1024 ** 3), cachesFreedGb: Math.round((afterCaches - before) / 1024 ** 3), caches,
        seconds: Math.round((Date.now() - began) / 1000),
        note: swept.keptWorkIds.length ? 'checkouts with commits on no remote, uncommitted edits or a stash are never deleted' : undefined,
      })
    } catch (error) {
      log.line('error', 'worktree.pressure_sweep_failed', { error: String(error).slice(0, 200) })
    } finally { sweeping = false }
  }

  let pollFailures = 0
  /** The window between sweeps of the engine's own tabs: the census is a herdr call, not a statfs. */
  const TAB_SWEEP_MS = 15 * 60_000
  let lastTabSweep = 0
  const sweepEngineTabs = async (): Promise<void> => {
    if (!herdrWorkers || Date.now() - lastTabSweep < TAB_SWEEP_MS) return
    lastTabSweep = Date.now()
    try {
      for (const tab of await herdrWorkers.closeDeadEngineTabs(cfg.herdrWorkspace ?? 'superagent')) {
        log.line('info', 'engine.tab_closed', { tab, note: 'a tab labelled engine with no pi in it (agent_status=unknown)' })
      }
    } catch (error) { log.line('warn', 'engine.tab_sweep_failed', { error: String(error).slice(0, 160) }) }
  }
  /** The GitHub source's own state, published into health.json next to the tick's. */
  let sourceHealth: { state: string; detail: string } | null = null

  // ── Tick cadence ─────────────────────────────────────────────────────────
  // Measured on the live router 2026-11-09: a 30 s timer entered 7 ticks in 6.6 h. `runTick` fired on every
  // beat, saw `ticking === true`, and folded the demand into `again` — silently, for hours, because nothing
  // logged that a pass had not finished. The pass was parked in its last await, `executor.idle()`, which is the
  // launch queue's tail, and that queue waits for a free worker slot: with 20 workers busy against a cap of 8
  // (survivors adopted at startup ignored the cap) it drains only when the fleet goes quiet, which is the hourly
  // beat. The cadence and the cost are one fault: at an hourly beat the 120 s per-pull budget is always
  // expired, so every pass paid the full 41-pull fan-out — the 6.6 s → 15.4 s climb the board tracked.
  // Three changes, each of them loud: the pass never awaits worker capacity; a pass that stops moving names the
  // stage it is parked in, in the log and in health.json, where `superagent status` fails on it; and a pass
  // that never finishes is abandoned, so a wedged `gh` call cannot own the cadence for the life of the process.
  const tickMs = cfg.tickMs ?? 30_000
  /** How long a pass may start launches. Never a wait on capacity: see above. */
  const launchDrainMs = cfg.launchDrainMs ?? Math.min(5_000, Math.max(250, Math.round(tickMs / 6)))
  const stallMs = cfg.tickStallMs ?? Math.max(2 * tickMs, 60_000)
  const stallReportMs = cfg.tickStallReportMs ?? Math.max(60_000, tickMs)
  const abandonMs = cfg.tickAbandonMs ?? Math.max(10 * tickMs, 300_000)

  /** Where the in-flight pass is, and when it got there. */
  let stage = 'idle'
  let stageAt = 0
  /** When the in-flight pass began, and when the last one finished (from process start, until it has one). */
  let tickBegan = 0
  let lastTickEnd = Date.now()
  let lastStallReport = 0
  let lastAbandonReport = 0
  const enterStage = (name: string): void => { stage = name; stageAt = Date.now() }
  // One decimal, because a stall reported as "0s" reads as nothing having happened.
  const secs = (ms: number): string => `${Math.round(ms / 100) / 10}s`

  const tickHealth = (state: 'ok' | 'error', fields: { ms?: number; detail?: string } = {}): TickHealth => {
    const at = Date.now()
    // The cause, whenever the loop can see it. Measured on the live router (2026-11-09, #303): the one run that
    // lost its beat queued a median of 12 launches a pass against a fleet of 18 workers on a cap of 8, and its
    // beat was 2,780 s; 35 runs that queued <=1 kept 30.0 s, 17 of them with the fleet over the cap. So a stall
    // is only actionable when the reader sees the backlog and the cap, and health.json is the one line a person
    // reads over a wall — `superagent status` prints it.
    const backlog = executor.pendingLaunches > 0 && executor.running >= executor.capacity
      ? `${executor.pendingLaunches} launch${executor.pendingLaunches === 1 ? '' : 'es'} queued, `
        + `${executor.running} busy against the cap of ${executor.capacity}`
      : undefined
    const base = fields.detail
      ?? (state === 'error' ? `tick stalled in ${stage} for ${secs(at - stageAt)} (pass ${secs(at - tickBegan)})` : undefined)
    const detail = base && state === 'error' && backlog ? `${base}: ${backlog}` : base
    return {
      state,
      ...(detail ? { detail: detail.slice(0, 160) } : {}),
      at: new Date(at).toISOString(),
      n: sweeps,
      ms: fields.ms ?? 0,
      intervalMs: tickMs,
      sinceLastMs: at - lastTickEnd,
      stage,
      ...(state === 'error' ? { stageMs: at - stageAt, launchPending: executor.pendingLaunches } : {}),
    }
  }
  // A launch queue that waits with free slots and starts nobody is the outage the tick cannot see: every pass
  // finishes, so the tick stays "ok". Measured 2026-11-11: 12 launches waited with 8 free slots for about 30
  // minutes while every check said "running". Two start timeouts with no worker started is the alarm.
  let launchWaitSince: number | undefined
  let launchHealth: { state: string; detail: string } | null = null
  const launchStuckMs = 2 * (cfg.workerStartMs ?? 120_000)
  const noteLaunches = (now: number): void => {
    const free = executor.capacity - executor.running
    if (executor.pendingLaunches > 0 && free > 0) launchWaitSince ??= now
    else launchWaitSince = undefined
    const since = launchWaitSince === undefined ? undefined : Math.max(launchWaitSince, executor.lastStartedAt)
    const stuck = since !== undefined && now - since > launchStuckMs
    if (stuck && !launchHealth) log.line('error', 'launch.stuck', { pending: executor.pendingLaunches, free, waitedMs: now - since })
    launchHealth = stuck
      ? { state: 'error', detail: `${executor.pendingLaunches} launch(es) waiting with ${free} free slot(s) for ${Math.round((now - since) / 60_000)} min: no worker is starting` }
      : null
  }
  const publishHealth = (tick?: TickHealth): void => writeHealth(cfg.dataDir, sourceHealth, tick, launchHealth, judgeHealth, diskState)

  // ── The judge watchdog ────────────────────────────────────────────────────
  // Triage stopped deciding for 47 minutes on 2026-11-25 while the engine kept ticking and kept handing prompts
  // to a judge that answered none (agent-inbox#1022). Every existing check said "running"; the one number that
  // moved was the age of the last decision, and nothing published it. So publish it, and alarm on it.
  const judgeStallMs = cfg.judgeStallMs ?? 15 * 60_000
  const judgeStallReportMs = cfg.judgeStallReportMs ?? Math.max(300_000, tickMs)
  /** The clock the engine stamps its Evals with, and the only one their ages can be measured against: one reading. */
  const engineNowMs = routerNowMs
  /** The same measurement the alarm reads, published to the panel, `/api/state` and health.json. */
  const unansweredFields = (now = Date.now()): { unanswered: number; unansweredAgeSec: number; lastAnswerAgeSec: number; turnsFailed: number } => {
    const { ageMs, count } = unansweredEvals(engineNowMs())
    return {
      unanswered: count, unansweredAgeSec: Math.max(0, Math.round(ageMs / 1000)),
      // -1 is "no judgement answered since boot" for a machine reader; the alert's prose says it in words.
      lastAnswerAgeSec: lastAnswerAt ? Math.max(0, Math.round((now - lastAnswerAt) / 1000)) : -1,
      turnsFailed: judgeStats.turnsFailed,
    }
  }
  /** When the current stall began, 0 while the judge is deciding. */
  let judgeStallAt = 0
  let lastJudgeReport = 0
  let judgeHealth: Record<string, unknown> | null = null
  /** One alert per issue per day: the poll beats every 30 s, and 480 alerts a day teach nobody to read them. */
  const JUDGE_ALERT_KEY = 'router:judge-alert'
  const alertStall = (now: number, unansweredMs: number, streakMs: number): void => {
    const day = (deps.now ? deps.now() : new Date().toISOString()).slice(0, 10)
    const said = repos.kv.get<{ day: string; issue?: number }>(JUDGE_ALERT_KEY)
    if (said?.day === day) return
    if (!githubApi) { log.line('warn', 'judge.stall_unreportable', { reason: 'no github source' }); return }
    const s = judgeState()
    const clocks = judgeClocks(now)
    const answeredSec = clocks.answered?.ageSec ?? 0
    const oldestSec = Math.round(unansweredMs / 1000)
    // The headline is the longest of the stall's clocks, and the clause naming it belongs on the line printing that
    // number: an expiring eval stamps the recorded clock, and a starved eval out-ages the last answer (#1700).
    const stallSec = Math.max(answeredSec, clocks.recorded.ageSec, oldestSec, Math.round(streakMs / 1000))
    const minutes = Math.round(stallSec / 60)
    const measures = (sec: number): string => (sec === stallSec ? ' — the clock the minutes above measure.' : '.')
    const body = [
      `**The judge has decided nothing for ${minutes} minutes**, and ${s.unanswered} eval(s) are still waiting for its answer.`,
      '',
      clocks.answered
        ? `- Last judgement answered: \`${clocks.answered.at}\` (${clocks.answered.kind || 'unknown'}), ${clocks.answered.ageSec}s ago${measures(answeredSec)}`
        : '- Last judgement answered: none since this router booted, so the minutes above measure the oldest of the stall\u2019s clocks.',
      `- Last decision the engine recorded: \`${clocks.recorded.at}\` (${clocks.recorded.kind || 'none since boot'}), ${clocks.recorded.ageSec}s ago. An eval expiring on its own deadline no longer stamps this clock, so a number here is a judgement, not a clean-up.`,
      `- Prompts fed to the judge: ${s.prompts}, runs that ended: ${s.runs}, turns that settled: ${s.settled}, queued: ${s.queued}.`,
      `- Runs that ended with no decision: ${s.noDecision}, ${s.consecutiveNoDecision} in a row, ${s.noDecisionAgeSec}s since the streak began. A turn the model lane kills still answers run_end, which is why the runs above are not proof.`,
      `- Judge session \`${s.session || 'none'}\`: ready=${s.ready}, wedged=${s.wedged}, asked=${s.asked}, age=${s.sessionAgeSec}s, recovery=${s.recovery}.`,
      `- Recovery: \`${s.recovery}\`${s.recovery === 'exhausted' ? ' — the reopen tries in this window are spent, so the pane is the decider until one ages out; the evals it was handed are re-asked of the next session the assessor still holds.' : ' — the router reaps a session that answers nothing, opens another, and feeds it the evals owed.'}`,
      `- Evals delivered since the last decision: ${s.deliveriesSinceDecision}.`,
      `- Oldest eval the judge owes an answer to: ${oldestSec}s, with ${s.unanswered} unanswered${measures(oldestSec)}`,
      '',
      JUDGE_STALL_ALERT_TAIL,
    ].join('\n')
    const title = `fleet: the judge decided nothing for ${minutes} minutes (${cfg.githubRepo ?? 'no repo'})`
    const saidOn = cfg.alertIssue
      ? githubApi.postComment(cfg.alertIssue, body, cfg.alertRepo).then(() => cfg.alertIssue)
      : githubApi.createIssue?.(title, body, cfg.alertRepo) ?? Promise.reject(new Error('this github api cannot file an issue'))
    void saidOn.then(issue => {
      repos.kv.set(JUDGE_ALERT_KEY, { day, issue })
      log.line('info', 'judge.stall_reported', { issue, day, stallSec })
    }).catch((error: unknown) => log.line('warn', 'judge.stall_report_failed', { error: String(error).slice(0, 200) }))
  }
  const noteJudge = (now: number): void => {
    const ageSec = Math.round((now - lastDecisionAt) / 1000)
    const { ageMs: unansweredMs, count: unanswered } = unansweredEvals(engineNowMs())
    noteStarvedJudge(now)
    // Measured 2026-11-30 (#1281): the old rule — last decision older than the threshold, and something delivered
    // since — alarmed in the tick a quiet board's first new eval arrived, 44 s before the judge answered it.
    // The streak is the second clock, and immune to that: on 2026-12-11 every eval was released by its own deadline, so `unansweredMs` sat at 0 and this slept 6h03m.
    const streakMs = noDecisionStreakSince ? now - noDecisionStreakSince : 0
    // The third is the age of the last judgement ANSWERED. The answered clock grants the eval its readiness grace first: the age of the last answer alone is the #1281 false alarm.
    const answerMs = lastAnswerAt ? now - lastAnswerAt : 0
    const owed = readyMs()
    const stalled = !paused && (unansweredMs > judgeStallMs || streakMs > judgeStallMs
      || (unanswered > 0 && answerMs > judgeStallMs && unansweredMs > owed))
    if (!stalled) {
      if (judgeStallAt) log.line('info', 'judge.stall_cleared', { afterMs: now - judgeStallAt, kind: lastDecisionKind })
      judgeStallAt = 0
      // The age belongs in health.json every beat, not only with the alarm: a health job sets its own threshold,
      // and an operator sees the number climbing before anything is red.
      // The pane-fallback age is stamped by `routerNowMs()`, so it is aged by it and not by the beat's `now` (#263).
      const paneAgeMs = paneFallbackSince > 0 ? routerNowMs() - paneFallbackSince : 0
      const carried = paneAgeMs > judgeStallMs
      const unready = unanswered > 0 && (judge === undefined
        ? true
        // Fed-and-stuck is the probe's shape; fed-NOTHING is the alert's, and both print `ready=false wedged=false`.
        : !judge.ready && now - judge.openedAt
          > (judge.asked > 0 ? (cfg.judgeReadyMs ?? 120_000) : Math.min(JUDGE_STARVE_MS, judgeStallMs)))
      const fields = { at: new Date(now).toISOString(), lastDecisionAgeSec: ageSec, deliveriesSinceDecision,
        wedged: judge?.wedged === true, session: judge?.sessionId ?? '', ready: judge?.ready === true,
        asked: judge?.asked ?? 0, sessionAgeSec: judge ? Math.max(0, Math.round((now - judge.openedAt) / 1000)) : -1,
        recovery: recoveryState(),
        paneFallbacks, noDecision: judgeStats.noDecision, consecutiveNoDecision, ...unansweredFields() }
      judgeHealth = carried
        // Triage is running, and this block reading `ok` is how 17 hours of pane fallback read as a working fleet.
        ? { state: 'error', detail: `no judge session: ${paneFallbacks} judgement(s) answered in the operator's pane for ${Math.round(paneAgeMs / 60_000)} min`, ...fields }
        : unready
          // A session that will not run, with evals owed, is the failing part the stall clocks call young: after a
          // reap every owed eval is a fresh attempt, so 4 h 54 m with no session at all read `ok` on 2026-12-15.
          ? { state: 'error', detail: `judge session ${judge?.sessionId ?? 'none'} is not ready: fed ${judge?.asked ?? 0} eval(s), ${unanswered} eval(s) owed, recovery=${recoveryState()}`, ...fields }
          : { state: 'ok', detail: lastDecisionKind ? `last decision ${lastDecisionKind}` : 'no decision since boot', ...fields }
      return
    }
    const first = !judgeStallAt
    if (first) {
      judgeStallAt = now
      lastJudgeReport = now
      alertStall(now, unansweredMs, streakMs)
    } else if (now - lastJudgeReport < judgeStallReportMs) return
    const s = judgeState()
    const alarmByStreak = streakMs > unansweredMs
    const alarmByAnswer = unansweredMs <= judgeStallMs && !alarmByStreak
    const detail = unansweredMs > judgeStallMs
      ? `no answer for ${Math.round(unansweredMs / 60_000)} min on ${unanswered} eval(s) the judge owes`
      : alarmByStreak
        ? `${s.consecutiveNoDecision} run(s) ended with no decision for ${Math.round(streakMs / 60_000)} min`
        : `no judgement answered for ${Math.round(answerMs / 60_000)} min (last one ${lastAnswerKind}), on ${unanswered} eval(s) the judge owes`
    log.line('error', 'judge.stalled', {
      ageSec, thresholdSec: Math.round(judgeStallMs / 1000), detail,
      unansweredSec: Math.round(unansweredMs / 1000), unanswered,
      lastAnswerSec: Math.round(answerMs / 1000), lastAnswerKind,
      prompts: s.prompts, runs: s.runs, settled: s.settled, queued: s.queued,
      noDecision: s.noDecision, consecutiveNoDecision, streakSec: Math.round(streakMs / 1000),
      session: s.session, ready: s.ready, wedged: s.wedged, asked: s.asked, recovery: s.recovery,
      evaluating: repos.threads.active().filter(t => t.evaluating).length, running: executor.running, cap: executor.capacity,
    })
    lastJudgeReport = now
    // The pane-carrying finding is the one a person acts on, and an age alone reads like a slow model lane.
    const paneMin = paneFallbackSince > 0 ? Math.round((routerNowMs() - paneFallbackSince) / 60_000) : 0
    const healthDetail = paneFallbacks > 0 && paneFallbackSince > 0
      ? `no judge session: ${paneFallbacks} judgement(s) answered in the operator's pane`
        + `${paneMin > 0 ? ` for ${paneMin} min` : ''}, and ${detail}`
      : detail
    judgeHealth = { state: 'error', detail: healthDetail, at: new Date(now).toISOString(), lastDecisionAgeSec: ageSec,
      deliveriesSinceDecision, prompts: s.prompts, runs: s.runs, settled: s.settled, session: s.session, wedged: s.wedged,
      ready: s.ready, asked: s.asked, recovery: s.recovery,
      noDecision: s.noDecision, consecutiveNoDecision, paneFallbacks, ...unansweredFields() }
    // Recover before waking a person: the reaped session's evals go back, and a session that answers is opened.
    if (first) {
      const reason = alarmByAnswer
        ? `no judgement answered for ${Math.round(answerMs / 60_000)} min on ${unanswered} eval(s)`
        : `no answer for ${Math.round(unansweredMs / 60_000)} min on ${unanswered} eval(s)`
      recoverJudge(reason, now)
    }
  }

  // Ticks cost 1-5 s and every settled agent asks for one: five workers settling at once used to start
  // five full GitHub polls. One runs, and the demand to run again after it is remembered.
  let ticking = false
  let again = false
  /** Which pass owns the guard. An abandoned pass that later settles must not clear the guard of the pass that
   *  replaced it, and must not report that it is the live one. */
  let generation = 0
  /**
   * Passes started and not finished. Abandoning a pass gives up its place in the guard, it does not stop the
   * pass: its awaits stay open, and a `gh` process has no timeout of its own, so a wedge that never clears — a
   * hung socket, a herdr that stopped answering — would collect one live pass, and its child processes, every
   * `abandonMs` for the life of the process. The ceiling is the point where the alarm is the whole product.
   */
  let inFlight = 0
  const maxPassesInFlight = 3
  const startTick = (): void => {
    const mine = ++generation
    const beganAt = Date.now()
    tickBegan = beganAt
    ticking = true
    inFlight += 1
    void tick(mine).finally(() => {
      inFlight -= 1
      if (mine !== generation) {
        // The pass gave up its place long ago, and the live stage belongs to whoever holds it now: report only
        // what this one knows, which is how long it took to land.
        log.line('warn', 'tick.late_finish', { runningMs: Date.now() - beganAt, supersededBy: generation, launchPending: executor.pendingLaunches })
        return
      }
      ticking = false
      if (again) { again = false; runTick() }
    })
  }
  const runTick = (): void => {
    // Measured 2026-11-08: a tick parked on worker capacity held nine replies for ten minutes, and the guard returned before this line.
    outbox.flush()
    // A router paused on purpose keeps its beat in health.json: that file is what a scheduled check reads, and a
    // loop that stops writing it is indistinguishable from a dead one (`stale_health` in scripts/superagent).
    if (paused) { publishHealth(tickHealth('ok', { detail: 'paused: the beat is running, the pass is skipped' })); return }
    if (!ticking) { startTick(); return }
    again = true
    // The timer fires while a pass is parked, which makes it the one thing that can see the stall. Before this
    // line the coalescing was invisible, and that is why six hours of a dead loop looked like a quiet board.
    const at = Date.now()
    const running = at - tickBegan
    if (running < stallMs) return
    if (running < abandonMs) {
      // One voice per phase: past the abandon deadline the wedge line below owns health.json, so the two never
      // take turns overwriting each other on consecutive beats.
      if (at - lastStallReport >= stallReportMs) {
        lastStallReport = at
        log.line('warn', 'tick.stalled', {
          stage, stageMs: at - stageAt, runningMs: running, intervalMs: tickMs, stallMs, n: sweeps,
          sinceLastMs: at - lastTickEnd, launchPending: executor.pendingLaunches, ghCalls,
          running: executor.running, cap: executor.capacity,
        })
        publishHealth(tickHealth('error'))
      }
      return
    }
    if (inFlight >= maxPassesInFlight) {
      // The passes this loop replaced are wedged in the same place, so replacing them buys nothing. Keep the
      // alarm and stop stacking work on a box shared with the workers: `superagent status` exits 2 on this and
      // says the loop is not beating, which is the fact the operator needs.
      if (at - lastAbandonReport >= stallReportMs) {
        lastAbandonReport = at
        log.line('error', 'tick.abandon_skipped', {
          stage, stageMs: at - stageAt, runningMs: running, abandonMs, passesInFlight: inFlight,
          intervalMs: tickMs, n: sweeps, launchPending: executor.pendingLaunches, ghCalls,
          running: executor.running, cap: executor.capacity,
        })
        publishHealth(tickHealth('error', { detail: `tick wedged in ${stage} for ${secs(at - stageAt)}: ${inFlight} passes in flight, the loop is not beating` }))
      }
      return
    }
    // Give the pass up and keep the beat. Awaits here are GitHub, herdr and the launch queue, and none of them
    // is allowed to own the cadence for the life of the process; the pass keeps running and reports where it
    // landed. Repeating a pass is safe by construction: trigger ids dedup, the outbox is idempotent by id, and
    // the engine's commands are the only writes.
    lastAbandonReport = at
    log.line('error', 'tick.abandoned', { stage, runningMs: running, abandonMs, passesInFlight: inFlight, n: sweeps, launchPending: executor.pendingLaunches, running: executor.running, cap: executor.capacity })
    again = false
    startTick()
  }
  /** A pass on demand: the panel, the `engine_tick` tool, a test. It takes the guard from no one. While a pass
   *  owns the guard it also runs as a superseded one, because a tick asked for by hand over a stalled loop must
   *  not move that loop's stage label, log a liveness line for a loop that has finished nothing, or write
   *  `"state": "ok"` over the alarm — the panel button is exactly what an operator reaches for in that moment. */
  const tickNow = (): Promise<void> => tick(ticking ? -1 : generation)
  const timer = setInterval(runTick, tickMs)
  const off = pi.on('agent_settled', runTick)

  // Made at startup, not at the first write: the operator reads this file to pause the fleet by hand.
  if (cfg.panelPort) panelToken(cfg.dataDir)

  const workerTab = herdrWorkers
    ? (ticketId: string) => {
      const rec = herdrWorkers.forTicket(ticketId)
      if (!rec) throw new Error(`no worker tab for ticket ${ticketId}`)
      return rec
    }
    : undefined

  const panel = cfg.panelPort
    ? createPanelServer({
      repos, engine, assessor, config: cfg,
      load: () => panelLoad(), isPaused: () => paused, workers: () => executor.workers(),
      judge: () => judgeState(),
      ...(workerTab ? {
        workerPane: async (ticketId: string, lines: number) => {
          const rec = workerTab(ticketId)
          return { tab: rec.tabId, agent: rec.agent, text: await herdr.paneRead(rec.paneId, lines) }
        },
        workerPrompt: async (ticketId: string, text: string) => { await herdr.agentPrompt(workerTab(ticketId).agent, text) },
        workerKeys: async (ticketId: string, keys: string[]) => { await herdr.agentSendKeys(workerTab(ticketId).agent, keys) },
      } : {}),
      health: () => { try { return JSON.parse(readFileSync(`${cfg.dataDir}/health.json`, 'utf8')) as Record<string, unknown> } catch { return {} } },
      log: (level, event, fields) => log.line(level, event, fields), setPaused: (v: boolean) => { paused = v },
      token: () => panelToken(cfg.dataDir),
      now: deps.now ?? (() => new Date().toISOString()),
    })
    : undefined
  // A panel that cannot bind must not take the router down: pi treats any uncaught exception as fatal
  // (`pi exiting due to uncaughtException: listen EADDRINUSE ... :8788`), so the page that shows the
  // engine's health was killing the engine. Bind the requested port, fall back to an ephemeral one, and
  // record which.
  if (panel) {
    let fallback = false
    panel.server.on('error', (error: Error) => {
      writeFileSync(join(cfg.dataDir, 'panel-error.txt'), `${new Date().toISOString()} ${error.message}\n`)
      log.line('error', 'panel.error', { port: (panel.server.address() as { port?: number } | null)?.port ?? cfg.panelPort, error: error.message })
      if (fallback) return
      fallback = true
      panel.server.listen(0, '127.0.0.1')
    })
    panel.server.on('listening', () => {
      // The pid that bound the panel, recorded for the start script: before it kills a port owner it proves the
      // owner is ours, and a router rewrites its process title, so macOS `ps` prints no command line and no
      // environment for this process. Measured 2026-11-09: `ps eww` on the live router carried no PI_SUPERAGENT
      // variable at all, so the environment test read every running router as a squatter and `restart` could not
      // start. A pid is the proof that survives a rewritten title.
      try {
        writeFileSync(join(cfg.dataDir, 'panel.pid'), `${process.pid}\n`)
        // The port a zero-config panel bound to, on the record: `superagent stop-ticket` must reach the panel,
        // and a pid and a token are useless to a caller that cannot find the door.
        writeFileSync(join(cfg.dataDir, 'panel.port'), `${(panel.server.address() as { port?: number } | null)?.port ?? cfg.panelPort}\n`)
      } catch { /* a panel that cannot record its pid still serves; `start` then falls back to its old refusal */ }
      log.line('info', 'panel.bound', { port: (panel.server.address() as { port?: number } | null)?.port ?? cfg.panelPort })
    })
    panel.server.listen(cfg.panelPort, '127.0.0.1')
  }

  const panelLoad = () => {
    const open = repos.tickets.open()
    return {
      // A session in this process is the only thing that can be running; an assignment left 'running' by a
      // dead router is not work, and counting it is how the panel hides a stall.
      running: executor.running,
      parked: executor.parked,
      queued: open.filter(t => { const a = t.assignments.at(-1); return !a || a.state === 'pending' }).length,
      maxWorkers: cfg.maxConcurrent ?? MAX_WORKERS_DEFAULT,
      ...starvation(),
      // Work the ready sweep asked the judge about today: the answer to "why is this running?" when nobody asked.
      swept: sweepCount(repos.kv.get<RegrantCounters>(SWEEP_KEY), (deps.now ? deps.now() : new Date().toISOString()).slice(0, 10)),
      // The number that killed the box on 2026-11-27, beside the worker load the panel already showed.
      ...(diskState ? { freeGb: diskState.freeGb } : {}),
      // The five triage counts, from the last sweep pass. The tick line has carried them since the label
      // gate went, and the panel rendered them whenever `load` supplied them, so the row stayed silently
      // absent on the box: the log line and the panel read were never joined, and a missing count in HTML
      // looks exactly like a board with nothing in it (agent-inbox#1826 is the reason the count exists).
      ...(lastTriage ? { triage: lastTriage } : {}),
    }
  }

  return {
    tick: tickNow, tools, engine, assessor, workers: () => executor.workers(),
    setPaused: (v: boolean) => { paused = v },
    isPaused: () => paused,
    load: panelLoad,
    judgeState,
    stop: () => {
      clearInterval(timer); off(); panel?.server.close(); executor.detach()
      // Every /reload builds a new router, and a judge session it does not own runs on behind it.
      judge?.dispose(); judge = undefined
      process.off('uncaughtException', onUncaught)
      process.off('unhandledRejection', onRejection)
    },
  }
}


export interface SweepReport {
  removed: number
  /** Settled checkouts kept because they hold commits that exist on no remote: deleting these deletes work. */
  keptWork: number
  /** Non-directories the prune refused (young scratch, symlink, socket); zero on a healthy root. */
  strays: number
  straysRemoved: string[]
  checkouts: number
  /** Settled workspaces with files and no checkout, and empty ones: the 43 GB is not all code. */
  bare: number
  empty: number
  /** The settled checkouts kept because their work is on no remote: named, so the operator can push them. */
  keptWorkIds: string[]
  /** Checkouts dropped from LIVE tickets to keep the filesystem alive. The ticket directory, with its reports,
   *  notes and inbox, is untouched: that is what a reopened issue and a woken worker come back to. */
  clonesDropped: number
  /** `.venv` directories dropped from workspaces kept for their work: rebuilt from the lock file, never work. */
  venvsDropped: number
  /** Workspaces kept because another workspace's clone borrows their git objects. */
  lent: number
  /** Scratch bytes taken from ended tickets' `.tmp` by the per-ticket cap. The work inside a checkout is never scratch. */
  scratchRemoved: number
  /** Scratch bytes left alone because a worker session sits on that ticket. */
  scratchKept: number
  /** Settled directories removed on GitHub's word that its pull request merged, which the git tests called unsaved. */
  mergedRemoved: number
  /** Free GB on the work root's filesystem at the end of a pressure pass; absent when that pass never ran. */
  freeGb?: number
}

/** The disk as `superagent status`, the panel and the board see it: one number, its floor, the state word. */
export interface DiskHealth {
  /** `error` is where launches pause (half the floor): a part in error fails `superagent status` without restarting the router. */
  state: 'ok' | 'warn' | 'error'
  detail: string
  at: string
  freeGb: number
  floorGb: number
}

/** One reading of the work root's filesystem, in the shape every surface reads it. Null when there is no floor
 *  to read against, or no filesystem to read: a number invented from a failed `statfs` would alarm on nothing. */
export function diskHealth(free: number, floorBytes: number, at = new Date().toISOString()): DiskHealth | null {
  if (!(floorBytes > 0) || !Number.isFinite(free)) return null
  const [freeGb, floorGb] = [Math.round(free / 1024 ** 3), Math.round(floorBytes / 1024 ** 3)]
  const state = free < floorBytes / 2 ? 'error' : free < floorBytes ? 'warn' : 'ok'
  const detail = state === 'ok' ? `${freeGb} GB free, floor ${floorGb} GB`
    : `${freeGb} GB free is under the ${floorGb} GB floor; launches pause at ${Math.round(floorBytes / 2 / 1024 ** 3)} GB`
  return { state, detail, at, freeGb, floorGb }
}

/** The floor a box dies at, not a tuning knob: at 377 MB free (lookbook 2026-11-17) `git clone` fails mid-launch
 *  and a report file lands as 0 bytes, which wedged the fleet for 8 hours. */
export const MIN_FREE_DEFAULT_GB = 20

/** The window between folder readings, in ms: a `du` per running job, so not every beat. */
export const FOLDER_WATCH_DEFAULT_MS = 5 * 60_000

/** Free bytes this process can write: `bavail`, not `bfree` — the reserved blocks are not ours. An unreadable
 *  path answers Infinity, because deleting files on a number you could not read is the wrong way to fail. */
export const freeBytesOf = async (path: string): Promise<number> => {
  try {
    const s = await statfs(path)
    return s.bsize * s.bavail
  } catch { return Infinity }
}

export const minFreeBytes = (cfg: { minFreeGb?: number }): number => (cfg.minFreeGb ?? MIN_FREE_DEFAULT_GB) * 1024 ** 3

/** One `disk.low` per period while the floor stays breached; recovery resets it, so the next breach speaks at once. */
export function diskLowEmitter(everyMs: number, emit: (d: DiskHealth) => void, now: () => number = Date.now): (d: DiskHealth) => boolean {
  let last = 0
  return (d: DiskHealth): boolean => {
    if (d.state === 'ok') { last = 0; return false }
    if (now() - last < everyMs) return false
    last = now()
    emit(d)
    return true
  }
}

/** Read in one pass: the rule below weighs the folder's growth against the free-space drop in this same reading. */
export interface FolderSample {
  bytes: number
  free: number
}

export interface FolderGrowth {
  /** The job identifier: the ticket, which is also the folder's name under the work root. */
  job: string
  /** Both sizes in bytes, where every disk knob in this file is in GB. */
  bytes: number
  grewBytes: number
  freeGb: number
  floorGb: number
  /** Preworded, so `engine.log` and the ticket comment quote a person the same numbers. */
  detail: string
}

const GiB = 1024 ** 3
/** One decimal: `diskHealth` rounds to whole GB, and a 900 MB folder must not read as "0 GB" beside it. */
const gbText = (bytes: number): string => `${Math.round(bytes / GiB * 10) / 10} GB`

export function folderGrowthWarnings(
  previous: ReadonlyMap<string, FolderSample>,
  samples: ReadonlyMap<string, FolderSample>,
  floorBytes: number,
): FolderGrowth[] {
  if (!(floorBytes > 0)) return []
  const grew: { job: string; bytes: number; grewBytes: number; free: number; bar: number }[] = []
  for (const [job, now] of samples) {
    const was = previous.get(job)
    // A job with no previous reading is a baseline, not a growth: a router restart re-baselines every job.
    if (!was) continue
    const grewBytes = now.bytes - was.bytes
    // An unreadable filesystem reads `free: Infinity` (see `freeBytesOf`) and is under no floor.
    if (!(grewBytes > 0) || !(now.free < floorBytes)) continue
    const shortfall = floorBytes - now.free
    const dropped = was.free - now.free
    const bar = Number.isFinite(dropped) && dropped > 0 ? Math.min(shortfall, dropped) : shortfall
    grew.push({ job, bytes: now.bytes, grewBytes, free: now.free, bar })
  }
  if (!grew.length) return []
  // Summed across the running folders: two jobs that grew 6 GB each are why a box 10 GB under the floor is there.
  const totalGrew = grew.reduce((sum, g) => sum + g.grewBytes, 0)
  return grew
    .filter(g => totalGrew >= g.bar)
    .sort((a, b) => b.grewBytes - a.grewBytes)
    .map(g => ({
      job: g.job,
      bytes: g.bytes,
      grewBytes: g.grewBytes,
      freeGb: Math.round(g.free / GiB),
      floorGb: Math.round(floorBytes / GiB),
      detail: `${g.job}'s working folder measured ${gbText(g.bytes)}, ${gbText(g.grewBytes)} of it since the last `
        + `reading, and the box is at ${gbText(g.free)} free against its ${gbText(floorBytes)} floor`,
    }))
}

/** One warning per job per period; space back above the floor clears the timers, per job, since each lands on its own ticket. */
export function folderGrowthWarner(everyMs: number, emit: (g: FolderGrowth) => void,
                                   now: () => number = Date.now):
    (samples: ReadonlyMap<string, FolderSample>, floorBytes: number) => FolderGrowth[] {
  let previous = new Map<string, FolderSample>()
  const lastAt = new Map<string, number>()
  return (samples: ReadonlyMap<string, FolderSample>, floorBytes: number): FolderGrowth[] => {
    const alerts = folderGrowthWarnings(previous, samples, floorBytes)
    previous = new Map(samples)
    const underFloor = [...samples.values()].some(s => s.free < floorBytes)
    if (!underFloor) { lastAt.clear(); return [] }
    const at = now()
    const said: FolderGrowth[] = []
    for (const g of alerts) {
      const last = lastAt.get(g.job)
      if (last !== undefined && at - last < everyMs) continue
      lastAt.set(g.job, at)
      emit(g)
      said.push(g)
    }
    for (const job of [...lastAt.keys()]) if (!samples.has(job)) lastAt.delete(job)
    return said
  }
}

/** A worker's TMPDIR, inside its workspace; the `*` ignore keeps it out of `git status` in a checkout. */
export const WORKER_TMP = '.tmp'
export function workerTmp(workspace: string): string {
  const dir = join(workspace, WORKER_TMP)
  mkdirSync(dir, { recursive: true })
  if (!existsSync(join(dir, '.gitignore'))) writeFileSync(join(dir, '.gitignore'), '*\n')
  return dir
}

/** Our own entries in a nearly full /tmp, untouched for `ageMs`, for the tools that hard-code /tmp over TMPDIR. */
export async function sweepTmp(dir = tmpdir(), ageMs = 6 * 3_600_000): Promise<{ removed: number; kept: number }> {
  const uid = process.getuid?.()
  let removed = 0, kept = 0
  for (const name of readdirSync(dir)) {
    try {
      const st = lstatSync(join(dir, name))
      if (st.uid !== uid || st.isSocket() || Date.now() - st.mtimeMs < ageMs) { kept++; continue }
      await rm(join(dir, name), { recursive: true, force: true })
      removed++
    } catch { kept++ }
  }
  return { removed, kept }
}

/** Rebuildable caches every worker shares through the operator's HOME, cleared by their own tools: `uv cache clean`
 *  waits for an install in flight instead of cutting it, and a venv keeps the files it hard-linked from the cache. */
export const PRESSURE_CACHES: ReadonlyArray<{ dir: string; command: readonly [string, ...string[]] }> = [
  { dir: join(homedir(), '.cache', 'uv'), command: ['uv', 'cache', 'clean'] },
  { dir: join(homedir(), '.npm'), command: ['npm', 'cache', 'clean', '--force'] },
]

/** A small cache stays: the uv cache is also what lets a new venv hard-link instead of copy, so clearing it on every
 *  window under pressure re-downloads torch and can grow the disk (2026-11-18, the box sat under the floor). */
export const CACHE_CLEAR_MIN_BYTES = 2 * 1024 ** 3

/** A missing tool, or a cache still busy at the timeout, waits for the next window; each outcome is said, never silent. */
export async function clearCaches(run: (bin: string, args: string[], o: { timeout: number }) => Promise<unknown> = runGit,
                                  sizeOf: (dir: string) => Promise<number> = dirBytes, caches = PRESSURE_CACHES): Promise<string[]> {
  const said: string[] = []
  for (const { dir, command: [bin, ...args] } of caches) {
    const size = existsSync(dir) ? await sizeOf(dir).catch(() => 0) : 0
    if (size < CACHE_CLEAR_MIN_BYTES) { said.push(`${bin}: ${Math.round(size / 1024 ** 2)} MB, kept`); continue }
    try { await run(bin, args, { timeout: 10 * 60_000 }); said.push(`${bin}: cleared ${Math.round(size / 1024 ** 3)} GB`) } catch (error) {
      said.push(`${bin}: ${(error as { code?: unknown }).code === 'ENOENT' ? 'not installed' : String(error).slice(0, 80)}`)
    }
  }
  return said
}

export interface SweepPressure {
  /** Keep at least this many bytes free on the work root's filesystem; 0 switches the pass off. */
  minFreeBytes?: number
  /** Tickets with a worker session on them: that checkout is in use, and dropping it interrupts an agent. */
  live?: ReadonlySet<string>
  /** Free-bytes reader, injectable so a test can drive a full disk. */
  free?: () => Promise<number>
  /** Tickets some process is running in right now (`ticketsInUse`): a parked worker's venv goes only when none is. */
  inUse?: () => ReadonlySet<string>
  /** Tickets whose agent is working now, between tool calls included: never a venv to take. */
  running?: ReadonlySet<string>
  /** Whether GitHub has a checkout's HEAD on its branch (`pushedTo`); unset, only remote-tracking refs count. */
  pushed?: (checkout: string) => Promise<boolean>
  /**
   * Whether the ticket that owns this directory ended with its pull request merged. A squash-merge rewrites the
   * branch into a SHA no local branch carries and GitHub deletes the branch, so the git tests below call that
   * work unsaved: 24 settled directories, 4 GB, kept forever that way (2026-11-28). Merged says the commits are
   * on the remote; uncommitted edits, a stash and a worktree outside the workspace are not covered and still keep it.
   */
  merged?: (ticketId: string) => boolean
  /** Per-ticket scratch (`<ticket>/.tmp`) cap in bytes; 0 switches the cap pass off. */
  scratchCapBytes?: number
  /** Work-directory mtime, `undefined` when the janitor deleted it mid-sweep; injectable so a test can race it. */
  mtimeOf?: (path: string) => number | undefined
}

/** Per-ticket scratch cap. One live ticket's `.tmp` held 17 GB, three quarters of the box's floor (2026-11-28). */
export const SCRATCH_CAP_DEFAULT_GB = 4

export const scratchCapBytesOf = (cfg: { scratchCapGb?: number }): number =>
  (cfg.scratchCapGb ?? SCRATCH_CAP_DEFAULT_GB) * 1024 ** 3

/**
 * The disk alarm's own text, exported so a test can read it. It is posted on the alert issue every fleet
 * worker is dispatched on, and until agent-inbox#1357 its last line told that worker to run
 * `superagent remedy` — a verb the worker's brief forbids ("never run status, stop, start, restart or
 * remedy against" the live state directory) and its own guard refuses (pi-harness
 * `extensions/worker-signal-guard.ts`, `SUPERAGENT_VERBS`), so the alarm's remedy was a guaranteed
 * mid-ticket refusal. The alert states the operator's repair instead of ordering the worker into it.
 */
export const diskLowAlertBody = (d: DiskHealth, worktreeRoot: string): string => [
  `**${d.freeGb} GB free on the fleet box is under the ${d.floorGb} GB launch floor.**`,
  '',
  `- Work root: \`${worktreeRoot}\`. Launches pause at ${Math.round(d.floorGb / 2)} GB.`,
  '- The engine swept settled checkouts, per-ticket scratch and the shared caches; `engine.log` lines',
  '  `worktree.pressure_sweep` and `worktree.swept` say what each pass took and what it refused to take.',
  '- `health.json` carries this as its `disk` block, and the panel shows the number beside the worker load.',
  `- A worker's part is to report the number in \`ticket_report\` and keep big downloads off the box: a worker`,
  '  session is refused by its own guard if it runs `superagent status/stop/start/restart/remedy` against the',
  `  live state directory. \`superagent remedy\` is an operator command, run from the operator's own shell.`,
].join('\n')

/** The judge-stall alarm's last lines, exported for the same test (the same hazard, second instance). */
export const JUDGE_STALL_ALERT_TAIL = [
  'The panel shows the same numbers at `/api/state` (`lastDecisionAgeSec`), and `health.json` carries them as a failing part.',
  'The router\u2019s own recovery reaps a session that answers nothing, opens another, and feeds it the evals owed; the',
  '`recovery` line above is its live state, not a promise about this pass.',
  '`superagent restart` rebuilds the judge session and adopts every worker; it is an operator command, and a',
  'worker session is refused by its own guard for running it, so a worker reports the numbers above in',
  '`ticket_report` instead.',
].join('\n')

/**
 * Delete the oldest entries of a ticket's scratch directory until it fits `capBytes`; oldest first, because a
 * worker reads what it wrote last. The `.gitignore` guard stays, and an entry that refuses to go is kept.
 */
export async function capScratch(dir: string, capBytes: number,
                                 sizeOf: (dir: string) => Promise<number> = dirBytes): Promise<{ removed: string[], bytes: number }> {
  const removed: string[] = []
  let bytes = await sizeOf(dir).catch(() => 0)
  if (!(capBytes > 0) || bytes <= capBytes) return { removed, bytes: 0 }
  let entries: { name: string; at: number }[]
  try { entries = readdirSync(dir).filter(n => n !== '.gitignore').map(n => {
    try { return { name: n, at: lstatSync(join(dir, n)).mtimeMs } } catch { return { name: n, at: Number.POSITIVE_INFINITY } }
  }) } catch { return { removed, bytes: 0 } }
  let freed = 0
  for (const e of entries.sort((a, b) => a.at - b.at)) {
    if (bytes <= capBytes) break
    const size = await sizeOf(join(dir, e.name)).catch(() => 0)
    try { await rm(join(dir, e.name), { recursive: true, force: true }) } catch { continue }
    removed.push(e.name); bytes -= size; freed += size
  }
  return { removed, bytes: freed }
}

/** A worker pushes to a token URL, which moves no remote-tracking ref, so `--not --remotes` calls its pushed branch
 *  unsaved: 7 of 9 sampled "unpushed" workspaces were on GitHub (2026-11-18). GitHub's compare decides; any doubt,
 *  including a 404 for a branch GitHub never saw, answers false and the checkout is kept. */
export const pushedTo = (gh: (args: string[]) => Promise<string>) => async (dir: string): Promise<boolean> => {
  try {
    const git = async (...args: string[]): Promise<string> => (await runGit('git', ['-C', dir, ...args], { timeout: 10_000 })).stdout.trim()
    const repo = /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(await git('remote', 'get-url', 'origin'))?.[1]
    const branch = await git('branch', '--show-current')
    if (!repo || !branch) return false
    const status = (await gh(['api', `repos/${repo}/compare/${await git('rev-parse', 'HEAD')}...${encodeURIComponent(branch)}`, '--jq', '.status'])).trim()
    return status === 'identical' || status === 'ahead'
  } catch { return false }
}

/** The tickets whose work is on GitHub by GitHub's own word: the ticket ended with its pull request merged. */
export const mergedWorktrees = (tickets: readonly Ticket[]): Set<string> =>
  new Set(tickets.filter(t => t.ended?.outcome === 'merged').map(t => t.id))

const SHELLS = new Set(['bash', 'sh', 'dash', 'zsh', 'fish'])
/** A shell or the agent itself sits in its workspace while it waits; only what they started is using it. */
const WAITING = new Set([...SHELLS, 'pi', 'tmux', 'herdr', 'sleep', 'tee'])

/** Ticket directories a process works in now: its cwd or command line is inside one. The agent's own servers (a
 *  non-shell child of `pi`, such as its MCP servers, and their children) do not count; a job does, whether it runs
 *  under a tool call's shell or on its own after that shell exited. Linux `/proc`; elsewhere, none. */
export function ticketsInUse(root: string, proc = '/proc'): Set<string> {
  const used = new Set<string>()
  // /proc answers real paths; a command line may carry the configured one.
  const prefixes = [...new Set([root, (() => { try { return realpathSync(root) } catch { return root } })()])].map(r => `${r.replace(/\/$/, '')}/`)
  const note = (text: string): void => {
    for (const prefix of prefixes) {
      for (let i = text.indexOf(prefix); i >= 0; i = text.indexOf(prefix, i + 1)) used.add(text.slice(i + prefix.length).split(/[/\s\0]/)[0]!)
    }
  }
  let pids: string[] = []
  try { pids = readdirSync(proc).filter(p => /^\d+$/.test(p)) } catch { return used }
  const tree = new Map<string, { comm: string; ppid: string }>()
  for (const pid of pids) {
    try {
      const stat = readFileSync(join(proc, pid, 'stat'), 'utf8')
      tree.set(pid, { comm: readFileSync(join(proc, pid, 'comm'), 'utf8').trim(), ppid: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1] ?? '' })
    } catch { /* gone */ }
  }
  const agentServer = (pid: string): boolean => {
    for (let me = pid, hops = 0; hops < 64; hops++) {
      const self = tree.get(me), parent = self && tree.get(self.ppid)
      if (!self || !parent) return false
      if (parent.comm === 'pi') return !SHELLS.has(self.comm)
      me = self.ppid
    }
    return false
  }
  for (const [pid, { comm }] of tree) {
    if (WAITING.has(comm) || agentServer(pid)) continue
    try {
      note(`${readlinkSync(join(proc, pid, 'cwd'))}/`)
      note(readFileSync(join(proc, pid, 'cmdline'), 'utf8'))
    } catch { /* not ours to read */ }
  }
  return used
}

/** Every git checkout in a ticket's workspace: the ticket directory, `repo`, or a clone named for its repository
 *  (`widget`, `repos/widget`, `worktrees/widget/<branch>`), which is the layout most tickets on the box use and the
 *  one the sweeps never saw (2026-11-18): the pressure pass skipped it, and the settled pass called it bare and deleted
 *  it without asking git. Real directories only, so a symlink never leads a delete outside the workspace.
 *  Exported for the patch archive, which has to look in the same nested clones the sweep looks in (#1304). */
export function checkoutsIn(dir: string, depth = 3): string[] {
  if (existsSync(join(dir, '.git'))) return [dir]
  if (depth === 0) return []
  let names: string[] = []
  try { names = readdirSync(dir) } catch { return [] }
  return names
    .filter(n => n !== '.venv' && n !== 'node_modules' && n !== WORKER_TMP && realDirectory(join(dir, n)))
    .flatMap(n => checkoutsIn(join(dir, n), depth - 1))
}

const realDirectory = (path: string): boolean => { try { return lstatSync(path).isDirectory() } catch { return false } }

/** One checkout that holds work keeps the whole workspace: its clones may be each other's worktrees. */
async function holdsWork(checkouts: readonly string[], pushed?: (checkout: string) => Promise<boolean>, home?: string,
                         mergedPull = false): Promise<boolean> {
  for (const c of checkouts) if (await unsafeCheckout(c, pushed, home, mergedPull)) return true
  return false
}

/** Workspaces another workspace's clone borrows git objects from (`objects/info/alternates`, as `clone --reference`
 *  writes): deleting one breaks the borrower. On 2026-11-18 two clones on the box read `bad object HEAD` that way. */
export function lenders(root: string, names: readonly string[]): Set<string> {
  const lent = new Set<string>()
  const real = (path: string): string => { try { return realpathSync(path) } catch { return resolve(path) } }
  const prefix = `${real(root)}/`
  for (const name of names) {
    for (const c of checkoutsIn(join(root, name))) {
      const objects = join(c, '.git', 'objects')
      let lines: string[] = []
      try { lines = readFileSync(join(objects, 'info', 'alternates'), 'utf8').split('\n').map(l => l.trim()).filter(Boolean) } catch { continue }
      for (const line of lines) {
        const target = real(resolve(objects, line))
        const owner = target.startsWith(prefix) ? target.slice(prefix.length).split('/')[0] : undefined
        if (owner && owner !== name) lent.add(owner)
      }
    }
  }
  return lent
}

/** Deleting a checkout must never delete work: commits on no remote, uncommitted edits, a stash, or a new file git
 *  does not ignore (an agent's uncommitted script or note, and the agent may come back for it). Ignored files — the
 *  .venv, build output, downloaded models — do not count: they are rebuilt. A git that cannot answer is unsafe, and
 *  so is a repository with a second worktree: deleting either side breaks the other. */
async function unsafeCheckout(dir: string, pushed?: (checkout: string) => Promise<boolean>, home?: string,
                              mergedPull = false): Promise<boolean> {
  if (!mergedPull && await unpushedCommits(dir) > 0 && !(await pushed?.(dir))) return true
  for (const args of [['status', '--porcelain'], ['stash', 'list']]) {
    try {
      if ((await runGit('git', ['-C', dir, ...args], { timeout: 20_000 })).stdout.trim().length > 0) return true
    } catch { return true }
  }
  // A worktree whose other half lives in another workspace breaks when this one goes. Inside the same workspace they
  // go together: 39 of the checkouts the sweep kept on 2026-11-18 were a worker's own `worktrees/<repo>/<branch>`.
  try {
    const { stdout } = await runGit('git', ['-C', dir, 'worktree', 'list', '--porcelain'], { timeout: 20_000 })
    const trees = stdout.split('\n').filter(l => l.startsWith('worktree ') && existsSync(l.slice(9))).map(l => l.slice(9))
    if (home === undefined ? trees.length > 1 : trees.some(t => !within(t, home))) return true
  } catch { return true }
  return false
}

const within = (path: string, dir: string): boolean => {
  const real = (p: string): string => { try { return realpathSync(p) } catch { return resolve(p) } }
  const [p, d] = [real(path), real(dir)]
  return p === d || p.startsWith(`${d}/`)
}

/**
 * Commits on this checkout that exist on no remote. An unreadable checkout reads as unpushed and is kept:
 * the sweep frees disk, it never frees work it could not read. Asynchronous because the synchronous version
 * held the router's event loop for 47 s on a live start (47 checkouts, measured), and the first tick waited.
 */
async function unpushedCommits(dir: string): Promise<number> {
  try {
    // An unborn HEAD (a clone of an empty repository, a checkout mid-clone) reads as unpushed and is kept.
    await runGit('git', ['-C', dir, 'rev-parse', '--verify', '-q', 'HEAD'], { timeout: 10_000 })
    const { stdout } = await runGit('git', ['-C', dir, 'rev-list', '--count', 'HEAD', '--not', '--remotes'], { timeout: 10_000 })
    return Number(stdout.trim())
  } catch { return 1 }
}

/**
 * Measured live: a ticket checkout is about 570 MB, 75 of them, 43 GB, and nothing ever deleted one. Keep
 * the newest settled ones for the audit trail; delete older ones only when the work inside is on a remote.
 * A non-directory in the root is a stray to skip, never a crash: a log file left there threw ENOTDIR from
 * readdirSync on 2026-11-11, the sweep ran every intake, and the unhandled rejection killed every tick for 25 min.
 */
function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory() } catch { return false }
}

/** Idle age before a work-root scratch file is deleted: a day, not sweepTmp's 6 h, because a worker writes these as it runs. */
export const STRAY_MAX_AGE_MS = 24 * 3_600_000

/** Delete idle plain files from the work root, report the refusals. Skipping non-directories fixed the 2026-11-11
 *  ENOTDIR crash but left them forever: the same four warned `worktree.strays` on every router start for days
 *  (agent-inbox#887). Refusals keep the count, so the WARN still means something a person should look at. */
export async function pruneRootScratch(root: string, now = Date.now(),
                                       ageMs = STRAY_MAX_AGE_MS): Promise<{ removed: string[], kept: number }> {
  const removed: string[] = []
  let kept = 0
  let names: string[]
  try { names = readdirSync(root) } catch { return { removed, kept } }
  for (const name of names) {
    const path = join(root, name)
    let st
    try { st = lstatSync(path) } catch { kept++; continue }
    if (st.isDirectory()) continue
    if (!st.isFile() || now - st.mtimeMs < ageMs) { kept++; continue }
    try { await rm(path, { force: true }); removed.push(name) } catch { kept++ }
  }
  return { removed, kept }
}

export async function sweepWorktrees(root: string, open: ReadonlySet<string> | (() => ReadonlySet<string>), keep: number,
                                     maxBytes = 200 * 1024 ** 3, sizeOf: (dir: string) => Promise<number> = dirBytes,
                                     pressure: SweepPressure = {}): Promise<SweepReport> {
  // Asked at each delete: the sweep runs beside the passes, and a ticket can reopen while it runs.
  const isOpen = (name: string): boolean => (typeof open === 'function' ? open() : open).has(name)
  const report: SweepReport = {
    removed: 0, keptWork: 0, checkouts: 0, bare: 0, empty: 0, strays: 0, straysRemoved: [], keptWorkIds: [],
    clonesDropped: 0, venvsDropped: 0, lent: 0, scratchRemoved: 0, scratchKept: 0, mergedRemoved: 0,
  }
  let names: string[]
  try { names = readdirSync(root) } catch { return report }
  const dirs = names.filter(name => isDirectory(join(root, name)))
  // Pruned before the count below, so a merely dirty root stops warning.
  const pruned = await pruneRootScratch(root)
  report.straysRemoved = pruned.removed
  report.strays = pruned.kept
  names = names.filter(name => !report.straysRemoved.includes(name))
  const lent = lenders(root, dirs)
  const borrowedFrom = (name: string): boolean => { if (!lent.has(name)) return false; report.lent++; return true }
  const mtimeOf = pressure.mtimeOf ?? mtimeIfPresent
  const settled = dirs
    .filter(name => !isOpen(name))
    .map(name => ({ name, at: mtimeOf(join(root, name)) }))
    .filter((e): e is { name: string, at: number } => e.at !== undefined)
    .sort((a, b) => b.at - a.at)
  for (const [index, entry] of settled.entries()) {
    const dir = join(root, entry.name)
    const checkouts = checkoutsIn(dir)
    if (index < keep) { if (checkouts.length) report.checkouts++; continue }
    if (!checkouts.length) {
      const contents = contentsIfPresent(dir)
      if (contents === undefined) continue // gone beside the sweep: nothing to count, nothing to delete
      if (contents.length === 0) report.empty++; else report.bare++
    }
    const mergedPull = pressure.merged?.(entry.name) === true
    if (await holdsWork(checkouts, pressure.pushed, dir, mergedPull)) { report.keptWork++; report.keptWorkIds.push(entry.name); continue }
    if (isOpen(entry.name) || borrowedFrom(entry.name)) continue
    try { await rm(dir, { recursive: true, force: true }); report.removed++; if (mergedPull) report.mergedRemoved++ } catch { /* a busy checkout lives to the next start */ }
  }
  // Scratch lives beside the checkout, inside the ticket directory, so the passes above never touch it. The cap
  // runs on every sweep and not only under the floor: a box at 25 GB free must not wait for the floor to say so,
  // while a ticket with a worker on it keeps every byte, because its agent is writing there now.
  const cap = pressure.scratchCapBytes ?? 0
  if (cap > 0) {
    const live = pressure.live ?? new Set<string>()
    const running = pressure.running ?? live
    for (const name of dirs) {
      const scratch = join(root, name, WORKER_TMP)
      if (!existsSync(scratch)) continue
      if (live.has(name) || running.has(name)) { report.scratchKept += await sizeOf(scratch).catch(() => 0); continue }
      report.scratchRemoved += (await capScratch(scratch, cap, sizeOf)).bytes
    }
  }
  // The count is not the cost: measured 2026-11-11, the kept set was 58 GB because one build tree is 15 GB.
  // Settled checkouts, oldest first, go over the count as well until the root fits the budget.
  // An infinite budget skips the pass: it sizes every workspace with `du`, minutes on a full box (2026-11-18).
  const kept = Number.isFinite(maxBytes) ? names.filter(name => isDirectory(join(root, name))).map(name => ({ name, at: safeMtime(join(root, name)) })) : []
  let bytes = 0
  for (const e of kept) bytes += await sizeOf(join(root, e.name))
  for (const e of kept.filter(e => !isOpen(e.name)).sort((a, b) => a.at - b.at)) {
    if (bytes <= maxBytes) break
    const dir = join(root, e.name)
    const mergedPull = pressure.merged?.(e.name) === true
    if (await holdsWork(checkoutsIn(dir), pressure.pushed, dir, mergedPull)) { report.keptWork++; report.keptWorkIds.push(e.name); continue }
    const size = await sizeOf(dir)
    if (isOpen(e.name) || borrowedFrom(e.name)) continue
    try { await rm(dir, { recursive: true, force: true }); report.removed++; if (mergedPull) report.mergedRemoved++; bytes -= size } catch { /* next sweep's problem */ }
  }
  // Free space, not the count, is what kills a box. The two passes above touch settled tickets only, and 42 of
  // the 49 workspaces that filled lookbook sat on OPEN tickets, so under a floor the CHECKOUT of a live ticket
  // with no worker on it goes too: the code is on GitHub and the next launch re-clones it, while the ticket
  // directory with its reports, notes and inbox stays for a reopened issue. Oldest first, until the floor is met.
  const minFree = pressure.minFreeBytes ?? 0
  if (minFree > 0) {
    const live = pressure.live ?? new Set<string>()
    const free = pressure.free ?? (() => freeBytesOf(root))
    // Settled tickets inside the keep count too: under the floor the count is a luxury, and their code is on GitHub.
    const idle = dirs.filter(name => !live.has(name))
      .map(name => ({ name, at: safeMtime(join(root, name)) }))
      .sort((a, b) => a.at - b.at)
    for (const e of idle) {
      if (await free() >= minFree) break
      await rm(join(root, e.name, WORKER_TMP), { recursive: true, force: true }).catch(() => {})
      const checkouts = checkoutsIn(join(root, e.name))
      if (!checkouts.length) continue
      const mergedPull = pressure.merged?.(e.name) === true
      if (await holdsWork(checkouts, pressure.pushed, join(root, e.name), mergedPull)) {
        // The work stays; its environments do not: a .venv is rebuilt from the lock file, and one was 7.6 GB.
        for (const c of checkouts) {
          if (!existsSync(join(c, '.venv'))) continue
          await rm(join(c, '.venv'), { recursive: true, force: true }).then(() => { report.venvsDropped++ }, () => {})
        }
        report.keptWork++; report.keptWorkIds.push(e.name)
        continue
      }
      if (borrowedFrom(e.name)) continue
      for (const c of checkouts) {
        try { await rm(c, { recursive: true, force: true }); report.clonesDropped++ } catch { /* busy: the next sweep */ }
      }
    }
    // Still short: a parked worker's environments, oldest first, when nothing it started is running there. The agent
    // keeps its code and notes; `uv run` rebuilds the venv on its next command. One parked venv was 12.4 GB (2026-11-18).
    const inUse = pressure.inUse?.() ?? new Set<string>()
    const running = pressure.running ?? live
    const parked = dirs.filter(name => live.has(name) && !running.has(name) && !inUse.has(name))
      .map(name => ({ name, at: safeMtime(join(root, name)) }))
      .sort((a, b) => a.at - b.at)
    for (const e of parked) {
      if (await free() >= minFree) break
      for (const c of checkoutsIn(join(root, e.name))) {
        if (!existsSync(join(c, '.venv'))) continue
        await rm(join(c, '.venv'), { recursive: true, force: true }).then(() => { report.venvsDropped++ }, () => {})
      }
    }
    const now = await free()
    if (now !== Infinity) report.freeGb = Math.round(now / 1024 ** 3)
  }
  return report
}

function safeMtime(path: string): number {
  try { return statSync(path).mtimeMs } catch { return 0 }
}

/** Its mtime, or `undefined` when the path cannot be statted: a directory the janitor just took is skipped, not fatal. */
function mtimeIfPresent(path: string): number | undefined {
  try { return statSync(path).mtimeMs } catch { return undefined }
}

/** Its entries, or `undefined` when the directory cannot be read: the janitor took it after this pass listed it — the ENOENT that ended a low-disk pass on 2026-12-10 (agent-inbox#1618). */
function contentsIfPresent(dir: string): string[] | undefined {
  try { return readdirSync(dir) } catch { return undefined }
}

/** `du -sk`: a 30 GB tree in milliseconds; a vanished or unreadable dir counts as free, so it is never the reason to delete a neighbour. */
async function dirBytes(dir: string): Promise<number> {
  try { return Number((await runGit('du', ['-sk', dir], { encoding: 'utf8', timeout: 30_000 })).stdout.split('\t')[0]) * 1024 } catch { return 0 }
}

/** Read at every launch, so a rotated token lands on the next worker without a router restart. */
function workerToken(file: string, warn: (event: string, fields: Record<string, unknown>) => void): string | undefined {
  try {
    const token = readFileSync(file, 'utf8').trim()
    if (!token) throw new Error('empty')
    return token
  } catch (error) {
    warn('worker.token_unreadable', { file, error: String(error).slice(0, 120) })
    return undefined
  }
}

export const awaitsAHumanState = (state: string): boolean => state === 'blocked' || state === 'waiting'

/**
 * Tickets to retire because the thread already has an older ticket with a live worker.
 *
 * Measured 2026-11-10 on issue 145: ticket 7db2a21c's assignment ended at 08:35, a new trigger opened ticket
 * 69548839 at 08:36 (both correct), and at 16:44 a trigger re-dispatched the OLD ticket while the new one was
 * already running. Two open tickets, one issue, two agents in two work dirs, both publishing pull requests.
 *
 * An intake filter cannot fix this: a thread legitimately carries several open tickets over its life, and
 * triggers for a live thread are how a human's answer and follow-ups reach the running worker. Proven by
 * extension.spec.ts: refusing triggers killed both the answer-restart and the follow-up path.
 *
 * The invariant lives at dispatch: at most one ticket per thread may have a live worker. Earliest worker wins,
 * ties break on id, so the sweep does not move under a rerun.
 */
export function duplicateLiveTickets(
  open: readonly Ticket[],
  liveWorkers: readonly { ticketId?: string }[],
): string[] {
  const live = new Set(liveWorkers.map(w => w.ticketId).filter(Boolean) as string[])
  const started = (t: Ticket): string =>
    t.assignments[t.assignments.length - 1]?.startedAt ?? t.createdAt
  const byThread = new Map<string, Ticket[]>()
  for (const t of open) {
    if (!live.has(t.id)) continue
    for (const c of t.channels) {
      const list = byThread.get(c.thread) ?? []
      list.push(t)
      byThread.set(c.thread, list)
    }
  }
  const stop = new Set<string>()
  for (const list of byThread.values()) {
    if (list.length < 2) continue
    const keep = [...list].sort((a, b) => (started(a) < started(b) ? -1 : started(a) > started(b) ? 1 : a.id < b.id ? -1 : 1))[0]!
    for (const t of list) if (t.id !== keep.id) stop.add(t.id)
  }
  return [...stop]
}

/**
 * Tickets whose assignment is `running` in the store while no worker runs it.
 *
 * Measured 2026-11-10: after a restart the router adopted two sessions, both agents went idle, their live
 * entries went with the idle sessions, and the tickets stayed `running` in the store for 7 hours. Every sweep
 * in the router walks the live workers — the quiet rule included — so an assignment that outlived its worker
 * is invisible to all of them: 2 of 8 launch slots held by a corpse, the ticket un-dispatchable, the agents
 * idle in tabs nobody talks to.
 *
 * Not a queued launch: releasing one does nothing (the core ends only a running assignment), and its age read
 * as the ticket's, so every relaunch of an old ticket was "stale" on its first pass. Measured 2026-11-11: all
 * 482 warnings this sweep had logged were queued launches. A stuck launch queue is the health check's to say.
 *
 * The report is respected: a worker that told the fleet it awaits a human is parked, not stale, and the answer
 * path owns it. `graceMs` keeps a launch that has not registered yet out of the sweep.
 */
export function stalledTickets(
  open: readonly Ticket[],
  liveWorkers: readonly { ticketId?: string }[],
  nowMs: number,
  graceMs: number,
): string[] {
  const live = new Set(liveWorkers.map(w => w.ticketId).filter(Boolean) as string[])
  const out: string[] = []
  for (const t of open) {
    const a = t.assignments[t.assignments.length - 1]
    if (!a || live.has(t.id)) continue
    if (awaitsAHumanState(String(a.report?.state ?? ''))) continue
    if (a.state !== 'running') continue
    // No start time, no window: this is the boot race (the assignment was marked running and the router died
    // before the launch was recorded), and boot recovery owns it. Measured as the ticket's age it fires every
    // tick forever — 480 'stalled' warnings a day of one ticket, 2026-11-11 — and releasing on every tick is not a remedy.
    if (!a.startedAt) continue
    const started = Date.parse(a.startedAt)
    if (!Number.isFinite(started) || nowMs - started < graceMs) continue
    out.push(t.id)
  }
  return out
}

/** The panel's POST secret, made once per state directory: pause and stop are writes, and localhost is not a credential. */
export function panelToken(dataDir: string): string {
  const file = join(dataDir, 'panel-token')
  try { const seen = readFileSync(file, 'utf8').trim(); if (seen) return seen } catch { /* the first start makes it */ }
  const secret = createHash('sha256').update(`${randomUUID()}:${Date.now()}`).digest('hex').slice(0, 32)
  writeFileSync(file, secret, { mode: 0o600 })
  return secret
}

/**
 * A number the operator set, or nothing when they set nothing. Garbage fails at startup: a NaN tick
 * interval becomes a 1ms loop, a NaN worker cap silences the fleet, and neither says why.
 */
function positiveNumber(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number, got "${raw}"`)
  return value
}

/**
 * The same refusal for a knob whose `0` is a setting and not a typo. `config.example.env` sells the lease's
 * rollback as `PI_SUPERAGENT_WORKER_LEASE_MINUTES=0`, and read with `positiveNumber` that line refused the
 * start: the lever an operator reaches for to turn a shipped rule off was the one lever that stopped the
 * router booting at all. Garbage and negatives still fail — a broken clock is the reason for the refusal.
 */
function zeroableNumber(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be a positive number, 0 to disable, got "${raw}"`)
  return value
}

/** A session is the router only when the start script says so; for every other session this is null. */
/**
 * The keys `config.env` may carry: every `PI_SUPERAGENT_*` key this build reads, plus the declared
 * internals below. scripts/superagent checks every config.env key against this list and names an unknown
 * one with its nearest setting, because `PI_SUPERAGENT_MAX_WORKER=14` used to export, apply to nothing,
 * and say nothing (agent-inbox#2146). test/config-knobs.spec.ts pins the list against the keys the code
 * actually reads — a hand-kept copy is the fault this file's own comments name.
 */
export const KNOWN_ENV_KEYS: readonly string[] = [
  'PI_SUPERAGENT_ALERT_ISSUE',,
  'PI_SUPERAGENT_ALERT_REPO',,
  'PI_SUPERAGENT_ALLOWED',,
  'PI_SUPERAGENT_ALLOW_DELEGATION',,
  'PI_SUPERAGENT_ALLOW_DIRTY',,
  'PI_SUPERAGENT_BLOCKED',,
  'PI_SUPERAGENT_BOTS',,
  'PI_SUPERAGENT_CLAIMS_FILE',,
  'PI_SUPERAGENT_CREDENTIAL_HELPER',,
  'PI_SUPERAGENT_DISK_LOW_EVERY_MS',,
  'PI_SUPERAGENT_ENV_OVERRIDE',,
  'PI_SUPERAGENT_FOLDER_WARN_EVERY_MS',,
  'PI_SUPERAGENT_FOLDER_WATCH_MS',,
  'PI_SUPERAGENT_FREE_MODELS',,
  'PI_SUPERAGENT_FRESHNESS_REDISPATCH_HOURS',,
  'PI_SUPERAGENT_GITHUB_REPO',,
  'PI_SUPERAGENT_GITHUB_SELF',,
  'PI_SUPERAGENT_GITHUB_TOKEN_FILE',,
  'PI_SUPERAGENT_GRACE',,
  'PI_SUPERAGENT_GREEN_COMMAND',,
  'PI_SUPERAGENT_HEALTH_STALE_MIN',,
  'PI_SUPERAGENT_HERDR',,
  'PI_SUPERAGENT_HERDR_BIN',,
  'PI_SUPERAGENT_HERDR_WORKSPACE',,
  'PI_SUPERAGENT_HOME_REPO',,
  'PI_SUPERAGENT_ISSUE',,
  'PI_SUPERAGENT_JUDGE_EXTENSIONS',,
  'PI_SUPERAGENT_JUDGE_READY_MS',,
  'PI_SUPERAGENT_JUDGE_REOPEN_WINDOW_MS',,
  'PI_SUPERAGENT_JUDGE_RETRIES',,
  'PI_SUPERAGENT_JUDGE_RETRY_DELAY_MS',,
  'PI_SUPERAGENT_JUDGE_SETTLE_GRACE_MS',,
  'PI_SUPERAGENT_JUDGE_STALL_MS',,
  'PI_SUPERAGENT_JUDGE_STALL_REPORT_MS',,
  'PI_SUPERAGENT_JUDGE_THINKING',,
  'PI_SUPERAGENT_KEEP_ISSUES_OPEN',,
  'PI_SUPERAGENT_KEEP_WORKTREES',,
  'PI_SUPERAGENT_LAUNCH_DRAIN_MS',,
  'PI_SUPERAGENT_MAX_WORKERS',,
  'PI_SUPERAGENT_MERGE_FLOOR_MIN',,
  'PI_SUPERAGENT_MERGE_SURFACE',,
  'PI_SUPERAGENT_MIN_FREE_GB',,
  'PI_SUPERAGENT_MODEL',,
  'PI_SUPERAGENT_PAID',,
  'PI_SUPERAGENT_PAID_AGENT_DIR',,
  'PI_SUPERAGENT_PAID_CAP_ACCOUNT_MONTH_USD',,
  'PI_SUPERAGENT_PAID_CAP_ASSIGNMENT_USD',,
  'PI_SUPERAGENT_PAID_CAP_DAY_USD',,
  'PI_SUPERAGENT_PAID_CAP_DELEGATION_USD',,
  'PI_SUPERAGENT_PAID_CONCURRENCY',,
  'PI_SUPERAGENT_PAID_GRANT',,
  'PI_SUPERAGENT_PAID_GRANTS_PER_TICKET_DAY',,
  'PI_SUPERAGENT_PAID_LEDGER',,
  'PI_SUPERAGENT_PAID_MODEL',,
  'PI_SUPERAGENT_PAID_MODELS',,
  'PI_SUPERAGENT_PAID_MODEL_GRANTS',,
  'PI_SUPERAGENT_PAID_MODEL_LIMIT_USD',,
  'PI_SUPERAGENT_PAID_SEAT_FILE',,
  'PI_SUPERAGENT_PANEL_HOSTS',,
  'PI_SUPERAGENT_PANEL_PORT',,
  'PI_SUPERAGENT_PANEL_TOKEN_ALL',,
  'PI_SUPERAGENT_PREPARE',,
  'PI_SUPERAGENT_PULL_READS_PER_TICK',,
  'PI_SUPERAGENT_PULL_READ_BUDGET_MS',,
  'PI_SUPERAGENT_READY_WAIT',,
  'PI_SUPERAGENT_REGRANT_CAP',,
  'PI_SUPERAGENT_REGRANT_JUDGE_BACKLOG',,
  'PI_SUPERAGENT_REPO',,
  'PI_SUPERAGENT_REPORT_CAP',,
  'PI_SUPERAGENT_RESTART_COOLDOWN_MIN',,
  'PI_SUPERAGENT_REVISION_ASK_BOUND',,
  'PI_SUPERAGENT_ROLE',,
  'PI_SUPERAGENT_SCRATCH_CAP_GB',,
  'PI_SUPERAGENT_SDK_PATH',,
  'PI_SUPERAGENT_SELF',,
  'PI_SUPERAGENT_SESSION',,
  'PI_SUPERAGENT_SESSION_ID',,
  'PI_SUPERAGENT_SOURCE_STAFF_BOUND',,
  'PI_SUPERAGENT_STATE',,
  'PI_SUPERAGENT_SWEEP_EVAL_BOUND',,
  'PI_SUPERAGENT_SWEEP_REEVAL_MINUTES',,
  'PI_SUPERAGENT_TICKET',,
  'PI_SUPERAGENT_TICK_ABANDON_MS',,
  'PI_SUPERAGENT_TICK_MS',,
  'PI_SUPERAGENT_TICK_STALL_MS',,
  'PI_SUPERAGENT_TICK_STALL_REPORT_MS',,
  'PI_SUPERAGENT_WAKE_DEFAULT_HOURS',,
  'PI_SUPERAGENT_WATCHED_CHECKOUTS',,
  'PI_SUPERAGENT_WATCH_REPO_ASKS',,
  'PI_SUPERAGENT_WORKER_CPUS',,
  'PI_SUPERAGENT_WORKER_DEADLINE_HOURS',,
  'PI_SUPERAGENT_WORKER_DEADLINE_REPEAT_MINUTES',,
  'PI_SUPERAGENT_WORKER_DIR',,
  'PI_SUPERAGENT_WORKER_IDLE_PARK_MINUTES',,
  'PI_SUPERAGENT_WORKER_LEASE_MINUTES',,
  'PI_SUPERAGENT_WORKER_LIMITS',,
  'PI_SUPERAGENT_WORKER_MEMORY_GB',,
  'PI_SUPERAGENT_WORKER_QUIET_MINUTES',,
  'PI_SUPERAGENT_WORKER_SESSION',,
  'PI_SUPERAGENT_WORKER_SPIN_TURNS',,
  'PI_SUPERAGENT_WORKER_STALL_MINUTES',,
  'PI_SUPERAGENT_WORKER_STALL_REPORT_MINUTES',,
  'PI_SUPERAGENT_WORKER_START_MS',,
  'PI_SUPERAGENT_WORKER_TASKS',,
  'PI_SUPERAGENT_WORKER_TOKEN_FILE',,
  'PI_SUPERAGENT_WORKER_TOKEN_FILES',,
  'PI_SUPERAGENT_WORKSPACE',,
  'PI_SUPERAGENT_WORKTREES',,
  'PI_SUPERAGENT_WORK_BUDGET_GB',
]

/** The internals in that list: stamped by the launcher into every child, never set from `config.env`. */
export const INTERNAL_ENV_KEYS: readonly string[] = [
  'PI_SUPERAGENT_ROLE',
  'PI_SUPERAGENT_STATE',
  'PI_SUPERAGENT_SESSION_ID',
  'PI_SUPERAGENT_HERDR_BIN',
  'PI_SUPERAGENT_WORKER_SESSION',
  'PI_SUPERAGENT_WORKER_DIR',
  'PI_SUPERAGENT_WORKSPACE',
  'PI_SUPERAGENT_TICKET',
  'PI_SUPERAGENT_ISSUE',
  'PI_SUPERAGENT_ENV_OVERRIDE',
  'PI_SUPERAGENT_SDK_PATH',
  'PI_SUPERAGENT_REPO',
  'PI_SUPERAGENT_PAID_GRANT',
]

export function configFrom(env: NodeJS.ProcessEnv): RouterConfig | null {
  if (env.PI_SUPERAGENT_ROLE !== 'router') return null
  const dataDir = env.PI_SUPERAGENT_STATE
  if (!dataDir) throw new Error('PI_SUPERAGENT_STATE is required for role=router')
  const maxWorkers = positiveNumber('PI_SUPERAGENT_MAX_WORKERS', env.PI_SUPERAGENT_MAX_WORKERS)
  const tickMs = positiveNumber('PI_SUPERAGENT_TICK_MS', env.PI_SUPERAGENT_TICK_MS)
  const launchDrainMs = positiveNumber('PI_SUPERAGENT_LAUNCH_DRAIN_MS', env.PI_SUPERAGENT_LAUNCH_DRAIN_MS)
  const tickStallMs = positiveNumber('PI_SUPERAGENT_TICK_STALL_MS', env.PI_SUPERAGENT_TICK_STALL_MS)
  const tickStallReportMs = positiveNumber('PI_SUPERAGENT_TICK_STALL_REPORT_MS', env.PI_SUPERAGENT_TICK_STALL_REPORT_MS)
  const tickAbandonMs = positiveNumber('PI_SUPERAGENT_TICK_ABANDON_MS', env.PI_SUPERAGENT_TICK_ABANDON_MS)
  const pullReadsPerTick = positiveNumber('PI_SUPERAGENT_PULL_READS_PER_TICK', env.PI_SUPERAGENT_PULL_READS_PER_TICK)
  const pullReadBudgetMs = positiveNumber('PI_SUPERAGENT_PULL_READ_BUDGET_MS', env.PI_SUPERAGENT_PULL_READ_BUDGET_MS)
  const mergeFloorMin = positiveNumber('PI_SUPERAGENT_MERGE_FLOOR_MIN', env.PI_SUPERAGENT_MERGE_FLOOR_MIN)
  const panelPort = positiveNumber('PI_SUPERAGENT_PANEL_PORT', env.PI_SUPERAGENT_PANEL_PORT)
  const panelHosts = (env.PI_SUPERAGENT_PANEL_HOSTS ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const panelTokenAll = env.PI_SUPERAGENT_PANEL_TOKEN_ALL === '1'
  const keepWorktrees = positiveNumber('PI_SUPERAGENT_KEEP_WORKTREES', env.PI_SUPERAGENT_KEEP_WORKTREES)
  const minFreeGb = positiveNumber('PI_SUPERAGENT_MIN_FREE_GB', env.PI_SUPERAGENT_MIN_FREE_GB)
  const scratchCapGb = positiveNumber('PI_SUPERAGENT_SCRATCH_CAP_GB', env.PI_SUPERAGENT_SCRATCH_CAP_GB)
  const diskLowEveryMs = positiveNumber('PI_SUPERAGENT_DISK_LOW_EVERY_MS', env.PI_SUPERAGENT_DISK_LOW_EVERY_MS)
  const folderWatchMs = positiveNumber('PI_SUPERAGENT_FOLDER_WATCH_MS', env.PI_SUPERAGENT_FOLDER_WATCH_MS)
  const folderWarnEveryMs = positiveNumber('PI_SUPERAGENT_FOLDER_WARN_EVERY_MS', env.PI_SUPERAGENT_FOLDER_WARN_EVERY_MS)
  const workerTokenFile = env.PI_SUPERAGENT_WORKER_TOKEN_FILE?.trim()
  const workerTokenMap = env.PI_SUPERAGENT_WORKER_TOKEN_FILES?.trim()
  const claimsFile = env.PI_SUPERAGENT_CLAIMS_FILE?.trim()
  const greenCommand = env.PI_SUPERAGENT_GREEN_COMMAND?.trim()
  const workerStartMs = positiveNumber('PI_SUPERAGENT_WORKER_START_MS', env.PI_SUPERAGENT_WORKER_START_MS)
  const workerQuietMinutes = positiveNumber('PI_SUPERAGENT_WORKER_QUIET_MINUTES', env.PI_SUPERAGENT_WORKER_QUIET_MINUTES)
  const workerLeaseMinutes = zeroableNumber('PI_SUPERAGENT_WORKER_LEASE_MINUTES', env.PI_SUPERAGENT_WORKER_LEASE_MINUTES)
  const deadlineHours = positiveNumber('PI_SUPERAGENT_WORKER_DEADLINE_HOURS', env.PI_SUPERAGENT_WORKER_DEADLINE_HOURS)
  const deadlineRepeatMinutes = positiveNumber('PI_SUPERAGENT_WORKER_DEADLINE_REPEAT_MINUTES', env.PI_SUPERAGENT_WORKER_DEADLINE_REPEAT_MINUTES)
  const stallMinutes = zeroableNumber('PI_SUPERAGENT_WORKER_STALL_MINUTES', env.PI_SUPERAGENT_WORKER_STALL_MINUTES)
  const stallReportMinutes = positiveNumber('PI_SUPERAGENT_WORKER_STALL_REPORT_MINUTES', env.PI_SUPERAGENT_WORKER_STALL_REPORT_MINUTES)
  const idleParkMinutes = positiveNumber('PI_SUPERAGENT_WORKER_IDLE_PARK_MINUTES', env.PI_SUPERAGENT_WORKER_IDLE_PARK_MINUTES)
  const wakeDefaultHours = positiveNumber('PI_SUPERAGENT_WAKE_DEFAULT_HOURS', env.PI_SUPERAGENT_WAKE_DEFAULT_HOURS)
  const spinTurns = positiveNumber('PI_SUPERAGENT_WORKER_SPIN_TURNS', env.PI_SUPERAGENT_WORKER_SPIN_TURNS)
  const reportCap = positiveNumber('PI_SUPERAGENT_REPORT_CAP', env.PI_SUPERAGENT_REPORT_CAP)
  const freshnessHours = positiveNumber('PI_SUPERAGENT_FRESHNESS_REDISPATCH_HOURS', env.PI_SUPERAGENT_FRESHNESS_REDISPATCH_HOURS)
  const regrantCap = positiveNumber('PI_SUPERAGENT_REGRANT_CAP', env.PI_SUPERAGENT_REGRANT_CAP)
  const sweepEvalBound = positiveNumber('PI_SUPERAGENT_SWEEP_EVAL_BOUND', env.PI_SUPERAGENT_SWEEP_EVAL_BOUND)
  const sweepReevalMinutes = zeroableNumber('PI_SUPERAGENT_SWEEP_REEVAL_MINUTES', env.PI_SUPERAGENT_SWEEP_REEVAL_MINUTES)
  const regrantJudgeBacklog = positiveNumber('PI_SUPERAGENT_REGRANT_JUDGE_BACKLOG', env.PI_SUPERAGENT_REGRANT_JUDGE_BACKLOG)
  const workerMemoryGb = positiveNumber('PI_SUPERAGENT_WORKER_MEMORY_GB', env.PI_SUPERAGENT_WORKER_MEMORY_GB)
  // Its own line states 0 as a value, "0 fails the probe at once", so 0 is in its domain, as the lease's is.
  const judgeReadyMs = zeroableNumber('PI_SUPERAGENT_JUDGE_READY_MS', env.PI_SUPERAGENT_JUDGE_READY_MS)
  const judgeExtensions = (env.PI_SUPERAGENT_JUDGE_EXTENSIONS ?? '').split(',').map(s => s.trim()).filter(Boolean)
  const judgeRetries = zeroableNumber('PI_SUPERAGENT_JUDGE_RETRIES', env.PI_SUPERAGENT_JUDGE_RETRIES)
  const judgeSettleGraceMs = positiveNumber('PI_SUPERAGENT_JUDGE_SETTLE_GRACE_MS', env.PI_SUPERAGENT_JUDGE_SETTLE_GRACE_MS)
  const judgeRetryDelayMs = positiveNumber('PI_SUPERAGENT_JUDGE_RETRY_DELAY_MS', env.PI_SUPERAGENT_JUDGE_RETRY_DELAY_MS)
  const judgeStallMs = positiveNumber('PI_SUPERAGENT_JUDGE_STALL_MS', env.PI_SUPERAGENT_JUDGE_STALL_MS)
  const judgeStallReportMs = positiveNumber('PI_SUPERAGENT_JUDGE_STALL_REPORT_MS', env.PI_SUPERAGENT_JUDGE_STALL_REPORT_MS)
  const judgeReopenWindowMs = positiveNumber('PI_SUPERAGENT_JUDGE_REOPEN_WINDOW_MS', env.PI_SUPERAGENT_JUDGE_REOPEN_WINDOW_MS)
  const alertIssue = positiveNumber('PI_SUPERAGENT_ALERT_ISSUE', env.PI_SUPERAGENT_ALERT_ISSUE)
  const alertRepo = env.PI_SUPERAGENT_ALERT_REPO?.trim() || undefined
  const revisionAskBound = positiveNumber('PI_SUPERAGENT_REVISION_ASK_BOUND', env.PI_SUPERAGENT_REVISION_ASK_BOUND)
  const sourceStaffBound = positiveNumber('PI_SUPERAGENT_SOURCE_STAFF_BOUND', env.PI_SUPERAGENT_SOURCE_STAFF_BOUND)
  // Money is declared by the deployment, never granted by a card on the board (design §5).
  const paidModelGrants = parsePaidGrants(env.PI_SUPERAGENT_PAID_MODEL_GRANTS)
  const workerCpus = positiveNumber('PI_SUPERAGENT_WORKER_CPUS', env.PI_SUPERAGENT_WORKER_CPUS)
  const workerTasks = positiveNumber('PI_SUPERAGENT_WORKER_TASKS', env.PI_SUPERAGENT_WORKER_TASKS)
  return {
    dataDir, worktreeRoot: env.PI_SUPERAGENT_WORKTREES ?? `${dataDir}/work`,
    self: env.PI_SUPERAGENT_SELF ?? 'pi-superagent',
    ...(maxWorkers === undefined ? {} : { maxConcurrent: maxWorkers }),
    ...(tickMs === undefined ? {} : { tickMs }),
    ...(launchDrainMs === undefined ? {} : { launchDrainMs }),
    ...(tickStallMs === undefined ? {} : { tickStallMs }),
    ...(tickStallReportMs === undefined ? {} : { tickStallReportMs }),
    ...(tickAbandonMs === undefined ? {} : { tickAbandonMs }),
    ...(pullReadsPerTick === undefined ? {} : { pullReadsPerTick: Math.floor(pullReadsPerTick) }),
    ...(pullReadBudgetMs === undefined ? {} : { pullReadBudgetMs }),
    ...(mergeFloorMin === undefined ? {} : { mergeFloorMs: Math.floor(mergeFloorMin) * 60_000 }),
    ...(panelPort === undefined ? {} : { panelPort }),
    ...(panelHosts.length === 0 ? {} : { panelHosts }),
    ...(panelTokenAll ? { panelTokenAllRequests: true } : {}),
    ...(keepWorktrees === undefined ? {} : { keepWorktrees: Math.floor(keepWorktrees) }),
    ...(positiveNumber('PI_SUPERAGENT_WORK_BUDGET_GB', env.PI_SUPERAGENT_WORK_BUDGET_GB) === undefined ? {} : { workBudgetGb: Math.floor(positiveNumber('PI_SUPERAGENT_WORK_BUDGET_GB', env.PI_SUPERAGENT_WORK_BUDGET_GB)!) }),
    ...(minFreeGb === undefined ? {} : { minFreeGb: Math.floor(minFreeGb) }),
    ...(scratchCapGb === undefined ? {} : { scratchCapGb }),
    ...(diskLowEveryMs === undefined ? {} : { diskLowEveryMs }),
    ...(folderWatchMs === undefined ? {} : { folderWatchMs }),
    ...(folderWarnEveryMs === undefined ? {} : { folderWarnEveryMs }),
    ...(workerTokenFile ? { workerTokenFile } : {}),
    ...(workerTokenMap ? { workerTokenMap } : {}),
    ...(claimsFile ? { claimsFile } : {}),
    ...(greenCommand ? { greenCommand } : {}),
    ...(workerStartMs ? { workerStartMs } : {}),
    ...(judgeReadyMs === undefined ? {} : { judgeReadyMs }),
    ...(judgeRetries === undefined ? {} : { judgeRetries }),
    ...(judgeSettleGraceMs === undefined ? {} : { judgeSettleGraceMs }),
    ...(judgeRetryDelayMs === undefined ? {} : { judgeRetryDelayMs }),
    ...(judgeStallMs === undefined ? {} : { judgeStallMs }),
    ...(judgeStallReportMs === undefined ? {} : { judgeStallReportMs }),
    ...(judgeReopenWindowMs === undefined ? {} : { judgeReopenWindowMs }),
    ...(alertIssue === undefined ? {} : { alertIssue: Math.floor(alertIssue) }),
    ...(alertRepo ? { alertRepo } : {}),
    ...(revisionAskBound === undefined ? {} : { revisionAskBound: Math.floor(revisionAskBound) }),
    ...(sourceStaffBound === undefined ? {} : { sourceStaffBound: Math.floor(sourceStaffBound) }),
    ...(paidModelGrants.length ? { paidModelGrants } : {}),
    ...(workerQuietMinutes === undefined ? {} : { workerQuietMinutes }),
    ...(workerLeaseMinutes === undefined ? {} : { workerLeaseMinutes }),
    ...(deadlineHours === undefined ? {} : { workerDeadlineHours: deadlineHours }),
    ...(deadlineRepeatMinutes === undefined ? {} : { workerDeadlineRepeatMinutes: deadlineRepeatMinutes }),
    ...(stallMinutes === undefined ? {} : { workerStallMinutes: stallMinutes }),
    ...(stallReportMinutes === undefined ? {} : { workerStallReportMinutes: stallReportMinutes }),
    ...(idleParkMinutes === undefined ? {} : { workerIdleParkMinutes: idleParkMinutes }),
    ...(wakeDefaultHours === undefined ? {} : { wakeDefaultHours }),
    ...(spinTurns === undefined ? {} : { workerSpinTurns: Math.floor(spinTurns) }),
    ...(reportCap === undefined ? {} : { reportCap: Math.floor(reportCap) }),
    ...(regrantCap === undefined ? {} : { regrantCap: Math.floor(regrantCap) }),
    ...(sweepEvalBound === undefined ? {} : { sweepEvalBound: Math.floor(sweepEvalBound) }),
    ...(sweepReevalMinutes === undefined ? {} : { sweepReevalMinutes }),
    ...(regrantJudgeBacklog === undefined ? {} : { regrantJudgeBacklog: Math.floor(regrantJudgeBacklog) }),
    workerLimits: {
      ...(env.PI_SUPERAGENT_WORKER_LIMITS === 'off' ? { off: true } : {}),
      ...(workerMemoryGb === undefined ? {} : { memoryGb: workerMemoryGb }),
      ...(workerCpus === undefined ? {} : { cpus: workerCpus }),
      ...(workerTasks === undefined ? {} : { tasks: workerTasks }),
    },
    ...(env.PI_SUPERAGENT_KEEP_ISSUES_OPEN === '1' ? { keepIssuesOpen: true } : {}),
    ...(freshnessHours === undefined ? {} : { freshnessRedispatchHours: freshnessHours }),
    ...(env.PI_SUPERAGENT_WATCH_REPO_ASKS === '1' ? { watchRepoIsAsks: true } : {}),
    bots: new Set((env.PI_SUPERAGENT_BOTS ?? 'pi-*,fleet-*').split(',').map(s => s.trim()).filter(Boolean)),
    ...(env.PI_SUPERAGENT_PREPARE ? { prepare: env.PI_SUPERAGENT_PREPARE } : {}),
    ...(env.PI_SUPERAGENT_BLOCKED ? { blockedCommands: env.PI_SUPERAGENT_BLOCKED.split(',').map(s => s.trim()).filter(Boolean) } : {}),
    ...(env.PI_SUPERAGENT_ALLOW_DELEGATION === '1' ? { allowDelegation: true } : {}),
    ...(Number(env.PI_SUPERAGENT_PAID_MODEL_LIMIT_USD) > 0 ? { paidModelLimitUsd: Number(env.PI_SUPERAGENT_PAID_MODEL_LIMIT_USD) } : {}),
    ...(env.PI_SUPERAGENT_SDK_PATH ? { sdkPath: env.PI_SUPERAGENT_SDK_PATH } : {}),
    // Workers always run in herdr tabs; the in-process path is for tests.
    workers: 'herdr',
    ...(env.PI_SUPERAGENT_HERDR_BIN ? { herdrBin: env.PI_SUPERAGENT_HERDR_BIN } : {}),
    ...(env.PI_SUPERAGENT_HERDR_WORKSPACE ? { herdrWorkspace: env.PI_SUPERAGENT_HERDR_WORKSPACE } : {}),
    ...(env.PI_SUPERAGENT_JUDGE_THINKING ? { judgeThinking: env.PI_SUPERAGENT_JUDGE_THINKING } : {}),
    ...(judgeExtensions.length ? { judgeExtensions } : {}),
    // githubSelf has no default: when the operator and the agent share an account, the reply marker
    // identifies the agent, and naming the shared account here would drop every comment the operator writes.
    ...(env.PI_SUPERAGENT_GITHUB_REPO ? { githubRepo: env.PI_SUPERAGENT_GITHUB_REPO } : {}),
    ...(env.PI_SUPERAGENT_GITHUB_SELF ? { githubSelf: env.PI_SUPERAGENT_GITHUB_SELF } : {}),
    ...(env.PI_SUPERAGENT_GITHUB_TOKEN_FILE ? { githubTokenFile: env.PI_SUPERAGENT_GITHUB_TOKEN_FILE } : {}),
    // Checkouts outside the worktree root that this deployment reads: the board's checkout, the checkout the
    // router runs from. The credential guard scans them; ':' and ',' both separate, so config.env and a shell
    // prefix take the same value.
    ...(env.PI_SUPERAGENT_WATCHED_CHECKOUTS?.trim() ? { watchedCheckouts: env.PI_SUPERAGENT_WATCHED_CHECKOUTS.split(/[,:]/).map(s => s.trim()).filter(Boolean) } : {}),
    ...(env.PI_SUPERAGENT_ALLOWED?.trim() ? { allowed: new Set(env.PI_SUPERAGENT_ALLOWED.split(',').map(s => s.trim()).filter(Boolean)) } : {}),
  }
}

const ACTIVE = Symbol.for('pi-superagent.router')
type HostWithRouter = typeof globalThis & { [ACTIVE]?: boolean }

/** Why this load must not start a router, or null when it is the appointed one. */
export function activationRefusal(env: NodeJS.ProcessEnv, argv: readonly string[], routerActive: boolean): string | null {
  // The judge and every worker are sessions in this process: they load this extension and see this
  // environment, and each one used to boot another router that started more sessions.
  if (routerActive) return 'a router is already running in this process'
  // A pi that a worker runs from its shell inherits the environment, but not the start script's command line.
  const appointed = env.PI_SUPERAGENT_SESSION_ID
  if (appointed && !argv.includes(appointed)) return 'not the process the start script launched'
  return null
}

export default function superagent(pi: PiLike): void {
  if (workerRole(pi as never, process.env)) return
  const config = configFrom(process.env)
  if (!config) return
  const host = globalThis as HostWithRouter
  const refusal = activationRefusal(process.env, process.argv, host[ACTIVE] === true)
  if (refusal) {
    openLog(config.dataDir).line('info', 'router.inert', { reason: refusal, pid: process.pid })
    return
  }
  host[ACTIVE] = true
  let running: RunningRouter
  try {
    running = createRouterExtension(pi, { config })
  } catch (error) {
    host[ACTIVE] = false
    throw error
  }
  // The router's own checkout is a watched checkout too: its .git/config is one `git remote -v` away from a
  // worker transcript, and it is where a deploy-time credential gets baked when someone "just" fixes a push.
  const checkouts = [...(config.watchedCheckouts ?? []), resolve(import.meta.dirname, '..')]
  const problems = setupProblems({ root: config.worktreeRoot, stateDir: config.dataDir, checkouts })
  writeFileSync(`${config.dataDir}/setup.json`, JSON.stringify({ problem: problems[0] ?? null, problems, at: new Date().toISOString() }))
  writeHealth(config.dataDir, null)
  // `ready` is what `superagent start` waits for: a session that has booted is not yet a router that
  // listens, and the health check must not report 0 between the two.
  writeFileSync(`${config.dataDir}/ready`, JSON.stringify({ at: new Date().toISOString(), githubRepo: config.githubRepo ?? null }))
  const log = openLog(config.dataDir)
  // A worker shares this uid, so its `kill` reaches the engine: the guard answers it, not the brief.
  const disarmSignals = armRouterSignals({
    stateDir: config.dataDir,
    log: (event, fields) => log.line('warn', event, fields),
    onStop: () => { shutDown('stop-marker'); process.exit(0) },
  })
  const shutDown = (why: string): void => {
    log.line('info', `router.shutdown.${why}`, { pid: process.pid })
    disarmSignals()
    running.stop()
    host[ACTIVE] = false
    rmSync(`${config.dataDir}/ready`, { force: true })
  }
  // pi emits this before /reload loads the new copy, so the reloaded router may claim the process again.
  pi.on('session_shutdown', () => shutDown('session-shutdown'))
}

export type { RouterConfig }
export { type SessionPilot, type Candidate, type SdkSurface }
