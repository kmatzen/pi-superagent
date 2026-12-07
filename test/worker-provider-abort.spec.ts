import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { MAX_SELF_NUDGES, PROVIDER_ABORT_RESUMES, SILENT_NUDGE_FILE, workerRole, type WorkerPi } from '../src/pi/worker-role.ts'

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'wpa-')); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const lines = (file: string) => existsSync(file)
  ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>)
  : []
const until = async (ok: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 10))
}

function fakePi() {
  const handlers = new Map<string, Array<(event?: unknown) => unknown>>()
  const tools: Array<{ name: string; execute: (id: string, args: Record<string, unknown>) => unknown }> = []
  const sent: string[] = []
  const pi: WorkerPi = {
    registerTool: tool => { tools.push(tool) },
    on: (event, handler) => { handlers.set(event, [...(handlers.get(event) ?? []), handler]) },
    sendUserMessage: text => { sent.push(String(text)) },
  }
  const emit = (event: string, payload?: unknown) => (handlers.get(event) ?? []).map(h => h(payload))
  let dir = tmp()
  const f = {
    pi, tools, sent, emit,
    abortTurn: () => {
      f.emit('agent_start')
      f.emit('message_end', { message: { role: 'assistant', stopReason: 'aborted', content: [], errorMessage: 'Operation aborted' } })
      f.emit('agent_settled', { aborted: false })
    },
    cancelTurn: () => { f.emit('agent_start'); f.emit('agent_settled', { aborted: true }) },
    silentTurn: () => { f.emit('agent_start'); f.emit('agent_settled', { aborted: false }) },
    effectTurn: () => {
      f.emit('agent_start')
      f.emit('tool_call', { toolName: 'write', input: { path: 'x.ts', content: 'x' } })
      f.emit('agent_settled', { aborted: false })
    },
    report: (args: Record<string, unknown>) => {
      f.emit('agent_start')
      f.tools.find(t => t.name === 'ticket_report')!.execute('c1', args)
      f.emit('agent_settled', { aborted: false })
    },
    types: () => lines(join(dir, 'events.jsonl')).filter(e => e.type !== 'turn').map(e => e.type),
    events: () => lines(join(dir, 'events.jsonl')),
    reports: () => lines(join(dir, 'reports.jsonl')),
    nudged: () => existsSync(join(dir, 'inbox', SILENT_NUDGE_FILE)),
  }
  const start = (env: Record<string, string> = {}, pollMs = 1000) =>
    workerRole(f.pi, { PI_SUPERAGENT_ROLE: 'worker', PI_SUPERAGENT_WORKER_DIR: dir, ...env }, pollMs)
  return { f, dir: () => dir, start }
}

describe('the worker resume for a provider-cut model call (agent-inbox#1534)', () => {
  it('resumes the run instead of nudging it, and files nothing', async () => {
    const w = fakePi()
    w.start()
    w.f.abortTurn()

    expect(w.f.sent, 'the worker never got the turn it would have answered with').toHaveLength(1)
    expect(w.f.sent[0]).toMatch(/cut short by the provider/)
    expect(w.f.nudged(), 'a nudge asks a worker for a report its provider never let it write').toBe(false)
    expect(w.f.reports(), 'no failure is filed over a ticket nobody touched').toEqual([])
    expect(w.f.types()).toContain('providerAborted')
    await until(() => w.f.types().includes('settled'))
  })

  it('spends a bounded number of resumes, then hands the outage to the watchdog', () => {
    const w = fakePi()
    w.start()
    for (let i = 0; i < PROVIDER_ABORT_RESUMES; i++) w.f.abortTurn()
    expect(w.f.sent).toHaveLength(PROVIDER_ABORT_RESUMES)

    w.f.abortTurn()
    expect(w.f.sent, 'a dead endpoint must not cycle a worker forever').toHaveLength(PROVIDER_ABORT_RESUMES)
    expect(w.f.types()).toContain('providerAbortedExhausted')
    expect(w.f.nudged()).toBe(true)
    expect(w.f.reports()).toEqual([])
  })

  it('refills the budget once the worker is back to work', () => {
    const w = fakePi()
    w.start()
    for (let i = 0; i < PROVIDER_ABORT_RESUMES; i++) w.f.abortTurn()
    w.f.abortTurn()
    expect(w.f.sent).toHaveLength(PROVIDER_ABORT_RESUMES)

    w.f.effectTurn()
    w.f.abortTurn()
    expect(w.f.sent, 'a blip an hour later is a fresh blip').toHaveLength(PROVIDER_ABORT_RESUMES + 1)
  })

  it('does not resume a run a person cancelled in the tab', () => {
    const w = fakePi()
    w.start()
    w.f.cancelTurn()

    expect(w.f.sent, 'resuming over someone pressing Esc talks over a human').toEqual([])
    expect(w.f.nudged(), 'a cancelled turn is the ordinary silence the watchdog already knows').toBe(true)
    expect(w.f.reports()).toEqual([])
  })

  it('does not resume a session the router already freed', () => {
    const w = fakePi()
    w.start()
    w.f.report({ state: 'ready', summary: 'merged, all checks green', pullRequests: ['https://github.com/o/r/pull/1'] })
    w.f.abortTurn()

    expect(w.f.sent, 'a hand-over session reads nothing it sends').toEqual([])
    expect(w.f.types()).toContain('silentAfterHandover')
    expect(w.f.reports()).toMatchObject([{ state: 'ready' }])
  })

  it('nudges the forgotten call as it did before, with no abort in sight', () => {
    const w = fakePi()
    w.start()
    w.f.silentTurn()

    expect(w.f.sent).toEqual([])
    expect(w.f.nudged()).toBe(true)
    expect(w.f.types()).toContain('selfNudge')
    for (let i = 0; i < MAX_SELF_NUDGES; i++) w.f.silentTurn()
    expect(w.f.reports()).toMatchObject([{ state: 'failed', origin: 'silent' }])
  })
})
