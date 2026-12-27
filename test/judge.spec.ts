import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { openJudge } from '../src/pi/judge.ts'
import { openLog } from '../src/pi/log.ts'
import type { SdkSurface } from '../src/pi/router.ts'

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'pi-judge-')); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

interface FakeSession {
  sessionId: string
  prompts: string[]
  disposed: boolean
  emit: (type: string, extra?: Record<string, unknown>) => void
  [key: string]: unknown
}

/** The turn pi records when a model answer called the decide tool. */
const DECIDED = [{ role: 'assistant', content: [{ type: 'toolCall', name: 'ticket_decide', arguments: {} }] }]
/** The turn pi records when the provider cut the request: no content, a failed `stopReason`, its message. */
const cut = (errorMessage: string) => [{ role: 'assistant', content: [], stopReason: 'error', errorMessage }]

/** A judge session that answers what it is told to: `starts` = prompts that become runs (a number = a session that goes deaf). */
function fakeSdk(over: { starts?: boolean | number; hangs?: boolean; refusesExtensions?: boolean; absorbs?: boolean; slowOpen?: boolean } = {}) {
  const sessions: FakeSession[] = []
  const loaders: Array<Record<string, unknown>> = []
  const runs = typeof over.starts === 'number' ? over.starts : over.starts ? Number.POSITIVE_INFINITY : 0
  // pi's `followUp` joins the turn in flight and starts no run of its own; a fake that always starts one is the fiction behind #1700.
  let streaming = false
  const sdk = {
    createAgentSession: async () => {
      if (over.hangs) return new Promise<{ session: never }>(() => {})
      const listeners: Array<(event: { type: string; messages?: readonly unknown[]; willRetry?: boolean }) => void> = []
      const emit = (type: string, extra: Record<string, unknown> = {}) => {
        if (type === 'agent_start') streaming = true
        if (type === 'agent_end') streaming = false
        for (const l of listeners) l({ type, ...extra })
      }
      const session: FakeSession = {
        sessionId: `judge-${sessions.length + 1}`, prompts: [], disposed: false,
        prompt: async (text: string) => {
          session.prompts.push(text)
          if (over.absorbs && streaming) return
          if (session.prompts.length <= runs) emit('agent_start')
        },
        subscribe: (l: (event: { type: string; messages?: readonly unknown[]; willRetry?: boolean }) => void) => { listeners.push(l); return () => {} },
        abort: () => {},
        dispose: () => { session.disposed = true },
        emit,
      }
      sessions.push(session)
      return { session: session as never }
    },
    SessionManager: { inMemory: () => ({}) },
    // The fake reports pi's own verdict shape: a named path it cannot take is in `errors`, and the session opens anyway.
    DefaultResourceLoader: class {
      private named: string[] = []
      constructor(options: Record<string, unknown>) {
        loaders.push(options)
        this.named = (options.additionalExtensionPaths as string[] | undefined) ?? []
      }
      async reload() { if (over.slowOpen) await new Promise(resolve => setTimeout(resolve, 5)) }
      getExtensions() {
        return over.refusesExtensions
          ? { extensions: [], errors: this.named.map(path => ({ path, error: `Extension path does not exist: ${path}` })) }
          : { extensions: this.named.map(path => ({ path })), errors: [] }
      }
    },
    getAgentDir: () => '/tmp',
  } as unknown as SdkSurface
  return { sdk, sessions, loaders }
}

const settle = () => new Promise<void>(resolve => setTimeout(resolve, 20))
const until = async (ok: () => boolean, ms = 2000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 5))
}
const logOf = (dir: string) => readFileSync(join(dir, 'engine.log'), 'utf8')

describe('the judge readiness probe', () => {
  it('a session that takes a prompt and starts no run fails the probe and is fed nothing more', async () => {
    // The wedge of 2026-11-25 (agent-inbox#1022): 182 prompts, 80 runs. The prompts were accepted, the runs
    // were not coming, and the engine kept feeding the session for 47 minutes because nothing could tell.
    const dir = tmp()
    const { sdk, sessions } = fakeSdk({ starts: false })
    const unready: string[] = []
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 30, onUnready: r => unready.push(r) })
    judge.prompt('Assess eval e1')
    await until(() => unready.length > 0)
    expect(unready, 'no run within the probe window names the reason').toHaveLength(1)
    expect(judge.wedged).toBe(true)
    expect(judge.ready).toBe(false)
    judge.prompt('Assess eval e2')
    judge.prompt('Assess eval e3')
    expect(sessions[0]!.prompts, 'a wedged session is fed nothing more').toEqual(['Assess eval e1'])
    expect(logOf(dir)).toMatch(/judge\.unready session=judge-1 ms=30 prompts=1/)
    expect(logOf(dir)).toMatch(/judge\.prompt_refused session=judge-1/)
  })

  it('a probe window of 0 fires at once and still opens the session: the documented PI_SUPERAGENT_JUDGE_READY_MS=0', async () => {
    // `config.example.env` states "0 fails the probe at once", so 0 bounds the probe and never the open: the
    // lever that takes the judge lane out must not be the value that stops the router booting (#192).
    const dir = tmp()
    const { sdk, sessions } = fakeSdk({ starts: false, slowOpen: true })
    const unready: string[] = []
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 0, onUnready: r => unready.push(r) })
    judge.prompt('Assess eval e1')
    await until(() => unready.length > 0)
    expect(unready, 'the first prompt no run has taken is overdue at once').toHaveLength(1)
    expect(judge.wedged, 'and the lane stops feeding it').toBe(true)
    expect(sessions[0]!.prompts, 'the session opened, so there is a judge to reap and reopen').toEqual(['Assess eval e1'])
    expect(logOf(dir)).toMatch(/judge\.unready session=judge-1 ms=0 prompts=1/)
  })

  it('a session that starts a run passes the probe, and a slow first turn is not a wedge', async () => {
    const dir = tmp()
    const { sdk, sessions } = fakeSdk({ starts: true })
    const unready: string[] = []
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 50, onUnready: r => unready.push(r) })
    judge.prompt('Assess eval e1')
    await settle()
    judge.prompt('Assess eval e2')
    await settle()
    expect(unready, 'a run answers the probe, so the window never fires').toEqual([])
    expect(judge.ready).toBe(true)
    expect(sessions[0]!.prompts).toEqual(['Assess eval e1', 'Assess eval e2'])
    expect(logOf(dir)).toMatch(/judge\.ready session=judge-1/)
  })

  it('a session that goes deaf after its first run fails the same probe, and is fed nothing more', async () => {
    // Measured 2026-11-30 22:18 (#1281): 2 prompts fed, 1 run started, 1 eval delivered with no verdict, at
    // `ready=true, wedged=false` — the probe retired at the first run and never looked again.
    const dir = tmp()
    const { sdk, sessions } = fakeSdk({ starts: 1 })
    const unready: string[] = []
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 40, onUnready: r => unready.push(r) })
    judge.prompt('Assess eval e1')
    await until(() => judge.ready)
    sessions[0]!.emit('agent_end')
    judge.prompt('Assess eval e2')
    await until(() => unready.length > 0)
    expect(unready, 'the run a prompt is owed is the probe, at any age of the session').toHaveLength(1)
    expect(judge.wedged).toBe(true)
    judge.prompt('Assess eval e3')
    expect(sessions[0]!.prompts, 'a deaf session is fed nothing more').toEqual(['Assess eval e1', 'Assess eval e2'])
    expect(logOf(dir)).toMatch(/judge\.unready session=judge-1 ms=40 prompts=2 runs=1/)
  })

  it('a prompt steered into a live turn is not a wedge: it is watched from the end of that turn', async () => {
    // A 59-minute judge turn is measured: watching a prompt that a live turn already holds would reap a busy judge.
    const dir = tmp()
    const { sdk } = fakeSdk({ starts: true })
    const unready: string[] = []
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 30, onUnready: r => unready.push(r) })
    judge.prompt('Assess eval e1')
    await settle()
    judge.prompt('Assess eval e2')
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(unready, 'the session is on a run, so nothing is overdue').toEqual([])
  })

  it('an open that never answers is a failed open, not a judge that owns the process for its life', async () => {
    // `createAgentSession` is an await on the engine's own startup path: unbounded, one hung open parked every
    // eval in a queue nothing drained, which is the shape of the 47-minute stall.
    const dir = tmp()
    const { sdk } = fakeSdk({ hangs: true })
    await expect(openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 25 }))
      .rejects.toThrow(/createAgentSession did not answer in 25 ms/)
  })

  it('dispose ends the probe, so a reaped session cannot report itself wedged afterwards', async () => {
    const dir = tmp()
    const { sdk, sessions } = fakeSdk({ starts: false })
    const unready: string[] = []
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 25, onUnready: r => unready.push(r) })
    judge.prompt('Assess eval e1')
    judge.dispose()
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(sessions[0]!.disposed).toBe(true)
    expect(unready, 'the probe died with the session it was watching').toEqual([])
  })
})

describe('the extensions the judge speaks the model lane through', () => {
  // Measured 2026-12-11: for 6h03m every judge turn died at a 120.10 s ingress 504 that workers passed, because `noExtensions` excludes the extension that splices the relay's resumable segments.
  it('loads a named extension path while keeping discovered extensions out', async () => {
    const dir = tmp()
    const { sdk, loaders } = fakeSdk({ starts: true })
    const relay = '/opt/relay/relay-ext.js'
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), extensionPaths: [relay] })
    expect(loaders).toHaveLength(1)
    expect(loaders[0]!.noExtensions, 'the settings set stays out, so this package never loads into its own judge').toBe(true)
    expect(loaders[0]!.additionalExtensionPaths, 'the named path reaches the loader pi actually resolves').toEqual([relay])
    expect(judge.ready).toBe(false)
    judge.dispose()
  })

  it('names nothing when the operator configures nothing, and says so in the log', async () => {
    const dir = tmp()
    const { sdk, loaders } = fakeSdk({ starts: true })
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir) })
    expect(loaders[0]!).not.toHaveProperty('additionalExtensionPaths')
    expect(logOf(dir), 'the opened line counts what the judge loaded').toMatch(/judge\.opened[^\n]*extensions=0/)
    expect(logOf(dir)).not.toMatch(/judge\.extensions/)
    judge.dispose()
  })

  it('logs every path it loaded, so a reader can tell which model lane the judge answers on', async () => {
    const dir = tmp()
    const { sdk } = fakeSdk({ starts: true })
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), extensionPaths: ['/opt/relay/relay-ext.js', '/opt/extra/other.js'] })
    expect(logOf(dir)).toMatch(/judge\.extensions[^\n]*\/opt\/relay\/relay-ext.js \/opt\/extra\/other.js/)
    expect(logOf(dir), 'the count is pi\'s, so `loaded=2` means two providers are in the session').toMatch(/judge\.extensions[^\n]*loaded=2/)
    judge.dispose()
  })

  it('calls a named path pi refused a failure, in the log, at the level a reader alarms on', async () => {
    // Measured against the installed sdk 2026-12-12: a path that does not exist, and one that throws on import,
    // both come back as `getExtensions().errors` with the session opening anyway. A judge that logs the paths it
    // was handed would advertise the model lane it is not on, which is how 6h03m of no decisions read as healthy.
    const dir = tmp()
    const { sdk } = fakeSdk({ starts: true, refusesExtensions: true })
    const relay = '/opt/relay/relay-ext.js'
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), extensionPaths: [relay] })
    const log = logOf(dir)
    expect(log, 'the opened line counts what loaded, not what was named').toMatch(/judge\.opened[^\n]*extensions=0/)
    expect(log).toMatch(/judge\.extensions[^\n]*loaded=0/)
    expect(log, 'the refusal is an error line naming the path, not a detail under the info line').toMatch(
      /ERROR[^\n]*judge\.extension_failed[^\n]*path=\S*\/opt\/relay\/relay-ext\.js[^\n]*Extension path does not exist/)
    judge.dispose()
  })
})

// The stall that survived #239: 13 reaps in the 15 hours after it, each `requeued=0` and 120.003 s after a run that settled, each reading `9 prompt(s) delivered, 8 run(s) started`.
describe('the asks the judge is owed, and the ones the live turn already took (agent-inbox#1700)', () => {
  it('a prompt a live turn took is not owed a run, so a drained judge is not reaped', async () => {
    // engine.log 05:08:33.871Z run starts, 05:09:23.987Z prompt answered inside it, 05:09:42.761Z run ends prompts=9 runs=8, 05:11:42.762Z reap.
    const dir = tmp()
    const { sdk, sessions } = fakeSdk({ starts: true, absorbs: true })
    const unready: string[] = []
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 40, onUnready: r => unready.push(r) })
    judge.prompt('Assess eval e1')
    await until(() => judge.ready)
    judge.prompt('Assess eval e2')
    sessions[0]!.emit('agent_end', { messages: DECIDED })
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(unready, 'the turn that answered both asks is over, and no ask is owed a run').toEqual([])
    expect(judge.wedged, 'and the session is not written off').toBe(false)
    expect(logOf(dir), 'the absorb is a log line, so the count is readable after the fact')
      .toMatch(/judge\.prompt_absorbed[^\n]*prompts=2 runs=1 absorbed=1/)
    judge.dispose()
  })

  it('a prompt no run has taken is still the wedge: the fix does not unarm the probe', async () => {
    const dir = tmp()
    const { sdk, sessions } = fakeSdk({ starts: 1, absorbs: true })
    const unready: string[] = []
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 40, onUnready: r => unready.push(r) })
    judge.prompt('Assess eval e1')
    await until(() => judge.ready)
    sessions[0]!.emit('agent_end', { messages: DECIDED })
    judge.prompt('Assess eval e2')
    await until(() => unready.length > 0)
    expect(judge.wedged).toBe(true)
    expect(logOf(dir), 'the reason names the absorbed asks, so a reader can tell the two shapes apart')
      .toMatch(/judge\.unready[^\n]*prompts=2 runs=1 absorbed=0/)
    judge.dispose()
  })
})

describe('the provider failures the judge asks again (the two #239 measured)', () => {
  it('a turn the gateway cut with a 504 asks the same candidate again', async () => {
    const dir = tmp()
    const { sdk, sessions } = fakeSdk({ starts: true, absorbs: true })
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 10_000, retryDelayMs: 10 })
    judge.prompt('Assess eval e1')
    await until(() => judge.ready)
    sessions[0]!.emit('agent_end', { messages: cut('504 Gateway Timeout after 120.10s') })
    await until(() => sessions[0]!.prompts.length === 2)
    const log = logOf(dir)
    expect(log).toMatch(/judge\.run_end ms=\d+ decided=false code=gateway_timeout/)
    expect(log, 'a provider failure is an error line, not a run that looks like an answer').toMatch(/ERROR[^\n]*judge\.run_failed[^\n]*code=gateway_timeout/)
    expect(log).toMatch(/judge\.retry code=gateway_timeout attempt=1 delayMs=10/)
    expect(sessions[0]!.prompts, 'the same ask, asked again').toEqual(['Assess eval e1', 'Assess eval e1'])
    judge.dispose()
  })

  it('a 429 relay-busy waits the `retryAfter` the relay answered with, and spends a bounded budget', async () => {
    const dir = tmp()
    const { sdk, sessions } = fakeSdk({ starts: true, absorbs: true })
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 10_000, retryDelayMs: 5_000, maxRetries: 2 })
    judge.prompt('Assess eval e1')
    await until(() => judge.ready)
    // The relay's `retryAfter` is in seconds, and 0.02 s is the 0.12 s answer the probe measured on a full relay.
    const busy = cut('429 relay busy: too many requests, "retryAfter": 0.02')
    sessions[0]!.emit('agent_end', { messages: busy })
    await until(() => sessions[0]!.prompts.length === 2)
    expect(logOf(dir), 'the relay\'s own wait is kept, not the gateway default')
      .toMatch(/judge\.retry code=relay_busy attempt=1 delayMs=20 retryAfterMs=20/)
    sessions[0]!.emit('agent_end', { messages: busy })
    await until(() => sessions[0]!.prompts.length === 3)
    sessions[0]!.emit('agent_end', { messages: busy })
    await new Promise(resolve => setTimeout(resolve, 80))
    const log = logOf(dir)
    expect(log).toMatch(/judge\.retry_skipped[^\n]*reason="budget spent"/)
    expect(sessions[0]!.prompts, 'one ask, two retries, then the eval deadline owns it').toHaveLength(3)
    judge.dispose()
  })

  it('a request pi is resuming itself is asked once: two retries on one ask are two model turns for nothing', async () => {
    const dir = tmp()
    const { sdk, sessions } = fakeSdk({ starts: true, absorbs: true })
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 10_000, retryDelayMs: 10 })
    judge.prompt('Assess eval e1')
    await until(() => judge.ready)
    sessions[0]!.emit('agent_end', { messages: cut('504 gateway timeout'), willRetry: true })
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(sessions[0]!.prompts, 'pi is resuming this request, so the judge says nothing').toEqual(['Assess eval e1'])
    expect(logOf(dir), 'and the log says who is retrying').toMatch(/judge\.retry_skipped[^\n]*reason="pi is resuming it"/)
    judge.dispose()
  })

  it('a turn that answered is not retried, and an answer on any code stops the retries', async () => {
    const dir = tmp()
    const { sdk, sessions } = fakeSdk({ starts: true, absorbs: true })
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 10_000, retryDelayMs: 10 })
    judge.prompt('Assess eval e1')
    await until(() => judge.ready)
    sessions[0]!.emit('agent_end', { messages: DECIDED })
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(sessions[0]!.prompts, 'a turn that decided is not a failure to retry').toEqual(['Assess eval e1'])
    expect(logOf(dir)).toMatch(/judge\.run_end ms=\d+ decided=true code=/)
    judge.dispose()
  })

  it('a code no retry beats is left to the eval deadline, which requeues the ask', async () => {
    const dir = tmp()
    const { sdk, sessions } = fakeSdk({ starts: true, absorbs: true })
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 10_000, retryDelayMs: 10 })
    judge.prompt('Assess eval e1')
    await until(() => judge.ready)
    sessions[0]!.emit('agent_end', { messages: cut('401 unauthorized: sign-in required') })
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(sessions[0]!.prompts, 'a credential failure retried is a loop against a door that is shut').toEqual(['Assess eval e1'])
    expect(logOf(dir), 'the failure is still said, so a reader sees the wall').toMatch(/judge\.run_failed ms=\d+ code=other/)
    expect(logOf(dir)).toMatch(/judge\.retry_skipped[^\n]*reason="no retry beats it"/)
    judge.dispose()
  })

  it('a retry a reaped session never runs is not scheduled: the ask goes back to the engine', async () => {
    const dir = tmp()
    const { sdk, sessions } = fakeSdk({ starts: true, absorbs: true })
    const judge = await openJudge(sdk, { cwd: dir, tools: [], log: openLog(dir), readyTimeoutMs: 10_000, retryDelayMs: 10 })
    judge.prompt('Assess eval e1')
    await until(() => judge.ready)
    sessions[0]!.emit('agent_end', { messages: cut('504 gateway timeout') })
    judge.dispose()
    await new Promise(resolve => setTimeout(resolve, 80))
    expect(sessions[0]!.prompts, 'the disposed session asked once').toEqual(['Assess eval e1'])
    judge.dispose()
  })
})
