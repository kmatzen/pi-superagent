import { describe, expect, it } from 'vitest'
import { triageCounts, triageState, type CoverageReport, type CoverageRow } from '../src/core/coverage.ts'

// The label gate was also the flood control, and `agent-ready` was the only board-wide count anybody had: the
// number of cards a person had touched. Triage replaces it with five states every open thread lands in, so a
// panel can answer "what is out there, and who owes what" without a label in the question.
const row = (over: Partial<CoverageRow>): CoverageRow => ({
  thread: 'github:#1', verdict: 'decided', kind: 'ignore', rule: 'not-a-request', ageHours: 12, bound: true, ...over,
})

const report = (rows: CoverageRow[]): CoverageReport => ({
  generatedAt: '2026-11-24T12:00:00Z', rows, gaps: [],
  totals: { open: rows.length, decided: rows.length, suppressed: 0, gaps: 0, unsaid: 0 },
})

const counted = (rows: CoverageRow[], placed: Record<string, string> = {}) =>
  triageCounts(report(rows), thread => (placed[thread] ?? 'none') as never)

describe('triage is a state the router can count', () => {
  it('names the state a Decision implies, for each of the five', () => {
    const here = () => 'none' as const
    expect(triageState(row({}), here())).toBe('parked')
    expect(triageState(row({ verdict: 'suppressed' }), here())).toBe('duplicate')
    expect(triageState(row({ rule: 'senderNotMember' }), here())).toBe('outOfScope')
    expect(triageState(row({ kind: 'stop' }), here())).toBe('needsHuman')
    expect(triageState(row({ rule: 'directionUnsettled' }), here())).toBe('needsHuman')
    // A duplicate is a verdict, not a person, and the suppression is what names the state.
    expect(triageState(row({ rule: 'duplicate' }), here())).toBe('parked')
    expect(triageState(row({ verdict: 'suppressed', rule: 'directionUnsettled' }), here())).toBe('duplicate')
  })

  it('counts a delivered ask that ended awaiting review as owed to a person, not as parked', () => {
    // The #1826 shape: the accept was answered, the worker shipped, the ticket closed, and the board moved on.
    // Calling that `parked` is what made eight open issues read as settled.
    const accepted = row({ kind: 'accept', rule: 'said' })
    expect(triageState(accepted, 'open')).toBe('staffed')
    expect(triageState(accepted, 'ended')).toBe('needsHuman')
    expect(triageState(accepted, 'staffed')).toBe('staffed')
    expect(triageState(accepted, 'none')).toBe('parked')
  })

  it('counts a thread with a live worker as staffed, whatever the last answer said', () => {
    expect(triageState(row({}), 'staffed')).toBe('staffed')
    expect(counted([row({ thread: 'github:#7' })], { 'github:#7': 'staffed' }).staffed).toBe(1)
  })

  it('counts every open thread exactly once, in one fixed order, so a panel can print it', () => {
    const counts = counted([
      row({ thread: 'github:#1', kind: 'accept', rule: 'said' }),
      row({ thread: 'github:#2' }),
      row({ thread: 'github:#3', verdict: 'suppressed' }),
      row({ thread: 'github:#4', rule: 'senderNotMember' }),
      row({ thread: 'github:#5', kind: 'stop' }),
      row({ thread: 'github:#6', rule: 'directionUnsettled' }),
    ], { 'github:#1': 'staffed' })
    expect(Object.entries(counts)).toEqual([
      ['staffed', 1], ['parked', 1], ['needsHuman', 2], ['duplicate', 1], ['outOfScope', 1],
    ])
    expect(Object.values(counts).reduce((a, b) => a + b, 0), 'the five are a partition of the board').toBe(6)
  })
})
