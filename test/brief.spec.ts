import { describe, expect, it } from 'vitest'
import { briefFor, pullBrief } from '../src/pi/router.ts'
import { receiptText } from '../src/pi/receipts.ts'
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

  it('says so when a mandate written before bars carries none', () => {
    expect(briefFor({ id: 'T1', title: 'x', channels: [], mandate } as unknown as Ticket, '/wt/T1')).toContain('Pass bar: (the ticket text)')
  })

  it('still briefs a ticket whose mandate is missing', () => {
    expect(briefFor({ id: 'T2', title: 'no mandate', channels: [] } as unknown as Ticket, '/wt/T2')).toContain('Mandate: (the ticket text)')
    expect(briefFor({ id: 'T2', title: 'x', channels: [] } as unknown as Ticket, '/wt/T2'), 'reports in plain words')
      .toMatch(/Write the summary for the person who asked, in the words they use\. It is checked before it is posted and refused unless line 1/)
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

  it('asks for every pull request of a multi-repository change, in the order a person merges them', () => {
    expect(pullBrief('o/r#7')).toMatch(/comments on the code numbered: answer every number[\s\S]*list each number with what you did/)
    expect(pullBrief('o/r#7')).toMatch(/several pull requests,\s+in one repository or across several, list every one in pullRequests in the order a person should merge them/)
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
    expect(patch).toMatch(/a patch and a receipt/)
    expect(patch).toMatch(/A person with rights pushes it/)
    expect(patch).toContain('`branch`')
    expect(patch).toContain('git -C <workspace> push origin <branch>')
    expect(patch).not.toContain('gh pr create')
    expect(patch).not.toContain('Closes o/r#7')
    // Backward compatibility: the old two-way call keeps its exact behaviour.
    expect(pullBrief('o/r#7', true)).toBe(pullBrief('o/r#7'))
  })

  it('tells a worker the disk is shared and what never belongs on it', () => {
    const brief = briefFor({ id: 'T3', title: 'x', channels: [] } as unknown as Ticket, '/wt/T3')
    expect(brief).toMatch(/never download model weights, datasets or checkpoints\s+onto it/)
    expect(brief).toMatch(/Before a ready report delete what you made that is not code/)
    expect(brief).toMatch(/Write scratch to \$TMPDIR, which is inside your workspace, never to \/tmp/)
  })
})

describe('the patch a person pushes', () => {
  it('names the branch and the one command, so the human push is not a hunt', () => {
    const text = receiptText('#1304', 'worker', {
      state: 'ready', summary: 'the fix is committed, a human pushes it', branch: 'fix/report-freshness', workspace: '/work/T1',
    })
    expect(text).toMatch(/\*\*Patch, ready for a person to push:\*\* branch `fix\/report-freshness` in `\/work\/T1`/)
    expect(text).toContain('`git -C /work/T1 push origin fix/report-freshness`')
    expect(receiptText('#1', 'worker', { state: 'ready', summary: 'x', branch: 'b' })).toMatch(/branch `b` in this ticket's workspace\./)
    expect(receiptText('#1', 'worker', { state: 'ready', summary: 'x' })).not.toMatch(/Patch, ready/)
    // A branch name cannot forge receipt formatting.
    expect(receiptText('#1', 'worker', { state: 'ready', summary: 'x', branch: 'a`b c' })).toContain('branch `abc`')
  })

  it('names the branch on every report that hands work over, including the paste wait (main #199 + #1304)', () => {
    // Both changes landed on this one `waiting` line in receipts.ts, so both have to hold in it.
    const paste = { state: 'waiting', summary: 'paste the token here and I continue', branch: 'feat/x', workspace: '/work/T1' }
    const text = receiptText('#1304', 'worker', paste)
    expect(text).toMatch(/accepted at any hour/)
    expect(text).toMatch(/branch `feat\/x` in `/)
    expect(text).toContain('`git -C /work/T1 push origin feat/x`')
    expect(receiptText('#1', 'worker', { state: 'failed', summary: 'red', branch: 'b', workspace: '/w' })).toMatch(/branch `b`/)
    expect(receiptText('#1', 'worker', { state: 'blocked', summary: 'x', question: 'Q?', branch: 'b', workspace: '/w' })).toMatch(/branch `b`/)
  })

  it('names the copy the disk sweep cannot take, and says the work lands on a human push (#1304)', () => {
    // The workspace is on the disk the fleet keeps under a free-space floor; on 2026-12-05 it took one of these
    // patches with the ticket closed on top of it. The receipt has to name a path that outlives the sweep.
    const text = receiptText('#1304', 'worker', {
      state: 'ready', summary: 'the fix is committed, a human pushes it', branch: 'fix/x', workspace: '/work/T1',
      patch: { file: '/state/patches/T1/a1b2c3d4e5f6.bundle', sha: 'a1b2c3d4e5f6a1b2' },
    })
    expect(text).toContain('`git -C /work/T1 push origin fix/x`')
    expect(text).toMatch(/Safe copy .*`\/state\/patches\/T1\/a1b2c3d4e5f6\.bundle`/)
    expect(text).toContain('git clone --branch fix/x /state/patches/T1/a1b2c3d4e5f6.bundle')
    expect(text, 'a closed ticket must not read as shipped code').toMatch(/lands when a person pushes/)
    expect(text).not.toMatch(/This ticket ends with the report: no pull request is open on it, so nothing runs it now/)
    // A report with no patch keeps the ending it had before this existed.
    expect(receiptText('#1', 'worker', { state: 'ready', summary: 'x' })).toMatch(/nothing runs it now/)
  })
})
