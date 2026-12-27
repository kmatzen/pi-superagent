/** agent-inbox#2079: the "under US$100: decide, buy, report" ruling lived only in prose (the operator's "why did i
 *  have to ask for it?" at 0 of $100 spent is its cost). The ask path itself now refuses: classification reads the
 *  report's structured fields, never the sentence's tone. */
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
