import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { armRouterSignals, readReceipt, stopAuthorised, type RefusedSignal } from '../src/pi/signal-guard.ts'

// Arming strips every listener of the signal it guards, so the probe must not be one vitest listens on.
const PROBE = 'SIGUSR2' as unknown as RefusedSignal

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

// An in-process signal cannot show which listener wins, because the runner keeps the process up: this child is the router.
const GUARD_MODULE = join(__dirname, '..', 'src', 'pi', 'signal-guard.ts')

const childSource = (guardModule: string): string => `
import { armRouterSignals } from ${JSON.stringify(guardModule)}
process.on('SIGTERM', () => { process.stdout.write('pi-handler-ran\\n'); process.exit(0) })
const disarm = armRouterSignals({
  stateDir: process.argv[2],
  log: () => {},
  onStop: () => { disarm(); process.stdout.write('guard-stop\\n'); process.exit(0) },
})
process.stdout.write('armed\\n')
setInterval(() => {}, 1000)
`

const waitFor = async (predicate: () => boolean, ms = 5000): Promise<boolean> => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return predicate()
}

describe('armed, the guard is the only listener, so the refusal is one the process survives', () => {
  let stateDir = ''
  let victim: ReturnType<typeof spawn> | null = null
  beforeEach(() => { stateDir = mkdtempSync(join(tmpdir(), 'guard-child-')) })
  afterEach(() => { victim?.kill('SIGKILL'); victim = null; rmSync(stateDir, { recursive: true, force: true }) })

  it('a SIGTERM from outside dies at the guard, and only the stop marker ends the process', async () => {
    const file = join(stateDir, 'child.ts')
    writeFileSync(file, childSource(GUARD_MODULE))
    const child = spawn('node', [file, stateDir], { stdio: ['ignore', 'pipe', 'inherit'] })
    victim = child
    const out: string[] = []
    child.stdout?.on('data', (chunk: Buffer) => out.push(...chunk.toString().split('\n').filter(Boolean)))

    expect(await waitFor(() => out.includes('armed')), 'the child armed its guard').toBe(true)
    process.kill(child.pid as number, 'SIGTERM')
    expect(await waitFor(() => readReceipt(stateDir)?.refused === 1), 'the guard answered the signal').toBe(true)
    expect(child.exitCode, 'the refusal held: SIGTERM did not end the process').toBeNull()
    expect(out, "pi's own handler never ran").not.toContain('pi-handler-ran')
    expect(readReceipt(stateDir)?.last).toMatchObject({ signal: 'SIGTERM', authorised: false })

    writeFileSync(join(stateDir, 'stopped'), '')
    process.kill(child.pid as number, 'SIGTERM')
    expect(await waitFor(() => out.includes('guard-stop')), 'the marker authorises the same signal').toBe(true)
    expect(await waitFor(() => child.exitCode !== null), 'and the process shuts down on it').toBe(true)
    expect(out, 'and it exits by the guard, not by pi').not.toContain('pi-handler-ran')
  }, 30_000)
})
