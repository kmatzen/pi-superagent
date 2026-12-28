#!/usr/bin/env node
// Lane A's seat provisioning (#1566 G9, AC11): the paid lane's key is a command, never a token to copy or renew.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readSecretFile } from './lib/secret-file.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const flag = (name, fallback = '') => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const check = args.includes('--check')
const seatFile = resolve(flag('seat', process.env.PI_SUPERAGENT_PAID_SEAT_FILE ?? ''))
const agentDir = resolve(flag('agent-dir', process.env.PI_SUPERAGENT_PAID_AGENT_DIR ?? ''))
const broker = resolve(flag('broker', join(HERE, 'paid-broker.mjs')))
const provider = flag('provider', 'github-copilot')

const refuse = (message) => { process.stderr.write(`paid-seat-up: ${message}\n`); process.exit(1) }
if (!seatFile) refuse('no seat file named: --seat <file> or PI_SUPERAGENT_PAID_SEAT_FILE')
if (!agentDir) refuse('no paid agent dir named: --agent-dir <dir> or PI_SUPERAGENT_PAID_AGENT_DIR')
if (!existsSync(broker)) refuse(`the broker is not there: ${broker}`)
if (!existsSync(seatFile)) refuse(`the seat file is not there: ${seatFile}. A person logs into the paid seat and writes {login, access} into it.`)

// The mode check lives in scripts/lib/secret-file.mjs, shared with every argv credential path (agent-inbox#2151).
let seatRaw
try { seatRaw = readSecretFile(seatFile, "a paid seat's token") } catch (error) { refuse(error.message) }

let seat
try { seat = JSON.parse(seatRaw) } catch (error) { refuse(`the seat file is not JSON: ${error.message}`) }
if (seat.refresh) refuse(`${seatFile} carries a refresh token. Delete it: a renewable seat makes every cap advisory, because the lane could renew the token it was told to spend (AC17).`)
if (!seat.login) refuse(`${seatFile} names no login. The router prints the seat's account at every start, so a lane that cannot say whose account it spends must not come up (AC11).`)
if (!seat.access) refuse(`${seatFile} holds no access token, so the broker has nothing to hand the lane.`)

const authFile = join(agentDir, 'auth.json')
let auth = {}
if (existsSync(authFile)) {
  try { auth = JSON.parse(readFileSync(authFile, 'utf8')) } catch { auth = {} }
}
const current = auth?.[provider]?.key ?? ''
const wanted = `!node ${broker}`
// A stored token, a refresh token, or an oauth entry is the finding G9 names, and this command is the fix:
// the value goes, the command stays.
const replaced = existsSync(authFile) && (current !== wanted || Boolean(auth?.[provider]?.refreshToken)
  || auth?.[provider]?.type !== 'api_key')
auth[provider] = { ...(auth[provider] ?? {}), type: 'api_key', key: wanted }
delete auth[provider].refreshToken
if (check) {
  console.log(`paid-seat-up: would spend ${seat.login}; ${existsSync(authFile) ? `would write ${authFile}` : `would create ${authFile}`} with ${provider}.key = "${wanted}"`)
  process.exit(0)
}
mkdirSync(agentDir, { recursive: true })
writeFileSync(authFile, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 })
chmodSync(authFile, 0o600)
console.log(`paid lane seat: ${seat.login}`)
console.log(`${authFile}: ${provider}.key = "${wanted}"${replaced ? ' (replaced a literal credential that was stored there)' : ''}`)
console.log(`PI_SUPERAGENT_PAID_AGENT_DIR=${agentDir}`)
console.log('The seat token stays in the seat file; the lane reads it only through the broker, per grant.')
