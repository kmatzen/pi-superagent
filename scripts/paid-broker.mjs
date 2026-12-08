#!/usr/bin/env node
// The paid lane's provider key (agent-inbox#1566 G9): pi resolves a `!`-prefixed key by running it, so this hands out a short-lived token per unspent grant.
import { appendFileSync, readFileSync } from 'node:fs'
import { appendPaidRecord, brokerIssue, latestGrantFor, paidPolicy, readPaidLedger, spentOf } from '../src/pi/paid-lane.ts'

const env = process.env
const ledger = env.PI_SUPERAGENT_PAID_LEDGER?.trim()
const seatFile = env.PI_SUPERAGENT_PAID_SEAT_FILE?.trim()
const session = env.PI_SUPERAGENT_WORKER_SESSION?.trim() ?? ''
const now = new Date().toISOString()
const deny = (reason) => { process.stderr.write(`paid-broker: ${reason}\n`); process.exit(1) }

if (!ledger || !seatFile) deny('no ledger or seat file named (PI_SUPERAGENT_PAID_LEDGER, PI_SUPERAGENT_PAID_SEAT_FILE)')

const wanted = env.PI_SUPERAGENT_PAID_GRANT?.trim()
const grants = readPaidLedger(ledger)
const grant = wanted
  ? grants.map(e => (e.type === 'grant' ? e.grant : undefined)).find(g => g && g.id === wanted)
  : latestGrantFor(ledger, session)
if (!grant) deny('no grant for this session')

let seat
try { seat = JSON.parse(readFileSync(seatFile, 'utf8')) } catch { deny('the seat file is unreadable') }

const answer = brokerIssue(grant, seat, paidPolicy(env), spentOf(ledger, grant.id), now)
if (!answer.ok) deny(answer.reason)
appendPaidRecord(ledger, { type: 'token', at: now, grantId: grant.id, expiresAt: answer.expiresAt })
console.log(answer.token)
