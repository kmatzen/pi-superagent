import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  authorizeDelegation, checkFleetSpend, COST_FIELD, declaredModels, fleetSpendUsd, grantFor, ledgerPath,
  PAID_CAPABLE_TOOLS, PAID_MODEL_LIMIT_USD, paidAsk, paidModelName, parsePaidModelLabel, parsePaidModelLabels,
  readLedger, spendCapOf, spentUsd, type PaidEvent, type PaidGrant,
} from '../src/pi/delegation.ts'
import { decideToolCall, type ToolCallPolicy } from '../src/pi/workspace.ts'
import { workerToolPolicy } from '../src/pi/worker-role.ts'
import { paidGuard } from '../src/pi/paid-lane.ts'
import { paidBrief } from '../src/pi/router.ts'

const MODEL = 'Claude Sonnet 4.5 (paid)'
const AT = '2026-01-15T12:00:00.000Z'

const grants = (...specs: Array<[string, number]>): PaidGrant[] =>
  specs.map(([model, capUsd]) => ({ model, capUsd, label: `paid-model=${model}:${capUsd}` }))

const event = (over: Partial<PaidEvent> = {}): PaidEvent =>
  ({ at: AT, ticket: 'agent-inbox#1566', tool: 'subagent', model: MODEL, authorizedUsd: 1, capUsd: 2, spendCapUsd: PAID_MODEL_LIMIT_USD, ...over })

describe('the paid-model grant label', () => {
  it('reads a model and its cap', () => {
    expect(parsePaidModelLabel(' paid-model=Claude Sonnet 4.5 (paid):2.50 ')).toEqual({ model: 'Claude Sonnet 4.5 (paid)', capUsd: 2.5, label: 'paid-model=Claude Sonnet 4.5 (paid):2.50' })
  })

  it('refuses a label that is not a money grant', () => {
    for (const label of ['paid-model', 'paid-model=gpt-5', 'paid-model=gpt-5:', 'paid-model=gpt-5:abc', 'paid-model=gpt-5:0', 'paid-model=gpt-5:-1', 'paid-model=:2', 'paid-model=gpt-5:2.555', 'needs-paid-model=gpt-5:2']) {
      expect(parsePaidModelLabel(label), label).toBeUndefined()
    }
  })

  it('keeps one grant per model and ignores the other labels on the board', () => {
    expect(parsePaidModelLabels(['priority:high', `paid-model=${MODEL}:2`, 'paid-model=other (paid):1', `paid-model=${MODEL}:4`]).map(g => `${g.model}:${g.capUsd}`))
      .toEqual([`${MODEL}:4`, 'other (paid):1'])
  })

  it('names the paid models by the marker the harness uses', () => {
    expect([MODEL, 'claude-sonnet-4.5-paid', 'paid-gpt-5'].map(paidModelName)).toEqual([true, true, true])
    expect(['gpt-5', 'claude-sonnet-4.5', 'qwen3.5-flash', 'repair'].map(paidModelName)).toEqual([false, false, false, false])
  })
})

describe('authorizeDelegation: the cap, read before the call', () => {
  it('allows an ask that fits the grant and charges its estimate', () => {
    const d = authorizeDelegation({ grants: grants([MODEL, 2]), events: [], ask: { model: MODEL, estUsd: 1.5 }, ticket: 'T', tool: 'subagent', at: AT })
    expect(d.allow).toBe(true)
    expect(d.charged).toMatchObject({ ticket: 'T', model: MODEL, authorizedUsd: 1.5, capUsd: 2 })
  })

  it('refuses an over-cap ask before the model runs', () => {
    const d = authorizeDelegation({ grants: grants([MODEL, 2]), events: [], ask: { model: MODEL, estUsd: 2.5 }, ticket: 'T', tool: 'subagent', at: AT })
    expect(d.allow).toBe(false)
    expect(d.charged).toBeUndefined()
    expect(d.reason).toMatch(/over cap/)
    expect(d.reason).toMatch(/\$2\.50 of \$2\.00/)
  })

  it('charges the grant: asks accumulate to the cap and stop at it', () => {
    const g = grants([MODEL, 2])
    const first = authorizeDelegation({ grants: g, events: [], ask: { model: MODEL, estUsd: 1.5 }, ticket: 'T', tool: 'subagent', at: AT })
    expect(first.allow).toBe(true)
    const second = authorizeDelegation({ grants: g, events: [first.charged!], ask: { model: MODEL, estUsd: 1 }, ticket: 'T', tool: 'subagent', at: AT })
    expect(second.allow).toBe(false)
    expect(second.reason).toMatch(/\$1\.50 is already authorised/)
    expect(authorizeDelegation({ grants: g, events: [first.charged!], ask: { model: MODEL, estUsd: 0.5 }, ticket: 'T', tool: 'subagent', at: AT }).allow).toBe(true)
  })

  it('opens the cap again when the window has passed', () => {
    const spent = spentUsd([event({ at: '2026-01-14T10:00:00.000Z' })], 'agent-inbox#1566', MODEL, AT)
    expect(spent).toBe(0)
    expect(spentUsd([event()], 'agent-inbox#1566', MODEL, AT)).toBe(1)
  })

  it('never spends the grant of one ticket on another', () => {
    const d = authorizeDelegation({ grants: grants([MODEL, 2]), events: [event({ authorizedUsd: 2, ticket: 'agent-inbox#9' })], ask: { model: MODEL, estUsd: 2 }, ticket: 'agent-inbox#1566', tool: 'subagent', at: AT })
    expect(d.allow).toBe(true)
  })

  it('refuses a model no label names, and says which label is needed', () => {
    const d = authorizeDelegation({ grants: grants([MODEL, 2]), events: [], ask: { model: 'gpt-5-mini (paid)', estUsd: 0.5 }, ticket: 'T', tool: 'subagent', at: AT })
    expect(d.allow).toBe(false)
    expect(d.reason).toMatch(/no grant/)
    expect(d.reason).toMatch(/paid-model=gpt-5-mini \(paid\):<usd>/)
  })

  it('refuses an ask that declares no cost, fail-closed', () => {
    expect(authorizeDelegation({ grants: grants([MODEL, 2]), events: [], ask: { model: MODEL, estUsd: 0 }, ticket: 'T', tool: 'subagent', at: AT }).reason).toMatch(/must declare/)
  })

  it('refuses every paid delegation while the ledger cannot be read', () => {
    const d = authorizeDelegation({ grants: grants([MODEL, 2]), events: [], ask: { model: MODEL, estUsd: 1 }, ticket: 'T', tool: 'subagent', at: AT, unreadableLedger: '/state/paid-delegations.jsonl: EACCES' })
    expect(d.allow).toBe(false)
    expect(d.reason).toMatch(/ledger unreadable/)
  })

  it('holds a fleet-wide ceiling over the grants', () => {
    const events = [event({ ticket: 'A' }), event({ ticket: 'B', authorizedUsd: 2 })]
    expect(fleetSpendUsd(events, AT)).toBe(3)
    expect(checkFleetSpend(events, 1, AT, 5).allow).toBe(true)
    const blocked = checkFleetSpend(events, 2.5, AT, 5)
    expect(blocked.allow).toBe(false)
    expect(blocked.reason).toMatch(/fleet cap/)
  })

  it('falls back to the deployment default when no spend cap is configured', () => {
    expect(spendCapOf(undefined)).toBe(PAID_MODEL_LIMIT_USD)
    expect(spendCapOf(0)).toBe(PAID_MODEL_LIMIT_USD)
    expect(spendCapOf(12)).toBe(12)
    expect(grantFor(grants([MODEL, 2]), ' gpt-5 ')).toBeUndefined()
  })
})

describe('reading a delegation call as a paid ask', () => {
  it('finds the models a call names, on the call and in a parallel fan-out', () => {
    expect(declaredModels({ model: 'a', tasks: [{ model: 'b' }, { agent: 'c' }], args: { tasks: [{ model: 'd' }] } })).toEqual(['a', 'b', 'd'])
  })

  it('refuses a paid call with no cost declared, of any shape', () => {
    expect(paidAsk('subagent', { model: MODEL }).problem).toMatch(/maxCostUsd` is missing/)
    expect(paidAsk('subagent', { model: MODEL, [COST_FIELD]: 'free' }).problem).toMatch(/number greater than 0/)
    expect(paidAsk('session_spawn', { model: MODEL, [COST_FIELD]: 1 }).problem).toMatch(/`task`/)
  })

  it('refuses one call that pays two models, and reads one that pays one', () => {
    expect(paidAsk('subagent', { model: MODEL, [COST_FIELD]: 1, tasks: [{ model: 'other (paid)', [COST_FIELD]: 1 }] }).problem).toMatch(/2 paid models/)
    expect(paidAsk('subagent', { model: MODEL, [COST_FIELD]: 1, agent: 'scout' }).ask).toEqual({ model: MODEL, estUsd: 1 })
  })

  it('leaves a free delegation alone, and lists the tools it reads', () => {
    expect(paidAsk('subagent', { agent: 'scout', model: 'qwen3.5-flash' })).toEqual({ paid: false })
    expect(PAID_CAPABLE_TOOLS).toEqual(['subagent', 'workflow', 'session_spawn'])
  })
})

describe('the tool_call guard: the cap in front of the model', () => {
  let dir = ''

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'paidguard-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  const policy = (over: Partial<NonNullable<ToolCallPolicy['paidModel']>> = {}): ToolCallPolicy => ({
    blocked: [],
    workspace: dir,
    allowDelegation: true,
    paidModel: { grants: grants([MODEL, 2]), stateDir: dir, ticket: 'agent-inbox#1566', at: () => AT, ...over },
  })

  const delegation = (args: Record<string, unknown>) => ({ toolName: 'subagent', args: { agent: 'scout', task: 'read the logs', ...args } })

  it('refuses an over-cap delegation before the model runs', () => {
    const deny = decideToolCall(delegation({ model: MODEL, [COST_FIELD]: 2.5 }), policy())
    expect(deny?.deny).toMatch(/over cap/)
    expect(readLedger(dir).events).toEqual([])
  })

  it('allows a bounded ask on a granted model and writes the charge it was approved on', () => {
    expect(decideToolCall(delegation({ model: MODEL, [COST_FIELD]: 1.5 }), policy())).toBeUndefined()
    expect(readLedger(dir).events).toEqual([
      { at: AT, ticket: 'agent-inbox#1566', tool: 'subagent', model: MODEL, authorizedUsd: 1.5, capUsd: 2, spendCapUsd: PAID_MODEL_LIMIT_USD },
    ])
  })

  it('refuses the ask that passes the cap the first charge opened', () => {
    const p = policy()
    expect(decideToolCall(delegation({ model: MODEL, [COST_FIELD]: 1.5 }), p)).toBeUndefined()
    expect(decideToolCall(delegation({ model: MODEL, [COST_FIELD]: 1 }), p)?.deny).toMatch(/over cap/)
  })

  it('carries the spend across a restart of the worker', () => {
    expect(decideToolCall(delegation({ model: MODEL, [COST_FIELD]: 2 }), policy())).toBeUndefined()
    expect(decideToolCall(delegation({ model: MODEL, [COST_FIELD]: 0.5 }), policy())?.deny).toMatch(/over cap/)
  })

  it('refuses a paid model the ticket carries no label for', () => {
    expect(decideToolCall(delegation({ model: 'gpt-5-mini (paid)', [COST_FIELD]: 0.5 }), policy())?.deny).toMatch(/no grant/)
  })

  it('refuses a paid model when the ticket carries no grant at all', () => {
    expect(decideToolCall(delegation({ model: MODEL, [COST_FIELD]: 0.5 }), policy({ grants: [] }))?.deny).toMatch(/no grant/)
  })

  it('refuses a paid model in a parallel fan-out', () => {
    const deny = decideToolCall({ toolName: 'subagent', args: { workflow: 'parallel', args: { tasks: [{ agent: 'scout', task: 'x' }, { agent: 'worker', task: 'y', model: MODEL, [COST_FIELD]: 3 }] } } }, policy())
    expect(deny?.deny).toMatch(/over cap/)
    expect(decideToolCall({ toolName: 'subagent', args: { workflow: 'parallel', args: { tasks: [{ agent: 'worker', task: 'y', model: MODEL }] } } }, policy())?.deny).toMatch(/maxCostUsd` is missing/)
  })

  it('refuses a paid session_spawn, and one with no task named', () => {
    expect(decideToolCall({ toolName: 'session_spawn', args: { model: MODEL, task: 'check the logs', [COST_FIELD]: 3 } }, policy())?.deny).toMatch(/over cap/)
    expect(decideToolCall({ toolName: 'session_spawn', args: { model: MODEL } }, policy())?.deny).toMatch(/maxCostUsd` is missing/)
  })

  it('leaves a free delegation to a free model alone', () => {
    expect(decideToolCall(delegation({ model: 'qwen3.5-flash' }), policy())).toBeUndefined()
    expect(decideToolCall({ toolName: 'session_bus', args: { action: 'list' } }, policy())).toBeUndefined()
    expect(readLedger(dir).events).toEqual([])
  })

  it('refuses a paid delegation whose model it cannot read', () => {
    expect(decideToolCall({ toolName: 'workflow', args: { script: 'agent("x", { model: "Claude Sonnet 4.5 (paid)" })' } }, policy())?.deny).toMatch(/paid model/)
  })

  it('refuses every paid delegation when the ledger cannot be read', () => {
    mkdirSync(ledgerPath(dir), { recursive: true })
    expect(decideToolCall(delegation({ model: MODEL, [COST_FIELD]: 0.5 }), policy())?.deny).toMatch(/ledger unreadable/)
  })

  it('refuses a paid delegation past the day ceiling of the deployment', () => {
    const p = policy({ spendCapUsd: 2 })
    expect(decideToolCall(delegation({ model: MODEL, [COST_FIELD]: 1.5 }), p)).toBeUndefined()
    expect(decideToolCall(delegation({ model: MODEL, [COST_FIELD]: 1 }), p)?.deny).toMatch(/fleet cap/)
  })

  it('refuses a paid model over a closed delegation, and says delegation is closed', () => {
    const closed: ToolCallPolicy = { blocked: [], workspace: dir, allowDelegation: false, paidModel: { grants: grants([MODEL, 2]), stateDir: dir, ticket: 'T', at: () => AT } }
    expect(decideToolCall(delegation({ model: MODEL, [COST_FIELD]: 0.5 }), closed)?.deny).toMatch(/closed to a ticket worker/)
  })

  it('keeps a ledger the guard wrote readable, and refuses a ledger that is not json', () => {
    expect(decideToolCall(delegation({ model: MODEL, [COST_FIELD]: 1 }), policy())).toBeUndefined()
    writeFileSync(ledgerPath(dir), '{not json}\n')
    expect(readLedger(dir).unreadable).toMatch(/not json/)
    expect(decideToolCall(delegation({ model: MODEL, [COST_FIELD]: 1 }), policy())?.deny).toMatch(/ledger unreadable/)
  })

  it('refuses a paid delegation with no grant and no delegation policy at all', () => {
    const plain: ToolCallPolicy = { blocked: [], workspace: dir, allowDelegation: true }
    expect(decideToolCall(delegation({ model: MODEL, [COST_FIELD]: 0.5 }), plain)?.deny).toMatch(/no paid delegation is authorised/)
  })
})

describe('the label grant beside the paid lane', () => {
  let state = ''

  beforeEach(() => {
    state = mkdtempSync(join(tmpdir(), 'paidlane-'))
  })

  afterEach(() => {
    rmSync(state, { recursive: true, force: true })
  })

  const laneGuard = () => {
    const handlers: Record<string, (e?: unknown) => unknown> = {}
    paidGuard({ on: (event, handler) => { handlers[event] = handler } },
      { PI_SUPERAGENT_STATE: state, PI_SUPERAGENT_WORKER_SESSION: 'worker-a' })
    return (toolName: string, input: Record<string, unknown>) =>
      handlers.tool_call?.({ toolName, input }) as { block?: boolean; reason?: string } | undefined
  }

  it('reads the grant the router put in the launch env, and no grant when the ticket carries none', () => {
    const policy = workerToolPolicy({
      PI_SUPERAGENT_PAID_MODEL: '1', PI_SUPERAGENT_PAID_MODEL_GRANTS: `priority:high, paid-model=${MODEL}:2`,
      PI_SUPERAGENT_STATE: state, PI_SUPERAGENT_TICKET: 'agent-inbox#1566', PI_SUPERAGENT_PAID_MODEL_LIMIT_USD: '3',
    })
    expect(policy.paidModel).toMatchObject({
      ticket: 'agent-inbox#1566', stateDir: state, spendCapUsd: 3,
      grants: [{ model: MODEL, capUsd: 2, label: `paid-model=${MODEL}:2` }],
    })
    expect(workerToolPolicy({}).paidModel).toBeUndefined()
  })

  it('refuses the call the cap allows, because a label is a ceiling and the lane is the gate', () => {
    const args = { agent: 'scout', task: 'read the logs', model: MODEL, [COST_FIELD]: 1 }
    expect(decideToolCall({ toolName: 'subagent', args }, {
      blocked: [], workspace: state, allowDelegation: true,
      paidModel: { grants: grants([MODEL, 2]), stateDir: state, ticket: 'agent-inbox#1566', at: () => AT },
    })).toBeUndefined()
    const refused = laneGuard()('subagent', args)
    expect(refused?.block).toBe(true)
    expect(refused?.reason).toMatch(/paid lane is off/)
    expect(readLedger(state).events.length).toBe(1)
  })

  it('tells the worker its brief is a ceiling and the lane is the gate', () => {
    expect(paidBrief(grants([MODEL, 2]), 5)).toMatch(/ceiling, not the lane/)
  })
})
