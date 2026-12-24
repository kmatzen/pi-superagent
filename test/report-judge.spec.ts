import { describe, expect, it } from 'vitest'
import { JUDGE_SYSTEM, issueFromText, issuePage, judgeGate, judgePrompt, makeJudge, parseVerdict } from '../src/pi/report-judge.ts'

const PAGE = {
  title: '#1256 speed up the widget build',
  body: 'Builds take 100 minutes. Find out why and fix it.',
  comments: [{ author: 'operator', at: '2026-12-03T07:00:00Z', body: 'Take this ticket.' }],
}

describe('the report judge', () => {
  it('hands the judge the page the operator reads, with the report last', () => {
    const prompt = judgePrompt(PAGE, { state: 'ready', summary: 'Builds now take 41 minutes.' })
    expect(prompt).toContain('speed up the widget build')
    expect(prompt).toContain('Take this ticket.')
    expect(prompt.indexOf('Builds now take 41 minutes.')).toBeGreaterThan(prompt.indexOf('=== COMMENTS'))
    expect(prompt).toContain('can you act?')
  })

  it('asks for decision context without inventing approvals or interpreting silence as permission', () => {
    expect(JUDGE_SYSTEM).toContain('concrete action and target')
    expect(JUDGE_SYSTEM).toContain('why their input is needed')
    expect(JUDGE_SYSTEM).toContain('silence is not permission')
    expect(JUDGE_SYSTEM).toContain('Do not invent a decision')
    expect(JUDGE_SYSTEM).toContain('An ordinary answer need not carry a ceremonial')
    expect(JUDGE_SYSTEM).toContain('Do not judge style, taste, length, tone, formatting')
  })

  it('reads the verdict out of prose a model wraps around the JSON', () => {
    expect(parseVerdict('Sure!\n{"enough": false, "missing": ["what you changed"]}'))
      .toEqual({ enough: false, missing: ['what you changed'] })
    expect(parseVerdict('{"enough": true, "missing": ["ignored when readable"]}'))
      .toEqual({ enough: true, missing: [] })
    expect(parseVerdict('I could not decide.')).toBeNull()
  })

  it('asks for the page it is owed and refuses a judge that answers in prose', async () => {
    const calls: string[] = []
    const judge = makeJudge(async () => PAGE, async prompt => { calls.push(prompt); return 'looks fine to me' })
    await expect(judge({ state: 'ready', summary: 's' })).rejects.toThrow('without the JSON')
    expect(calls[0]).toContain('speed up the widget build')
  })

  it('blocks a report the operator cannot act on, and says what is missing', async () => {
    const gate = judgeGate(async () => ({ enough: false, missing: ['the size of the speed-up', 'what I must do'] }))
    const first = await gate({ state: 'ready', summary: 'Builds are faster now.' })
    expect(first.allow).toBe(false)
    expect(first.note).toContain('the size of the speed-up')
    expect(first.note).toContain('a reader needs before they can act')
    expect(first.note).not.toContain('The operator read this report')
    expect(first.note).toContain('Keep the useful explanation and facts')
  })

  it('stops re-writing the same report forever: after two refusals the report goes, gaps named', async () => {
    const gate = judgeGate(async () => ({ enough: false, missing: ['what I must do'] }), 2)
    expect((await gate({ state: 'ready', summary: 'a' })).allow).toBe(false)
    expect((await gate({ state: 'ready', summary: 'b' })).allow).toBe(false)
    const third = await gate({ state: 'ready', summary: 'c' })
    expect(third.allow).toBe(true)
    expect(third.note).toContain('after 2 rewrites')
  })

  it('lets a report through when the judge itself cannot run, and says so', async () => {
    const gate = judgeGate(async () => { throw new Error('pi exited 1') })
    const verdict = await gate({ state: 'ready', summary: 'a' })
    expect(verdict.allow).toBe(true)
    expect(verdict.note).toContain('posted unjudged')
    expect(verdict.note).toContain('pi exited 1')
  })

  it('reads the issue page the way the operator sees it', async () => {
    const calls: string[][] = []
    const page = await issuePage('o/r', 7, async args => {
      calls.push(args)
      return String(args[1]).includes('/comments')
        ? JSON.stringify([{ user: { login: 'b' }, created_at: 't2', body: 'newest' },
                          { user: { login: 'a' }, created_at: 't1', body: 'oldest' }])
        : JSON.stringify({ title: 'Title', body: 'Body' })
    })
    expect(page.title).toBe('Title')
    expect(page.comments.map(c => c.body)).toEqual(['oldest', 'newest'])
    expect(calls.map(c => String(c[1])).join(' ')).toContain('repos/o/r/issues/7')
  })

  it('finds the ticket the mandate names', () => {
    expect(issueFromText('#1256 ready: fix the build')).toBe(1256)
    expect(issueFromText('no number here')).toBeUndefined()
  })
})
