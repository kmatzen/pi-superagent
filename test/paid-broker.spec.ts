import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { readPaidLedger } from '../src/pi/paid-lane.ts'

const BROKER = join(import.meta.dirname, '../scripts/paid-broker.mjs')
const GRANT = {
  id: 'g-1', ticket: '1566', session: 'worker-a', scope: 'Is a lock-free ring the right shape here?',
  model: 'github-copilot/claude-sonnet-5.5', capUsd: 0.5, uses: 1,
  mintedAt: '2026-12-09T12:00:00.000Z', expiresAt: '2099-12-09T20:00:00.000Z',
}

const ON = {
  PI_SUPERAGENT_PAID: 'on', PI_SUPERAGENT_PAID_MODELS: GRANT.model,
  PI_SUPERAGENT_PAID_CAP_ACCOUNT_MONTH_USD: '150', PI_SUPERAGENT_WORKER_SESSION: 'worker-a',
}

const rig = (seat: object, charge = 0): { dir: string; ledger: string; seatFile: string } => {
  const dir = mkdtempSync(join(tmpdir(), 'paid-broker-'))
  const ledger = join(dir, 'paid-ledger.jsonl')
  const seatFile = join(dir, 'seat.json')
  writeFileSync(seatFile, JSON.stringify(seat))
  writeFileSync(ledger, `${JSON.stringify({ type: 'grant', at: GRANT.mintedAt, grant: GRANT })}\n`)
  if (charge) {
    appendFileSync(ledger, `${JSON.stringify({
      type: 'charge', at: GRANT.mintedAt, grantId: GRANT.id, ticket: GRANT.ticket,
      session: GRANT.session, model: GRANT.model, usd: charge,
    })}\n`)
  }
  return { dir, ledger, seatFile }
}

const run = (env: Record<string, string>) => spawnSync(process.execPath, [BROKER], { env, encoding: 'utf8' })

describe('the paid broker, at its real entry point', () => {
  it('AC19: an unspent grant gets the access token on stdout, and the refresh token is nowhere in the answer', () => {
    const { ledger, seatFile } = rig({ access: 'tid=seat;exp=soon', expires: 1 })
    const r = run({ ...ON, PI_SUPERAGENT_PAID_LEDGER: ledger, PI_SUPERAGENT_PAID_SEAT_FILE: seatFile })
    expect(r.status).toBe(0)
    expect(r.stdout.trim()).toBe('tid=seat;exp=soon')
    expect(r.stdout + r.stderr).not.toContain('ghu_renewable')
    expect(readPaidLedger(ledger).some(e => e.type === 'token')).toBe(true)
  })

  it('AC17: a seat file with a refresh token is refused, because a renewable seat makes every cap advisory', () => {
    const { ledger, seatFile } = rig({ access: 'tid=seat;exp=soon', refresh: 'ghu_renewable' })
    const r = run({ ...ON, PI_SUPERAGENT_PAID_LEDGER: ledger, PI_SUPERAGENT_PAID_SEAT_FILE: seatFile })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('refresh token')
    expect(r.stdout).toBe('')
  })

  it('AC18: a spent grant gets no token, with the caps absurdly high so the credential is what is proved', () => {
    const { ledger, seatFile } = rig({ access: 'tid=seat;exp=soon' }, 0.5)
    const r = run({
      ...ON, PI_SUPERAGENT_PAID_CAP_DELEGATION_USD: '1000000',
      PI_SUPERAGENT_PAID_LEDGER: ledger, PI_SUPERAGENT_PAID_SEAT_FILE: seatFile,
    })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('spent')
  })

  it('AC20: the off switch and the $0 ceiling both refuse, and nothing on the GitHub side is revoked', () => {
    const { ledger, seatFile } = rig({ access: 'tid=seat;exp=soon' })
    const base = { PI_SUPERAGENT_PAID_LEDGER: ledger, PI_SUPERAGENT_PAID_SEAT_FILE: seatFile, PI_SUPERAGENT_WORKER_SESSION: 'worker-a' }
    const off = run({ ...base, PI_SUPERAGENT_PAID: 'off', PI_SUPERAGENT_PAID_MODELS: GRANT.model, PI_SUPERAGENT_PAID_CAP_ACCOUNT_MONTH_USD: '150' })
    expect(off.status).not.toBe(0)
    expect(off.stderr).toContain('off')
    const zero = run({ ...base, PI_SUPERAGENT_PAID: 'on', PI_SUPERAGENT_PAID_MODELS: GRANT.model, PI_SUPERAGENT_PAID_CAP_ACCOUNT_MONTH_USD: '0' })
    expect(zero.status).not.toBe(0)
    expect(zero.stderr).toContain('$0')
  })

  it('a session with no grant gets nothing, and a missing seat file says so instead of hanging', () => {
    const { dir, seatFile } = rig({ access: 'tid=seat;exp=soon' })
    const noGrant = run({
      ...ON, PI_SUPERAGENT_WORKER_SESSION: 'worker-z',
      PI_SUPERAGENT_PAID_LEDGER: join(dir, 'empty.jsonl'), PI_SUPERAGENT_PAID_SEAT_FILE: seatFile,
    })
    expect(noGrant.status).not.toBe(0)
    expect(noGrant.stderr).toContain('no grant')
    const noSeat = run({ ...ON, PI_SUPERAGENT_PAID_LEDGER: join(dir, 'paid-ledger.jsonl'), PI_SUPERAGENT_PAID_SEAT_FILE: join(dir, 'gone.json') })
    expect(noSeat.status).not.toBe(0)
    expect(noSeat.stderr).toContain('unreadable')
  })

  it('names the seat file and the ledger it looked for, so a misconfigured lane is diagnosable', () => {
    const r = run({ PI_SUPERAGENT_PAID: 'on' })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('PI_SUPERAGENT_PAID_SEAT_FILE')
  })
})
