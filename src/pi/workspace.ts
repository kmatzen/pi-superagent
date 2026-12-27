/** A workspace per ticket, a prepare command that must succeed, and blocked names that refuse on its PATH. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { execFile, execFileSync } from 'node:child_process'
import { checkoutDirs, describeCredentials, findEmbeddedGitCredentials } from './git-credentials.ts'
import {
  appendLedger, authorizeDelegation, checkFleetSpend, ledgerPath, PAID_CAPABLE_TOOLS, paidAsk, readLedger,
  spendCapOf, type PaidGrant,
} from './delegation.ts'

export interface WorkspaceRequest {
  root: string
  ticketId: string
  /** Runs in the workspace before the session starts, with PI_SUPERAGENT_* set. */
  prepare?: string
  /** Personal CLIs and publishers: names that must not run under the operator's identity. */
  blockedCommands?: readonly string[]
  stateDir: string
}

/**
 * A worker runs as the operator: in a herdr tab, with the operator's HOME, harness, keys and logins (operator,
 * 2026-11-10: agents have all the power). What bounds it is the guard in its own pi: blocked commands, writes
 * kept in the workspace. A per-worker HOME was built here once and never reached a herdr worker, so it is gone.
 */
export interface PreparedWorkspace {
  dir: string
  path: string
}

export class WorkspaceError extends Error {
  constructor(readonly code: string, message: string, readonly detail?: string) {
    super(detail ? `${message}: ${detail.split('\n').slice(-3).join(' / ')}` : message)
  }
}

const SAFE = /^[A-Za-z0-9._-]+$/

export function prepareWorkspace(request: WorkspaceRequest): PreparedWorkspace {
  if (!SAFE.test(request.ticketId) || ['.', '..'].includes(request.ticketId)) throw new WorkspaceError('bad-ticket-id', `refusing a workspace named ${request.ticketId}`)
  const dir = join(request.root, request.ticketId)
  try {
    mkdirSync(request.root, { recursive: true, mode: 0o700 })
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new WorkspaceError('workspace-unwritable', `cannot create ${dir}`, error instanceof Error ? error.message : String(error))
  }
  const bin = shims(request.stateDir, request.blockedCommands ?? [])
  const path = `${bin}:${process.env.PATH ?? ''}`
  // The prepare script is the operator's own file, so it runs with the operator's environment.
  const prepareEnv = { ...process.env as Record<string, string>, PATH: path, PI_SUPERAGENT_TICKET: request.ticketId, PI_SUPERAGENT_DIR: dir }
  if (request.prepare) {
    try {
      execFileSync('/bin/bash', ['-lc', request.prepare], { cwd: dir, env: prepareEnv, encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      const e = error as { stderr?: string; message?: string; signal?: string }
      throw new WorkspaceError('prepare-failed', `prepare command failed for ${request.ticketId}`, e.stderr || e.message || e.signal || 'unknown')
    }
  }
  return { dir, path }
}

const run = promisify(execFile)

/**
 * git consults the host section's helpers on a fetch and sends them no `path=`, so an owner-prefixed section in
 * global config (`credential.https://github.com/<owner>/.helper`) is never consulted — measured with GIT_TRACE on
 * git 2.55 (macOS) and 2.43 (Linux). The clone is where the repository is known, so its local host section is where
 * the owner's token belongs; without it every push from a personal-repo ticket takes the gh login and the worker
 * reports a patch for a person to push (agent-inbox#1506).
 */
export function routeOwnerCredential(dir: string, repo: string, helper: string | undefined): void {
  const owner = repo.split('/')[0]
  // git config writes to the repo it finds by walking up: a non-clone workspace wrote this into an ancestor's config, and exits 128 with none.
  if (!owner || !helper || !existsSync(helper) || !existsSync(join(dir, '.git'))) return
  // The empty value is git's clear sentinel: it drops the inherited gh login; --replace-all because the key is a multivar, and a resume's plain `config key ''` dies at rc=5.
  execFileSync('git', ['-C', dir, 'config', '--replace-all', 'credential.https://github.com.helper', ''], { stdio: 'ignore' })
  execFileSync('git', ['-C', dir, 'config', '--add', 'credential.https://github.com.helper', `!${helper} ${owner}`], { stdio: 'ignore' })
}

/** Publish only a complete checkout. Resumed workers keep their branch, edits and any legacy workspace. */
export async function checkoutRepository(workspace: PreparedWorkspace, repo: string, ticketId: string, credentialHelper?: string) {
  if (readdirSync(workspace.dir).length) {
    routeOwnerCredential(workspace.dir, repo, credentialHelper)
    return
  }
  // An enterprise-managed account name carries an underscore: the watched board's own account is one, and a
  // stricter owner pattern refused to clone it, so no worker could start.
  const [owner, name] = repo.split('/')
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9_.-]+$/.test(repo) || [owner, name].some(part => !part || !/[A-Za-z0-9]/.test(part) || ['.', '..'].includes(part))) {
    throw new WorkspaceError('prepare-failed', `invalid GitHub repository: ${repo}`)
  }
  const stage = mkdtempSync(`${workspace.dir}.clone-`)
  const options = { cwd: stage, timeout: 300_000 }
  try {
    await run('gh', ['repo', 'clone', `github.com/${repo}`, '.', '--', '--quiet'], options)
    await run('git', ['switch', '-c', `superagent/${ticketId}`], options)
    // A checkout that carries a credential in its remote URL hands that secret to the worker session, which
    // prints `git remote -v` in the ordinary course of work and puts it in a transcript. Refuse the checkout.
    const leaked = findEmbeddedGitCredentials(stage)
    if (leaked.length) {
      throw new WorkspaceError('git-credential-in-url', `refusing to hand ${repo} to ${ticketId}: the clone's git config carries a credential`, describeCredentials(stage, leaked))
    }
    routeOwnerCredential(stage, repo, credentialHelper)
    renameSync(stage, workspace.dir)
  } catch (error) {
    // A guard's refusal is its own reason: wrapping it in `prepare-failed` hides the credential from the log.
    if (error instanceof WorkspaceError) throw error
    throw new WorkspaceError('prepare-failed', `cannot prepare ${repo} for ${ticketId}`, (error as Error).message)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

/** One directory, first on PATH, holding a refusal for every blocked name. A shim says what it refused. */
export function shims(stateDir: string, blocked: readonly string[]): string {
  const bin = join(stateDir, 'worker-bin')
  mkdirSync(bin, { recursive: true, mode: 0o700 })
  for (const name of blocked) {
    if (!SAFE.test(name)) throw new WorkspaceError('bad-command-name', `refusing to shim a command named ${name}`)
    const file = join(bin, name)
    writeFileSync(file, '#!/bin/sh\n'
      + `echo "superagent: ${name} is blocked for ticket workers (the operator's identity is not yours to use)" >&2\n`
      + 'exit 126\n')
    chmodSync(file, 0o755)
  }
  return bin
}

/** What `superagent status` reads as code 3: a router that cannot start its work is not a healthy one. */
export function setupProblems(request: { root: string; stateDir: string; checkouts?: readonly string[] }): Array<{ code: string; place: string; detail: string }> {
  const problems: Array<{ code: string; place: string; detail: string }> = []
  if (!existsSync(request.stateDir)) problems.push({ code: 'state-missing', place: 'Deployment', detail: `no state directory at ${request.stateDir}` })
  if (!writable(request.root)) problems.push({ code: 'worktrees-unwritable', place: 'Execution', detail: `cannot write ${request.root}` })
  // Every checkout this deployment reads: the ones the operator named, the one the router runs from, and the
  // ticket checkouts under the worktree root. A credential in any of them is readable by every user on the
  // box and printed by every worker that runs `git remote -v`, so it is a setup problem, not a lint.
  for (const dir of new Set([...(request.checkouts ?? []), ...checkoutDirs(request.root)])) {
    const findings = findEmbeddedGitCredentials(dir)
    if (findings.length) problems.push({ code: 'git-credential-in-url', place: 'Deployment', detail: describeCredentials(dir, findings) })
  }
  return problems
}

const writable = (dir: string): boolean => {
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); return existsSync(dir) } catch { return false }
}

/** A paid model costs the operator money, and a label on the ask is what buys it, for one ask and one ceiling. */
export interface PaidModelPolicy {
  grants: readonly PaidGrant[]
  stateDir: string
  ticket: string
  at?: () => string
  /** `PI_SUPERAGENT_PAID_MODEL_LIMIT_USD`. */
  spendCapUsd?: number
}

/**
 * The part of the worker's boundary pi can enforce: a tool call is allowed, or refused with a reason.
 * A PATH shim cannot reach a worker's shell through the SDK today, so the rule lives at the tool call,
 * where an extension does have a veto.
 */
export interface ToolCallPolicy {
  blocked: readonly string[]
  workspace: string
  allowDelegation?: boolean
  paidModel?: PaidModelPolicy
  /** Paid delegations this session has been granted; a restart re-reads the ceiling from the ledger, not here. */
  paidModelSpend?: number
  /** Where this run's pid files live; a `kill` must show its pid in a file here (agent-inbox#2123). */
  pidDir?: string
  /** The launch's CPU share in percent (WorkerLimits.cpuPercent); ceil(percent/100) caps parallel fan-out (agent-inbox#2133). */
  cpuPercent?: number
}

export type ToolCall = { toolName: string; args: Record<string, unknown> }

type ToolCallHook = (event: { toolName: string; input?: Record<string, unknown> }) => { block: true; reason: string } | undefined

/** The policy as an inline pi extension: `tool_call` is where pi lets an extension refuse a call before it runs. */
export function guardExtension(policy: ToolCallPolicy): (pi: { on(event: 'tool_call', handler: ToolCallHook): void }) => void {
  return pi => pi.on('tool_call', event => {
    const verdict = decideToolCall({ toolName: event.toolName, args: event.input ?? {} }, policy)
    return verdict ? { block: true, reason: verdict.deny } : undefined
  })
}

/** Delegated work leaves the mandate, the workspace bound and the report behind. */
export const DELEGATION_TOOLS = ['subagent', 'workflow', 'workflow_control', 'session_spawn', 'session_bus']

/** pi hands a worker new messages only between tool calls, so one command that waits minutes holds a person's review
 *  back that long (2026-11-12: workers slept 300-600 s per command polling CI while the operator's reviews queued). */
export const MAX_WAIT_S = 60
const WAIT_HELP = `poll in steps instead: one \`gh pr checks\` (or \`gh run view\`) per command, then \`sleep ${MAX_WAIT_S}\` at most, and look again. A person's review reaches you only between commands`
const UNIT_S: Record<string, number> = { '': 1, s: 1, m: 60, h: 3600, d: 86400 }

/** A -c wrapper runs its quoted payload as the command; re-scan payloads the way the shell runs them (agent-inbox#2139). */
const WRAPPER_PAYLOAD = /\b(?:bash|sh|zsh|ksh|dash|python3?|perl|node|env)\b[^|&;\n]*?\s-c\s+(['"])((?:[^'"\\]|\\.)*?)\1/g
const BACKTICK_PAYLOAD = /`([^`]*)`/g
const TIME_SLEEP = /\btime\.sleep\(\s*(\d+(?:\.\d+)?)/

/** The contents of every $( … ), matched to its closing paren so a nested substitution is re-scanned too. */
function substitutions(s: string): string[] {
  const out: string[] = []
  for (let i = 0; i + 1 < s.length; i++) {
    if (s[i] !== '$' || s[i + 1] !== '(') continue
    let depth = 1
    let j = i + 2
    for (; j < s.length && depth > 0; j++) {
      if (s[j] === '(') depth++
      else if (s[j] === ')') depth--
    }
    out.push(s.slice(i + 2, j - 1))
  }
  return out
}

const MAX_RESCAN_DEPTH = 4

export function longWait(command: string, depth = 0): string | undefined {
  for (const m of command.matchAll(/(?:^|[;&|\s(`])sleep\s+(\d+(?:\.\d+)?)([smhd]?)(?=$|[\s;&|)`])/g)) {
    if (Number(m[1]) * UNIT_S[m[2] ?? '']! > MAX_WAIT_S) return `sleep ${m[1]}${m[2]} waits past ${MAX_WAIT_S} s in one command; ${WAIT_HELP}`
  }
  const py = command.match(TIME_SLEEP)
  if (py && Number(py[1]) > MAX_WAIT_S) return `time.sleep(${py[1]}) waits past ${MAX_WAIT_S} s in one command; ${WAIT_HELP}`
  if (/\bgh\s+(pr\s+checks\b[^;&|]*--watch|run\s+watch)\b/.test(command)) return `a watch blocks until CI finishes; ${WAIT_HELP}`
  if (/(?:^|[;&|(`$])watch\s/.test(command)) return `watch reruns its command until you stop it, blocking every review for the whole session; ${WAIT_HELP}`
  const follow = command.match(/(?:^|[;&|(`])tail\s+(-f\b|-F\b|--follow\b)/)
  if (follow) return `tail ${follow[1]} follows the file until it is interrupted; ${WAIT_HELP}`
  if (/\b(while|until|for)\b[\s\S]*\bsleep\b/.test(command) && /\bgh\s+(pr|run|api)\b/.test(command)) {
    return `a loop that polls GitHub inside one command waits as long as CI does; ${WAIT_HELP}`
  }
  if (depth >= MAX_RESCAN_DEPTH) return undefined
  const payloads: string[] = []
  for (const m of command.matchAll(WRAPPER_PAYLOAD)) payloads.push(m[2]!)
  for (const m of command.matchAll(BACKTICK_PAYLOAD)) payloads.push(m[1]!)
  payloads.push(...substitutions(command))
  for (const payload of payloads) {
    const verdict = longWait(payload, depth + 1)
    if (verdict) return verdict
  }
  return undefined
}

/** An unbounded fan-out is what the shared box cannot absorb: `make -j` starts a compiler per core, the CPU
 *  quota throttles the router's tick and every sibling worker, and the throttle hides the cause, so the worker
 *  just repeats it (agent-inbox#2133). Refuse every unbounded shape (`-j`, `-j$(nproc)`, `-j0`, `-n auto`,
 *  `-P 0`, `--parallel(auto)`), and a numeric fan-out past ceil(cpuPercent/100) — the same cores limitsBrief prints. */
export function parallelFanout(command: string, cores?: number): string | undefined {
  const cap = cores && cores > 0 ? Math.ceil(cores) : undefined
  // An unbounded shape (no number, a shell expansion, a 0 that means every core) is refused on any budget; a numeric one only past the cap.
  const judge = (shape: string, flag: string, token: string | undefined): string | undefined => {
    // A closing quote is shell punctuation, not part of the count: `ssh host "make -j2"` names 2, not an expansion (agent-inbox#2133).
    const tok = token?.replace(/["'`]+$/, '')
    const numeric = tok !== undefined && /^\d+$/.test(tok) ? Number(tok) : undefined
    if (numeric === undefined || numeric === 0) {
      return `\`${shape}\` fans out to every core: this machine is shared and an unbounded build starves the router `
        + (cap ? `and its sibling workers; cap it (use \`${flag}${cap}\`)` : `and its sibling workers; cap it to this worker's core count, which its brief names`)
    }
    if (cap !== undefined && numeric > cap) {
      return `\`${shape}\` runs ${numeric} parallel jobs past this worker's CPU budget of ${cap} cores; cap it (use \`${flag}${cap}\`)`
    }
    return undefined
  }
  for (const m of command.matchAll(/(?:^|[\s;&|(])(?:--jobs(?:[=\s]+([^\s;&|]*))?|-j\s*([^\s;&|]*))(?![\w-])/g)) {
    const deny = judge(m[0]!.trim(), m[1] !== undefined ? '--jobs=' : '-j', m[1] ?? m[2])
    if (deny) return deny
  }
  if (/\b(pytest|py\.test)\b/.test(command)) {
    for (const m of command.matchAll(/(?:^|[\s;&|(])-n[\s=]*([^\s;&|]*)(?![\w])/g)) {
      const deny = judge(m[0]!.trim(), '-n', m[1])
      if (deny) return deny
    }
  }
  if (/\bxargs\b/.test(command)) {
    for (const m of command.matchAll(/(?:^|[\s;&|(])-P[\s=]*([^\s;&|]*)(?![\w])/g)) {
      const deny = judge(m[0]!.trim(), '-P', m[1])
      if (deny) return deny
    }
  }
  for (const m of command.matchAll(/(?:^|[\s;&|(])--parallel[=\s(]*([^\s;&|)]*)(?![\w.-])/g)) {
    const deny = judge(m[0]!.trim(), '--parallel ', m[1])
    if (deny) return deny
  }
  return undefined
}

/** A bundle was how a worker handed over work no GitHub ever received, and the box deleted it (agent-inbox#1504). */
export function bundleWrite(command: string): string | undefined {
  if (!/\bgit\b[^\n;|&]*\bbundle\s+create\b/.test(command)) return undefined
  return 'a git bundle is not how work leaves this box: push the branch, forking the repository if its upstream will '
    + 'not take your push, and report the pull request. When nothing you can push to exists, report blocked naming the '
    + 'grant you lack. The router publishes a branch you commit here, so a bundle buys nothing (agent-inbox#1504).'
}

/** A worker's direct `gh issue comment` / `gh issue edit` / `gh pr comment` posts an unjudged message the router
 *  reads as inbound speech, and its self-talk feeds the report-count loop guard (agent-inbox#2124). */
const TICKET_WRITE = /\bgh\s+(issue\s+(comment|edit|close|reopen|label|assign|delete|develop|unlock)\b|pr\s+comment\b)/

export function ticketWriteProblems(command: string): string | undefined {
  if (!TICKET_WRITE.test(command)) return undefined
  return 'the ticket thread is the router\'s channel and ticket_report is the only channel to it: a direct post '
    + 'skips the report judge, reads as inbound speech, and feeds the report-count loop guard. Put the result in '
    + 'your ticket_report summary; the router writes the receipt (agent-inbox#2124).'
}

/** Name sweeps signal every process whose name matches: on 2026-11-30 a worker's `pgrep -x pi` matched the live router and the fleet was down for five minutes. */
const NAME_SWEEP = /(^|[;&|\s(`])(sudo\s+)?(pkill|killall|pgrep)\b/

/** The pids a run can prove it started: every number written in a file under the pid dir the run owns. */
const listedPids = (pidDir: string): Set<string> => {
  const pids = new Set<string>()
  let files: string[]
  try { files = readdirSync(pidDir, { recursive: true }) as string[] } catch { return pids }
  for (const file of files) {
    try { for (const m of readFileSync(join(pidDir, file), 'utf8').matchAll(/\d+/g)) pids.add(m[0]) } catch { /* a directory lists no pid */ }
  }
  return pids
}

/** A signal claims ownership of a process; the only proof a run has is a pid file it wrote, so sweeps are refused and `kill` needs a pid the files name (agent-inbox#2123). */
export function signalProblems(command: string, pidDir: string): string | undefined {
  const ritual = `start the process with a pid file (\`cmd & echo $! > ${pidDir}/run.pid\`) and signal only the pid read back from it (\`kill $(cat ${pidDir}/run.pid)\`)`
  if (NAME_SWEEP.test(command)) {
    return 'pkill, pgrep and killall are refused: they signal every process whose name matches, and a worker\'s name '
      + 'sweep killed the live router this way (2026-11-30: `pgrep -x pi`, the fleet was down for five minutes). '
      + `Signal only a process this run started: ${ritual}.`
  }
  const strangers: string[] = []
  const foreign: string[] = []
  for (const m of command.matchAll(/(?:^|[;&|\s(`])(?:sudo\s+)?kill\s+([^\n;&|]*)/g)) {
    const argStr = m[1] ?? ''
    // `$(cat path)` is several shell words, so substitutions are matched in the whole argument string, not after the split.
    for (const cat of argStr.matchAll(/\$\(\s*cat\s+([^)]+?)\s*\)/g)) {
      if (!cat[1]!.trim().startsWith(`${pidDir}/`)) foreign.push(cat[1]!.trim())
    }
    const args = argStr.replace(/\$\(\s*cat\s+[^)]+?\s*\)/g, ' ').trim().split(/\s+/).filter(Boolean)
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!
      // Signal options carry no pid: -9, -TERM, and -s/-n consume their value.
      if (/^-[A-Za-z0-9]+$/.test(arg)) { if (/^-[sn]$/.test(arg)) i++; continue }
      if (/^\d+$/.test(arg) && !listedPids(pidDir).has(arg)) strangers.push(arg)
    }
  }
  if (strangers.length) {
    return `kill ${strangers.join(', ')} is refused: ${strangers.join(', ')} ${strangers.length === 1 ? 'is' : 'are'} not listed in any pid file under ${pidDir}, so this run cannot show it started ${strangers.length === 1 ? 'that process' : 'those processes'}. Signal only a process this run started: ${ritual}.`
  }
  if (foreign.length) {
    return `kill $(cat ${foreign.join(', ')}) is refused: ${foreign.join(', ')} ${foreign.length === 1 ? 'is' : 'are'} not a pid file this run wrote under ${pidDir}. Signal only a process this run started: ${ritual}.`
  }
  return undefined
}

/** /tmp is a RAM disk the disk sweeps never free, and one build that fills it swaps every worker on the box: the bash-side twin of the write/edit workspace rule (agent-inbox#2125). */
export function scratchPathProblems(command: string, workspace: string): string[] {
  const literals = new Set<string>()
  for (const m of command.matchAll(/(^|[\s'"`(=>;])(\/tmp\b[^\s'"`|&;)]*)/g)) {
    // The write/edit rule's own shape: a resolved path under the workspace is the allowed target, not a RAM-disk write.
    if (m[2]!.startsWith(`${workspace}/`)) continue
    literals.add(m[2]!)
  }
  if (!literals.size) return []
  return [`${[...literals].join(', ')} names /tmp, a small RAM disk: scratch written there is RAM, and the disk sweeps never see it to free it. Write scratch under $TMPDIR, which is inside this workspace (${workspace})`]
}

export function decideToolCall(call: ToolCall, policy: ToolCallPolicy): { deny: string } | undefined {
  if (!policy.allowDelegation && DELEGATION_TOOLS.includes(call.toolName)) {
    return { deny: `${call.toolName} is closed to a ticket worker: work outside this session has no mandate, no workspace bound, and no report` }
  }
  if (PAID_CAPABLE_TOOLS.includes(call.toolName)) {
    const paid = paidAsk(call.toolName, call.args)
    // Fail-closed: a paid model on a ticket with no grant policy is refused, not assumed to have meant a free one.
    if (!paid.paid) return undefined
    const grant = policy.paidModel
    if (!grant) {
      return { deny: `no paid delegation is authorised on this ticket, and ${call.toolName} names a paid model: ${paid.problem ?? 'the money it costs is undeclared'}` }
    }
    const cap = spendCapOf(grant.spendCapUsd)
    const at = (grant.at ?? (() => new Date().toISOString()))()
    if (paid.problem) {
      return { deny: `refused, fail-closed: ${call.toolName} names a paid model the cap cannot bound — ${paid.problem}` }
    }
    const ledger = readLedger(grant.stateDir)
    const ask = paid.ask!
    const spend = checkFleetSpend(ledger.events, ask.estUsd, at, cap)
    if (!spend.allow && spend.reason) return { deny: spend.reason }
    const decision = authorizeDelegation({
      grants: grant.grants, events: ledger.events, ask, ticket: grant.ticket, tool: call.toolName, at,
      spendCapUsd: cap, ...(ledger.unreadable ? { unreadableLedger: ledger.unreadable } : {}),
    })
    if (!decision.allow && decision.reason) return { deny: decision.reason }
    // Charged before the child runs, so a child killed mid-run has spent its money; an unwritable ledger refuses.
    try {
      appendLedger(decision.charged!, grant.stateDir)
    } catch (error) {
      return { deny: `refused: the paid-delegation ledger at ${ledgerPath(grant.stateDir)} cannot be written, and the cap is enforced against it — ${(error as Error).message}` }
    }
    policy.paidModelSpend = (policy.paidModelSpend ?? 0) + ask.estUsd
    return undefined
  }
  if (call.toolName === 'bash') {
    const command = String(call.args.command ?? '')
    for (const name of policy.blocked) {
      // The boundary includes / and backticks: /usr/bin/gh and `gh` rode past the old set.
      const re = new RegExp(`(^|[;&|\\s(/\x60])(sudo\\s+)?${name}(\\s|$|\x60)`)
      if (re.test(command)) return { deny: `${name} is blocked for ticket workers; the operator's identity is not yours to use` }
    }
    const wait = longWait(command)
    if (wait) return { deny: wait }
    const bundle = bundleWrite(command)
    if (bundle) return { deny: bundle }
    const ticketWrite = ticketWriteProblems(command)
    if (ticketWrite) return { deny: ticketWrite }
    const signal = signalProblems(command, policy.pidDir ?? join(policy.workspace, 'pids'))
    if (signal) return { deny: signal }
    const fanout = parallelFanout(command, policy.cpuPercent === undefined ? undefined : Math.ceil(policy.cpuPercent / 100))
    if (fanout) return { deny: fanout }
    // Ordered after bundleWrite on purpose: the specific rule's denial must win for `git bundle create /tmp/...`.
    const scratch = scratchPathProblems(command, policy.workspace)
    return scratch.length ? { deny: scratch.join(' ') } : undefined
  }
  if (call.toolName === 'edit' || call.toolName === 'write') {
    const path = String(call.args.path ?? '')
    // Resolve first: ../../.ssh/x is relative and passed straight through an absolute-only check.
    const abs = path.startsWith('/') ? path : resolve(policy.workspace, path)
    if (!abs.startsWith(`${policy.workspace}/`)) return { deny: `${path} is outside this ticket's workspace ${policy.workspace}` }
  }
  return undefined
}
