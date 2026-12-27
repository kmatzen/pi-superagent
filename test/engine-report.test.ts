// agent-inbox#2029: a report on a ticket that ended meanwhile is a typed rejection ({admitted:false, reason:'ticket_ended'}), not the throw that killed the router (crashes.json:6-7, 2026-11-11).
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Engine, MemoryRepositories, latestAssignment, runningAssignment } from '../src/core/index.ts'
import type { Assessor, Candidate, EngineOptions, Executor, OutboundMessage, Policy, ReportResult, Repositories, Ticket, Trigger } from '../src/core/index.ts'
import { HerdrWorkers, type WorkerRecord } from '../src/pi/herdr-workers.ts'
import { PiExecutor, type WorkerEvent, type WorkerSession } from '../src/pi/executor.ts'
import type { Reporter } from '../src/pi/report-tool.ts'
import type { AgentInfo, Herdr } from '../src/pi/herdr.ts'
import { openLog } from '../src/pi/log.ts'

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'engreport-')); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const until = async (ok: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 10))
}

// The crash killed the process, so witness at the process level: a value assertion alone misses a detached throw on the pump's timer.
function watchUncaught(): { count: () => number; off: () => void } {
  let count = 0
  const on = () => { count++ }
  process.on('uncaughtException', on)
  return { count: () => count, off: () => process.off('uncaughtException', on) }
}

const member = { source: 'chat', id: 'alice' }
function trigger(id: string, thread: string): Trigger {
  return { id, source: 'chat', threads: [{ source: 'chat', id: thread }], actor: member, human: true,
    at: `2026-09-23T00:00:${id.padStart(2, '0')}Z`, text: `message ${id}`,
    channel: { source: 'chat', thread, address: { message: id } }, meta: {} }
}

function harness(repo: Repositories = new MemoryRepositories()) {
  const requests: Candidate[] = []
  const assessor: Assessor = { request: candidate => { requests.push(candidate) }, release: () => {} }
  const launches: Array<[Ticket, string]> = []
  const executor: Executor = { start: (ticket, assignment) => { launches.push([ticket, assignment.id]) }, deliver: () => {}, stop: () => {} }
  const policy: Policy = {
    version: 'v1', paused: false, evalTimeoutMs: 60_000,
    gate: trigger => trigger.human ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } } : { admissible: false, reason: 'not human' },
    revalidate: () => true, admitsInferred: () => false,
  }
  const scope: EngineOptions['scope'] = { scope: () => ({ listened: true, observed: false }) }
  const outbox: OutboundMessage[] = []
  const queued: EngineOptions['outbox'] = { send: message => { outbox.push(message) }, status: () => undefined, withdraw: () => {} }
  let clock = 0
  const engine = new Engine({ repo, scope, policy: () => policy, assessor, executor, outbox: queued,
    now: () => new Date(Date.UTC(2026, 8, 23, 0, 0, ++clock)).toISOString() })
  const open = (thread: string): string => {
    engine.receive(trigger(thread === 't1' ? '1' : '2', thread))
    for (let guard = 0; guard < 10 && !requests.length; guard++) engine.evaluateDue()
    const candidate = requests.pop()!
    const decision = engine.decide(candidate.triggers[0]!.id,
      { evalId: candidate.evalId, kind: 'accept', title: 'Fix', scope: 'small', reason: 'requested', acknowledgement: 'ok' })
    for (;;) { const next = launches.shift(); if (!next) break; engine.assignmentStarted(next[0].id, next[1]) }
    return decision.ticketId!
  }
  return { repo, engine, open }
}

const admitted = (result: ReportResult): Ticket | undefined => ('admitted' in result ? undefined : result)

describe('Engine.report on an ended ticket is a typed rejection (agent-inbox#2029)', () => {
  it('active -> ended -> report resolves to {admitted:false, reason:ticket_ended} with no throw and no uncaughtException', () => {
    const uncaught = watchUncaught()
    const h = harness()
    const ticketId = h.open('t1')
    h.engine.stopTicket(ticketId, 'a person stopped it while the worker was finishing')
    let result: ReportResult | undefined
    expect(() => { result = h.engine.report(ticketId, { state: 'ready', summary: 'done' }) }).not.toThrow()
    expect(result).toEqual({ admitted: false, reason: 'ticket_ended' })
    expect(admitted(result!), 'the refused report wrote nothing to the ticket').toBeUndefined()
    const stored = h.repo.tickets.get(ticketId)!
    expect(stored.ended?.reason).toBe('a person stopped it while the worker was finishing')
    expect(latestAssignment(stored)?.report, 'the refused report left no report on the assignment').toBeUndefined()
    expect(uncaught.count(), 'no exception escaped to the process').toBe(0)
    uncaught.off()
  })

  it('the late second report after a ready completed the ticket is refused the same way', () => {
    // The production shape of the crash: a worker re-reports after its first report ended the ticket.
    const uncaught = watchUncaught()
    const h = harness()
    const ticketId = h.open('t1')
    expect(admitted(h.engine.report(ticketId, { state: 'ready', summary: 'the work landed' })), 'the first report lands').toBeDefined()
    const late = h.engine.report(ticketId, { state: 'ready', summary: 'the work landed, again' })
    expect(late).toEqual({ admitted: false, reason: 'ticket_ended' })
    const stored = h.repo.tickets.get(ticketId)!
    expect(stored.ended?.outcome, 'the ticket keeps the end its first report earned').toBe('completed')
    expect(uncaught.count()).toBe(0)
    uncaught.off()
  })
})

describe('the ticket ends between status validation and mutation', () => {
  // The crash is a race: the hook ends the ticket at the moment report() writes, the window a validate-then-mutate guard leaves open.
  function racyHarness(actor: (ticket: Ticket) => void) {
    const base = new MemoryRepositories()
    const repo: Repositories = {
      atomic: work => base.atomic(work),
      triggers: base.triggers, threads: base.threads, decisions: base.decisions, edges: base.edges,
      tickets: {
        ...base.tickets,
        saveIfLive: ticket => { actor(ticket); return base.tickets.saveIfLive(ticket) },
      },
    }
    return harness(repo)
  }

  it('the end wins the window: typed rejection, the mutation never lands, no uncaughtException', () => {
    const uncaught = watchUncaught()
    let armed = true
    const h = racyHarness(ticket => {
      if (armed && ticket.id === target) { armed = false; h.engine.stopTicket(target, 'a person stopped it mid-report') }
    })
    const target = h.open('t1')
    let result: ReportResult | undefined
    expect(() => { result = h.engine.report(target, { state: 'progress', summary: 'worked a bit' }) }).not.toThrow()
    expect(result).toEqual({ admitted: false, reason: 'ticket_ended' })
    const stored = h.repo.tickets.get(target)!
    expect(stored.ended?.reason, 'the end that landed mid-report is not overwritten').toBe('a person stopped it mid-report')
    expect(latestAssignment(stored)?.report, 'the refused report left no mutation behind').toBeUndefined()
    expect(uncaught.count()).toBe(0)
    uncaught.off()
  })
})

describe('the herdr pump replays the recorded crash (crashes.json:6-7, 2026-11-11)', () => {
  const workersDirs: string[] = []
  afterAll(() => { for (const d of workersDirs) rmSync(d, { recursive: true, force: true }) })

  function memoryHerdr() {
    const agents = new Map<string, AgentInfo>()
    const herdr: Herdr = {
      workspaces: async () => [{ workspace_id: 'w1', label: 'superagent' }],
      workspaceCreate: async () => ({ workspaceId: 'w2', tabId: 'w2:t1', paneId: 'w2:p1' }),
      tabCreate: async () => ({ tabId: 'w1:t1', paneId: 'w1:p1' }),
      tabRename: async () => {},
      tabClose: async () => {},
      paneRun: async () => {},
      agentStart: async () => { throw new Error('the pump test attaches existing workers') },
      agentGet: async name => agents.get(name),
      tabList: async () => [],
      agentSendKeys: async () => {},
      agentPrompt: async () => {},
      paneRead: async () => '',
    }
    return { herdr, agents }
  }

  class FakeSession implements WorkerSession {
    prompts: Array<{ text: string; mode: string }> = []
    disposed = 0
    private listeners: Array<(e: WorkerEvent) => void> = []
    constructor(readonly sessionId: string, readonly workspace: string) {}
    prompt(text: string, mode: 'steer' | 'followUp'): string { this.prompts.push({ text, mode }); return 'p1' }
    subscribe(l: (e: WorkerEvent) => void): () => void { this.listeners.push(l); return () => { this.listeners = this.listeners.filter(x => x !== l) } }
    abort(): void {}
    dispose(): void { this.disposed++ }
  }

  // The end as the crash saw it: written outside this process's levers, so the live worker stays bound and the pump's report reaches Engine.report.
  function endDirectly(repo: Repositories, id: string, reason: string): void {
    const t = repo.tickets.get(id)!
    repo.tickets.save({ ...t, ended: { at: new Date().toISOString(), by: 'human', outcome: 'stopped', reason } })
  }

  function executorFor(engine: Engine): { executor: PiExecutor; drops: Array<Record<string, unknown>> } {
    const drops: Array<Record<string, unknown>> = []
    const executor = new PiExecutor(engine, { launch: () => { throw new Error('the pump test adopts existing workers') } }, {
      worktreeFor: () => '/wt', briefFor: () => 'brief', renderInput: () => '',
      reportDropped: fields => { drops.push(fields) },
    })
    return { executor, drops }
  }

  // The production chain for one worker: the Executor's own Reporter bound to its live run, handed to the pump.
  function pumpWorker(workers: HerdrWorkers, agents: Map<string, AgentInfo>, executor: PiExecutor, repo: Repositories, dir: string, ticketId: string, outcomes: string[]) {
    mkdirSync(dir, { recursive: true })
    const agent = `sa-replay-${ticketId.slice(0, 4)}`
    agents.set(agent, { name: agent, pane_id: 'w1:p1', agent: 'pi', agent_status: 'idle' })
    const record: WorkerRecord = { ticketId, sessionId: `s-${ticketId}`, agent, paneId: 'w1:p1', tabId: 'w1:t1', workspace: '/w', dir,
      startedAt: new Date().toISOString() }
    let reporter: Reporter | undefined
    const adopted = executor.adopt(repo.tickets.get(ticketId)!, runningAssignment(repo.tickets.get(ticketId)!)!, report => {
      reporter = report
      return new FakeSession(record.sessionId, '/w')
    })
    expect(adopted).toBe('adopted')
    const session = workers.attach(record, (state, summary, question, origin, prs, wake, notes, branch) => {
      const outcome = reporter!(state, summary, question, origin, prs, wake, notes, branch)
      outcomes.push(outcome === 'dropped' ? 'dropped' : 'recorded')
      return outcome
    })
    session.subscribe(() => {})
    return (line: { state: string; summary: string }) => appendFileSync(join(dir, 'reports.jsonl'),
      JSON.stringify({ v: 1, question: null, origin: 'worker', ...line }) + '\n')
  }

  it('a report line on a ticket that ended in the meantime is answered admissible, and the pump lives to take the next one', async () => {
    const uncaught = watchUncaught()
    const dir = tmp()
    const m = memoryHerdr()
    const workers = new HerdrWorkers({ herdr: m.herdr, stateDir: dir, log: openLog(dir), pollMs: 10, livenessMs: 60_000, lingerMs: 10 })
    const h = harness()
    const ended = h.open('t1')
    const live = h.open('t2')
    const { executor, drops } = executorFor(h.engine)
    const outcomes: string[] = []
    const report = pumpWorker(workers, m.agents, executor, h.repo, join(dir, 'w-1'), ended, outcomes)
    // The recorded sequence: the line is written, the ticket ends meanwhile, the pump reads it.
    report({ state: 'ready', summary: 'done' })
    endDirectly(h.repo, ended, 'a person stopped it between the report line and the pump')
    await until(() => outcomes.length === 1, 3000)
    expect(outcomes, 'the pump got an admissible answer, not a throw, for the crash line').toEqual(['dropped'])
    expect(drops.map(d => d.reason), 'the refusal names itself').toEqual(['the engine refused it: ticket_ended'])
    expect(latestAssignment(h.repo.tickets.get(ended)!)?.report, 'the refused report wrote nothing').toBeUndefined()
    expect(uncaught.count(), 'the recorded crash sequence raised no uncaughtException').toBe(0)
    expect(readFileSync(join(dir, 'engine.log'), 'utf8'), 'the pump says the refusal out loud').toContain('worker.report_refused')
    // No process exit: the pump serves on after the crash line — the next worker's report lands.
    const outcomes2: string[] = []
    const report2 = pumpWorker(workers, m.agents, executor, h.repo, join(dir, 'w-2'), live, outcomes2)
    report2({ state: 'progress', summary: 'still working' })
    await until(() => latestAssignment(h.repo.tickets.get(live)!)?.report !== undefined, 3000)
    expect(outcomes2).toEqual(['recorded'])
    expect(uncaught.count()).toBe(0)
    uncaught.off()
  })

  it('a ticket ending at the pump report write — the concurrency the crash actually is — is refused with no uncaughtException', async () => {
    const uncaught = watchUncaught()
    const dir = tmp()
    const m = memoryHerdr()
    const workers = new HerdrWorkers({ herdr: m.herdr, stateDir: dir, log: openLog(dir), pollMs: 10, livenessMs: 60_000, lingerMs: 10 })
    const base = new MemoryRepositories()
    let ended = ''
    const repo: Repositories = {
      atomic: work => base.atomic(work),
      triggers: base.triggers, threads: base.threads, decisions: base.decisions, edges: base.edges,
      tickets: {
        ...base.tickets,
        saveIfLive: ticket => {
          // The end lands mid-write, after the validation above has passed.
          if (ticket.id === ended) endDirectly(base, ended, 'a person stopped it at the write')
          return base.tickets.saveIfLive(ticket)
        },
      },
    }
    const h = harness(repo)
    ended = h.open('t1')
    const { executor, drops } = executorFor(h.engine)
    const outcomes: string[] = []
    const report = pumpWorker(workers, m.agents, executor, base, join(dir, 'w-1'), ended, outcomes)
    report({ state: 'ready', summary: 'done' })
    await until(() => outcomes.length === 1, 3000)
    expect(outcomes, 'the mid-write end is a typed rejection the pump can answer, not a throw').toEqual(['dropped'])
    expect(drops.map(d => d.reason)).toEqual(['the engine refused it: ticket_ended'])
    const stored = base.tickets.get(ended)!
    expect(stored.ended?.reason).toBe('a person stopped it at the write')
    expect(latestAssignment(stored)?.report, 'the refused report left no mutation behind').toBeUndefined()
    expect(uncaught.count(), 'no uncaughtException — the crash of 2026-11-11 does not replay').toBe(0)
    uncaught.off()
  })
})
