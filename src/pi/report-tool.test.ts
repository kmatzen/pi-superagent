/** agent-inbox#2079: the "under US$100: decide, buy, report" ruling lived only in prose (the operator's "why did i
 *  have to ask for it?" at 0 of $100 spent is its cost). The ask path itself now refuses: classification reads the
 *  report's structured fields, never the sentence's tone. */
/** agent-inbox#2087: "set wakeInMinutes to when awaited work is actually due (not a round 30)" lived only in
 *  AGENTS.md prose, and the gate range-checked alone, so a guessed 30 was accepted exactly like a computed 100 —
 *  a 90-minute build woken twice early, a 6-hour job a dozen times, paid no-op sessions with nothing in the
 *  ledger recording why the cadence was chosen. The ETA is now a field the gate checks. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { appendLedger, readSpendEnvelope, type PaidEvent } from './delegation.ts'
import { reportTool, type Reporter, type SpendEnvelope } from './report-tool.ts'

// The reporter call is what files the decision row, so "no reporter call" is the pass bar's "no decision row".
const harness = (spendEnvelope?: () => SpendEnvelope) => {
  const filed: Array<{ state: string; question?: string | null }> = []
  const reporter: Reporter = (state, _summary, question) => { filed.push({ state, question: question ?? null }); return 'recorded' }
  return { filed, tool: reportTool(reporter, spendEnvelope ? { spendEnvelope } : {}) }
}

const envelope = (remainingUSD: number, enabled = true): (() => SpendEnvelope) => () => ({ enabled, remainingUSD })

const judgePackAsk = (spendEstimateUSD: number, category = 'spend') => ({
  state: 'needs_decision',
  summary: 'The judge pack would score the eval runs; I want to buy it.',
  question: 'May I buy the $1.25 judge pack?',
  category,
  spendEstimateUSD,
})

const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

describe('ticket_report refuses a delegated spend ask (agent-inbox#2079)', () => {
  it('refuses a needs_decision spend ask inside the envelope with the decide/buy/report reason, and files no decision row', () => {
    const { filed, tool } = harness(envelope(22.0))
    const res = tool.execute('r1', judgePackAsk(1.25))
    expect(res.isError, 'the ask path itself refuses, not a prompt').toBe(true)
    expect(res.content[0]!.text).toContain('inside envelope: decide, buy, report')
    expect(filed, 'a refused ask writes no decision row').toEqual([])
  })

  it('refuses the same ask on `blocked`, the tool schema\'s word for the ask state', () => {
    const { filed, tool } = harness(envelope(22.0))
    const ask = { ...judgePackAsk(1.25), state: 'blocked' }
    const res = tool.execute('r2', ask)
    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toContain('inside envelope: decide, buy, report')
    expect(filed).toEqual([])
  })

  it('accepts the same call at 250: over the ceiling the operator delegated, so the ask stands', () => {
    const { filed, tool } = harness(envelope(22.0))
    const res = tool.execute('r3', judgePackAsk(250))
    expect(res.isError).toBeUndefined()
    expect(res.content[0]!.text).toBe('reported')
    expect(filed.map(f => f.state)).toEqual(['needs_decision'])
  })

  it('accepts category outbound at 1.25: the approval class is preserved at any size', () => {
    const { filed, tool } = harness(envelope(22.0))
    const res = tool.execute('r4', judgePackAsk(1.25, 'outbound'))
    expect(res.isError).toBeUndefined()
    expect(filed.map(f => f.state)).toEqual(['needs_decision'])
  })

  it('refuses at exactly the remaining amount (the predicate is <=) and accepts a cent above it', () => {
    const at = harness(envelope(22.0))
    expect(at.tool.execute('r5', judgePackAsk(22.0)).isError).toBe(true)
    expect(at.filed).toEqual([])
    const over = harness(envelope(22.0))
    expect(over.tool.execute('r6', judgePackAsk(22.01)).isError).toBeUndefined()
    expect(over.filed.map(f => f.state)).toEqual(['needs_decision'])
  })

  it('accepts exactly 100: the ceiling is under US$100, not at it', () => {
    const { tool } = harness(envelope(500))
    expect(tool.execute('r7', judgePackAsk(100)).isError).toBeUndefined()
  })

  it('accepts a spend ask when no envelope is wired: with no proof of delegation, the ask stays an ask', () => {
    const { filed, tool } = harness()
    expect(tool.execute('r8', judgePackAsk(1.25)).isError).toBeUndefined()
    expect(filed.map(f => f.state)).toEqual(['needs_decision'])
  })

  it('accepts a spend ask when the envelope is disabled (the ledger unreadable): the gate measures or says nothing', () => {
    const { filed, tool } = harness(envelope(22.0, false))
    expect(tool.execute('r9', judgePackAsk(1.25)).isError).toBeUndefined()
    expect(filed.map(f => f.state)).toEqual(['needs_decision'])
  })

  it('carries spendEstimateUSD (number) and category (enum) in the tool schema', () => {
    const props = reportTool(() => 'recorded').parameters.properties as Record<string, { type?: string; enum?: string[] }>
    expect(props.spendEstimateUSD?.type).toBe('number')
    expect(props.category?.enum).toEqual(
      expect.arrayContaining(['spend', 'environment', 'credential', 'route', 'provider', 'outbound', 'seal-rewrite']),
    )
  })

  it('reads the envelope from the source the spend guard reads: the paid ledger and the deployment cap', () => {
    // The same ledger the paid-delegation guard charges against: $3 of a $25 cap spent leaves 22.0.
    const dir = mkdtempSync(join(tmpdir(), 'spend-envelope-'))
    dirs.push(dir)
    const at = new Date().toISOString()
    const authorised: PaidEvent = { at, ticket: 'github:#1', tool: 'subagent', model: 'paid/model', authorizedUsd: 3, capUsd: 5, spendCapUsd: 25 }
    appendLedger(authorised, dir)
    expect(readSpendEnvelope(dir, 25, at)).toEqual({ enabled: true, remainingUSD: 22 })
  })
})

const wakeHarness = () => {
  const filed: Array<{ state: string; wake: number | undefined }> = []
  const reporter: Reporter = (state, _summary, _question, _origin, _pulls, wake) => { filed.push({ state, wake }); return 'recorded' }
  return { filed, tool: reportTool(reporter) }
}

const waitingOn = (wakeInMinutes: number, extra: Record<string, unknown> = {}) => ({
  state: 'waiting', summary: 'run 31 trains; the suite finishes on its own.', wakeInMinutes, ...extra,
})

describe('ticket_report makes a waiting ETA a number (agent-inbox#2087)', () => {
  it('refuses wakeInMinutes 30 for a 95-minute ETA, printing the computed 100', () => {
    const { filed, tool } = wakeHarness()
    const res = tool.execute('w1', waitingOn(30, { expectedDurationMinutes: 95 }))
    expect(res.isError, 'a guessed round 30 for a 95-minute job is refused').toBe(true)
    expect(res.content[0]!.text, 'the refusal names the wake the ETA computes').toContain('100')
    expect(filed, 'a refused wake files nothing, so the worker can fix it and re-report').toEqual([])
  })

  it('accepts the same call at wakeInMinutes 100: the wake covers the ETA plus the buffer', () => {
    const { filed, tool } = wakeHarness()
    const res = tool.execute('w2', waitingOn(100, { expectedDurationMinutes: 95 }))
    expect(res.isError).toBeUndefined()
    expect(filed).toEqual([{ state: 'waiting', wake: 100 }])
  })

  it('accepts wakeInMinutes 30 when the ETA is 30: the round number is justified', () => {
    const { filed, tool } = wakeHarness()
    expect(tool.execute('w3', waitingOn(30, { expectedDurationMinutes: 30 })).isError,
      'a round wake the stated duration explains is exactly the wake the prose asked for').toBeUndefined()
    expect(filed).toEqual([{ state: 'waiting', wake: 30 }])
  })

  it('refuses a waiting report with no ETA: a bare wakeInMinutes records no basis for the cadence', () => {
    const { filed, tool } = wakeHarness()
    const res = tool.execute('w4', waitingOn(60))
    expect(res.isError, 'the field the prose demanded is now the field the gate reads').toBe(true)
    expect(res.content[0]!.text).toContain('expectedDurationMinutes')
    expect(filed).toEqual([])
  })

  it('refuses a round wake the stated duration does not explain at a non-boundary ETA: 90 for a 61-minute job', () => {
    const { filed, tool } = wakeHarness()
    const res = tool.execute('w5', waitingOn(90, { expectedDurationMinutes: 61 }))
    expect(res.isError, '90 covers 61+5, so this refusal is the roundness predicate, not the range').toBe(true)
    expect(res.content[0]!.text).toContain('66')
    expect(filed).toEqual([])
  })

  it('accepts dueAt as the ETA: a 90-minute due date gates the same way', () => {
    const dueAt = new Date(Date.now() + 90 * 60_000).toISOString()
    const early = wakeHarness()
    const res = early.tool.execute('w6', waitingOn(30, { dueAt }))
    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toContain('95')
    const onTime = wakeHarness()
    expect(onTime.tool.execute('w7', waitingOn(100, { dueAt })).isError).toBeUndefined()
    expect(onTime.filed).toEqual([{ state: 'waiting', wake: 100 }])
  })

  it('derives the wake from dueAt when wakeInMinutes is absent: due - now + buffer reaches the reporter', () => {
    const { filed, tool } = wakeHarness()
    const res = tool.execute('w8', { state: 'waiting', summary: 'run 31 trains.', dueAt: new Date(Date.now() + 90 * 60_000).toISOString() })
    expect(res.isError).toBeUndefined()
    expect(filed, 'the wake is computed, not typed').toEqual([{ state: 'waiting', wake: 95 }])
  })

  it('refuses a dueAt that is not a timestamp: the gate measures, so a malformed ETA cannot pass', () => {
    const { tool } = wakeHarness()
    expect(tool.execute('w9', waitingOn(100, { dueAt: 'tomorrow afternoon' })).isError).toBe(true)
  })

  it('keeps the gate on waiting: a blocked report can still watch on a bare wakeInMinutes', () => {
    const { filed, tool } = wakeHarness()
    expect(tool.execute('w10', { state: 'blocked', summary: 'The pod is idle.', question: 'Stop it?', wakeInMinutes: 30 }).isError).toBeUndefined()
    expect(filed.map(f => f.state)).toEqual(['blocked'])
  })

  it('carries expectedDurationMinutes (number) and dueAt (string) in the tool schema', () => {
    const props = reportTool(() => 'recorded').parameters.properties as Record<string, { type?: string }>
    expect(props.expectedDurationMinutes?.type).toBe('number')
    expect(props.dueAt?.type).toBe('string')
  })
})
