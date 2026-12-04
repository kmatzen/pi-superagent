import { describe, expect, it } from 'vitest'
import { mergeAsk, pullEndText, receiptText } from '../src/pi/receipts.ts'

describe('what the thread reads when a run ends', () => {
  it('a run that left something going says when the next look is', () => {
    const text = receiptText('#145', 'worker', { state: 'waiting', summary: 'run 31 trains', wakeAt: '2026-11-12T20:15:00.000Z' })
    expect(text).toBe('#145 waiting: run 31 trains\n\nNext check: a fresh worker looks at it at 20:15 UTC.')
    expect(receiptText('#145', 'worker', { state: 'blocked', summary: 'pod idle', question: 'Stop it?', wakeAt: '2026-11-12T20:15:00.000Z' }))
      .toMatch(/\*\*Question:\*\* Stop it\?[\s\S]*Next check: a fresh worker looks at it at 20:15 UTC\./)
  })

  it('a report that waits on a person\'s paste waits forever, and names the reply as what starts the work again', () => {
    // agent-inbox#1321, from the operator's words on #448: "we can't keep doing this thing where you're only
    // watching for a few minutes. You need to let me paste the token and then you can come back."
    const run = {
      state: 'waiting',
      summary: 'Sign in with the link below and paste the address you land on here within two minutes; '
        + 'a watcher catches it fast. The watcher polls this issue every 10 seconds; it runs until 06:40 UTC.',
      wakeAt: '2026-11-12T20:15:00.000Z',
    }
    const text = receiptText('#448', 'worker', run)
    expect(text, 'the clock a person cannot meet from another room is gone').not.toMatch(/within (a few|\d+|one|two|three|four|five|six|ten|fifteen|thirty|sixty)\s*(minutes?|mins?|seconds?|hours?)/i)
    expect(text).not.toMatch(/Next check: a fresh worker looks at it at/)
    expect(text, 'it says the wait has no end the person must beat').toMatch(/accepted at any hour[\s\S]*does not run out/)
    expect(text, 'and names the reply, not the watcher, as the trigger').toMatch(/your reply is what starts the work again/)
    expect(text, 'the watcher stays, as the fast path only').toMatch(/fast path/)
    expect(text.startsWith('#448 waiting: Sign in with the link below'), text).toBe(true)
  })

  it('a waiting report that waits on a build keeps the appointment it asked for, clock and all', () => {
    const text = receiptText('#145', 'worker', { state: 'waiting', summary: 'the build runs; results within 20 minutes', wakeAt: '2026-11-12T20:15:00.000Z' })
    expect(text).toContain('results within 20 minutes')
    expect(text).toContain('Next check: a fresh worker looks at it at 20:15 UTC.')
  })

  it('a ticket whose CI the router can watch is woken by the checks, so the timer is only the backstop', () => {
    const waiting = { state: 'waiting', summary: 'pushed, waiting on CI', wakeAt: '2026-11-12T20:15:00.000Z' }
    const text = receiptText('#145', 'worker', waiting, false, undefined, true)
    expect(text).toBe('#145 waiting: pushed, waiting on CI\n\nNext check: a fresh worker the moment its pull-request '
      + 'checks finish; a timed backstop looks at it at 20:15 UTC if nothing fires.')
    expect(text).not.toMatch(/Next check: a fresh worker looks at it at/)
  })

  it('a result is one line: the thread, the state, the summary, and the end of the ticket', () => {
    const text = receiptText('#400', 'worker', { state: 'ready', summary: 'merged and deployed' })
    expect(text.startsWith('#400 ready: merged and deployed'), text).toBe(true)
    // A finished report with nothing to wait on says so: the ticket that only got its summary stayed open and
    // labelled on GitHub, where intake hears it again (issue #309).
    expect(text).toMatch(/ends with the report[\s\S]*nothing runs it now[\s\S]*A comment on the closed issue/)
  })

  it('a question is asked on the thread, with an invitation to answer there', () => {
    const text = receiptText('#400', 'worker', { state: 'blocked', summary: 'needs the merge window', question: 'Ship tonight?' })
    expect(text).toContain('#400 blocked: needs the merge window')
    expect(text).toContain('**Question:** Ship tonight?')
    expect(text).toContain('Reply here')
  })

  it('each way a run can fail says what the person can do about it', () => {
    expect(receiptText('#400', 'worker', { state: 'failed', summary: 'tests red' })).toContain('reply here to steer it')
    expect(receiptText('#400', 'silent', { state: 'failed', summary: 'x' })).toMatch(/stopped without reporting a result[\s\S]*reply here/)
    expect(receiptText('#400', 'crash', { state: 'failed', summary: 'the worker crashed: its pi left' })).toContain('superagent restart')
    expect(receiptText('#400', 'crash', { state: 'failed', summary: 'the worker crashed: its pi left' }, true))
      .toMatch(/started a fresh worker[\s\S]*If that one crashes too/)
    expect(receiptText('#400', 'launch', { state: 'failed', summary: 'could not start a worker: no pi' })).toContain('tries again on every poll')
  })

  it('a result with a pull request links it and says the ticket now waits for it', () => {
    const text = receiptText('#400', 'worker', { state: 'ready', summary: 'renamed the button', pullRequests: ['https://github.com/o/r/pull/9'] })
    expect(text).toContain('**Pull request:** https://github.com/o/r/pull/9')
    expect(text).toContain('stays open until the pull request is merged or closed')
    expect(receiptText('#400', 'worker', { state: 'blocked', summary: 'x', question: 'Rebase?', pullRequests: ['https://github.com/o/r/pull/9'] }))
      .toMatch(/Pull request:\*\* https:\/\/github.com\/o\/r\/pull\/9[\s\S]*Question:\*\* Rebase\?/)
    expect(receiptText('#400', 'worker', { state: 'ready', summary: 'answered' }), 'no pull request, so the ticket ends here')
      .toMatch(/ends with the report[\s\S]*no pull request is open/)
  })

  it('several pull requests are numbered in merge order, point at their live status, and say they all hold the ticket', () => {
    const run = { state: 'ready', summary: 'kit and app', pullRequests: ['https://github.com/o/kit/pull/5', 'https://github.com/o/app/pull/9'] }
    const text = receiptText('#400', 'worker', run, false, 'https://github.com/o/r/issues/400#issuecomment-77')
    expect(text).toContain('**Pull requests, in merge order:**\n1. https://github.com/o/kit/pull/5\n2. https://github.com/o/app/pull/9')
    expect(text).toContain("Each one's state, kept current: https://github.com/o/r/issues/400#issuecomment-77")
    expect(text).toContain('until its pull requests are merged or closed; comments, reviews and each merge go to the worker')
    expect(text, 'never the singular for two').not.toContain('until the pull request is merged')
    expect(receiptText('#400', 'worker', run), 'before the status comment exists, no link').not.toContain('kept current')
  })

  it('the end of a pull request is said on the issue: done when merged, how to start again when closed', () => {
    const pr = (n: number, outcome: 'merged' | 'closed') => ({ url: `https://github.com/o/r/pull/${n}`, outcome })
    expect(pullEndText('#400', [pr(9, 'merged')])).toBe('#400 merged: https://github.com/o/r/pull/9. This ticket is done.')
    expect(pullEndText('#400', [pr(9, 'closed')])).toMatch(/closed without merging[\s\S]*A comment here starts the work again/)
    // A ticket opens as many pull requests as the work needs; the engine ends it on the last close, and that
    // one outcome must not be said about the pull request that merged.
    const mixed = pullEndText('#400', [pr(9, 'merged'), pr(12, 'closed')])
    expect(mixed).toMatch(/pull\/9 merged and https:\/\/github.com\/o\/r\/pull\/12 closed without merging/)
    expect(mixed).toMatch(/ends with the work that landed/)
  })

  it('the end of a pull request quotes the question nobody answered, because the ticket keeps none', () => {
    const pr = (n: number, outcome: 'merged' | 'closed') => ({ url: `https://github.com/o/r/pull/${n}`, outcome })
    expect(pullEndText('#400', [pr(9, 'closed')], undefined, 'Leave it closed, yes or no?'))
      .toMatch(/\*\*The question that was open when it ended:\*\* Leave it closed, yes or no\?$/)
    expect(pullEndText('#400', [pr(9, 'merged')], undefined)).toBe('#400 merged: https://github.com/o/r/pull/9. This ticket is done.')
  })

  it('a pull request end that leaves a check owed says the check still happens and the issue stays open', () => {
    const pr = (n: number, outcome: 'merged' | 'closed') => ({ url: `https://github.com/o/r/pull/${n}`, outcome })
    expect(pullEndText('#387', [pr(9, 'merged')], '2026-11-13T03:56:17.558Z')).toBe('#387: https://github.com/o/r/pull/9 merged. '
      + 'A fresh worker still makes the check the last one asked for at 03:56 UTC, and this issue stays open until it reports.')
    expect(pullEndText('#387', [pr(9, 'merged'), pr(12, 'closed')], '2026-11-13T03:56:17.558Z'))
      .toMatch(/^#387: https:\/\/github.com\/o\/r\/pull\/9 merged and https:\/\/github.com\/o\/r\/pull\/12 closed without merging\. A fresh worker/)
  })

  it('an outcome the router cannot see is never stated as one', () => {
    // Measured 2026-11-09 on board #309: the close the router held for a pull request in a repository it cannot read
    // came from a read that failed, and the board was told "closed without merging, so this ticket ends" about a pull
    // request that merged. A fact nobody observed is said as a fact, and a person acts on it.
    const blind = { url: 'https://github.com/o/r/pull/9', outcome: 'closed' as const, confirmed: false }
    const text = pullEndText('#400', [blind])
    expect(text).not.toMatch(/closed without merging/)
    expect(text).toMatch(/I cannot say how https:\/\/github\.com\/o\/r\/pull\/9 ended/)
    expect(text).toMatch(/Comment here when the work has landed/)
    // One observed merge and one pull request the router cannot read: the merged work stays a fact, and does not
    // drag the blind one's uncertainty over the sentence.
    const both = pullEndText('#400', [{ url: 'https://github.com/o/r/pull/9', outcome: 'merged' as const },
      { url: 'https://github.com/o/r/pull/12', outcome: 'closed' as const, confirmed: false }])
    expect(both).toMatch(/merged: https:\/\/github\.com\/o\/r\/pull\/9\. This ticket is done\./)
    expect(both).toMatch(/I cannot see https:\/\/github\.com\/o\/r\/pull\/12/)
    expect(both).not.toMatch(/pull\/12 closed without merging/)
  })

  describe('the state a report states is the state of the read it was written from (kmatzen/pi-superagent#180)', () => {
    // Measured 2026-12-01 on board #1261: the tracker's PR 432 merged at 03:16:39Z, and the receipt posted at 03:24:14Z said
    // "PR 432 sits open waiting for your merge click". The operator answered a question eight minutes moot.
    const URL432 = 'https://github.com/o/r/pull/432'
    const run = {
      state: 'ready',
      summary: 'Published the audit as a browser-tested report. PR 432 sits open waiting for your merge click.',
      pullRequests: [URL432],
    }
    const merged = [{ url: URL432, state: 'merged' as const, mergedAt: '2026-12-01T03:16:39Z', mergedBy: 'fleet-bot' }]

    it('a report that names a merged pull request says merged, and asks for no merge', () => {
      const text = receiptText('#1261', 'worker', run, false, undefined, false, merged)
      expect(text).toMatch(/\*\*Pull request:\*\* .*pull\/432 — merged at 03:16 UTC by fleet-bot/)
      expect(text).toMatch(/\*\*Already merged:\*\*/)
      expect(text, 'the ask the operator cannot act on is gone').not.toMatch(/merge click|waiting for your merge|stays open until the pull request is merged/i)
      expect(text, 'the finding survives the strike').toContain('Published the audit as a browser-tested report.')
    })

    it('a pull request the read finds still open keeps every word of its ask', () => {
      const open = [{ url: URL432, state: 'open' as const }]
      const text = receiptText('#1261', 'worker', run, false, undefined, false, open)
      expect(text).toContain('PR 432 sits open waiting for your merge click.')
      expect(text).toContain('stays open until the pull request is merged or closed')
      expect(text).not.toMatch(/Already merged/)
    })

    it('a read that failed is a memory, never a merge: the receipt is the one written before the read existed', () => {
      const blind = [{ url: URL432, state: 'unknown' as const }]
      expect(receiptText('#1261', 'worker', run, false, undefined, false, blind))
        .toBe(receiptText('#1261', 'worker', run))
    })

    it('one merged pull request of several does not strike the ask about the one still open', () => {
      const second = 'https://github.com/o/r/pull/478'
      const runs = { ...run, pullRequests: [URL432, second] }
      const text = receiptText('#1261', 'worker', runs, false, undefined, false,
        [{ url: URL432, state: 'merged' as const, mergedAt: '2026-12-01T03:16:39Z' }, { url: second, state: 'open' as const }])
      expect(text).toMatch(/1\. https:\/\/github\.com\/o\/r\/pull\/432 — merged at 03:16 UTC/)
      expect(text).toMatch(/2\. https:\/\/github\.com\/o\/r\/pull\/478$/m)
      expect(text).toContain('PR 432 sits open waiting for your merge click.')
      expect(text).not.toMatch(/Already merged/)
    })

    it('the merge ask is read as an ask, not as the word merge', () => {
      expect(mergeAsk('PR 432 sits open waiting for your merge click.')).toBe(true)
      expect(mergeAsk('The merge is yours.')).toBe(true)
      expect(mergeAsk('Ready for you to merge.')).toBe(true)
      expect(mergeAsk('This ticket stays open until the pull request is merged or closed.')).toBe(false)
      expect(mergeAsk('Merged and deployed; 922 tests passed.')).toBe(false)
      expect(mergeAsk('A person with rights pushes the branch.')).toBe(false)
    })
  })
})

