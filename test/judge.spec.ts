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
  emit: (type: string) => void
  [key: string]: unknown
}

/** A judge session that answers what it is told to: `starts` = prompts that become runs (a number = a session that goes deaf). */
function fakeSdk(over: { starts?: boolean | number; hangs?: boolean; refusesExtensions?: boolean } = {}) {
  const sessions: FakeSession[] = []
  const loaders: Array<Record<string, unknown>> = []
  const runs = typeof over.starts === 'number' ? over.starts : over.starts ? Number.POSITIVE_INFINITY : 0
  const sdk = {
    createAgentSession: async () => {
      if (over.hangs) return new Promise<{ session: never }>(() => {})
      const listeners: Array<(event: { type: string }) => void> = []
      const session: FakeSession = {
        sessionId: `judge-${sessions.length + 1}`, prompts: [], disposed: false,
        prompt: async (text: string) => {
          session.prompts.push(text)
          if (session.prompts.length <= runs) for (const l of listeners) l({ type: 'agent_start' })
        },
        subscribe: (l: (event: { type: string }) => void) => { listeners.push(l); return () => {} },
        abort: () => {},
        dispose: () => { session.disposed = true },
        emit: (type: string) => { for (const l of listeners) l({ type }) },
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
      async reload() {}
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
      /error[^\n]*judge\.extension_failed[^\n]*path=\S*\/opt\/relay\/relay-ext\.js[^\n]*Extension path does not exist/)
    judge.dispose()
  })
})
