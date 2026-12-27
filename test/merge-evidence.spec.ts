import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  CI_STATE, evidenceProblems, evidenceLines, mergeSurfaceProblems, mergeEvidenceTool, namedCommentNumbers,
  reviewCoverageProblems, testLine, trunkChecksState, type LatestHumanReview, type PullEvidence,
} from '../src/pi/merge-evidence.ts'
import { workerRole, type WorkerPi } from '../src/pi/worker-role.ts'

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

  // 38 of the 83 repositories the fleet reaches report no checks at all, so green checks ask for a fact they lack (agent-inbox#1641).
  describe('a repository that runs no build', () => {
    const buildless = (over: Partial<PullEvidence> = {}) => pr({ ci: CI_STATE.none, trunkCi: 'none', ...over })

    it('is proven by the runner receipt, and the readback says why', () => {
      expect(evidenceProblems(buildless(), 'u'), 'no build anywhere, and a suite receipt that ran').toBeUndefined()
      expect(evidenceLines(buildless()).join('\n'))
        .toMatch(/CI: nowhere to be found at head c0ffee1[\s\S]*runs no build[\s\S]*agent-inbox#1641/)
    })

    it('still has to show a receipt, because the rule widens what proves and never drops the proof', () => {
      expect(evidenceProblems(buildless({ body: 'Fix the router wake.' }), 'u')!.missing.join('; '))
        .toMatch(/no `Test: <command> -> <last output line>` line/)
      expect(evidenceProblems(buildless({ body: 'Test: npm test' }), 'u')!.missing.join('; '))
        .toMatch(/names a command and no result/)
    })

    it('is not the receipt\'s case where the trunk runs a build, where the trunk is unread, or where a build is running', () => {
      expect(evidenceProblems(buildless({ trunkCi: 'checks' }), 'u')!.missing.join('; '))
        .toMatch(/are nowhere to be found[\s\S]*trunk reads `checks`[\s\S]*proves a run, not a build/)
      expect(evidenceProblems(buildless({ trunkCi: 'unknown' }), 'u')!.missing.join('; '))
        .toMatch(/trunk reads `unknown`/)
      expect(evidenceProblems(buildless({ ci: CI_STATE.pending }), 'u')!.missing.join('; '))
        .toMatch(/are still running, not green/)
    })

    it('names the trunk read it made, so the readback shows the proof and not a bare nowhere', () => {
      expect(evidenceLines(buildless({ trunkCi: 'checks' })).join('\n'))
        .toMatch(/nowhere to be found[\s\S]*trunk checks read checks/)
    })
  })

  it('reads the trunk for a build, and calls an unreadable one unknown rather than absent', async () => {
    const trunk = (nodes: unknown) => async () =>
      ({ data: { repository: { defaultBranchRef: { target: { history: { nodes } } } } } } as unknown)
    const roll = (state: string | null) => ({ statusCheckRollup: state ? { state } : null })
    expect(await trunkChecksState('o/r', trunk([roll(null), roll(null)]))).toBe('none')
    expect(await trunkChecksState('o/r', trunk([roll(null), roll('SUCCESS')]))).toBe('checks')
    expect(await trunkChecksState('o/r', trunk([])), 'an empty history says nothing about a build').toBe('unknown')
    expect(await trunkChecksState('o/r', async () => { throw new Error('gh: HTTP 404') })).toBe('unknown')
    expect(await trunkChecksState('o/r', async () => null)).toBe('unknown')
  })
})

// agent-inbox#2130: a report saying "addressed the review" used to answer a numbered review by its own word.
describe('the review coverage a ready report has to show', () => {
  const review = (over: Partial<LatestHumanReview> = {}): LatestHumanReview => ({
    reviewId: 55, author: 'kmatzen', state: 'CHANGES_REQUESTED', at: '2026-12-20T10:00:00Z',
    comments: [{ id: 901, path: 'src/a.ts', line: 10 }, { id: 902, path: 'src/b.ts', line: 20 }, { id: 903, path: 'src/c.ts', line: 30 }],
    answered: [901], ...over,
  })

  it('names each numbered comment the report and GitHub both leave unanswered', async () => {
    const problems = await reviewCoverageProblems(['https://github.com/o/r/pull/12'], async () => review(),
      'answered the review: comment 1 fixed, comment 2 declined — the guard is needed')
    expect(problems).toHaveLength(1)
    expect(problems[0]!.missing.join('; ')).toContain('comment 3 unanswered')
    expect(problems[0]!.missing.join('; '), 'the answered numbers are not named as problems')
      .not.toMatch(/comment [12] unanswered/)
  })

  it('passes the report whose every number is answered — a reply on GitHub, or the number named in the report', async () => {
    expect(await reviewCoverageProblems(['https://github.com/o/r/pull/12'], async () => review({ answered: [901, 903] }),
      'comment 2 declined: the caller already guards it')).toEqual([])
    expect(await reviewCoverageProblems(['https://github.com/o/r/pull/12'], async () => review({ answered: [] }),
      '1. fixed the wake\n2. declined, guarded upstream\n3. fixed the mask')).toEqual([])
  })

  it('says so when the reviews are unreadable, because an uncounted review proves no coverage', async () => {
    const problems = await reviewCoverageProblems(['https://github.com/o/r/pull/12'], async () => undefined, 'all answered')
    expect(problems[0]!.missing.join(' ')).toMatch(/reviews? .*not readable/i)
  })

  it('says nothing when no human review asked anything, and skips a URL the router cannot follow', async () => {
    const calls: string[] = []
    const counting = async (_repo: string, n: number) => { calls.push(String(n)); return review({ comments: [], answered: [] }) }
    expect(await reviewCoverageProblems([], counting, 'done')).toEqual([])
    expect(await reviewCoverageProblems(['https://github.example-corp.com/o/r/pull/9'], counting, 'done')).toEqual([])
    expect(await reviewCoverageProblems(['https://github.com/o/r/pull/12'], counting, 'done')).toEqual([])
    expect(await reviewCoverageProblems(['https://github.com/o/r/pull/12'], async () => undefined, 'done'),
      'a pull request with no human review has no numbers to answer — an empty read is not an unreadable one')
      .toEqual([])
  })

  it('reads the numbers the report lists: `comment 3`, `comments 1 and 2`, `#3`, and an enumerated `2.` line', () => {
    expect([...namedCommentNumbers('comment 1 fixed, comment 2 declined')]).toEqual([1, 2])
    expect([...namedCommentNumbers('comments 1 and 2 are in; #3 answers the mask point')]).toEqual([1, 2, 3])
    expect([...namedCommentNumbers('1. fixed\n2. declined\n3. fixed')]).toEqual([1, 2, 3])
    expect([...namedCommentNumbers('the suite printed 1485 passed in 41s')], 'a count of tests is not a comment number').toEqual([])
    expect([...namedCommentNumbers('follow issue #34 for the carrier')], '#34 is not number 3').not.toContain(3)
  })
})

describe('the ready report a numbered review can refuse', () => {
  const dirs: string[] = []
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'merge-cov-')); dirs.push(d); return d }
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
  const lines = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>) : []

  function fakePi() {
    const handlers = new Map<string, Array<(event?: unknown) => unknown>>()
    const tools: Array<{ name: string; execute: (id: string, args: Record<string, unknown>) => unknown }> = []
    const pi: WorkerPi = {
      registerTool: tool => { tools.push(tool) },
      on: (event, handler) => { handlers.set(event, [...(handlers.get(event) ?? []), handler]) },
      sendUserMessage: () => undefined,
    }
    const emit = (event: string, payload?: unknown) => (handlers.get(event) ?? []).map(h => h(payload))
    return { pi, tools, emit }
  }

  const ROLLED = { data: { repository: { object: { statusCheckRollup: { state: 'SUCCESS' } } } } }
  const pullRow = {
    number: 12, draft: false, merged: false, mergeable: true, mergeable_state: 'clean',
    head: { sha: 'c0ffee1234567890' }, auto_merge: { merge_method: 'squash' }, user: { login: 'matzenbot_adobe', type: 'User' },
    body: 'Fix the router wake.\n\nTest: npm test -> 1485 passed (1485)\n',
  }
  const humanReview = { id: 55, submitted_at: '2026-12-20T10:00:00Z', state: 'CHANGES_REQUESTED', body: 'three points', user: { login: 'kmatzen', type: 'User' } }
  const onTheCode = [
    { id: 901, path: 'src/a.ts', line: 10, user: { login: 'kmatzen' } },
    { id: 902, path: 'src/b.ts', line: 20, user: { login: 'kmatzen' } },
    { id: 903, path: 'src/c.ts', line: 30, user: { login: 'kmatzen' } },
  ]

  const coveragePane = (dir: string, replies: { id: number; in_reply_to_id: number }[]) => {
    const f = fakePi()
    const gh = async (args: string[]) => {
      const joined = args.join(' ')
      if (joined.includes('defaultBranchRef')) return JSON.stringify({ data: { repository: { defaultBranchRef: { target: { history: { nodes: [{ statusCheckRollup: null }] } } } } } })
      if (args[1] === 'graphql') return JSON.stringify(ROLLED)
      const path = String(args[1] ?? '')
      if (path.startsWith('repos/o/r/pulls/12/reviews/55/comments')) return JSON.stringify(onTheCode)
      if (path.startsWith('repos/o/r/pulls/12/reviews/')) return JSON.stringify([])
      if (path.startsWith('repos/o/r/pulls/12/reviews')) return JSON.stringify([humanReview])
      if (path.startsWith('repos/o/r/pulls/12/comments')) return JSON.stringify([...onTheCode, ...replies])
      return JSON.stringify(pullRow)
    }
    workerRole(f.pi, {
      PI_SUPERAGENT_ROLE: 'worker', PI_SUPERAGENT_WORKER_DIR: dir, PI_SUPERAGENT_MERGE_SURFACE: 'true',
      PI_SUPERAGENT_HOME_REPO: 'o/r', PI_REPORT_JUDGE: 'off',
    }, 1000, 1000, { gh })
    return f
  }

  // The gate holds the report while GitHub is read; the verdict arrives on the next call — the judge's shape.
  const reportGate = async (f: ReturnType<typeof fakePi>, said: string) => {
    const call = () => f.emit('tool_call', {
      toolName: 'ticket_report',
      input: { state: 'ready', summary: said, pullRequests: ['https://github.com/o/r/pull/12'] },
    })
    let verdicts = call()
    for (let i = 0; i < 8; i++) {
      await new Promise(resolve => setTimeout(resolve, 0))
      verdicts = call()
      if (!(verdicts.filter(Boolean) as Array<{ reason: string }>).some(v => /being read from GitHub/.test(v.reason))) break
    }
    return verdicts
  }

  const said = 'addressed the review: comment 1 fixed, comment 2 declined — the caller guards it'

  it('refuses the ready report whose newest CHANGES_REQUESTED review has a numbered comment unanswered', async () => {
    const dir = tmp()
    const f = coveragePane(dir, [{ id: 910, in_reply_to_id: 901 }])
    const verdicts = await reportGate(f, said)
    const block = verdicts.find(v => (v as { block?: boolean } | undefined)?.block) as { reason: string } | undefined
    expect(block, 'replies on 1 and a report naming 1 and 2 do not answer 3').toBeTruthy()
    expect(block!.reason).toContain('comment 3 unanswered')
    expect(lines(join(dir, 'reports.jsonl')), 'nothing reaches the router over an unanswered number').toEqual([])
  })

  it('passes the same report once a reply to comment 3 lands on GitHub', async () => {
    const dir = tmp()
    const f = coveragePane(dir, [{ id: 910, in_reply_to_id: 901 }, { id: 911, in_reply_to_id: 903 }])
    const verdicts = await reportGate(f, said)
    expect(verdicts.filter(v => v), 'a reply answers the number; the merge surface reads green').toEqual([])
    f.tools.find(t => t.name === 'ticket_report')!.execute('c1', { state: 'ready', summary: said, pullRequests: ['https://github.com/o/r/pull/12'] })
    expect(lines(join(dir, 'reports.jsonl')).at(-1)).toMatchObject({ state: 'ready' })
  })
})
