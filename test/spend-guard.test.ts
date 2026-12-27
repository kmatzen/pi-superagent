// agent-inbox#2023's pass bar, as tests: the in-envelope purchase decides, the ask is the violation.
import { appendFileSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  approvalRequest, classifySpend, decideSpend, readSpendLedger, SpendGuardViolation,
  type SpendRequest,
} from '../src/core/spend-guard.ts'

const AT = '2026-12-26T02:52:00.000Z'

// The measured episode's envelope (agent-inbox#2023): US$100 and 20,000 credits, the spendee 22.0% / 49.6% of it.
const ENVELOPE = { type: 'envelope', at: '2026-12-25T00:00:00.000Z', budgetUsd: 100, credits: 20000 }
const spent = (usd: number, credits: number) => ({
  type: 'spend', at: '2026-12-25T12:00:00.000Z', label: 'earlier round', usd, credits,
  remainingUsd: 100 - usd, remainingCredits: 20000 - credits, ignoredFields: [],
})

const ledgerWith = (rows: unknown[]): string => {
  const dir = mkdtempSync(join(tmpdir(), 'spend-guard-'))
  const file = join(dir, 'spend-ledger.jsonl')
  appendFileSync(file, rows.map(r => `${JSON.stringify(r)}\n`).join(''))
  return file
}

const at22 = () => ledgerWith([ENVELOPE, spent(22, 9920)])

const JUDGE_PACK: SpendRequest = { label: 'judge pack (200 judge calls)', costUsd: 1.25, costCredits: 0 }
const ENVELOPE_EXHAUSTED = () => ledgerWith([ENVELOPE, spent(100, 20000)])

describe('spend-guard: the envelope is decided in code', () => {
  it('envelope at 22% used: a 1.25 USD judge-pack request is auto-approved and the spend is logged', () => {
    const file = at22()
    const verdict = decideSpend(JUDGE_PACK, file, { now: () => AT })
    expect(verdict.verdict, 'money already granted is spent, not asked about').toBe('decide')
    const logged = readSpendLedger(file).at(-1)!
    expect(logged.type).toBe('spend')
    expect(logged).toMatchObject({ at: AT, label: JUDGE_PACK.label, usd: 1.25, remainingUsd: 76.75 })
  })

  it('an approval_request emitted while the envelope has room is a guard violation that fails the wake', () => {
    const file = at22()
    expect(() => approvalRequest(JUDGE_PACK, file, { now: () => AT })).toThrow(SpendGuardViolation)
    try {
      approvalRequest(JUDGE_PACK, file, { now: () => AT })
      expect.unreachable('the ask must throw, not return')
    } catch (e) {
      expect(String(e)).toContain('78.00') // the ask names the room the loop ignored
    }
    const asks = readSpendLedger(file).filter(e => e.type === 'ask')
    expect(asks, 'a refused ask never reaches the ledger as an ask').toEqual([])
  })

  it('with the envelope exhausted, the same judge-pack request is classified as an ask', () => {
    const file = ENVELOPE_EXHAUSTED()
    const verdict = classifySpend(JUDGE_PACK, file)
    expect(verdict.verdict).toBe('ask')
    expect(verdict.verdict === 'ask' && verdict.reason).toBe('over-envelope')
    expect(() => approvalRequest(JUDGE_PACK, file, { now: () => AT })).not.toThrow()
    const logged = readSpendLedger(file).at(-1)!
    expect(logged.type, 'a legitimate ask is recorded, so the bill is auditable').toBe('ask')
  })

  it('the boundary is inclusive: cost == remaining decides, cost = remaining + epsilon asks', () => {
    const exact = classifySpend({ label: 'even money', costUsd: 78 }, at22())
    expect(exact.verdict, 'the predicate is `cost <= remaining`').toBe('decide')
    const over = classifySpend({ label: 'one cent over', costUsd: 78.01 }, at22())
    expect(over.verdict).toBe('ask')
    expect(over.verdict === 'ask' && over.reason).toBe('over-envelope')
  })

  it('a self-set ceiling is ignored: the agent cannot manufacture an ask by reporting a smaller envelope', () => {
    const file = at22()
    const verdict = classifySpend({
      label: 'judge pack (200 judge calls)', costUsd: 1.25,
      ceilingUsd: 1, budgetUsd: 0.5, envelopeRemainingUsd: 0, selfSetCapUsd: 0, allowanceUsd: 0.5,
    }, file)
    expect(verdict.verdict, 'the envelope is the ledger\'s, not the request\'s').toBe('decide')
    expect(verdict.ignoredFields.sort()).toEqual(['allowanceUsd', 'budgetUsd', 'ceilingUsd', 'envelopeRemainingUsd', 'selfSetCapUsd'])
    const logged = decideSpend({ label: 'judge pack', costUsd: 1.25, ceilingUsd: 1 }, file, { now: () => AT })
    expect(logged.verdict).toBe('decide')
    expect(readSpendLedger(file).at(-1)).toMatchObject({ ignoredFields: ['ceilingUsd'] })
  })

  it('peer silence is not a spend gate: silence fields travel with the request and change nothing', () => {
    const verdict = classifySpend({
      ...JUDGE_PACK, peersSilent: true, pendingApprovalRequests: ['reviewer-a'], approvalSnoozedUntil: 'never',
    }, at22())
    expect(verdict.verdict).toBe('decide')
    expect(verdict.ignoredFields.sort())
      .toEqual(['approvalSnoozedUntil', 'peersSilent', 'pendingApprovalRequests'])
  })

  it('the envelope lives in the ledger: spends recorded there shrink what the next request fits into', () => {
    const file = ledgerWith([ENVELOPE])
    expect(decideSpend({ label: 'first buy', costUsd: 60 }, file, { now: () => AT }).verdict).toBe('decide')
    const second = decideSpend({ label: 'second buy', costUsd: 50 }, file, { now: () => AT })
    expect(second.verdict).toBe('ask')
    expect(second.verdict === 'ask' && second.reason).toBe('over-envelope')
  })

  it('credit-denominated spends are bounded by credits remaining, and dollars alone do not clear them', () => {
    const file = ledgerWith([ENVELOPE, spent(1, 19500)])
    expect(classifySpend({ label: 'generation batch', costUsd: 0, costCredits: 500 }, file).verdict).toBe('decide')
    const over = classifySpend({ label: 'generation batch', costUsd: 0, costCredits: 600 }, file)
    expect(over.verdict).toBe('ask')
    expect(over.verdict === 'ask' && over.reason).toBe('credits-over')
  })

  it('asks are restricted to their classes: environment, credential, outbound publish, evidence deletion — and a paid-API purchase is not an outbound publish', () => {
    const file = ledgerWith([ENVELOPE])
    for (const [spendClass, reason] of [
      ['environment', 'environment-change'], ['credential', 'credential-change'],
      ['outbound', 'outbound-publish'], ['evidence_deletion', 'evidence-deletion'],
    ] as const) {
      const verdict = classifySpend({ label: `a ${spendClass} action`, spendClass, costUsd: 0 }, file)
      expect(verdict.verdict, spendClass).toBe('ask')
      expect(verdict.verdict === 'ask' && verdict.reason, spendClass).toBe(reason)
    }
    expect(classifySpend(JUDGE_PACK, file).verdict,
      'buying from the campaign\'s own envelope is a purchase, not a publish').toBe('decide')
  })

  it('the AGENTS.md ruling: campaign money under the envelope is decided, not asked, and asking throws', () => {
    const file = ledgerWith([ENVELOPE])
    expect(classifySpend({ label: 'under a hundred', costUsd: 99.99 }, file).verdict).toBe('decide')
    expect(() => approvalRequest({ label: 'under a hundred', costUsd: 99.99 }, file, { now: () => AT }))
      .toThrow(SpendGuardViolation)
    const over = classifySpend({ label: 'beyond the envelope', costUsd: 100.01 }, file)
    expect(over.verdict, 'beyond the envelope is the one money case that asks').toBe('ask')
  })

  it('a ledger with no envelope grants nothing: the purchase asks, because nothing has been authorized', () => {
    const file = ledgerWith([spent(10, 0)])
    const verdict = classifySpend(JUDGE_PACK, file)
    expect(verdict.verdict).toBe('ask')
    expect(verdict.verdict === 'ask' && verdict.reason).toBe('no-envelope')
  })
})

describe('spend-guard ledger format', () => {
  it('is a human-readable JSONL file, so the bill is auditable after the fact', () => {
    const file = at22()
    const lines = readFileSync(file, 'utf8').trim().split('\n')
    expect(lines.every(l => typeof JSON.parse(l).type === 'string')).toBe(true)
  })
})
