import { describe, expect, it } from 'vitest'
import { briefFor, pullBrief } from '../src/pi/router.ts'
import { limitsBrief, type WorkerLimits } from '../src/pi/worker-limits.ts'
import { receiptText } from '../src/pi/receipts.ts'
import { MAX_WAIT_S } from '../src/pi/workspace.ts'
import { DETAIL_BULLETS, HEAD_WORDS, LEAD_WORDS, REPORT_WRITING, SHAPE_RULE_TEXT } from '../src/pi/voice.ts'
import type { Mandate, Ticket } from '../src/core/index.ts'

const mandate = { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed' }, actor: { id: 'matzen' }, scope: 'open the proxy on 8080 only' } as unknown as Mandate

describe('the worker brief', () => {
  it('says the mandate in words: a worker starts its life reading this text', () => {
    const brief = briefFor({ id: 'T1', title: 'open the proxy', channels: [{ thread: '#7' }], mandate } as unknown as Ticket, '/wt/T1')
    expect(brief).toContain('Mandate: open the proxy on 8080 only')
    expect(brief).not.toContain('[object Object]')
  })

  it('prints the pass bar beside the scope, so the worker reads the bar its report is judged against', () => {
    const withBar = { ...mandate, bar: '`npm run check` green' } as unknown as Mandate
    const brief = briefFor({ id: 'T1', title: 'open the proxy', channels: [{ thread: '#7' }], mandate: withBar } as unknown as Ticket, '/wt/T1')
    expect(brief).toMatch(/Mandate: open the proxy on 8080 only\nPass bar: `npm run check` green/)
    expect(brief).toMatch(/Pass bar: `npm run check` green\nThe pass bar is what your report is judged against/)
  })

  // agent-inbox#2134: the brief's numbers are the checker's exports, so a brief promising 23 words beside a checker enforcing 30 cannot exist.
  it('renders the report shape from the checker\'s own constants, so the brief and the gate cannot drift', () => {
    const brief = briefFor({ id: 'T1', title: 'x', channels: [] } as unknown as Ticket, '/wt/T1')
    expect(brief, 'the brief carries the same rule text the refusal posts').toContain(SHAPE_RULE_TEXT)
    expect(brief, 'the lead cap is the checker\'s number, not a literal').toContain(`at most ${LEAD_WORDS} plain words`)
    expect(brief, 'the cap before Details is the checker\'s number').toContain(`at most ${HEAD_WORDS} words`)
    expect(brief, 'the Details bullet cap is the checker\'s number').toContain(`at most ${DETAIL_BULLETS} short bullets`)
  })

  // agent-inbox#2139: the #2134 constants-drift guard, applied to the CI-polling sentence.
  it('renders the wait cap from the guard\'s own constant, so the brief and longWait cannot drift', () => {
    const brief = briefFor({ id: 'T1', title: 'x', channels: [] } as unknown as Ticket, '/wt/T1')
    expect(brief, 'the CI-polling sentence quotes MAX_WAIT_S, not a literal').toContain(`then \`sleep ${MAX_WAIT_S}\` at most`)
    expect(brief, 'the guard sentence states the cap the code enforces, from the same constant').toContain(`refuses a blocking wait past ${MAX_WAIT_S} s`)
  })

  // agent-inbox#2140: the -j/-n figures are one computation over the measured limits, so a brief and its limits line cannot quote two fan-outs.
  it('renders one parallelism figure from the resolved limits, the same one limitsBrief prints', () => {
    const limits: WorkerLimits = { memoryMaxBytes: 4 * 1024 ** 3, cpuPercent: 200, tasksMax: 2048 }
    const group = { memoryMaxBytes: 11 * 1024 ** 3, cpuPercent: 1000 }
    const brief = briefFor({ id: 'T1', title: 'x', channels: [] } as unknown as Ticket, '/wt/T1', limits)
      + '\n' + limitsBrief(limits, group)
    const figures = [...brief.matchAll(/-(?:j|n)(\d+)/g)].map(m => Number(m[1]))
    expect(figures.length, 'the brief states parallelism figures at all').toBeGreaterThan(0)
    expect(new Set(figures).size, 'briefFor and limitsBrief render one figure, never two').toBe(1)
    expect(figures[0], 'the figure is one job per measured core, from limits.cpuPercent').toBe(2)
  })

  it('states no core-count literal when the deployment measures no limits', () => {
    const brief = briefFor({ id: 'T1', title: 'x', channels: [] } as unknown as Ticket, '/wt/T1')
    expect(brief, 'with no resolved limits to render, the sentence carries no number a constant owns').not.toMatch(/-(?:j|n)\d+/)
  })

  it('says so when a mandate written before bars carries none', () => {
    expect(briefFor({ id: 'T1', title: 'x', channels: [], mandate } as unknown as Ticket, '/wt/T1')).toContain('Pass bar: (the ticket text)')
  })

  it('still briefs a ticket whose mandate is missing', () => {
    expect(briefFor({ id: 'T2', title: 'no mandate', channels: [] } as unknown as Ticket, '/wt/T2')).toContain('Mandate: (the ticket text)')
    expect(briefFor({ id: 'T2', title: 'x', channels: [] } as unknown as Ticket, '/wt/T2'), 'reports in plain words')
      .toContain(REPORT_WRITING)
    expect(briefFor({ id: 'T2', title: 'x', channels: [] } as unknown as Ticket, '/wt/T2'), 'a handover report is the last act')
      .toMatch(/A ready or blocked report is your last act[\s\S]*finish every\s+change first, then report, then end your turn/)
    expect(briefFor({ id: 'T2', title: 'ci', channels: [] } as unknown as Ticket, '/wt/T2'), 'how to wait on CI without going deaf')
      .toContain('poll it one step per command')
    expect(briefFor({ id: 'T2', title: 'en', channels: [] } as unknown as Ticket, '/wt/T2'), 'English, whatever the model thinks in')
      .toMatch(/Write in English: every pull request title and body[\s\S]*whatever language you think in/)
    expect(briefFor({ id: 'T2', title: 'watch', channels: [] } as unknown as Ticket, '/wt/T2'), 'someone always watches')
      .toMatch(/Someone always watches what you start[\s\S]*report waiting\s+with wakeInMinutes/)
    expect(briefFor({ id: 'T2', title: 'close', channels: [] } as unknown as Ticket, '/wt/T2'), 'the router closes the issue')
      .toMatch(/Never write a closing keyword for this ticket's issue[\s\S]*Write "Part of"/)
    expect(briefFor({ id: 'T2', title: 'signals', channels: [] } as unknown as Ticket, '/wt/T2'), 'a worker may not end the router it did not start')
      .toMatch(/Signal only a process you started in this run[\s\S]*never pkill a process by name/)
    expect(briefFor({ id: 'T2', title: 'signals', channels: [] } as unknown as Ticket, '/wt/T2'), 'the brief tells the worker the guard enforces the rule now, so prose and code agree')
      .toMatch(/the guard enforces it now: pkill, pgrep and killall are refused[\s\S]*no pid file this run wrote names/)
    expect(briefFor({ id: 'T2', title: 'state dir', channels: [] } as unknown as Ticket, '/wt/T2'), 'the live state directory is not the worker\'s to drive')
      .toMatch(/never run superagent status,[\s\S]*start, stop, restart or remedy against it/)
  })
})

describe('how work reaches a repository', () => {
  it('asks for a pull request when the worker can push, and for a branch when it cannot', () => {
    // Measured 2026-11-10 with the isolated worker HOME: `gh api user` answers "please run gh auth login",
    // so the old brief sent every code ticket to a step it had no way to finish.
    expect(pullBrief('o/r#7')).toContain('gh pr create')
    expect(pullBrief('o/r#7')).toContain('Closes o/r#7')
    const isolated = pullBrief(undefined, false)
    expect(isolated).toContain('no GitHub access')
    expect(isolated).not.toContain('gh pr create')
  })

  it('asks for every pull request of a multi-repository change, whose merge order the board computes', () => {
    expect(pullBrief('o/r#7')).toMatch(/comments on the code numbered: answer every number[\s\S]*list each number with what you did[\s\S]*a ready report is refused while the newest human review has a numbered comment with no reply on\s+GitHub and no number named in the report/)
    expect(pullBrief('o/r#7')).toMatch(/several pull requests,\s+in one repository or across several, list every one in pullRequests: the board computes the merge order/)
  })

  it('says who can merge, from a read, and never asks for a click the fleet arms (kmatzen/pi-superagent#180)', () => {
    // Measured 2026-12-01: a worker's own pull request merged at 03:16:39Z, and its 03:24:14Z report asked the
    // operator for the merge click. The brief is where that sentence is written, so it is where it is forbidden.
    const brief = pullBrief('o/r#7')
    expect(brief).toMatch(/Say who can merge from what you checked, not from what you assume/)
    expect(brief).toMatch(/gh pr view <url> --json state,mergedAt,autoMergeRequest/)
    expect(brief).toMatch(/auto-merge is enabled the fleet merges green\s+pull requests: arm it with `gh pr merge <n> --auto`/)
    expect(brief).toMatch(/prove the arming by\s+reading `autoMergeRequest` back non-null/)
    expect(brief).toMatch(/Never ask a person for a merge\s+click you are allowed to arm/)
    expect(brief).toMatch(/Ask a person to merge only where auto-merge is off and your account cannot merge/)
    expect(brief, 'a report states the state of the read it was written from')
      .toMatch(/state as read while you write it, not as read when you last looked/)
    expect(brief).toMatch(/merged while you worked is reported merged and asks no\s+one for anything/)
    expect(pullBrief(undefined, false), 'a worker with no GitHub is told nothing about merges')
      .not.toMatch(/auto-merge is enabled the fleet merges/)
  })

  it('says so at the start when the credential reads the repository but cannot push to it', () => {
    // Measured 2026-12-01: five tickets on a personal repository ran their whole run and then stalled here.
    const patch = pullBrief('o/r#7', 'patch-and-receipt')
    expect(patch).toMatch(/cannot push/)
    expect(patch, 'the first route is a fork, which reaches GitHub without the target\'s write rights').toContain('gh repo fork')
    expect(patch, 'the second route leaves a branch the router publishes').toContain('`branch`')
    expect(patch, 'with neither route, a person owes the grant, so the ticket says blocked').toMatch(/report blocked/)
    expect(patch, 'a bundle is not a route out of a read-only upstream (agent-inbox#1504)')
      .toMatch(/Never a third route[\s\S]*git bundle/)
    expect(patch).not.toContain('Closes o/r#7')
    // Backward compatibility: the old two-way call keeps its exact behaviour.
    expect(pullBrief('o/r#7', true)).toBe(pullBrief('o/r#7'))
  })

  it('refuses a local archive as delivery on every route, and names the fork when the upstream is read-only', () => {
    expect(pullBrief('o/r#7')).toMatch(/will not take your push, fork it and open the pull request from the fork/)
    expect(pullBrief('o/r#7')).toMatch(/Never a git bundle, a patch archive, or a path on this box/)
    expect(pullBrief(undefined, false), 'a worker with no GitHub at all ends blocked, not ready')
      .toMatch(/not delivered: report blocked/)
    expect(pullBrief(undefined, false)).not.toMatch(/report ready with `branch`/)
  })

  it('tells a worker the disk is shared and what never belongs on it', () => {
    const brief = briefFor({ id: 'T3', title: 'x', channels: [] } as unknown as Ticket, '/wt/T3')
    expect(brief).toMatch(/never download model weights, datasets or checkpoints\s+onto it/)
    expect(brief).toMatch(/Before a ready report delete what you made that is not code/)
    expect(brief).toMatch(/Write scratch to \$TMPDIR, which is inside your workspace/)
    expect(brief).toMatch(/the bash guard\s+refuses a command that spells out a \/tmp path/)
  })
})

describe('the patch a person pushes', () => {
  const published = {
    url: 'https://github.com/fleet/patches/tree/fleet/T1/fix-x', cloneUrl: 'https://github.com/fleet/patches.git',
    remote: 'fleet/patches', ref: 'fleet/T1/fix-x', sha: 'a1b2c3d4e5f6a1b2', branch: 'fix/x',
  }

  it('names the branch, and says it is on the box only when nothing published it', () => {
    const text = receiptText('#1304', 'worker', {
      state: 'ready', summary: 'the fix is committed, a human pushes it', branch: 'fix/report-freshness', workspace: '/work/T1',
    })
    expect(text).toMatch(/\*\*Patch, not delivered:\*\* branch `fix\/report-freshness` in `\/work\/T1`, on this box only\./)
    expect(receiptText('#1', 'worker', { state: 'ready', summary: 'x', branch: 'b' })).toMatch(/branch `b` in this ticket's workspace/)
    expect(receiptText('#1', 'worker', { state: 'ready', summary: 'x' })).not.toMatch(/Patch, /)
    // A branch name cannot forge receipt formatting.
    expect(receiptText('#1', 'worker', { state: 'ready', summary: 'x', branch: 'a`b c' })).toContain('branch `abc`')
  })

  it('names the branch on every report that hands work over, including the paste wait (main #199 + #1304)', () => {
    const paste = { state: 'waiting', summary: 'paste the token here and I continue', branch: 'feat/x', workspace: '/work/T1' }
    const text = receiptText('#1304', 'worker', paste)
    expect(text).toMatch(/accepted at any hour/)
    expect(text).toMatch(/branch `feat\/x` in `/)
    expect(receiptText('#1', 'worker', { state: 'failed', summary: 'red', branch: 'b', workspace: '/w' })).toMatch(/branch `b`/)
    expect(receiptText('#1', 'worker', { state: 'blocked', summary: 'x', question: 'Q?', branch: 'b', workspace: '/w' })).toMatch(/branch `b`/)
  })

  it('names a published patch by its GitHub link, and ends the ticket on it (#1504)', () => {
    const text = receiptText('#1504', 'worker', {
      state: 'ready', summary: 'the fix is committed and published', branch: 'fix/x', workspace: '/work/T1', patch: published,
    })
    expect(text).toMatch(/\*\*Patch, published:\*\* \[`fleet\/T1\/fix-x`\]\(https:\/\/github\.com\/fleet\/patches\/tree\/fleet\/T1\/fix-x\)/)
    expect(text).toContain('`git fetch https://github.com/fleet/patches.git fleet/T1/fix-x && git checkout -b fix/x FETCH_HEAD`')
    expect(text, 'a path on the box is not in a receipt that names GitHub').not.toContain('/work/T1')
    expect(text).toMatch(/lands when a person pushes/)
  })

  it('leads with the pull request when the router opened one, and keeps the fetch (agent-inbox#1504)', () => {
    const text = receiptText('#1504', 'worker', {
      state: 'ready', summary: 'the fix is committed and published', branch: 'fix/x', workspace: '/work/T1',
      patch: { ...published, url: 'https://github.com/fleet/patches/pull/77' },
    })
    expect(text).toMatch(/\*\*Pull request:\*\* \[`fleet\/patches#77`\]\(https:\/\/github\.com\/fleet\/patches\/pull\/77\)/)
    expect(text).toContain('opens `fleet/T1/fix-x`')
    expect(text, 'the fetch travels too, because a pull request can be closed').toContain('git fetch https://github.com/fleet/patches.git fleet/T1/fix-x')
    expect(text, 'a receipt that names a pull request cannot say none is open').not.toMatch(/no pull request is open/)
    expect(text).toMatch(/merges on review like any other/)
  })

  it('says so when the patch reached no GitHub, and refuses to end the ticket on a file (#1504)', () => {
    const text = receiptText('#1504', 'worker', {
      state: 'ready', summary: 'the fix is committed', branch: 'fix/x', workspace: '/work/T1',
      patch: { file: '/state/patches/T1/a1b2c3d4e5f6.bundle', sha: 'a1b2c3d4e5f6a1b2', branch: 'fix/x' },

    })
    expect(text).toMatch(/No GitHub copy exists/)
    expect(text).toContain('`/state/patches/T1/a1b2c3d4e5f6.bundle`')
    expect(text, 'a ticket whose work is a file on a swept disk is not finished').toMatch(/does not end with the report/)
    expect(text).not.toMatch(/this issue closes with it/)
    // A report with no patch keeps the ending it had before this existed.
    expect(receiptText('#1', 'worker', { state: 'ready', summary: 'x' })).toMatch(/nothing runs it now/)
  })
})
