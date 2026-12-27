import { describe, expect, it } from 'vitest'
import { closesBoardIssue } from '../src/pi/closing.ts'

const HOME = 'acme/board'

describe('closing keywords for board issues', () => {
  it('finds every form GitHub honours for an issue of the board', () => {
    expect(closesBoardIssue('## Summary\n\nCloses acme/board#340', HOME)).toBe('Closes acme/board#340')
    expect(closesBoardIssue('fixes: acme/board#12', HOME)).toBe('fixes: acme/board#12')
    expect(closesBoardIssue('Resolved https://github.com/acme/board/issues/7', HOME)).toBeTruthy()
    expect(closesBoardIssue('CLOSE Acme/Board#5', HOME), 'GitHub reads names in any case').toBeTruthy()
  })

  it('leaves alone a plain reference, another repository, and prose', () => {
    expect(closesBoardIssue('Part of acme/board#340', HOME)).toBeUndefined()
    expect(closesBoardIssue('Closes #1234', HOME), 'prose publishes nothing: no command, no merge, no close').toBeUndefined()
    expect(closesBoardIssue('Closes acme/models#1234', HOME)).toBeUndefined()
    expect(closesBoardIssue('This closes the loop on acme/board board work.', HOME)).toBeUndefined()
    expect(closesBoardIssue('Closes acme/board#340', ''), 'no board, nothing to protect').toBeUndefined()
  })

  // agent-inbox#2135: a publishing command runs in the home checkout, so GitHub resolves a bare `Closes #340` against home on merge.
  it('refuses a bare closing reference in a publishing command that lands in the home repository', () => {
    expect(closesBoardIssue('git commit -m "Closes #340"', 'kmatzen/pi-superagent')).toBe('Closes #340')
    expect(closesBoardIssue('git commit -m "Fixes: #12"', HOME)).toBe('Fixes: #12')
    expect(closesBoardIssue('gh pr create --title Layer --body "Resolves #7"', HOME)).toBe('Resolves #7')
    expect(closesBoardIssue('gh pr create --repo acme/board --body "Closes #7"', HOME), 'an explicit --repo naming home targets home').toBe('Closes #7')
  })

  it('leaves a bare closing reference alone when the command publishes to a foreign repository', () => {
    expect(closesBoardIssue('gh pr create --repo acme/models --body "Closes #999"', HOME), 'the foreign repository owns that number').toBeUndefined()
    expect(closesBoardIssue('git commit -m "Closes #999"', ''), 'no board, nothing to protect').toBeUndefined()
  })
})
