import { describe, expect, it } from 'vitest'
import { evidenceProblems, evidenceLines, mergeSurfaceProblems, mergeEvidenceTool, testLine, type PullEvidence } from '../src/pi/merge-evidence.ts'

/** A pull request as GitHub answers for it, with every field a read. */
const pr = (over: Partial<PullEvidence> = {}): PullEvidence => ({
  repo: 'o/r', number: 12, headSha: 'c0ffee1234567890', checksSha: 'c0ffee1234567890',
  merged: false, draft: false, mergeable: true, mergeState: 'clean', ci: 'success',
  autoMergeArmed: true, body: 'Fix the router wake.\n\nTest: npm test -> 1485 passed (1485)\n', ...over,
})
const read = (e: PullEvidence | undefined) => async () => e

describe('the merge surface a ready report has to cite', () => {
  it('takes the fleet evidence line out of the pull request body, command and last line apart', () => {
    expect(testLine('Test: remote-build -- uv run pytest -q tests/ -> 36 passed in 41s'))
      .toEqual({ line: 'Test: remote-build -- uv run pytest -q tests/ -> 36 passed in 41s',
        command: 'remote-build -- uv run pytest -q tests/', result: '36 passed in 41s' })
    expect(testLine('Body\n\n> test: pnpm test -> 12 passed\n'))
      .toMatchObject({ command: 'pnpm test', result: '12 passed' })
    expect(testLine('I tested it locally and it works.')).toBeUndefined()
    expect(testLine('Test: uv run pytest -q tests/')).toMatchObject({ command: 'uv run pytest -q tests/' })
    expect(testLine('Test: uv run pytest -q tests/')!.result, 'a command with no result pasted after it is not a test run').toBeUndefined()
  })

  it('passes the link whose test, checks and arming it can read, and names each fact that is missing', () => {
    expect(evidenceProblems(pr(), 'u'), 'a tested, green, armed link is the merge the report claims').toBeUndefined()
    expect(evidenceProblems(pr({ body: 'Fix the router wake.' }), 'u')!.missing.join('; '))
      .toMatch(/no `Test: <command> -> <last output line>` line/)
    expect(evidenceProblems(pr({ ci: 'failure' }), 'u')!.missing.join('; ')).toMatch(/are failure, not green/)
    expect(evidenceProblems(pr({ autoMergeArmed: false }), 'u')!.missing.join('; '))
      .toMatch(/auto-merge is not armed[\s\S]*--auto --squash[\s\S]*autoMergeRequest/)
    expect(evidenceProblems(pr({ mergeable: false, mergeState: 'dirty' }), 'u')!.missing.join('; '))
      .toMatch(/not mergeable \(dirty\)/)
    expect(evidenceProblems(pr({ draft: true, ci: 'unknown' }), 'u')!.missing.join('; ')).toMatch(/draft/)
  })

  it('says so when GitHub answers nothing, because an unread pull request proves nothing about a merge', async () => {
    const problems = await mergeSurfaceProblems(['https://github.com/o/r/pull/12'], read(undefined))
    expect(problems).toHaveLength(1)
    expect(problems[0]!.missing.join(' ')).toMatch(/GitHub was not readable/)
  })

  it('says nothing about a report that names no pull request, and skips a URL the router cannot follow', async () => {
    const calls: string[] = []
    const counting = async (_repo: string, n: number) => { calls.push(String(n)); return pr() }
    expect(await mergeSurfaceProblems([], counting)).toEqual([])
    expect(await mergeSurfaceProblems(['https://github.example-corp.com/o/r/pull/9'], counting)).toEqual([])
    expect(calls, 'an unreadable URL is report-tool.ts\'s refusal to make, in its own words').toEqual([])
    await mergeSurfaceProblems(['https://github.com/o/r/pull/12/'], counting)
    expect(calls, 'the trailing slash the router follows is the same link here').toEqual(['12'])
  })

  it('is the read the worker can run for itself, and the arm verb arms with the repository named', async () => {
    const calls: string[][] = []
    const armed: string[] = []
    const tool = mergeEvidenceTool(async (repo, n) => {
      calls.push([repo, String(n)])
      return pr({ autoMergeArmed: armed.length > 0 })
    }, { repo: 'o/r' }, async (repo, n, method) => { armed.push(`${repo}#${n}/${method}`); return 'auto-merge set to squash' })
    const checked = await tool.execute('c1', { pullRequest: 'https://github.com/o/r/pull/12' })
    expect(checked.content[0]!.text).toMatch(/test: npm test -> 1485 passed \(1485\)/)
    expect(checked.content[0]!.text).toMatch(/CI: success at head c0ffee1/)
    expect(checked.content[0]!.text).toMatch(/merge: NOT ARMED/)
    expect(checked.content[0]!.text).toMatch(/not ready to report/)
    expect(calls).toEqual([['o/r', '12']])

    const arm = await tool.execute('c2', { action: 'arm', pullRequest: '#12' })
    expect(arm.content[0]!.text).toMatch(/arm said: auto-merge set to squash/)
    expect(arm.content[0]!.text).toMatch(/merge: auto-merge armed/)
    expect(arm.content[0]!.text).toMatch(/ready: a merge claim naming this pull request is supported/)
    expect(armed, 'the repo goes on the command line: a bare `gh pr merge` arms the checkout\'s own pull request (#1427)')
      .toEqual(['o/r#12/squash'])
    expect(calls.at(-1), 'the proof is the read that follows the arm, not the arm\'s own word')
      .toEqual(['o/r', '12'])
  })

  it('refuses the arm verb where no credential arms, and a bare number where no repository is known', async () => {
    const tool = mergeEvidenceTool(read(pr()), {}, undefined)
    expect((await tool.execute('c1', { action: 'arm', pullRequest: 'https://github.com/o/r/pull/12' })).isError).toBe(true)
    const bare = await tool.execute('c2', { pullRequest: '#12' })
    expect(bare.isError, 'a number with no repository names no pull request, so it reads nothing').toBe(true)
    expect(bare.content[0]!.text).toMatch(/not a pull request URL/)
  })

  it('shows the head the checks belong to, so a green read cannot name a commit that has moved', () => {
    expect(evidenceLines(pr({ headSha: 'deadbeef99999999', checksSha: 'c0ffee1234567890' })).join('\n'))
      .toMatch(/CI: success at head c0ffee1[\s\S]*head has moved to deadbee/)
  })
})
