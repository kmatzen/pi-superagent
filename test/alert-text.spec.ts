// The alert text a fleet worker reads, and the rule its brief gives it, must not contradict each other
// (agent-inbox#1357). The disk alarm's last line used to be "The remedy that worked last time:
// `superagent remedy`, then check the worktrees of ended tickets." — posted on the alert issue the worker
// is dispatched on, and refused by that worker's own guard (pi-harness extensions/worker-signal-guard.ts
// blocks status/stop/start/restart/remedy against the live state dir), so obeying the alarm cost a
// mid-ticket refusal. The judge-stall alarm said the same about `superagent restart`.
import { describe, expect, it } from 'vitest'
import { briefFor } from '../src/pi/router.ts'
import { diskLowAlertBody, JUDGE_STALL_ALERT_TAIL } from '../src/pi/extension.ts'
import type { DiskHealth } from '../src/pi/extension.ts'
import type { Ticket } from '../src/core/index.ts'

const VERBS = ['status', 'stop', 'start', 'restart', 'remedy']
const disk = diskLowAlertBody({ freeGb: 20, floorGb: 22 } as DiskHealth, '/home/u/.pi/superagent/work')
const judge = JUDGE_STALL_ALERT_TAIL

/** A verb is *instructed* when its line does not also say who may run it — the operator, or a refusal. */
const instructedLines = (text: string): string[] => text.split('\n').filter(line => {
  const mentioned = VERBS.some(v => new RegExp(`superagent ${v}\\b`).test(line))
  if (!mentioned) return false
  return !/operator|refus|forbid|must not|never run/i.test(line)
})

describe('the disk alarm', () => {
  it('never tells a worker to run a router control verb', () => {
    expect(instructedLines(disk)).toEqual([])
    expect(disk).not.toMatch(/remedy that worked last time/i)
  })
  it('says who runs the repair, and what the worker does instead', () => {
    expect(disk).toMatch(/operator command/)
    expect(disk).toMatch(/ticket_report/)
    expect(disk).toMatch(/refused by its own guard/)
  })
  it('keeps every number the repair needs', () => {
    expect(disk).toContain('20 GB free')
    expect(disk).toContain('22 GB launch floor')
    expect(disk).toContain('Launches pause at 11 GB')
    expect(disk).toContain('/home/u/.pi/superagent/work')
    expect(disk).toMatch(/worktree\.pressure_sweep/)
  })
})

describe('the judge-stall alarm', () => {
  it('never tells a worker to run `superagent restart`', () => {
    expect(instructedLines(judge)).toEqual([])
    expect(judge).toMatch(/operator command/)
  })
  it('still names the repair the operator needs', () => {
    expect(judge).toMatch(/superagent restart/)
    expect(judge).toMatch(/ticket_report/)
  })
})

describe('the alarm and the brief agree', () => {
  const brief = briefFor({ id: 'T1', title: 'disk', channels: [] } as unknown as Ticket, '/wt/T1')
  it('the brief still forbids the verbs, so the pair cannot drift apart silently', () => {
    expect(brief).toMatch(/never run superagent status,[\s\S]*start, stop, restart or remedy against it/)
  })
  it('and the alarms instruct none of them', () => {
    expect([...instructedLines(disk), ...instructedLines(judge)]).toEqual([])
  })
})
