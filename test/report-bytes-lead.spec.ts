import { describe, expect, it } from 'vitest'
import { voiceProblems } from '../src/pi/voice.ts'
import { reportTool } from '../src/pi/report-tool.ts'
import { JUDGE_SYSTEM, judgeGate, judgePrompt, MAX_JUDGE_REFUSALS } from '../src/pi/report-judge.ts'

// The leads submitted on agent-inbox#1721, verbatim: 17 refusals, one verdict, each refused for naming the figure.
const LEADS = [
  'The server has room on its disk again, and its daily cleaner now catches what filled it.',
  'I cleared 9 GB so the server can start jobs again, and this ticket now waits on one decision that is not mine.',
  'The box is at 24.1 GB free, above its 22 GB launch floor, and I merged the janitor rules that keep it there.',
  'I freed 9 GB, the box is back above its 22 GB launch floor, and all 19 new janitor checks pass.',
  'Jobs that were stuck can start again, and the janitor now catches the files that filled the box.',
  'The box is at 78/96 GB used after I cleared 9 GB, so the jobs that were queueing can start again.',
  'The box is at 78/96 GB used after I cleared 9 GB, so jobs can start again.',
  'I freed 9 GB and the box is above its launch floor: 19 checks pass.',
  "47 saved work bundles need an owner's call, and the jobs that were queueing can run again now that the disk has room.",
]

const PAGE = {
  title: 'Free disk above the 22 GB launch floor',
  body: 'The box filled to 0 bytes twice. Keep free space above the 22 GB launch floor and prove it.',
  comments: [],
}

const body = (lead: string): string => `${lead}

- The cleaner now catches the three file types that filled it, on a schedule.
- The floor holds: the check that opens a worker refuses below it.

Details (skippable):
- Pull request: https://github.com/widget-labs/deployer/pull/256
- The new checks run in the repository's own suite.`

const OPAQUE = `Patched src/core/janitor.ts at 4a9581b in the worktree, the jsonl poller gate is idempotent now, 19/19 pass.

- See the trace in the run log.

Details (skippable):
- The trace is in the run log, and the suite name is in the pull request.`

const refusedFor = (text: string): string => voiceProblems(text).join('\n')

describe('a report whose subject is a measurement (agent-inbox#1721)', () => {
  it.each(LEADS)('accepts the disk-space lead %j', lead => {
    expect(refusedFor(body(lead))).toBe('')
    expect(refusedFor(body(lead))).not.toMatch(/first 40 words read as technical detail/i)
  })

  it('accepts the six-line short summary the worker ended on', () => {
    const short = `I freed 9 GB, the box is back above its 22 GB launch floor, and all 19 new janitor checks pass.

- The files that filled it are the ones the cleaner now catches on a schedule.
- A worker cannot start below the floor, so the floor holding is the fix being proven.
- The work is merged and installed on this box; nothing here needs you.`
    expect(refusedFor(short)).toBe('')
  })

  it('lets the report out of the report tool with no refusal', () => {
    const seen: string[] = []
    const tool = reportTool((state, summary) => { seen.push(`${state}:${summary.slice(0, 24)}`); return 'recorded' })
    const answer = tool.execute('1', { state: 'ready', summary: body(LEADS[3]!),
      pullRequests: ['https://github.com/widget-labs/deployer/pull/256'] })
    expect(answer.isError).toBeUndefined()
    expect(answer.content[0]!.text).toContain('reported')
    expect(answer.content[0]!.text).not.toMatch(/technical detail|shape hints/i)
    expect(seen.length).toBe(1)
  })

  it('still refuses a lead that is technical detail, and names the words it objects to', () => {
    const problems = refusedFor(OPAQUE)
    expect(problems).toMatch(/line 1 contains a file path \(src\/core\/janitor\.ts\)/)
    expect(problems).toMatch(/insider words \((worktree, jsonl, poller, gate)\)/)
    expect(refusedFor('The `reap()` call is idempotent now, so the box frees 9 GB a day and jobs can start.'))
      .toMatch(/line 1 contains a code span \(`reap\(\)`\)/)
  })

  it('still refuses a bare test score, which names no actor and no change', () => {
    expect(refusedFor('78 passed 0 failed')).toMatch(/a test count \(78 passed\)/)
    expect(refusedFor('The suite is green: 19/19.')).toMatch(/a test score \(19\/19\)/)
    expect(refusedFor('The run is done: 19 checks pass.')).toMatch(/a test count \(19 checks\)/)
    expect(refusedFor('Disk use is at 78/96.')).toMatch(/a test score \(78\/96\)/)
  })

  it('teaches the blocking judge that a measurement is the news, not a gap', () => {
    const contract = JUDGE_SYSTEM.replace(/\s+/g, ' ')
    expect(contract).toMatch(/the figure IS the news/)
    expect(contract).toMatch(/Do not judge[\s\S]*units of measurement, counts of tests, the ticket's own vocabulary/)
    const prompt = judgePrompt(PAGE, { state: 'ready', summary: body(LEADS[2]!) }).replace(/\s+/g, ' ')
    expect(prompt).toMatch(/quote those words/)
    expect(prompt).toMatch(/24\.1 GB free/)
  })

  it('cannot hold a finished ticket open: after two refusals the report goes, gaps named', async () => {
    const gate = judgeGate(async () => ({ enough: false, missing: ['the measured figure'] }), MAX_JUDGE_REFUSALS)
    const drafts = LEADS.slice(0, 4).map(summary => ({ state: 'waiting', summary: body(summary) }))
    const allowed = []
    for (const draft of drafts) allowed.push((await gate(draft)).allow)
    expect(allowed).toEqual([false, false, true, true])
  })
})
