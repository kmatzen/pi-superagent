/** The judge: a headless pi session that answers each candidate with `ticket_decide`. Judging once ran in
 *  the operator's own pane, which froze for every model turn. */
import type { SdkSurface } from './router.ts'
import type { EngineLog } from './log.ts'

export interface Judge {
  readonly sessionId: string
  /** True once a delivered prompt produced a run; the readiness probe's whole verdict. */
  readonly ready: boolean
  /** The probe gave up: feed this session nothing more, and reap it. */
  readonly wedged: boolean
  prompt(text: string): void
  dispose(): void
}

export interface JudgeOptions {
  cwd: string
  tools: unknown[]
  thinking?: string
  log: EngineLog
  /** pi will not continue on its own: any judgement still unanswered will not be answered by this turn. */
  onSettled?: () => void
  /** The bound on opening and on the first run: 47 min of prompts accepted with no run (agent-inbox#1022). */
  readyTimeoutMs?: number
  /** The probe failed: a prompt, and no run within `readyTimeoutMs`. */
  onUnready?: (reason: string) => void
  onActivity?: (what: 'prompt' | 'run_end' | 'settled') => void
  /** Named paths load even under `noExtensions`, and the model lane's segment-splicing provider must be one: without it every judge turn dies at a 120.10 s ingress 504 (measured 2026-12-11). */
  extensionPaths?: string[]
}

/** One bounded await: a promise that answers nothing must not own the judge's life. */
const within = <T>(what: string, ms: number, work: Promise<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} did not answer in ${ms} ms`)), ms)
    timer.unref?.()
    work.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })

export async function openJudge(sdk: SdkSurface, options: JudgeOptions): Promise<Judge> {
  const started = Date.now()
  const limit = options.readyTimeoutMs ?? 120_000
  // Named paths load even with `noExtensions` set — the only way the judge gets the model lane's provider.
  const extensionPaths = options.extensionPaths ?? []
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd: options.cwd, agentDir: sdk.getAgentDir(),
    noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true,
    ...(extensionPaths.length ? { additionalExtensionPaths: extensionPaths } : {}),
  })
  await within('the judge resource loader', limit, resourceLoader.reload())
  // Count what pi loaded, not what we named: an unloadable path still opens the session, with no provider (measured 2026-12-12).
  const loaded = extensionPaths.length ? resourceLoader.getExtensions?.() : undefined
  const loadedCount = loaded ? loaded.extensions.length : extensionPaths.length
  const { session } = await within('createAgentSession', limit, sdk.createAgentSession({
    cwd: options.cwd,
    sessionManager: sdk.SessionManager.inMemory(options.cwd),
    resourceLoader,
    customTools: options.tools,
    tools: ['ticket_decide'],
    thinkingLevel: (options.thinking ?? 'low') as never,
  }))
  options.log.line('info', 'judge.opened', { session: session.sessionId, ms: Date.now() - started, extensions: loadedCount })
  if (extensionPaths.length) {
    options.log.line('info', 'judge.extensions', { paths: extensionPaths.join(' '), loaded: loadedCount })
    for (const failure of loaded?.errors ?? []) {
      options.log.line('error', 'judge.extension_failed', { path: failure.path, error: failure.error })
    }
  }
  let run: number | null = null
  let ready = false
  let wedged = false
  let prompts = 0
  let runs = 0
  let probe: NodeJS.Timeout | undefined
  const stopProbe = (): void => { if (probe) { clearTimeout(probe); probe = undefined } }
  // Every prompt is owed a run, for the session's whole life: the old probe retired at the first run, and a judge
  // deaf after it took prompts forever (#1281). Watched from a turn's `agent_end`, so a busy judge is not a dead one.
  const armProbe = (): void => {
    if (wedged || probe || run !== null || prompts <= runs) return
    probe = setTimeout(() => {
      probe = undefined
      if (wedged) return
      wedged = true
      options.log.line('error', 'judge.unready', { session: session.sessionId, ms: limit, prompts, runs })
      options.onUnready?.(`no run within ${limit} ms of a prompt (${prompts} prompt(s) delivered, ${runs} run(s) started)`)
    }, limit)
    probe.unref?.()
  }
  session.subscribe(event => {
    if (event.type === 'agent_start') {
      run = Date.now()
      runs += 1
      stopProbe()
      if (!ready) {
        ready = true
        options.log.line('info', 'judge.ready', { session: session.sessionId, ms: Date.now() - started })
      }
    }
    if (event.type === 'agent_end') {
      options.log.line('info', 'judge.run_end', { ms: run ? Date.now() - run : -1 })
      run = null
      armProbe()
      options.onActivity?.('run_end')
    }
    if (event.type === 'agent_settled') {
      options.log.line('info', 'judge.settled')
      options.onActivity?.('settled')
      options.onSettled?.()
    }
  })
  return {
    sessionId: session.sessionId,
    get ready() { return ready },
    get wedged() { return wedged },
    prompt: body => {
      // The session failed its probe: the eval it was for goes back to the engine, not into a wedged queue.
      if (wedged) {
        options.log.line('warn', 'judge.prompt_refused', { session: session.sessionId, bytes: body.length })
        return
      }
      options.log.line('info', 'judge.prompt', { bytes: body.length })
      prompts += 1
      options.onActivity?.('prompt')
      armProbe()
      // The next candidate is sent from inside the previous answer's tool call, mid-turn, so it must queue.
      session.prompt(body, { streamingBehavior: 'followUp' })
        .catch((error: unknown) => options.log.line('error', 'judge.prompt_failed', { error: String(error).slice(0, 200) }))
    },
    dispose: () => { stopProbe(); session.dispose() },
  }
}
