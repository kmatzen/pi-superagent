import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  activeGrant, appendPaidRecord, authorize, brokerIssue, egressShapeProblems, grantFromComment, inFlightOf,
  paidGuard, paidPolicy, readPaidLedger, requestedModels, spentAssignment, spentDay, spentMonth, spentOf,
  type ChildShape, type Grant, type PaidPolicy,
} from '../src/pi/paid-lane.ts'

const NOW = '2026-12-09T12:00:00.000Z'
const PAID = 'github-copilot/claude-sonnet-5.5'

const dir = (): string => mkdtempSync(join(tmpdir(), 'paid-'))

const ADMISSIBLE: ChildShape = {
  tools: [], context: 'fresh', inheritProjectContext: false, inheritGlobalContext: false,
  inheritSkills: false, systemPromptMode: 'replace', cwdInsideRepo: false,
}

const policy = (over: Partial<PaidPolicy['caps']> & { on?: boolean; models?: string[] } = {}): PaidPolicy => ({
  on: over.on ?? true, lane: 'reasoning-only', models: over.models ?? [PAID],
  caps: {
    delegationUsd: over.delegationUsd ?? 0.5, assignmentUsd: over.assignmentUsd ?? 2,
    dayUsd: over.dayUsd ?? 10, accountMonthUsd: over.accountMonthUsd ?? 150,
  },
  concurrency: 1,
})

const grant = (over: Partial<Grant> = {}): Grant => ({
  id: 'g-1', ticket: '1566', session: 'worker-a', scope: 'Is a lock-free ring the right shape for this?',
  model: PAID, capUsd: 0.5, uses: 1, mintedAt: NOW, expiresAt: '2026-12-09T20:00:00.000Z', ...over,
})

const ask = (over: Partial<Parameters<typeof authorize>[0]> = {}): Parameters<typeof authorize>[0] => ({
  model: PAID, ask: grant().scope, shape: ADMISSIBLE,
  estimateUsd: 0.1, session: 'worker-a', now: NOW, ...over,
})

const clean = { assignmentUsd: 0, dayUsd: 0, accountMonthUsd: 0, inFlight: 0 }

const fakePi = (): { pi: { on(e: string, h: (e?: unknown) => unknown): void }; call: (tool: string, input: object) => unknown } => {
  const handlers: Record<string, (e?: unknown) => unknown> = {}
  return {
    pi: { on: (e, h) => { handlers[e] = h } },
    call: (toolName, input) => handlers.tool_call?.({ toolName, input }),
  }
}

describe('paid policy defaults', () => {
  it('AC10: the lane is inert on merge, and the refusal names who raises the ceiling', () => {
    const p = paidPolicy({})
    expect(p.on).toBe(false)
    expect(p.caps.accountMonthUsd).toBe(0)
    const d = authorize(ask(), policy({ on: false }), grant(), 0, clean)
    expect(d.allow).toBe(false)
    if (!d.allow) expect(d.reason).toContain('operator')
    const zero = authorize(ask(), policy({ accountMonthUsd: 0 }), grant(), 0, clean)
    expect(!zero.allow && zero.code).toBe('cap-account')
  })

  it('reads caps and the model scope from the environment', () => {
    const p = paidPolicy({
      PI_SUPERAGENT_PAID: 'on', PI_SUPERAGENT_PAID_MODELS: `${PAID}, github-copilot/claude-opus-5.5`,
      PI_SUPERAGENT_PAID_CAP_DAY_USD: '4.25', PI_SUPERAGENT_PAID_CONCURRENCY: '0',
    })
    expect(p.on).toBe(true)
    expect(p.models).toEqual([PAID, 'github-copilot/claude-opus-5.5'])
    expect(p.caps.dayUsd).toBe(4.25)
    expect(p.concurrency).toBe(1)
  })
})

describe('authorize: the grant is per ask and per assignment', () => {
  it('AC1: no grant is refused, and the refusal says how to get one', () => {
    const d = authorize(ask(), policy(), undefined, 0, clean)
    expect(!d.allow && d.code).toBe('no-grant')
    expect(!d.allow && d.reason).toContain('paid-model:')
  })

  it('AC4: a grant minted for assignment A grants nothing to assignment B on the same ticket', () => {
    const d = authorize(ask({ session: 'worker-b' }), policy(), grant(), 0, clean)
    expect(!d.allow && d.code).toBe('other-session')
  })

  it('a grant that aged out is refused', () => {
    const d = authorize(ask({ now: '2026-12-10T00:00:00.000Z' }), policy(), grant(), 0, clean)
    expect(!d.allow && d.code).toBe('expired')
  })

  it('the model ceiling is the grant’s, not the operator’s', () => {
    const d = authorize(ask({ model: 'github-copilot/claude-opus-5.5' }), policy(), grant(), 0, clean)
    expect(!d.allow && d.code).toBe('model-out-of-scope')
  })

  it('a model outside the scope is refused even with a grant naming it', () => {
    const opus = 'github-copilot/claude-opus-5.5'
    const d = authorize(ask({ model: opus }), policy({ models: [PAID] }), grant({ model: opus }), 0, clean)
    expect(!d.allow && d.code).toBe('model-not-allowed')
  })

  it('AC2: past its cap the grant is spent, and the answer is a refusal the session survives', () => {
    const d = authorize(ask(), policy(), grant(), 0.5, clean)
    expect(!d.allow && d.code).toBe('uses-spent')
    expect(!d.allow && d.reason).toContain('$0.50')
  })

  it('the day, assignment and account ceilings each stop a run', () => {
    const code = (d: ReturnType<typeof authorize>): unknown => (d.allow ? 'allowed' : d.code)
    expect(code(authorize(ask(), policy(), grant(), 0, { ...clean, dayUsd: 9.95 }))).toBe('cap-day')
    expect(code(authorize(ask(), policy(), grant(), 0, { ...clean, assignmentUsd: 1.95 }))).toBe('cap-assignment')
    expect(code(authorize(ask(), policy(), grant(), 0, { ...clean, accountMonthUsd: 149.95 }))).toBe('cap-account')
  })

  it('one paid delegation at a time, because a human shares the seat (C1)', () => {
    const d = authorize(ask(), policy(), grant(), 0, { ...clean, inFlight: 1 })
    expect(!d.allow && d.code).toBe('concurrency')
  })

  it('G4: an estimate that cannot fit the remaining cap is refused before the request leaves', () => {
    const d = authorize(ask({ estimateUsd: 0.45 }), policy(), grant({ capUsd: 0.5 }), 0.1, clean)
    expect(!d.allow && d.code).toBe('estimate-over-cap')
  })

  it('AC15: a question the worker composed is refused; only the grant’s own words leave', () => {
    const d = authorize(ask({ ask: 'here is my code, review it' }), policy(), grant(), 0, clean)
    expect(!d.allow && d.code).toBe('ask-not-humans')
    expect(!d.allow && d.reason).toContain('derived from the code you read')
  })
})

describe('AC13/AC14: the egress shape, one field at a time', () => {
  it('the admissible shape is admissible', () => {
    expect(egressShapeProblems(ADMISSIBLE)).toEqual([])
  })

  const cases: Array<[string, Partial<ChildShape>]> = [
    ['tools', { tools: ['read'] }],
    ['context: fork', { context: 'fork' }],
    ['inheritProjectContext', { inheritProjectContext: true }],
    ['inheritGlobalContext', { inheritGlobalContext: true }],
    ['inheritSkills', { inheritSkills: true }],
    ['systemPromptMode: append', { systemPromptMode: 'append' }],
    ['cwdInsideRepo', { cwdInsideRepo: true }],
  ]
  it.each(cases)('a child with %s is refused, naming the field', (_label, over) => {
    const problems = egressShapeProblems({ ...ADMISSIBLE, ...over })
    expect(problems).toHaveLength(1)
    expect(problems[0]?.split(':')[0]).toBe(String(Object.keys(over)[0]))
  })

  it('AC14: an omitted tools field resolves to the full builtin set, and that is refused', () => {
    expect(egressShapeProblems({ ...ADMISSIBLE, tools: ['read', 'bash', 'write'] })).toHaveLength(1)
  })

  it('a paid delegation whose child shape the guard cannot see fails closed, not open', () => {
    const file = join(dir(), 'paid-ledger.jsonl')
    appendPaidRecord(file, { type: 'grant', at: NOW, grant: grant() })
    const { pi, call } = fakePi()
    paidGuard(pi, {
      PI_SUPERAGENT_PAID: 'on', PI_SUPERAGENT_PAID_MODELS: PAID, PI_SUPERAGENT_PAID_CAP_ACCOUNT_MONTH_USD: '150',
      PI_SUPERAGENT_PAID_LEDGER: file, PI_SUPERAGENT_WORKER_SESSION: 'worker-a',
    }, { now: () => NOW })
    const blocked = call('subagent', { model: PAID, task: grant().scope }) as { block?: boolean; reason?: string }
    expect(blocked.block).toBe(true)
    expect(blocked.reason).toContain('repository content')
  })
})

describe('AC17-AC20: the broker is the last line', () => {
  const seat = { access: 'tid=seat;exp=soon' }

  it('AC17: a seat file carrying a refresh token is refused, because a renewable seat makes every cap advisory', () => {
    const a = brokerIssue(grant(), { ...seat, refresh: 'ghu_renewable' }, policy(), 0, NOW)
    expect(a.ok).toBe(false)
    if (!a.ok) expect(a.reason).toContain('refresh token')
  })

  it('AC18: a spent grant gets no token, with the caps set absurdly high so the credential is what is proved', () => {
    const wide = policy({ delegationUsd: 1e6, assignmentUsd: 1e6, dayUsd: 1e6, accountMonthUsd: 1e6 })
    const a = brokerIssue(grant({ capUsd: 0.5 }), seat, wide, 0.5, NOW)
    expect(a.ok).toBe(false)
    if (!a.ok) expect(a.reason).toContain('spent')
  })

  it('an expired grant gets no token', () => {
    expect(brokerIssue(grant(), seat, policy(), 0, '2026-12-11T00:00:00.000Z').ok).toBe(false)
  })

  it('AC19: the token is the access token alone, and its lifetime never outlives the grant', () => {
    const soon = brokerIssue(grant(), seat, policy(), 0, NOW, 20)
    expect(soon.ok).toBe(true)
    if (soon.ok) {
      expect(soon.token).toBe(seat.access)
      expect(JSON.stringify(soon)).not.toContain('refresh')
      expect(soon.expiresAt <= grant().expiresAt).toBe(true)
    }
    const long = brokerIssue(grant({ expiresAt: '2026-12-09T12:05:00.000Z' }), seat, policy(), 0, NOW, 60)
    if (long.ok) expect(long.expiresAt).toBe('2026-12-09T12:05:00.000Z')
  })

  it('AC20: the off switch is the broker refusing, and it revokes nothing on the GitHub side', () => {
    const off = brokerIssue(grant(), seat, policy({ on: false }), 0, NOW)
    expect(off.ok).toBe(false)
    if (!off.ok) expect(off.reason).toContain('off')
    expect(brokerIssue(grant(), seat, policy({ accountMonthUsd: 0 }), 0, NOW).ok).toBe(false)
    expect(brokerIssue(grant(), undefined, policy(), 0, NOW).ok).toBe(false)
  })
})

describe('the ledger: one file answers what we spent', () => {
  let file: string
  beforeEach(() => { file = join(dir(), 'paid-ledger.jsonl') })

  const charge = (usd: number, session = 'worker-a', at = NOW, grantId = 'g-1'): void =>
    appendPaidRecord(file, { type: 'charge', at, grantId, ticket: '1566', session, model: PAID, usd })

  it('sums spend per grant, per day, per assignment, and per month', () => {
    charge(0.2); charge(0.3); charge(5, 'worker-b', '2026-11-09T12:00:00.000Z', 'g-9')
    appendFileSync(file, '{ torn line\n')
    expect(spentOf(file, 'g-1')).toBeCloseTo(0.5)
    expect(spentDay(file, '2026-12-09')).toBeCloseTo(0.5)
    expect(spentMonth(file, '2026-12')).toBeCloseTo(0.5)
    expect(spentAssignment(file, 'worker-a')).toBeCloseTo(0.5)
    expect(readPaidLedger(file)).toHaveLength(3)
  })

  it('a grant is active for its own session only, inside its life, with uses and dollars left', () => {
    appendPaidRecord(file, { type: 'grant', at: NOW, grant: grant() })
    appendPaidRecord(file, { type: 'grant', at: NOW, grant: grant({ id: 'g-2', session: 'worker-b' }) })
    expect(activeGrant(file, 'worker-a', NOW)?.id).toBe('g-1')
    expect(activeGrant(file, 'worker-c', NOW)).toBeUndefined()
    expect(activeGrant(file, 'worker-b', '2026-12-30T00:00:00.000Z')).toBeUndefined()
    charge(0.5)
    expect(activeGrant(file, 'worker-a', NOW)).toBeUndefined()
  })

  it('a token issued and not yet charged is an in-flight delegation', () => {
    appendPaidRecord(file, { type: 'token', at: NOW, grantId: 'g-1', expiresAt: NOW })
    expect(inFlightOf(file)).toBe(1)
    charge(0.1)
    expect(inFlightOf(file)).toBe(0)
  })
})

describe('the human’s authorization, read off the ticket', () => {
  it('a paid-model comment with a question, a model and a cap mints a grant', () => {
    const g = grantFromComment([
      'paid-model: "Is a lock-free ring the right shape here?"',
      'model: github-copilot/claude-opus-5.5',
      'cap: 0.50',
    ].join('\n'), { ticket: '1566', session: 'worker-a' }, NOW)
    expect(g).not.toBeNull()
    expect(g?.scope).toBe('Is a lock-free ring the right shape here?')
    expect(g?.model).toBe('github-copilot/claude-opus-5.5')
    expect(g?.capUsd).toBe(0.5)
    expect(g?.uses).toBe(1)
    expect((g?.expiresAt ?? '') > NOW).toBe(true)
  })

  it('AC9: a label with no question under it is not an authorization', () => {
    expect(grantFromComment('paid-model:', { ticket: '1', session: 's' }, NOW)).toBeNull()
    expect(grantFromComment('paid-model: a question', { ticket: '1', session: 's' }, NOW)).toBeNull()
    expect(grantFromComment('paid-model: a question\nmodel: github-copilot/claude-opus-5.5', { ticket: '1', session: 's' }, NOW)).toBeNull()
    expect(grantFromComment('nothing here', { ticket: '1', session: 's' }, NOW)).toBeNull()
  })
})

describe('the guard in the worker’s own pi', () => {
  const env = {
    PI_SUPERAGENT_PAID: 'on', PI_SUPERAGENT_PAID_MODELS: PAID,
    PI_SUPERAGENT_PAID_CAP_ACCOUNT_MONTH_USD: '150', PI_SUPERAGENT_FREE_MODELS: 'local-relay/swift-next',
  }

  it('names every model a delegation asks for, including per-child models in a fan-out', () => {
    expect(requestedModels({ model: PAID })).toEqual([PAID])
    expect(requestedModels({ options: { model: PAID } })).toEqual([PAID])
    expect(requestedModels({ args: { tasks: [{ model: PAID }, { model: 'other/y' }] } })).toEqual([PAID, 'other/y'])
    expect(requestedModels({ model: 'inherit' })).toEqual([])
  })

  it('AC5: the off switch refuses every paid model, and the free lane still delegates', () => {
    const off = fakePi()
    paidGuard(off.pi, { ...env, PI_SUPERAGENT_PAID: 'off' })
    expect((off.call('subagent', { model: PAID, task: 'q' }) as { block?: boolean }).block).toBe(true)

    const on = fakePi()
    paidGuard(on.pi, env)
    expect(on.call('subagent', { model: 'local-relay/swift-next', task: 'q' })).toBeUndefined()
    expect(on.call('subagent', { task: 'q' })).toBeUndefined()
    expect(on.call('bash', { command: 'ls' })).toBeUndefined()
  })

  it('a worker that names no ledger and no session is still a guarded worker (G2, G5, G6)', () => {
    const state = dir()
    const workerDir = join(state, 'workers', 'sess-7')
    mkdirSync(workerDir, { recursive: true })
    const { pi, call } = fakePi()
    paidGuard(pi, { ...env, PI_SUPERAGENT_STATE: state, PI_SUPERAGENT_WORKER_DIR: workerDir },
      { now: () => NOW, shape: () => ADMISSIBLE })

    const refused = call('subagent', { model: PAID, task: grant().scope }) as { block?: boolean }
    expect(refused.block).toBe(true)
    const written = readPaidLedger(join(state, 'paid-ledger.jsonl'))
    expect(written[0]).toMatchObject({ type: 'refuse', code: 'no-grant', session: 'sess-7' })

    appendPaidRecord(join(state, 'paid-ledger.jsonl'), { type: 'grant', at: NOW, grant: grant({ session: 'sess-7' }) })
    expect(call('subagent', { model: PAID, task: grant({ session: 'sess-7' }).scope })).toBeUndefined()
  })

  it('AC2: a refusal blocks the call and writes the reason to the ledger, leaving the worker running', () => {
    const file = join(dir(), 'paid-ledger.jsonl')
    const { pi, call } = fakePi()
    paidGuard(pi, { ...env, PI_SUPERAGENT_PAID_LEDGER: file, PI_SUPERAGENT_WORKER_SESSION: 'worker-a' },
      { now: () => NOW, shape: () => ADMISSIBLE })
    const blocked = call('subagent', { model: PAID, task: grant().scope }) as { block?: boolean; reason?: string }
    expect(blocked.block).toBe(true)
    expect(blocked.reason).toContain('paid-model:')
    expect(readPaidLedger(file)[0]).toMatchObject({ type: 'refuse', code: 'no-grant', model: PAID })
  })

  it('a grant, an admissible shape and the human’s own words is the one path that is allowed', () => {
    const file = join(dir(), 'paid-ledger.jsonl')
    appendPaidRecord(file, { type: 'grant', at: NOW, grant: grant() })
    const { pi, call } = fakePi()
    paidGuard(pi, { ...env, PI_SUPERAGENT_PAID_LEDGER: file, PI_SUPERAGENT_WORKER_SESSION: 'worker-a' },
      { now: () => NOW, shape: () => ADMISSIBLE })
    expect(call('subagent', { model: PAID, task: grant().scope })).toBeUndefined()
  })
})
