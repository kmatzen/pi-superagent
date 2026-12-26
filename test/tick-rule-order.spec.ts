import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRouterExtension, TICK_RULES, type PiLike, type RegisteredTool, type TickRule, type TickRuleName } from '../src/pi/extension.ts'
import type { RouterConfig, SdkSurface } from '../src/pi/router.ts'
import type { GithubApi, IssueComment, IssueState } from '../src/pi/source-github.ts'

// agent-inbox#2034: the rules' order was prose, so moving `quiet` ahead of the launch loop changed behaviour with every test green.

// Not imported from the module under test: an expectation copied from the list cannot catch the list moving.
const TICK_RULE_ORDER: readonly TickRuleName[] = [
  'intake', 'stalled-launch', 'duplicate', 'launch-loop', 'quiet', 'overdue', 'idle-park', 'lease',
]

/** Every pair the order puts one way and the pass ran the other, said as "`b` before `a`". */
const invertedPairs = (observed: readonly string[], expected: readonly string[]): string[] => {
  const at = new Map(observed.map((name, i) => [name, i]))
  const broken: string[] = []
  for (let i = 0; i < expected.length; i++) {
    for (let j = i + 1; j < expected.length; j++) {
      const a = expected[i]!, b = expected[j]!
      if (!at.has(a) || !at.has(b)) continue
      if (at.get(a)! > at.get(b)!) broken.push(`${b} before ${a}`)
    }
  }
  return broken
}

/** Why a pass is out of order: the pairs it broke, and the sequence it ran, which vitest's diff abbreviates. */
const orderProblem = (observed: readonly string[]): string =>
  `ran ${observed.join(' > ')}; broke: ${invertedPairs(observed, TICK_RULE_ORDER).join('; ')}`

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'pi-tick-order-')); dirs.push(d); return d }
const live: Array<{ stop(): void }> = []
afterEach(() => { for (const r of live.splice(0)) r.stop() })
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
afterEach(() => { vi.restoreAllMocks() })
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 15))

interface Spy { prompts: string[]; report: ((args: Record<string, unknown>) => unknown) | undefined }

/** One ask, one worker, and a beat that never fires: every pass this file measures is a pass it asked for. */
function fixture() {
  const dir = tmp()
  const feed: { issues: IssueState[]; comments: IssueComment[] } = { issues: [], comments: [] }
  const api: GithubApi = {
    issues: async () => [...feed.issues],
    issueState: async () => 'open',
    comments: async () => [...feed.comments],
    postComment: async () => {},
    closeIssue: async () => {},
    createIssue: async () => 999,
  }
  feed.issues.push({ issue: 111, title: 'DO: the thing', author: 'pi-superagent', association: 'OWNER',
    createdAt: '2026-12-20T09:00:00Z', updatedAt: '2026-12-20T09:00:00Z' })
  feed.comments.push({ issue: 111, author: 'octocat', association: 'OWNER', at: '2026-12-20T09:00:00Z', body: 'do the thing' })
  const config: RouterConfig = {
    dataDir: dir, worktreeRoot: join(dir, 'work'), self: 'pi-superagent', githubRepo: 'o/r', prepare: 'true',
    bots: new Set(), tickMs: 3_600_000, minFreeGb: 0, maxConcurrent: 2,
  }
  const workers: Spy[] = []
  const judge: Spy = { prompts: [], report: undefined }
  const sdk: SdkSurface = {
    createAgentSession: async (options) => {
      const tool = (options.customTools as RegisteredTool[])[0]!
      if (tool.name === 'ticket_decide') {
        judge.report = args => tool.execute('judge-1', args as never)
        return { session: { sessionId: 'judge', prompt: async (t: string) => { judge.prompts.push(t) }, subscribe: () => () => {}, abort: () => {}, dispose: () => {} } }
      }
      const spy: Spy = { prompts: [], report: args => tool.execute('call-1', args as never) }
      workers.push(spy)
      return { session: { sessionId: `w${workers.length}`, prompt: async (t: string) => { spy.prompts.push(t) }, subscribe: () => () => {}, abort: () => {}, dispose: () => {} } }
    },
    SessionManager: { inMemory: () => ({}) },
    DefaultResourceLoader: class { async reload() {} },
    getAgentDir: () => dir,
  }
  const running = createRouterExtension(fakePi(), { config, sdk, githubApi: api, now: () => new Date().toISOString(),
    scopesWork: () => false, capWorkerGroup: () => true })
  live.push(running)
  const accept = () => {
    const evalId = /Assess eval (\S+)/.exec(judge.prompts.at(-1) ?? '')?.[1]
    if (!evalId) return false
    judge.report!({ evalId, kind: 'accept', reason: 'the operator asked', title: 'Ship it', scope: 'the named change', acknowledgement: 'on it' })
    return true
  }
  const rulesRanInOnePass = async (): Promise<TickRuleName[]> => {
    await running.tick()
    await settle()
    const line = readFileSync(join(dir, 'engine.log'), 'utf8').split('\n').filter(l => / INFO\s+tick /.test(l)).at(-1)
    expect(line, 'the pass published its liveness line').toBeTruthy()
    const rules = /(?:^| )rules=(\S+)/.exec(line!)?.[1]
    expect(rules, 'the liveness line carried the order the pass ran the rules in').toBeTruthy()
    return rules!.split(',') as TickRuleName[]
  }
  return { running, workers, accept, rulesRanInOnePass }
}

function fakePi(): PiLike {
  return {
    registerTool: () => {},
    sendUserMessage: () => {},
    on: () => () => {},
  }
}

describe('the tick runs its liveness rules in the order TICK_RULES states (agent-inbox#2034)', () => {
  it('publishes the order, and it equals the list', async () => {
    const f = fixture()
    await f.running.tick(); await settle()
    expect(f.accept()).toBe(true)
    await f.running.tick(); await settle()
    const observed = await f.rulesRanInOnePass()

    expect(invertedPairs(observed, TICK_RULE_ORDER), `no pair ran inverted - ${orderProblem(observed)}`).toEqual([])
    expect(observed, `the pass ran the list order - ${orderProblem(observed)}`).toEqual([...TICK_RULE_ORDER])
    expect(TICK_RULES.map(r => r.name), `the list is the order the doc cites - ${orderProblem(TICK_RULES.map(r => r.name))}`).toEqual([...TICK_RULE_ORDER])
  })

  it('calls the exported bodies in that order, so the list is the call site and not a caption', async () => {
    const bodies = TICK_RULES.map(r => r.run)
    const called: TickRuleName[] = []
    TICK_RULES.forEach((rule, i) => {
      vi.spyOn(rule, 'run').mockImplementation(ctx => { called.push(rule.name); return bodies[i]!(ctx) })
    })

    const f = fixture()
    await f.running.tick(); await settle()
    expect(f.accept()).toBe(true)
    called.length = 0
    const observed = await f.rulesRanInOnePass()

    expect(called, `the pass invoked every exported rule body in list order - ${orderProblem(called)}`).toEqual([...TICK_RULE_ORDER])
    expect(called, 'and the order it published is the order it invoked').toEqual(observed)
  })

  it('catches the move the prose used to permit: quiet ahead of the launch loop, and names the pair', async () => {
    const listed = [...TICK_RULES]
    const moved = [listed.find(r => r.name === 'quiet')!, ...listed.filter(r => r.name !== 'quiet')]
    const rules = TICK_RULES as unknown as TickRule[]
    rules.splice(0, rules.length, ...moved)
    try {
      const f = fixture()
      await f.running.tick(); await settle()
      expect(f.accept()).toBe(true)
      const observed = await f.rulesRanInOnePass()

      const broken = invertedPairs(observed, TICK_RULE_ORDER)
      expect(broken, 'a reorder of the list is a red test').not.toEqual([])
      expect(broken, 'and it names the pair whose order the quiet rule depends on').toContain('quiet before launch-loop')
    } finally {
      rules.splice(0, rules.length, ...listed)
    }
  })
})
