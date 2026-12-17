import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { installPilot } from './pilot.js'
import { pickPanelPort } from './support/panel-port.js'

// The engine is a process and the tab is a terminal; the measured fault (2026-11-23 19:15) is the two disagreeing.
const dirs: string[] = []
const pids: number[] = []
const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'superagent')
const FAKE = join(import.meta.dirname, 'fixtures', 'fake-herdr')
// Ask the kernel for a port, not a number in a band: 8899 was a fixed constant a dev server held, and a band's
// guessed number was taken between the free-check and the bind on the runner (EADDRINUSE, port 46144), so
// `pickPanelPort` holds its probe bound until the peer suite registers one, then releases it for the child router.
const PANEL_PORT = await pickPanelPort(2)
chmodSync(FAKE, 0o755)

let state: string, herdrDir: string

// This suite runs inside a worker, whose PI_SUPERAGENT_* environment the script would read and forward.
const cleanEnv = () => {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith('PI_SUPERAGENT_')) env[k] = v
  return env
}

const run = (args: string[], extra: Record<string, string> = {}) => spawnSync(SCRIPT, args, {
  encoding: 'utf8',
  env: {
    ...cleanEnv(),
    PI_SUPERAGENT_STATE: state, PI_SUPERAGENT_HERDR: FAKE, PI_SUPERAGENT_GRACE: '1',
    PI_SUPERAGENT_ALLOW_DIRTY: '1', PI_SUPERAGENT_PANEL_PORT: String(PANEL_PORT),
    FAKE_HERDR_DIR: herdrDir, FAKE_HERDR_READY: join(state, 'ready'),
    FAKE_HERDR_ENGINE: join(state, 'bin', 'pi'), ...extra,
  },
})
const out = (r: { stdout: string, stderr: string }) => r.stdout + r.stderr

// The pilot is a copy of the shell named `pi`, so comm, argv[0] and exe all read `pi`. A copy of /bin/sleep is
// no pilot: ubuntu-latest's is the uutils multi-call binary, and `pi 600` there names no utility and exits 1.
const PILOT = '/bin/bash'
const PILOT_LOOP = 'trap "exit" TERM INT; while :; do sleep 3600 & wait; done'

/** A process claiming to be this state directory's engine: the pi name, plus the two naming variables. */
const fakeEngine = (over: {
  state?: string, role?: string, name?: string, ignoresTerm?: boolean,
  // execPath + argv0: a launcher whose process title is not its file name, as `exec -a pi` leaves it.
  execPath?: string, argv0?: string,
} = {}): number => {
  const bin = join(state, 'bin'); mkdirSync(bin, { recursive: true })
  const file = join(bin, over.name ?? 'pi')
  installPilot(file)
  // macOS has no /proc, so engine_pids() reads only $STATE/panel.pid there (scripts/superagent:330). Only the
  // deployment's router pi writes it, when its panel binds: a shell and a worker pi do not bind a panel.
  const panelPid = (over.role ?? 'router') === 'router' && (over.name ?? 'pi') === 'pi'
    ? 'echo $$ > "${PI_SUPERAGENT_STATE%/}/panel.pid"; ' : ''
  const args = ['-c', panelPid + (over.ignoresTerm ? 'trap "" TERM INT; while :; do sleep 1; done' : PILOT_LOOP)]
  const child = spawn(over.execPath ?? file, args, {
    detached: true, stdio: 'ignore', argv0: over.argv0,
    env: { ...cleanEnv(), PI_SUPERAGENT_ROLE: over.role ?? 'router', PI_SUPERAGENT_STATE: over.state ?? state },
  })
  pids.push(child.pid!)
  child.unref()
  return child.pid!
}

const procState = (pid: number) => {
  try { return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.split(' ')[0] ?? '' } catch { return '' }
}
const alive = (pid: number) => { try { process.kill(pid, 0) } catch { return false }; return procState(pid) !== 'Z' }
// Awaits, never spawnSync: a worker blocked in its own loop misses the fixed 60s reply window of vitest's
// worker->main rpc, and the run dies on "Timeout calling onTaskUpdate" with all 971 tests passed (46560447063).
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const waitDead = async (pid: number, ms = 10_000) => {
  const until = Date.now() + ms
  while (alive(pid) && Date.now() < until) await sleep(100)
  return !alive(pid)
}
const calls = () => (existsSync(join(herdrDir, 'calls')) ? readFileSync(join(herdrDir, 'calls'), 'utf8') : '')
const tabCreates = () => (calls().match(/tab create/g) ?? []).length

const killGroup = (pid: number, sig: 'SIGTERM' | 'SIGKILL') => {
  try { process.kill(-pid, sig) } catch { try { process.kill(pid, sig) } catch { /* gone */ } }
}

// The pilot leads its own group and backgrounds a sleep: the group is the pilot, a pid-only kill leaves the sleep.
const killAllEngines = () => {
  for (const pid of pids.splice(0)) { killGroup(pid, 'SIGTERM'); killGroup(pid, 'SIGKILL') }
  // A fixture engine's pid lives only in the file it records, so a per-case kill has to read the file.
  for (const d of dirs) {
    try { killGroup(Number(readFileSync(join(d, 'herdr', 'engine.pid'), 'utf8')), 'SIGKILL') } catch { /* never started */ }
  }
}

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sa-engine-')); dirs.push(root)
  state = join(root, 'state'); herdrDir = join(root, 'herdr')
  mkdirSync(join(state, 'bin'), { recursive: true })
  installPilot(join(state, 'bin', 'pi'))
  mkdirSync(herdrDir, { recursive: true })
})

// Each `start` leaves a pilot: cleaning up only in afterAll leaves a shell and a sleep per case on the runner's 4 cores.
afterEach(killAllEngines)

afterAll(() => {
  killAllEngines()
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})


// These cases were gated behind a boot probe that skipped them on Linux, where 42 of the 62 failed
// (https://github.com/kmatzen/pi-superagent/issues/160): the /proc scan read a live engine as `engine: down`.
// The gate is gone with the engine-identity fix in scripts/superagent, so they run on every platform now.
const liveEngine = describe

liveEngine('scripts/superagent: the engine, apart from its tab', { timeout: 30_000 }, () => {
  it('names the engine and the tab as two signals, both up', () => {
    const r = run(['start'])
    expect(r.status, out(r)).toBe(0)
    expect(r.stdout).toMatch(/engine: up \(pid \d+, booted .* githubRepo=/)
    expect(r.stdout).toMatch(/tab: up \(herdr agent superagent in workspace superagent\)/)
    expect(r.stdout).toMatch(/running: herdr agent superagent/)
  })

  it('names the engine the tab has: the repository it booted on, not the one in config.env now', () => {
    expect(run(['start']).status).toBe(0)
    writeFileSync(join(state, 'ready'), JSON.stringify({ at: '2026-11-23T19:06:16Z', githubRepo: 'old/repo' }))
    expect(out(run(['status']))).toMatch(/githubRepo=old\/repo/)
  })

  it('an engine with no tab is code 5 and names its pid, not "not running"', () => {
    const pid = fakeEngine()
    const r = run(['--session', 'ghost', 'status'])
    expect(r.status, out(r)).toBe(5)
    expect(r.stderr).toMatch(/engine: up \(pid/)
    expect(r.stderr).toMatch(/tab: absent/)
    expect(r.stderr).toContain(String(pid))
    expect(r.stderr).toMatch(/running with no herdr tab/)
    expect(out(r)).not.toMatch(/^not running/m)
  })

  it('a tab with no engine behind it is code 2, not the healthy 0 it read as', () => {
    run(['start'], { FAKE_HERDR_ENGINE: '' })
    const r = run(['status'], { FAKE_HERDR_ENGINE: '' })
    expect(r.status, out(r)).toBe(2)
    expect(r.stderr).toMatch(/engine: down/)
    expect(r.stderr).toMatch(/tab: up \(herdr agent superagent/)
    expect(r.stderr).toMatch(/running and not beating: the herdr tab is up and no engine process runs the loop/)
  })

  it('the health job restarts a tab that has no engine behind it', () => {
    run(['start'], { FAKE_HERDR_ENGINE: '' })
    const r = run(['remedy'], { FAKE_HERDR_ENGINE: '' })
    expect(out(r)).toMatch(/restarting the router/)
    expect(r.status, out(r)).toBe(2)   // it restarted, and the tab it opened still has no engine behind it
  })

  // The kernel decides which contract this start owes: /proc names the pilot beside `panel.pid` and the start
  // refuses; with no /proc the record is all the probe has, and taking that panel back beats stranding the fleet.
  it('a start over a live engine refuses where the kernel names two, and takes the panel back where it names one', async () => {
    const pid = fakeEngine()
    const r = run(['--session', 'ghost', 'start'])
    if (process.platform === 'linux') {
      expect(r.status, out(r)).toBe(1)
      expect(r.stderr).toMatch(/an engine for .* is already running \(pid /)
      expect(r.stderr).toContain(String(pid))
      expect(r.stderr).toMatch(/with no herdr tab to show for it/)
      expect(tabCreates(), 'a refusal must not open the tab it refused').toBe(0)
      return
    }
    expect(r.status, out(r)).toBe(0)
    expect(out(r)).toContain(`took panel port ${PANEL_PORT} back from the panel it recorded (pid ${pid})`)
    expect(tabCreates(), 'the start that took the panel back opens its own tab').toBe(1)
    expect(await waitDead(pid), 'it ended the pilot it named').toBe(true)
  })

  it('the health job restarts an engine that has no tab, because starting over it is the fault', async () => {
    const pid = fakeEngine()
    const r = run(['--session', 'ghost', 'remedy'])
    expect(out(r)).toMatch(/restarting the router/)
    expect(await waitDead(pid), 'the health job stopped the engine it found').toBe(true)
  })

  it('a start clears the stop marker its own restart wrote, so the box is not left reading as a manual stop', () => {
    expect(run(['start']).status).toBe(0)
    expect(run(['stop']).status).toBe(0)
    expect(existsSync(join(state, 'stopped'))).toBe(true)
    expect(run(['start']).status).toBe(0)
    expect(existsSync(join(state, 'stopped'))).toBe(false)
  })
})

liveEngine('scripts/superagent: the proof that the engine stopped', { timeout: 30_000 }, () => {
  it('stop proves the engine died and takes back the ready file a kill leaves behind', async () => {
    expect(run(['start']).status).toBe(0)
    const pid = Number(readFileSync(join(herdrDir, 'engine.pid'), 'utf8'))
    writeFileSync(join(state, 'ready'), JSON.stringify({ at: new Date().toISOString(), githubRepo: 'o/r' }))
    const r = run(['stop'])
    expect(r.status, out(r)).toBe(0)
    expect(await waitDead(pid), 'the engine process is gone').toBe(true)
    expect(existsSync(join(state, 'ready')), 'a ready file a kill leaves behind lies about a start').toBe(false)
  })

  it('the proof escalates past an engine that ignores SIGTERM', async () => {
    const pid = fakeEngine({ ignoresTerm: true })
    const r = run(['--session', 'ghost', 'stop'])
    expect(r.status, out(r)).toBe(0)
    expect(await waitDead(pid), 'SIGKILL ended what SIGTERM did not').toBe(true)
  })

  it('restart heals the measured fault: engine up, herdr has no agent, tab opens only after the engine dies', async () => {
    const pid = fakeEngine()
    const before = tabCreates()
    const r = run(['--session', 'ghost', 'restart'])
    expect(r.status, out(r)).toBe(0)
    expect(await waitDead(pid), 'the old engine is dead before the new one is asked for').toBe(true)
    expect(tabCreates(), 'a session was started').toBeGreaterThan(before)
    expect(out(r)).toMatch(/engine: up/)
  })

  it('a panel port held by a process that is not this router fails the stop, by pid, and starts nothing', async () => {
    const server = createServer().listen(PANEL_PORT, '127.0.0.1')
    await new Promise<void>(resolve => server.once('listening', () => resolve()))
    const held = fakeEngine()
    const before = tabCreates()
    const r = run(['--session', 'ghost', 'restart'])
    server.close()
    expect(r.status, out(r)).toBe(1)
    expect(r.stderr).toMatch(/panel port .* is still held by pid/)
    expect(r.stderr).toMatch(/no new session was started/)
    expect(tabCreates(), 'a restart that stopped nothing opens no tab').toBe(before)
    expect(await waitDead(held), 'the engine it could own was still stopped').toBe(true)
  })

  it('a stale panel.pid that names a dead process is not an engine', async () => {
    const pid = fakeEngine()
    writeFileSync(join(state, 'panel.pid'), `${pid}\n`)
    process.kill(pid, 'SIGKILL')
    expect(await waitDead(pid)).toBe(true)
    expect(out(run(['status']))).toMatch(/engine: down/)
  })

  it('counts only this deployment: another state dir, a router-role shell, and a worker pi are not it', () => {
    const others = [fakeEngine({ state: `${state}-other` }), fakeEngine({ name: 'sh' }), fakeEngine({ role: 'worker' })]
    const r = run(['status'], { FAKE_HERDR_ENGINE: '' })
    expect(out(r)).toMatch(/engine: down/)
    expect(r.status, out(r)).toBe(1)   // nothing of ours is up, so this is the plain "not running"
    for (const pid of others) { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }
  })

  it('a state directory given with a trailing slash still finds its engine', () => {
    const pid = fakeEngine()
    expect(out(run(['--state', `${state}/`, 'status']))).toContain(`pid ${pid}`)
  })
})

// The identity test is in the /proc branch of engine_pids(); macOS has no /proc and asks the narrower
// question there — is the pid the engine recorded in panel.pid alive? — which needs no name test.
const procScan = describe.skipIf(process.platform !== 'linux')

procScan('scripts/superagent: what the /proc scan counts as the engine', { timeout: 30_000 }, () => {
  it('finds the launcher a relabelled start leaves behind: argv[0] names pi, the process title does not', () => {
    const pid = fakeEngine({ execPath: PILOT, argv0: 'pi' })
    expect(readFileSync(`/proc/${pid}/comm`, 'utf8').trim(), 'a process title that is not "pi"').not.toBe('pi')
    const r = run(['--session', 'ghost', 'status'])
    expect(r.status, out(r)).toBe(5)
    expect(r.stderr).toMatch(/engine: up \(pid/)
    expect(r.stderr).toContain(`pid ${pid}`)
  })

  it('is not an engine: a node process carrying the state directory in its argv, the MCP server shape', async () => {
    // The over-match the identity test must keep out: the MCP servers pi starts inherit ROLE=router and the
    // state directory in their own argv, and `stop` kills whatever the scan names.
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', state], {
      detached: true, stdio: 'ignore',
      env: { ...cleanEnv(), PI_SUPERAGENT_ROLE: 'router', PI_SUPERAGENT_STATE: state },
    })
    pids.push(child.pid!)
    child.unref()
    await sleep(300)
    expect(readFileSync(`/proc/${child.pid}/cmdline`, 'utf8'), 'the state directory is in its argv').toContain(state)
    const r = run(['status'], { FAKE_HERDR_ENGINE: '' })
    expect(out(r)).toMatch(/engine: down/)
    expect(r.status, out(r)).toBe(1)
  })
})
