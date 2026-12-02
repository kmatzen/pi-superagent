import { describe, expect, it } from 'vitest'
import { passBar, statedBar } from '../src/core/bar.ts'

/** A GitHub issue as the source spells its trigger text: the title, then the body. */
const issue = (title: string, body = ''): string => `${title}${body ? `\n\n${body}` : ''}`

describe('the pass bar of an ask', () => {
  it('keeps the bar the ask writes for itself, and only that section', () => {
    const ask = issue('Add a pass bar to the mandate', [
      '## Scope', '', 'Extend Mandate with a bar.', '',
      '## Pass bar (the acceptance this ticket must meet)', '', '- `npm run check` green', '- formatter clean on changed files', '',
      '## Not in scope', '', 'The board.',
    ].join('\n'))
    expect(statedBar(ask)).toBe('`npm run check` green; formatter clean on changed files')
    expect(passBar(ask), 'the scope and the exclusions are not the bar').not.toContain('The board')
  })

  it('takes a Done when line as the bar', () => {
    expect(passBar(issue('Board loads fast', 'Today it takes ten seconds.\n\nDone when the board paints in under a second.')))
      .toBe('Done when the board paints in under a second.')
  })

  it('derives one from the ask\'s own words when the ask states none', () => {
    const bar = passBar(issue('Retry the deploy when the runner is busy', 'A queued run dies on the first slot race.'))
    expect(bar).toMatch(/^Done when /)
    expect(bar).toContain('Retry the deploy when the runner is busy')
    expect(bar, 'a bar a worker can be judged against names the check and the proof').toMatch(/proved by the checks[\s\S]*command and its result named in the report/)
  })

  it('derives one when the ask names a bar section and leaves it empty', () => {
    expect(passBar('Fix the tab\n\n## Pass bar\n\n## Not in scope\n\nnothing at all')).toContain('Fix the tab')
  })

  it('names no bar for an ask with nothing in it, which is what the accept gate refuses', () => {
    expect(passBar('')).toBe('')
    expect(passBar('  \n\n \n')).toBe('')
    expect(passBar('Fix'), 'one word names no change to aim at').toBe('')
    expect(passBar('#1234\n\nhttps://example.com/a/b\n\n![badge](x)')).toBe('')
  })

  it('clips a bar long enough to bury the brief', () => {
    const bar = passBar(issue('Fix it', `## Pass bar\n\n${'word '.repeat(300)}`))
    expect(bar.endsWith('…'), 'the cut says the rest is on the ask').toBe(true)
    expect(bar.length).toBeLessThanOrEqual(601)
  })
})
