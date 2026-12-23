/** The worker → router line contract: what a report must carry, and where a line the byte cursor passed goes. */
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { isReportState, type ReportState } from '../core/index.ts'

/** A worker outlives a router restart, so the reader meets lines an older build wrote; a line with no `v` is 0. */
export const WIRE_VERSION = 1

/** Where a line the reader could not use goes, so "the worker reported" stays answerable after the drop. */
export const CORRUPT_FILE = 'corrupt.jsonl'

export interface WireReport {
  v: number
  state: ReportState
  summary: string
  question: string | null
  origin: 'worker' | 'silent'
  pullRequests?: string[]
  wakeInMinutes?: number
  notes?: string
  branch?: string
}

export type ReportLine = { ok: true; report: WireReport } | { ok: false; reason: string }

/** Checked before the engine: every field it reads is a `String(...)` of what another process wrote. */
export function parseReport(rec: Record<string, unknown>): ReportLine {
  const v = typeof rec.v === 'number' ? rec.v : 0
  if (v > WIRE_VERSION) return { ok: false, reason: `wire v${v} is newer than this router's v${WIRE_VERSION}` }
  if (!isReportState(rec.state)) return { ok: false, reason: `state ${JSON.stringify(rec.state) ?? 'absent'} is not a report state` }
  if (typeof rec.summary !== 'string' || !rec.summary.trim()) return { ok: false, reason: 'summary is not a string' }
  const pulls = Array.isArray(rec.pullRequests) ? rec.pullRequests.filter((p): p is string => typeof p === 'string') : []
  return {
    ok: true,
    report: {
      v, state: rec.state, summary: rec.summary,
      question: typeof rec.question === 'string' ? rec.question : null,
      origin: rec.origin === 'silent' ? 'silent' : 'worker',
      ...(pulls.length ? { pullRequests: pulls } : {}),
      ...(typeof rec.wakeInMinutes === 'number' ? { wakeInMinutes: rec.wakeInMinutes } : {}),
      ...(typeof rec.notes === 'string' ? { notes: rec.notes } : {}),
      ...(typeof rec.branch === 'string' ? { branch: rec.branch } : {}),
    },
  }
}

/** The cursor moves past an unreadable line, so this file is the only trace that the worker said anything. */
export function deadLetter(dir: string, kind: 'reports' | 'events', reason: string, raw: string): void {
  try {
    appendFileSync(join(dir, CORRUPT_FILE),
      `${JSON.stringify({ at: new Date().toISOString(), kind, reason, line: raw.slice(0, 4000) })}\n`)
  } catch { /* this runs inside the pump timer that killed the router when it threw (2026-11-12) */ }
}
