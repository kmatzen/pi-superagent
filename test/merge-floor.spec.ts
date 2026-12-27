import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Locks, type Ticket, type TicketEdge } from '../src/core/index.ts'
import { SqliteRepositories } from '../src/pi/store.ts'
import { declaredMergeOrder, mergeFloor, pullMergeEdges, stackFront, stackOf, type MergedLink, type MergeFloorPorts } from '../src/pi/merge-stack.ts'
import { renderCandidate } from '../src/pi/assessor.ts'
import { createRouterExtension, type PiLike, type RegisteredTool } from '../src/pi/extension.ts'
import type { RouterConfig, SdkSurface } from '../src/pi/router.ts'
import type { PullState } from '../src/pi/pulls.ts'
import type { IssueComment, IssueState } from '../src/pi/source-github.ts'

const dirs: string[] = []
const tmp = (name: string) => { const d = mkdtempSync(join(tmpdir(), name)); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

let serial = 0
const ticket = (id: string, over: Partial<Ticket> = {}): Ticket => {
  const at = `2026-12-04T00:00:${String(serial++).padStart(2, '0')}Z`
  return {
    id, title: `ticket ${id}`, decisionId: `decision-${id}`,
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 'github', id: 'octocat' }, scope: 'the ask' },
    channels: [{ source: 'github', thread: `#9${serial}`, address: { repo: 'o/r', issue: String(serial) } }],
    assignments: [], inputs: [], undelivered: [], createdAt: at, updatedAt: at,
    origin: { triggerId: `trigger-${id}`, triggerIds: [`trigger-${id}`] }, ...over,
  } as Ticket
}
const edge = (kind: TicketEdge['kind'], from: string, to: string): TicketEdge => ({ kind, from, to, at: '2026-12-04T00:00:00Z' })
// A link that landed is ended in the store before the wake runs: the router closes the thread first.
const landed = (id: string): Ticket => ticket(id, { ended: { at: '2026-12-04T00:00:00Z', by: 'executor', outcome: 'merged' } })
const memLocks = (at: () => string) => {
  const rows = new Map<string, unknown>()
  return new Locks({
    get: <T>(k: string) => rows.get(k) as T | undefined,
    set: (k: string, v: unknown) => { rows.set(k, v) },
    delete: (k: string) => { rows.delete(k) },
  }, at)
}

describe('the lock', () => {
  it('gives the floor to one holder, extends its own lease, and frees an expired one', () => {
    let clock = Date.parse('2026-12-04T00:00:00Z')
    const locks = memLocks(() => new Date(clock).toISOString())
    expect(locks.acquire('merge:stack', 'link-a', 'landing', 60_000)).toMatchObject({ owner: 'link-a' })
    expect(locks.acquire('merge:stack', 'link-b', 'landing', 60_000), 'one holder at a time').toBeUndefined()
    expect(locks.held('merge:stack')).toMatchObject({ owner: 'link-a', reason: 'landing' })
    clock += 30_000
    expect(locks.acquire('merge:stack', 'link-a', 'still landing', 60_000))
      .toMatchObject({ owner: 'link-a', until: '2026-12-04T00:01:30.000Z' })
    clock += 60_000
    expect(locks.held('merge:stack'), 'a lease past its until reads as free').toBeUndefined()
    expect(locks.acquire('merge:stack', 'link-b', 'landing', 60_000)).toMatchObject({ owner: 'link-b' })
  })

  it('refuses a release from anyone but the holder', () => {
    const locks = memLocks(() => '2026-12-04T00:00:00Z')
    locks.acquire('merge:stack', 'link-a', 'landing', 60_000)
    expect(locks.release('merge:stack', 'link-b')).toBe(false)
    expect(locks.release('merge:stack', 'link-a')).toBe(true)
    expect(locks.release('merge:stack', 'link-a')).toBe(false)
  })

  it('is the same floor to a second router on the store, and survives its restart', () => {
    const file = join(tmp('sa-floor-'), 'tickets.db')
    const storeA = new SqliteRepositories(file)
    const storeB = new SqliteRepositories(file)
    expect(new Locks(storeA.kv, () => '2026-12-04T00:00:00Z').acquire('merge:stack', 'link-a', 'landing', 60_000)).toBeTruthy()
    expect(new Locks(storeB.kv, () => '2026-12-04T00:00:30Z').acquire('merge:stack', 'link-b', 'landing', 60_000)).toBeUndefined()
    storeA.close(); storeB.close()
    expect(new Locks(new SqliteRepositories(file).kv, () => '2026-12-04T00:00:40Z').held('merge:stack')).toMatchObject({ owner: 'link-a' })
  })
})

describe('the stack', () => {
  it('names the stack by the parent, else by the head of the blocks chain', () => {
    expect(stackOf('child', [edge('parent', 'arm-parent', 'child'), edge('blocks', 'first', 'child')])).toBe('arm-parent')
    expect(stackOf('third', [edge('blocks', 'first', 'second'), edge('blocks', 'second', 'third')])).toBe('first')
    expect(stackOf('second', [edge('parent', 'first', 'second'), edge('blocks', 'zero', 'first')]), 'the walk stops at the parent')
      .toBe('first')
    expect(stackOf('alone', [])).toBe('alone')
    expect(stackOf('a', [edge('blocks', 'a', 'b'), edge('blocks', 'b', 'a')]), 'a cycle in old data stops, it does not spin').toBe('b')
  })

  it('lists the links that can land now, front first, and not the holder', () => {
    const tickets = [landed('head'), ticket('second'), ticket('third')]
    const edges = [edge('blocks', 'head', 'second'), edge('blocks', 'second', 'third')]
    expect(stackFront('head', tickets, edges).map(t => t.id)).toEqual(['second'])
    expect(stackFront('head', tickets, edges, 'second'), 'the holder keeps the floor it was given').toEqual([])
    expect(stackFront('head', [landed('head'), landed('second'), ticket('third')], edges).map(t => t.id)).toEqual(['third'])
    const gated = [landed('head'), ticket('beta'), ticket('gamma')]
    expect(stackFront('head', gated, [edge('blocks', 'head', 'gamma'), edge('blocks', 'beta', 'gamma')]).map(t => t.id),
      'a second open blocker keeps the link off the front').toEqual([])
  })
})

describe('the merge order the board computes from a report', () => {
  const state = (baseRef: string, headRef: string, over: Partial<PullState> = {}): PullState =>
    ({ open: true, merged: false, createdAt: '2026-12-04T00:00:00Z', baseRef, headRef, ...over })
  const statesOf = (byUrl: Record<string, PullState>) => (url: string): PullState | undefined => byUrl[url]
  const a = 'https://github.com/o/r/pull/1'
  const b = 'https://github.com/o/r/pull/2'
  const c = 'https://github.com/o/r/pull/3'

  it('names the stack from the branches: a link based on a sibling head lands after it', () => {
    const states = statesOf({ [a]: state('main', 'stack/a'), [b]: state('stack/a', 'stack/b') })
    expect(pullMergeEdges([b, a], states)).toEqual([{ from: a, to: b }])
    expect(declaredMergeOrder([b, a], pullMergeEdges([b, a], states), states)).toEqual({ order: [a, b], corrected: true })
    expect(declaredMergeOrder([a, b], pullMergeEdges([a, b], states), states)
      .corrected, 'the declared order already matches the stack').toBe(false)
  })

  it('moves a link behind its base and leaves an independent link where the worker named it', () => {
    const states = statesOf({ [a]: state('main', 'stack/a'), [b]: state('stack/a', 'stack/b'), [c]: state('main', 'solo') })
    expect(declaredMergeOrder([c, b, a], pullMergeEdges([c, b, a], states), states),
      'c is nobody\'s base and keeps its row; b moves behind a').toEqual({ order: [c, a, b], corrected: true })
  })

  it('a base that already landed constrains nothing', () => {
    const states = statesOf({ [a]: state('main', 'stack/a', { merged: true, open: false }), [b]: state('stack/a', 'stack/b') })
    expect(pullMergeEdges([b, a], states), 'the edge stays the truth of the branches').toEqual([{ from: a, to: b }])
    expect(declaredMergeOrder([b, a], pullMergeEdges([b, a], states), states),
      'a landed base needs no row before it').toEqual({ order: [b, a], corrected: false })
  })

  it('a branch is a branch of one repository, and a trunk sync head is not a stack base', () => {
    const kit = 'https://github.com/o/kit/pull/5'
    const app = 'https://github.com/o/app/pull/9'
    expect(pullMergeEdges([app, kit], statesOf({ [kit]: state('trunk', 'topic'), [app]: state('topic', 'next') })),
      'o/app#9 is based on a branch named topic in o/app; o/kit#5 heads a topic in o/kit: not the same branch').toEqual([])
    const sync = 'https://github.com/o/kit/pull/7'
    const dep = 'https://github.com/o/kit/pull/8'
    expect(pullMergeEdges([dep, sync], statesOf({ [sync]: state('main', 'main'), [dep]: state('main', 'feature') })),
      'the sync PR heads main, which is its own base: a PR based on main is not stacked on it').toEqual([])
  })

  it('a cycle lands in the declared order, and says the declared order did not hold', () => {
    const states = statesOf({ [a]: state('stack/b', 'stack/a'), [b]: state('stack/a', 'stack/b') })
    const edges = pullMergeEdges([a, b], states)
    expect(edges).toEqual([{ from: a, to: b }, { from: b, to: a }])
    expect(declaredMergeOrder([a, b], edges, states),
      'no order satisfies both links; the declared one is landed, and said').toEqual({ order: [a, b], corrected: true })
  })
})

describe('the merge wake', () => {
  let at = '2026-12-04T00:00:00Z'
  const world = (tickets: Ticket[], edges: TicketEdge[], options: { leaseMs?: number } = {}) => {
    const woke: { ticket: Ticket; text: string }[] = []
    const events: { event: string; fields: Record<string, unknown> }[] = []
    const locks = memLocks(() => at)
    const ports: MergeFloorPorts = {
      tickets: () => tickets.filter(t => !t.ended), edges: () => edges, locks,
      wake: (ticket, text) => { woke.push({ ticket, text }) },
      log: (event, fields) => { events.push({ event, fields }) },
      leaseMs: () => options.leaseMs ?? 60_000,
      now: () => at,
    }
    const land = (id: string): MergedLink => {
      const found = tickets.find(t => t.id === id)
      if (found) found.ended = { at, by: 'executor', outcome: 'merged' }
      return { ticketId: id, url: `https://github.com/o/r/pull/${id}`, at }
    }
    return { ports, woke, events, locks, land, advance: (ms: number) => { at = new Date(Date.parse(at) + ms).toISOString() } }
  }
  // Four arms under one parent: first unblocks second and third at once, arm-parent unblocks fourth.
  const stacked = (options?: { leaseMs?: number }) => world(
    [ticket('arm-parent'), ticket('first'), ticket('second'), ticket('third'), ticket('fourth')],
    [edge('parent', 'arm-parent', 'first'), edge('parent', 'arm-parent', 'second'), edge('parent', 'arm-parent', 'third'),
      edge('parent', 'arm-parent', 'fourth'), edge('blocks', 'first', 'second'), edge('blocks', 'first', 'third'),
      edge('blocks', 'arm-parent', 'fourth')],
    options)


  it('wakes one link when one lands, even when the merge freed two', () => {
    const w = stacked()
    expect(mergeFloor(w.ports, w.land('first'))).toEqual({ woke: 'second', reason: 'floor given' })
    // Third was freed by the same merge, and stays quiet: one link is told to land per merge.
    expect(w.woke.map(item => item.ticket.id)).toEqual(['second'])
    expect(w.woke[0]!.text).toContain('https://github.com/o/r/pull/first merged')
    expect(w.woke[0]!.text).toContain('You hold the merge floor on this stack for 1 minutes')
    expect(w.events.map(e => e.event)).toContain('merge.floor_given')
  })

  it('says in the judge prompt that the router sent the wake, not the person its author line carries', () => {
    const w = stacked()
    expect(mergeFloor(w.ports, w.land('first'))).toEqual({ woke: 'second', reason: 'floor given' })
    // The wake is a human trigger authored by whoever merged, so the render is the only place a judge learns the router wrote it.
    const text = renderCandidate({
      evalId: 'e1', key: 'github:#91', id: '#91', strength: 'explicit', policyVersion: 'v1',
      thread: { key: 'github:#91' },
      triggers: [{ id: 't1', actor: { source: 'github', id: 'octocat' }, human: true, at,
        text: w.woke[0]!.text, meta: { via: 'merge-floor' } }],
      tickets: [],
    } as never)
    expect(text, 'a wake that carries a person\'s login has to say the router wrote it')
      .toContain('The merge floor sent this, from the router')
    expect(text, 'the sweep line belongs to the sweep alone').not.toContain('The ready sweep sent this')
  })

  it('gives the floor to the link at the front, and tells the one behind it to prepare', () => {
    const w = stacked()
    expect(mergeFloor(w.ports, w.land('first'))).toEqual({ woke: 'second', reason: 'floor given' })
    expect(w.woke[0]!.text).toContain('You hold the merge floor')
    // A second merge while second holds the floor: the links it freed are ready, so one is told to get ready.
    expect(mergeFloor(w.ports, w.land('arm-parent'))).toEqual({ woke: 'third', reason: 'told to prepare: the floor is held' })
    expect(w.woke[1]!.text).toContain('second in this stack holds the merge floor')
    expect(w.woke[1]!.text).toContain('do not merge yours yet')
    // Second lands: the floor is free, and the front link is told to land.
    expect(mergeFloor(w.ports, w.land('second'))).toEqual({ woke: 'third', reason: 'floor given' })
    expect(w.woke[2]!.text).toContain('You hold the merge floor')
  })

  it('gives the floor to the next link when the holder never lands', () => {
    const w = stacked({ leaseMs: 60_000 })
    expect(mergeFloor(w.ports, w.land('first'))).toEqual({ woke: 'second', reason: 'floor given' })
    w.advance(30_000)
    expect(mergeFloor(w.ports, w.land('arm-parent')).reason, 'while the lease runs, the link behind it only prepares')
      .toBe('told to prepare: the floor is held')
    w.advance(60_000)
    expect(mergeFloor(w.ports, w.land('arm-parent')), 'a lease that expired frees the floor for the front link')
      .toEqual({ woke: 'second', reason: 'floor given' })
  })

  it('says so when nothing is stacked, and when a merge frees nothing', () => {
    const flat = world([ticket('solo'), ticket('other')], [])
    expect(mergeFloor(flat.ports, flat.land('solo'))).toEqual({ reason: 'nothing ready in the stack' })
    expect(flat.woke).toEqual([])
    const w = stacked()
    for (const id of ['first', 'arm-parent', 'second', 'third', 'fourth']) w.land(id)
    expect(mergeFloor(w.ports, w.land('fourth'))).toEqual({ reason: 'nothing ready in the stack' })
    expect(w.woke).toEqual([])
  })

  it('hands the floor along a chain with no parent, on one floor named by its head', () => {
    const chain = world([ticket('one'), ticket('two'), ticket('three')],
      [edge('blocks', 'one', 'two'), edge('blocks', 'two', 'three')])
    expect(mergeFloor(chain.ports, chain.land('one'))).toEqual({ woke: 'two', reason: 'floor given' })
    expect(chain.locks.held('merge:one')?.owner).toBe('two')
    expect(mergeFloor(chain.ports, chain.land('two'))).toEqual({ woke: 'three', reason: 'floor given' })
    expect(chain.locks.held('merge:one')?.owner, 'the chain is one floor, not one per link').toBe('three')
  })
})

describe('the router on a merge it watched', () => {
  it('wakes the link stacked behind a merge, and only that link', async () => {
    const dir = tmp('sa-floor-router-')
    const issues: IssueState[] = []
    const comments: IssueComment[] = []
    const open = { open: true, merged: false, createdAt: '2026-12-04T00:00:00Z' }
    const states = new Map<string, Record<string, unknown>>([['#41', open], ['#42', open]])
    const config: RouterConfig = { dataDir: dir, worktreeRoot: join(dir, 'work'), self: 'pi', bots: new Set(['fleet-*']),
      githubRepo: 'o/r', prepare: 'true', tickMs: 600_000, panelPort: 0, mergeFloorMs: 60_000 }
    const sdk: SdkSurface = {
      createAgentSession: async () => ({ session: { sessionId: 'w', prompt: async () => {}, subscribe: () => () => {}, abort: () => {}, dispose: () => {} } }),
      SessionManager: { inMemory: () => ({}) }, DefaultResourceLoader: class { async reload() {} }, getAgentDir: () => dir,
    }
    const registered = new Map<string, RegisteredTool>()
    const pi = { registerTool: (t: RegisteredTool) => { registered.set(t.name, t) }, sendUserMessage: () => {}, on: () => () => {} } as PiLike
    const running = createRouterExtension(pi, { config, sdk, now: () => new Date().toISOString(),
      githubApi: { issues: async () => [...issues], comments: async () => [...comments], postComment: async () => {} },
      pullApi: { pull: async (_repo: string, number: number): Promise<PullState> => (states.get(`#${number}`) ?? open) as PullState,
        comments: async () => [], reviews: async () => [] } })
    const ask = async (issue: number, title: string) => {
      issues.push({ issue, title, author: 'pi', association: 'OWNER', createdAt: '2026-12-04T09:00:00Z', updatedAt: new Date().toISOString() })
      comments.push({ issue, author: 'octocat', association: 'OWNER', at: '2026-12-04T09:00:00Z', body: `${title}: do it` })
      await running.tick()
      running.assessor.waiting().forEach(w => running.assessor.decide(w.evalId,
        { kind: 'accept', title, scope: 'the ask', reason: 'the operator asked', acknowledgement: 'on it' }))
      await running.tick()
    }
    const log = () => readFileSync(join(dir, 'engine.log'), 'utf8')
    try {
      await ask(41, 'First link')
      await ask(42, 'Second link')
      const store = new SqliteRepositories(join(dir, 'tickets.db'))
      const byIssue = (issue: number) => store.tickets.open().find(t => t.channels[0]?.address?.issue === String(issue))!
      const [first, second] = [byIssue(41), byIssue(42)]
      const link = registered.get('ticket_link')!
      expect((await link.execute('t', { kind: 'blocks', from: first!.id, to: second!.id })).content[0]!.text).toContain(second!.id)
      store.tickets.save({ ...first!, follows: [{ thread: 'github:#41', own: true }] })
      store.tickets.save({ ...second!, follows: [{ thread: 'github:#42', own: true }] })
      // A close read off the real clock, after the launch: a fixed closedAt is a clock bomb, and a close that pre-dates the assignment ends nothing (see `Tickets.unfinished`).
      states.set('#41', { open: false, merged: true, createdAt: '2026-12-04T00:00:00Z',
        closedAt: new Date(Date.now() + 3_600_000).toISOString(), mergedBy: 'octocat' })
      issues.splice(issues.findIndex(i => i.issue === 41), 1)
      await running.tick()
      const trigger = store.triggers.get(`merge-floor:${second!.id}:${first!.id}`)
      expect(trigger?.text, 'the link stacked behind the merge is the one woken').toContain('You hold the merge floor')
      expect(trigger?.threads.map(t => t.id)).toEqual(['#42'])
      expect(trigger?.human, 'a pull request that landed is a fact a parked worker may be woken for').toBe(true)
      expect(store.tickets.get(first!.id)?.ended?.outcome).toBe('merged')
      // The lease runs on the router's clock, which the fixture does not steer: read it as of now.
      expect(new Locks(store.kv, () => new Date().toISOString()).held(`merge:${first!.id}`)?.owner).toBe(second!.id)
      store.close()
    } finally { running.stop() }
  })
})
