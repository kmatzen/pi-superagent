import { describe, expect, it } from 'vitest'
import { IssueCloser, gateText } from '../src/pi/issue-closer.ts'
import { receiptText } from '../src/pi/receipts.ts'
import type { Ticket } from '../src/core/index.ts'
import type { PullState } from '../src/pi/pulls.ts'

// agent-inbox#1757: a bundle that reached no GitHub held the issue open, the refusal logged nothing, and 67 h passed.
const finished = (over: Partial<Ticket> = {}): Ticket => ({
  id: 't1',
  channels: [{ source: 'github', thread: '#1757', address: { issue: '1757' } }],
  ended: { at: '2026-12-18T23:01:56Z', by: 'executor', outcome: 'closed' },
  follows: [{ thread: 'github:research-adobe/conveyor#577', own: true,
    closed: { at: '2026-12-17T05:38:23Z', outcome: 'merged' } }],
  ...over,
} as unknown as Ticket)

const harness = (t: Ticket, opts: { undelivered?: () => boolean; list?: () => readonly Ticket[] } = {}) => {
  const closed: number[] = []
  const notices: Array<{ id: string; text: string }> = []
  const logged: Array<[string, Record<string, unknown>]> = []
  const store = new Map<string, unknown>()
  let at = '2026-12-21T17:00:00Z'
  const closer = new IssueCloser({
    // `open()` omits ended tickets, so the sweep's only view of a finished ticket is the full list.
    tickets: { get: id => (id === t.id ? t : undefined), open: () => [], ...(opts.list ? { list: opts.list } : {}) },
    kv: { get: <T,>(key: string) => store.get(key) as T | undefined, set: (key, value) => void store.set(key, value) },
    closeIssue: async issue => { closed.push(issue) },
    pullApi: { pull: async (repo, number) => {
      if (repo === 'kmatzen/inbox') return undefined
      return { open: false, merged: true, createdAt: '2026-12-01T00:00:00Z' } satisfies PullState },
      comments: async () => [], reviews: async () => [] },
    home: 'kmatzen/inbox', flushReplies: async () => {},
    log: { line: (level, event, fields) => logged.push([event, fields ?? {}]), path: 'engine.log' },
    ...(opts.undelivered ? { undelivered: opts.undelivered } : {}),
    notify: (_ticket, id, text) => void notices.push({ id, text }),
    now: () => at,
  })
  return { closer, closed, notices, logged, store, advance: (iso: string) => { at = iso } }
}

describe('a close a gate refuses (agent-inbox#1757)', () => {
  it('names the gate in the log and says it on the thread, once', () => {
    const h = harness(finished(), { undelivered: () => true })
    h.closer.finish('t1')
    expect(h.closed, 'the bundle holds the issue open, as designed').toEqual([])
    expect(h.logged.map(([e]) => e), 'the refusal is a logged event, not silence').toEqual(['issue.close_deferred'])
    expect(h.logged[0]![1]).toMatchObject({ gate: 'localPatch', issue: '#1757' })
    expect(h.notices).toHaveLength(1)
    expect(h.notices[0]!.text).toContain('a branch of this work is on the fleet box and on no GitHub')
    h.closer.finish('t1')
    h.closer.finish('t1')
    expect(h.notices, 'a standing gate gets one notice, not one per report').toHaveLength(1)
  })

  it('closes the issue when the gate clears, with nobody asking again', async () => {
    let bundle = true
    const t = finished()
    const h = harness(t, { undelivered: () => bundle, list: () => [t] })
    h.closer.finish('t1')
    await h.closer.flush()
    expect(h.closed, 'held while the bundle exists').toEqual([])
    bundle = false // the branch is pushed, or the bundle is dropped
    h.advance('2026-12-21T23:30:00Z') // past the sweep's own clock: `list()` is not a per-tick read
    await h.closer.flush()
    expect(h.closed, 'the sweep of finished tickets finds it, because open() omits ended tickets').toEqual([1757])
    expect(h.notices, 'the thread heard the deferral once').toHaveLength(1)
  })

  it('asks GitHub again while a pull request holds the close, and says the pull requests', () => {
    const t = finished({
      follows: [{ thread: 'github:research-adobe/conveyor#577' }],
    } as Partial<Ticket>)
    const h = harness(t)
    h.closer.finish('t1')
    expect(h.logged.map(([e, f]) => [e, (f as { gate?: string }).gate])).toEqual([['issue.close_deferred', 'openPulls']])
    expect(h.notices[0]!.text).toContain('conveyor#577')
  })

  it('answers the receipt with the truth it must not promise past', () => {
    const held = harness(finished(), { undelivered: () => true })
    expect(held.closer.deferral('t1')).toContain('on no GitHub')
    const clear = harness(finished())
    expect(clear.closer.deferral('t1'), 'nothing to report when the close will go through').toBeUndefined()
  })
})

describe('the receipt a refused close gets', () => {
  const run = { state: 'ready', summary: 'The table is posted.' }
  it('never says the issue closes when the closer will decline', () => {
    const blocked = receiptText('#1757', 'worker', run, false, undefined, false, [], 'a branch of this work is on the fleet box and on no GitHub.')
    expect(blocked).not.toContain('this issue closes with it')
    expect(blocked).toContain('this issue stays open')
    expect(blocked).toContain('fleet box')
  })

  it('keeps the old ending when nothing blocks the close', () => {
    expect(receiptText('#1757', 'worker', run)).toContain('this issue closes with it')
  })

  it('names what ends the wait, for every gate the person can act on', () => {
    expect(gateText({ code: 'pendingCheck' })).toContain('when that check reports')
    expect(gateText({ code: 'newerTicket' })).toContain('newer ticket')
    expect(gateText({ code: 'openPulls', pulls: ['x#1'] })).toContain('x#1')
  })
})
