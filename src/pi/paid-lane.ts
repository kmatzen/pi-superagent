/**
 * Lane A (agent-inbox#1566): a paid model the fleet may ask, from a credential it cannot renew, about a question a human wrote.
 * The broker, not the caps, is the last line: the seat's credential file carries a refresh token readable by the uid that runs
 * every worker, so a cap a worker can renew around is a speed limit with no lock (C5, G9, AC18).
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { COST_FIELD } from './delegation.ts'

export interface Grant {
  id: string
  ticket: string
  /** The assignment that spends it. A later worker on the same ticket inherits nothing (AC4). */
  session: string
  scope: string
  model: string
  capUsd: number
  uses: number
  mintedAt: string
  expiresAt: string
}

export interface PaidPolicy {
  /** `PI_SUPERAGENT_PAID=on`. Anything else, including unset, is off: the lane is inert on merge (AC10). */
  on: boolean
  lane: 'reasoning-only'
  models: string[]
  caps: { delegationUsd: number; assignmentUsd: number; dayUsd: number; accountMonthUsd: number }
  /** One paid delegation at a time across the fleet: the seat's rate limits are shared with a human's own editor (C1). */
  concurrency: number
}

const num = (v: string | undefined, fallback: number): number => {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export function paidPolicy(env: NodeJS.ProcessEnv): PaidPolicy {
  return {
    on: env.PI_SUPERAGENT_PAID?.trim() === 'on',
    lane: 'reasoning-only',
    models: (env.PI_SUPERAGENT_PAID_MODELS ?? '').split(',').map(s => s.trim()).filter(Boolean),
    caps: {
      delegationUsd: num(env.PI_SUPERAGENT_PAID_CAP_DELEGATION_USD, 0.5),
      assignmentUsd: num(env.PI_SUPERAGENT_PAID_CAP_ASSIGNMENT_USD, 2),
      dayUsd: num(env.PI_SUPERAGENT_PAID_CAP_DAY_USD, 10),
      accountMonthUsd: num(env.PI_SUPERAGENT_PAID_CAP_ACCOUNT_MONTH_USD, 0),
    },
    concurrency: Math.max(1, Math.floor(num(env.PI_SUPERAGENT_PAID_CONCURRENCY, 1))),
  }
}

export interface ChildShape {
  /** The RESOLVED tool names. An omitted `tools` field resolves to the host's full builtin set, so the caller
   *  must pass what the child ended up with, never what the config said (AC14). */
  tools: string[]
  context: 'fresh' | 'fork'
  inheritProjectContext: boolean
  inheritGlobalContext: boolean
  inheritSkills: boolean
  systemPromptMode: 'replace' | 'append'
  cwdInsideRepo: boolean
}

const SHAPE_RULES: ReadonlyArray<[(s: ChildShape) => boolean, (s: ChildShape) => string]> = [
  [s => s.tools.length > 0, s => `tools: ${s.tools.join(', ')} (a paid child reads no file)`],
  [s => s.context !== 'fresh', () => 'context: fork (it hands the child the parent transcript, every file the parent read included)'],
  [s => s.inheritProjectContext, () => 'inheritProjectContext: true (this is the block carrying the repository instructions)'],
  [s => s.inheritGlobalContext, () => "inheritGlobalContext: true (the operator's global context file)"],
  [s => s.inheritSkills, () => 'inheritSkills: true (the skills catalog names internal projects, hosts and workflows)'],
  [s => s.systemPromptMode !== 'replace', () => "systemPromptMode: append (the base prompt is assembled from the parent's context)"],
  [s => s.cwdInsideRepo, () => 'cwdInsideRepo: inside a repository (a tool that slips through must have nothing in reach)'],
]

export function egressShapeProblems(shape: ChildShape): string[] {
  return SHAPE_RULES.filter(([bad]) => bad(shape)).map(([, why]) => why(shape))
}

export interface SpendState {
  assignmentUsd: number
  dayUsd: number
  accountMonthUsd: number
  inFlight: number
}

export type RefusalCode =
  | 'lane-off' | 'no-grant' | 'other-session' | 'expired' | 'uses-spent' | 'cap-delegation'
  | 'cap-assignment' | 'cap-day' | 'cap-account' | 'concurrency' | 'model-out-of-scope'
  | 'model-not-allowed' | 'egress-shape' | 'ask-not-humans' | 'estimate-over-cap'

export type Decision = { allow: true; grant: Grant } | { allow: false; code: RefusalCode; reason: string }

const deny = (code: RefusalCode, reason: string): Decision => ({ allow: false, code, reason })

const RAISE = "The paid lane's ceiling is the operator's to raise: see the Spending money section of docs/operator-guide.md."

export interface AskRequest {
  model: string
  /** The text that will cross the boundary. Lane A admits only the human's own scope words (C3.2, AC15). */
  ask: string
  shape: ChildShape
  estimateUsd: number
  session: string
  now: string
  grantId?: string
}

export function authorize(req: AskRequest, policy: PaidPolicy, grant: Grant | undefined,
                          spent: number, state: SpendState): Decision {
  if (!policy.on) return deny('lane-off', `The paid lane is off (PI_SUPERAGENT_PAID is not "on"). ${RAISE}`)
  if (policy.caps.accountMonthUsd <= 0) return deny('cap-account', `The account ceiling is $0, so nothing may be spent. ${RAISE}`)
  if (!grant) return deny('no-grant', 'No paid-model grant covers this session. A person grants one per ask: '
    + 'a `paid-model:` comment on the ticket, naming the one question, the model ceiling and the dollar cap.')
  if (grant.session !== req.session) return deny('other-session', `Grant ${grant.id} belongs to assignment `
    + `${grant.session}, not ${req.session}. A grant is not inherited by a later worker on the same ticket.`)
  if (req.now > grant.expiresAt) return deny('expired', `Grant ${grant.id} expired at ${grant.expiresAt}.`)
  if (state.inFlight >= policy.concurrency) return deny('concurrency', `One paid delegation at a time: ${state.inFlight} `
    + "is in flight. The seat's rate limits are shared with a human's own use, so this queue is deliberate.")
  if (grant.model !== req.model) return deny('model-out-of-scope', `Grant ${grant.id} covers ${grant.model}, not ${req.model}.`)
  if (!policy.models.includes(req.model)) return deny('model-not-allowed', `${req.model} is outside the paid model scope.`)
  // Without the deployment's own per-delegation ceiling, a $40 estimate rides the day ceiling with nothing said (G3).
  if (req.estimateUsd > policy.caps.delegationUsd) {
    return deny('cap-delegation', `a paid delegation is capped at $${policy.caps.delegationUsd.toFixed(2)} on this`
      + ` deployment and this call declares $${req.estimateUsd.toFixed(2)}. A person raises the per-delegation ceiling`
      + ' with PI_SUPERAGENT_PAID_CAP_DELEGATION_USD; the account ceiling is the operator\'s, and no code path can.')
  }
  if (state.accountMonthUsd + req.estimateUsd > policy.caps.accountMonthUsd) {
    return deny('cap-account', `This account has spent $${state.accountMonthUsd.toFixed(2)} of its $${policy.caps.accountMonthUsd.toFixed(2)} month ceiling.`)
  }
  if (state.dayUsd + req.estimateUsd > policy.caps.dayUsd) {
    return deny('cap-day', `Today's paid spend would reach $${(state.dayUsd + req.estimateUsd).toFixed(2)} of the $${policy.caps.dayUsd.toFixed(2)} day ceiling.`)
  }
  if (state.assignmentUsd + req.estimateUsd > policy.caps.assignmentUsd) {
    return deny('cap-assignment', `This assignment's paid spend would reach $${(state.assignmentUsd + req.estimateUsd).toFixed(2)} of the $${policy.caps.assignmentUsd.toFixed(2)} ceiling.`)
  }
  const remaining = grant.capUsd - spent
  if (remaining <= 0) return deny('uses-spent', `Grant ${grant.id} is spent: $${spent.toFixed(2)} of its $${grant.capUsd.toFixed(2)}.`)
  if (req.estimateUsd > remaining) {
    return deny('estimate-over-cap', `Grant ${grant.id} has $${remaining.toFixed(2)} left and this call is estimated at $${req.estimateUsd.toFixed(2)} (G4 refuses before the request leaves).`)
  }
  const shape = egressShapeProblems(req.shape)
  if (shape.length) return deny('egress-shape', `A paid child may not reach repository content (C3.3): ${shape.join('; ')}.`)
  if (req.ask.trim() !== grant.scope.trim()) {
    return deny('ask-not-humans', `Lane A sends the grant's own words and nothing else (C3.2): a question you composed is `
      + `already derived from the code you read. Grant ${grant.id} asks: ${grant.scope}`)
  }
  return { allow: true, grant }
}

export type BrokerAnswer = { ok: true; token: string; expiresAt: string } | { ok: false; reason: string }

/** The paid lane's provider key (G9): a short-lived token per unspent grant, and a seat file with a refresh token is refused, because a renewable seat makes every cap advisory (AC17). */
export function brokerIssue(grant: Grant | undefined, seat: { access?: string; refresh?: string } | undefined,
                            policy: PaidPolicy, spent: number, now: string, ttlMinutes = 20): BrokerAnswer {
  if (!policy.on) return { ok: false, reason: 'the paid lane is off' }
  if (policy.caps.accountMonthUsd <= 0) return { ok: false, reason: 'the account ceiling is $0; a person raises it' }
  if (!seat?.access) return { ok: false, reason: 'no seat token on file: a person logs into the paid seat on request' }
  if (seat.refresh) return { ok: false, reason: 'the seat file carries a refresh token, which the paid lane must never hold (AC17)' }
  if (!grant) return { ok: false, reason: 'no grant id reached the broker' }
  if (now > grant.expiresAt) return { ok: false, reason: `grant ${grant.id} expired at ${grant.expiresAt}` }
  if (spent >= grant.capUsd) return { ok: false, reason: `grant ${grant.id} is spent ($${spent.toFixed(2)} of $${grant.capUsd.toFixed(2)})` }
  const life = new Date(Date.parse(now) + ttlMinutes * 60_000).toISOString()
  return { ok: true, token: seat.access, expiresAt: life < grant.expiresAt ? life : grant.expiresAt }
}

export type PaidRecord =
  | { type: 'grant'; at: string; grant: Grant }
  | { type: 'charge'; at: string; grantId: string; ticket: string; session: string; model: string; usd: number; tokens?: number }
  | { type: 'refuse'; at: string; session: string; model: string; code: RefusalCode; reason: string }
  | { type: 'token'; at: string; grantId: string; expiresAt: string }
  | { type: 'seat-denied'; at: string; reason: string }

export type PaidEntry = PaidRecord & { at: string }

export function appendPaidRecord(file: string, record: PaidRecord): void {
  appendFileSync(file, `${JSON.stringify(record)}\n`)
}

export function readPaidLedger(file: string): PaidEntry[] {
  if (!existsSync(file)) return []
  const rows: PaidEntry[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    // A torn last line is a crash mid-append, and it is the only line that can be torn: keep the records before it.
    try { rows.push(JSON.parse(line) as PaidEntry) } catch { /* skip the torn line */ }
  }
  return rows
}

/** The grant a session may spend: minted for it, and the newest one that is not yet spent by its own charges. */
export function activeGrant(file: string, session: string, now: string): Grant | undefined {
  const entries = readPaidLedger(file)
  const spentBy = new Map<string, number>()
  const usesBy = new Map<string, number>()
  for (const e of entries) {
    if (e.type !== 'charge') continue
    spentBy.set(e.grantId, (spentBy.get(e.grantId) ?? 0) + e.usd)
    usesBy.set(e.grantId, (usesBy.get(e.grantId) ?? 0) + 1)
  }
  const grants = entries.filter((e): e is Extract<PaidEntry, { type: 'grant' }> => e.type === 'grant')
    .map(e => e.grant)
    .filter(g => g.session === session && now <= g.expiresAt)
    .filter(g => (usesBy.get(g.id) ?? 0) < g.uses)
    .filter(g => (spentBy.get(g.id) ?? 0) < g.capUsd)
  return grants[grants.length - 1]
}

export function latestGrantFor(file: string, session: string): Grant | undefined {
  const grants = readPaidLedger(file).filter((e): e is Extract<PaidEntry, { type: 'grant' }> => e.type === 'grant')
    .map(e => e.grant).filter(g => g.session === session)
  return grants[grants.length - 1]
}

export const spentOf = (file: string, grantId: string): number =>
  readPaidLedger(file).reduce((sum, e) => e.type === 'charge' && e.grantId === grantId ? sum + e.usd : sum, 0)

export const spentDay = (file: string, day: string): number =>
  readPaidLedger(file).reduce((sum, e) => e.type === 'charge' && e.at.slice(0, 10) === day ? sum + e.usd : sum, 0)

export const spentMonth = (file: string, month: string): number =>
  readPaidLedger(file).reduce((sum, e) => e.type === 'charge' && e.at.slice(0, 7) === month ? sum + e.usd : sum, 0)

export const spentAssignment = (file: string, session: string): number =>
  readPaidLedger(file).reduce((sum, e) => e.type === 'charge' && e.session === session ? sum + e.usd : sum, 0)

/** In-flight paid delegations, from the token records the broker wrote and the charges that closed them. */
export function inFlightOf(file: string): number {
  const open = new Set<string>()
  for (const e of readPaidLedger(file)) {
    if (e.type === 'token') open.add(e.grantId)
    if (e.type === 'charge') open.delete(e.grantId)
  }
  return open.size
}

const GRANT_LINE = /^paid-model:\s*(.*)$/im
const FIELD = (text: string, name: string): string | undefined => {
  const m = text.match(new RegExp(`^\\s*${name}\\s*:\\s*(.+)$`, 'im'))
  return m?.[1]?.trim()
}

export function grantFromComment(comment: string, ids: { ticket: string; session: string; id?: string },
                                 now: string, lifeHours = 8): Grant | null {
  const at = comment.search(GRANT_LINE)
  if (at < 0) return null
  const head = comment.slice(at).split('\n')[0] ?? ''
  const scope = (head.match(GRANT_LINE)?.[1] ?? '').trim().replace(/^["'`]+|["'`]+$/g, '')
  const rest = comment.slice(at).split('\n').slice(1).join('\n')
  const model = FIELD(rest, 'model')
  const cap = num(FIELD(rest, 'cap'), NaN)
  if (!scope || !model || !Number.isFinite(cap) || cap <= 0) return null
  return {
    id: ids.id ?? `g-${ids.ticket}-${Date.parse(now).toString(36)}`,
    ticket: ids.ticket, session: ids.session, scope, model, capUsd: cap,
    uses: Math.max(1, Math.floor(num(FIELD(rest, 'uses'), 1))),
    mintedAt: now,
    expiresAt: new Date(Date.parse(now) + lifeHours * 3_600_000).toISOString(),
  }
}

export const PAID_DELEGATION_TOOLS: ReadonlySet<string> = new Set(['subagent', 'workflow', 'session_spawn'])

export function requestedModels(input: Record<string, unknown> | undefined): string[] {
  if (!input) return []
  const found = new Set<string>()
  const add = (v: unknown): void => { if (typeof v === 'string' && v && v !== 'inherit' && v !== 'scoped') found.add(v) }
  add(input.model); add((input.options as Record<string, unknown> | undefined)?.model)
  add((input.args as Record<string, unknown> | undefined)?.model)
  const tasks = input.tasks ?? (input.args as Record<string, unknown> | undefined)?.tasks
  if (Array.isArray(tasks)) for (const t of tasks) add((t as Record<string, unknown>)?.model)
  const items = (input.args as Record<string, unknown> | undefined)?.items
  if (Array.isArray(items)) for (const t of items) add((t as Record<string, unknown>)?.model)
  return [...found]
}

export interface GuardPi {
  on(event: string, handler: (event?: unknown) => unknown): unknown
}

/** Blocks a delegation that names a paid model, in the shape of the worker role's other tool_call guards. */
export function paidGuard(pi: GuardPi, env: NodeJS.ProcessEnv, deps: {
  now?: () => string
  ledger?: string
  session?: string
  shape?: (input: Record<string, unknown>) => ChildShape
  estimateUsd?: (input: Record<string, unknown>) => number
  record?: (file: string, rec: PaidRecord) => void
} = {}): void {
  const policy = paidPolicy(env)
  const free = new Set((env.PI_SUPERAGENT_FREE_MODELS ?? '').split(',').map(s => s.trim()).filter(Boolean))
  // The router's worker launch names the state dir and the worker's own dir in that worker's env (`PI_SUPERAGENT_STATE`, `PI_SUPERAGENT_WORKER_DIR` in `extension.ts`), so a refusal reaches the one ledger and a grant is matched to the assignment holding it.
  const state = env.PI_SUPERAGENT_STATE?.trim() ?? ''
  const workerDir = env.PI_SUPERAGENT_WORKER_DIR?.trim() ?? ''
  const ledger = deps.ledger ?? env.PI_SUPERAGENT_PAID_LEDGER?.trim() ?? (state ? join(state, 'paid-ledger.jsonl') : '')
  const session = deps.session ?? env.PI_SUPERAGENT_WORKER_SESSION?.trim() ?? (workerDir ? basename(workerDir) : '')
  const now = deps.now ?? (() => new Date().toISOString())
  const write = deps.record ?? appendPaidRecord
  pi.on('tool_call', (event?: unknown) => {
    const call = event as { toolName?: string; input?: Record<string, unknown> }
    if (!PAID_DELEGATION_TOOLS.has(String(call.toolName))) return
    const paid = requestedModels(call.input).filter(m => !free.has(m))
    if (!paid.length) return
    const at = now()
    const day = at.slice(0, 10), month = at.slice(0, 7)
    const grant = ledger ? activeGrant(ledger, session, at) : undefined
    const state: SpendState = ledger
      ? {
          assignmentUsd: spentAssignment(ledger, session), dayUsd: spentDay(ledger, day),
          accountMonthUsd: spentMonth(ledger, month), inFlight: inFlightOf(ledger),
        }
      : { assignmentUsd: 0, dayUsd: 0, accountMonthUsd: 0, inFlight: 0 }
    for (const model of paid) {
      const decision = authorize(
        {
          model, ask: String(call.input?.task ?? call.input?.message ?? ''),
          shape: deps.shape?.(call.input ?? {}) ?? {
            tools: ['*'], context: 'fork', inheritProjectContext: true, inheritGlobalContext: true,
            inheritSkills: true, systemPromptMode: 'append', cwdInsideRepo: true,
          },
          estimateUsd: deps.estimateUsd?.(call.input ?? {}) ?? 0, session, now: at,
          ...(grant ? { grantId: grant.id } : {}),
        },
        policy, grant, grant && ledger ? spentOf(ledger, grant.id) : 0, state,
      )
      if (!decision.allow) {
        if (ledger) write(ledger, { type: 'refuse', at, session, model, code: decision.code, reason: decision.reason })
        return { block: true, reason: decision.reason }
      }
    }
    // Spent when the call is let through, not when it comes back: a killed delegation has paid for what it ran,
    // so the next call reads the cap this one reached, and a grant of one use is spent by the call it authorized.
    if (grant && ledger) {
      for (const model of paid) {
        write(ledger, { type: 'charge', at, grantId: grant.id, ticket: grant.ticket, session, model,
          usd: deps.estimateUsd?.(call.input ?? {}) ?? 0 })
      }
    }
  })
}

// The guard's default is the worst child a delegation can build, because what the child ENDED UP with is only
// known inside the launcher. These resolvers keep that: every field the worker does not declare reads as the
// dangerous value, so a sealed child has to be asked for, field by field, and an ordinary delegation is refused.
export const declaredChildShape = (env: NodeJS.ProcessEnv) => (input: Record<string, unknown>): ChildShape => {
  const call = (input.args ?? input) as Record<string, unknown>
  const src = { ...call, ...((call.options ?? {}) as Record<string, unknown>) }
  const tools = Array.isArray(src.tools) ? src.tools.map(String) : ['*']
  const sealed = (key: string): boolean => src[key] !== false
  const repo = env.PI_SUPERAGENT_WORKSPACE ?? ''
  const cwd = typeof src.cwd === 'string' ? src.cwd : ''
  return {
    tools,
    context: src.context === 'fresh' && src.fork !== true ? 'fresh' : 'fork',
    inheritProjectContext: sealed('inheritProjectContext'),
    inheritGlobalContext: sealed('inheritGlobalContext'),
    inheritSkills: sealed('inheritSkills'),
    systemPromptMode: src.systemPromptMode === 'replace' ? 'replace' : 'append',
    cwdInsideRepo: src.worktree !== true && (cwd === '' || (repo !== '' && cwd.startsWith(repo))),
  }
}

/** The money the delegation declares, which is the number the cap is enforced against before the call leaves. */
export const declaredCostUsd = (input: Record<string, unknown>): number => {
  const call = (input.args ?? input) as Record<string, unknown>
  const src = { ...call, ...((call.options ?? {}) as Record<string, unknown>) }
  const n = Number(src[COST_FIELD])
  return Number.isFinite(n) && n > 0 ? n : 0
}
