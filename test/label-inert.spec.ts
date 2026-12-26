import { describe, expect, it } from 'vitest'
import { GithubSource, issueRevision, wonSlotReason, type GithubApi, type IssueState } from '../src/pi/source-github.ts'
import { configFrom, paidGrantLabels } from '../src/pi/extension.ts'

// Operator ruling, 2026-12-21: "it's critical that our system does not depend on labels that a human needs to
// manually add." pi-superagent#269 put `agent-ready` back in front of intake, and 8 of 10 open issues went
// unreachable for 2.7 days (agent-inbox#1826). This file is the proof that no label decides anything: every test
// runs the SAME board twice, once bare and once dressed in every label the router ever obeyed.
const HOUR = 3_600_000
const ago = (h: number) => new Date(Date.now() - h * HOUR).toISOString()

/** Every label that ever admitted, parked, ranked, or paid for work here. */
const DRESSED = ['agent-ready', 'priority:high', 'waiting-on-human', 'paid-model=gpt-5:2', 'github-mirror', 'repo:acme/widget']

const issue = (over: Partial<IssueState>): IssueState => ({
  issue: 1, title: `ask ${over.issue}`, author: 'octocat', association: 'OWNER',
  createdAt: ago(100), updatedAt: ago(1), ...over,
})

function fixture(issues: IssueState[]) {
  const kv = new Map<string, unknown>()
  const store = { get: <T,>(k: string) => kv.get(k) as T | undefined, set: (k: string, v: unknown) => { kv.set(k, v) } }
  const api: GithubApi = { comments: async () => [], issues: async () => issues, postComment: async () => {} }
  const granted: number[] = []
  const source = new GithubSource(api, {
    repo: 'o/r', self: 'superagent[bot]', bots: new Set(['github-actions[bot]']),
    regrant: issue => { granted.push(issue); return true },
  }, store)
  return { source, kv, granted }
}

/** The board as the router sees it: the grant order, the sweep's board, and the triggers the poll emitted. */
async function read(issues: IssueState[]) {
  const f = fixture(issues)
  f.source.bootstrap()
  await f.source.poll()
  const triggers = await f.source.poll()
  return {
    granted: f.granted,
    board: f.source.sweepBoard().map(c => c.thread.id),
    triggerIds: triggers.map(t => `${t.threads[0]!.id}:${t.meta?.via}`),
    humans: triggers.map(t => t.human),
  }
}

const BOARD = [
  issue({ issue: 100, updatedAt: ago(72) }),
  issue({ issue: 101, updatedAt: ago(48) }),
  issue({ issue: 102, updatedAt: ago(1) }),
]

describe('labels decide nothing', () => {
  it('a board dressed in every label the router ever obeyed behaves exactly as the bare board', async () => {
    const bare = await read(BOARD)
    const dressed = await read(BOARD.map(i => issue({ ...i, labels: DRESSED })))
    expect(dressed).toEqual(bare)
  })

  it('the queue order is the board order: oldest ask first, no label jumps it', async () => {
    const f = fixture([
      issue({ issue: 100, updatedAt: ago(72) }),
      issue({ issue: 101, updatedAt: ago(48) }),
      issue({ issue: 102, updatedAt: ago(1), labels: ['priority:high'] }),
    ])
    f.source.bootstrap()
    await f.source.poll()
    const grants = (await f.source.poll()).filter(t => t.meta?.via === 'grant').map(t => t.threads[0]!.id)
    expect(grants).toEqual(['#100', '#101', '#102'])
  })

  it('an author carrying the gate label is on the board: authorship grants nothing and blocks nothing', async () => {
    const f = fixture([issue({ issue: 20, author: 'bot-account', labels: ['agent-ready'] })])
    f.source.bootstrap()
    await f.source.poll()
    expect(f.source.sweepBoard().map(c => c.thread.id)).toEqual(['#20'])
  })

  it('the win names the queue, and nothing else: there is no lane to win', () => {
    expect(wonSlotReason(true)).toBe('unanswered')
    expect(wonSlotReason(false)).toBe('oldest-starved')
  })

  it('money belongs to the deployment, not the card: a board label buys no paid model', () => {
    const cfg = configFrom({ PI_SUPERAGENT_ROLE: 'router', PI_SUPERAGENT_STATE: '/state',
      PI_SUPERAGENT_PAID_MODEL_GRANTS: 'gpt-5:2' })
    expect(paidGrantLabels(cfg!)).toEqual(['paid-model=gpt-5:2'])
    expect(paidGrantLabels(configFrom({ PI_SUPERAGENT_ROLE: 'router', PI_SUPERAGENT_STATE: '/state' })!)).toEqual([])
  })

  it('the gate env names are gone from config: a deployment cannot half-gate', () => {
    const cfg = configFrom({ PI_SUPERAGENT_ROLE: 'router', PI_SUPERAGENT_STATE: '/state',
      PI_SUPERAGENT_REQUIRE_LABEL: 'agent-ready', PI_SUPERAGENT_LABEL_REQUIRED_FOR: 'bot-account' })
    expect(cfg).not.toHaveProperty('requireLabel')
    expect(cfg).not.toHaveProperty('labelRequiredFor')
  })

  it('a revision is content, so the same bytes carry the same revision across a replayed listing', () => {
    const a = issue({ issue: 5, title: 'ship it', body: 'by friday' })
    expect(issueRevision(a)).toBe(issueRevision({ ...a, updatedAt: ago(2), labels: DRESSED }))
    expect(issueRevision(a)).not.toBe(issueRevision({ ...a, body: 'by friday, and tag the release' }))
  })

  // agent-inbox#1929: the ONE label the router reads names where work lands, so it must move no launch, ranking or revision.
  it('the label that declares a target repository declares no eligibility', async () => {
    const bare = await read(BOARD)
    const declared = await read(BOARD.map(i => issue({ ...i, labels: ['repo:acme/widget'] })))
    expect(declared, 'the same board, worked in the same order, with a target repo named').toEqual(bare)
  })
})
