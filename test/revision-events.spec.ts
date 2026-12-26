import { describe, expect, it } from 'vitest'
import { GithubSource, issueRevision, REPLY_MARKER, type GithubApi, type IssueState } from '../src/pi/source-github.ts'

// Intake heard an issue when it opened and a comment when it landed. A title edit, a body rewrite, a reopen with
// a paragraph added and a mirror re-syncing a description moved `updated_at` and produced no event at all, so the
// board's most common signal could not be triaged as it happened (design §2). These are the events for it.
const HOUR = 3_600_000
const ago = (h: number) => new Date(Date.now() - h * HOUR).toISOString()

const issue = (over: Partial<IssueState>): IssueState => ({
  issue: 12, title: 'DO: rotate the keys', body: 'The staging keys are 90 days old.',
  author: 'octocat', association: 'OWNER', createdAt: ago(6), updatedAt: ago(2), ...over,
})

function fixture(open: () => IssueState[], revisionAsk?: (issue: number, actor: string, day: string) => boolean) {
  const kv = new Map<string, unknown>()
  const store = { get: <T,>(k: string) => kv.get(k) as T | undefined, set: (k: string, v: unknown) => { kv.set(k, v) } }
  const api: GithubApi = { comments: async () => [], issues: async () => open(), postComment: async () => {} }
  const source = new GithubSource(api, {
    repo: 'o/r', self: 'superagent[bot]', bots: new Set(['github-actions[bot]']),
    ...(revisionAsk ? { revisionAsk } : {}),
  }, store)
  return { source, kv, store }
}

const via = (triggers: Awaited<ReturnType<GithubSource['poll']>>) =>
  triggers.map(t => `${t.threads[0]!.id}:${t.meta?.via}`)

describe('an issue edit is an event', () => {
  it('a body rewrite on an issue the board already knows asks once, on the router\'s account', async () => {
    let board = [issue({})]
    const f = fixture(() => board)
    f.source.bootstrap()
    await f.source.poll()
    expect(via(await f.source.poll()), 'nothing changed, so nothing is asked').toEqual([])

    board = [issue({ body: 'The staging keys are 90 days old. The rotation script is in ops/rotate.' })]
    const [trigger] = await f.source.poll()
    expect(trigger).toMatchObject({ source: 'github', human: false, threads: [{ source: 'github', id: '#12' }] })
    expect(trigger!.meta).toMatchObject({ via: 'revision', triage: true })
    expect(trigger!.text).toContain('ops/rotate')
    expect(via(await f.source.poll()), 'the same bytes ask twice never').toEqual([])
  })

  it('a title edit moves the revision too, and the event names the revision in its id', async () => {
    let board = [issue({})]
    const f = fixture(() => board)
    f.source.bootstrap()
    await f.source.poll()
    board = [issue({ title: 'DO: rotate the keys, and the vault ones too' })]
    const [trigger] = await f.source.poll()
    expect(trigger?.id).toBe(`github:#12:revision:${issueRevision(board[0]!)}`)
  })

  it('the first look at a board records the bytes and asks nothing: a restart must not fire the backlog', async () => {
    const f = fixture(() => [issue({})])
    f.source.bootstrap()
    expect(via(await f.source.poll()), 'the seed is history').toEqual([])
    expect(via(await f.source.poll()), 'and the recorded revision is the one it saw').toEqual([])
  })

  it('a board seen before this build shipped upgrades silently, then fires on the first real edit', async () => {
    let board = [issue({})]
    const f = fixture(() => board)
    // An older router's store: the issue is in `seen`, and no revision map exists at all.
    f.store.set('source:github:o/r:issues', ['#12'])
    expect(via(await f.source.poll()), 'the upgrade pass fires nothing').toEqual([])
    board = [issue({ body: 'New measurement: 120 days.' })]
    expect(via(await f.source.poll())).toEqual(['#12:revision'])
  })

  it('the author of a revision claims no person: the listing carries no actor for an edit', async () => {
    let board = [issue({ author: 'fleet-mirror[bot]', association: 'OWNER' })]
    const f = fixture(() => board)
    f.source.bootstrap()
    await f.source.poll()
    board = [issue({ author: 'fleet-mirror[bot]', association: 'OWNER', body: 'The alert fired again at 04:12Z.' })]
    const [trigger] = await f.source.poll()
    expect(trigger?.human, 'a bot-authored issue is still a thread the router reads').toBe(false)
    expect(trigger?.actor.id).toBe('fleet-mirror[bot]')
  })

  it('the valve bounds the asks, and a bound thread stays on the board the sweep reads', async () => {
    let board = [issue({})]
    const asks: string[] = []
    let allow = true
    const f = fixture(() => board, (_issue, actor, day) => { asks.push(`${actor}:${day}`); return allow })
    f.source.bootstrap()
    await f.source.poll()
    board = [issue({ body: 'Rewritten once.' })]
    expect(via(await f.source.poll())).toEqual(['#12:revision'])
    board = [issue({ body: 'Rewritten twice.' })]
    allow = false
    expect(via(await f.source.poll()), 'past the bound, no ask').toEqual([])
    expect(f.source.sweepBoard().map(c => c.thread.id), 'and the thread is still on the board').toEqual(['#12'])
    expect(asks[0]!.split(':')[1], 'the valve is counted per day').toBe(new Date().toISOString().slice(0, 10))
  })

  it('the board row carries the revision, and it moves when the bytes move', async () => {
    let board = [issue({})]
    const f = fixture(() => board)
    f.source.bootstrap()
    await f.source.poll()
    const before = f.source.sweepBoard()[0]!.revision
    expect(before).toBe(issueRevision(board[0]!))
    board = [issue({ labels: ['agent-ready'] })]
    await f.source.poll()
    expect(f.source.sweepBoard()[0]!.revision, 'a label is not a state change').toBe(before)
    board = [issue({ body: 'A paragraph a person added.' })]
    await f.source.poll()
    expect(f.source.sweepBoard()[0]!.revision).not.toBe(before)
  })

  it('a router\'s own writing on a new issue is still no request, and its edit is still an event', async () => {
    let board = [issue({ body: `Mirror of upstream.\n\n${REPLY_MARKER}` })]
    const f = fixture(() => board)
    f.source.bootstrap()
    expect(via(await f.source.poll()), 'the marker marks the router\'s writing').toEqual([])
    board = [issue({ body: `Mirror of upstream, re-synced.\n\n${REPLY_MARKER}` })]
    expect(via(await f.source.poll())).toEqual(['#12:revision'])
  })
})
