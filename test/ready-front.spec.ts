import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as net from 'node:net'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { Engine, MemoryRepositories, UserError, readyFront } from '../src/core/index.ts'
import type { Candidate, OutboundMessage, Policy, Ticket, TicketEdge } from '../src/core/index.ts'
import { createPanelServer, type PanelSource } from '../src/pi/server.ts'
import { SqliteRepositories } from '../src/pi/store.ts'
import { createRouterExtension, type PiLike, type RegisteredTool } from '../src/pi/extension.ts'
import type { RouterConfig, SdkSurface } from '../src/pi/router.ts'
import type { IssueComment, IssueState } from '../src/pi/source-github.ts'

const dirs: string[] = []
const tmp = (name: string) => { const d = mkdtempSync(join(tmpdir(), name)); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

let serial = 0
const ticket = (id: string, over: Partial<Ticket> = {}): Ticket => {
  const at = `2026-12-04T00:00:${String(serial++).padStart(2, '0')}Z`
  return {
    id, title: `ticket ${id}`, decisionId: `decision-${id}`,
    mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { source: 'chat', id: 'alice' }, scope: 'the ask' },
    channels: [], assignments: [], inputs: [], undelivered: [], createdAt: at, updatedAt: at,
    origin: { triggerId: `trigger-${id}`, triggerIds: [`trigger-${id}`] }, ...over,
  } as Ticket
}

function harness(tickets: Ticket[] = []) {
  const repo = new MemoryRepositories()
  for (const t of tickets) repo.tickets.save(t)
  const events: { type: string; data: Record<string, unknown> }[] = []
  const outbox: OutboundMessage[] = []
  const policy: Policy = {
    version: 'v1', paused: false, evalTimeoutMs: 60_000,
    gate: () => ({ admissible: true, strength: 'explicit', basis: { via: 'listed' } }),
    revalidate: () => true, admitsInferred: () => true,
  }
  const engine = new Engine({
    repo, policy: () => policy, scope: { scope: () => ({ listened: true, observed: false }) },
    assessor: { request: vi.fn((_c: Candidate) => {}) }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: m => { outbox.push(m) }, status: () => undefined, withdraw: () => {} },
    emit: event => { events.push(event as unknown as { type: string; data: Record<string, unknown> }) },
    now: () => '2026-12-04T12:00:00Z',
  })
  return { repo, engine, events, outbox }
}
const codes = (fn: () => unknown): string => {
  try { fn(); return 'no throw' } catch (error) { return error instanceof UserError ? error.code : String(error) }
}
const entry = (front: ReturnType<typeof readyFront>, id: string) => front.find(e => e.ticketId === id)!

describe('the graph over tickets', () => {
  it('records a parent and its children, and answers the front in one read', () => {
    const h = harness([ticket('parent'), ticket('arm-a'), ticket('arm-b')])
    h.engine.linkChild('parent', 'arm-a')
    h.engine.linkChild('parent', 'arm-b')
    const front = h.engine.readyFront()
    expect(entry(front, 'parent').children).toEqual(['arm-a', 'arm-b'])
    expect(entry(front, 'arm-a')).toMatchObject({ parent: 'parent', wave: 1, ready: true, blockedBy: [] })
    expect(front).toHaveLength(3)
    expect(h.events.map(e => e.type)).toContain('ticket.linked')
  })

  it('says what a blocked child waits on, and how deep behind it it sits', () => {
    const h = harness([ticket('parent'), ticket('first'), ticket('second')])
    h.engine.linkChild('parent', 'first')
    h.engine.linkChild('parent', 'second')
    h.engine.blockWork('first', 'second')
    const front = h.engine.readyFront()
    expect(entry(front, 'first')).toMatchObject({ ready: true, wave: 1, blockedBy: [] })
    expect(entry(front, 'second')).toMatchObject({ ready: false, wave: 2, blockedBy: ['first'] })
    expect(front.filter(e => e.ready).map(e => e.ticketId), 'ready first, so the launchable ones are on top')
      .toEqual(['parent', 'first'])
    expect(h.events.map(e => e.type)).toContain('ticket.blocked')
  })

  it('clears the way when the blocker ends, and blocks it again when a person re-asks', () => {
    const h = harness([ticket('first'), ticket('second')])
    h.engine.blockWork('first', 'second')
    expect(entry(h.engine.readyFront(), 'second').ready).toBe(false)
    h.repo.tickets.save(ticket('first', { ended: { at: '2026-12-04T12:30:00Z', by: 'executor', outcome: 'merged' } }))
    expect(entry(h.engine.readyFront(), 'second')).toMatchObject({ ready: true, wave: 1, blockedBy: [] })
    expect(h.engine.unblockWork('first', 'second'), 'the edge is still there to drop').toBe(true)
    expect(h.engine.unblockWork('first', 'second')).toBe(false)
    expect(h.events.map(e => e.type)).toContain('ticket.unblocked')
  })

  it('shows a ticket that is unblocked but has no worker yet, which is the half ready cannot say', () => {
    const h = harness([ticket('queued'), ticket('working', { assignments: [{ id: 'a1', state: 'running', createdAt: '2026-12-04T00:00:00Z' }] })])
    h.engine.blockWork('queued', 'working')
    const front = h.engine.readyFront()
    expect(entry(front, 'queued')).toMatchObject({ ready: true, state: 'queued' })
    expect(entry(front, 'working')).toMatchObject({ ready: false, state: 'working' })
  })

  it('refuses a self-link, an unknown ticket, a second parent, and any link that closes a cycle', () => {
    const h = harness([ticket('a'), ticket('b'), ticket('c')])
    expect(codes(() => h.engine.linkChild('a', 'a'))).toBe('selfEdge')
    expect(codes(() => h.engine.linkChild('a', 'nope'))).toBe('unknownTicket')
    h.engine.linkChild('a', 'b')
    expect(codes(() => h.engine.linkChild('c', 'b')), 'one parent per child, and the refusal names the parent').toBe('hasParent')
    h.engine.linkChild('a', 'c')
    h.engine.blockWork('b', 'c')
    expect(codes(() => h.engine.blockWork('c', 'b'))).toBe('edgeCycle')
    expect(codes(() => h.engine.linkChild('c', 'a'))).toBe('edgeCycle')
    expect(h.repo.edges.list()).toHaveLength(3)
  })

  const once = harness([ticket('a'), ticket('b')])
  it('states an edge once, writes no ticket row, and queues nothing', () => {
    const before = once.repo.tickets.get('a')!
    expect(once.engine.blockWork('a', 'b')).toEqual(once.engine.blockWork('a', 'b'))
    expect(once.repo.edges.list()).toHaveLength(1)
    expect(once.repo.tickets.get('a')).toEqual(before)
    expect(once.outbox, 'a link queues no message to anyone').toEqual([])
  })
})

describe('the graph in SQLite', () => {
  it('keeps edges across a restart, in the order they were stated, one row per pair, first write wins', () => {
    const file = join(tmp('sa-front-'), 'tickets.db')
    const store = new SqliteRepositories(file)
    store.edges.save({ kind: 'parent', from: 'p', to: 'c1', at: '2026-12-04T00:00:00Z' })
    store.edges.save({ kind: 'blocks', from: 'c1', to: 'c2', at: '2026-12-04T00:01:00Z' })
    store.edges.save({ kind: 'parent', from: 'other', to: 'c1', at: '2026-12-04T09:00:00Z' })
    store.edges.save({ kind: 'parent', from: 'p', to: 'c2', at: '2026-12-04T00:02:00Z' })
    store.close()
    const again = new SqliteRepositories(file)
    expect(again.edges.list().map(e => `${e.kind}:${e.from}->${e.to}`))
      .toEqual(['parent:p->c1', 'blocks:c1->c2', 'parent:other->c1', 'parent:p->c2'])
    expect(again.edges.list()[0]!.at, 'an edge that stands keeps the time it was first stated').toBe('2026-12-04T00:00:00Z')
    expect(again.edges.remove('blocks', 'c1', 'c2')).toBe(true)
    expect(again.edges.remove('blocks', 'c1', 'c2')).toBe(false)
    again.close()
  })

  it('drives the front from the store, so a restarted router answers the same question', () => {
    const store = new SqliteRepositories(join(tmp('sa-front-'), 'tickets.db'))
    for (const id of ['p', 'one', 'two']) store.tickets.save(ticket(id))
    store.edges.save({ kind: 'parent', from: 'p', to: 'one', at: '2026-12-04T00:00:00Z' })
    store.edges.save({ kind: 'parent', from: 'p', to: 'two', at: '2026-12-04T00:00:00Z' })
    store.edges.save({ kind: 'blocks', from: 'one', to: 'two', at: '2026-12-04T00:00:00Z' })
    const front = readyFront(store.tickets.list(), store.edges.list())
    expect(front.filter(e => e.ready).map(e => e.ticketId)).toEqual(['p', 'one'])
    expect(entry(front, 'two').blockedBy).toEqual(['one'])
    store.close()
  })
})

describe('the panel read', () => {
  const edges: TicketEdge[] = [
    { kind: 'parent', from: 'p', to: 'one', at: '2026-12-04T00:00:00Z' },
    { kind: 'parent', from: 'p', to: 'two', at: '2026-12-04T00:00:00Z' },
    { kind: 'blocks', from: 'one', to: 'two', at: '2026-12-04T00:00:00Z' },
  ]
  const source = (over: Partial<PanelSource> = {}): PanelSource => ({
    now: () => '2026-12-04T12:00:00Z',
    repos: {
      tickets: { list: () => [ticket('p'), ticket('one'), ticket('two')], get: () => undefined },
      threads: { list: () => [] }, decisions: { byThread: () => [] }, triggersOfThread: () => [],
      triggers: { disposition: () => undefined }, edges: { list: () => edges }, kv: { get: () => undefined, set: () => {} },
    },
    load: () => ({ running: 0, parked: 0, queued: 0, maxWorkers: 4 }), workers: () => [], log: () => {},
    health: () => ({}), isPaused: () => false, setPaused: () => {}, token: () => 'sekret',
    config: { githubRepo: 'o/r' }, assessor: { waiting: () => [] }, ...over,
  } as unknown as PanelSource)
  const serve = async (src: PanelSource) => {
    const { server } = createPanelServer(src)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as net.AddressInfo).port
    const get = async (path: string) => {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { 'x-superagent-request': '1' } })
      return { status: res.status, text: await res.text() }
    }
    return { get, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
  }

  it('answers the graph question at one route, and shows the section on the page', async () => {
    const panel = await serve(source())
    try {
      const api = await panel.get('/api/ready-front')
      expect(api.status).toBe(200)
      const body = JSON.parse(api.text) as { ready: { ticketId: string }[]; entries: unknown[] }
      expect(body.ready.map(e => e.ticketId)).toEqual(['p', 'one'])
      expect(body.entries).toHaveLength(3)
      const page = await panel.get('/')
      expect(page.text).toContain('Ready front')
      expect(page.text).toContain('2 of 3 can go now')
    } finally { await panel.close() }
  })

  it('says nothing about the front when no link was ever stated', async () => {
    const empty = source()
    const panel = await serve(source({ repos: { ...empty.repos, edges: { list: () => [] } } as unknown as SqliteRepositories }))
    try {
      expect(JSON.parse((await panel.get('/api/ready-front')).text).entries).toEqual([])
      expect((await panel.get('/')).text).not.toContain('Ready front')
    } finally { await panel.close() }
  })
})

describe('the router tools', () => {
  it('read the front and refuse a bad link in words the main session can act on', async () => {
    const dir = tmp('sa-front-tool-')
    const issues: IssueState[] = []
    const comments: IssueComment[] = []
    const config: RouterConfig = { dataDir: dir, worktreeRoot: join(dir, 'work'), self: 'pi', bots: new Set(['fleet-*']),
      githubRepo: 'o/r', prepare: 'true', tickMs: 600_000, panelPort: 0 }
    const sdk: SdkSurface = {
      createAgentSession: async () => ({ session: { sessionId: 'w', prompt: async () => {}, subscribe: () => () => {}, abort: () => {}, dispose: () => {} } }),
      SessionManager: { inMemory: () => ({}) }, DefaultResourceLoader: class { async reload() {} }, getAgentDir: () => dir,
    }
    const registered = new Map<string, RegisteredTool>()
    const pi = { registerTool: (t: RegisteredTool) => { registered.set(t.name, t) }, sendUserMessage: () => {}, on: () => () => {} } as PiLike
    const running = createRouterExtension(pi, { config, sdk, now: () => new Date().toISOString(),
      githubApi: { issues: async () => [...issues], comments: async () => [...comments], postComment: async () => {} },
      pullApi: { pull: async () => ({ open: true, merged: false, createdAt: new Date().toISOString() }), comments: async () => [], reviews: async () => [] } })
    const said = async (name: string, args: Record<string, unknown>): Promise<string> =>
      (await registered.get(name)!.execute('t1', args)).content[0]!.text
    try {
      expect(registered.has('ticket_link') && registered.has('tickets_ready_front')).toBe(true)
      expect(JSON.parse(await said('tickets_ready_front', {}))).toEqual([])
      expect(await said('ticket_link', { kind: 'parent', from: 'nope', to: 'nada' })).toMatch(/^refused: Unknown ticket/)
      expect(await said('ticket_link', { kind: 'unblock', from: 'x', to: 'y' })).toBe('no block from x on y to drop')
      issues.push({ issue: 7, title: 'Split the investigation into arms', author: 'pi', association: 'OWNER',
        createdAt: '2026-12-04T09:00:00Z', updatedAt: new Date().toISOString() })
      comments.push({ issue: 7, author: 'octocat', association: 'OWNER', at: new Date().toISOString(), body: 'split it into arms' })
      await running.tick()
      running.assessor.waiting().forEach(w => running.assessor.decide(w.evalId,
        { kind: 'accept', title: 'Arm one', scope: 'the first arm', reason: 'the operator asked', acknowledgement: 'on it' }))
      await running.tick()
      const store = new SqliteRepositories(join(dir, 'tickets.db'))
      const [opened] = store.tickets.open()
      expect(opened, 'the accept opened a ticket to link').toBeTruthy()
      expect(await said('ticket_link', { kind: 'parent', from: opened!.id, to: opened!.id })).toMatch(/refused: A ticket cannot be linked to itself/)
      expect(JSON.parse(await said('tickets_ready_front', {}))).toEqual([])
      store.close()
    } finally { running.stop() }
  })
})
