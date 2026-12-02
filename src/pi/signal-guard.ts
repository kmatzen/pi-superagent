/** Refuse a worker's `kill`: same uid, so only the router's own answer stands between it and SIGTERM. */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const REFUSED_SIGNALS = ['SIGTERM', 'SIGHUP', 'SIGQUIT'] as const
export type RefusedSignal = typeof REFUSED_SIGNALS[number]

export const STOP_MARKER = 'stopped'

export interface GuardReceipt {
  pid: number
  armedAt: string
  refused: number
  last: { signal: string, at: string, authorised: boolean } | null
}

export const receiptPath = (stateDir: string): string => join(stateDir, 'signal-guard.json')

export function readReceipt(stateDir: string): GuardReceipt | null {
  try {
    const r = JSON.parse(readFileSync(receiptPath(stateDir), 'utf8')) as GuardReceipt
    return typeof r?.pid === 'number' && typeof r.refused === 'number' ? r : null
  } catch { return null }
}

// SIGINT is absent on purpose: it is pi's own signal (the TUI, herdr's ctrl+c).
export function stopAuthorised(stateDir: string): boolean {
  return existsSync(join(stateDir, STOP_MARKER))
}

export function armRouterSignals(opts: {
  stateDir: string
  log: (event: string, fields: Record<string, unknown>) => void
  onStop: () => void
  signals?: readonly RefusedSignal[]
}): () => void {
  const receipt: GuardReceipt = { pid: process.pid, armedAt: new Date().toISOString(), refused: 0, last: null }
  const save = (): void => {
    try { writeFileSync(receiptPath(opts.stateDir), `${JSON.stringify(receipt)}\n`) } catch { /* a receipt that cannot write is no reason to die */ }
  }
  save()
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
  return () => { for (const [signal, onSignal] of handlers) process.off(signal, onSignal) }
}
