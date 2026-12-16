import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { mintGrant, mintPaidGrant, grantsMintedFor, readPaidSeat, paidLaneEnv, mintBrief, PAID_ENV_KEYS, type Mint } from '../src/pi/paid-mint.ts'
import { paidPolicy, paidGuard, readPaidLedger, spentOf, type Grant, type PaidPolicy } from '../src/pi/paid-lane.ts'
import { declaredChildShape, declaredCostUsd } from '../src/pi/paid-lane.ts'
import { COST_FIELD } from '../src/pi/delegation.ts'

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'paid-mint-')); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const NOW = '2026-01-15T12:00:00.000Z'
const MODEL = 'github-copilot/claude-sonnet-5.5'
const LABEL = `paid-model=${MODEL}:0.50`
const ASK = [`paid-model: Why does the loss spike at step 40k?\nmodel: ${MODEL}\ncap: 0.50`]
const policy = (over: NodeJS.ProcessEnv = {}): PaidPolicy =>
  paidPolicy({ PI_SUPERAGENT_PAID: 'on', PI_SUPERAGENT_PAID_MODELS: MODEL, ...over })

const why = (mint: Mint): string => mint.ok ? '' : mint.reason
const grantOf = (mint: Mint): Grant => mint.ok ? mint.grant : ({} as Grant)

const request = (over: Partial<Parameters<typeof mintGrant>[0]> = {}) => ({
  ticket: 'agent-inbox#1566', session: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890', labels: [LABEL], asks: ASK,
  seatLogin: 'kevin@example.com', policy: policy(), now: NOW, ...over,
})

describe('minting one paid delegation per ask', () => {
  it('mints the ask a person authorized: their words, their model, their cap, one use, keyed to the assignment', () => {
    const mint = mintGrant(request())
    expect(mint.ok).toBe(true)
    expect(grantOf(mint)).toMatchObject({
      ticket: 'agent-inbox#1566', session: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
      scope: 'Why does the loss spike at step 40k?', model: MODEL, capUsd: 0.5, uses: 1,
    })
    expect(grantOf(mint).id).toBe('g-agent-inbox-1566-a1b2c3d4')
    expect(new Date(grantOf(mint).expiresAt).getTime() - Date.parse(NOW)).toBe(8 * 3600_000)
    expect(grantOf(mintGrant(request({ lifeHours: 72 }))).expiresAt)
      .toBe(new Date(Date.parse(NOW) + 24 * 3600_000).toISOString())
  })

  it('mints nothing when the seat has no name to print, and names the command that gives it one (AC11)', () => {
    const mint = mintGrant(request({ seatLogin: '' }))
    expect(mint.ok).toBe(false)
    expect(why(mint)).toMatch(/cannot name it/)
    expect(why(mint)).toMatch(/scripts\/paid-seat-up.mjs/)
  })

  it('mints nothing when the ticket carries no label, and says a person applies it (AC9)', () => {
    const mint = mintGrant(request({ labels: ['bug'] }))
    expect(mint.ok).toBe(false)
    expect(why(mint)).toMatch(/no paid-model label on agent-inbox#1566/)
  })

  it('mints nothing when two labels name two models: the person picks one', () => {
    const mint = mintGrant(request({ labels: [LABEL, 'paid-model=gpt-5:2.00'], asks: ['paid-model: Why?\nmodel: gpt-5\ncap: 2.00'] }))
    expect(mint.ok).toBe(false)
    expect(why(mint)).toMatch(/2 paid-model labels/)
  })

  it('mints nothing when the label names no model and cap, and shows the shape', () => {
    expect(why(mintGrant(request({ labels: ['paid-model'] })))).toMatch(/paid-model=<model>:<usd>/)
  })

  it('mints nothing when a label has no human question under it: the label is not the ask (AC9, AC15)', () => {
    const mint = mintGrant(request({ asks: ['I pushed a fix to the branch.'] }))
    expect(mint.ok).toBe(false)
    expect(why(mint)).toMatch(/names the money and nothing to spend it on/)
    expect(why(mint)).toMatch(/paid-model: <the one question, in your own words>/)
  })

  it('mints nothing when the comment asks for a model the label did not authorize', () => {
    const mint = mintGrant(request({ labels: ['paid-model=gpt-5:2.00'], asks: ASK }))
    expect(mint.ok).toBe(false)
    expect(why(mint)).toMatch(/authorises gpt-5 and its comment asks for github-copilot/)
  })

  it('mints nothing when the comment asks for more money than the label caps', () => {
    const mint = mintGrant(request({ asks: [`paid-model: Why?\nmodel: ${MODEL}\ncap: 5.00`] }))
    expect(mint.ok).toBe(false)
    expect(why(mint)).toMatch(/caps the ask at \$0.50 and its comment asks for \$5.00/)
  })

  it('mints one use whatever the comment asks for: a label buys a delegation, not a paid run', () => {
    const mint = mintGrant(request({ asks: [`paid-model: Why?\nmodel: ${MODEL}\ncap: 0.50\nuses: 4`] }))
    expect(mint.ok).toBe(false)
    expect(why(mint)).toMatch(/A label buys one bounded delegation, not a standing paid run/)
  })

  it('mints nothing for a model outside the operator\'s scope, and names the key that adds it', () => {
    const mint = mintGrant(request({ policy: policy({ PI_SUPERAGENT_PAID_MODELS: 'gemini-3-pro' }) }))
    expect(mint.ok).toBe(false)
    expect(why(mint)).toMatch(/outside this deployment's paid model scope/)
    expect(why(mint)).toMatch(/PI_SUPERAGENT_PAID_MODELS/)
  })

  it('takes the newest ask on the thread, which is the one a person wrote last', () => {
    const mint = mintGrant(request({ asks: [ASK[0]!, `paid-model: And at 80k?\nmodel: ${MODEL}\ncap: 0.20`] }))
    expect(grantOf(mint).scope).toBe('And at 80k?')
    expect(grantOf(mint).capUsd).toBe(0.2)
  })
})

describe('the ledger, where "exactly one" is decided', () => {
  const ledger = () => join(tmp(), 'paid-ledger.jsonl')

  it('appends the grant, and a relaunch of the same assignment resumes it instead of buying a second', () => {
    const file = ledger()
    expect(mintPaidGrant(file, request()).ok).toBe(true)
    const again = mintPaidGrant(file, request())
    expect(again.ok).toBe(true)
    expect(again.ok && again.minted).toBe(false)
    expect(grantOf(again).id).toBe('g-agent-inbox-1566-a1b2c3d4')
    expect(grantsMintedFor(file, 'agent-inbox#1566', NOW)).toBe(1)
    expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(1)
  })

  it('refuses the second assignment on a ticket that has bought its delegation, and says a label buys one (AC1, AC3)', () => {
    const file = ledger()
    expect(mintPaidGrant(file, request()).ok).toBe(true)
    const later = mintPaidGrant(file, request({ session: '9999aa11-0000-1111-2222-333344445555' }))
    expect(later.ok).toBe(false)
    expect(why(later)).toMatch(/already bought 1 paid delegation in the last day/)
    expect(why(later)).toMatch(/not a paid run/)
    expect(why(later)).toMatch(/PI_SUPERAGENT_PAID_GRANTS_PER_TICKET_DAY/)
    expect(grantsMintedFor(file, 'agent-inbox#1566', NOW)).toBe(1)
  })

  it('counts the day, not forever: yesterday\'s ask does not refuse today\'s', () => {
    const file = ledger()
    expect(mintPaidGrant(file, request()).ok).toBe(true)
    const tomorrow = mintPaidGrant(file, request({ session: '9999aa11-0000-1111-2222-333344445555', now: '2026-01-17T12:00:00.000Z' }))
    expect(tomorrow.ok).toBe(true)
  })

  it('grants one ticket its own ask: a grant minted for another ticket buys nothing here (AC4)', () => {
    const file = ledger()
    expect(mintPaidGrant(file, request({ ticket: 'agent-inbox#9' })).ok).toBe(true)
    expect(mintPaidGrant(file, request()).ok).toBe(true)
    expect(grantsMintedFor(file, 'agent-inbox#1566', NOW)).toBe(1)
  })
})

describe('what the worker is told', () => {
  it('sends the grant\'s words verbatim, says there is no second call, and names the free model as the path', () => {
    const brief = mintBrief(mintGrant(request()))
    expect(brief).toMatch(/PAID DELEGATION, ONE/)
    expect(brief).toMatch(/"Why does the loss spike at step 40k\?"/)
    expect(brief).toMatch(/word for word/)
    expect(brief).toMatch(/That call is the one you get/)
    expect(brief).toMatch(/free local model/)
  })

  it('puts a refusal in the brief too, so the worker says what is missing instead of working around it (AC9)', () => {
    const brief = mintBrief(mintGrant(request({ asks: ['nothing'] })))
    expect(brief).toMatch(/PAID DELEGATION, REFUSED/)
    expect(brief).toMatch(/Do not ask a paid model anything/)
    expect(brief).toMatch(/paid-model: <the one question, in your own words>/)
  })
})

describe('the paid seat the lane spends', () => {
  it('names the login the router prints, and refuses a seat that can renew itself (AC11, AC17)', () => {
    const file = join(tmp(), 'seat.json')
    writeFileSync(file, JSON.stringify({ login: 'kevin@example.com', access: 'gho_secret' }))
    expect(readPaidSeat(file)).toEqual({ login: 'kevin@example.com', problems: [] })
    writeFileSync(file, JSON.stringify({ login: 'kevin@example.com', access: 'gho_secret', refresh: 'ghr_refresh' }))
    expect(readPaidSeat(file).problems.join(' ')).toMatch(/refresh token, which the paid lane must never hold/)
    writeFileSync(file, JSON.stringify({ access: 'gho_secret' }))
    expect(readPaidSeat(file).problems.join(' ')).toMatch(/names no login/)
    writeFileSync(file, JSON.stringify({ login: 'kevin@example.com' }))
    expect(readPaidSeat(file).problems.join(' ')).toMatch(/holds no access token/)
    writeFileSync(file, 'not json')
    expect(readPaidSeat(file).problems.join(' ')).toMatch(/cannot be read as JSON/)
    expect(readPaidSeat('').problems.join(' ')).toMatch(/names no seat file/)
    expect(readPaidSeat(join(tmp(), 'missing.json')).problems.join(' ')).toMatch(/cannot be read as JSON/)
  })
})

describe('delivering the lane to a worker tab', () => {
  it('passes the lane\'s keys and nothing that carries a secret', () => {
    const env: NodeJS.ProcessEnv = {
      ...paidLaneKeys(), PI_SUPERAGENT_GITHUB_TOKEN_FILE: '/state/github-token', PATH: '/bin',
    }
    const delivered = paidLaneEnv(env)
    const expected = PAID_ENV_KEYS.filter(key => env[key])
    expect(Object.keys(delivered).sort()).toEqual([...expected].sort())
    expect(delivered.PI_SUPERAGENT_PAID).toBe('on')
    expect(delivered.PI_SUPERAGENT_PAID_SEAT_FILE).toBe('/state/paid-seat.json')
    expect((delivered as Record<string, string>).PI_SUPERAGENT_GITHUB_TOKEN_FILE).toBeUndefined()
    expect(JSON.stringify(delivered)).not.toMatch(/gho_secret/)
  })
})

const paidLaneKeys = (): NodeJS.ProcessEnv => ({
  PI_SUPERAGENT_PAID: 'on',
  PI_SUPERAGENT_PAID_MODELS: MODEL,
  PI_SUPERAGENT_PAID_SEAT_FILE: '/state/paid-seat.json',
  PI_SUPERAGENT_PAID_AGENT_DIR: '/state/paid-agent',
})

describe('provisioning the paid seat (scripts/paid-seat-up.mjs)', () => {
  const script = fileURLToPath(new URL('../scripts/paid-seat-up.mjs', import.meta.url))
  const run = (args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' })

  it('writes the broker command as the key, prints the login it will spend, and writes no token', () => {
    const dir = tmp()
    const seat = join(dir, 'seat.json')
    writeFileSync(seat, JSON.stringify({ login: 'kevin@example.com', access: 'gho_secret' }))
    chmodSync(seat, 0o600)
    const out = run(['--seat', seat, '--agent-dir', join(dir, 'paid')])
    expect(out.status, out.stderr).toBe(0)
    expect(out.stdout).toMatch(/paid lane seat: kevin@example.com/)
    const auth = join(dir, 'paid', 'auth.json')
    expect(statSync(auth).mode & 0o777, 'the paid lane\'s auth.json is the owner\'s alone').toBe(0o600)
    const written = readFileSync(auth, 'utf8')
    expect(JSON.parse(written)['github-copilot'].key)
      .toBe(`!node ${fileURLToPath(new URL('../scripts/paid-broker.mjs', import.meta.url))}`)
    expect(written, 'the seat token stays in the seat file (AC19, AC20)').not.toMatch(/gho_secret/)
  })

  it('refuses a seat that can renew itself, one that names nobody, and one the group can read (AC11, AC17)', () => {
    const dir = tmp()
    const write = (name: string, body: object, mode = 0o600) => {
      const file = join(dir, name)
      writeFileSync(file, JSON.stringify(body))
      chmodSync(file, mode)
      return file
    }
    const refresh = write('refresh.json', { login: 'k@e.com', access: 'a', refresh: 'r' })
    expect(run(['--seat', refresh, '--agent-dir', join(dir, 'p1')]).stderr).toMatch(/refresh token/)
    const anonymous = write('anonymous.json', { access: 'a' })
    expect(run(['--seat', anonymous, '--agent-dir', join(dir, 'p2')]).stderr).toMatch(/names no login/)
    const open = write('open.json', { login: 'k@e.com', access: 'a' }, 0o644)
    expect(run(['--seat', open, '--agent-dir', join(dir, 'p3')]).stderr).toMatch(/readable beyond its owner/)
    expect(existsSync(join(dir, 'p1')), 'a refusal provisions nothing').toBe(false)
  })

  it('replaces a literal credential a person had stored in the paid lane\'s auth.json (AC19)', () => {
    const dir = tmp()
    const seat = join(dir, 'seat.json')
    writeFileSync(seat, JSON.stringify({ login: 'k@e.com', access: 'gho_new' }))
    chmodSync(seat, 0o600)
    mkdirSync(join(dir, 'paid'), { recursive: true })
    writeFileSync(join(dir, 'paid', 'auth.json'), JSON.stringify({ 'github-copilot': { type: 'oauth', refreshToken: 'gho_copy' } }))
    const out = run(['--seat', seat, '--agent-dir', join(dir, 'paid')])
    expect(out.status, out.stderr).toBe(0)
    expect(out.stdout).toMatch(/replaced a literal credential/)
    const written = readFileSync(join(dir, 'paid', 'auth.json'), 'utf8')
    expect(written).not.toMatch(/gho_copy/)
    expect(JSON.parse(written)['github-copilot'].key).toMatch(/^!node /)
  })
})

describe('one label, one call: the mint and the guard on the same ledger', () => {
  const AT = '2026-01-15T12:00:00.000Z'
  const SEALED = { tools: [], context: 'fresh', inheritProjectContext: false, inheritGlobalContext: false,
    inheritSkills: false, systemPromptMode: 'replace', worktree: true, [COST_FIELD]: 0.4 }

  const worker = (file: string, session: string) => {
    const handlers: Array<(event?: unknown) => unknown> = []
    const env: NodeJS.ProcessEnv = {
      PI_SUPERAGENT_PAID: 'on', PI_SUPERAGENT_PAID_MODELS: MODEL, PI_SUPERAGENT_PAID_LEDGER: file,
      PI_SUPERAGENT_WORKER_SESSION: session, PI_SUPERAGENT_PAID_CAP_ACCOUNT_MONTH_USD: '50',
      PI_SUPERAGENT_PAID_CAP_DAY_USD: '10', PI_SUPERAGENT_PAID_CAP_ASSIGNMENT_USD: '2',
      PI_SUPERAGENT_PAID_CAP_DELEGATION_USD: '0.5', PI_SUPERAGENT_FREE_MODELS: 'local-relay/swift-next',
    }
    paidGuard({ on: (_event: string, handler: (event?: unknown) => unknown) => handlers.push(handler) } as never, env,
      { now: () => AT, shape: declaredChildShape({}), estimateUsd: declaredCostUsd })
    return { call: (input: Record<string, unknown>) =>
      handlers.reduce<unknown>((stop, h) => stop ?? h({ toolName: 'subagent', input }), undefined) as { block?: boolean; reason?: string } }
  }

  const minted = (file: string, session: string) => {
    const mint = mintPaidGrant(file, request({ session, now: AT }))
    expect(mint.ok).toBe(true)
    return grantOf(mint)
  }

  it('the granted call runs, is charged, and the next paid call is refused: a label bought one delegation (AC1, AC2)', () => {
    const file = join(tmp(), 'paid-ledger.jsonl')
    const grant = minted(file, 'sess-a')
    const w = worker(file, 'sess-a')
    expect(w.call({ model: MODEL, task: grant.scope, ...SEALED }), 'the granted ask runs').toBeUndefined()
    const rows = readPaidLedger(file)
    expect(rows.filter(r => r.type === 'charge')).toEqual([expect.objectContaining({
      grantId: grant.id, ticket: 'agent-inbox#1566', session: 'sess-a', model: MODEL, usd: 0.4,
    })])
    const second = w.call({ model: MODEL, task: grant.scope, ...SEALED })
    expect(second.block, 'and there is no second one').toBe(true)
    expect(second.reason).toMatch(/No paid-model grant covers this session/)
    expect(readPaidLedger(file).filter(r => r.type === 'refuse').at(-1)).toMatchObject({ code: 'no-grant', session: 'sess-a' })
    expect(spentOf(file, grant.id)).toBe(0.4)
  })

  it('the free local model is untouched by all of it, and an unsealed child is refused (AC5, AC13)', () => {
    const file = join(tmp(), 'paid-ledger.jsonl')
    minted(file, 'sess-b')
    const w = worker(file, 'sess-b')
    expect(w.call({ model: 'local-relay/swift-next', task: 'anything at all' })).toBeUndefined()
    const open = w.call({ model: MODEL, task: grantOf(mintPaidGrant(file, request({ session: 'sess-b' }))).scope, [COST_FIELD]: 0.4 })
    expect(open.block, 'a child that inherits the world does not leave for the paid model').toBe(true)
    expect(open.reason).toMatch(/repository content/)
  })

  it('an ask over the per-delegation ceiling is refused before it leaves, and names the key that raises it (AC6)', () => {
    const file = join(tmp(), 'paid-ledger.jsonl')
    const grant = minted(file, 'sess-c')
    const w = worker(file, 'sess-c')
    const over = w.call({ model: MODEL, task: grant.scope, ...SEALED, [COST_FIELD]: 40 })
    expect(over.block).toBe(true)
    expect(over.reason).toMatch(/capped at \$0.50 on this deployment/)
    expect(over.reason).toMatch(/PI_SUPERAGENT_PAID_CAP_DELEGATION_USD/)
    expect(readPaidLedger(file).some(r => r.type === 'charge'), 'a refused call spends nothing').toBe(false)
  })
})
