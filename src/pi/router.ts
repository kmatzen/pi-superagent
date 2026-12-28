/** The router's shared surface: config, the SDK seam, the worker brief, and the admissibility policy. */
import { isListed } from './authors.ts'
import { POST_STRUCTURE } from './firstpost.ts'
import { REPORT_EXAMPLES, REPORT_WRITING, SHAPE_RULE_TEXT } from './voice.ts'
import { MAX_SHAPE_REFUSALS } from './report-tool.ts'
import { MAX_WAIT_S } from './workspace.ts'
import { parallelJobs, type WorkerLimits } from './worker-limits.ts'
import { mandateBar } from '../core/index.ts'
import { PAID_MODEL_LIMIT_USD, type PaidGrant } from './delegation.ts'
import type { PullMode } from './push-access.ts'
import type { AcceptMode, MandateBasis, Policy, SourceScope, Strength, Ticket } from '../core/index.ts'
import type { GhOptions } from './gh-api.ts'

export interface RouterConfig {
  herdrWorkspace?: string
  dataDir: string
  self: string
  bots: ReadonlySet<string>
  worktreeRoot: string
  sdkPath?: string
  maxConcurrent?: number
  workerQuietMinutes?: number
  /** Give a run's slot back to the lane after this much silence, keeping the worker alive. 0 disables. */
  workerLeaseMinutes?: number
  /** Settled checkouts to keep at startup, newest first. Measured: each one is about 570 MB. */
  keepWorktrees?: number
  /** GB cap for the work root; settled checkouts over it are swept oldest-first. Default 200. */
  workBudgetGb?: number
  /** GB to keep free on the work root's filesystem; under it, idle checkouts go, oldest first. Default 20. */
  minFreeGb?: number
  /**
   * GB of scratch (`<ticket>/.tmp`) one ticket may hold; trimmed at its next launch and swept on every pass, never
   * for a ticket with a worker on it. Default 4 — one ticket's `.tmp` reached 17 GB and filled the box (2026-11-28).
   */
  scratchCapGb?: number
  /** How often one `disk.low` is repeated into the log and the board while the floor stays breached. Default 15 min. */
  diskLowEveryMs?: number
  /** How often every running job's working folder is measured, in ms (a `du` per job, so not every beat). Default 5 min. */
  folderWatchMs?: number
  /** How often the same job is warned again while its folder keeps growing under the floor. Default: `folderWatchMs`. */
  folderWarnEveryMs?: number
  /** Per-worker scope limits (PI_SUPERAGENT_WORKER_LIMITS/MEMORY_GB/CPUS/TASKS); unset means machine-derived. */
  workerLimits?: import('./worker-limits.ts').WorkerLimitSettings
  /**
   * A file holding a scoped GitHub token to hand a worker, so it can push a branch and open a pull request as
   * that token instead of as the operator. Unset, the brief tells the worker it cannot push.
   */
  workerTokenFile?: string
  /**
   * `owner/repo=/path/token` entries (also `owner/*`, `*`): a per-repository worker credential that overrides
   * `workerTokenFile` for the repositories it names. Nothing is exposed to a worker whose ticket targets a
   * repository this list does not name.
   */
  workerTokenMap?: string
  /** How the target repository is reached, from the preflight. Unset means the credential's own pull-request route. */
  pullMode?: PullMode
  /** A JSON ledger of GPU job claims (`{ entries: [{ ref, session, expiresAt }] }`), handed to workers: a worker that
   *  still holds a claim must schedule a wake-up before it hands over. Unset, nothing is checked. */
  claimsFile?: string
  /** The green command the PR-open gate runs on a worker's head before its pull request opens; inert when unset and the repo declares none (agent-inbox#2164). */
  greenCommand?: string
  /** Milliseconds a worker session gets to reach its prompt (PI_SUPERAGENT_WORKER_START_MS); the default is 2 minutes. */
  workerStartMs?: number
  /** How long a close that waits on an open pull request waits before GitHub is asked again; default 10 min. */
  closeRecheckMs?: number
  /** Report a worker that has run this long without finishing. Reports; never kills. */
  workerDeadlineHours?: number
  /**
   * How often the deadline report repeats while a worker stays over it (default 60 min). It must repeat: a
   * leased run emits no event, so a once-per-run flag is never cleared and one report at 6 h is followed by
   * silence (pi-superagent#234). Must be positive — every beat would post on the thread.
   */
  workerDeadlineRepeatMinutes?: number
  /** A run silent this long with a network child (an `ssh` to a compute pod) at least that old in its tree is reported blocked on it, and Overdue stands down; 0 disables. */
  workerStallMinutes?: number
  /** How often that blocked report repeats while the same child is still there. Default 60 min. */
  workerStallReportMinutes?: number
  /**
   * Park a worker whose session is settled (not on a run) and quiet this long: its slot goes back to the
   * queue, its tab closes, its ticket gets a comment. Default 20 min. (agent-inbox#1085)
   */
  workerIdleParkMinutes?: number
  /**
   * How long from a `waiting` report that names no wake of its own until the router calls a fresh worker back.
   * Default 6 h. (agent-inbox#1127)
   */
  wakeDefaultHours?: number
  /**
   * Stop a worker after this many consecutive turns that wrote no file, ran no test, made no commit and
   * opened no pull request, quoting its last reasoning block on the ticket. Default 12. (agent-inbox#1085)
   */
  workerSpinTurns?: number
  /**
   * The watched repository carries asks, not code: don't hand a worker a checkout of the ask board, and tell it
   * to clone the repository the request names. Off by default, since a single-repository deployment works code
   * out of the repository it watches.
   */
  watchRepoIsAsks?: boolean
  judgeThinking?: string
  /**
   * What the judge session gets to open and to start its first run. Default 2 min against a measured 20-45 s
   * open; past it the session is wedged, so its evals go back for a retry and its tab is reaped.
   */
  judgeReadyMs?: number
  /** Extension paths the judge loads by name — the fleet's model-lane provider, or the judge speaks to the ingress wall. */
  judgeExtensions?: string[]
  /** Times one ask is re-sent after a 504 gateway cut or a 429 relay-busy. Default 2; 0 turns the retry off. */
  judgeRetries?: number
  /** The wait before re-sending a request the gateway cut, when the failure names no `retryAfter`. Default 2000 ms. */
  judgeRetryDelayMs?: number
  /** How long to wait for pi's `agent_settled` after its `agent_end` before calling the turn cut. Default 5000 ms; pi's real gap is 1-6 ms. */
  judgeSettleGraceMs?: number
  /** An eval the judge owes an answer to, unanswered this long, is a stalled judge (default 15 min). */
  judgeStallMs?: number
  /** How often one judge stall is repeated into the log and the board. Default 5 min. */
  judgeStallReportMs?: number
  /** The window the judge's 3 reap-and-reopen tries are counted in, so they age out and recovery can run again. Default 30 min. */
  judgeReopenWindowMs?: number
  alertIssue?: number
  alertRepo?: string
  /** Judge asks one issue may cause per day by editing its own title/body. `PI_SUPERAGENT_REVISION_ASK_BOUND`, default 4. */
  revisionAskBound?: number
  /** Launches one login's feed may cause per day, past which the sweep's queue demotes it.
   *  `PI_SUPERAGENT_SOURCE_STAFF_BOUND`, default 4. A bound on order, never a removal from the board. */
  sourceStaffBound?: number
  /** The paid-model grants this deployment declares, replacing the `paid-model=<model>:<usd>` label (design §5).
   *  `PI_SUPERAGENT_PAID_MODEL_GRANTS=model:usd,model:usd`. */
  paidModelGrants?: PaidGrant[]
  /** 'herdr': each worker is its own pi session in a herdr tab. Unset, workers run in-process (tests only). */
  workers?: 'herdr'
  herdrBin?: string
  evalTimeoutMs?: number
  /** How often the loop polls without being nudged; the panel's freshness is this number. */
  tickMs?: number
  /**
   * How long a tick may wait on the launch queue. It never waits on worker capacity: the queue is gated on a free
   * worker slot, and a tick that awaits that is re-entered only when the fleet goes quiet (measured 2026-11-09:
   * 7 ticks in 6.6 h against a 30 s timer, #303).
   */
  launchDrainMs?: number
  /** A tick that has not finished in this long is stalled: name the stage in the log and fail `superagent status`. */
  tickStallMs?: number
  /** How often one stall is repeated into the log and health.json: a wedged await is one fact, not 2880 lines a day. */
  tickStallReportMs?: number
  /** A tick that has not finished in this long is given up on and a fresh one started, so the cadence survives it. */
  tickAbandonMs?: number
  /** Most followed pull requests one tick reads, and the wall clock it spends starting them (#303). */
  pullReadsPerTick?: number
  pullReadBudgetMs?: number
  /** How long the merge floor one link of a stack gets before the next link may take it. */
  mergeFloorMs?: number
  policyVersion?: string
  /** Serve the panel and the management API on 127.0.0.1:port; unset means no panel. */
  panelPort?: number
  /** Extra Host names the panel answers, for a reverse proxy on a box address. Localhost always answers. */
  panelHosts?: string[]
  /** Require the panel token on reads too, for a panel a proxy exposes beyond localhost. */
  panelTokenAllRequests?: boolean
  /**
   * How often a settled ticket gets a worker when nothing it waits on has moved. The pre-dispatch freshness gate
   * (`freshness.ts`) withholds the dispatches before that: a ticket whose last receipt is `ready`/`blocked` on a
   * pull request nobody has reviewed, with no new answer on its ask, is in the state its receipt already told.
   * Unset means 24 hours, and the valve exists so a gate that cannot see a move cannot mute a ticket for good.
   */
  freshnessRedispatchHours?: number
  prepare?: string
  githubRepo?: string
  githubSelf?: string
  /** The agent's own GitHub account, by a file holding its token: the router reads and posts on the watched repository as it. */
  githubTokenFile?: string
  /**
   * Checkouts this deployment reads besides the ticket clones — the watched board's checkout, the checkout the
   * router runs from. Each one is scanned for a credential baked into its remote URL (see git-credentials.ts).
   */
  watchedCheckouts?: readonly string[]
  /** The gh binary; tests put a stand-in here. */
  ghBin?: string
  blockedCommands?: readonly string[]
  /** Off by default: a worker that delegates escapes its mandate, workspace and report. */
  allowDelegation?: boolean
  /** Login patterns the router hears; set, the list replaces the write-access rule (see scopeOf). */
  allowed?: ReadonlySet<string>
  /**
   * Leave the watched repository's issue open when its ticket finishes with nothing to wait on. Off by default:
   * an open, labelled issue is a request intake hears again, which is how a finished ticket kept recruiting
   * workers (issue #309). `PI_SUPERAGENT_KEEP_ISSUES_OPEN=1` restores it.
   */
  keepIssuesOpen?: boolean
  /**
   * Times the same conclusion may be reported on one ticket before it stops recruiting sessions and says so on
   * itself. Default 3. `PI_SUPERAGENT_REPORT_CAP`.
   */
  reportCap?: number
  /** Launches one issue gets from the standing queue per day. `PI_SUPERAGENT_REGRANT_CAP`, default 2: the cap
   *  stops churn on one issue, it is not the fleet's throughput limit, so a starved lane raises it here. */
  regrantCap?: number
  /** Unanswered judge work the standing queue will grant into before it defers. `PI_SUPERAGENT_REGRANT_JUDGE_BACKLOG`,
   *  unset uses 4, about three 45 s beats of judge time: a grant is a Trigger, and a Trigger buys a judge turn. */
  regrantJudgeBacklog?: number
  /** Evaluations in flight before the ready sweep stands down. `PI_SUPERAGENT_SWEEP_EVAL_BOUND`, default 2. */
  sweepEvalBound?: number
  /** Minutes between judge reevaluations of quiet open issues (including blocked or previously ignored ones). `PI_SUPERAGENT_SWEEP_REEVAL_MINUTES`, default 60; 0 disables periodic reevaluation. */
  sweepReevalMinutes?: number
  /** What one day of paid delegations adds to. `PI_SUPERAGENT_PAID_MODEL_LIMIT_USD`, default 5. */
  paidModelLimitUsd?: number
}

export interface SdkSurface {
  createAgentSession(options: Record<string, unknown>): Promise<{
    session: {
      sessionId: string
      prompt(text: string, options?: { streamingBehavior?: string }): Promise<void>
      subscribe(listener: (event: { type: string }) => void): () => void
      abort(): void
      dispose(): void
    }
  }>
  SessionManager: { inMemory(cwd: string): unknown }
  /** pi's documented way to add an inline extension to a session or leave discovered resources out. */
  DefaultResourceLoader: new (options: Record<string, unknown>) => {
    reload(): Promise<void>
    /** pi's own verdict on the load: `extensions` is what it took, `errors` why the rest is missing. */
    getExtensions?(): { extensions: unknown[], errors?: Array<{ path: string, error: string }> }
  }
  getAgentDir(): string
}

/** Pull requests are read as gh's own login: workers open them as that account, and a reader that cannot see
 *  one would take it for closed and end its ticket. */
export const ghAccounts = (config: RouterConfig, onCall?: (args: readonly string[]) => void): { watched: GhOptions; pulls: GhOptions } => {
  const bin = config.ghBin ? { bin: config.ghBin } : {}
  const token = config.githubTokenFile ? { tokenFile: config.githubTokenFile } : {}
  const counted = onCall ? { onCall } : {}
  // One account for every call (the operator's rule 2026-11-08): the token file is GitHub, not the gh login.
  return { watched: { ...bin, ...token, ...counted }, pulls: { ...bin, ...token, ...counted } }
}

export async function loadSdk(config: RouterConfig): Promise<SdkSurface> {
  const spec = config.sdkPath ?? '@earendil-works/pi-coding-agent'
  return await import(spec) as unknown as SdkSurface
}

/** Cap-and-tell for a paid grant: the ceiling, what a call must carry, and what is charged. */
export const paidBrief = (grants: readonly PaidGrant[], spendCapUsd?: number): string => {
  const cap = spendCapUsd !== undefined && spendCapUsd > 0 ? spendCapUsd : PAID_MODEL_LIMIT_USD
  return [
    'A paid model is a Copilot model that costs the operator money, and your ticket grants one by label, per ask:',
    grants.map(g => `\`paid-model=${g.model}:${g.capUsd}\``).join(', '),
    'That label authorizes exactly those models, for this ticket, up to that many dollars - a spend ceiling, not a',
    "licence to delegate the rest of the issue. Your session's guard checks the ceiling before the child model starts,",
    'and it is fail-closed: a paid delegation with no declared `maxCostUsd`, one over the cap, and any delegation while',
    'the spend ledger is unreadable are all refused. Name one granted model, declare the money it costs',
    '(`maxCostUsd` > 0), and every granted dollar is charged to this ticket for 24 hours, so the ceiling you see is what',
    `is left. Paid delegations on this deployment add to at most $${cap.toFixed(2)} a day across every ticket. Free`,
    'delegation is unchanged, `modelScope` stays the allowlist, and this grants no model outside it. The label is a',
    "ceiling, not the lane: the paid lane's own guard gates the call as well, and its refusal names the ceiling a",
    'person raises.',
  ].join('\n')
}

export const briefFor = (ticket: Ticket, worktree: string, limits?: WorkerLimits | null): string => [
  `You are a worker on ${ticket.channels[0]?.thread ?? ticket.id}: ${ticket.title}.`,
  `Mandate: ${ticket.mandate?.scope ?? '(the ticket text)'}`,
  `Pass bar: ${mandateBar(ticket.mandate) || '(the ticket text)'}`,
  'The pass bar is what your report is judged against: say in the summary how each part of it is met, by name.',
  `Worktree: ${worktree}. Work there; do not touch the primary checkout.`,
  `Finish with the ticket_report tool: state one of ready, blocked, failed, cancelled; summary = what`,
  `the person who asked reads, posted on the issue; notes = what the next worker on this ticket needs (where things are, commands,`,
  `what to check), never posted; question = the single yes/no the operator must answer, and only for state=blocked.`,
  'End every run with ticket_report, including a run that answers a follow-up: a run that ends without it is',
  'posted on the issue as stopped without a result, and your prose answer stays in this tab, unread.',
  'A ready or blocked report is your last act: it hands the ticket to a person and frees this session, so finish every',
  'change first, then report, then end your turn. Tools stop working after it until a new message arrives, and nothing',
  'you do on your own afterwards is read.',
  REPORT_WRITING,
  REPORT_EXAMPLES,
  // agent-inbox#2134: this sentence promises the checker, so it renders the caps from the checker's own constants —
  // a brief quoting 30 words beside a gate enforcing 23 cannot exist.
  `summary is checked before it is posted: a summary that fails the plain-language shape check is refused for the first ${MAX_SHAPE_REFUSALS} calls, then it posts with the hints appended. ${SHAPE_RULE_TEXT}`,
  'The report review also checks whether the person can understand the result and act.',
  'You cannot edit the ticket or post reply comments: the guard refuses `gh issue comment`/`edit`/`close` and `gh pr comment` in',
  'your bash, the router writes the receipts, and ticket_report is the only channel from you to the thread.',
  'Write in English: every pull request title and body, issue comment, commit message, code comment and ticket_report,',
  'whatever language you think in. Text in another language is refused before it is sent.',
  'Every post you publish is GitHub markdown in blocks. ' + POST_STRUCTURE,
  'Someone always watches what you start. If you leave something running (a training job, CI, a deploy), report waiting',
  'with wakeInMinutes, when it should next be checked, and say in notes what to check: a fresh worker is called',
  'back then. Report ready only when nothing you started still runs. While you hold a GPU job claim, a report or a question',
  'without a wake-up is refused: schedule one, or stop the job and release the claim.',
  'Never write a closing keyword for this ticket\'s issue (Closes, Fixes or Resolves with its reference) in a pull request or',
  'commit: the first merge would close the issue while the other pull requests are open. The guard enforces it now and refuses',
  'the bare form too — `git commit -m "… Closes #340"` in the ticket\'s own repository resolves #340 against that repository',
  'when the commit lands. Write "Part of" with the reference instead; the router closes the issue when every pull request is done.',
  'This machine is shared: budget CPU and memory. Run builds and tests sequentially, cap parallel jobs',
  // agent-inbox#2140: the -j/-n figures are parallelJobs over the resolved limits, the same computation limitsBrief quotes.
  limits ? `(make -j${parallelJobs(limits)}, pytest -n${parallelJobs(limits)}, not an unbounded fan-out), avoid pulling huge caches, and stop every process`
    : '(make -jN and pytest -nN, N the CPU cores your hard limits name, not an unbounded fan-out), avoid pulling huge caches, and stop every process',
  'you started before you report.',
  'Signal only a process you started in this run, from a pid file you wrote in this run: never pkill a process by name,',
  'never a pid you found with pgrep or ps — and the guard enforces it now: pkill, pgrep and killall are refused, and so is',
  '`kill` of a pid no pid file this run wrote names. Start a background process with',
  '`your-cmd & echo $! > <worker dir>/pids/run.pid` and signal it from that file with `kill $(cat <worker dir>/pids/run.pid)`.',
  'On 2026-11-30 a worker ran `pgrep -x pi` and killed the live router it matched, and the fleet was down for five minutes.',
  'The shared state directory follows the same rule: never run superagent status, start, stop, restart or remedy against it,',
  'only against a state directory this run created.',
  'Its disk is shared and small, and it filled to 0 bytes twice: never download model weights, datasets or checkpoints',
  'onto it — that work runs on a remote pod. Write scratch to $TMPDIR, which is inside your workspace: the bash guard',
  'refuses a command that spells out a /tmp path, because /tmp is a small RAM disk.',
  'Before a ready report delete what you made that is not code (outputs, downloads, a .venv you no longer need). The',
  'router clears shared caches and idle checkouts when the disk runs low, and starts no new worker while it is nearly full.',
  // agent-inbox#2139: this sentence promises the wait cap, so it renders MAX_WAIT_S from the guard's own constant and
  // states what longWait now enforces: payloads are re-scanned, so wrapping the wait does not hide it.
  `Waiting on CI: poll it one step per command (\`gh pr checks\`, then \`sleep ${MAX_WAIT_S}\` at most, and again), never one long`,
  `wait: a person's review reaches you only between commands, and the guard re-scans \`bash -c\`/\`python -c\` payloads, \`$(…)\` substitutions, \`watch\` and \`tail -f\`, and refuses a blocking wait past ${MAX_WAIT_S} s.`,
  'The fleet stops a worker whose turns keep producing no file write, no test run, no commit and no pull',
  'request, and posts what it was reasoning about for a person to redirect. Reasoning that changes nothing',
  'is not progress: when the mandate asks for code, write it; when it asks a question, report it.',
].join('\n')

/** The ask board is not the code repository, so a brief demanding a pull request names the credential that writes it. */
export const pushCredentialBrief = (repo: string, tokenFile: string): string => [
  `This ticket's work lands in ${repo}, which the board's own credential cannot write. The credential you carry for it`,
  `is ${tokenFile}: your \`gh\` and \`git push\` already speak as that account, so clone, push and run`,
  '`gh pr create --repo ' + repo + '` as usual. Prove the pair once before you build on it: `gh api repos/' + repo + ' --jq .permissions.push`.',
  'The account owning that credential is the pull request\'s author, not the board\'s bot, so its body says the change is',
  'agent-authored and opened with the repository owner\'s credential by request — a board cannot tell an agent\'s pull',
  'request from the person\'s own typing by its author alone.',
].join('\n')

/**
 * How work reaches its repository. `pull-request` is the normal route; `patch-and-receipt` is what the preflight
 * selects when the credential reads the repository but cannot push (agent-inbox#1304); `no-github` is no credential.
 */
export const pullBrief = (closes?: string, mode: PullMode | boolean = 'pull-request'): string => {
  const kind: PullMode | 'no-github' = mode === true ? 'pull-request' : mode === false ? 'no-github' : mode
  if (kind === 'patch-and-receipt') return [
    'Preflight checked your GitHub credential against the target repository: it can read that repository and commit to a',
    'checkout of it, but it cannot push, and it cannot open a pull request. Do not spend the run discovering this at the end.',
    'Two routes deliver, and you choose one before you start. (1) Fork it: `gh repo fork <owner>/<repo> --remote-name fork`,',
    'push your branch to the fork, and open a pull request against the target with `gh pr create --repo <owner>/<repo>`,',
    'naming in its body the licence of any code you copied in. That is a normal delivery: report ready with its URL.',
    '(2) When forking is refused, commit on a new branch in your workspace and report ready with `branch` set to that name:',
    'the router pushes that branch to the target repository itself under `fleet/<ticket>/` and opens the pull request there,',
    'so the ticket carries a real pull request in the repository that owns the code. When neither route can carry the change,',
    'report blocked with the question naming the grant you lack.',
    'Never a third route: a git bundle, a patch archive, a tarball, or a path on this box is not delivery — the box',
    'deletes them, and a ready report naming one closes the ticket over work nobody can find (agent-inbox#1504).',
  ].join('\n')
  if (kind === 'no-github') return [
    'If the request changes code or files, work in the git checkout inside your workspace on a new branch and commit it',
    'there. This worker has no GitHub access, so do not try to push or open a pull request. Commits that live only on this',
    'box are not delivered: report blocked with the question "Who will push branch <name> from ticket <id>?", and name',
    'the branch and the workspace path in the summary so that person can act on it. Never a git bundle, a patch archive,',
    'or a tarball in its place: the box deletes them, and the ticket closes over work nobody can find (agent-inbox#1504).',
    'A request that changes no repository, such as a question, an investigation or an operation, reports ready as it is.',
  ].join('\n')
  return [
    'If the request changes code or files in a GitHub repository, work in a git checkout inside your workspace on a new branch,',
    'push it, and open a pull request with `gh pr create`, ready for review rather than a draft. Its body says what changed and',
    'Where the repository declares a green command (its `.project-doctor.json` `green`), the fleet runs it on your head before',
    'the pull request opens: the body\'s `Test:` line is set from that command\'s verbatim last output line, a `Test:` line that',
    'disagrees with the run refuses the open, and `waiting-on-human` is applied only when the command exits 0 — a red head opens',
    'with `needs-decision` and the failing line in a comment (agent-inbox#2164).',
    `why${closes ? `, and ends with \`Closes ${closes}\` when merging it completes the request` : ''}. Report ready with pullRequests`,
    'set to its URL: the ticket then waits for the pull request, comments and reviews on it come to you, and the ticket ends when',
    'it is merged or closed. Do not comment on the pull request yourself. A request that changes no repository, such as a',
    'question, an investigation or an operation, reports ready without one. When the work needs several pull requests,',
    'in one repository or across several, list every one in pullRequests: the board computes the merge order from the base and',
    'head branches the pull reads carry, so a stack link listed before its own base is stored after it and said on the issue.',
    'The issue shows that computed order with each one\'s state, and when one merges you hear about it to make the follow-on',
    'change the rest need.',
    'A review reaches you with its comments on the code numbered: answer every number, by changing the code or by saying',
    'why not, and in ticket_report list each number with what you did — the report gate reads the review back from',
    'GitHub, and a ready report is refused while the newest human review has a numbered comment with no reply on',
    'GitHub and no number named in the report (agent-inbox#2130). A comment left unanswered is the review not done.',
    'When the checkout you changed will not take your push, fork it and open the pull request from the fork; when no route',
    'to GitHub exists, report blocked naming the grant you lack. Never a git bundle, a patch archive, or a path on this box',
    'for a person to push: the box deletes those, and a ready report naming one closes the ticket over invisible work.',
    'Say who can merge from what you checked, not from what you assume. Read the repository first: '
    + '`gh pr view <url> --json state,mergedAt,autoMergeRequest`. Where auto-merge is enabled the fleet merges green '
    + 'pull requests: arm it with `gh pr merge <n> --auto` and the repository\'s merge method, prove the arming by '
    + 'reading `autoMergeRequest` back non-null, and report the merge that is coming. Never ask a person for a merge '
    + 'click you are allowed to arm. Ask a person to merge only where auto-merge is off and your account cannot merge '
    + 'it, and name the read that told you so.',
    'A report states a pull request\'s state as read while you write it, not as read when you last looked: re-read it '
    + 'in the same breath as the report. A pull request that merged while you worked is reported merged and asks no '
    + 'one for anything — the router reads the pull requests a report names before it posts the receipt, so an ask '
    + 'about a merged pull request is struck from it as the moot ask it is.',
  ].join('\n')
}

/** One rule the judge may name on an accept. The judge prompt's vocabulary and the admissibility gate both read
 *  this one list, so they cannot drift: a rules list naming a string outside it admits nothing (agent-inbox#2137). */
export interface InferredRule {
  readonly id: string
  readonly name: string
  /** A rule admits inference, never a person's words: an explicit ask speaks for itself. */
  readonly admits: Strength
  /** The observation modes this rule is legal under. A candidate observed under any other mode, or under none, is not admitted by it. */
  readonly modes: readonly AcceptMode[]
  /** A disabled rule admits nothing; its id stays listed so an old Mandate basis keeps naming a known rule. */
  readonly enabled: boolean
}

/** The rules an inferred accept may name. Adding one here adds it to the judge's prompt; disabling one retires it
 *  from the gate — the prompt and the gate read this export, so the two cannot disagree (agent-inbox#2137). */
export const INFERRED_RULES: readonly InferredRule[] = [
  { id: 'swept-ready-ask',
    name: 'The ready sweep found a free slot and the issue is work an agent can take now.',
    admits: 'inferred', modes: ['auto'], enabled: true },
  { id: 'artifact-implies-request',
    name: 'A person posted an artifact — an alert, a log, a link — and posting it is the request to resolve what it shows.',
    admits: 'inferred', modes: ['observe', 'auto'], enabled: true },
]

export const inferredRuleIds = (): string[] => INFERRED_RULES.filter(rule => rule.enabled).map(rule => rule.id)

/** The `admitsInferred` gate: every named rule is a member of {@link INFERRED_RULES}, enabled, admits this
 *  strength, and is legal under the candidate's observation mode. An empty list, an invented id, a disabled rule,
 *  or a rule for another mode returns false, and the accept starts no ticket — `rules.length > 0` let the model
 *  grant itself the accept with any non-empty string (agent-inbox#2137). */
export function admitsInferredRules(rules: readonly string[], basis?: MandateBasis): boolean {
  if (rules.length === 0) return false
  const mode = basis && 'observation' in basis ? basis.observation?.mode : undefined
  return rules.every(id => INFERRED_RULES.some(rule => rule.id === id
    && rule.enabled && rule.admits === 'inferred'
    && mode !== undefined && rule.modes.includes(mode)))
}

export function policyOf(config: RouterConfig): Policy {
  return {
    // v2 marks the judge brief that treats a bare artifact link as the request it implies.
    version: 'v2',
    paused: false,
    // Longer than the router needs to answer one eval under load: a deadline it cannot meet turns every
    // pending judgement into a requeue, and the requeues are what pin the session at full CPU.
    evalTimeoutMs: config.evalTimeoutMs ?? 300_000,
    // Admission is policy, not a model call: a person, explicitly, on a thread the router listens to. The
    // author is checked again here because a trigger stored before bot names were matched as patterns still
    // says human, and one such trigger (an agent asking the operator to approve a test) became a ticket to run it.
    gate: trigger => trigger.meta?.sweep === true
      // The ready sweep asks for a free slot, so the sender is the router and not a person: an inferred candidate,
      // admissible only on rules `admitsInferredRules` finds in `INFERRED_RULES` — enabled and legal for the
      // candidate's observation mode — and the judge's prompt enumerates that same registry, so a string the model
      // invented admits nothing (agent-inbox#2137). Inferred is the strength that cannot stop a
      // ticket, cannot resume one, and cannot speak as an operator's explicit request.
      ? { admissible: true, strength: 'inferred', basis: { via: 'sweep', observation: { mode: 'auto' } } }
      : (trigger.human && !isListed(trigger.actor.id, config.bots)
        ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } }
        : { admissible: false, reason: 'not human' }),
    revalidate: () => true,
    admitsInferred: admitsInferredRules,
  }
}

/** GitHub's author associations that come with write access; MEMBER is any member of the owning organization. */
const WRITERS: ReadonlySet<string> = new Set(['OWNER', 'MEMBER', 'COLLABORATOR'])

/** Who the router hears at all. On a public repository anyone can open an issue, and an issue starts a worker
 *  with a shell on this machine, so a stranger's issue, comment or review stops here: before the judge spends
 *  a turn on it, and before it reaches a worker as input. */
export function scopeOf(config: RouterConfig): SourceScope {
  return {
    scope: ({ source, meta }) => {
      if (source !== 'github') return { listened: true, observed: false }
      // Host-authored, not speech: the pull follower's merge-conflict notice is the router telling its own
      // ticket a fact about its own pull request. Its actor is the router and its association is None, so
      // the write-access rule below would filter the notice before the ticket that waits on the pull
      // request ever hears it (it did, on every deployment, from the day the notice shipped).
      // A merge of one of the ticket's pull requests is the same kind of fact, and only someone with write access merges.
      // A wake-up is the router keeping an appointment a worker made: its own notice, like the two above.
      if (meta.via === 'conflict' || meta.via === 'merge' || meta.via === 'wake') return { listened: true, observed: false }
      const heard = config.allowed
        ? isListed(typeof meta.author === 'string' ? meta.author : '', config.allowed)
        : WRITERS.has(String(meta.association))
      return heard ? { listened: true, observed: false } : { listened: false, reason: 'senderNotMember' }
    },
  }
}
