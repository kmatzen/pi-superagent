import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRouterExtension, type PiLike, type RegisteredTool } from '../src/pi/extension.ts'
import type { RouterConfig, SdkSurface } from '../src/pi/router.ts'
import type { GithubApi, IssueComment, IssueState } from '../src/pi/source-github.ts'

// pi-superagent#234: a worker hung inside one tool call for 15 hours. The lease took its slot at 20 minutes, every
// later watchdog rule requires `busy`, and the one report it did make reached the panel and posted no comment. These
// run the router's own tick over the repository's fakes and walk every rule a silent worker passes through, in order:
// quiet, lease, deadline, idle-parked, spinning — with the lease's lane slot proved in the same breath.

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'pi-234-')); dirs.push(d); return d }
const live: Array<{ stop(): void }> = []
afterEach(() => { for (const r of live.splice(0)) r.stop() })
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 15))
const until = async (ok: () => boolean, ms = 15000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 25))
}

interface FakePi extends PiLike { tools: Map<string, RegisteredTool>; sent: string[] }
function fakePi(): FakePi {
  const tools = new Map<string, RegisteredTool>()
  const sent: string[] = []
  return {
    tools, sent,
    registerTool: t => { tools.set(t.name, t) },
    sendUserMessage: text => { sent.push(String(text)) },
    on: () => () => {},
  }
}

interface Spy { prompts: string[]; report: ((args: Record<string, unknown>) => unknown) | undefined; disposed: boolean;
  events: Array<(event: { type: string; effects?: boolean; reasoning?: string }) => void> }

/** Every watchdog knob is settable here: a rule this file proves cannot be left on its production default. */
function fixture(options: { maxConcurrent?: number; workerQuietMinutes?: number; workerLeaseMinutes?: number;
                          workerDeadlineHours?: number; workerDeadlineRepeatMinutes?: number;
                          workerIdleParkMinutes?: number; workerSpinTurns?: number } = {}) {
  const dir = tmp()
  const feed: { issues: IssueState[]; comments: IssueComment[]; posts: Array<{ issue: number; body: string }> } =
    { issues: [], comments: [], posts: [] }
  const api: GithubApi = {
    issues: async () => [...feed.issues],
    issueState: async () => 'open',
    comments: async () => [...feed.comments],
    postComment: async (issue, body) => { feed.posts.push({ issue, body }) },
    closeIssue: async () => {},
    createIssue: async () => 999,
  }
  const addComment = (n: string, author: string, body: string, at = '2026-12-09T09:00:00Z') => {
    if (!feed.issues.some(i => String(i.issue) === n)) feed.issues.push({
      issue: Number(n), title: 'DO: the thing', author: 'pi-superagent', association: 'OWNER',
      createdAt: '2026-12-08T09:00:00Z', updatedAt: at })
    feed.comments.push({ issue: Number(n), author, association: 'OWNER', at, body })
  }
  const config: RouterConfig = {
    dataDir: dir, worktreeRoot: join(dir, 'work'), self: 'pi-superagent', githubRepo: 'o/r', prepare: 'true',
    bots: new Set(), tickMs: 5, minFreeGb: 0,
    ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)),
  }
  const workers: Spy[] = []
  const judge: Spy = { prompts: [], report: undefined, disposed: false, events: [] }
  const sdk: SdkSurface = {
    createAgentSession: async (options) => {
      const tool = (options.customTools as RegisteredTool[])[0]!
      if (tool.name === 'ticket_decide') {
        judge.report = args => tool.execute('judge-1', args as never)
        return { session: { sessionId: 'judge', prompt: async (t: string) => { judge.prompts.push(t) }, subscribe: () => () => {}, abort: () => {}, dispose: () => {} } }
      }
      const spy: Spy = { prompts: [], report: args => tool.execute('call-1', args as never), disposed: false, events: [] }
      workers.push(spy)
      return { session: { sessionId: `w${workers.length}`, prompt: async (t: string) => { spy.prompts.push(t) },
        subscribe: (l: (event: { type: string; effects?: boolean; reasoning?: string }) => void) => { spy.events.push(l); return () => {} },
        abort: () => {}, dispose: () => { spy.disposed = true } } }
    },
    SessionManager: { inMemory: () => ({}) },
    DefaultResourceLoader: class { async reload() {} },
    getAgentDir: () => dir,
  }
  const running = createRouterExtension(fakePi(), { config, sdk, githubApi: api, now: () => new Date().toISOString(),
    scopesWork: () => false, capWorkerGroup: () => true })
  live.push(running)
  const accept = () => {
    const evalId = /Assess eval (\S+)/.exec(judge.prompts.at(-1) ?? '')?.[1]
    if (!evalId) return false
    judge.report!({ evalId, kind: 'accept', reason: 'the operator asked', title: 'Ship it', scope: 'the named change', acknowledgement: 'on it' })
    return true
  }
  const receipts = (n: string) => feed.posts.filter(p => String(p.issue) === n).map(p => p.body).join('\n')
  const said = (n: string, phrase: string) => feed.posts.filter(p => String(p.issue) === n && p.body.includes(phrase)).length
  const emit = (i: number, event: { type: string; effects?: boolean; reasoning?: string }) => { for (const l of workers[i]!.events) l(event) }
  const trail = () => readFileSync(join(dir, 'engine.log'), 'utf8')
  return { dir, feed, addComment, running, workers, judge, accept, receipts, said, emit, trail }
}

/** Two asks, cap 1: worker 0 fills the lane, worker 1 is what a freed slot buys. No event ever comes from worker 0. */
async function hung(f: ReturnType<typeof fixture>) {
  f.addComment('111', 'octocat', 'first ask')
  f.addComment('112', 'octocat', 'second ask', '2026-12-09T09:01:00Z')
  await f.running.tick(); await settle(); expect(f.accept()).toBe(true)
  await f.running.tick(); await settle(); expect(f.accept()).toBe(true)
  await until(() => f.workers.length === 1)
  return f
}

describe('a leased silent worker in front of every watchdog rule (pi-superagent#234)', () => {
  it('reaches the quiet ask, the lease, and the deadline, and each one lands on the thread, not only the panel', async () => {
    const f = fixture({ maxConcurrent: 1, workerQuietMinutes: 0.005, workerLeaseMinutes: 0.02,
      workerDeadlineHours: 0.001, workerDeadlineRepeatMinutes: 0.02 })
    await hung(f)
    expect(f.running.load().running, 'the hung worker fills the one slot').toBe(1)

    // 1. quiet: the first ask a person is meant to see, now on the thread.
    await until(() => f.receipts('111').includes('Quiet:'))
    expect(f.receipts('111')).toContain('sent no event for')
    expect(f.receipts('111'), 'the thread is told what the panel offers').toContain('retry starts a fresh worker on the same workspace')

    // 2. lease: the slot moves, the worker stays, and the move is said where the person reads.
    await until(() => f.receipts('111').includes('Leased:'))
    expect(f.receipts('111')).toContain('went back to the queue')
    await until(() => f.workers.length === 2)
    expect(f.workers[1]!.prompts[0], 'the freed slot went to the queued ask').toContain('#112')
    expect(f.running.load().running, 'the lease still frees exactly one lane slot').toBe(1)
    expect(f.workers[0]!.disposed, 'the leased worker keeps its session, tab and workspace').toBe(false)

    // 3. deadline: the rule the lease used to deafen. The worker emits nothing, so it is a leased worker's only voice.
    await until(() => f.said('111', 'Overdue:') >= 2)
    expect(f.receipts('111'), 'the deadline says what it is').toContain('without finishing')
    expect(f.receipts('111'), 'and that it does not kill').toContain('speaks and never kills')
    expect(f.said('111', 'Overdue:'), 'a second report followed the first').toBeGreaterThanOrEqual(2)
    expect(f.workers[0]!.disposed, 'the deadline spoke and killed nothing').toBe(false)
    expect(f.trail()).toMatch(/worker\.leased/)
    expect(f.trail(), 'and nothing released it: a released worker\'s late report is the 2026-11-11 loss').not.toMatch(/worker\.released/)
  }, 30000)

  it('repeats the deadline report while the worker stays over it, and stops repeating when its slot comes back', async () => {
    const f = fixture({ maxConcurrent: 1, workerLeaseMinutes: 0.02, workerQuietMinutes: 0.005,
      workerDeadlineHours: 0.001, workerDeadlineRepeatMinutes: 0.02 })
    await hung(f)
    await until(() => f.said('111', 'Overdue:') >= 2)
    const before = f.said('111', 'Overdue:')
    // The worker wakes: it takes its slot back, and the report keeps its window — never the beat, which would post 2880 times a day.
    f.emit(0, { type: 'turn', effects: true })
    expect(f.running.load().running, 'a woken run takes its slot back').toBe(1)
    await new Promise(resolve => setTimeout(resolve, 300))
    await f.running.tick(); await settle()
    expect(f.said('111', 'Overdue:'), 'no burst of reports on the beat, only the window\'s own').toBeLessThanOrEqual(before + 1)
  }, 30000)

  it('leaves a leased silent worker out of the parked release, which is the 2026-11-11 loss', async () => {
    const f = fixture({ maxConcurrent: 1, workerLeaseMinutes: 0.02, workerIdleParkMinutes: 0.02, workerQuietMinutes: 0.005 })
    f.addComment('111', 'octocat', 'the only ask')
    await f.running.tick(); await settle(); expect(f.accept()).toBe(true)
    await until(() => f.workers.length === 1)
    await until(() => f.trail().includes('worker.leased'))
    await new Promise(resolve => setTimeout(resolve, 1600))
    await f.running.tick(); await settle()
    expect(f.trail(), 'a leased run is mid-turn, not parked: the park rule is for settled sessions').not.toMatch(/worker\.idle_parked/)
    expect(f.workers[0]!.disposed, 'so nothing disposes it').toBe(false)
    expect(f.receipts('111'), 'and the thread is never told it ran dry').not.toContain('ran dry')
  }, 20000)

  it('is invisible to the swamp guard, which is why the deadline had to be made to see it', async () => {
    const f = fixture({ maxConcurrent: 1, workerLeaseMinutes: 0.02, workerQuietMinutes: 0.005,
      workerDeadlineHours: 0.001, workerDeadlineRepeatMinutes: 0.02, workerSpinTurns: 3 })
    await hung(f)
    await until(() => f.said('111', 'Overdue:') >= 1)
    // A hang emits no turns at all, and the guard counts turns, so its streak never starts: the rule that speaks
    // for a hung worker is the deadline. (The guard stopping a worker that IS emitting effectless turns is
    // proved in idle-spin-armor.spec.ts, and stays true: an event takes the slot back, so `busy` returns with it.)
    expect(f.trail(), 'the spin guard speaks only about a worker on a run').not.toMatch(/worker\.spinning/)
    expect(f.workers[0]!.disposed, 'and it stopped nothing here').toBe(false)
    expect(f.receipts('111')).not.toContain('Stopped the worker')
  }, 30000)
})
