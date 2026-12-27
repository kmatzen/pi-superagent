/** A `paid-model=<model>:<usd>` label grants one paid model for one ask; the cap is charged from the ledger
 *  before the call, so an unreadable ledger or an undeclared cost is refused, not waved through. */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const PAID_MODEL_LABEL = 'paid-model'
export const COST_FIELD = 'maxCostUsd'
export const PAID_LEDGER = 'paid-delegations.jsonl'
/** `PI_SUPERAGENT_PAID_MODEL_LIMIT_USD`: one day of grants across every ticket. */
export const PAID_MODEL_LIMIT_USD = 5

export interface PaidGrant {
  model: string
  capUsd: number
    label: string
}

export interface PaidAsk {
  model: string
  estUsd: number
}

/** The estimate the call was approved on — before the call no other number exists, so the reservation is
 *  what the next call is measured against. */
export interface PaidEvent {
  at: string
  ticket: string
  tool: string
  model: string
  authorizedUsd: number
  capUsd: number
  spendCapUsd: number
}

/** The harness marks a Copilot premium-request model `(paid)`; a bare `gpt-5` id is not evidence of a price. */
export const PAID_MODEL_NAME = /(?:^|[\s(/-])paid(?:$|[\s)/-])/i

export const paidModelName = (model: string): boolean => PAID_MODEL_NAME.test(model.trim())

const GRANT = /^paid-model=([^:]+):([0-9]+(?:\.[0-9]{1,2})?)$/

/** A cap that is missing, unparseable, or zero is a typo on a money label, and the safe reading of a typo is no authorisation. */
export function parsePaidModelLabel(label: string): PaidGrant | undefined {
  const m = GRANT.exec(label.trim())
  if (!m) return undefined
  const model = m[1]!.trim()
  const capUsd = Number(m[2])
  if (!model || !Number.isFinite(capUsd) || capUsd <= 0) return undefined
  return { model, capUsd, label: label.trim() }
}

export function parsePaidModelLabels(labels: readonly string[]): PaidGrant[] {
  const byModel = new Map<string, PaidGrant>()
  for (const label of labels) {
    const grant = parsePaidModelLabel(label)
    if (grant) byModel.set(grant.model, grant)
  }
  return [...byModel.values()]
}

export const grantFor = (grants: readonly PaidGrant[], model: string): PaidGrant | undefined =>
  grants.find(g => g.model === model.trim())

export interface Ledger {
  events: PaidEvent[]
    unreadable?: string
}

export function ledgerPath(stateDir: string): string {
  return join(stateDir, PAID_LEDGER)
}

export function readLedger(stateDir: string, path = ledgerPath(stateDir)): Ledger {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { events: [] }
    return { events: [], unreadable: `${path}: ${(error as Error).message}` }
  }
  const events: PaidEvent[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const e = JSON.parse(line) as PaidEvent
      if (typeof e.model === 'string' && typeof e.authorizedUsd === 'number' && typeof e.at === 'string') events.push(e)
    } catch {
      // A line that is not json means the file was cut mid-write: skipping it would under-count spend.
      return { events: [], unreadable: `${path}: a line that is not json` }
    }
  }
  return { events }
}

export function appendLedger(event: PaidEvent, stateDir: string, path = ledgerPath(stateDir)): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  appendFileSync(path, `${JSON.stringify(event)}\n`)
}

export function ensureLedger(stateDir: string, path = ledgerPath(stateDir)): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(path, '', { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

export function spentUsd(events: readonly PaidEvent[], ticket: string, model: string, at: string, windowHours = 24): number {
  const from = Date.parse(at) - windowHours * 3_600_000
  return events
    .filter(e => e.ticket === ticket && e.model === model && Date.parse(e.at) >= from)
    .reduce((sum, e) => sum + e.authorizedUsd, 0)
}

export function fleetSpendUsd(events: readonly PaidEvent[], at: string, windowHours = 24): number {
  const from = Date.parse(at) - windowHours * 3_600_000
  return events.filter(e => Date.parse(e.at) >= from).reduce((sum, e) => sum + e.authorizedUsd, 0)
}

/** What the deployment can still spend on delegated paid work. `enabled: false` means the envelope cannot be
 *  measured (the paid ledger is unreadable), which is never a licence to spend without asking. */
export interface SpendEnvelope {
  enabled: boolean
  remainingUSD: number
}

/** Envelope for the spend ruling (agent-inbox#2079): same source `checkFleetSpend` charges against, so guard and gate can never disagree. */
export function readSpendEnvelope(stateDir: string, capUsd: number, at: string, windowHours = 24): SpendEnvelope {
  const ledger = readLedger(stateDir)
  if (ledger.unreadable) return { enabled: false, remainingUSD: 0 }
  return { enabled: true, remainingUSD: capUsd - fleetSpendUsd(ledger.events, at, windowHours) }
}

export interface AuthorizeInput {
  grants: readonly PaidGrant[]
  events: readonly PaidEvent[]
  ask: PaidAsk
  ticket: string
  tool: string
  at: string
  spendCapUsd?: number
  unreadableLedger?: string
  windowHours?: number
}

export interface DelegationDecision {
  allow: boolean
  reason?: string
  grant?: PaidGrant
  charged?: PaidEvent
  spendCapUsd?: number
}

export const spendCapOf = (cap: number | undefined): number =>
  cap !== undefined && Number.isFinite(cap) && cap > 0 ? cap : PAID_MODEL_LIMIT_USD

const money = (n: number): string => `$${n.toFixed(2)}`

/** Reads only what exists before the call (labels, ledger, estimate) and writes nothing: the caller appends
 *  the `charged` event of an allowed call. */
export function authorizeDelegation(input: AuthorizeInput): DelegationDecision {
  const spendCapUsd = spendCapOf(input.spendCapUsd)
  const model = input.ask.model
  const grant = grantFor(input.grants, model)
  if (input.unreadableLedger) {
    return {
      allow: false, spendCapUsd,
      reason: `spend ledger unreadable (${input.unreadableLedger}): the ${PAID_MODEL_LABEL} cap is enforced against it, `
        + 'so with it unreadable no paid delegation can be bounded. Report blocked — do not restart the router to clear it.',
    }
  }
  if (!grant) {
    return {
      allow: false, spendCapUsd,
      reason: `no grant: this ticket carries no \`${PAID_MODEL_LABEL}=${model}:<usd>\` label, so ${model} is not authorised here. `
        + 'A paid model costs the operator money, and the label naming the model and its cap is the authorisation; '
        + 'delegate to a model this agent may use for free, or report blocked naming the model you need.',
    }
  }
  const quote = `grant ${grant.label}`
  const est = input.ask.estUsd
  if (typeof est !== 'number' || !Number.isFinite(est) || est <= 0) {
    return {
      allow: false, grant, spendCapUsd,
      reason: `${quote}: a paid delegation must declare \`${COST_FIELD}\` — the money you expect this ask to cost, > 0. `
        + 'The cap is enforced before the model call, and a call with no declared cost cannot be bounded by it.',
    }
  }
  const windowHours = input.windowHours ?? 24
  const spent = spentUsd(input.events, input.ticket, grant.model, input.at, windowHours)
  if (est > grant.capUsd - spent) {
    return {
      allow: false, grant, spendCapUsd,
      reason: `over cap: ${quote} caps this ticket at ${money(grant.capUsd)}, ${money(spent)} is already authorised on it, `
        + `and \`${COST_FIELD}: ${est}\` asks for ${money(est)} — ${money(spent + est)} of ${money(grant.capUsd)}, refused before the `
        + `model runs. Do the sub-problem here, ask for a piece that fits the ${money(Math.max(0, grant.capUsd - spent))} left, `
        + 'or report blocked naming the model.',
    }
  }
  const charged: PaidEvent = {
    at: input.at, ticket: input.ticket, tool: input.tool, model: grant.model,
    authorizedUsd: est, capUsd: grant.capUsd, spendCapUsd,
  }
  return { allow: true, grant, charged, spendCapUsd }
}

export interface FleetDecision {
  allow: boolean
  reason?: string
  spentUsd: number
  spendCapUsd: number
}

export function checkFleetSpend(events: readonly PaidEvent[], estUsd: number, at: string, spendCapUsd: number, windowHours = 24): FleetDecision {
  const spent = fleetSpendUsd(events, at, windowHours)
  if (spent + estUsd > spendCapUsd) {
    return {
      allow: false, spentUsd: spent, spendCapUsd,
      reason: `fleet cap: paid delegations have authorised ${money(spent)} in the last ${windowHours} h against the `
        + `${money(spendCapUsd)} this deployment grants (PI_SUPERAGENT_PAID_MODEL_LIMIT_USD), and ${money(estUsd)} more would `
        + 'pass it. Run this piece in this session, or report blocked and say so.',
    }
  }
  return { allow: true, spentUsd: spent, spendCapUsd }
}

/** Delegation tools whose input can name a model; `workflow_control` and `session_bus` only move started work. */
export const PAID_CAPABLE_TOOLS = ['subagent', 'workflow', 'session_spawn']

export function declaredModels(args: Record<string, unknown>): string[] {
  const models: string[] = []
  if (typeof args.model === 'string') models.push(args.model)
  const lists = [args.tasks, (args.args as { tasks?: unknown } | undefined)?.tasks]
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const t of list) {
      const m = (t as { model?: unknown } | null)?.model
      if (typeof m === 'string') models.push(m)
    }
  }
  return models
}

export interface PaidAskRead {
  ask?: PaidAsk
    problem?: string
  paid: boolean
}

const SCRIPT_MODEL = /model\s*:\s*["']([^"']+)["']/g

/** A workflow script is code the guard cannot run to see what it calls, so it reads the literals it can find. */
export function paidModelsInScript(script: string): string[] {
  return [...script.matchAll(SCRIPT_MODEL)].map(m => m[1]!).filter(paidModelName)
}

export function paidAsk(toolName: string, args: Record<string, unknown>): PaidAskRead {
  const sources: Array<Record<string, unknown>> = [args]
  for (const list of [args.tasks, (args.args as { tasks?: unknown } | undefined)?.tasks]) {
    if (Array.isArray(list)) for (const t of list) if (t && typeof t === 'object') sources.push(t as Record<string, unknown>)
  }
  if (typeof args.script === 'string') {
    const scripted = paidModelsInScript(args.script)
    if (scripted.length) return { paid: true, problem: `its script names the paid model ${scripted[0]}, and a script's cost cannot be declared: run that piece as a \`subagent\` call with \`${COST_FIELD}\` instead` }
  }
  const paid = sources.filter(src => declaredModels(src).some(paidModelName))
  if (!paid.length) return { paid: false }
  const models = [...new Set(paid.flatMap(src => declaredModels(src)).filter(paidModelName))]
  const model = models[0]!
  if (models.length > 1) {
    return { paid: true, problem: `names ${models.length} paid models in one call; a grant covers one model per ask, so send one delegation per granted model` }
  }
  const est = [args, ...paid].map(src => src[COST_FIELD]).find(v => v !== undefined)
  if (est === undefined) {
    return { paid: true, problem: `\`${COST_FIELD}\` is missing: a delegation to the paid model ${model} must declare the money it will cost` }
  }
  if (typeof est !== 'number' || !Number.isFinite(est) || est <= 0) {
    return { paid: true, problem: `\`${COST_FIELD}\` must be a number greater than 0 (the money this ask may cost), not ${JSON.stringify(est)}` }
  }
  if (toolName === 'session_spawn' && typeof args.task !== 'string') {
    return { paid: true, problem: 'session_spawn with a paid model must name the `task` it is paying for' }
  }
  return { paid: true, ask: { model, estUsd: est } }
}
