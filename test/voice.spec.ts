import { describe, expect, it } from 'vitest'
import { reportTool } from '../src/pi/report-tool.ts'
import { briefFor } from '../src/pi/router.ts'
import { REPORT_WRITING } from '../src/pi/voice.ts'
import type { Ticket } from '../src/core/index.ts'

const ticket = { id: 'T1', title: 'Fix interrupted uploads', channels: [] } as unknown as Ticket

const SUMMARY = 'The fix in `src/upload/retry.ts` preserves upload progress when a connection drops, '
  + 'so users can retry a large file without starting over or losing the part that already reached the server. '
  + 'The tests pass, and the change is in review; it is not deployed yet.'

describe('writing guidance reaches the places a worker reads', () => {
  it('uses the same guidance in the brief and report tool instead of competing formulas', () => {
    const brief = briefFor(ticket, '/work/T1')
    const tool = reportTool(() => 'recorded')
    expect(brief).toContain(REPORT_WRITING)
    expect(tool.description).toContain(REPORT_WRITING)
    expect(brief).not.toMatch(/at most 23 plain words|at most three short lines/)
    expect(tool.description).not.toMatch(/refused unless it reads plainly|at most six bullets/)
  })

  it('keeps approval pending rather than treating silence as permission', () => {
    expect(REPORT_WRITING).toContain('silence is not permission')
    expect(REPORT_WRITING).toContain('what is waiting for their answer')
    expect(REPORT_WRITING).toContain('do not invent an ask')
  })

  it('preserves useful technical context without scoring or word-shape feedback', () => {
    const seen: string[] = []
    const out = reportTool((_state, summary) => { seen.push(summary); return 'recorded' })
      .execute('r', { state: 'ready', summary: SUMMARY })
    expect(out.isError).toBeUndefined()
    expect(out.content[0]!.text).toBe('reported')
    expect(seen).toEqual([SUMMARY])
  })

  it('keeps the actual decision and its context in the report', () => {
    const question = 'May I enable retries for existing uploads as well as new ones?'
    const summary = 'New uploads can now resume after a disconnect. Enabling this for existing uploads '
      + 'would also help current users, but it requires a data migration. I recommend handling that separately; '
      + 'the migration will stay paused until you decide.'
    const seen: Array<[string, string | null | undefined]> = []
    const out = reportTool((_state, body, ask) => { seen.push([body, ask]); return 'recorded' })
      .execute('r', { state: 'blocked', summary, question })
    expect(out.isError).toBeUndefined()
    expect(seen).toEqual([[summary, question]])
  })

  it('does not require a report template or a ceremonial closure for a direct answer', () => {
    const out = reportTool(() => 'recorded').execute('r', {
      state: 'ready', summary: 'The cache keeps downloaded packages between builds, so later builds can reuse them.',
    })
    expect(out.content[0]!.text).toBe('reported')
  })
})
