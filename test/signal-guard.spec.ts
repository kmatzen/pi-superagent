import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { armRouterSignals, readReceipt, stopAuthorised, type RefusedSignal } from '../src/pi/signal-guard.ts'

const PROBE = 'SIGUSR1' as unknown as RefusedSignal

describe('the router refuses a stop signal it did not authorise', () => {
  let stateDir = ''
  const events: Array<[string, Record<string, unknown>]> = []
  let stopped: string[] = []
  let disarm = (): void => {}

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), 'guard-'))
    events.length = 0
    stopped = []
    disarm = armRouterSignals({
      stateDir,
      log: (event, fields) => events.push([event, fields]),
      onStop: () => stopped.push('stop'),
      signals: [PROBE],
    })
  })
  afterEach(() => { disarm(); rmSync(stateDir, { recursive: true, force: true }) })

  const emit = async (): Promise<void> => {
    process.kill(process.pid, PROBE)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }

  it('a signal a worker sent dies there, and the receipt says so', async () => {
    await emit()
    expect(stopped, 'an unauthorised signal never shuts the router down').toEqual([])
    expect(events.map(([e]) => e)).toEqual(['router.signal_refused'])
    const r = readReceipt(stateDir)
    expect(r?.refused, 'the receipt counts the refusal').toBe(1)
    expect(r?.last).toMatchObject({ signal: PROBE, authorised: false })
  })

  it('the marker that superagent stop writes authorises the same signal', async () => {
    writeFileSync(join(stateDir, 'stopped'), '')
    await emit()
    expect(stopAuthorised(stateDir), 'the marker is the whole authority').toBe(true)
    expect(stopped, 'an authorised signal shuts the router down').toEqual(['stop'])
    expect(events.map(([e]) => e)).toEqual(['router.stop.authorised'])
    expect(readReceipt(stateDir)?.refused, 'an authorised stop is not a refusal').toBe(0)
  })

  it('the receipt survives a second refusal, so status can count them', async () => {
    await emit(); await emit()
    expect(readReceipt(stateDir)?.refused).toBe(2)
  })
})

describe('a worker session cannot drive the router it runs under', () => {
  let stateDir = ''
  beforeEach(() => { stateDir = mkdtempSync(join(tmpdir(), 'guard-cli-')) })
  afterEach(() => { rmSync(stateDir, { recursive: true, force: true }) })

  const run = (role: string, verb: string) => spawnSync('bash', [`${__dirname}/../scripts/superagent`, '--state', stateDir, verb], {
    encoding: 'utf8',
    env: { ...process.env, PI_SUPERAGENT_ROLE: role, PI_SUPERAGENT_STATE: stateDir, HERDR_BIN: '/bin/false' },
    timeout: 20_000,
  })

  it('refuses the verb, and names the exit code a caller can act on', () => {
    const r = run('worker', 'status')
    expect(r.status, r.stderr).toBe(77)
    expect(r.stderr).toMatch(/does not drive the router it runs under/)
    expect(r.stderr).toMatch(/--state/)
  })

  it('leaves the operator and a state directory of the run own alone', () => {
    expect(run('router', 'status').status, 'the operator keeps working').not.toBe(77)
    expect(run('worker', 'status').status).toBe(77)
  })
})
