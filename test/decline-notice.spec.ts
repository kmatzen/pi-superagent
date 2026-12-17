// The refusal is a routing decision, and #1530 proved a Decision the asker cannot read is a blank page: three
// `ignore` judgements, 24 copies of the same ask dropped as restatements, and no word on its page overnight.
import { describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, declineMessage, formatCoverage, ownerOnThread, reasonText, routingCoverage } from '../src/core/index.ts'
import type { Assessor, Candidate, ChannelRef, Decision, EngineOptions, Executor, Outcome, Policy, Trigger } from '../src/core/index.ts'

const member = { source: 'github', id: 'matzen' }
const DAY = '2026-12-07'
const at = (minute: number) => `${DAY}T07:${String(minute).padStart(2, '0')}:00Z`
const NOW = at(50)
const REASON = 'Not work an agent can take now: the ticket needs the to-do table its own dependency is still building.'
const ASK = 'Add a My work page: my open to-dos, overdue first, with a count in the navigation.'

const channel = (issue: string): ChannelRef => ({ source: 'github', thread: `#${issue}`, address: { issue } })

function ask(id: string, issue: string, text: string, minute = 1, human = true): Trigger {
  return { id, source: 'github', threads: [{ source: 'github', id: `#${issue}` }], actor: member, human,
    at: at(minute), text, channel: channel(issue), meta: human ? {} : { sweep: true } }
}

function harness() {
  const repo = new MemoryRepositories()
  const requests: Candidate[] = []
  const assessor: Assessor = { request: vi.fn((c: Candidate) => { requests.push(c) }), release: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const policy: Policy = {
    version: 'v1', paused: false, evalTimeoutMs: 60_000,
    gate: t => t.meta?.sweep === true
      ? { admissible: true, strength: 'inferred', basis: { via: 'sweep', observation: { mode: 'auto' } } }
      : t.human ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } } : { admissible: false, reason: 'not human' },
    revalidate: () => true, admitsInferred: () => false,
  }
  // The outbox as the router's runs it: a send queues, a flush is the only thing that puts a word on the page.
  const rows = new Map<string, { channel: ChannelRef; text: string; kind: string; status: 'pending' | 'sent' }>()
  const outbox: EngineOptions['outbox'] = {
    send: m => { if (!rows.has(m.id)) rows.set(m.id, { channel: m.channel, text: m.text, kind: m.kind, status: 'pending' }) },
    status: id => rows.get(id)?.status,
    withdraw: id => { if (rows.get(id)?.status === 'pending') rows.delete(id) },
  }
  const engine = new Engine({ repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy: () => policy,
    assessor, executor, outbox, now: () => NOW })
  const pump = () => engine.evaluateDue()
  const decide = (outcome: Outcome) => engine.decide(requests.at(-1)!.triggers[0]!.id, { ...outcome, evalId: requests.at(-1)!.evalId })
  const flush = () => { for (const row of rows.values()) row.status = 'sent' }
  const notices = () => [...rows.values()].filter(row => row.kind === 'notice')
  const coverage = (issues: string[], spoken?: (decision: Decision | undefined) => boolean) =>
    routingCoverage({ board: issues.map(id => ({ thread: { source: 'github', id: `#${id}` }, updatedAt: at(1) })),
      thread: key => repo.threads.get(key), decision: id => repo.decisions.get(id), now: NOW, ...spoken ? { spoken } : {} })
  // What the router's own pass asks the outbox, in one place: the notice id the Decision owes, and its status.
  const spoken = (decision: Decision | undefined) => {
    const notice = decision && declineMessage(decision, repo.triggers.get(decision.triggerIds[0] ?? ''))
    return notice ? rows.get(notice.id)?.status === 'sent' : true
  }
  return { repo, engine, requests, pump, decide, flush, notices, coverage, spoken, outbox }
}

describe('the refusal an asker can read', () => {
  it('posts the decision on the issue the ask was filed on, in the judge\'s own words', () => {
    const h = harness()
    h.engine.receive(ask('1', '1530', ASK)); h.pump()
    h.decide({ kind: 'ignore', reason: REASON })
    expect(h.notices()).toHaveLength(1)
    const notice = h.notices()[0]!
    expect(notice.channel).toEqual(channel('1530'))
    expect(notice.text).toContain('Routing decision')
    expect(notice.text).toContain(REASON)
    expect(notice.text).toContain('not agent work right now')
  })

  it('says it once, however many copies of the same ask the board re-files', () => {
    const h = harness()
    // The shape #1530 made on 2026-12-07: the issue body, then the sweep's ask, then a standing-queue grant.
    h.engine.receive(ask('1', '1530', ASK)); h.pump(); h.decide({ kind: 'ignore', reason: REASON })
    h.engine.receive(ask('sweep', '1530', ASK, 20, false)); h.pump(); h.decide({ kind: 'ignore', reason: REASON })
    h.engine.receive(ask('grant', '1530', ASK, 30)); h.pump(); h.decide({ kind: 'ignore', reason: REASON })
    expect(h.repo.decisions.byThread('github:#1530')).toHaveLength(3)
    expect(h.notices()).toHaveLength(1)
  })

  it('answers the words the judge answered, once, and stays quiet over an accept of a later ask', () => {
    const h = harness()
    h.engine.receive(ask('1', '1530', ASK)); h.pump()
    h.decide({ kind: 'ignore', reason: REASON })
    h.engine.receive(ask('2', '1530', 'The dependency merged at 09:04. Build the My work page now.')); h.pump()
    h.decide({ kind: 'accept', title: 'My work', scope: 'the page', reason: 'runnable now', acknowledgement: 'On it.' })
    expect(h.notices()).toHaveLength(1)
    expect(h.repo.tickets.open()).toHaveLength(1)
  })

  it('posts nothing for an accept, whose ticket carries its own receipts', () => {
    const h = harness()
    h.engine.receive(ask('1', '1528', ASK)); h.pump()
    h.decide({ kind: 'accept', title: 'The to-do store', scope: 'the table and the verbs', reason: 'asked for', acknowledgement: 'On it.' })
    expect(h.notices()).toHaveLength(0)
  })

  it('posts nothing for a stop refused as bookkeeping, where a ticket already owns the ask', () => {
    const h = harness()
    h.engine.receive(ask('1', '1531', ASK)); h.pump()
    h.decide({ kind: 'stop', ticketId: 'no-such-ticket', reason: 'stop it' })
    expect(h.notices()).toHaveLength(0)
  })

  it('posts nothing for an ask no judge ever saw, which answered nothing to record', () => {
    const h = harness()
    h.engine.receive(ask('1', '1532', ASK, 1, false)); h.pump()
    h.decide({ kind: 'ignore', reason: { code: 'noAdmissible' } })
    expect(h.repo.decisions.byThread('github:#1532')).toHaveLength(1)
    expect(h.notices()).toHaveLength(0)
  })

  it('posts nothing when the Thread already has a Ticket that owns the ask (agent-inbox#1749)', () => {
    const h = harness()
    h.engine.receive(ask('sweep', '1749', ASK, 4, false)); h.pump()
    h.decide({ kind: 'ignore', reason: ownerOnThread('ticket-1', false) })
    expect(h.repo.decisions.byThread('github:#1749'), 'the Decision is still recorded').toHaveLength(1)
    expect(h.notices(), 'the sweep asks the router itself, and a Ticket owns that page').toHaveLength(0)
  })

  it('names the worker it checked, and claims nothing about one that is gone (agent-inbox#1749)', () => {
    expect(reasonText(ownerOnThread('ticket-1', true))).toContain('its worker gets this thread\'s messages')
    const gone = reasonText(ownerOnThread('ticket-1', false))
    expect(gone).toContain('Ticket ticket-1')
    expect(gone, 'the sentence posted on #1749 named a worker that had already exited').not.toContain('its worker gets')
  })
})

describe('coverage over what the asker can read', () => {
  it('refuses to call a Decision the board never saw coverage', () => {
    const h = harness()
    h.engine.receive(ask('1', '1530', ASK)); h.pump()
    h.decide({ kind: 'ignore', reason: REASON })
    const report = h.coverage(['1530'], () => false)
    expect(report.rows[0]).toMatchObject({ thread: 'github:#1530', verdict: 'unsaid', kind: 'ignore' })
    expect(report.totals).toEqual({ open: 1, decided: 0, suppressed: 0, gaps: 0, unsaid: 1 })
    expect(report.gaps.map(row => row.thread)).toEqual(['github:#1530'])
    expect(formatCoverage(report)).toContain('unsaid     github:#1530')
    expect(formatCoverage(report)).toMatch(/1 open: 0 decided, 0 suppressed, 0 gaps, 1 unsaid/)
  })

  it('counts the word on the page, not the row in the store', () => {
    const h = harness()
    h.engine.receive(ask('1', '1530', ASK)); h.pump()
    h.decide({ kind: 'ignore', reason: REASON })
    expect(h.coverage(['1530'], h.spoken).rows[0]).toMatchObject({ verdict: 'unsaid' })
    h.flush()
    expect(h.coverage(['1530'], h.spoken).rows[0]).toMatchObject({ verdict: 'decided', kind: 'ignore' })
  })

  it('leaves an accepted ask alone, because its ticket posts there itself', () => {
    const h = harness()
    h.engine.receive(ask('1', '1528', ASK)); h.pump()
    h.decide({ kind: 'accept', title: 'The to-do store', scope: 'the table and the verbs', reason: 'asked for', acknowledgement: 'On it.' })
    expect(h.coverage(['1528'], h.spoken).rows[0]).toMatchObject({ verdict: 'decided', kind: 'accept' })
  })
})
