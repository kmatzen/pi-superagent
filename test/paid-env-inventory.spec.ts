// One fact, two lists (agent-inbox#2113): the guide's paid-lane table equals PAID_ENV_KEYS, and a tab env carries paid state only with a minted grant.
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { createRouterExtension, parsePaidGrants, type PiLike, type RegisteredTool } from '../src/pi/extension.ts'
import { PAID_ENV_KEYS } from '../src/pi/paid-mint.ts'
import type { RouterConfig, SdkSurface } from '../src/pi/router.ts'
import type { GithubApi, IssueComment, IssueState } from '../src/pi/source-github.ts'
import type { AgentInfo, Herdr } from '../src/pi/herdr.ts'

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'paid-inv-')); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const live: Array<{ stop(): void }> = []
afterEach(() => { for (const r of live.splice(0)) r.stop() })

const guide = readFileSync(new URL('../docs/operator-guide.md', import.meta.url), 'utf8')

export const guidePaidKeys = (text: string): string[] => {
  const rows = text.split('\n')
  const start = rows.findIndex(r => /^\|\s*`PI_SUPERAGENT_PAID`\s*\|/.test(r))
  if (start < 0) throw new Error('the paid-lane table (its PI_SUPERAGENT_PAID row) is gone from docs/operator-guide.md')
  const keys: string[] = []
  for (let i = start; i < rows.length; i++) {
    const key = /^\|\s*`(PI_SUPERAGENT_[A-Z0-9_]+)`\s*\|/.exec(rows[i]!)?.[1]
    if (!key) break
    keys.push(key)
  }
  return keys
}

const inventoryDiff = (codeKeys: readonly string[], text: string): { missing: string[]; extra: string[] } => {
  const table = new Set(guidePaidKeys(text))
  return {
    missing: codeKeys.filter(k => !table.has(k)),
    extra: [...table].filter(k => !codeKeys.includes(k)),
  }
}

describe('the guide\'s paid-lane table is the code\'s PAID_ENV_KEYS', () => {
  it('names every key the code copies into a worker tab, and no row the code never copies (sup-docs-02)', () => {
    const { missing, extra } = inventoryDiff(PAID_ENV_KEYS, guide)
    expect(missing, `keys paidLaneEnv copies into the tab with no row in the paid-lane table of docs/operator-guide.md: ${missing.join(', ')}`).toEqual([])
    expect(extra, `rows in the paid-lane table that PAID_ENV_KEYS (src/pi/paid-mint.ts) never copies: ${extra.join(', ')}`).toEqual([])
  })

  it('fails naming the key, when a key is added to PAID_ENV_KEYS with no guide row', () => {
    const { missing } = inventoryDiff([...PAID_ENV_KEYS, 'PI_SUPERAGENT_PAID_THE_UNDOCUMENTED_KEY'], guide)
    expect(missing).toEqual(['PI_SUPERAGENT_PAID_THE_UNDOCUMENTED_KEY'])
  })
})

interface FakePi extends PiLike {
  tools: Map<string, RegisteredTool>
  sent: string[]
}
function fakePi(): FakePi {
  const tools = new Map<string, RegisteredTool>()
  const sent: string[] = []
  return {
    tools, sent,
    registerTool: t => { tools.set(t.name, t) },
    sendUserMessage: text => { sent.push(text) },
    on: () => () => {},
  }
}

const until = async (ok: () => boolean, ms = 5000) => {
  for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 25))
}

function memoryHerdr() {
  const agents = new Map<string, AgentInfo>()
  const envs: Array<Record<string, string>> = []
  let tabs = 0
  const herdr: Herdr = {
    workspaces: async () => [{ workspace_id: 'w1', label: 'superagent' }],
    workspaceCreate: async () => ({ workspaceId: 'w1', tabId: 'w1:t0', paneId: 'w1:p0' }),
    tabCreate: async o => { tabs += 1; envs.push(o.env); return { tabId: `w1:t${tabs}`, paneId: `w1:p${tabs}` } },
    tabRename: async () => {},
    tabClose: async () => {},
    paneRun: async () => {},
    agentStart: async o => { const a = { name: o.name, pane_id: o.pane, agent: 'pi', agent_status: 'working' as const }; agents.set(o.name, a); return a },
    agentGet: async name => agents.get(name),
    tabList: async () => [],
    agentSendKeys: async () => {},
    agentPrompt: async () => {},
    paneRead: async () => '',
  }
  return { herdr, envs }
}

const paidEnv = (dir: string): Record<string, string> => ({
  PI_SUPERAGENT_PAID: 'on',
  PI_SUPERAGENT_PAID_MODELS: 'gpt-5',
  PI_SUPERAGENT_FREE_MODELS: 'local-relay/swift-next',
  PI_SUPERAGENT_PAID_CAP_DELEGATION_USD: '0.5',
  PI_SUPERAGENT_PAID_CAP_ASSIGNMENT_USD: '2',
  PI_SUPERAGENT_PAID_CAP_DAY_USD: '10',
  PI_SUPERAGENT_PAID_CAP_ACCOUNT_MONTH_USD: '150',
  PI_SUPERAGENT_PAID_CONCURRENCY: '1',
  PI_SUPERAGENT_PAID_GRANTS_PER_TICKET_DAY: '1',
  PI_SUPERAGENT_PAID_LEDGER: join(dir, 'router-side-ledger.jsonl'),
  PI_SUPERAGENT_PAID_SEAT_FILE: join(dir, 'paid-seat.json'),
  PI_SUPERAGENT_PAID_AGENT_DIR: join(dir, 'paid-agent'),
})

/** Runs the router's launch path and returns the worker tab's env; `ask` is the person's `paid-model:` comment — with it the mint writes a grant for the assignment, without it none. The request rides a comment because an issue open at the first poll is seeded as history, never fired as an ask. */
async function launchTabEnv(ticket: number, ask: string | null): Promise<Record<string, string>> {
  const dir = tmp()
  writeFileSync(join(dir, 'paid-seat.json'), JSON.stringify({ login: 'kevin@example.com', access: 'gho_seat' }))
  chmodSync(join(dir, 'paid-seat.json'), 0o600)
  const env = paidEnv(dir)
  Object.assign(process.env, env)
  const h = memoryHerdr()
  const pi = fakePi()
  const judgePrompt: string[] = []
  const sdk: SdkSurface = {
    createAgentSession: async (options) => {
      const tool = (options.customTools as RegisteredTool[])[0]!
      if (tool.name !== 'ticket_decide') throw new Error('the paid lane tests launch through herdr, never in-process')
      return { session: {
        sessionId: 'judge',
        prompt: async (t: string) => { judgePrompt.push(t) },
        subscribe: () => () => {}, abort: () => {}, dispose: () => {},
      } }
    },
    SessionManager: { inMemory: () => ({}) },
    DefaultResourceLoader: class { async reload() {} },
    getAgentDir: () => dir,
  }
  const issues: IssueState[] = [{
    issue: ticket, title: 'DO: rotate the keys', author: 'octocat', association: 'OWNER',
    createdAt: '2026-11-04T09:00:00Z', updatedAt: '2026-11-05T09:00:00Z',
  }]
  const comments: IssueComment[] = [{
    issue: ticket, author: 'octocat', association: 'OWNER', at: '2026-11-05T09:00:00Z',
    body: ask ?? 'Rotate the staging keys today.',
  }]
  const api: GithubApi = {
    issues: async () => [...issues],
    comments: async () => [...comments],
    postComment: async () => {},
  }
  const grants = parsePaidGrants('gpt-5:0.50')
  const config: RouterConfig = {
    dataDir: dir, worktreeRoot: join(dir, 'work'), self: 'pi-superagent', bots: new Set(), githubRepo: 'o/r',
    prepare: 'true', tickMs: 5, workers: 'herdr', allowDelegation: true,
    // The label-cap lane rides only on deployments that declare grants; the paid-lane table under test is paidDeliver's, so the no-ask launch declares none.
    ...(ask ? { paidModelGrants: grants } : {}),
    judgeSettleGraceMs: 25,
  }
  try {
    const running = createRouterExtension(pi, { config, sdk, herdr: h.herdr, githubApi: api })
    live.push(running)
    await running.tick()
    const evalId = /Assess eval (\S+)/.exec(judgePrompt.at(-1) ?? '')?.[1]
    expect(evalId, 'the ask reached the judge').toBeTruthy()
    pi.tools.get('ticket_decide')!.execute('judge-1', {
      evalId, kind: 'accept', reason: 'the operator asked', title: 'Ship tonight',
      scope: 'the named change', acknowledgement: 'on it',
    } as never)
    await until(() => h.envs.length === 1)
    expect(h.envs, 'the accepted ask launched one worker tab').toHaveLength(1)
    return h.envs[0]!
  } finally {
    for (const key of Object.keys(env)) delete process.env[key]
  }
}

const PAID_ASK = 'paid-model: Why does the loss spike at step 40k?\nmodel: gpt-5\ncap: 0.50'
const paidTabKeys = (env: Record<string, string>): string[] =>
  Object.keys(env).filter(k => k.startsWith('PI_SUPERAGENT_PAID') || k === 'PI_SUPERAGENT_FREE_MODELS')

describe('the launch env carries paid state only when a grant was minted', () => {
  it('with a minted grant, the tab carries the lane keys — including where the broker reads its seat from', async () => {
    const tab = await launchTabEnv(900, PAID_ASK)
    expect(tab.PI_SUPERAGENT_PAID, 'the lane is on in the tab, because the seat has a name').toBe('on')
    expect(tab.PI_SUPERAGENT_PAID_GRANT, 'the tab is told which grant it holds').toMatch(/^g-900-/)
    for (const key of PAID_ENV_KEYS) expect(tab[key], `the minted grant rides with ${key}`).toBeTruthy()
    expect(tab.PI_SUPERAGENT_PAID_SEAT_FILE, 'the broker runs in the worker tab, so the seat file rides with the grant')
      .toContain('paid-seat.json')
  })

  it('with no minted grant, the tab carries no PAID_* key other than PI_SUPERAGENT_PAID=off', async () => {
    const tab = await launchTabEnv(901, null)
    expect(paidTabKeys(tab), 'a worker that spends nothing holds no paid state: no seat file, no agent dir, no ledger').toEqual(['PI_SUPERAGENT_PAID'])
    expect(tab.PI_SUPERAGENT_PAID, 'the off switch rides, so the trail says the lane was refused, not absent').toBe('off')
    expect(tab.PI_SUPERAGENT_PAID_SEAT_FILE).toBeUndefined()
    expect(tab.PI_SUPERAGENT_PAID_AGENT_DIR).toBeUndefined()
    expect(JSON.stringify(tab), 'the seat file path itself never rides to a worker with no grant').not.toContain('paid-seat.json')
  })
})
