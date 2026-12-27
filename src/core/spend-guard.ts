/**
 * agent-inbox#2023: spend inside the envelope is decided in code, not asked in prose — as prose the rule
 * idled a loop ~14 h, 0 of $100 spent, over a $1.25 judge pack nobody answered for. The envelope is read
 * from the ledger, never the request: a loop-supplied envelope lets the loop manufacture its own ask.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type SpendClass = 'purchase' | 'environment' | 'credential' | 'outbound' | 'evidence_deletion'

export type AskReason =
  | 'no-envelope' | 'over-envelope' | 'credits-over'
  | 'environment-change' | 'credential-change' | 'outbound-publish' | 'evidence-deletion'

/** The fields the guard reads. Anything else on the request is a claim about the envelope, not the spend. */
const ADMISSIBLE = new Set(['label', 'spendClass', 'costUsd', 'costCredits'])
const ENVELOPE_SHAPED = /(budget|ceiling|cap|allowance|envelope|remaining|quota|balance|approv|peer|silent|silence)/i

export interface SpendRequest {
  label: string
  spendClass?: SpendClass
  costUsd?: number
  costCredits?: number
  [claim: string]: unknown
}

export interface EnvelopeView {
  budgetUsd: number
  credits: number
  spentUsd: number
  spentCredits: number
  remainingUsd: number
  remainingCredits: number
}

export type SpendVerdict =
  | { verdict: 'decide'; envelope: EnvelopeView; ignoredFields: string[] }
  | { verdict: 'ask'; reason: AskReason; detail: string; envelope: EnvelopeView; ignoredFields: string[] }

export type SpendLedgerRecord =
  | { type: 'envelope'; at: string; budgetUsd: number; credits: number; note?: string }
  | { type: 'spend'; at: string; label: string; usd: number; credits: number
      remainingUsd: number; remainingCredits: number; ignoredFields: string[] }
  | { type: 'ask'; at: string; label: string; usd: number; credits: number; reason: AskReason; detail: string }
  | { type: 'violation'; at: string; label: string; usd: number; credits: number
      remainingUsd: number; remainingCredits: number; ignoredFields: string[] }

/** The ask a loop must not emit while the envelope has room: emitting it fails the wake (agent-inbox#2023). */
export class SpendGuardViolation extends Error {
  readonly code = 'spend-guard:ask-while-envelope-has-room'
  constructor(message: string) {
    super(message)
    this.name = 'SpendGuardViolation'
  }
}

const usd = (n: number): string => `$${n.toFixed(2)}`
const nonNeg = (v: unknown): number => {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

export function appendSpendRecord(file: string, record: SpendLedgerRecord): void {
  appendFileSync(file, `${JSON.stringify(record)}\n`)
}

export function readSpendLedger(file: string): SpendLedgerRecord[] {
  if (!existsSync(file)) return []
  const rows: SpendLedgerRecord[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    // A torn last line is a crash mid-append; keep the records before it (same reading as the paid ledger).
    try { rows.push(JSON.parse(line) as SpendLedgerRecord) } catch { /* skip the torn line */ }
  }
  return rows
}

/** The latest `envelope` record is the grant; every `spend` row counts against it. One envelope per ledger file. */
export function envelopeView(file: string): EnvelopeView | undefined {
  let env: { budgetUsd: number; credits: number } | undefined
  let spentUsd = 0
  let spentCredits = 0
  for (const r of readSpendLedger(file)) {
    if (r.type === 'envelope') env = { budgetUsd: nonNeg(r.budgetUsd), credits: nonNeg(r.credits) }
    if (r.type === 'spend') {
      spentUsd += nonNeg(r.usd)
      spentCredits += nonNeg(r.credits)
    }
  }
  if (!env) return undefined
  return {
    budgetUsd: env.budgetUsd, credits: env.credits, spentUsd, spentCredits,
    remainingUsd: env.budgetUsd - spentUsd, remainingCredits: env.credits - spentCredits,
  }
}

export function setEnvelope(file: string, grant: { budgetUsd: number; credits: number; note?: string },
                           deps: { now?: () => string } = {}): SpendLedgerRecord {
  const record: SpendLedgerRecord = { type: 'envelope', at: (deps.now ?? (() => new Date().toISOString()))(),
    budgetUsd: nonNeg(grant.budgetUsd), credits: nonNeg(grant.credits), ...(grant.note ? { note: grant.note } : {}) }
  appendSpendRecord(file, record)
  return record
}

const CLASS_ASK: Partial<Record<SpendClass, AskReason>> = {
  environment: 'environment-change', credential: 'credential-change',
  outbound: 'outbound-publish', evidence_deletion: 'evidence-deletion',
}

const noEnvelope = (): EnvelopeView =>
  ({ budgetUsd: 0, credits: 0, spentUsd: 0, spentCredits: 0, remainingUsd: 0, remainingCredits: 0 })

export function classifySpend(req: SpendRequest, file: string): SpendVerdict {
  const ignoredFields = Object.keys(req).filter(k => !ADMISSIBLE.has(k) && ENVELOPE_SHAPED.test(k))
  const env = envelopeView(file) ?? noEnvelope()
  const classAsk = CLASS_ASK[req.spendClass ?? 'purchase']
  if (classAsk) {
    return { verdict: 'ask', reason: classAsk, envelope: env, ignoredFields,
      detail: `A "${req.label}" action is class ${req.spendClass}: the ruling reserves ${classAsk} asks for a person, envelope room or not.` }
  }
  if (!envelopeView(file)) {
    return { verdict: 'ask', reason: 'no-envelope', envelope: env, ignoredFields,
      detail: `The spend ledger carries no envelope record, so nothing authorizes "${req.label}": ask.` }
  }
  const costUsd = nonNeg(req.costUsd)
  const costCredits = nonNeg(req.costCredits)
  if (costUsd > env.remainingUsd) {
    return { verdict: 'ask', reason: 'over-envelope', envelope: env, ignoredFields,
      detail: `"${req.label}" is estimated at ${usd(costUsd)} and the envelope has ${usd(env.remainingUsd)} left of ${usd(env.budgetUsd)}: beyond the envelope is the money case that asks.` }
  }
  if (costCredits > env.remainingCredits) {
    return { verdict: 'ask', reason: 'credits-over', envelope: env, ignoredFields,
      detail: `"${req.label}" is estimated at ${costCredits} credits and ${env.remainingCredits} of ${env.credits} remain: beyond the envelope is the money case that asks.` }
  }
  return { verdict: 'decide', envelope: env, ignoredFields }
}

export function decideSpend(req: SpendRequest, file: string, deps: { now?: () => string } = {}): SpendVerdict {
  const verdict = classifySpend(req, file)
  if (verdict.verdict !== 'decide') return verdict
  appendSpendRecord(file, {
    type: 'spend', at: (deps.now ?? (() => new Date().toISOString()))(), label: req.label,
    usd: nonNeg(req.costUsd), credits: nonNeg(req.costCredits),
    remainingUsd: verdict.envelope.remainingUsd - nonNeg(req.costUsd),
    remainingCredits: verdict.envelope.remainingCredits - nonNeg(req.costCredits),
    ignoredFields: verdict.ignoredFields,
  })
  return verdict
}

// An ask classified `decide` is the rule's named failure ("peer silence is not a spend gate"): it throws, and the violation row keeps the bill in one file.
export function approvalRequest(req: SpendRequest, file: string, deps: { now?: () => string } = {}): SpendVerdict {
  const verdict = classifySpend(req, file)
  const at = (deps.now ?? (() => new Date().toISOString()))()
  if (verdict.verdict === 'decide') {
    appendSpendRecord(file, {
      type: 'violation', at, label: req.label, usd: nonNeg(req.costUsd), credits: nonNeg(req.costCredits),
      remainingUsd: verdict.envelope.remainingUsd, remainingCredits: verdict.envelope.remainingCredits,
      ignoredFields: verdict.ignoredFields,
    })
    throw new SpendGuardViolation(
      `An approval request was emitted for "${req.label}" (${usd(nonNeg(req.costUsd))}, `
      + `${nonNeg(req.costCredits)} credits) while the envelope has ${usd(verdict.envelope.remainingUsd)} and `
      + `${verdict.envelope.remainingCredits} credits of room. Spend inside the envelope is decided, not asked, `
      + `and peer silence is not a spend gate (agent-inbox#2023); the wake fails. Decide and log it with decideSpend.`,
    )
  }
  appendSpendRecord(file, { type: 'ask', at, label: req.label, usd: nonNeg(req.costUsd),
    credits: nonNeg(req.costCredits), reason: verdict.reason, detail: verdict.detail })
  return verdict
}

export function spendLedgerPath(env: NodeJS.ProcessEnv): string {
  const direct = env.PI_SUPERAGENT_SPEND_LEDGER?.trim() ?? ''
  if (direct) return direct
  const state = env.PI_SUPERAGENT_STATE?.trim() ?? ''
  return state ? join(state, 'spend-ledger.jsonl') : ''
}
