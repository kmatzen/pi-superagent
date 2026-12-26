/** Coverage over the board, not the traffic: an issue the router never spoke about is a `gap` row, not absent. */
import { threadKey } from './model.ts'
import type { CascadeRecord, Decision, DecisionKind, Thread, ThreadRef } from './model.ts'

export type { CascadeRecord }

/** The cascade exception as a rule, not a silence: named, bounded, and past the bound the ask is judged anyway. */
export const CASCADE_RULE = 'cascadeDependency'
export const CASCADE_BOUND = 24
/** Below this, two issues carrying the same words are two asks ("ship it tonight"), not one incident's report. */
export const CASCADE_MIN_CHARS = 200

export interface CascadeAnswered {
  thread: string
  decisionId: string
  at: string
}

export function cascadeRecord(input: {
  text: string
  payload: string
  at: string
  answered: Iterable<CascadeAnswered>
  usedToday: number
  bound?: number
  minChars?: number
}): CascadeRecord | null {
  const day = input.at.slice(0, 10)
  if (input.usedToday >= (input.bound ?? CASCADE_BOUND)) return null
  if (input.text.trim().length < (input.minChars ?? CASCADE_MIN_CHARS)) return null
  // The answer must be today's: yesterday's `ignore` is not an answer to what a person files now.
  const answered = [...input.answered].filter(entry => entry.at.slice(0, 10) === day)
  // Oldest answer wins, so the trigger names the ask that owns the answer, not whichever copy the store listed first.
  const owner = answered.sort((a, b) => a.at.localeCompare(b.at) || a.thread.localeCompare(b.thread))[0]
  if (!owner) return null
  return { rule: CASCADE_RULE, trigger: owner.thread, decisionId: owner.decisionId, at: input.at }
}

/** `said` is the judge's prose, not a rule, so the rule matched is the first structured reason code. */
export function ruleMatched(decision: Decision): string {
  return decision.reason.find(reason => reason.code !== 'said')?.code
    ?? (decision.reason.length ? 'said' : 'unspecified')
}

export type CoverageVerdict = 'decided' | 'unsaid' | 'suppressed' | 'gap'

export interface CoverageRow {
  thread: string
  verdict: CoverageVerdict
  kind?: DecisionKind
  rule?: string
  at?: string
  cascade?: CascadeRecord
  ageHours: number
  bound: boolean
}

export interface CoverageReport {
  generatedAt: string
  rows: CoverageRow[]
  /** The rows the board is owed: no decision at all, or one its asker was never told about. */
  gaps: CoverageRow[]
  totals: { open: number; decided: number; suppressed: number; gaps: number; unsaid: number }
}

export function routingCoverage(input: {
  board: readonly { thread: ThreadRef; updatedAt: string }[]
  thread: (key: string) => Thread | undefined
  decision?: (id: string) => Decision | undefined
  /** Whether a Decision reached the page the ask lives on; an answer nobody can read is not coverage. */
  spoken?: (decision: Decision | undefined) => boolean
  now: string
  bound?: number
}): CoverageReport {
  const limit = input.bound ?? CASCADE_BOUND
  const rows = input.board.map(candidate => {
    const thread = input.thread(threadKey(candidate.thread))
    const ageHours = Math.max(0, (Date.parse(input.now) - Date.parse(candidate.updatedAt)) / 3_600_000)
    const spent = (thread?.cascades?.day === input.now.slice(0, 10) ? thread.cascades.used : 0) >= limit
    const decided = thread?.decided
    if (decided) {
      const full = input.decision?.(decided.decisionId)
      const told = input.spoken?.(full) ?? true
      return {
        thread: threadKey(candidate.thread), verdict: told ? 'decided' as const : 'unsaid' as const, kind: decided.kind,
        rule: full ? ruleMatched(full) : 'unknown', at: decided.at, ageHours, bound: spent,
      } satisfies CoverageRow
    }
    if (thread?.cascaded) {
      return { thread: threadKey(candidate.thread), verdict: 'suppressed' as const, cascade: thread.cascaded,
        ageHours, bound: spent } satisfies CoverageRow
    }
    return { thread: threadKey(candidate.thread), verdict: 'gap' as const, ageHours, bound: spent } satisfies CoverageRow
  })
  const rank = { unsaid: 0, gap: 1, suppressed: 2, decided: 3 }
  const ordered = [...rows].sort((a, b) => rank[a.verdict] - rank[b.verdict] || b.ageHours - a.ageHours)
  const gaps = ordered.filter(row => row.verdict === 'gap' || row.verdict === 'unsaid')
  const count = (verdict: CoverageVerdict) => rows.filter(row => row.verdict === verdict).length
  return {
    generatedAt: input.now, rows: ordered, gaps,
    totals: {
      open: rows.length,
      decided: count('decided'),
      suppressed: count('suppressed'),
      gaps: count('gap'),
      unsaid: count('unsaid'),
    },
  }
}

/** The five answers a board reader gets for an open issue, counted on the tick line and the panel (design §3). */
export const TRIAGE_STATES = ['staffed', 'parked', 'needsHuman', 'duplicate', 'outOfScope'] as const
export type TriageState = typeof TRIAGE_STATES[number]
/** The judge's reason codes whose next move is a person's, not the fleet's. */
const NEEDS_PERSON: ReadonlySet<string> = new Set(['directionUnsettled', 'humanStop', 'stopNotExplicit'])

/** Where the thread stands with the fleet: a worker is on it, it stands open on an accept, its work
 *  ended and waits on a person's review, or the fleet has nothing on it. */
export type TriagePlacement = 'staffed' | 'open' | 'ended' | 'none'

/** One open issue, named by the answer it got: the counts speak the judge's vocabulary, never a label's.
 *  An accepted ask whose ticket has ENDED is the fleet's most common unreachable state — the worker
 *  delivered, and what is owed is a person's review — so it is `needsHuman`, not `parked`. Calling it
 *  parked is how 8 of 10 open issues read as settled (agent-inbox#1826). */
export function triageState(row: CoverageRow, placed: TriagePlacement): TriageState {
  if (placed === 'staffed' || (placed === 'open' && row.kind === 'accept')) return 'staffed'
  if (row.verdict === 'suppressed') return 'duplicate'
  if (row.rule === 'senderNotMember') return 'outOfScope'
  if (row.kind === 'stop') return 'needsHuman'
  if (row.rule && NEEDS_PERSON.has(row.rule)) return 'needsHuman'
  if (placed === 'ended' && row.kind === 'accept') return 'needsHuman'
  return 'parked'
}

/** The board counted five ways: every open issue lands in exactly one, the property agent-inbox#1826 lacked. */
export function triageCounts(report: CoverageReport,
                             placed: (thread: string) => TriagePlacement): Record<TriageState, number> {
  const counts = TRIAGE_STATES.reduce((all, state) => ({ ...all, [state]: 0 }),
    {} as Record<TriageState, number>)
  for (const row of report.rows) counts[triageState(row, placed(row.thread))] += 1
  return counts
}

export function formatCoverage(report: CoverageReport): string {
  const owed = report.rows.filter(row => row.verdict !== 'decided').map(row => row.verdict === 'gap'
    ? `gap        ${row.thread}  ${row.ageHours.toFixed(1)}h  no decision recorded`
    : row.verdict === 'unsaid'
      ? `unsaid     ${row.thread}  ${row.ageHours.toFixed(1)}h  ${row.kind} decision (rule ${row.rule}) never reached the board`
      : `suppressed ${row.thread}  ${row.ageHours.toFixed(1)}h  ${row.cascade!.rule} <- ${row.cascade!.trigger}`
        + ` (decision ${row.cascade!.decisionId.slice(0, 8)}${row.bound ? ', bound spent: next copy is judged' : ''})`)
  const decided = report.rows.filter(row => row.verdict === 'decided')
    .map(row => `decided    ${row.thread}  ${row.kind}  rule=${row.rule}`)
  return [...owed, ...decided,
    `total      ${report.totals.open} open: ${report.totals.decided} decided, ${report.totals.suppressed} suppressed,`
    + ` ${report.totals.gaps} gap${report.totals.gaps === 1 ? '' : 's'}, ${report.totals.unsaid} unsaid`].join('\n')
}
