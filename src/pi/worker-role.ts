/** The superagent inside a worker's own pi: report tool, guard, and a file bridge to the router in another process. */
import { ghCall } from './gh-api.ts'
import { issuePage, makeJudge, MAX_JUDGE_REFUSALS, piJudge, reportReviewer, type JudgeVerdict } from './report-judge.ts'
import { contractGates as intakeContractGates } from './intake-contract.ts'
import {appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import { basename, join } from 'node:path'
import { reportTool, type AsyncReportTool } from './report-tool.ts'
import { ageOf, liveChildOfWorker, READY_GRACE_SECONDS } from './worker-stall.ts'
import { liveRunChild, type RunChild } from './worker-children.ts'
import { chainRebaseLockTool } from './stack-tool.ts'
import {
  checksState, mergeEvidenceTool, mergeSurfaceProblems, reviewCoverageProblems, MERGE_SURFACE_READING,
  MERGE_SURFACE_REFUSED, MERGE_SURFACE_UNREADABLE, pullEvidenceReader, trunkChecksState, CI_STATE,
  type EvidenceProblem, type GhPull, type LatestHumanReview,
} from './merge-evidence.ts'
import { openRebaseLocks, type PullRefs } from './stack.ts'
import { guardExtension, type ToolCallPolicy } from './workspace.ts'
import { parsePaidModelLabels, readSpendEnvelope, spendCapOf } from './delegation.ts'
import { declaredChildShape, declaredCostUsd, paidGuard } from './paid-lane.ts'
import { COST_FIELD } from './delegation.ts'
import { NOT_ENGLISH, nonEnglish, publishedText } from './english.ts'
import { PUBLISH_REFUSED, runOnProblems } from './firstpost.ts'
import { closesBoardIssue, closingRefused } from './closing.ts'
import { makeGreenRunner, prOpenGate } from './pr-open-gate.ts'
import { escapeToolResultContent } from './chatml.ts'
import { WIRE_VERSION } from './wire.ts'

/** The worker's guard policy from the launch env; no state dir means no paid policy, which is no grant. */
export function workerToolPolicy(env: NodeJS.ProcessEnv): ToolCallPolicy {
  const base: ToolCallPolicy = {
    blocked: (env.PI_SUPERAGENT_BLOCKED ?? '').split(',').map(s => s.trim()).filter(Boolean),
    workspace: env.PI_SUPERAGENT_WORKSPACE ?? process.cwd(),
    allowDelegation: env.PI_SUPERAGENT_ALLOW_DELEGATION === '1',
    // The signal guard proves a `kill` against pid files this run writes here (agent-inbox#2123).
    ...(env.PI_SUPERAGENT_WORKER_DIR ? { pidDir: join(env.PI_SUPERAGENT_WORKER_DIR, 'pids') } : {}),
  }
  const stateDir = env.PI_SUPERAGENT_STATE?.trim()
  if (env.PI_SUPERAGENT_PAID_MODEL !== '1' || !stateDir) return base
  const limit = Number(env.PI_SUPERAGENT_PAID_MODEL_LIMIT_USD ?? '')
  return {
    ...base,
    paidModel: {
      grants: parsePaidModelLabels((env.PI_SUPERAGENT_PAID_MODEL_GRANTS ?? '').split(',').map(s => s.trim()).filter(Boolean)),
      stateDir,
      ticket: env.PI_SUPERAGENT_TICKET?.trim() || basename(stateDir),
      ...(Number.isFinite(limit) && limit > 0 ? { spendCapUsd: limit } : {}),
    },
  }
}

export interface WorkerPi {
  registerTool(tool: ReturnType<typeof reportTool> | AsyncReportTool): void
  on(event: string, handler: (event?: unknown) => unknown): unknown
  sendUserMessage(content: string, options?: { deliverAs?: 'steer' | 'followUp' }): Promise<void> | void
}

/** Tool names whose call writes a file: the "wrote a file" effect of the swamp guard (agent-inbox#1085). */
const WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'str_replace_editor', 'apply_patch', 'notebook_edit'])
/** A bash command that runs a test suite, a build, a commit, a pre-commit gate, or opens a pull request. */
const EFFECTFUL_COMMAND = /\b(pytest|vitest|jest|npm (run )?test\b|pnpm (run )?test\b|yarn test\b|make\b|cmake --build|cargo test|go test\b|\.\/gradlew|pre-commit run\b|git(?: -C \S+)? commit(\s|$)|gh pr create\b|npm run (build|check|lint)\b|pnpm (build|check|lint)\b)/

/** Whether one tool call is an effect the swamp guard counts: a file write, a test, a build, a commit, a PR. */
export function isEffectiveCall(toolName: string, input: Record<string, unknown> | undefined): boolean {
  if (WRITE_TOOLS.has(toolName)) return true
  return toolName === 'bash' && typeof input?.command === 'string' && EFFECTFUL_COMMAND.test(input.command)
}

/** The ask's own words and its choices, as one block: the person answers on the issue, where the options
 *  have to be readable to be worth offering. */
function askText(questions: unknown): string {
  if (!Array.isArray(questions)) return ''
  return questions.map((q: { question?: string; options?: { label?: string }[] }) =>
    [q.question, ...(q.options ?? []).map((o, i) => `${i + 1}. ${o.label}`)].filter(Boolean).join('\n')
  ).join('\n\n')
}

export const ACTIVITY_EVERY_MS = 5000
export const SILENT_FINISH = 'the worker finished its run without calling ticket_report'
// An idle send that starts no run within this long counts as refused and is sent again.
export const START_GRACE_MS = 60_000

// A worker that ends its turn in silence is not a worker that needs a person. Measured 2026-11-10: 14 of 22
// open tickets sat parked on this one summary, so the fleet's lost throughput was a forgotten tool call, not
// capacity, and only a human could restart it. One nudge asks for the outcome; the second consecutive
// silence files the failure, which is the case a person owns. The nudge rides the inbox, so the model reads
// it the way it reads any other input, and the state machine sees one report per assignment, as upstream
// specifies it in 003-execution.
export const SILENT_NUDGE = 'You ended your turn without calling ticket_report, and the fleet cannot tell done from gone. '
  + 'Call ticket_report NOW with the true outcome: ready (work delivered, link the pull request), '
  + 'blocked (you need a person, with the question), or failed (what broke). One line is enough.'
export const SILENT_NUDGE_FILE = 'zz-self-nudge.json'

/** Nudges one worker gets for the outcome it forgot; past that, the next silence files the failure. */
export const MAX_SELF_NUDGES = 2

/** Resumes for a provider-cut call before the watchdog counts the silence as the worker's; exhaustion falls back to the nudge. */
export const PROVIDER_ABORT_RESUMES = 3

/** Sent in place of the nudge when the provider, not the worker, ended the run. */
export const PROVIDER_ABORT_RESUME = 'Your last model call was cut short by the provider (a connection abort, not your doing), so your turn ended with no output. '
  + 'Resume the work you were in the middle of, and call ticket_report when it is done.'

/** Provider-cut assistant message (pi records it as `stopReason: "aborted"`, no content). Not the settle's
 *  `aborted` flag: that also fires for a person's cancel in the tab, where resuming is the wrong answer, and
 *  pi's own auto-retry cannot reach this class (pi-ai's `isRetryableAssistantError` accepts only `"error"`). */
export function providerAbortedMessage(message: unknown): boolean {
  const m = message as { role?: string; stopReason?: string; content?: unknown } | undefined
  return m?.role === 'assistant' && m.stopReason === 'aborted'
}

/** Written when a person types in the worker's tab: the router keeps a freed tab its person is still using. */
export const PERSON_FILE = 'person.json'

const HANDS_OVER = ['ready', 'blocked', 'waiting']
export const AFTER_HANDOVER = 'Your ticket_report handed this ticket to a person, and the router has freed this session: nothing you do '
  + 'from here is read, and the session is ended soon. End your turn now. More work belongs in a new report before you hand over, '
  + 'or in the fresh worker that a new message on the ticket starts in this same workspace.'

// One role per worker dir per process: the harness's copy of this package and the launch's --extension both offer
// it, and a second ticket_report registration makes pi refuse to boot (2026-11-11: every launch died at startup).
const ROLES_HELD = Symbol.for('pi-superagent.worker-roles-held')
const rolesHeld = (): Set<string> => {
  const host = globalThis as typeof globalThis & { [ROLES_HELD]?: Set<string> }
  return (host[ROLES_HELD] ??= new Set<string>())
}

export function workerRole(pi: WorkerPi, env: NodeJS.ProcessEnv, pollMs = 1000, startGraceMs = START_GRACE_MS, deps: {
  judge?: (draft: { state: string; summary: string; question?: string | null }) => Promise<JudgeVerdict>
  /** GitHub as this role speaks it. A test names one that answers from a canned page; production leaves the shell's. */
  gh?: (args: string[], stdin?: string) => Promise<string>
  /** The run's live-children read for the tree gate. A test names one over a child of its own; production reads the session scope. */
  runChild?: () => RunChild | undefined
} = {}): boolean {
  const dir = env.PI_SUPERAGENT_WORKER_DIR
  if (env.PI_SUPERAGENT_ROLE !== 'worker' || !dir) return false
  // true, not false: this pi is a worker, and the caller must not go on to start a router in it.
  if (rolesHeld().has(dir)) return true
  rolesHeld().add(dir)
  // The worker's gh identity: the router names the bot's token file in the tab, never the token itself.
  const tokenFile = env.PI_SUPERAGENT_WORKER_TOKEN_FILE
  if (tokenFile) {
    try { const token = readFileSync(tokenFile, 'utf8').trim(); if (token) env.GH_TOKEN = token } catch { /* the shell's identity stands */ }
  }
  const inbox = join(dir, 'inbox')
  mkdirSync(inbox, { recursive: true })
  const append = (file: string, record: object): void =>
    appendFileSync(join(dir, file), `${JSON.stringify({ v: WIRE_VERSION, ...record, at: new Date().toISOString() })}\n`)

  // Counted per settle cycle, not per run: an automatic retry starts a new run after a report already filed.
  let reported = false
  // A report that hands the ticket to a person frees this session at once: whatever the worker does after it, the router
  // never reads. Background-task wakes kept a freed worker running tools after its ready report (2026-11-12).
  let handedOver = false
  pi.registerTool(reportTool((state, summary, question, _origin, pullRequests, wakeInMinutes, notes, branch) => {
    reported = true
    if (HANDS_OVER.includes(state)) handedOver = true
    append('reports.jsonl', { state, summary, question: question ?? null, ...(pullRequests?.length ? { pullRequests } : {}),
      ...(wakeInMinutes !== undefined ? { wakeInMinutes } : {}), ...(notes ? { notes } : {}), ...(branch ? { branch } : {}) })
  }, {
    // agent-inbox#2037: herdr-workers names the scope by this dir's basename, and this pi is the tree's root: the gate reads what this run started, not what the box holds.
    liveChild: () => liveChildOfWorker(basename(dir), process.pid, READY_GRACE_SECONDS),
    // agent-inbox#2079: the envelope is the paid guard's own source — the state dir's ledger and the launch env's cap.
    ...(env.PI_SUPERAGENT_STATE?.trim() ? {
      spendEnvelope: () => readSpendEnvelope(env.PI_SUPERAGENT_STATE!.trim(),
        spendCapOf(Number(env.PI_SUPERAGENT_PAID_MODEL_LIMIT_USD) || undefined), new Date().toISOString()),
    } : {}),
  }))
  pi.on('tool_call', (event?: unknown) => {
    if (!handedOver || (event as { toolName?: string }).toolName === 'ticket_report') return
    return { block: true, reason: AFTER_HANDOVER }
  })
  // Someone always watches what a worker leaves running (operator, 2026-11-12, after a training run went unwatched):
  // a worker that still holds a GPU job claim hands over only with a wake-up scheduled, or after releasing the claim.
  // The ledger is the deployment's to name (PI_SUPERAGENT_CLAIMS_FILE); with none, there is no claim to hold.
  const claimsFile = env.PI_SUPERAGENT_CLAIMS_FILE?.trim()
  const heldClaims = (): string[] => {
    if (!claimsFile) return []
    try {
      const today = new Date().toISOString().slice(0, 10)
      const ledger = JSON.parse(readFileSync(claimsFile, 'utf8')) as { entries?: Array<{ ref?: string; session?: string; expiresAt?: string }> }
      return (ledger.entries ?? []).filter(e => e.session === basename(dir) && (!e.expiresAt || e.expiresAt >= today)).map(e => String(e.ref))
    } catch { return [] }
  }
  const unwatched = (held: string[]): string => `Not reported: you still hold ${held.join(', ')}, and someone must keep watching what `
    + 'runs there. Report waiting (or blocked) with wakeInMinutes for when a fresh worker should check it, or stop it and '
    + 'release the claim first if it is done.'
  pi.on('tool_call', (event?: unknown) => {
    const call = event as { toolName?: string; input?: Record<string, unknown> }
    if (call.toolName !== 'ticket_report' || !HANDS_OVER.includes(String(call.input?.state))) return
    if (typeof call.input?.wakeInMinutes === 'number') return
    const held = heldClaims()
    if (held.length) return { block: true, reason: unwatched(held) }
  })
  // The tree counterpart of the claims gate (agent-inbox#2136): the ledger never sees the processes the run left alive, so the brief's rule is code from here.
  const liveRun = deps.runChild ?? (() => liveRunChild(basename(dir), process.pid, READY_GRACE_SECONDS))
  const unwatchedTree = (child: RunChild): string => `Not reported: pid ${child.pid} (\`${child.command}\`, ${ageOf(child.ageSeconds)} old) `
    + 'is a process this run started and it is still alive, and a hand-over report frees the slot while it keeps running. '
    + 'Stop it first, then report; if the work it is doing belongs to the ticket, report waiting (or blocked) with '
    + 'wakeInMinutes for when a fresh worker should check on it.'
  pi.on('tool_call', (event?: unknown) => {
    const call = event as { toolName?: string; input?: Record<string, unknown> }
    if (call.toolName !== 'ticket_report' || !HANDS_OVER.includes(String(call.input?.state))) return
    if (typeof call.input?.wakeInMinutes === 'number') return
    const child = liveRun()
    if (child) return { block: true, reason: unwatchedTree(child) }
  })
  // The merge surface (agent-inbox#1430). The fleet's merge order ends with `arm auto-merge and PROVE the
  // arming`, and a `ready` report on a ticket whose work merges is where that claim becomes a board fact. It
  // lived in a prompt, which is a wish: a report reading "auto-merge armed, CI green" over a pull request that
  // is neither reached the board, and the ticket closed as merged. The merge floor makes it expensive — a stacked
  // link merged on a base that moved under it lands a diff no CI ever saw together (#1427) — so the claim gets a
  // source. The three facts are read from GitHub, and the report is held while they are read: the tool_call hook
  // is synchronous, so this is the report judge's shape, and the worker is told to call again in a moment.
  let mergeRead: { key: string; settled: boolean; problems: EvidenceProblem[]; failed: boolean } | undefined
  const ticketContract = { gates: [] as string[], read: false }
  const ticketGates = async (): Promise<string[]> => {
    if (!ticketContract.read) {
      ticketContract.read = true
      ticketContract.gates = await issueContractGates().catch(() => [])
    }
    return ticketContract.gates
  }
  const mergeGate = (state: string, pullRequests: readonly string[], summary: string): { block?: string } => {
    if (state !== 'ready' || env.PI_SUPERAGENT_MERGE_SURFACE !== 'true' || !pullRequests.length) return {}
    const key = pullRequests.join(',')
    if (!mergeRead || mergeRead.key !== key) {
      mergeRead = { key, settled: false, problems: [], failed: false }
      void ticketGates()
      Promise.all([
        mergeSurfaceProblems(pullRequests, pullEvidence.read, ticketContract.gates),
        reviewCoverageProblems(pullRequests, humanReview.read, summary),
      ]).then(
        ([problems, coverage]) => {
          if (mergeRead?.key === key) { mergeRead.problems = [...problems, ...coverage]; mergeRead.settled = true }
        },
        error => {
          // A gate whose own read failed must not read as "the merge is proven", and must not pass the claim:
          // say what failed, and ask again once GitHub answers.
          append('merge_evidence.jsonl', { verdict: 'gate-unreadable', pulls: key, reason: text(error) })
          if (mergeRead?.key === key) { mergeRead.failed = true; mergeRead.settled = true }
        })
      return { block: MERGE_SURFACE_READING }
    }
    if (!mergeRead.settled) return { block: MERGE_SURFACE_READING }
    if (mergeRead.failed) return { block: MERGE_SURFACE_UNREADABLE(key) }
    const problems = mergeRead.problems
    mergeRead = undefined // the verdict is spent: a re-report asks GitHub again, it does not reuse an old read
    return problems.length ? { block: MERGE_SURFACE_REFUSED(problems) } : {}
  }
  pi.on('tool_call', (event?: unknown) => {
    const call = event as { toolName?: string; input?: Record<string, unknown> }
    if (call.toolName !== 'ticket_report') return
    const pulls = Array.isArray(call.input?.pullRequests)
      ? (call.input!.pullRequests as unknown[]).filter((p): p is string => typeof p === 'string') : []
    const blocked = mergeGate(String(call.input?.state ?? ''), pulls, String(call.input?.summary ?? ''))
    if (blocked.block) return { block: true, reason: blocked.block }
  })
  
  // The report judge (operator, 2026-12-03: judges, not word counts) reads the issue page as the operator
  // reads it and returns a report that leaves them unable to act. The hook is synchronous, so a draft is held
  // while the page is read; `held` is what keeps a worker that ends its turn mid-hold from losing the report.
  // Every judgement writes a receipt the fleet can count, and the issue number comes from the router: a page
  // read from a number scraped out of the mandate text can be the wrong ticket's page.
  const text = (e: unknown): string => e instanceof Error ? e.message : String(e)
  // A pane with no token file speaks as the account `gh` is signed in as — the same identity a bare
  // `gh pr create` in that pane used. The router names a token file when it has one; the judge keeps the
  // token file as its door, as it did before this reader existed.
  const gh = deps.gh ?? ghCall(tokenFile ? { tokenFile } : {})
  const judgeGh = tokenFile || deps.gh ? gh : undefined
  const issue = env.PI_SUPERAGENT_ISSUE ? Number(env.PI_SUPERAGENT_ISSUE) : undefined
  const issueContractGates = async (): Promise<string[]> => issue && judgeGh
    ? intakeContractGates((await issuePage(env.PI_SUPERAGENT_HOME_REPO ?? '', issue, judgeGh)).body)
    : []
  const ghJson = async (args: string[]): Promise<unknown> => JSON.parse(await gh(args) || 'null')
  // The merge surface, read from GitHub (agent-inbox#1430): the test line the fleet's own order puts in the pull
  // request body, the checks at the head GitHub graded, and the arming the API reports back. Every one is a read,
  // so a report and its claim cannot disagree silently. The pull request is the one the report names; the
  // ticket's repository is the fallback for a bare number.
  const pullEvidence = pullEvidenceReader({
    request: async (repo, number) => {
      const pr = await ghJson(['api', `repos/${repo}/pulls/${number}`]) as GhPull | null
      if (!pr || typeof pr.number !== 'number') return undefined
      const sha = pr.head?.sha ?? ''
      const ci = await checksState(repo, sha, ghJson)
      return {
        repo, number, headSha: sha, checksSha: sha, merged: pr.merged === true, draft: pr.draft === true,
        ...(pr.mergeable !== undefined && pr.mergeable !== null ? { mergeable: pr.mergeable } : {}),
        ...(pr.mergeable_state ? { mergeState: pr.mergeable_state } : {}),
        ci,
        // Read the trunk only where its answer decides the verdict: a head with checks needs no second read.
        ...(ci === CI_STATE.none ? { trunkCi: await trunkChecksState(repo, ghJson) } : {}),
        autoMergeArmed: pr.auto_merge !== undefined && pr.auto_merge !== null, body: pr.body ?? '',
      }
    },
    ...(env.PI_SUPERAGENT_HOME_REPO ? { repo: env.PI_SUPERAGENT_HOME_REPO } : {}),
    fail: (error, repo, number) => append('merge_evidence.jsonl', { verdict: 'unreadable', pull: `${repo}#${number}`, reason: text(error) }),
  })
  // The arming, in the order's own verbs — with the repository named on the command line, because a bare
  // `gh pr merge` resolves against the checkout and arms whatever pull request that repository has (#1427).
  const armAutoMerge = (repo: string, pr: number, mergeMethod: string) =>
    gh(['pr', 'merge', String(pr), '--repo', repo, '--auto', `--${mergeMethod}`])
  // The review coverage (agent-inbox#2130): the newest human review's comments on the code, in the 1..K
  // numbering the review arrives with, and which of them GitHub shows a reply to. A pull request with no
  // human review reads as an empty one; only a read that fails is `undefined`, which the gate counts as
  // unproven coverage for a report that speaks about the review, never as proven coverage.
  const humanReview = { read: async (repo: string, number: number): Promise<LatestHumanReview | undefined> => {
    try {
      const pull = await ghJson(['api', `repos/${repo}/pulls/${number}`]) as { user?: { login?: string } } | null
      const reviews = await ghJson(['api', `repos/${repo}/pulls/${number}/reviews`]) as
        { id?: number; state?: string; submitted_at?: string; user?: { login?: string; type?: string } }[] | null
      const human = (Array.isArray(reviews) ? reviews : []).filter(r => r?.id
        && r.user?.type !== 'Bot' && !/\[bot\]$/i.test(r.user?.login ?? '')
        && (r.user?.login ?? '').toLowerCase() !== (pull?.user?.login ?? '').toLowerCase())
      const latest = human.reduce<(typeof human)[number] | undefined>(
        (best, r) => !best || Date.parse(r.submitted_at ?? '') > Date.parse(best.submitted_at ?? '') ? r : best, undefined)
      if (!latest) return { reviewId: 0, author: '', state: 'NO_REVIEW', at: '', comments: [], answered: [] }
      const rows = await ghJson(['api', `repos/${repo}/pulls/${number}/reviews/${latest.id}/comments`]) as
        { id?: number; path?: string; line?: number }[] | null
      const replies = await ghJson(['api', `repos/${repo}/pulls/${number}/comments`]) as
        { in_reply_to_id?: number }[] | null
      const top = (Array.isArray(rows) ? rows : []).filter(r => typeof r?.id === 'number')
      const answeredBy = new Set((Array.isArray(replies) ? replies : [])
        .map(r => r?.in_reply_to_id).filter((x): x is number => typeof x === 'number'))
      return {
        reviewId: latest.id!, author: latest.user?.login ?? '', state: latest.state ?? '', at: latest.submitted_at ?? '',
        comments: top.map(r => ({ id: r.id!, path: r.path ?? '', ...(r.line ? { line: r.line } : {}) })),
        answered: top.filter(r => answeredBy.has(r.id!)).map(r => r.id!),
      }
    } catch { return undefined }
  } }
  // The tool is the worker's own readback, so it is offered wherever GitHub is reachable: with a token file the
  // router named, or the shell's own identity, which is what a bare `gh pr create` in that pane used.
  if (tokenFile || deps.gh) {
    pi.registerTool(mergeEvidenceTool(pullEvidence.read, { ...(env.PI_SUPERAGENT_HOME_REPO ? { repo: env.PI_SUPERAGENT_HOME_REPO } : {}) }, armAutoMerge))
  }
  const judgeOn = env.PI_REPORT_JUDGE !== 'off' && (Boolean(deps.judge) || (Boolean(judgeGh) && Boolean(issue)))
  if (env.PI_REPORT_JUDGE !== 'off' && !(judgeGh && issue)) {
    append('judge.jsonl', { verdict: 'off', reason: judgeGh ? 'no issue number reached the worker' : 'no worker token file' })
  }
  const review = reportReviewer(deps.judge ?? (judgeOn ? makeJudge(
    () => issuePage(env.PI_SUPERAGENT_HOME_REPO ?? '', issue, judgeGh!), piJudge(env.PI_SUPERAGENT_MODEL)) : undefined))
  // The chain rebase lock (agent-inbox#1315): a stacked chain has one, and the router's store is its keeper. The
  // worker opens that store directly — its `BEGIN IMMEDIATE` is what makes "the second worker is refused" true
  // across two processes, where a file in the worker's own directory could say nothing about the other one. No
  // state directory named means no keeper, and the tool is simply not offered: a ticket with no stack never sees it.
  const stateDir = env.PI_SUPERAGENT_STATE?.trim()
  const stackLocks = stateDir ? openRebaseLocks(join(stateDir, 'tickets.db')) : undefined
  if (stackLocks) {
    const thread = issue ? `#${issue}` : basename(dir)
    // The base the worker types is prose (agent-inbox#2127): the tool checks it against the refs GitHub reports, read with pullEvidence's gh call.
    const chainPullRefs = async (repo: string, pr: number): Promise<PullRefs> => {
      const p = await ghJson(['api', `repos/${repo}/pulls/${pr}`]).catch(() => undefined) as
        | { base?: { ref?: string }; head?: { ref?: string } }
        | undefined
      return { ...(typeof p?.base?.ref === 'string' ? { baseRef: p.base.ref } : {}),
        ...(typeof p?.head?.ref === 'string' ? { headRef: p.head.ref } : {}) }
    }
    pi.registerTool(chainRebaseLockTool(stackLocks, {
      thread, holder: `${thread} (${basename(dir)})`,
      ...(env.PI_SUPERAGENT_HOME_REPO ? { repo: env.PI_SUPERAGENT_HOME_REPO } : {}),
    }, () => Date.now(), chainPullRefs))
  }
  let held: { draft: { state: string; summary: string; question?: string | null }; gaps?: string[] } | undefined
  const judgeReport = (draft: { state: string; summary: string; question?: string | null }): { block?: string } => {
    const r = review(draft)
    append('judge.jsonl', { state: draft.state, verdict: r.reading ? 'reading' : r.block ? 'refused' : r.gaps ? 'exhausted' : 'pass',
      ...(r.gaps ? { gaps: r.gaps, refusals: r.refusals } : {}) })
    if (r.block) held = { draft, ...(r.gaps ? { gaps: r.gaps } : {}) }
    else held = undefined
    return r.block ? { block: r.block } : {}
  }
  const deliverHeld = (): void => {
    if (!held || reported) return
    const { draft, gaps } = held
    held = undefined
    // The worker's turn ended with a report in the judge's hands. It goes out: a lost report reads as a
    // silent worker, and the operator reads the gaps as part of the result.
    append('judge.jsonl', { verdict: 'delivered_at_settle', state: draft.state, ...(gaps ? { gaps } : {}) })
    HANDS_OVER.includes(draft.state) && (handedOver = true)
    reported = true
    append('reports.jsonl', { state: draft.state, summary: draft.summary + (gaps
      ? `\n\nJudge gaps after ${MAX_JUDGE_REFUSALS} rewrites: ${gaps.join('; ')}` : ''), question: draft.question ?? null })
  }
  pi.on('agent_settled', () => { deliverHeld() })
  pi.on('tool_call', (event?: unknown) => {
    const call = event as { toolName?: string; input?: Record<string, unknown> }
    if (call.toolName !== 'ticket_report') return
    const blocked = judgeReport({
      state: String(call.input?.state ?? ''),
      summary: String(call.input?.summary ?? ''),
      question: call.input?.question == null ? null : String(call.input.question),
    })
    if (blocked.block) return { block: true, reason: blocked.block }
  })
  pi.on('tool_call', (event?: unknown) => {
    const call = event as { toolName?: string; input?: Record<string, unknown> }
    const text = call.toolName === 'ticket_report' ? `${call.input?.summary ?? ''}\n${call.input?.question ?? ''}`
      : call.toolName === 'bash' && typeof call.input?.command === 'string'
        ? publishedText(call.input.command, env.PI_SUPERAGENT_WORKSPACE ?? process.cwd()) : undefined
    if (text && nonEnglish(text)) return { block: true, reason: NOT_ENGLISH }
    // The same hook already refuses a Chinese body and a closing keyword; a body with no blank line renders on
    // GitHub as one run-on paragraph, so the rule that covers a report covers a pull request body too (#1005).
    const runOn = call.toolName === 'bash' && text ? runOnProblems(text) : []
    if (runOn.length) return { block: true, reason: PUBLISH_REFUSED(runOn) }
    const closing = call.toolName === 'bash' && text ? closesBoardIssue(text, env.PI_SUPERAGENT_HOME_REPO ?? '') : undefined
    if (closing) return { block: true, reason: closingRefused(closing) }
  })
  // agent-inbox#2164: `waiting-on-human` is earned, not stamped. The gate runs the declared green command on the
  // head a `gh pr create` is about to open, and labels by its exit code once the pull request exists — so it needs
  // the same `gh` the judge reads with; with no credential, nothing can be labelled.
  if (tokenFile || deps.gh) {
    const gate = prOpenGate({
      workspace: env.PI_SUPERAGENT_WORKSPACE ?? process.cwd(),
      env,
      run: makeGreenRunner(),
      gh,
      record: entry => append('pr_open.jsonl', entry),
    })
    pi.on('tool_call', event => gate.onToolCall(event))
    pi.on('tool_result', event => gate.onToolResult(event))
  }
  // A person typing here is new work, not the worker running on alone: the handover refused the operator every tool (2026-11-12).
  pi.on('input', (event?: unknown) => {
    if ((event as { source?: string } | undefined)?.source !== 'interactive') return
    handedOver = false
    writeFileSync(join(dir, PERSON_FILE), JSON.stringify({ at: new Date().toISOString() }))
  })
  guardExtension(workerToolPolicy(env))(pi as never)
  // agent-inbox#1566: a delegation naming a paid model needs a human's grant, and the child shape Lane A admits
  // is not one a worker can build, so the honest default is refusal. The seat's credential is a person's GitHub
  // identity that every worker here can read, so the broker, not this hook, is what makes a refusal final.
  // A paid call must also clear the money cap in workerToolPolicy above: two gates, and neither sees the other.
  paidGuard(pi as never, env, { shape: declaredChildShape(env), estimateUsd: declaredCostUsd })

  /** A worker has no person at its keyboard. `ask_user_question` renders in the herdr tab and waits for a
   *  keystroke that never comes: the run sits, the router gets no report and no question, and the ticket
   *  stalls with nothing on the issue to answer. Measured 2026-11-07, when a worker parked on a four-option
   *  harness question until a person read the tab. The ask becomes the blocked report the router already
   *  posts to the issue, and the reply comes back through the inbox as a normal input. */
  pi.on('tool_call', (event?: unknown) => {
    const call = event as { toolName?: string; input?: Record<string, unknown> }
    if (call.toolName !== 'ask_user_question') return
    const ask = askText(call.input?.questions)
    if (!ask) return
    const held = heldClaims()
    if (held.length) return { block: true, reason: unwatched(held) }
    reported = true
    handedOver = true
    append('reports.jsonl', { state: 'blocked', summary: ask, question: ask, origin: 'ask' })
    return { block: true, reason: 'Filed on the ticket as a blocked report. End your turn now: the answer arrives as a new input. Asking again buries it.' }
  })

  // Inputs are kept in the inbox until a run takes them. pi queues a message sent into a running turn and hands
  // the queue back to the human's input box when that turn is aborted, so a file deleted at send time is a message
  // the model never read: the router marked it delivered, the ticket waited on its worker, and nothing retried it.
  // One nudge per WORKER, not per run: a counter reset on agent_start lets a worker that finishes
  // silently be nudged forever, which is worse than parking it. Proved by test on the first attempt.
  let silentStreak = 0
  let nudges = 0
  let silentFiled = false
  // The provider, not the worker, ended the last run: set by the aborted assistant message, cleared at agent_start.
  let abortedRun = false
  let resumes = 0
  const inflight = new Map<string, { file: string; text: string }>()
  // pi 1.5 marks a session busy only after its input handlers ran: a second send in one idle burst starts a
  // second run that pi kills on screen, never through this file, and the next settle deleted it unread (24
  // multi-input deliveries on 2026-11-11). Idle, one input goes and the rest wait for agent_start.
  let running = false
  let starting: { name: string; at: number } | undefined
  // The swamp guard's witness (agent-inbox#1085): the worker's own role knows which calls wrote, tested,
  // committed and opened, and which text the model reasoned between them. One `turn` event per settled
  // run tells the router both, so a streak of effect-free turns can be stopped with its reasoning quoted.
  let turnEffects = false
  let lastReasoning = ''
  pi.on('tool_call', (event?: unknown) => {
    const call = event as { toolName?: string; input?: Record<string, unknown> }
    if (isEffectiveCall(String(call.toolName), call.input)) turnEffects = true
  })
  // Tool output is where a file's bytes enter the model's context: armor control tokens here, at the
  // worker's own boundary, the same way the operator's gateway does (agent-inbox#1085).
  pi.on('tool_result', (event?: unknown) => escapeToolResultContent((event as { content?: unknown } | undefined)?.content))
  pi.on('agent_start', () => {
    running = true
    starting = undefined
    abortedRun = false
    append('events.jsonl', { type: 'turnStarted' })
  })
  pi.on('agent_settled', (event) => {
    // Filed here, before the settle: only this process knows the order of a run's events for certain.
    const silent = !reported
    let resume = false
    if (silent && abortedRun && !handedOver) {
      if (resumes < PROVIDER_ABORT_RESUMES) resume = true
      else append('events.jsonl', { type: 'providerAbortedExhausted', resumes })
    }
    if (resume) {
      resumes += 1
      append('events.jsonl', { type: 'providerAborted', resume: resumes })
    } else if (silent && handedOver) {
      // A hand-over report frees this session and the router reads nothing after it, so this run is the worker's
      // own background task (a log tail, a finished remote build) waking a session that already answered: a nudge
      // buys a report nobody reads, and the round after files a false "finished without calling ticket_report"
      // over the real one. Measured 2026-11-14→21: all 46 workers with a REPEATED self-nudge had handed over,
      // as had 165 of the 259 with a single one; the 87 left are the forgotten call this watches for.
      append('events.jsonl', { type: 'silentAfterHandover' })
    } else if (silent && silentStreak === 0 && nudges < MAX_SELF_NUDGES) {
      // The first silence is a forgotten call: ask for the outcome, file nothing.
      silentStreak = 1
      nudges += 1
      writeFileSync(join(inbox, SILENT_NUDGE_FILE), JSON.stringify({ text: SILENT_NUDGE, mode: 'followUp' }))
      append('events.jsonl', { type: 'selfNudge' })
    } else if (silent && silentStreak === 0) {
      silentStreak = 1
      append('events.jsonl', { type: 'selfNudgeExhausted', nudges })
    } else if (silent && !silentFiled) {
      // Once per worker: 12 landed in 3 workers in a week, and the second buries the first.
      silentFiled = true
      append('reports.jsonl', { state: 'failed', summary: SILENT_FINISH, question: null, origin: 'silent' })
    } else if (!silent) {
      silentStreak = 0
    }
    reported = false
    const aborted = Boolean((event as { aborted?: boolean } | undefined)?.aborted)
    append('events.jsonl', { type: 'turn', effects: turnEffects, ...(turnEffects ? {} : { reasoning: lastReasoning.slice(0, 4000) }) })
    // The worker got back to work, so a later blip gets the full budget again.
    if (turnEffects) resumes = 0
    turnEffects = false
    for (const [name, { file }] of inflight) {
      // Aborted, or cut short by the provider: the run gave the message back, so the next drain sends it again.
      if (aborted || abortedRun) continue
      rmSync(file, { force: true })
      append('events.jsonl', { type: 'input_read', name })
    }
    inflight.clear()
    running = false
    starting = undefined
    append('events.jsonl', { type: 'settled' })
    // Last, after `running` is cleared: the send starts a new run, and mid-run sends steer (see the drain below).
    if (resume) void Promise.resolve(pi.sendUserMessage(PROVIDER_ABORT_RESUME, { deliverAs: 'followUp' })).catch(() => {})
  })
  let lastActivity = 0
  const activity = (): void => {
    const now = Date.now()
    if (now - lastActivity < ACTIVITY_EVERY_MS) return
    lastActivity = now
    append('events.jsonl', { type: 'activity' })
  }
  pi.on('tool_execution_start', activity)
  // A command streaming output is a worker at work: without this a long build read as 15 minutes of silence.
  pi.on('tool_execution_update', activity)
  pi.on('message_update', activity)
  // A steer or follow-up joins the run without an agent_start, the router's only other sign of a read.
  pi.on('message_end', (event?: unknown) => {
    const message = (event as { message?: { role?: string; content?: unknown } } | undefined)?.message
    if (providerAbortedMessage(message)) abortedRun = true
    if (message?.role === 'assistant') {
      const blocks = Array.isArray(message.content) ? message.content : []
      const text = blocks.map(part => (part as { type?: string; text?: string }).type === 'text' ? (part as { text?: string }).text ?? '' : '').join('\n').trim()
      if (text) lastReasoning = text
      return
    }
    if (message?.role !== 'user') return
    const content = message.content
    const text = typeof content === 'string' ? content : Array.isArray(content)
      ? content.map(part => (part as { type?: string; text?: string }).type === 'text' ? (part as { text?: string }).text ?? '' : '').join('\n') : ''
    for (const [name, sent] of inflight) {
      if (!text.includes(sent.text)) continue
      inflight.delete(name)
      rmSync(sent.file, { force: true })
      append('events.jsonl', { type: 'input_read', name })
      return
    }
  })

  // Not awaited: sendUserMessage can resolve only when the run ends, and a steer must land mid-run.
  const drain = (): void => {
    // pi can refuse an idle send without telling this file (mid-compaction): past the grace, send it again.
    if (starting && !running && Date.now() - starting.at >= startGraceMs) {
      inflight.delete(starting.name)
      append('events.jsonl', { type: 'inbox_error', name: starting.name, error: 'no run started; sending it again' })
      starting = undefined
    }
    for (const name of readdirSync(inbox).filter(n => n.endsWith('.json')).sort()) {
      const file = join(inbox, name)
      let input: { text: string; mode?: 'steer' | 'followUp' }
      try {
        input = JSON.parse(readFileSync(file, 'utf8')) as typeof input
      } catch (error) {
        // Unreadable by this worker and by every later one: park it out of the scan and say so once.
        renameSync(file, `${file}.corrupt`)
        append('events.jsonl', { type: 'inbox_error', name, error: String(error).slice(0, 200) })
        continue
      }
      if (inflight.has(name)) continue // sent, waiting for the run that reads it
      if (starting && !running) return // the run the last idle send starts takes the rest as queued input
      // New work from the router lifts the handover; the worker's own nudge would lift it on every silent run.
      if (name !== SILENT_NUDGE_FILE) handedOver = false
      inflight.set(name, { file, text: input.text })
      if (!running) starting = { name, at: Date.now() }
      Promise.resolve(pi.sendUserMessage(input.text, { deliverAs: input.mode ?? 'followUp' }))
        .catch((error: unknown) => {
          inflight.delete(name)
          if (starting?.name === name) starting = undefined
          append('events.jsonl', { type: 'inbox_error', error: String(error).slice(0, 200) })
        })
    }
  }
  let timer: NodeJS.Timeout | undefined
  pi.on('session_start', () => {
    if (timer) return
    timer = setInterval(drain, pollMs)
    timer.unref()
  })
  pi.on('session_shutdown', () => {
    if (timer) clearInterval(timer)
    timer = undefined
    stackLocks?.close()
    // /reload emits this before loading the new copy, which must be free to take the role again.
    rolesHeld().delete(dir)
  })
  return true
}
