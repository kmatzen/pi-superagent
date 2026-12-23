/** Refuse a worker's `kill`: same uid, so only the router's own answer stands between it and SIGTERM. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// SIGABRT joins the list because node's default is to die and write a core file, and a router's core is its whole environment: the GitHub token, the model keys.
export const REFUSED_SIGNALS = ['SIGTERM', 'SIGHUP', 'SIGQUIT', 'SIGABRT'] as const
export type RefusedSignal = typeof REFUSED_SIGNALS[number]

export const STOP_MARKER = 'stopped'

export interface GuardReceipt {
  pid: number
  armedAt: string
  refused: number
  last: { signal: string, at: string, authorised: boolean } | null
  /** The fingerprint of a SIGSTOP: a gap in this process's own beats, which no handler of ours can see. */
  freezes: number
  lastFreeze: { at: string, gapSeconds: number } | null
}

export const receiptPath = (stateDir: string): string => join(stateDir, 'signal-guard.json')

export function readReceipt(stateDir: string): GuardReceipt | null {
  try {
    const r = JSON.parse(readFileSync(receiptPath(stateDir), 'utf8')) as GuardReceipt
    return typeof r?.pid === 'number' && typeof r.refused === 'number' ? r : null
  } catch { return null }
}

// One second per beat; five seconds late is a stop, not a slow pass, and the spec proves it on a real 3 s stop.
export const FREEZE_GAP_MS = 5_000

// SIGINT is absent on purpose: it is pi's own signal (the TUI, herdr's ctrl+c).
export function stopAuthorised(stateDir: string): boolean {
  return existsSync(join(stateDir, STOP_MARKER))
}

export function armRouterSignals(opts: {
  stateDir: string
  log: (event: string, fields: Record<string, unknown>) => void
  onStop: () => void
  signals?: readonly RefusedSignal[]
  beatMs?: number
  freezeGapMs?: number
}): () => void {
  const receipt: GuardReceipt = {
    pid: process.pid, armedAt: new Date().toISOString(), refused: 0, last: null, freezes: 0, lastFreeze: null,
  }
  const save = (): void => {
    try { writeFileSync(receiptPath(opts.stateDir), `${JSON.stringify(receipt)}\n`) } catch { /* a receipt that cannot write is no reason to die */ }
  }
  save()
  // SIGSTOP runs no handler, so the record of a freeze is the hole between two beats, seen when it wakes.
  const beatMs = opts.beatMs ?? 1_000
  // process.uptime() is the clock that stops with the process and jumps when it wakes, which is the whole trick.
  const now = () => Number(process.uptime() * 1000)
  let last = now()
  const beat = setInterval(() => {
    const at = now()
    const gap = at - last
    last = at
    if (gap < beatMs + (opts.freezeGapMs ?? FREEZE_GAP_MS)) return
    receipt.freezes += 1
    receipt.lastFreeze = { at: new Date().toISOString(), gapSeconds: Math.round(gap / 100) / 10 }
    save()
    opts.log('router.was_frozen', {
      pid: process.pid, gapSeconds: Math.round(gap / 100) / 10,
      why: 'the loop missed beats it cannot miss: this process was stopped (SIGSTOP/SIGTSTP), which no handler can refuse',
      fix: 'the health pass reads the engine state the kernel records and restarts a stopped engine (superagent remedy)',
    })
  }, beatMs)
  beat.unref()
  const handlers: Array<[RefusedSignal, () => void]> = []
  for (const signal of opts.signals ?? REFUSED_SIGNALS) {
    const onSignal = (): void => {
      const authorised = stopAuthorised(opts.stateDir)
      receipt.refused += authorised ? 0 : 1
      receipt.last = { signal, at: new Date().toISOString(), authorised }
      save()
      if (authorised) {
        opts.log('router.stop.authorised', { signal, pid: process.pid })
        opts.onStop()
        return
      }
      opts.log('router.signal_refused', {
        signal, pid: process.pid,
        why: 'no stop marker, and a worker runs as this same user, so the kernel allowed the signal and this is the refusal',
        fix: 'a person stops the router with `superagent stop`, which writes the marker before it signals',
      })
    }
    // Node runs every listener, and pi's own handler for these signals exits the process.
    process.removeAllListeners(signal)
    process.on(signal, onSignal)
    handlers.push([signal, onSignal])
  }
  return () => {
    clearInterval(beat)
    for (const [signal, onSignal] of handlers) process.off(signal, onSignal)
  }
}
