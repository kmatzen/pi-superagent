import { afterAll, describe, expect, it, vi } from 'vitest'
import { PiExecutor, type WorkerEvent, type WorkerSession } from '../src/pi/executor.ts'
import type { Reporter } from '../src/pi/report-tool.ts'
import type { Assignment, Ticket, TicketInput } from '../src/core/index.ts'

class FakeSession implements WorkerSession {
  prompts: Array<{ text: string; mode: string }> = []
  events: WorkerEvent[] = []
  aborted = 0
  disposed = 0
  report!: Reporter
  private listeners: Array<(e: WorkerEvent) => void> = []
  constructor(readonly sessionId: string) {}
  prompt(text: string, mode: 'steer' | 'followUp'): string { this.prompts.push({ text, mode }); return `p${this.prompts.length}` }
  subscribe(l: (e: WorkerEvent) => void): () => void {
    this.listeners.push(l)
    return () => { this.listeners = this.listeners.filter(x => x !== l) }
  }
  emit(e: WorkerEvent): void { for (const l of this.listeners) l(e) }
  abort(): void { this.aborted++ }
  dispose(): void { this.disposed++ }
}

interface Call { fn: string; args: unknown[] }

function fixture(extra: { maxConcurrent?: number; slotPollMs?: number; launchBlocked?: () => boolean; follow?: (t: Ticket, urls: readonly string[]) => readonly string[];
                          reportDropped?: (fields: Record<string, unknown>) => void;
                          stillWanted?: (t: Ticket, a: Assignment) => Ticket | undefined;
                          priorityOf?: (t: Ticket) => boolean;
                          laneWon?: (t: Ticket, a: Assignment, lane: 'priority' | 'queue') => void } = {},
                 fail: { launch?: string; report?: string } = {},
                 launcher?: (input: { ticket: Ticket; report: Reporter }) => WorkerSession | Promise<WorkerSession>) {
  const calls: Call[] = []
  const sessions: FakeSession[] = []
  const engine = {
    assignmentStarted: (t: string, a: string) => calls.push({ fn: 'assignmentStarted', args: [t, a] }),
    inputsDelivered: (t: string, a: string, ids: string[]) => calls.push({ fn: 'inputsDelivered', args: [t, a, ids] }),
    inputsRead: (t: string, ids: string[]) => calls.push({ fn: 'inputsRead', args: [t, ids] }),
    deliveryFailed: (t: string, a: string, e: string) => calls.push({ fn: 'deliveryFailed', args: [t, a, e] }),
    report: (t: string, r: unknown) => {
      if (fail.report === t) throw new Error('ticketEnded')
      calls.push({ fn: 'report', args: [t, r] })
    },
  }
  const executor = new PiExecutor(engine as never, {
    launch: (input) => launcher ? launcher({ ticket: input.ticket, report: input.report }) : (() => {
      if (fail.launch === input.ticket.id) throw new Error('prepare command failed')
      const s = new FakeSession(`s${sessions.length}`)
      s.report = input.report as never
      sessions.push(s)
      return s
    })(),
  }, {
    worktreeFor: () => '/wt',
    briefFor: t => `brief for ${t.id}`,
    renderInput: i => (i.kind === 'text' ? i.text : i.kind === 'trigger' ? `trigger:${i.triggerId}` : `[${i.kind}]`),
    reported: (t, a, origin, r) => calls.push({ fn: 'reported', args: [t.id, a, origin, r] }),
    reportDropped: fields => calls.push({ fn: 'reportDropped', args: [fields] }),
    ...extra,
    ...extra.follow ? { follow: (t: Ticket, urls: readonly string[]) => { calls.push({ fn: 'follow', args: [t.id, urls] }); return extra.follow!(t, urls) } } : {},
  })
  const calls_of = (fn: string) => calls.filter(c => c.fn === fn)
  return { executor, calls, sessions, calls_of }
}

/** A ticket whose end carries `outcome`, as the domain writes it just before it stops the worker. */
const ended = (outcome: string, base: Ticket = ticket()): Ticket =>
  ({ ...base, ended: { at: 'now', by: 'executor', outcome } } as Ticket)

const input = (id: string, kind: 'text' | 'trigger', extra: Record<string, unknown> = {}): TicketInput =>
  ({ id, kind, ...(kind === 'text' ? { text: `input ${id}` } : { triggerId: id, at: '2026-09-23T00:00:00Z' }), ...extra }) as TicketInput

const ticket = (over: Partial<Ticket> = {}): Ticket =>
  ({ id: 'T1', undelivered: [], inputs: [], ...over } as unknown as Ticket)
const assignment = (id = 'A1', report?: { state: string; summary: string }): Assignment =>
  ({ id, ticketId: 'T1', state: 'pending', ...(report ? { report: { ...report, at: '2026-11-10T00:00:00Z' } } : {}) }) as unknown as Assignment

describe('PiExecutor', () => {
  describe('the slot lease', async () => {
    const silentFor = async (minutes: number) => {
      const f = fixture()
      f.executor.start(ticket(), assignment())
      await f.executor.idle()
      const at = Date.parse(f.executor.workers()[0]!.lastEventAt) + minutes * 60_000
      vi.useFakeTimers(); vi.setSystemTime(at)
      return f
    }
    afterAll(() => vi.useRealTimers())

    it('gives a silent run\'s slot back to the lane and keeps its session', async () => {
      const f = await silentFor(20)
      expect(f.executor.running).toBe(1)
      expect(f.executor.lease(20).map(w => w.ticketId)).toEqual(['T1'])
      expect(f.executor.running).toBe(0)
      expect(f.sessions[0]!.disposed).toBe(0)
      expect(f.sessions[0]!.aborted).toBe(0)
    })

    it('reads a report filed after the lease, which is what releasing loses', async () => {
      const f = await silentFor(20)
      f.executor.lease(20)
      f.sessions[0]!.report('ready', 'done while leased')
      expect(f.calls_of('reported').map(c => c.args[2])).toEqual(['worker'])
    })

    it('lets the worker take its slot back on its next event', async () => {
      const f = await silentFor(20)
      f.executor.lease(20)
      vi.setSystemTime(Date.now() + 1000)
      f.sessions[0]!.emit({ type: 'turn', effects: true } as never)
      expect(f.executor.running).toBe(1)
      expect(f.executor.workers()[0]!.leasedSeconds).toBe(0)
    })

    it('keeps a leased run out of the parked release, which is the 2026-11-11 loss', async () => {
      const f = await silentFor(20)
      f.executor.lease(20)
      expect(f.executor.idleParked(20).map(w => w.ticketId), 'the tick right after the lease, when its clock still reads 0').toEqual([])
      vi.setSystemTime(Date.now() + 21 * 60_000)
      expect(f.executor.idleParked(20).map(w => w.ticketId)).toEqual([])
      expect(f.sessions[0]!.disposed).toBe(0)
    })

    it('lets a woken run take its slot back past the cap, which is the cost the lease accepts', async () => {
      const f = fixture({ maxConcurrent: 1, slotPollMs: 5 })
      f.executor.start(ticket({ id: 'T1' }), assignment('A1'))
      await f.executor.idle()
      vi.useFakeTimers()
      vi.setSystemTime(Date.parse(f.executor.workers()[0]!.lastEventAt) + 20 * 60_000)
      expect(f.executor.lease(20).map(w => w.ticketId)).toEqual(['T1'])
      // #192: this is the outage the lease was filed for, so pin the queue passing a silent run in the same test.
      f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
      await vi.advanceTimersByTimeAsync(10)
      expect(f.executor.running, 'the freed slot launched the next ask').toBe(1)
      // The gate bounds launches, not a run resuming its own work, so a wake is allowed past the cap.
      f.sessions[0]!.emit({ type: 'turnStarted' })
      expect(f.executor.running, 'the accepted cost: a run resuming its own work is not a launch').toBe(2)
      expect(f.executor.running, 'and it is above the cap, on purpose').toBeGreaterThan(f.executor.capacity)
      expect(f.sessions[1]!.disposed, 'the worker that holds the slot is untouched by the wake').toBe(0)
      expect(f.sessions[0]!.disposed, 'and so is the woken one').toBe(0)
    })

    it('does nothing when the lease is switched off', async () => {
      const f = await silentFor(60)
      expect(f.executor.lease(0)).toEqual([])
      expect(f.executor.running).toBe(1)
    })

    // pi-superagent#234: the lease clears `busy` to free the lane, and the deadline rule used to read `busy` as "on a
    // run", so a run in exactly that state — hung, silent, off the lane — was invisible to it for 15 hours.
    it('keeps the deadline rule able to see the run it leased, and still frees the lane slot', async () => {
      const f = fixture({ maxConcurrent: 1, slotPollMs: 5 })
      f.executor.start(ticket({ id: 'T1' }), assignment('A1'))
      await f.executor.idle()
      vi.useFakeTimers()
      vi.setSystemTime(Date.parse(f.executor.workers()[0]!.lastEventAt) + 20 * 60_000)
      expect(f.executor.lease(20).map(w => w.ticketId)).toEqual(['T1'])
      expect(f.executor.overdue(0).map(w => w.ticketId), 'the run the lease took off the lane is still past its deadline').toEqual(['T1'])
      f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
      await vi.advanceTimersByTimeAsync(10)
      expect(f.executor.running, 'the slot the lease freed launched the queued ask').toBe(1)
      expect(f.sessions[1]!.disposed, 'and its worker is live').toBe(0)
      expect(f.sessions[0]!.disposed, 'while the leased worker keeps its session, deadline report and all').toBe(0)
    })

    it('repeats the deadline on its window, not on the beat, and never for a parked worker', async () => {
      const f = fixture()
      f.executor.start(ticket(), assignment())
      await f.executor.idle()
      const at = Date.parse(f.executor.workers()[0]!.lastEventAt)
      vi.useFakeTimers()
      vi.setSystemTime(at)
      expect(f.executor.overdue(0, 60).map(w => w.deadlineReports)).toEqual([1])
      vi.setSystemTime(at + 30 * 60_000)
      expect(f.executor.overdue(0, 60), 'half a window later is not a second report').toEqual([])
      vi.setSystemTime(at + 61 * 60_000)
      expect(f.executor.overdue(0, 60).map(w => w.deadlineReports), 'past the window the same run speaks again').toEqual([2])
      f.sessions[0]!.emit({ type: 'settled' })
      expect(f.executor.overdue(0, 0), 'a parked worker is idle by design, however often you ask').toEqual([])
    })
  })
  it('names the running worker so the operator can find it, and counts its events', async () => {
    const f = fixture()
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    f.sessions[0]!.emit({ type: 'turnStarted' })
    const [w] = f.executor.workers()
    expect(w).toMatchObject({ ticketId: 'T1', sessionId: 's0', workspace: '/wt', events: 1 })
    expect(w!.quietSeconds).toBeLessThan(5)
  })

  it('at the cap a queued launch waits without starving the event loop, and starts when a slot frees', async () => {
    const f = fixture({ maxConcurrent: 1, slotPollMs: 5 })
    f.executor.start(ticket({ id: 'T1' }), assignment('A1'))
    await f.executor.idle()
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    // Never resolves if the wait spins on microtasks: that is the 100% CPU wedge.
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(f.sessions).toHaveLength(1)
    f.executor.stop(ticket({ id: 'T1' }), assignment('A1'), 'done')
    await f.executor.idle()
    expect(f.sessions).toHaveLength(2)
  })

  it('a priority:high launch wins the free slot ahead of the queued work that arrived first', async () => {
    // inbox#660: the operator labels an ask urgent and it takes the next slot; age is the tie-break, not the rule.
    const lanes: string[] = []
    const f = fixture({ maxConcurrent: 1, slotPollMs: 5, priorityOf: t => t.id === 'T3',
                        laneWon: (t, _a, lane) => lanes.push(`${t.id}:${lane}`) })
    f.executor.start(ticket({ id: 'T1' }), assignment('A1'))
    await f.executor.idle()
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    f.executor.start(ticket({ id: 'T3' }), assignment('A3'))
    f.executor.stop(ticket({ id: 'T1' }), assignment('A1'), 'done')
    // `idle()` waits for the whole queue, and the queue is behind a running worker: watch the starts instead.
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(f.calls_of('assignmentStarted').map(c => c.args[1])).toEqual(['A1', 'A3'])
    f.executor.stop(ticket({ id: 'T3' }), assignment('A3'), 'done')
    await f.executor.idle()
    expect(f.calls_of('assignmentStarted').map(c => c.args[1])).toEqual(['A1', 'A3', 'A2'])
    expect(lanes).toEqual(['T1:queue', 'T3:priority', 'T2:queue'])
  })

  it('one priority launch per tick: the second labelled thread waits behind the plain queue', async () => {
    const f = fixture({ maxConcurrent: 1, slotPollMs: 5, priorityOf: t => t.id === 'T2' || t.id === 'T3' })
    f.executor.start(ticket({ id: 'T1' }), assignment('A1'))
    await f.executor.idle()
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    f.executor.start(ticket({ id: 'T3' }), assignment('A3'))
    f.executor.start(ticket({ id: 'T4' }), assignment('A4'))
    f.executor.stop(ticket({ id: 'T1' }), assignment('A1'), 'done')
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(f.calls_of('assignmentStarted').map(c => c.args[1])).toEqual(['A1', 'A2'])
    f.executor.stop(ticket({ id: 'T2' }), assignment('A2'), 'done')
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(f.calls_of('assignmentStarted').map(c => c.args[1]), 'the lane is spent, so T4 goes first').toEqual(['A1', 'A2', 'A4'])
    f.executor.stop(ticket({ id: 'T4' }), assignment('A4'), 'done')
    await f.executor.idle()
    // T2 took the lane; the lane's budget is spent, so the queue keeps its order and T3 waits its turn.
    expect(f.calls_of('assignmentStarted').map(c => c.args[1])).toEqual(['A1', 'A2', 'A4', 'A3'])
  })

  it('the priority lane ranks the queue and never opens a slot', async () => {
    const f = fixture({ maxConcurrent: 1, slotPollMs: 5, priorityOf: () => true })
    f.executor.start(ticket({ id: 'T1' }), assignment('A1'))
    await f.executor.idle()
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(f.sessions).toHaveLength(1)
    expect(f.executor.running).toBe(1)
  })

  it('a nearly full disk holds new launches, leaves running workers alone, and the queue starts once it clears', async () => {
    // 2026-11-18: the box reached 0 bytes with 8 workers running and 68 queued; every launch is a clone plus an install.
    let full = false
    const f = fixture({ maxConcurrent: 4, slotPollMs: 5, launchBlocked: () => full })
    f.executor.start(ticket({ id: 'T1' }), assignment('A1'))
    await f.executor.idle()
    full = true
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(f.sessions, 'a free slot does not open the gate while the disk is full').toHaveLength(1)
    expect(f.sessions[0]!.disposed, 'the running worker is not touched').toBe(0)
    full = false
    await f.executor.idle()
    expect(f.sessions).toHaveLength(2)
  })

  it('a ticket is launched once, however often the loop asks while it waits or runs', async () => {
    const f = fixture({ maxConcurrent: 1, slotPollMs: 5 })
    f.executor.start(ticket({ id: 'T1' }), assignment('A1'))
    await f.executor.idle()
    for (let pass = 0; pass < 3; pass++) f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    f.executor.start(ticket({ id: 'T1' }), assignment('A1'))
    f.executor.stop(ticket({ id: 'T1' }), assignment('A1'), 'done')
    await f.executor.idle()
    expect(f.sessions.map(s => s.sessionId)).toEqual(['s0', 's1'])
  })

  it('a launch whose assignment ended while it waited for a slot starts nobody', async () => {
    // 2026-11-11: such a worker opened two pull requests, and the engine refused every report it made about them.
    const over = new Set<string>()
    const f = fixture({ maxConcurrent: 1, slotPollMs: 5, stillWanted: (t, a) => (over.has(a.id) ? undefined : t) })
    f.executor.start(ticket({ id: 'T1' }), assignment('A1'))
    await f.executor.idle()
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    over.add('A2')
    f.executor.stop(ticket({ id: 'T1' }), assignment('A1'), 'done')
    await f.executor.idle()
    expect(f.sessions.map(s => s.sessionId), 'the slot freed, and the ended assignment got no worker').toEqual(['s0'])
    expect(f.calls_of('assignmentStarted').map(c => c.args[1])).toEqual(['A1'])
  })

  it('a ticket that ends while its worker boots gets no brief, and its fresh worker is let go', async () => {
    // 2026-11-12: an issue closed one second into a launch; the stop found no worker yet, and the worker then ran on.
    let checks = 0
    const f = fixture({ stillWanted: t => (++checks === 1 ? t : undefined) })
    f.executor.start(ticket(), assignment('A1'))
    await f.executor.idle()
    expect(f.sessions, 'wanted when its slot opened, so it booted').toHaveLength(1)
    expect(f.sessions[0]!.prompts, 'no brief: nothing to work on').toEqual([])
    expect(f.sessions[0]!.disposed, 'let go at once').toBe(1)
    expect(f.calls_of('assignmentStarted')).toEqual([])
    expect(f.executor.running + f.executor.parked, 'holding no slot').toBe(0)
  })

  it('a delayed stop for a crashed assignment leaves its replacement running', async () => {
    const f = fixture()
    f.executor.start(ticket(), assignment('replacement'))
    await f.executor.idle()
    f.executor.stop(ticket(), assignment('crashed'), 'retried')
    expect(f.executor.running).toBe(1)
    expect(f.sessions[0]!.aborted).toBe(0)
  })

  it('a router that goes away lets go of its workers without stopping them', async () => {
    const f = fixture()
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    f.executor.detach()
    expect(f.executor.running).toBe(0)
    expect(f.sessions[0]!.aborted + f.sessions[0]!.disposed, 'the worker keeps running for the next router').toBe(0)
    f.sessions[0]!.emit({ type: 'failed', error: 'late' })
    expect(f.calls_of('report'), 'and this router no longer acts on it').toEqual([])
  })

  it('a report the worker filed while no router ran is read when it is adopted, not dropped', () => {
    // 2026-11-13: subscribing read the worker's file before the worker was registered, and its waiting report was dropped.
    const f = fixture()
    const session = new FakeSession('kept')
    session.subscribe = () => { session.report('waiting', 'filed while the router was down'); return () => {} }
    f.executor.adopt(ticket(), assignment(), report => { session.report = report as never; return session })
    expect(f.calls_of('reportDropped'), 'nothing dropped').toEqual([])
    expect(f.calls_of('report').map(c => (c.args[1] as { summary: string }).summary)).toEqual(['filed while the router was down'])
  })

  it('adopts a running worker without prompting its brief again', () => {
    const f = fixture()
    const session = new FakeSession('kept')
    f.executor.adopt(ticket(), assignment(), report => { session.report = report as never; return session })
    expect(session.prompts).toEqual([])
    session.report('ready', 'done after the restart')
    expect(f.calls_of('report')).toHaveLength(1)
  })

  it('an adopted worker sits idle until it speaks, so an idle pane costs no worker slot', () => {
    const f = fixture({ maxConcurrent: 1 })
    const session = new FakeSession('kept')
    f.executor.adopt(ticket(), assignment(), report => { session.report = report as never; return session })
    expect(f.executor.running, 'the pane waits at its prompt: the router restarted mid-nothing').toBe(0)
    expect(f.executor.quiet(0), 'and a silent idle pane is not a worker the operator must be asked about').toEqual([])
    session.emit({ type: 'activity' })
    expect(f.executor.running, 'a pane that speaks has a run in flight, turnStarted or not').toBe(1)
    session.emit({ type: 'settled' })
    expect(f.executor.running).toBe(0)
  })

  it('adoption takes a slot: two survivors and one slot adopt one worker, and the refused one is never attached', () => {
    // #811: the cap guarded the launch path only, so a restart adopted every survivor a crash left behind.
    const f = fixture({ maxConcurrent: 1 })
    const attached: string[] = []
    const kept = new FakeSession('kept')
    expect(f.executor.adopt(ticket({ id: 'T1' }), assignment('A1'), report => {
      attached.push('T1'); kept.report = report as never; return kept
    })).toBe('adopted')
    expect(f.executor.adopt(ticket({ id: 'T2' }), assignment('A2'), report => {
      attached.push('T2'); return new FakeSession('refused')
    }), 'the second survivor is outside the cap').toBe('no-slot')
    expect(attached, 'a refused survivor is never attached: no reader, no tab watcher').toEqual(['T1'])
    kept.emit({ type: 'activity' })
    expect(f.executor.running, 'at most `max` running, the invariant the launch gate keeps').toBeLessThanOrEqual(f.executor.capacity)
    expect(f.executor.workers().map(w => w.ticketId), 'and at most `max` workers on the box').toEqual(['T1'])
    expect(f.executor.adopt(ticket({ id: 'T1' }), assignment('A1'), () => new FakeSession('dup')), 'a ticket already live is not a second worker').toBe('busy')
  })

  it('a survivor refused for want of a slot starts as a fresh worker when one frees', async () => {
    const f = fixture({ maxConcurrent: 1, slotPollMs: 5 })
    const kept = new FakeSession('kept')
    expect(f.executor.adopt(ticket({ id: 'T1' }), assignment('A1'), report => { kept.report = report as never; return kept })).toBe('adopted')
    expect(f.executor.adopt(ticket({ id: 'T2' }), assignment('A2'), () => new FakeSession('refused'))).toBe('no-slot')
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    f.executor.release(ticket({ id: 'T1' }))
    kept.emit({ type: 'settled' })
    await f.executor.idle()
    expect(f.sessions.map(s => s.sessionId), 'the refused ticket is queued, not dropped').toEqual(['s0'])
    expect(f.executor.running).toBe(1)
  })

  it('a launch whose slot an adoption took binds no worker, stops the session it made, and names the cause', async () => {
    const made: FakeSession[] = []
    let finishLaunch: (s: FakeSession) => void = () => {}
    const f = fixture({ maxConcurrent: 1 }, {}, ({ report }) => new Promise<WorkerSession>(resolve => {
      finishLaunch = s => { s.report = report as never; made.push(s); resolve(s) }
    }))
    f.executor.start(ticket({ id: 'T1' }), assignment('A1'))
    await new Promise(resolve => setTimeout(resolve, 5))
    const kept = new FakeSession('adopted')
    expect(f.executor.adopt(ticket({ id: 'T2' }), assignment('A2'), report => { kept.report = report as never; return kept })).toBe('adopted')
    kept.emit({ type: 'activity' })
    finishLaunch(new FakeSession('too-late'))
    await f.executor.idle()
    expect(made.map(s => s.sessionId), 'the session the launcher made is stopped, not bound').toEqual(['too-late'])
    expect(made[0]!.aborted, 'a worker nobody watches is the failure this cap exists to stop').toBe(1)
    expect(made[0]!.disposed).toBe(1)
    expect(f.executor.workers().map(w => w.ticketId), 'the adoption holds the slot').toEqual(['T2'])
    expect(f.executor.running, 'running never passes the cap, on either path').toBeLessThanOrEqual(f.executor.capacity)
    expect(f.calls_of('report').map(c => (c.args[1] as { summary: string }).summary), 'the ticket reads as a refused launch').toEqual([
      'could not start a worker: all 1 worker slots are live',
    ])
  })

  it('input to an idle worker enters at once, and input to a running worker waits its turn', () => {
    const f = fixture()
    const session = new FakeSession('kept')
    f.executor.adopt(ticket(), assignment(), report => { session.report = report as never; return session })
    f.executor.deliver(ticket({ inputs: [input('i1', 'text')], undelivered: ['i1'] }), assignment())
    expect(session.prompts, 'an idle session queues a mode-tagged message and never starts it').toEqual([{ text: 'input i1', mode: 'steer' }])
    session.emit({ type: 'activity' })
    f.executor.deliver(ticket({ inputs: [input('i2', 'text')], undelivered: ['i2'] }), assignment())
    expect(session.prompts.at(-1), 'a running worker must not be interrupted mid-step').toEqual({ text: 'input i2', mode: 'followUp' })
  })

  it('a person\'s review steers a running worker at its next step, and a bot\'s still waits its turn', () => {
    // 2026-11-12: workers polling CI ran for an hour, and the operator's review queued behind the whole run.
    const f = fixture()
    const session = new FakeSession('kept')
    f.executor.adopt(ticket(), assignment(), report => { session.report = report as never; return session })
    session.emit({ type: 'activity' })
    f.executor.deliver(ticket({ inputs: [input('i1', 'trigger', { human: true })], undelivered: ['i1'] }), assignment())
    expect(session.prompts.at(-1)?.mode, 'a person is heard at the next tool boundary').toBe('steer')
    f.executor.deliver(ticket({ inputs: [input('i2', 'trigger')], undelivered: ['i2'] }), assignment())
    expect(session.prompts.at(-1)?.mode, 'CI and bots still wait for the run to end').toBe('followUp')
  })

  it('a delivery a running worker took mid-run is read then, since no run start comes to say so', () => {
    // 2026-11-12: a steered review stayed unread, so the ready report's release handed it to a fresh worker.
    const f = fixture()
    const session = new FakeSession('kept')
    f.executor.adopt(ticket(), assignment(), report => { session.report = report as never; return session })
    session.emit({ type: 'activity' })
    f.executor.deliver(ticket({ inputs: [input('i1', 'trigger', { human: true })], undelivered: ['i1'] }), assignment())
    f.executor.deliver(ticket({ inputs: [input('i2', 'trigger')], undelivered: ['i2'] }), assignment())
    session.emit({ type: 'inputRead', name: 'p9' })
    expect(f.calls_of('inputsRead'), 'a delivery this worker never got reads nothing').toEqual([])
    session.emit({ type: 'inputRead', name: 'p1' })
    expect(f.calls_of('inputsRead').map(c => c.args)).toEqual([['T1', ['i1']]])
    session.emit({ type: 'turnStarted' })
    expect(f.calls_of('inputsRead').map(c => c.args), 'a run start reads what still waits, once').toEqual([['T1', ['i1']], ['T1', ['i2']]])
  })

  it('a busy worker is not quiet, and a quiet stretch is reported once', async () => {
    const f = fixture()
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    expect(f.executor.quiet(0).map(w => w.sessionId)).toEqual(['s0'])
    expect(f.executor.quiet(0), 'the loop asks every pass; the operator is asked once').toEqual([])
    f.sessions[0]!.emit({ type: 'activity' })
    expect(f.executor.workers()[0]!.events).toBe(1)
    expect(f.executor.quiet(1), 'a tool call a moment ago is a working worker').toEqual([])
    expect(f.executor.quiet(0).map(w => w.sessionId), 'activity ends the stretch; the next one is reported').toEqual(['s0'])
  })

  it('a worker past its deadline is asked about once, and a settled worker is never late', async () => {
    const f = fixture()
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    expect(f.executor.overdue(6), 'six hours have not passed').toEqual([])
    expect(f.executor.overdue(0).map(w => w.sessionId)).toEqual(['s0'])
    expect(f.executor.overdue(0), 'the deadline asks the operator once per window, not on every tick').toEqual([])
    f.sessions[0]!.emit({ type: 'settled' })
    expect(f.executor.overdue(0), 'a parked worker is idle by design, not overdue').toEqual([])
  })

  it('a worker with no events at all is quiet, which is a state the ticket can see', async () => {
    const f = fixture()
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    expect(f.executor.quiet(0).map(w => w.sessionId)).toEqual(['s0'])
    expect(f.executor.quiet(60)).toEqual([])
  })

  it('starts a session, announces it, and prompts the brief', async () => {
    const f = fixture()
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    expect(f.calls_of('assignmentStarted')).toEqual([{ fn: 'assignmentStarted', args: ['T1', 'A1'] }])
    expect(f.sessions[0]!.prompts.map(p => p.text)).toEqual(['brief for T1'])
  })

  it('delivers visible inputs and marks them read when a turn takes them', async () => {
    const f = fixture()
    const t = ticket({ inputs: [input('i1', 'text'), input('i2', 'trigger', { context: true })], undelivered: ['i1', 'i2'] })
    f.executor.start(t, assignment())
    await f.executor.idle()
    f.executor.deliver(t, assignment())
    const batch = f.sessions[0]!.prompts.slice(1).map(p => p.text)
    // One message for the batch: pi steers the session with the first prompt and queues the rest, so a review
    // that arrived as several comments got answered one comment at a time with the rest invisible.
    expect(batch.length, 'the batch arrives as one message').toBe(1)
    expect(batch[0]).toContain('input i1')
    expect(batch[0]).toContain('trigger:i2')
    expect(f.calls_of('inputsDelivered')[0]!.args).toEqual(['T1', 'A1', ['i1', 'i2']])
    expect(f.calls_of('inputsRead')).toEqual([])
    f.sessions[0]!.emit({ type: 'turnStarted' })
    expect(f.calls_of('inputsRead')[0]!.args).toEqual(['T1', ['i1', 'i2']])
  })

  it('fails a delivery with no live session, in the engine, not in a log line', () => {
    const f = fixture()
    f.executor.deliver(ticket({ inputs: [input('i1', 'text')], undelivered: ['i1'] }), assignment())
    expect(f.calls_of('deliveryFailed').length).toBe(1)
  })

  it('writes the worker report through the engine, with the question attached', async () => {
    const f = fixture()
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    f.sessions[0]!.report('blocked', 'needs the merge window', 'Ship tonight on the green build?')
    expect(f.calls_of('report')[0]!.args).toEqual(['T1', { state: 'blocked', summary: 'needs the merge window', question: 'Ship tonight on the green build?' }])
  })

  it('binds the pull requests a report names before the engine reads it, and tells the receipt which it follows', async () => {
    const f = fixture({ follow: (_t, urls) => urls.filter(u => u.includes('/pull/')) })
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    const before = f.calls.length
    f.sessions[0]!.report('ready', 'opened the fix', null, 'worker', ['https://github.com/o/r/pull/9', '#9'])
    expect(f.calls.slice(before).map(c => c.fn), 'bound first: a ready report on an unbound ticket completes it').toEqual(['follow', 'report', 'reported'])
    expect(f.calls_of('follow')[0]!.args).toEqual(['T1', ['https://github.com/o/r/pull/9', '#9']])
    expect(f.calls_of('report')[0]!.args[1]).toEqual({ state: 'ready', summary: 'opened the fix', question: null })
    expect(f.calls_of('reported')[0]!.args[3]).toMatchObject({ pullRequests: ['https://github.com/o/r/pull/9'] })
  })

  it('drops a late report from a session that outlived its assignment', async () => {
    const f = fixture()
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    const s = f.sessions[0]!
    f.executor.stop(ended('stopped'), assignment(), 'a person stopped it')
    s.report('ready', 'finished after the ticket closed')
    expect(f.calls_of('report')).toEqual([])
    expect([s.aborted, s.disposed]).toEqual([1, 1])
  })

  it('a ticket that ended because its worker finished does not cut that worker off mid-sentence', async () => {
    // Escape is a cancellation: pi aborts the run and puts anything queued for it back in the human's input box.
    // A worker that just reported ready is finishing its own turn, and the messages waiting for it are its next work.
    const f = fixture()
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    const done = ticket({ assignments: [{ id: 'A1', report: { state: 'ready', summary: 'merged the fix', at: 'now' } } as unknown as Assignment] })
    f.executor.stop(done, done.assignments[0]!, 'ready')
    expect(f.sessions[0]!.aborted, 'no Escape: the run ends by itself').toBe(0)
    expect(f.sessions[0]!.disposed, 'its session is still released').toBe(1)
  })

  it('a pull request merging does not cut off a worker whose report call is still in flight', async () => {
    // Measured 2026-11-07T02:33:07Z: a watched pull request merged, ending the ticket, and the
    // Escape that stop() sent killed the worker's ticket_report mid-call, so its result never landed.
    // A merged pull request is finished work, the same class as a ready report, and the report call in
    // flight has not been recorded yet, so the ready report alone cannot prove it.
    const f = fixture()
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    expect(f.sessions[0]!.aborted, 'no Escape: the work merged, so nothing is being cancelled').toBe(0)
    f.executor.stop(ended('merged'), assignment(), 'pull request merged')
    expect(f.sessions[0]!.aborted).toBe(0)
    expect(f.sessions[0]!.disposed, 'its session is still released').toBe(1)
  })

  it('a ticket dropped with nothing to do does not cut off a worker mid-turn', async () => {
    const f = fixture()
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    f.executor.stop(ended('dropped'), assignment(), 'no work requested')
    expect(f.sessions[0]!.aborted).toBe(0)
  })

  it('a ticket cancelled while its worker works does cut that worker off', async () => {
    const f = fixture()
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    const running = ticket({ assignments: [{ id: 'A1', report: { state: 'progress', summary: 'halfway', at: 'now' } } as unknown as Assignment] })
    f.executor.stop(ended('stopped', running), running.assignments[0]!, 'a person stopped it')
    expect(f.sessions[0]!.aborted).toBe(1)
  })

  it('tells the deployment who ended each run: the worker, a run with no report, a crash, a failed launch', async () => {
    const f = fixture({}, { launch: 'T2' })
    f.executor.start(ticket(), assignment())
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    await f.executor.idle()
    const s = f.sessions[0]!
    s.report('blocked', 'needs the merge window', 'Ship tonight?')
    s.report('failed', 'the worker finished its run without calling ticket_report', null, 'silent')
    s.emit({ type: 'failed', error: 'its pi left' })
    expect(f.calls_of('reported').map(c => c.args.slice(0, 3))).toEqual([
      ['T2', 'A2', 'launch'], ['T1', 'A1', 'worker'], ['T1', 'A1', 'silent'], ['T1', 'A1', 'crash'],
    ])
    expect(f.calls_of('reported')[0]!.args[3]).toMatchObject({ state: 'failed', summary: /could not start a worker: prepare command failed/ })
  })

  it('a crash after the worker reported ready keeps the finished state, so the router does not relaunch a shipped run', async () => {
    const f = fixture({})
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    const s = f.sessions[0]!
    s.report('ready', 'the pull request is open for review', null)
    s.emit({ type: 'failed', error: 'its pane closed' })
    const crash = f.calls_of('reported').at(-1)!
    expect(crash.args.slice(0, 3)).toEqual(['T1', 'A1', 'crash'])
    expect(crash.args[3]).toMatchObject({ state: 'ready', summary: /the worker crashed: its pane closed/ })
  })

  it('an adopted worker keeps the report already on the record through a crash, so a restart does not erase it', async () => {
    const f = fixture()
    let emit: ((e: { type: string; error?: string }) => void) | undefined
    const s = { sessionId: 'adopted', workspace: '/w/1', prompt: async () => {}, abort: () => {}, dispose: () => {},
      emit: (e: { type: string; error?: string }) => emit?.(e),
      subscribe: (l: (e: { type: string; error?: string }) => void) => { emit = l; return () => {} } }
    f.executor.adopt(ticket(), assignment('A1', { state: 'ready', summary: 'the pull request is open' }), () => s as never)
    await f.executor.idle()
    s.emit({ type: 'failed', error: 'its pane closed after the restart' })
    const crash = f.calls_of('reported').at(-1)!
    expect(crash.args.slice(0, 3)).toEqual(['T1', 'A1', 'crash'])
    expect(crash.args[3]).toMatchObject({ state: 'ready' })
  })

  it('a failed launch on a ticket that ended meanwhile does not stall every launch after it', async () => {
    const f = fixture({}, { launch: 'T1', report: 'T1' })
    f.executor.start(ticket(), assignment())
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    await f.executor.idle()
    expect(f.sessions, 'T2 still gets its worker').toHaveLength(1)
    expect(f.calls_of('reported'), 'a report the engine refused is not announced').toEqual([])
  })

  it('a report landing after its worker was freed is said out loud, not swallowed', async () => {
    // Measured 2026-11-09 on the operator's board spike #255: its worker reported at 08:59:23Z, the ticket
    // released the worker, a queued copy of the same mandate surfaced in the still-open tab at ~09:01Z, and the
    // worker's second `ticket_report` answered `reported` while the issue gained no comment. Three later runs of
    // that ticket re-proved a two-day-old merge starting from that receipt. Silence is what cost the sessions.
    const f = fixture()
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    const s = f.sessions[0]!
    expect(s.report('ready', 'the merge landed')).toBe('recorded')
    f.executor.release(ticket())
    expect(s.report('ready', 'the merge landed, again'), 'the pane is told the truth').toBe('dropped')
    expect(f.calls_of('report').length, 'the second report filed nothing').toBe(1)
    expect(f.calls_of('reportDropped').map(c => c.args[0])).toEqual([
      { ticket: 'T1', origin: 'worker', state: 'ready', reason: 'the ticket has no live worker', summary: 'the merge landed, again' },
    ])
  })

  it('a report from a worker the domain replaced is said out loud', async () => {
    const f = fixture()
    f.executor.start(ticket(), assignment('A1'))
    f.executor.start(ticket(), assignment('A2'))
    await f.executor.idle()
    expect(f.sessions).toHaveLength(2)
    expect(f.sessions[0]!.report('ready', 'my run is the one it replaced')).toBe('dropped')
    expect(f.calls_of('reportDropped')[0]!.args[0]).toMatchObject({ ticket: 'T1', assignment: 'A2', reason: 'its worker was replaced' })
    expect(f.calls_of('report'), 'a replaced worker files no ticket write').toEqual([])
  })

  it('a report the engine refuses is said out loud, and still throws', async () => {
    const f = fixture({}, { report: 'T1' })
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    expect(() => f.sessions[0]!.report('ready', 'done')).toThrow('ticketEnded')
    expect(f.calls_of('reportDropped')[0]!.args[0])
      .toMatchObject({ ticket: 'T1', assignment: 'A1', origin: 'worker', reason: 'the engine refused it: ticketEnded' })
    expect(f.calls_of('reported'), 'a refused report announces nothing').toEqual([])
  })

  it('a worker between runs frees its slot for the queue, and takes it back when a new run starts', async () => {
    const f = fixture({ maxConcurrent: 1, slotPollMs: 5 })
    f.executor.start(ticket(), assignment())
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    for (let i = 0; i < 100 && f.sessions.length < 1; i++) await new Promise(resolve => setTimeout(resolve, 5))
    f.sessions[0]!.emit({ type: 'settled' })
    await f.executor.idle()
    expect(f.sessions, 'the queued ticket got the parked worker\'s slot').toHaveLength(2)
    expect([f.executor.running, f.executor.parked]).toEqual([1, 1])
    expect(f.executor.workers().find(w => w.ticketId === 'T1')?.busy).toBe(false)
    f.sessions[0]!.emit({ type: 'turnStarted' })
    expect([f.executor.running, f.executor.parked], 'a follow-up puts it back on a run').toEqual([2, 0])
  })

  it('the quiet flag is for workers on a run: a parked worker is quiet by design', async () => {
    const f = fixture()
    f.executor.start(ticket(), assignment())
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    await f.executor.idle()
    f.sessions[0]!.emit({ type: 'settled' })
    expect(f.executor.quiet(0).map(w => w.ticketId)).toEqual(['T2'])
  })

  it('a crashed worker frees its slot at once, so a crash does not cost a worker until the next restart', async () => {
    const f = fixture({ maxConcurrent: 1, slotPollMs: 5 })
    f.executor.start(ticket(), assignment())
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    for (let i = 0; i < 100 && f.sessions.length < 1; i++) await new Promise(resolve => setTimeout(resolve, 5))
    f.sessions[0]!.emit({ type: 'failed', error: 'its pi left' })
    await f.executor.idle()
    expect(f.sessions, 'the queued ticket got the freed slot').toHaveLength(2)
    expect(f.executor.workers().map(w => w.ticketId)).toEqual(['T2'])
    expect(f.sessions[0]!.disposed).toBe(1)
  })

  it('reports a session that died mid-run', async () => {
    const f = fixture()
    f.executor.start(ticket(), assignment())
    await f.executor.idle()
    f.sessions[0]!.emit({ type: 'failed', error: 'provider 502' })
    expect(f.calls_of('report')[0]!.args[1]).toMatchObject({ state: 'failed', summary: /provider 502/ })
  })
})

// A production tick that awaits `idle()` awaits the worker slots with it. Measured live 2026-11-09 (#303): the
// router entered 7 ticks in 6.6 h against a 30 s timer, because its last await was this queue and the fleet was
// at its cap. `drain` is the seam that takes the launches without the capacity wait, and says which it got.
describe('draining the launch queue', () => {
  it('returns when its budget is spent, naming the launches still waiting for a slot', async () => {
    const f = fixture({ maxConcurrent: 1, slotPollMs: 5 })
    f.executor.start(ticket({ id: 'T1' }), assignment('A1'))
    expect(await f.executor.drain(50)).toEqual({ settled: true, pending: 0 })
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    expect(f.executor.pendingLaunches, 'the second launch is waiting for the slot T1 holds').toBe(1)
    const began = Date.now()
    expect(await f.executor.drain(30)).toEqual({ settled: false, pending: 1 })
    expect(Date.now() - began, 'the budget is the ceiling, not the slot').toBeLessThan(1_000)
    expect(f.sessions, 'and the launch is queued, not dropped').toHaveLength(1)
    f.executor.stop(ticket({ id: 'T1' }), assignment('A1'), 'done')
    expect(await f.executor.drain(500)).toEqual({ settled: true, pending: 0 })
    expect(f.sessions).toHaveLength(2)
  })

  it('answers at once when the gate is closed: a queue is not a place to wait for a slot', async () => {
    // Measured on the deployed router 2026-11-09, the day after #303 shipped: `drainMs=5001` on 66 of 66 ticks
    // — 47% of all tick time, 5 s of every 30 s — against `running=8 cap=8`. The bounded wait had become the
    // steady cost of a fleet at its cap, and the shape that made the loop enterable hourly in #303 is a
    // tick that outgrows the interval, so the residue of it is the same bug on a shorter leash.
    const f = fixture({ maxConcurrent: 1, slotPollMs: 5 })
    f.executor.start(ticket({ id: 'T1' }), assignment('A1'))
    expect(await f.executor.drain(500)).toEqual({ settled: true, pending: 0 })
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    const began = Date.now()
    expect(await f.executor.drain(5_000)).toEqual({ settled: false, pending: 1 })
    expect(Date.now() - began, 'no capacity: the answer is immediate, not the budget').toBeLessThan(250)
    expect(f.executor.pendingLaunches, 'the launch is still queued, and counted').toBe(1)
  })

  it('starts the launch it gave up on: the gate opens on its own timer, with nobody waiting', async () => {
    // The reason the early answer costs nothing: the launch is already enqueued and the gate re-reads capacity
    // on `slotPollMs`, so a caller that stops watching starts no launch later. A slot frees, T2 runs.
    const f = fixture({ maxConcurrent: 1, slotPollMs: 5 })
    f.executor.start(ticket({ id: 'T1' }), assignment('A1'))
    expect(await f.executor.drain(500)).toEqual({ settled: true, pending: 0 })
    f.executor.start(ticket({ id: 'T2' }), assignment('A2'))
    expect(await f.executor.drain(5_000)).toMatchObject({ settled: false, pending: 1 })
    f.executor.stop(ticket({ id: 'T1' }), assignment('A1'), 'done')
    for (let i = 0; i < 200 && f.executor.pendingLaunches > 0; i++) await new Promise(r => setTimeout(r, 10))
    expect(f.executor.pendingLaunches, 'the queue drained itself').toBe(0)
    expect(f.sessions.map(s => s.sessionId), 'the launch abandoned by the drain ran anyway').toEqual(['s0', 's1'])
  })

  it('a launch that throws still leaves the queue drained, not parked', async () => {
    const f = fixture({}, { launch: 'T1' })
    f.executor.start(ticket(), assignment())
    expect(await f.executor.drain(500)).toEqual({ settled: true, pending: 0 })
    expect(f.calls_of('reported')[0]!.args[3], 'the failure is filed as a launch report').toMatchObject({ state: 'failed' })
  })

  it('counts every launch exactly once, so a queue with a failure in it reads its true size', async () => {
    // The count is what the tick reports as `launchPending`, and what its drain waits on: a launch counted
    // twice on the way out would tell the pass the queue was empty while a ticket still waited on a slot.
    const f = fixture({ maxConcurrent: 2 }, { launch: 'T2' })
    for (const id of ['T1', 'T2', 'T3']) f.executor.start(ticket({ id }), assignment(`A${id}`))
    expect(await f.executor.drain(500)).toEqual({ settled: true, pending: 0 })
    expect(f.sessions.map(s => s.sessionId), 'the failure does not stop the launch behind it').toEqual(['s0', 's1'])
    expect(f.calls_of('reported').map(c => (c.args[3] as { state: string }).state), 'one failure filed').toEqual(['failed'])
  })
})
