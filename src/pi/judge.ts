/** The judge: a headless pi session that answers each candidate with `ticket_decide`. Judging once ran in
 *  the operator's own pane, which froze for every model turn. */
import type { SdkSurface } from './router.ts'
import type { EngineLog } from './log.ts'

export interface JudgeTurn {
  ms: number
  /** The turn called the decide tool, so a candidate left with an answer. */
  decided: boolean
  /** A turn cut at the gateway fires `agent_end` and never this: 667 of the 755 runs in engine.log before #239 never settled. */
  settled: boolean
  failure?: ProviderFailure
}

export interface ProviderFailure { code: 'gateway_timeout' | 'relay_busy' | 'other'; retryAfterMs?: number }

export interface Judge {
  readonly sessionId: string
  /** True once a delivered prompt produced a run; the readiness probe's whole verdict. */
  readonly ready: boolean
  /** The probe gave up: feed this session nothing more, and reap it. */
  readonly wedged: boolean
  /** Prompts fed to THIS session: 0 while evals are owed is the fault itself, and no reap fixes it (agent-inbox#1761). */
  readonly asked: number
  readonly openedAt: number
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
  onActivity?: (what: 'prompt' | 'absorbed' | 'run_end' | 'settled') => void
  /** Named paths load even under `noExtensions`, and the model lane's segment-splicing provider must be one: without it every judge turn dies at a 120.10 s ingress 504 (measured 2026-12-11). */
  extensionPaths?: string[]
  /** The verdict on a finished turn, at the moment it is knowable. A turn that decided nothing is a failure. */
  onTurn?: (turn: JudgeTurn) => void
  /** The tool whose call is the answer. A turn that never called it decided nothing. */
  decideTool?: string
  /** The bound on pi's `agent_end` → `agent_settled` gap (measured 1-6 ms); past it the turn was cut, not finished. */
  settleGraceMs?: number
  /** Retries of one ask after a measured provider failure. 0 turns the retry off. */
  maxRetries?: number
  /** The wait before retrying a request the gateway cut, when the failure names no `retryAfter`. */
  retryDelayMs?: number
  /** A `retryAfter` a person would not wait through is a stalled board, not a promise: it is the bound here. */
  maxRetryDelayMs?: number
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

/** The relay's own words for the two failures, from the box's engine.log and the 2026-12-11 probe. */
const GATEWAY = /\b504\b|gateway[ _-]?time-?out|gateway timeout/i
const BUSY = /\b429\b|relay[ _-]?busy|too many requests|rate ?limit/i
const RETRY_AFTER = /retry[ _-]?after["'\s:=]+(\d+(?:\.\d+)?)\s*(ms|m(?:illi)?s(?:econds?)?|s(?:ec(?:ond)?s?)?)?/i

const seconds = (value: string, unit: string | undefined): number =>
  unit && /^m/i.test(unit) ? Math.round(Number(value)) : Math.round(Number(value) * 1000)

export function providerFailure(messages: readonly unknown[]): ProviderFailure | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i] as { role?: string; stopReason?: string; errorMessage?: string } | undefined
    if (m?.role !== 'assistant') continue
    if (m.stopReason !== 'error' && m.stopReason !== 'aborted') return undefined
    const text = `${m.errorMessage ?? ''} ${m.stopReason}`
    if (GATEWAY.test(text)) return { code: 'gateway_timeout' }
    if (BUSY.test(text)) {
      const after = RETRY_AFTER.exec(text)
      return { code: 'relay_busy', ...(after ? { retryAfterMs: seconds(after[1]!, after[2]) } : {}) }
    }
    return { code: 'other' }
  }
  return undefined
}

export function turnDecided(messages: readonly unknown[], tool: string): boolean {
  return messages.some(message => {
    const content = (message as { content?: unknown }).content
    return Array.isArray(content)
      && content.some(part => (part as { type?: string; name?: string }).type === 'toolCall'
        && (part as { name?: string }).name === tool)
  })
}

export async function openJudge(sdk: SdkSurface, options: JudgeOptions): Promise<Judge> {
  const started = Date.now()
  const limit = options.readyTimeoutMs ?? 120_000
  // 0 is the documented value for "call every fed session wedged at once", so it bounds the probe and nothing
  // else: a zero bound on the two opens below would refuse a session that loads in 40 ms, which is not the knob.
  const openMs = limit > 0 ? limit : 120_000
  // Named paths load even with `noExtensions` set — the only way the judge gets the model lane's provider.
  const extensionPaths = options.extensionPaths ?? []
  const decideTool = options.decideTool ?? 'ticket_decide'
  const maxRetries = options.maxRetries ?? 2
  const retryDelayMs = options.retryDelayMs ?? 2_000
  const maxRetryDelayMs = options.maxRetryDelayMs ?? 60_000
  const settleGraceMs = options.settleGraceMs ?? 5_000
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd: options.cwd, agentDir: sdk.getAgentDir(),
    noExtensions: true, noSkills: true, noContextFiles: true, noPromptTemplates: true,
    ...(extensionPaths.length ? { additionalExtensionPaths: extensionPaths } : {}),
  })
  await within('the judge resource loader', openMs, resourceLoader.reload())
  // Count what pi loaded, not what we named: an unloadable path still opens the session, with no provider (measured 2026-12-12).
  const loaded = extensionPaths.length ? resourceLoader.getExtensions?.() : undefined
  const loadedCount = loaded ? loaded.extensions.length : extensionPaths.length
  const { session } = await within('createAgentSession', openMs, sdk.createAgentSession({
    cwd: options.cwd,
    sessionManager: sdk.SessionManager.inMemory(options.cwd),
    resourceLoader,
    customTools: options.tools,
    tools: [decideTool],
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
  let disposed = false
  let prompts = 0
  let runs = 0
  // A mid-turn `followUp` is answered by the live turn and starts no `agent_start`: the probe that counted it owed a run reaped a healthy judge 13 times (#1700).
  let absorbed = 0
  let retries = 0
  let lastBody = ''
  let open: JudgeTurn | undefined
  let settleTimer: NodeJS.Timeout | undefined
  let probe: NodeJS.Timeout | undefined
  let timer: NodeJS.Timeout | undefined
  const stopProbe = (): void => { if (probe) { clearTimeout(probe); probe = undefined } }
  // Every prompt no run has taken is owed a run, for the session's whole life: the old probe retired at the
  // first run, and a judge deaf after it took prompts forever (#1281). Watched from a turn's `agent_end`, so a
  // busy judge is not a dead one — and a prompt the live turn already holds is not a prompt owed a new run.
  const armProbe = (): void => {
    if (wedged || probe || run !== null || prompts - runs - absorbed <= 0) return
    probe = setTimeout(() => {
      probe = undefined
      if (wedged) return
      wedged = true
      options.log.line('error', 'judge.unready', { session: session.sessionId, ms: limit, prompts, runs, absorbed })
      options.onUnready?.(`no run within ${limit} ms of a prompt (${prompts} prompt(s) delivered, ${runs} run(s) started)`)
    }, limit)
    probe.unref?.()
  }
  const closeTurn = (turn: JudgeTurn): void => {
    open = undefined
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = undefined }
    options.onTurn?.(turn)
  }
  // The ask, asked again on the two failures a retry beats. pi's own retry (`willRetry`) is the first claim:
  // a request it is resuming must not be asked twice.
  const retry = (failure: ProviderFailure, skip?: string): void => {
    const reason = skip ?? (wedged ? 'wedged' : disposed ? 'disposed' : !lastBody ? 'no ask'
      : retries >= maxRetries ? 'budget spent' : '')
    if (reason) {
      options.log.line('warn', 'judge.retry_skipped', { code: failure.code, retries, limit: maxRetries, reason })
      return
    }
    retries += 1
    const delayMs = Math.min(failure.retryAfterMs ?? retryDelayMs, maxRetryDelayMs)
    options.log.line('warn', 'judge.retry', { code: failure.code, attempt: retries, delayMs, retryAfterMs: failure.retryAfterMs ?? -1 })
    timer = setTimeout(() => { timer = undefined; if (!wedged && !disposed) ask(lastBody) }, delayMs)
    timer.unref?.()
  }
  session.subscribe(event => {
    if (event.type === 'agent_start') {
      if (open) closeTurn({ ...open, settled: false })
      run = Date.now()
      runs += 1
      stopProbe()
      open = { ms: 0, decided: false, settled: false }
      if (!ready) {
        ready = true
        options.log.line('info', 'judge.ready', { session: session.sessionId, ms: Date.now() - started })
      }
    }
    if (event.type === 'agent_end') {
      const messages = (event as { messages?: readonly unknown[] }).messages ?? []
      const failure = providerFailure(messages)
      const decided = turnDecided(messages, decideTool)
      const ms = run ? Date.now() - run : -1
      options.log.line('info', 'judge.run_end', { ms, decided, code: failure?.code ?? '' })
      if (failure) {
        options.log.line('error', 'judge.run_failed', { ms, code: failure.code, retryAfterMs: failure.retryAfterMs ?? -1 })
        if (!decided) {
          const will = (event as { willRetry?: boolean }).willRetry ? 'pi is resuming it'
            : failure.code === 'other' ? 'no retry beats it' : ''
          retry(failure, will || undefined)
        }
      }
      // The turn is not over at `agent_end`: pi settles 1-6 ms later, and a turn that never settles was cut.
      open = { ms, decided, settled: false, ...(failure ? { failure } : {}) }
      settleTimer = setTimeout(() => { if (open) closeTurn({ ...open, settled: false }) }, settleGraceMs)
      settleTimer.unref?.()
      if (decided) retries = 0
      run = null
      armProbe()
      options.onActivity?.('run_end')
    }
    if (event.type === 'agent_settled') {
      options.log.line('info', 'judge.settled')
      if (open) closeTurn({ ...open, settled: true })
      options.onActivity?.('settled')
      options.onSettled?.()
    }
  })
  const ask = (body: string): void => {
    lastBody = body
    options.log.line('info', 'judge.prompt', { bytes: body.length })
    prompts += 1
    options.onActivity?.('prompt')
    // Measured 2026-12-13 05:09:23.987Z: this prompt was answered by the run that started at 05:08:33.871Z, at
    // 05:09:39.854Z — inside it. The turn holds it, so no run is owed to it.
    if (run !== null) {
      absorbed += 1
      options.log.line('info', 'judge.prompt_absorbed', { session: session.sessionId, prompts, runs, absorbed })
      options.onActivity?.('absorbed')
    }
    armProbe()
    // The next candidate is sent from inside the previous answer's tool call, mid-turn, so it must queue.
    session.prompt(body, { streamingBehavior: 'followUp' })
      .catch((error: unknown) => options.log.line('error', 'judge.prompt_failed', { error: String(error).slice(0, 200) }))
  }
  return {
    sessionId: session.sessionId,
    get ready() { return ready },
    get wedged() { return wedged },
    get asked() { return prompts },
    openedAt: started,
    prompt: body => {
      // The session failed its probe: the eval it was for goes back to the engine, not into a wedged queue.
      if (wedged) {
        options.log.line('warn', 'judge.prompt_refused', { session: session.sessionId, bytes: body.length })
        return
      }
      ask(body)
    },
    dispose: () => {
      disposed = true
      stopProbe()
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = undefined }
      if (timer) { clearTimeout(timer); timer = undefined }
      session.dispose()
    },
  }
}
