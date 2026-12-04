// The router published `starved=9..14` with nine slots free while the judge had already answered every one of
// those asks — six refused, the rest dispatched (board issue agent-inbox#1428, measured 2026-12-04: 468
// readings in six hours, every one above zero, mean 8.4). The counter read the board listing and the ticket rows
// and never the judge's answer, so the number the fleet is told to act on had a floor no worker could drain.
// An ask the judge has decided is decided work, not starvation; real starvation still counts, and still shows.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createRouterExtension, judgeRefused, starvationOf, type AskHistory, type PiLike, type RegisteredTool } from '../src/pi/extension.ts'
import type { RouterConfig, SdkSurface } from '../src/pi/router.ts'
import type { Decision, Ticket } from '../src/core/index.ts'
import type { IssueComment, IssueState } from '../src/pi/source-github.ts'

const NOW = Date.parse('2026-12-04T05:00:00.000Z')
const iso = (hoursAgo: number) => new Date(NOW - hoursAgo * 3.6e6).toISOString()
const board = (issue: number, hoursAgo: number): IssueState => ({
  issue, title: `Do the thing ${issue}`, body: 'The keys need rotating.', author: 'octocat', association: 'OWNER',
  createdAt: iso(hoursAgo + 1), updatedAt: iso(hoursAgo),
})
const ticket = (thread: string, state: 'pending' | 'running' | 'ended', ended = false): Ticket => ({
  id: `t${thread}`, channels: [{ source: 'github', thread }], assignments: [{ id: `a${thread}`, state }],
  ...(ended ? { ended: { at: iso(1), by: 'executor', reason: 'reported' } } : {}),
}) as unknown as Ticket
const decision = (kind: Decision['kind'], at: string): Decision => ({
  id: `d-${kind}-${at}`, evalId: `e-${at}`, threadKey: 'github:#7', triggerIds: ['trg'], policyVersion: 'v1', at, kind,
  reason: [{ code: 'noAdmissible' }], strength: 'explicit',
})
/**
 * The counter's own inputs, with the judge's history supplied per thread. `now` is pinned to the fixture's own
 * moment: the counter reads the wall clock for ages (the tick line is a live reading), so an unpinned fixture
 * asserts `oldestStarvedH` against the runner's clock and fails at whatever hour CI happens to run.
 */
const count = (over: Partial<Parameters<typeof starvationOf>[0]> = {}) => {
  const input = { board: [], open: [], all: [], now: NOW, askOf: () => ({ decisions: [], judging: false }) satisfies AskHistory, ...over }
  return starvationOf(input)
}

describe('an ask the judge has answered is not an ask starving for a slot', () => {
  it('counts an open issue the judge has never been asked about as starving — the number the fleet acts on', () => {
    const out = count({ board: [board(7, 30)] })
    expect(out.starved, 'nobody has ever been put on it, so a free slot unblocks it').toBe(1)
    expect(out.declined, 'nothing is decided here').toBe(0)
    expect(out.oldestStarvedH).toBeCloseTo(30, 0)
  })

  it('does not count an ask the judge refused, and says so as its own number', () => {
    const out = count({ board: [board(7, 30)], askOf: () => ({ decisions: [decision('ignore', iso(2))], judging: false }) })
    expect(out.starved, 'a refusal has no worker and never will: a free slot unblocks nothing').toBe(0)
    expect(out.declined, 'the refusal is published, not deleted').toBe(1)
    expect(out.oldestStarvedH, 'a refused ask no longer sets the age of the queue').toBe(0)
  })

  it('reads the LAST answer: a refusal, then work accepted, is a dispatched ask, not a refusal', () => {
    const askOf = (decisions: Decision[]) => () => ({ decisions, judging: false })
    expect(count({ board: [board(7, 30)], askOf: askOf([decision('ignore', iso(9)), decision('accept', iso(1))]) })
      .starved, 'its accept opened a ticket, and the ticket rows decide from there').toBe(1)
  })

  it('counts an ask whose judge could not answer as starving: `unavailable` is a failure, not a decision', () => {
    const out = count({ board: [board(7, 30)], askOf: () => ({ decisions: [decision('unavailable', iso(2))], judging: false }) })
    expect(out.starved, 'the judge timed out; the ask is still owed a worker').toBe(1)
    expect(out.declined).toBe(0)
  })

  it('counts a refused ask again the moment a fresh trigger puts the question back to the judge', () => {
    const refused = [decision('ignore', iso(2))]
    expect(count({ board: [board(7, 30)], askOf: () => ({ decisions: refused, judging: true }) }).starved,
      'the operator replied on it and the judge has it now').toBe(1)
  })

  it('keeps the queue counted beside the refusals, and the board debt counted over both', () => {
    // The reading that started this: fourteen counted, six refused, eight dispatched seconds later.
    const refusedIssues = [1, 2, 3, 4, 5, 6].map(n => board(n, 40))
    const neverAsked = board(7, 53.8)
    const dispatched = board(8, 0.2) // its ticket's only assignment is a queued launch: a free slot unblocks it.
    const out = count({
      board: [...refusedIssues, neverAsked, dispatched],
      open: [ticket('#8', 'pending')],
      all: [ticket('#8', 'pending')],
      // #7 was never put to the judge, so it has no answer to be refused by; #8 is dispatched, its queued launch
      // is the work in progress; the six refusals are the floor.
      askOf: thread => thread === '#8'
        ? { decisions: [decision('accept', iso(1))], judging: false }
        : thread === '#7'
          ? { decisions: [], judging: false }
          : { decisions: [decision('ignore', iso(2))], judging: false },
    })
    expect(out.starved, 'the never-asked issue, plus the ticket whose only assignment is a queued launch').toBe(2)
    expect(out.declined, 'the six refusals are the floor that was never drainable').toBe(6)
    expect(out.oldestStarvedH, 'the oldest REAL starved ask, not the oldest refusal').toBeCloseTo(53.8, 0)
    expect(out.unanswered, 'the board still owes six refused asks and one never-asked one a worker; the dispatched one has a queued launch').toBe(7)
  })

  it('names a refusal from its last Decision alone', () => {
    expect(judgeRefused({ decisions: [decision('ignore', iso(2))], judging: false })).toBe(true)
    expect(judgeRefused({ decisions: [], judging: false }), 'never asked is not refused').toBe(false)
    expect(judgeRefused({ decisions: [decision('stop', iso(2))], judging: false })).toBe(false)
    expect(judgeRefused({ decisions: [decision('ignore', iso(3)), decision('unavailable', iso(1))], judging: false }),
      'a judge that broke after refusing has not re-decided the ask').toBe(false)
  })
})

// End to end: the published number, from a board issue through the judge's refusal to `load()`.
const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

function fakePi(): PiLike & { tools: Map<string, RegisteredTool> } {
  const tools = new Map<string, RegisteredTool>()
  return { tools, registerTool: t => tools.set(t.name, t), sendUserMessage: () => {}, on: () => () => {} }
}

async function boot() {
  const dir = mkdtempSync(join(tmpdir(), 'pi-starve-'))
  dirs.push(dir)
  const issues: IssueState[] = []
  const comments: IssueComment[] = []
  const config: RouterConfig = {
    dataDir: dir, worktreeRoot: join(dir, 'work'), self: 'pi', bots: new Set(['fleet-*']),
    githubRepo: 'o/r', prepare: 'true', tickMs: 600_000, panelPort: 0,
  }
  const sdk: SdkSurface = {
    createAgentSession: async () => ({ session: { sessionId: 'w', prompt: async () => {}, subscribe: () => () => {}, abort: () => {}, dispose: () => {} } }),
    SessionManager: { inMemory: () => ({}) },
    DefaultResourceLoader: class { async reload() {} },
    getAgentDir: () => dir,
  }
  const running = createRouterExtension(fakePi(), {
    config, sdk, now: () => new Date(NOW).toISOString(),
    githubApi: { issues: async () => [...issues], comments: async () => [...comments], postComment: async () => {} },
    pullApi: { pull: async () => ({ open: true, merged: false, createdAt: iso(2) }), comments: async () => [], reviews: async () => [] },
  })
  const ask = (issue: number) => {
    issues.push(board(issue, 1))
    comments.push({ issue, author: 'octocat', association: 'OWNER', at: new Date(NOW).toISOString(), body: 'Rotate the keys tonight.' })
  }
  const tick = async () => { await running.tick(); return running.load() }
  /** Everything the judge has been asked and has not answered, refused. */
  const answer = () => {
    for (const w of running.assessor.waiting()) {
      running.assessor.decide(w.evalId, { kind: 'ignore', reason: 'this is a chore for a person, not the fleet' })
    }
  }
  /**
   * Refuse every ask the judge is given, and keep ticking until the router stops asking, to a bound. It does not
   * stop at the first refusal: a refused ask goes straight back on the queue — the standing queue re-grants it
   * (twice a day) and the ready sweep asks about it (once a day) — and while any of that is with the judge the
   * thread reads `judging`, which is no answer, so the ask is counted as starving right up to the pass that
   * spends the last of them. Counting rounds is what made this flake; the settle reads the router's own numbers.
   */
  const settle = async () => {
    let out = running.load()
    for (let round = 0; round < 12; round++) {
      answer()
      await running.tick()
      out = running.load()
      if (out.declined > 0 && out.starved === 0 && running.assessor.waiting().length === 0) break
    }
    return out
  }
  await tick()
  return { running, ask, tick, answer, settle, load: () => running.load(), log: () => readFileSync(join(dir, 'engine.log'), 'utf8') }
}

describe('the published starved count, through the judge', () => {
  it('drops an ask the judge refused off the queue and reports it as refused', async () => {
    const f = await boot()
    f.ask(1428)
    expect((await f.tick()).starved, 'the ask is on the board with nobody on it').toBe(1)
    const after = await f.settle()
    expect(after.starved, 'the judge answered: this ask is decided, and a free slot unblocks nothing').toBe(0)
    expect(after.declined, 'and the refusal is published where the queue number used to sit').toBe(1)
    expect(after.unanswered, 'the open issue is still board debt: that number keeps counting it').toBe(1)
    expect(f.log(), 'the tick line carries the new number').toMatch(/tick n=\d+ .*declined=1/)
    f.running.stop()
  }, 30_000)

  it('keeps counting an ask the judge has not answered: an eval in progress is not a decision', async () => {
    const f = await boot()
    f.ask(1428)
    expect((await f.settle()).declined, 'one ask, refused').toBe(1)
    f.ask(1429)
    await f.tick() // its ask reaches the board; its eval sits in the judge's hands, unanswered.
    const after = f.load()
    expect(after.declined, 'the refusal of the first ask stands').toBe(1)
    expect(after.starved, 'the ask with no answer is exactly what a free slot unblocks').toBe(1)
    expect(after.oldestStarvedH, 'and its age is the age of the queue').toBeGreaterThan(0)
    f.running.stop()
  }, 30_000)
})
