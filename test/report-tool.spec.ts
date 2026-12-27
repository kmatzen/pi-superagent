import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { describe, afterAll, expect, it } from 'vitest'
import { reportTool, type ReportOutcome, type Reporter } from '../src/pi/report-tool.ts'
import { liveChildrenOf } from '../src/pi/worker-stall.ts'

/** Poll a condition the way the stall specs do: procfs visibility of a just-spawned child is not instant. */
const untilOk = async (ok: () => boolean, ms = 3000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 25))) if (ok()) return true
  return ok()
}

/** What the worker's tool call answers, for a reporter whose verdict is `outcome`. */
const answer = (outcome: ReportOutcome | void): string => {
  const reporter: Reporter = () => outcome
  return reportTool(reporter).execute('r1', { state: 'ready', summary: 'the merge landed' }).content[0]!.text
}

describe('ticket_report', () => {
  it('a waiting report needs a wake-up in range, a ready one cannot carry it, and the wake-up reaches the reporter', () => {
    // Operator, 2026-11-12: someone always watches what a worker leaves running.
    const calls: Array<number | undefined> = []
    const tool = reportTool((_s, _m, _q, _o, _p, wake) => { calls.push(wake) })
    const said = (args: Record<string, unknown>) => tool.execute('r', { summary: 'run 31 trains', ...args })
    expect(said({ state: 'waiting' }).isError, 'waiting without a wake-up').toBe(true)
    expect(said({ state: 'waiting', wakeInMinutes: 2 }).isError, 'too soon').toBe(true)
    expect(said({ state: 'waiting', wakeInMinutes: 1000 }).isError, 'too late: nobody looks for 16 hours').toBe(true)
    expect(said({ state: 'ready', wakeInMinutes: 60 }).isError, 'ready is finished work').toBe(true)
    expect(calls, 'none of those reached the router').toEqual([])
    expect(said({ state: 'waiting', wakeInMinutes: 60, expectedDurationMinutes: 60 }).isError).toBeUndefined()
    expect(said({ state: 'blocked', question: 'Stop the idle pod?', wakeInMinutes: 30 }).isError, 'a question can keep a watch too').toBeUndefined()
    expect(calls).toEqual([60, 30])
  })

  // agent-inbox#2134: the gate refuses twice with VOICE_REFUSED, files nothing, then posts with the hints — a ticket is never held open forever on shape.
  it('refuses a 30-word line 1 with the shape rules, files nothing, and the third call posts with the hints appended', () => {
    const seen: string[] = []
    const tool = reportTool((_state, summary) => { seen.push(summary); return 'recorded' })
    const summary = Array.from({ length: 30 }, (_, i) => `word${i + 1}`).join(' ')
    const first = tool.execute('r1', { state: 'ready', summary })
    expect(first.isError, 'the gate refuses, it does not hint').toBe(true)
    expect(first.content[0]!.text).toContain('line 1 is')
    expect(first.content[0]!.text, 'the refusal names the rules that pass, so the worker can meet them').toContain('What passes')
    expect(seen, 'a refused report files nothing, so the worker can fix it and re-report').toEqual([])
    expect(tool.execute('r2', { state: 'ready', summary }).isError, 'the second call is refused too').toBe(true)
    expect(seen).toEqual([])
    const third = tool.execute('r3', { state: 'ready', summary })
    expect(third.isError, 'after MAX_SHAPE_REFUSALS the report goes out').toBeUndefined()
    expect(third.content[0]!.text).toContain('reported')
    expect(third.content[0]!.text, 'the post carries the hints it was refused on').toContain('line 1 is 30 words')
    expect(seen, 'the report reaches the router once').toEqual([summary])
  })

  it('lets a summary that reads plainly through on the first call, unhinted', () => {
    const seen: string[] = []
    const out = reportTool((_state, summary) => { seen.push(summary); return 'recorded' })
      .execute('r1', { state: 'ready', summary: 'The fix is merged and the checks are green; nothing here needs you.' })
    expect(out.isError).toBeUndefined()
    expect(out.content[0]!.text).toBe('reported')
    expect(seen.length).toBe(1)
  })

  it('hands private notes to the reporter beside a summary that reads plainly', () => {
    const calls: Array<[string, string | undefined]> = []
    const tool = reportTool((_s, summary, _q, _o, _p, _w, notes) => { calls.push([summary, notes]) })
    expect(tool.execute('r', { state: 'ready', summary: 'The upload fix is in review.', notes: '  check app/ci/launcher.py first  ' }).isError).toBeUndefined()
    expect(tool.execute('r', { state: 'ready', summary: 'The upload fix is in review.', notes: '   ' }).isError).toBeUndefined()
    expect(calls).toEqual([['The upload fix is in review.', 'check app/ci/launcher.py first'], ['The upload fix is in review.', undefined]])
  })

  it('says the work is reported when the router took the report', () => {
    expect(answer('recorded')).toBe('reported')
  })

  it('a report that reached no worker is answered as that, because "reported" is a lie the next run believes', () => {
    // Measured 2026-11-09 on the operator's board spike #255: a report the router had already ended
    // answered `reported`, posted nothing, and the ticket's next three runs started from that receipt.
    const said = answer('dropped')
    expect(said).toMatch(/not recorded/)
    expect(said).toMatch(/no reply was posted/)
    expect(said, 'it names the door that works').toMatch(/A comment on the issue starts the work again/)
  })

  it('a reporter that cannot see the verdict (the worker pane appending its report file) says the plain thing', () => {
    expect(answer(undefined)).toBe('reported')
  })

  it('refuses a ready result that carries a question, in the worker\'s own turn, and reports nothing', () => {
    // The engine refuses this combination; from the router the refusal reached no one (2026-11-12).
    const calls: string[] = []
    const tool = reportTool(state => { calls.push(state); return 'recorded' })
    const res = tool.execute('r1', { state: 'ready', summary: 'PR is up', question: 'approve it?' })
    expect(res.isError).toBe(true)
    expect(res.content[0]!.text).toContain('report blocked with the question')
    expect(calls, 'nothing reached the router').toEqual([])
    expect(tool.execute('r2', { state: 'blocked', summary: 'PR is up', question: 'approve it?' }).isError).toBeUndefined()
    expect(calls).toEqual(['blocked'])
  })

  it('keeps the pull requests a worker names, and drops the ones that are not strings', () => {
    const seen: Array<readonly string[] | undefined> = []
    const tool = reportTool((_s, _su, _q, _o, pulls) => { seen.push(pulls); return 'recorded' })
    tool.execute('r1', { state: 'ready', summary: 's', pullRequests: ['https://github.com/o/r/pull/1', 7, null] })
    tool.execute('r2', { state: 'ready', summary: 's', pullRequests: [] })
    expect(seen).toEqual([['https://github.com/o/r/pull/1'], undefined])
  })

  // Five `pull.unreadable` warns in four days, three of them a model retyping its own URL and dropping the
  // `/`. The router skipped the entry and completed the ticket with its pull request untracked: exit 0, no
  // receipt, no signal. The refusal is the worker's own answer now — the router's warn is the backstop.
  it('refuses a report whose pull request URL the router cannot read, and names the entry', () => {
    const seen: Array<readonly string[] | undefined> = []
    const tool = reportTool((_s, _su, _q, _o, pulls) => { seen.push(pulls); return 'recorded' })
    const bad = 'https://github.comExample-Corp/widget/pull/1994'
    const verdict = tool.execute('r1', { state: 'ready', summary: 's', pullRequests: [bad] })
    expect(verdict.isError, 'the worker sees a failure, not "reported"').toBe(true)
    expect(verdict.content[0]!.text).toContain(bad)
    expect(verdict.content[0]!.text, 'the fix is written on the page the worker has open').toMatch(/gh pr create/)
    expect(seen, 'the report reaches nobody, so the worker can fix it and re-report').toEqual([])
  })

  it('refuses a host the router cannot follow, naming only the entry that failed in a mixed report', () => {
    const seen: Array<readonly string[] | undefined> = []
    const tool = reportTool((_s, _su, _q, _o, pulls) => { seen.push(pulls); return 'recorded' })
    const verdict = tool.execute('r1', {
      state: 'ready', summary: 's',
      pullRequests: ['https://github.com/o/r/pull/9', 'https://git.example-corp.com/widget/widget/pull/1574'],
    })
    expect(verdict.isError, 'an enterprise URL tracks nothing, so the report says so instead of dropping it').toBe(true)
    expect(verdict.content[0]!.text).toContain('git.example-corp.com/widget/widget/pull/1574')
    expect(verdict.content[0]!.text).not.toContain('o/r/pull/9')
    expect(seen, 'a mixed report is refused whole, so the worker re-reports both').toEqual([])
  })

  it('refuses every URL parsePull refuses, and accepts every URL it accepts', () => {
    const seen: Array<readonly string[] | undefined> = []
    const tool = reportTool((_s, _su, _q, _o, pulls) => { seen.push(pulls); return 'recorded' })
    // The guard is the router's parser and nothing more: no new strictness, no widened host.
    for (const bad of ['https://github.com.example-corp/widget/pull/1', '#77', 'o/r#77', 'https://github.com/o/r/issues/9']) {
      expect(tool.execute('r1', { state: 'ready', summary: 's', pullRequests: [bad] }).isError, bad).toBe(true)
    }
    const valid = ['https://github.com/o/r/pull/9', 'https://github.com/o/r/pull/10/', 'https://github.com/o/r/pull/11?files=1', 'http://github.com/o/r/pull/12#issuecomment-1']
    expect(tool.execute('r2', { state: 'ready', summary: 's', pullRequests: valid }).isError, 'a trailing slash, a query and a fragment stay valid').toBeUndefined()
    expect(tool.execute('r3', { state: 'ready', summary: 's', pullRequests: [] }).isError, 'a ready report with no pull request is legal').toBeUndefined()
    expect(seen).toEqual([valid, undefined])
  })
})

describe('a ready report that delivers a path on the box (agent-inbox#1504)', () => {
  const said = (args: Record<string, unknown>) => reportTool(() => 'recorded').execute('r', args)
  const WORK = '/home/matzen/.pi/superagent/work/6a2e40901c4eb95f52a53a7d7da3eebc'

  it('refuses the #1504 report, and tells the worker the route that delivers', () => {
    const verdict = said({
      state: 'ready',
      summary: `The benchmark is wired to our serving path.\n\nDetails (skippable):\n- branch \`wt/evoma\` in ${WORK}\n- Someone with push rights must push the branch`,
    })
    expect(verdict.isError, 'the report that closed #1504 must not file as ready').toBe(true)
    expect(verdict.content[0]!.text).toMatch(/hands a person a path on this box to push/)
    expect(verdict.content[0]!.text).toMatch(/fork the repository/)
    expect(verdict.content[0]!.text).toMatch(/report blocked/)
  })

  it('refuses a bundle named as the deliverable, notes included, on any state that claims completion', () => {
    expect(said({ state: 'ready', summary: 'The patch is saved.', notes: `Safe copy: ${WORK}/1a82.bundle` }).isError).toBe(true)
    expect(said({ state: 'ready', summary: 'Run git bundle create and hand it over.' }).isError).toBe(true)
  })

  it('lets the same path stand when the work is on GitHub, and lets a blocked report ask for the push', () => {
    expect(said({
      state: 'ready', summary: 'The fix is in review.', notes: `checkout at ${WORK}`,
      pullRequests: ['https://github.com/o/r/pull/9'],
    }).isError, 'a pointer beside a pull request is not a delivery').toBeUndefined()
    expect(said({
      state: 'blocked', question: 'Who pushes it?',
      summary: 'The work is committed on a branch on this box, and someone with rights must push it.',
      notes: `Committed on ${WORK}.`,
    }).isError, 'naming the missing grant is exactly the report this change asks for').toBeUndefined()
  })
})

// agent-inbox#2037: `ready` frees the slot, so a process the run left running must not outlive it (git 715ca8f: one `ssh` lived 3 h 32 m).
describe('a ready report gated on the processes this run left alive (agent-inbox#2037)', () => {
  const linux = process.platform === 'linux'
  const children: ChildProcess[] = []
  afterAll(() => { for (const c of children) c.kill('SIGKILL') })

  /** A real child, so the probe runs against procfs exactly as it does inside a worker. */
  const spawnChild = (): { child: ChildProcess; pid: number } => {
    const child = spawn('sleep', ['120'], { stdio: 'ignore' })
    children.push(child)
    if (child.pid === undefined) throw new Error('the fixture child has no pid')
    return { child, pid: child.pid }
  }

  // Field 22 of stat (start time, the probe's age source) is documented (blocked-turn.spec) not to answer for spawned children on the CI box; the gate reads it directly so a procfs gap is a skip and a probe regression a failure.
  const starttime = (pid: number): number => {
    try {
      const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
      return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19])
    } catch { return -1 }
  }
  const procfsAnswers = async (pid: number): Promise<boolean> =>
    untilOk(() => starttime(pid) > 0 && starttime(pid) !== starttime(process.pid))

  it.skipIf(!linux)('refuses a ready report while a child this run started is alive, and files no report', async (ctx) => {
    const { child, pid } = spawnChild()
    if (!await procfsAnswers(pid)) ctx.skip(`this runner's procfs gives no start time for a spawned child (pid ${String(pid)}: stat reads ${String(starttime(pid))}, self ${String(starttime(process.pid))})`)
    const filed: string[] = []
    const tool = reportTool(state => { filed.push(state); return 'recorded' }, { liveChild: () => liveChildrenOf([pid], process.pid, 0) })

    // The refusal that did not fire names its probe inputs: the GitHub runner's procfs is documented (blocked-turn.spec) to read empty cmdlines for spawned children, so a silent miss must be self-explaining.
    const probe = (f: string) => { try { return readFileSync(`/proc/${f}`, 'utf8').trim().slice(0, 60) } catch { return 'unreadable' } }
    const verdict = tool.execute('r1', { state: 'ready', summary: 'The fix is merged.' })
    expect(verdict.isError, `result in, child alive, slot freed (child comm=${probe(`${String(pid)}/comm`)} root comm=${probe(`${String(process.pid)}/comm`)} uptime=${probe('uptime')})`).toBe(true)
    expect(verdict.content[0]!.text, 'the worker is told which process to stop').toContain(String(pid))
    expect(verdict.content[0]!.text).toContain('sleep')
    expect(verdict.content[0]!.text, 'the second exit is written into the refusal').toContain('wakeInMinutes')
    expect(filed, 'the refusal files nothing, so the worker can fix it and re-report').toEqual([])

    // `waiting` stays open on purpose: a worker parked behind a live child must not be pushed to kill it.
    expect(tool.execute('r2', { state: 'waiting', wakeInMinutes: 30, expectedDurationMinutes: 30, summary: 'The build runs.' }).isError).toBeUndefined()
    expect(filed).toEqual(['waiting'])

    child.kill('SIGKILL')
    const gone = await untilOk(() => !existsSync(`/proc/${String(pid)}/stat`), 5000)
    expect(gone, 'the fixture child left the process table').toBe(true)
    expect(tool.execute('r3', { state: 'ready', summary: 'The fix is merged.' }).isError).toBeUndefined()
    expect(filed).toEqual(['waiting', 'ready'])
  }, 30000)

  it.skipIf(!linux)('forgives a live child younger than the grace window, so a finishing turn is not refused', async (ctx) => {
    const { child, pid } = spawnChild()
    if (!await procfsAnswers(pid)) ctx.skip(`this runner's procfs gives no start time for a spawned child (pid ${String(pid)})`)
    // The fixture child is seconds old; 3600 is the grace, and the probe's window is what a test pins.
    expect(liveChildrenOf([pid], process.pid, 3600), 'a child being closed by the turn is not a leak').toBeUndefined()
    child.kill('SIGKILL')
  }, 30000)
})
