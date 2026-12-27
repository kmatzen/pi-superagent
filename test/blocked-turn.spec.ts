import { spawn, type ChildProcess } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRouterExtension, type PiLike, type RegisteredTool } from '../src/pi/extension.ts'
import type { RouterConfig, SdkSurface } from '../src/pi/router.ts'
import type { GithubApi, IssueComment, IssueState } from '../src/pi/source-github.ts'
import { SqliteRepositories } from '../src/pi/store.ts'
import { ageOf, networkChildrenOf, stalledNetworkChild, type NetworkChild } from '../src/pi/worker-stall.ts'

// agent-inbox#1688: a worker's own `ssh` to a GPU pod lived 3 h 32 m after its command answered, and the router's only word about it was Overdue.

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'stall-')); dirs.push(d); return d }
const live: Array<{ stop(): void }> = []
const children: ChildProcess[] = []
afterEach(() => { for (const c of children.splice(0)) { try { c.kill('SIGKILL') } catch { /* gone */ } } })
afterEach(() => { for (const r of live.splice(0)) r.stop() })
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 15))
const until = async (ok: () => boolean, ms = 15000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 25))
}
const untilOk = async (ok: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 25))) if (ok()) return true
  return ok()
}

interface FakePi extends PiLike { tools: Map<string, RegisteredTool>; sent: string[] }
function fakePi (): FakePi {
  const tools = new Map<string, RegisteredTool>()
  const sent: string[] = []
  return { tools, sent, registerTool: t => { tools.set(t.name, t) }, sendUserMessage: text => { sent.push(String(text)) }, on: () => () => {} }
}

interface Spy { prompts: string[]; report: ((args: Record<string, unknown>) => unknown) | undefined; disposed: boolean;
  events: Array<(event: { type: string; effects?: boolean; reasoning?: string }) => void> }

/** Every knob is settable, including the child the probe answers with: a rule that fired with no child would break the ladder for every session. */
function fixture (options: { workerQuietMinutes?: number; workerLeaseMinutes?: number; workerDeadlineHours?: number;
  workerDeadlineRepeatMinutes?: number; workerStallMinutes?: number; workerStallReportMinutes?: number } = {},
networkChildOf?: () => NetworkChild | undefined) {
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
  const addComment = (n: string, author: string, body: string, at = '2026-12-11T09:00:00Z') => {
    if (!feed.issues.some(i => String(i.issue) === n)) feed.issues.push({
      issue: Number(n), title: 'DO: the thing', author: 'pi-superagent', association: 'OWNER',
      createdAt: '2026-12-10T09:00:00Z', updatedAt: at })
    feed.comments.push({ issue: Number(n), author, association: 'OWNER', at, body })
  }
  const config: RouterConfig = {
    dataDir: dir, worktreeRoot: join(dir, 'work'), self: 'pi-superagent', githubRepo: 'o/r', prepare: 'true',
    bots: new Set(), tickMs: 5, minFreeGb: 0, maxConcurrent: 1,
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
    DefaultResourceLoader: class { async reload () {} },
    getAgentDir: () => dir,
  }
  const running = createRouterExtension(fakePi(), {
    config, sdk, githubApi: api, now: () => new Date().toISOString(), scopesWork: () => false,
    capWorkerGroup: () => true, ...(networkChildOf ? { networkChildOf } : {}),
  })
  live.push(running)
  const accept = () => {
    const evalId = /Assess eval (\S+)/.exec(judge.prompts.at(-1) ?? '')?.[1]
    if (!evalId) return false
    judge.report!({ evalId, kind: 'accept', reason: 'the operator asked', title: 'Ship it', scope: 'the named change', acknowledgement: 'on it' })
    return true
  }
  const receipts = (n: string) => feed.posts.filter(p => String(p.issue) === n).map(p => p.body).join('\n')
  const said = (n: string, phrase: string) => feed.posts.filter(p => String(p.issue) === n && p.body.includes(phrase)).length
  const trail = () => readFileSync(join(dir, 'engine.log'), 'utf8')
  const report = (n: string) => {
    const store = new SqliteRepositories(join(dir, 'tickets.db'))
    try {
      return store.tickets.open().find(t => t.channels.some(c => c.thread === `#${n}`))?.assignments.at(-1)?.report
    } finally { store.close() }
  }
  return { dir, feed, addComment, running, workers, judge, accept, receipts, said, trail, report }
}

async function hung (f: ReturnType<typeof fixture>) {
  f.addComment('111', 'octocat', 'the only ask')
  await f.running.tick(); await settle(); expect(f.accept()).toBe(true)
  await until(() => f.workers.length === 1)
  return f
}

const SSH_3H30M = (): NetworkChild => ({ pid: 1786453, comm: 'ssh', command: 'ssh gpu-remote-0 …', ageSeconds: 12600 })
const KNOBS = { workerQuietMinutes: 0.005, workerLeaseMinutes: 0.02, workerDeadlineHours: 0.001,
  workerDeadlineRepeatMinutes: 0.02, workerStallMinutes: 0.005, workerStallReportMinutes: 0.02 }

describe('a turn blocked on a network child (agent-inbox#1688)', () => {
  it('names the child and its age on the thread, files a blocked report, and never says Overdue', async () => {
    const f = fixture(KNOBS, SSH_3H30M)
    await hung(f)
    await until(() => f.receipts('111').includes('Blocked:'))
    const said = f.receipts('111')
    expect(said).toContain('`ssh gpu-remote-0 …`')
    expect(said, 'the age the worker has been stuck, in the words a person reads').toContain('3 h 30 m')
    expect(said, 'and that the command on the far side is not the casualty').toContain('the command it launched runs on')
    expect(said, 'the ladder keeps its promise: it speaks and kills nothing').toContain('Nothing is stopped')
    expect(f.said('111', 'Overdue:'), 'the reading this rule exists to replace').toBe(0)
    expect(f.report('111')?.state, 'the state a person sees on the panel').toBe('blocked')
    expect(f.report('111')?.summary).toContain('ssh gpu-remote-0')
    expect(f.trail()).toMatch(/worker\.stalled/)
    expect(f.workers[0]!.disposed, 'and nothing was killed').toBe(false)
  }, 30000)

  it('repeats on its own window, not on the beat, while the same child is still there', async () => {
    const f = fixture(KNOBS, SSH_3H30M)
    await hung(f)
    await until(() => f.said('111', 'Blocked:') >= 2)
    const before = f.said('111', 'Blocked:')
    await f.running.tick(); await settle()
    expect(f.said('111', 'Blocked:'), 'one report per window, not one per tick').toBeLessThanOrEqual(before + 1)
  }, 30000)

  it('speaks for a leased run, which is the case the deadline had to be made to see', async () => {
    const f = fixture(KNOBS, SSH_3H30M)
    await hung(f)
    await until(() => f.receipts('111').includes('Blocked:'))
    await until(() => f.trail().includes('worker.leased'))
    expect(f.receipts('111'), 'the lease still frees the lane, and the blocked line names what is stuck').toContain('Leased:')
    expect(f.receipts('111')).toContain('Blocked:')
    expect(f.said('111', 'Overdue:')).toBe(0)
  }, 30000)

  it('leaves the Quiet/Leased/Overdue ladder firing for a session with no network child, which is work', async () => {
    const f = fixture(KNOBS, () => undefined)
    await hung(f)
    await until(() => f.said('111', 'Overdue:') >= 2)
    expect(f.receipts('111')).toContain('Quiet:')
    expect(f.receipts('111')).toContain('Leased:')
    expect(f.receipts('111')).toContain('without finishing')
    expect(f.receipts('111'), 'a session with nothing hung gets no Blocked line').not.toContain('Blocked:')
    expect(f.trail()).not.toMatch(/worker\.stalled/)
  }, 30000)

  it('stands down when the rule is turned off, and the deadline speaks as it did', async () => {
    const f = fixture({ ...KNOBS, workerStallMinutes: 0 }, SSH_3H30M)
    await hung(f)
    await until(() => f.said('111', 'Overdue:') >= 1)
    expect(f.said('111', 'Blocked:')).toBe(0)
    expect(f.trail()).not.toMatch(/worker\.stalled/)
  }, 30000)
})

describe('the probe that reads the tree', () => {
  it('names the oldest network child at least this old, and no other process', () => {
    const procs = [
      { pid: 10, comm: 'bash', command: 'bash -c ssh gpu-remote-0 tail -f log', ageSeconds: 12700, startTicks: 1000 },
      { pid: 11, comm: 'ssh', command: 'ssh -n -o ConnectTimeout=15 gpu-remote-0 tail -f chain.log', ageSeconds: 12600, startTicks: 1100 },
      { pid: 12, comm: 'ssh', command: 'ssh gpu-remote-1 nvidia-smi', ageSeconds: 60, startTicks: 13100 },
      { pid: 13, comm: 'cc1plus', command: 'cc1plus -o kernel.o kernel.cu', ageSeconds: 12800, startTicks: 900 },
    ]
    const hit = stalledNetworkChild(procs, 3600)
    expect(hit?.comm).toBe('ssh')
    expect(hit?.pid, 'the oldest hit is the hang; the 60 s one is a poll that has not come back').toBe(11)
    expect(hit?.command, 'the verb and the host, not the whole command line').toBe('ssh gpu-remote-0 …')
    expect(hit?.ageSeconds).toBe(12600)
    expect(stalledNetworkChild(procs, 12650), 'a compiler at work is not a connection').toBeUndefined()
    expect(stalledNetworkChild([], 0), 'a tree with no child is a working session').toBeUndefined()
  })

  it('says an age the way a board comment carries it', () => {
    expect(ageOf(9)).toBe('9 s')
    expect(ageOf(90)).toBe('2 m')
    expect(ageOf(47 * 60)).toBe('47 m')
    expect(ageOf(3.5 * 3600)).toBe('3 h 30 m')
  })

  const linux = process.platform === 'linux'
  it.skipIf(!linux)('reads a real child that produces no output, and skips one that is not a connection', async (ctx) => {
    // Temp dir and checkout were both tried: the CI box's procfs shows an empty cmdline for a spawned child (2026-12-11).
    const root = join(process.cwd(), 'node_modules', '.cache', 'worker-stall-tests')
    mkdirSync(root, { recursive: true })
    const dir = mkdtempSync(join(root, 'exec-')); dirs.push(dir)
    // `/proc/<pid>/comm` is the executable's own name, so the fake ssh is a copy of sleep (which keeps its mode), not a symlink.
    cpSync('/bin/sleep', join(dir, 'ssh'))
    cpSync('/bin/sleep', join(dir, 'sleepy'))
    const failures: string[] = []
    const stuck = spawn(join(dir, 'ssh'), ['60'], { stdio: 'ignore' })
    const busy = spawn(join(dir, 'sleepy'), ['60'], { stdio: 'ignore' })
    stuck.on('error', e => failures.push(String(e.message)))
    children.push(stuck, busy)
    const shown = await untilOk(() => {
      try { return readFileSync(join('/proc', String(stuck.pid), 'cmdline'), 'utf8').includes('60') } catch { return false }
    })
    // procfs answers no command line for a spawned child in a sandboxed runner: comm reads `ssh`, cmdline reads empty.
    if (!shown) ctx.skip(`this runner's procfs gave no cmdline for a spawned child (spawn errors: ${failures.join(' ') || 'none'})`)
    const pids = [stuck.pid, busy.pid].filter((p): p is number => p !== undefined)
    const hit = networkChildrenOf(pids, 0)
    expect(hit?.comm).toBe('ssh')
    expect(hit?.command, 'the command line is what names the host it is pointed at').toContain('60')
    expect(hit?.ageSeconds, 'age is uptime minus starttime, so a child born now is a few seconds old').toBeLessThan(60)
    expect(networkChildrenOf(pids.slice(1), 0), 'a sleep is not a connection').toBeUndefined()
  }, 20000)
})
