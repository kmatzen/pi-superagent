// Coverage pins that an issue reaching no decision surfaces as a gap: agent-inbox#1530 was judged `ignore` three
// times in three minutes on 2026-12-07, and its board page carried no comment, so a correct answer read as none.
import { describe, expect, it, vi } from 'vitest'
import { CASCADE_BOUND, CASCADE_RULE, Engine, MemoryRepositories, formatCoverage, routingCoverage } from '../src/core/index.ts'
import type { Assessor, Candidate, Decision, EngineOptions, Executor, Outcome, Policy, SweepCandidate, Trigger } from '../src/core/index.ts'
import { CASCADE_MIN_CHARS, cascadeRecord } from '../src/core/coverage.ts'
import { coverageFields } from '../src/pi/extension.ts'
import { payloadSignature } from '../src/core/model.ts'

const member = { source: 'github', id: 'matzen' }
const DAY = '2026-12-07'
const at = (minute: number) => `${DAY}T07:${String(minute).padStart(2, '0')}:00Z`
const NOW = at(50)

function trigger(id: string, issue: string, text: string = ALERT, atMinute = 1): Trigger {
  return { id, source: 'github', threads: [{ source: 'github', id: `#${issue}` }], actor: member, human: true,
    at: at(atMinute), text, meta: {} }
}
// An alert rule's own words, filed once per failing cycle: the shape the cascade carve-out exists for.
const ALERT = 'Inbox alert: the nightly export job failed at 03:12 UTC with a truncated parquet footer. '
  + 'Restart the job from the last good checkpoint, confirm the footer writes clean, and report the cause here. '
  + 'Filed automatically by the alert rule export-nightly-failed, which files one issue per failing cycle.'
const SHORT = 'Ship it tonight'

function harness() {
  const repo = new MemoryRepositories()
  const requests: Candidate[] = []
  const assessor: Assessor = { request: vi.fn((candidate: Candidate) => { requests.push(candidate) }), release: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const policy: Policy = {
    version: 'v1', paused: false, evalTimeoutMs: 60_000,
    gate: t => t.human ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } } : { admissible: false, reason: 'not human' },
    revalidate: () => true, admitsInferred: () => false,
  }
  const outbox: EngineOptions['outbox'] = { send: () => {}, status: () => undefined, withdraw: () => {} }
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy: () => policy,
    assessor, executor, outbox, now: () => NOW })
  const pump = () => engine.evaluateDue()
  const decide = (outcome: Outcome) => {
    const candidate = requests.at(-1)!
    engine.decide(candidate.triggers[0]!.id, { ...outcome, evalId: candidate.evalId })
  }
  return { repo, engine, requests, pump, decide }
}

const issue = (id: string, minute: number): SweepCandidate & { thread: { source: string; id: string } } =>
  ({ thread: { source: 'github', id: `#${id}` }, updatedAt: at(minute), priority: false, actor: member,
    text: ALERT } as never)

function coverage(h: ReturnType<typeof harness>, board: { thread: { source: string; id: string }; updatedAt: string }[],
  over: { bound?: number } = {}) {
  return routingCoverage({ board, thread: key => h.repo.threads.get(key),
    decision: id => h.repo.decisions.get(id), now: NOW, ...over })
}

describe('routing coverage', () => {
  it('lists an issue that reached no decision as a gap, oldest first, instead of leaving it out', () => {
    const h = harness()
    const report = coverage(h, [issue('1530', 10), issue('1531', 30), issue('1532', 1)])
    expect(report.totals).toEqual({ open: 3, decided: 0, suppressed: 0, gaps: 3, unsaid: 0 })
    expect(report.gaps.map(row => row.thread)).toEqual(['github:#1532', 'github:#1530', 'github:#1531'])
    expect(report.gaps[0]).toMatchObject({ thread: 'github:#1532', verdict: 'gap' })
    expect(report.gaps[0]!.ageHours).toBeCloseTo(0.82, 2)
    expect(formatCoverage(report)).toContain('gap        github:#1532')
    expect(formatCoverage(report)).toMatch(/total +3 open: 0 decided, 0 suppressed, 3 gaps/)
  })

  it('records the decision a thread reached and names the rule it matched, board silence aside', () => {
    const h = harness()
    h.engine.receive(trigger('1', '1530', ALERT)); h.pump()
    h.decide({ kind: 'ignore', reason: 'its dependency is open, so it is not runnable yet' })
    const report = coverage(h, [issue('1530', 1)])
    expect(report.totals.gaps).toBe(0)
    expect(report.rows[0]).toMatchObject({ thread: 'github:#1530', verdict: 'decided', kind: 'ignore' })
    // The judge's prose is not a rule; the structured code is what a reader audits the decision against.
    const decision = h.repo.decisions.get(report.rows[0]!.at ? h.repo.threads.get('github:#1530')!.decided!.decisionId : '')!
    expect(decision.reason[0]!.code).toBe('said')
    expect(report.rows[0]!.rule).toBe('said')
  })

  it('names an issue the router never saw as a gap while its sibling reads as decided', () => {
    const h = harness()
    h.engine.receive(trigger('1', '1528', 'Add the todos table and the todo list verb.')); h.pump()
    h.decide({ kind: 'accept', title: 'Todos', scope: 'the table and the verbs', reason: 'asked for', acknowledgement: 'ok' })
    const report = coverage(h, [issue('1528', 1), issue('1530', 1)])
    expect(report.rows.map(row => row.verdict)).toEqual(['gap', 'decided'])
    expect(report.gaps.map(row => row.thread)).toEqual(['github:#1530'])
  })
})

describe('the cascade carve-out', () => {
  it('is a named rule that states the answered sibling as its trigger', () => {
    const payload = payloadSignature({ actor: member, human: true, text: ALERT })
    const record = cascadeRecord({ text: ALERT, payload, at: NOW, usedToday: 0,
      answered: [{ thread: 'github:#1531', decisionId: 'd-newer', at: at(20) },
        { thread: 'github:#1530', decisionId: 'd-older', at: at(10) }] })
    expect(record).toEqual({ rule: CASCADE_RULE, trigger: 'github:#1530', decisionId: 'd-older', at: NOW })
  })

  it('is bounded: at the day\'s bound it stops suppressing, so a suppression cannot end an issue', () => {
    const payload = payloadSignature({ actor: member, human: true, text: ALERT })
    const answered = [{ thread: 'github:#1530', decisionId: 'd-older', at: at(10) }]
    expect(cascadeRecord({ text: ALERT, payload, at: NOW, usedToday: CASCADE_BOUND - 1, answered })).not.toBeNull()
    expect(cascadeRecord({ text: ALERT, payload, at: NOW, usedToday: CASCADE_BOUND, answered })).toBeNull()
  })

  it('leaves a short ask two issues happen to share alone, because two people can ask for one thing', () => {
    const h = harness()
    h.engine.receive(trigger('1', '1530', SHORT)); h.pump()
    h.decide({ kind: 'ignore', reason: 'not tonight' })
    expect(SHORT.length).toBeLessThan(CASCADE_MIN_CHARS)
    expect(h.engine.receive(trigger('2', '1531', SHORT))).toBe('stored')
    h.pump()
    expect(h.requests).toHaveLength(2)
    expect(coverage(h, [issue('1530', 1), issue('1531', 1)]).totals.suppressed).toBe(0)
  })

  it('answers only the day it gave: yesterday\'s ignore does not cover an ask filed today', () => {
    const payload = payloadSignature({ actor: member, human: true, text: ALERT })
    expect(cascadeRecord({ text: ALERT, payload, at: NOW, usedToday: 0,
      answered: [{ thread: 'github:#1530', decisionId: 'd', at: '2026-12-06T07:10:00Z' }] })).toBeNull()
  })

  it('swallows a sibling\'s copy of an answered payload and records the suppression on it', () => {
    const h = harness()
    h.engine.receive(trigger('1', '1530', ALERT)); h.pump()
    h.decide({ kind: 'ignore', reason: 'the incident is already owned on its own issue' })
    const before = h.requests.length

    expect(h.engine.receive(trigger('2', '1531', ALERT))).toBe('cascade')
    expect(h.repo.triggers.disposition('2')?.cascade).toMatchObject({ rule: CASCADE_RULE, trigger: 'github:#1530' })
    expect(h.repo.threads.get('github:#1531')?.cascaded).toMatchObject({ rule: CASCADE_RULE, trigger: 'github:#1530' })
    expect(h.requests.length).toBe(before)
    expect(h.repo.threads.get('github:#1531')?.pending).toEqual([])
    expect(h.repo.tickets.open()).toHaveLength(0)

    const report = coverage(h, [issue('1530', 1), issue('1531', 2)])
    expect(report.totals).toEqual({ open: 2, decided: 1, suppressed: 1, gaps: 0, unsaid: 0 })
    expect(formatCoverage(report)).toContain(`suppressed github:#1531`)
    expect(formatCoverage(report)).toContain(`${CASCADE_RULE} <- github:#1530`)
  })

  it('lets the copy through to the judge once the day\'s bound on its thread is spent', () => {
    const h = harness()
    h.engine.receive(trigger('1', '1530', ALERT)); h.pump()
    h.decide({ kind: 'ignore', reason: 'the incident is already owned on its own issue' })
    for (let copy = 2; copy <= CASCADE_BOUND + 1; copy++) expect(h.engine.receive(trigger(`${copy}`, '1531', ALERT))).toBe('cascade')
    expect(h.repo.threads.get('github:#1531')?.cascades).toEqual({ day: DAY, used: CASCADE_BOUND })
    expect(h.engine.receive(trigger(`${CASCADE_BOUND + 2}`, '1531', ALERT))).toBe('stored')
    expect(h.repo.threads.get('github:#1531')?.pending).toEqual([`${CASCADE_BOUND + 2}`])
  })

  it('reports a suppressed issue as suppressed, with its trigger, and the bound as spent', () => {
    const h = harness()
    h.engine.receive(trigger('1', '1530', ALERT)); h.pump()
    h.decide({ kind: 'ignore', reason: 'the incident is already owned on its own issue' })
    h.engine.receive(trigger('2', '1531', ALERT))
    const report = coverage(h, [issue('1531', 1)], { bound: 1 })
    expect(report.rows[0]).toMatchObject({ verdict: 'suppressed', bound: true })
    expect(report.rows[0]!.cascade).toMatchObject({ rule: CASCADE_RULE, trigger: 'github:#1530' })
    expect(formatCoverage(report)).toContain('bound spent: next copy is judged')
  })
})

describe('the gap report a pass files', () => {
  it('names the open count, the decided count, and the threads that owe a decision', () => {
    const h = harness()
    h.engine.receive(trigger('1', '1530', ALERT)); h.pump()
    h.decide({ kind: 'ignore', reason: 'the incident is already owned on its own issue' })
    h.engine.receive(trigger('2', '1531', ALERT))
    const fields = coverageFields(coverage(h, [issue('1530', 1), issue('1531', 1), issue('1532', 1)]))
    expect(fields).toMatchObject({ open: 3, decided: 1, suppressed: 1, gaps: 1, gapThreads: ['github:#1532'],
      suppressedBy: ['github:#1531<-github:#1530'] })
  })
})

describe('coverage over the traffic a board re-files', () => {
  it('counts one payload delivered on three threads as one decision and two named suppressions', () => {
    const h = harness()
    h.engine.receive(trigger('1', '188', ALERT)); h.pump()
    h.decide({ kind: 'accept', title: 'Restart the export', scope: 'restart it', reason: 'asked for', acknowledgement: 'ok' })
    expect(h.engine.receive(trigger('2', '189', ALERT))).toBe('cascade')
    expect(h.engine.receive(trigger('3', '190', ALERT))).toBe('cascade')
    const report = coverage(h, [issue('188', 1), issue('189', 1), issue('190', 1)])
    expect(report.totals).toEqual({ open: 3, decided: 1, suppressed: 2, gaps: 0, unsaid: 0 })
    expect(h.requests).toHaveLength(1)
    const decisions: Decision[] = h.repo.threads.list().flatMap(thread => h.repo.decisions.byThread(thread.key))
    expect(decisions).toHaveLength(1)
  })
})
