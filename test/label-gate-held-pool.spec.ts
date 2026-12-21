/** The pool the label gate holds back (agent-inbox#1826): five mirrors sat 2.7 days unstaffed while the tick line
 *  read a drained fleet, because an empty board and a board of gated asks published the same numbers. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, it } from 'vitest'
import { createRouterExtension, type PiLike, type RegisteredTool } from '../src/pi/extension.ts'
import { GithubSource, type GithubApi, type IssueState } from '../src/pi/source-github.ts'
import type { RouterConfig, SdkSurface } from '../src/pi/router.ts'

const HOUR = 3_600_000
const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR).toISOString()
const issue = (over: Partial<IssueState> = {}): IssueState => ({
  issue: 12, title: 'DO: ship the panel', author: 'octocat', association: 'OWNER',
  createdAt: at(2), updatedAt: at(1), labels: [], ...over,
})

const GATE = { requireLabel: 'agent-ready', labelRequiredFor: new Set(['fleet-bot']) }
const mirror = (over: Partial<IssueState> = {}): IssueState => issue({
  issue: 1806, author: 'fleet-bot', title: 'cap the suite scratch on the build runner', labels: ['github-mirror'], ...over,
})

function gatedSource(issues: IssueState[], gate: Record<string, unknown> = GATE) {
  const kv = new Map<string, unknown>()
  const store = { get: <T,>(k: string) => kv.get(k) as T | undefined, set: (k: string, v: unknown) => { kv.set(k, v) } }
  const api: GithubApi = { comments: async () => [], issues: async () => issues, postComment: async () => {} }
  const reported: number[] = []
  const source = new GithubSource(api, {
    repo: 'o/r', self: 'pi', bots: new Set(['fleet-*']), ...gate,
    onHeldForLabel: held => reported.push(held.length),
  }, store)
  source.bootstrap()
  return { source, reported }
}

it('a mirror the label gate holds back raises the held count, and an issue outside the gate does not', async () => {
  const oldest = at(60)
  const issues = [
    mirror({ issue: 1806, createdAt: oldest }),
    mirror({ issue: 1807, createdAt: at(10) }),
    issue({ issue: 21, author: 'octocat', labels: [] }),
  ]
  const { source } = gatedSource(issues)
  await source.poll()
  expect(source.heldForLabel().map(i => i.issue)).toEqual([1806, 1807])
  expect(source.heldForLabel()[0]!.createdAt).toBe(oldest)

  issues.push(mirror({ issue: 1808, labels: ['github-mirror', 'agent-ready'] }))
  await source.poll()
  expect(source.heldForLabel().map(i => i.issue)).toEqual([1806, 1807])
})

it('counts nothing when no gate is configured, and reports the pool only when it changes', async () => {
  const issues = [mirror()]
  const ungated = gatedSource(issues, {})
  await ungated.source.poll()
  expect(ungated.source.heldForLabel()).toEqual([])
  expect(ungated.reported).toEqual([0])

  const gated = gatedSource(issues)
  await gated.source.poll()
  await gated.source.poll()
  expect(gated.reported).toEqual([1])
})

it('the count is the issues the intake loop and the ready sweep both dropped', async () => {
  const issues: IssueState[] = []
  const { source } = gatedSource(issues)
  await source.poll() // the seed: an empty board is history, not a pool
  issues.push(mirror({ issue: 1806 }), issue({ issue: 21, author: 'octocat' }))
  const intake = await source.poll()
  expect(intake.map(t => t.threads[0]!.id)).toEqual(['#21'])
  expect(source.sweepBoard().map(c => c.thread.id)).toEqual(['#21'])
  expect(source.heldForLabel().map(i => i.issue)).toEqual([1806])
})

const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'pi-held-')); dirs.push(d); return d }

const piStub = (): PiLike & { tools: Map<string, RegisteredTool> } => {
  const tools = new Map<string, RegisteredTool>()
  return { tools, registerTool: t => tools.set(t.name, t), sendUserMessage: () => {}, on: () => () => {} }
}

const sdk: SdkSurface = {
  createAgentSession: async () => ({ session: {
    sessionId: 'w', prompt: async () => {}, subscribe: () => () => {}, abort: () => {}, dispose: () => {} } }),
  SessionManager: { inMemory: () => ({}) },
  DefaultResourceLoader: class { async reload() {} },
  getAgentDir: () => tmp(),
}

async function bootGated() {
  const dir = tmp()
  const issues: IssueState[] = []
  const config: RouterConfig = {
    dataDir: dir, worktreeRoot: join(dir, 'work'), self: 'pi', bots: new Set(['fleet-*']),
    githubRepo: 'o/r', prepare: 'true', tickMs: 600_000, panelPort: 0, ...GATE,
  }
  const running = createRouterExtension(piStub(), {
    config, sdk, now: () => new Date().toISOString(),
    githubApi: { issues: async () => [...issues], comments: async () => [], postComment: async () => {} },
  })
  await running.tick()
  return { dir, issues, running, trail: () => readFileSync(join(dir, 'engine.log'), 'utf8') }
}

// The tick line is the box's liveness line: `... INFO  tick n=1 ... starved=0 declined=0 heldForLabel=0 ...`.
const tickWith = (held: number) => new RegExp(`INFO\\s+tick [^\\n]*heldForLabel=${held}(\\s|$)`)

it('the tick line carries heldForLabel, and a gated mirror moves it where an unlabelled outside-gate issue does not', async () => {
  const f = await bootGated()
  expect(f.trail()).toMatch(tickWith(0))

  f.issues.push(issue({ issue: 21, author: 'octocat', labels: [] }))
  await f.running.tick()
  expect(f.trail()).toMatch(tickWith(0))

  f.issues.push(mirror({ issue: 1806 }))
  await f.running.tick()
  expect(f.trail()).toMatch(tickWith(1))
  expect(f.trail()).toContain('github.held_for_label count=1 issues=#1806')
  expect(f.trail()).toContain('requires=agent-ready')
  f.running.stop()
}, 30_000)

it('the panel load publishes the held pool beside the starved count', async () => {
  const f = await bootGated()
  f.issues.push(mirror({ issue: 1806 }), mirror({ issue: 1807 }))
  await f.running.tick()
  expect(f.running.load().heldForLabel).toBe(2)
  f.running.stop()
}, 30_000)
