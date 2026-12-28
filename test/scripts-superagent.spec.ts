import { spawn, spawnSync, execFileSync, type ChildProcess } from 'node:child_process'
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createServer, type AddressInfo } from 'node:net'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installPilot } from './pilot.js'
import { pickPanelPort } from './support/panel-port.js'
import { readReceipt, STOP_MARKER } from '../src/pi/signal-guard.ts'

const dirs: string[] = []
const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'superagent')
const GUARD_TS = join(import.meta.dirname, '..', 'src', 'pi', 'signal-guard.ts')
const FAKE = join(import.meta.dirname, 'fixtures', 'fake-herdr')
chmodSync(FAKE, 0o755)
// The engine stand-in with the real signal guard armed behind its pid; see test/fixtures/guard-engine.ts.
const GUARD_PILOT = join(import.meta.dirname, 'fixtures', 'guard-pilot')
chmodSync(GUARD_PILOT, 0o755)

// One panel port for this run, from the kernel's own free-port answer, kept bound until the peer suite registers one, because the kernel re-issues a freed probe port to the suite that asks next.
const PANEL_PORT = await pickPanelPort(2)
// Who holds the panel's port right now, for a failing start to name: "pid 4242 is holding it" reads as a
// second run on this box, where exit code 1 alone reads as "the commit broke the start script".
const portHolders = () => spawnSync('lsof', ['-nP', '-ti', `tcp:${PANEL_PORT}`], { encoding: 'utf8' }).stdout.trim().replace(/\s+/g, ' ') || 'nobody'
const portHint = () => `panel port ${PANEL_PORT} is held by pid(s): ${portHolders()}`
const portFree = () => vi.waitFor(() => new Promise<void>((resolve, reject) => {
  const probe = createServer()
  probe.once('error', e => reject(new Error(`${portHint()}: ${(e as NodeJS.ErrnoException).code}`)))
  probe.listen(PANEL_PORT, '127.0.0.1', () => probe.close(() => resolve()))
}), { timeout: 5000 })

let state: string, herdrDir: string
// Pilot: a copy of the shell at a path named `pi`, the process the engine probe names; without it every `started()`
// is a tab with no engine (code 2). Not /bin/sleep: ubuntu-latest's is the multi-call uutils binary, dead at `pi 600`.
const pilotDir = mkdtempSync(join(tmpdir(), 'pi-sa-pilot-'))
const PILOT = installPilot(join(pilotDir, 'pi'))
// engine_pids names an engine by the kernel-recorded name `pi`, which for node is the title's first 15 bytes,
// which is argv[0]: the guard engine is node copied to a path named `pi`, the engine-named probe's trick.
const GUARD_BIN = join(pilotDir, 'guard-bin', 'pi')
mkdirSync(dirname(GUARD_BIN), { recursive: true })
copyFileSync(process.execPath, GUARD_BIN)
// Every run of this file takes its env through here, so a case that needs its own setting says so in one
// place — and so the guard's cases can run the same command from a binary of their choosing.
const envFor = (extra: Record<string, string> = {}) => ({
  ...process.env, PI_SUPERAGENT_STATE: state, PI_SUPERAGENT_HERDR: FAKE, PI_SUPERAGENT_GRACE: '1', FAKE_HERDR_DIR: herdrDir,
  PI_SUPERAGENT_PANEL_PORT: String(PANEL_PORT), FAKE_HERDR_READY: join(state, 'ready'),
  FAKE_HERDR_ENGINE: PILOT,
  // The checkout these tests run from is often mid-edit; the guard on it has its own test.
  PI_SUPERAGENT_ALLOW_DIRTY: '1', ...extra,
})
/** Awaits, never spawnSync: a worker parked in its own loop misses the fixed 60s reply window of vitest's
 * worker->main rpc, and the whole run dies on "Timeout calling onTaskUpdate" with every test passed
 * (47698867519). These calls are the suite's longest blocks - the file allows 90s for one of them - so they
 * cannot be sync. Capture goes to files and the await ends at `exit`, not at `close`: a `start` leaves a pilot
 * that inherited the script's stdout, so a pipe stays open past the script's death and `close` never comes
 * (measured: the case at :152 went 1.5s -> 30s and died on the describe timeout). The shape is spawnSync's. */
interface ScriptResult { status: number; stdout: string; stderr: string }
const callScript = (bin: string, args: string[], env: Record<string, string>): Promise<ScriptResult> => {
  const dir = mkdtempSync(join(tmpdir(), 'sa-capture-'))
  const files: [number, number] = [openSync(join(dir, 'out'), 'w'), openSync(join(dir, 'err'), 'w')]
  const child = spawn(bin, args, { env, stdio: ['ignore', files[0], files[1]] })
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', status => {
      // Read by path, not by fd: the child shares the descriptor's offset, so reading the fd starts at its end and answers "".
      const out = readFileSync(join(dir, 'out'), 'utf8')
      const err = readFileSync(join(dir, 'err'), 'utf8')
      closeSync(files[0])
      closeSync(files[1])
      rmSync(dir, { recursive: true, force: true })
      resolve({ status: status ?? -1, stdout: out, stderr: err })
    })
  })
}
const run = (args: string[], extra: Record<string, string> = {}) => callScript(SCRIPT, args, envFor(extra))
/** A kernel that answers `uname` the way macOS does, so CI's Linux runner can reach the no-`/proc` branch. */
const NO_PROC_TABLE = join(import.meta.dirname, 'fixtures', 'no-proc-table')
chmodSync(join(NO_PROC_TABLE, 'uname'), 0o755) // a checkout that lost the bit, the way FAKE above needed
const onNoProcTable = (extra: Record<string, string> = {}) => ({
  PATH: `${NO_PROC_TABLE}:${process.env.PATH ?? ''}`, ...extra,
})
/** The same command from a binary of the test's choosing: the guard must hold when `superagent` is a symlink. */
const runFrom = (bin: string, args: string[], extra: Record<string, string> = {}) => callScript(bin, args, envFor(extra))
// Real SQLite through python3, the way `backup` in scripts/superagent makes its copy: the sqlite3 CLI is a second
// install, and where it is missing (measured 2026-12-04: this box, and a remote build box that has no `nc`
// either) the case below failed at `Error: spawnSync sqlite3 ENOENT` on this branch and on the merge base alike.
const PY_SQLITE = [
  'import sqlite3, sys',
  'con = sqlite3.connect(sys.argv[1])',
  'rows = []',
  'for stmt in (s.strip() for s in sys.argv[2].split(";")):',
  '    if stmt:',
  '        rows += [" ".join(str(f) for f in r) for r in con.execute(stmt).fetchall()]',
  'con.commit()',
  'sys.stdout.write("\\n".join(rows))',
].join('\n')
const sqlite = (db: string, sql: string) => execFileSync('python3', ['-c', PY_SQLITE, db, sql], { encoding: 'utf8' })
/** Awaits a squatter's death, including one already behind us: the router kills the pid it recorded during `start`, and `exit` fires once, so a listener added in the `finally` would wait for an event that has passed. */
const reaped = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null
  ? Promise.resolve()
  : new Promise<void>(resolve => child.once('exit', () => resolve()))
// Every case that needs a router: a start that failed says what it hit, port and pid included.
const started = async (extra: Record<string, string> = {}) => {
  const r = await run(['start'], extra)
  expect(r.status, `${portHint()}\n${r.stderr}`).toBe(0)
  return r
}
// The engine's identity is a /proc read on Linux and `panel.pid`'s live pid everywhere else (engine_pids in
// scripts/superagent), so off Linux a case that hands the panel to a non-engine process meets "an engine for
// $STATE is already running" before it reaches the proof it exercises. These cases run on Linux, in CI.
// The engine's identity is a /proc read (engine_pids in scripts/superagent), so these two run on Linux; the rule for a kernel that records nothing is the fixture cases below.
const itLinux = it.skipIf(process.platform !== 'linux')
const routerTab = () => readFileSync(join(herdrDir, 'tab.1.args'), 'utf8')
const routerStart = () => readFileSync(join(herdrDir, 'start.superagent.args'), 'utf8')

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sa-')); dirs.push(root)
  state = join(root, 'state'); herdrDir = join(root, 'herdr')
  mkdirSync(state, { recursive: true }); mkdirSync(herdrDir, { recursive: true })
  for (const key of Object.keys(process.env)) if (key.startsWith('PI_SUPERAGENT_GITHUB')) delete process.env[key]
})
// The pilot leads its own group and backgrounds a sleep: the group is the pilot, a pid-only kill leaves the sleep.
const killGroup = (pid: number, sig: 'SIGTERM' | 'SIGKILL') => {
  try { process.kill(-pid, sig) } catch { try { process.kill(pid, sig) } catch { /* gone */ } }
}
const killEngines = (dirs: string[]) => {
  for (const d of dirs) {
    try { killGroup(Number(readFileSync(join(d, 'herdr', 'engine.pid'), 'utf8')), 'SIGKILL') } catch { /* never started */ }
  }
}

// Each `start` leaves a pilot: cleaning up only in afterAll leaves a shell and a sleep per case on the runner's 4 cores.
afterEach(() => killEngines(dirs))
afterAll(() => {
  killEngines(dirs)
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
  rmSync(pilotDir, { recursive: true, force: true })
})

// Each run starts several processes (bash, node for herdr's JSON, the fake herdr): seconds under a full suite.
// A restart now proves the engine stopped — SIGTERM, the grace, SIGKILL, the panel port — so
// the cases that run several of them need more than the file's 30s when the box is busy.
const restartCase = { timeout: 90_000 }

// These cases were gated behind a boot probe that skipped them on Linux, where 32 of the 47 failed
// (https://github.com/kmatzen/pi-superagent/issues/160): the /proc scan read a live engine as `engine: down`.
// The gate is gone with the engine-identity fix in scripts/superagent, so they run on every platform now.
const liveEngine = describe

liveEngine('scripts/superagent', { timeout: 30_000 }, () => {
  it('refuses to kill a process on the panel port that is not this router', async () => {
    // The scheduled health check runs `start`, and `start` frees the panel's port. A dev server that owns the
    // port is the operator's work, not a stale panel, so killing it is the defect this guards. It squats this
    // run's port, so the squat cannot reach a concurrent run of this file — the port was the only shared name
    // these cases had, and the case that owns it is the one a second run used to trip over.
    const squatter = spawn(process.execPath,
      ['-e', `require('http').createServer((_q,r)=>r.end('mine')).listen(${PANEL_PORT},'127.0.0.1')`], { stdio: 'ignore' })
    try {
      await vi.waitFor(async () => {
        const r = await fetch(`http://127.0.0.1:${PANEL_PORT}`).catch(() => null)
        expect(r?.status, 'the squatter is listening').toBe(200)
      }, { timeout: 5000 })
      const out = await run(['start'])
      expect(out.status, out.stderr).not.toBe(0)
      expect(out.stderr).toMatch(/not this router/)
      expect(out.stderr, 'the refusal names the port and the pid, so a worker reads "second run on this box"')
        .toMatch(new RegExp(`port ${PANEL_PORT} .*pid (\\d+)`))
      const alive = spawnSync(process.execPath, ['-e', `fetch('http://127.0.0.1:${PANEL_PORT}').then(r=>r.text()).then(t=>process.exit(t==='mine'?0:1))`], { encoding: 'utf8' })
      expect(alive.status, 'the squatter stayed alive and answered').toBe(0)
    } finally {
      // Kill it and wait for the port: a case that starts while the squatter is still closing hits the same
      // refusal this file guards, and under a parallel load the close is not instantaneous.
      squatter.kill()
      await reaped(squatter)
      await portFree()
    }
  })

  itLinux('frees the panel port when the router recorded that pid as its own panel', async () => {
    // The refusal above is right about a stranger and fatal about us: our router rewrites its process title, so
    // `ps` shows no environment, the guard saw a squatter, and `restart` (stop, then refuse) left the fleet on
    // the old build. The pid the router recorded when it bound the panel is the second proof, and it is the
    // narrowest question available: this exact pid. The squatter reports its own, as the router does — lsof mixes clients with listeners.
    const selfPid = join(state, 'squatter.pid')
    const squatter = spawn(process.execPath,
      ['-e', `require('fs').writeFileSync(process.argv[1], String(process.pid));`
        + `require('http').createServer((_q,r)=>r.end('mine')).listen(${PANEL_PORT},'127.0.0.1'); setInterval(()=>{},1000)`,
        selfPid], { stdio: 'ignore' })
    try {
      await vi.waitFor(async () => {
        const r = await fetch(`http://127.0.0.1:${PANEL_PORT}`).catch(() => null)
        expect(r?.status, 'the panel is listening').toBe(200)
      }, { timeout: 5000 })
      await vi.waitFor(() => expect(existsSync(selfPid), 'the panel recorded its pid').toBe(true), { timeout: 5000 })
      const holder = readFileSync(selfPid, 'utf8').trim()
      expect(holder, 'the port owner knows its own pid').toMatch(/^\d+$/)
      writeFileSync(join(state, 'panel.pid'), `${holder}\n`) // what the router wrote when it bound this port
      // `start` is judged on the recorded-pid path, so the port has to show exactly one holder first: the
      // previous case's router releases it asynchronously, and a stranger in `lsof` is the refuse-to-start path.
      await vi.waitFor(() => expect(portHolders(), portHint()).toBe(holder), { timeout: 10_000 })
      const out = await run(['start'])
      expect(out.status, `${portHint()}\n${out.stderr}`).toBe(0)
      expect(routerTab(), 'the new router starts on the port the old one held').toContain(`PI_SUPERAGENT_PANEL_PORT=${PANEL_PORT}`)
      expect(squatter.pid, 'the recorded pid is the process that held the port').toBe(Number(holder))
      await vi.waitFor(() => expect(portHolders(), 'the recorded panel was freed for the new one').not.toContain(holder),
        { timeout: 10_000 })
    } finally {
      squatter.kill()
      await reaped(squatter)
      await portFree()
    }
  })

  // #255 merged the assertion this launcher change retires: off Linux the recorded pid was the engine,
  // so a start over it refused. It is replaced by the pair below, which runs on every kernel because the
  // no-proc-table fixture answers `uname` the way the laptop's does, so the rule is asserted, not skipped.
  it('a box with no process table takes the panel from the pid its router recorded', async () => {
    // Measured on the laptop 2026-12-14, and by this fixture's `uname`: the record read as an engine, so start refused.
    const selfPid = join(state, 'squatter.pid')
    const panel = spawn(process.execPath,
      ['-e', `require('fs').writeFileSync(process.argv[1], String(process.pid));`
        + `require('http').createServer((_q,r)=>r.end('mine')).listen(${PANEL_PORT},'127.0.0.1'); setInterval(()=>{},1000)`,
        selfPid], { stdio: 'ignore' })
    try {
      await vi.waitFor(async () => {
        const r = await fetch(`http://127.0.0.1:${PANEL_PORT}`).catch(() => null)
        expect(r?.status, 'the panel is listening').toBe(200)
      }, { timeout: 5000 })
      await vi.waitFor(() => expect(existsSync(selfPid), 'the panel recorded its pid').toBe(true), { timeout: 5000 })
      const holder = readFileSync(selfPid, 'utf8').trim()
      expect(holder, 'the port owner knows its own pid').toMatch(/^\d+$/)
      writeFileSync(join(state, 'panel.pid'), `${holder}\n`) // what the router wrote when its panel bound
      await vi.waitFor(() => expect(portHolders(), portHint()).toBe(holder), { timeout: 10_000 })
      const out = await run(['start'], onNoProcTable())
      expect(out.status, `${portHint()}\n${out.stderr}`).toBe(0)
      expect(out.stdout, 'the start names the pid it cleared the panel from')
        .toMatch(new RegExp(`panel port ${PANEL_PORT}.*pid ${holder}\\b`))
      expect(routerTab(), 'the new router binds the port the old one held').toContain(`PI_SUPERAGENT_PANEL_PORT=${PANEL_PORT}`)
      await vi.waitFor(() => expect(portHolders(), 'the recorded panel was freed for the new one').not.toContain(holder),
        { timeout: 10_000 })
    } finally {
      panel.kill()
      await reaped(panel)
      await portFree()
    }
  })

  it('a box with no process table starts again when its router outlived its tab: the record names a panel, not an engine', async () => {
    // The same refusal with the panel's port quiet: the router lives, its tab does not, the record is all there is.
    await started()
    const pilot = readFileSync(join(herdrDir, 'engine.pid'), 'utf8').trim()
    rmSync(join(herdrDir, 'agent.superagent'), { force: true }) // the tab went; the process did not
    rmSync(join(herdrDir, 'agent.superagent.meta'), { force: true })
    const out = await run(['start'], onNoProcTable())
    expect(out.status, out.stderr).toBe(0)
    expect(out.stdout, 'the line names the pid it cleared').toMatch(new RegExp(`pid ${pilot}\\b`))
    expect(existsSync(join(herdrDir, 'agent.superagent')), 'and a router is running again').toBe(true)
  })

  it('every case starts on a port this run took, so two runs of this file cannot collide on one box', async () => {
    expect(PANEL_PORT, 'an ephemeral port, not the box-wide constant the runs collided on').toBeGreaterThan(1024)
    await started()
    expect(routerTab()).toContain(`--env PI_SUPERAGENT_PANEL_PORT=${PANEL_PORT}`)
  })

  it('refuses a ready-wait of 0 by name and starts on the documented 60, so the refused value fails nothing', async () => {
    // The silent one-second floor this case used to pin is the coercion the named domain check replaced (agent-inbox#2035).
    const out = await run(['start'], { PI_SUPERAGENT_READY_WAIT: '0' })
    expect(out.stderr, 'the refused knob has to name itself, with the default it used').toMatch(/PI_SUPERAGENT_READY_WAIT=0 is below 1; using the default 60/)
    expect(out.status, out.stderr).toBe(0)
  })

  it('exits 1 when the router never reports ready, because 0 promises healthy', async () => {
    // The ready path is a directory here, so the fake herdr cannot write it and startup never completes.
    const out = await run(['start'], { PI_SUPERAGENT_READY_WAIT: '1', FAKE_HERDR_READY: state })
    expect(out.status, out.stderr).toBe(1)
    expect(out.stderr).toMatch(/did not report ready/)
  })

  it('init validates access and keeps existing settings on repeat or conflict', async () => {
    // The pi stub prints a model: init probes `pi --list-models`, and a stub printing nothing fails that probe before the access checks below.
    for (const [bin, body] of [['gh', 'echo "$PERMISSION"'], ['pi', 'echo "anthropic claude-sonnet-4 200K"']] as const) {
      writeFileSync(join(herdrDir, bin), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    }
    const env = { PATH: `${herdrDir}:${process.env.PATH}`, PERMISSION: 'WRITE' }
    const file = join(state, 'config.env')
    expect((await run(['init', 'org/repo'], { ...env, PERMISSION: 'READ' })).status).toBe(1)
    expect(existsSync(file)).toBe(false)
    expect((await run(['init', 'org/repo'], env)).status).toBe(0)
    const saved = readFileSync(file, 'utf8') + 'PI_SUPERAGENT_MAX_WORKERS=2\n'
    writeFileSync(file, saved)
    expect((await run(['init', 'org/repo'], env)).status).toBe(0)
    expect((await run(['init', 'org/other'], env)).status).toBe(1)
    expect(readFileSync(file, 'utf8')).toBe(saved)
  })

  it('init refuses a pi that lists no model: the provider sign-in must precede the config.env write', async () => {
    // pi with no provider signed in exits 0 printing "No models available.": both stubs here must stop init before config.env lands.
    for (const [bin, body] of [['gh', 'echo "$PERMISSION"'], ['pi', 'exit 0']] as const) {
      writeFileSync(join(herdrDir, bin), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    }
    const env = { PATH: `${herdrDir}:${process.env.PATH}`, PERMISSION: 'WRITE' }
    const file = join(state, 'config.env')
    const silent = await run(['init', 'org/repo'], env)
    expect(silent.status, 'a pi that prints no model list is not a signed-in pi').toBe(1)
    expect(silent.stderr).toMatch(/pi has no model available — sign in to a provider in pi, then run init again/)
    expect(existsSync(file), 'the refusal writes no config.env').toBe(false)
    writeFileSync(join(herdrDir, 'pi'), '#!/bin/sh\nexit 3\n', { mode: 0o755 })
    expect((await run(['init', 'org/repo'], env)).status, 'a pi whose probe exits non-zero is refused too').toBe(1)
    expect(existsSync(file), 'and that refusal writes no config.env either').toBe(false)
  })

  it('says not running with code 1 on a box with nothing started', async () => {
    const r = await run(['status'])
    expect(r.status).toBe(1)
    expect(r.stdout + r.stderr).toMatch(/not running/)
  })

  it('starts the router as a pi agent in a herdr tab, and reports it healthy', async () => {
    await started()
    expect(routerStart()).toMatch(/^agent start superagent --kind pi --pane w1:p1 /)
    expect(routerTab()).toContain('--label engine')
    expect(routerTab()).toContain('--env PI_SUPERAGENT_ROLE=router')
    expect(readFileSync(join(herdrDir, 'workspaces'), 'utf8').trim(), 'the router and its workers share one workspace').toBe('superagent')
    expect((await run(['status'])).status).toBe(0)
    expect((await run(['status'])).stdout).toMatch(/herdr agent superagent/)
  })

  it("waits for a new tab's shell instead of failing the start: that is how the first herdr restart failed", async () => {
    expect((await run(['start'], { FAKE_HERDR_BUSY: '2' })).status).toBe(0)
    expect(readFileSync(join(herdrDir, 'calls'), 'utf8').match(/agent start superagent/g)).toHaveLength(3)
  })

  it('without herdr there is no router: no other terminal to fall back to', async () => {
    const r = await run(['start'], { FAKE_HERDR_DOWN: '1' })
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/herdr is not reachable/)
    expect((await run(['status'], { FAKE_HERDR_DOWN: '1' })).status).toBe(1)
    const healed = await run(['remedy'], { FAKE_HERDR_DOWN: '1' })
    expect(healed.stdout + healed.stderr).toMatch(/herdr is not reachable/)
    expect(healed.status, 'a remedy that could not bring the router back is a failing health job').toBe(1)
  })

  it('reads deployment settings from the state dir, so the health check and a hand restart agree', async () => {
    writeFileSync(join(state, 'config.env'), '# deployment\nPI_SUPERAGENT_GITHUB_REPO=o/spike\nPI_SUPERAGENT_GITHUB_SELF=bot\nPI_SUPERAGENT_GITHUB_TOKEN_FILE=/s/github-token\n'
      + 'PI_SUPERAGENT_MAX_WORKERS=2\nPI_SUPERAGENT_BLOCKED=gh,ssh\nPI_SUPERAGENT_JUDGE_THINKING=high\nPI_SUPERAGENT_ALLOWED=alice,bob\n')
    await started()
    expect(routerTab()).toContain('--env PI_SUPERAGENT_GITHUB_REPO=o/spike')
    expect(routerTab()).toContain('--env PI_SUPERAGENT_GITHUB_SELF=bot')
    expect(routerTab(), 'the path travels, never the token').toContain('--env PI_SUPERAGENT_GITHUB_TOKEN_FILE=/s/github-token')
    // herdr starts the tab from its own environment: a setting the script does not name never arrives.
    expect(routerTab()).toContain('--env PI_SUPERAGENT_MAX_WORKERS=2')
    expect(routerTab()).toContain('--env PI_SUPERAGENT_BLOCKED=gh,ssh')
    expect(routerTab()).toContain('--env PI_SUPERAGENT_JUDGE_THINKING=high')
    expect(routerTab()).toContain('--env PI_SUPERAGENT_ALLOWED=alice,bob')
    expect(routerTab()).toContain('--env PI_SUPERAGENT_HERDR_WORKSPACE=superagent')
  })

  it('starts the panel and hands the router herdr itself, but no SDK path: pi supplies its own', async () => {
    await started()
    expect(routerTab()).toContain(`--env PI_SUPERAGENT_PANEL_PORT=${PANEL_PORT}`)
    expect(routerTab()).toContain(`--env PI_SUPERAGENT_HERDR_BIN=${FAKE}`)
    // A path from `npm root -g` named a second copy of pi, and a missing file for a pi installed any other way.
    expect(routerTab()).not.toContain('PI_SUPERAGENT_SDK_PATH')
  })

  it('an SDK entry file the operator sets still reaches the router', async () => {
    expect((await run(['start'], { PI_SUPERAGENT_SDK_PATH: '/opt/pi/dist/index.js' })).status, portHint()).toBe(0)
    expect(routerTab()).toContain('--env PI_SUPERAGENT_SDK_PATH=/opt/pi/dist/index.js')
  })

  it('starts pi in one stable session, because a router on the session picker answers nothing', async () => {
    await started()
    const id = /-- --session-id ([0-9a-f-]{36})/.exec(routerStart())?.[1]
    expect(id).toBeTruthy()
    // The extension refuses to be the router in any process whose command line lacks this id.
    expect(routerTab()).toContain(`--env PI_SUPERAGENT_SESSION_ID=${id}`)
    await run(['stop']); await run(['start'])
    expect(readFileSync(join(state, 'session-id'), 'utf8').trim()).toBe(id)
  })

  it('refuses to start a second router over a live one', async () => {
    await started()
    const r = await run(['start'])
    expect(r.status).toBe(1)
    expect(r.stderr).toMatch(/already running/)
  })

  it('reports a failing part with 4, and a setup requirement with 3', async () => {
    await started()
    writeFileSync(join(state, 'health.json'), '{"github":{"state":"error","detail":"cli offline"}}')
    expect((await run(['status'])).status, 'a part a restart cannot fix is not the stall a restart fixes').toBe(4)
    writeFileSync(join(state, 'setup.json'), '{"problem":{"code":"state-missing","place":"Deployment"}}')
    expect((await run(['status'])).status).toBe(3)
  })

  itLinux('a start closes the engine tabs a dead pi left behind (agent-inbox#1022)', async () => {
    // Measured 2026-11-25: 10 tabs labelled `engine` with `agent_status=unknown` were still standing after the
    // `superagent restart` that fixed the stall, and 26 tabs were there after a boot. Each `start` opens one;
    // nothing had ever closed one. `unknown` is herdr's own word for a tab with no pi in it.
    for (let i = 2; i <= 11; i++) writeFileSync(join(herdrDir, `tab.${i}.args`), '--label engine --workspace w1\n')
    writeFileSync(join(herdrDir, 'tab.12.args'), '--label worker-12 --workspace w1\n')
    await started()
    // The closes are the child's work: `start` writes the file after it asks, so the read needs the beat.
    await vi.waitFor(() => expect(existsSync(join(herdrDir, 'closed')), 'the tab closes were recorded').toBe(true), { timeout: 10_000 })
    const closed = readFileSync(join(herdrDir, 'closed'), 'utf8').trim().split('\n').sort()
    expect(closed, 'all ten, in the same start that fixed the stall').toEqual(
      Array.from({ length: 10 }, (_, i) => `w1:t${i + 2}`).sort())
    expect(closed, 'a worker tab is nobody\u2019s leak').not.toContain('w1:t12')
    expect(readFileSync(join(herdrDir, 'tab.1.args'), 'utf8'), 'and the new router got its own tab').toContain('--label engine')
    const r = await run(['start'])
    expect(r.stderr).toMatch(/already running/)
    expect(readFileSync(join(herdrDir, 'closed'), 'utf8').trim().split('\n'), 'a second start closes nothing new').toHaveLength(10)
  })

  it('a stalled judge is a failing part, and a restart clears it', async () => {
    await started()
    writeFileSync(join(state, 'health.json'), JSON.stringify({
      runtime: { state: 'ready' }, tick: { state: 'ok', n: 900 },
      judge: { state: 'error', detail: 'no decision for 47 min while 6 eval(s) were delivered', lastDecisionAgeSec: 2820 },
    }))
    const r = await run(['status'])
    expect(r.status, 'loud from outside the process: this is the number the health check reads').toBe(4)
    expect(r.stderr).toMatch(/1 failing part\(s\).*no decision for 47 min/)
    writeFileSync(join(state, 'health.json'), JSON.stringify({ runtime: { state: 'ready' }, tick: { state: 'ok', n: 901 } }))
    expect((await run(['status'])).status, 'the block goes when the judge decides again').toBe(0)
  })

  it('a stalled tick block is 2: up, and not beating, which is the fault a restart clears', async () => {
    await started()
    writeFileSync(join(state, 'health.json'), '{"runtime":{"state":"ready"},"tick":{"state":"error","stage":"poll","detail":"stalled in poll 240000ms"},"source":{"state":"ok"}}')
    const r = await run(['status'])
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/running and not beating:.*stalled in poll/)
  })

  it('a health.json the router stopped writing is a failing part: a wedged loop reports nothing', async () => {
    // The tick loop rewrites health.json on every pass, so the file going quiet is the same fault as a stalled
    // tick — and the only form visible when the router itself is the wedged thing, unable to report its stall.
    await started()
    const file = join(state, 'health.json')
    writeFileSync(file, '{"runtime":{"state":"ready"},"tick":{"state":"ok","n":12}}')
    expect((await run(['status'])).status, 'a fresh file that says ok is healthy').toBe(0)
    const old = new Date(Date.now() - 20 * 60_000 - 5_000)   // 20 whole minutes, and the age line floors
    utimesSync(file, old, old)
    const r = await run(['status'])
    expect(r.status).toBe(2)
    expect(r.stderr).toMatch(/health.json is 20 min old: the tick loop that writes it is not running/)
    expect((await run(['status'], { PI_SUPERAGENT_HEALTH_STALE_MIN: '60' })).status, 'the dial is the operator\'s').toBe(0)
  })

  it('remedy starts a router that is down, and leaves a healthy one untouched', async () => {
    const up = await run(['--respect-stop', 'remedy'])
    expect(up.stdout, up.stderr).toMatch(/not running: superagent start; starting the router/)
    expect(existsSync(join(herdrDir, 'agent.superagent'))).toBe(true)
    const before = readFileSync(join(herdrDir, 'calls'), 'utf8')
    const healthy = await run(['--respect-stop', 'remedy'])
    expect(healthy.stdout).toMatch(/running: herdr agent superagent.*nothing to do/)
    expect(healthy.status).toBe(0)
    // status asks herdr one question; a healthy router costs the health check no change to herdr at all.
    const mutations = (s: string) => (s.match(/tab create|tab close|agent start|send-keys/g) ?? []).length
    expect(mutations(readFileSync(join(herdrDir, 'calls'), 'utf8')), 'no tab, no keys, no start').toBe(mutations(before))
    expect(existsSync(join(state, 'watchdog-restart')), 'no restart, so no restart record').toBe(false)
  })

  it('remedy restarts a router that is up and not beating: start refuses it, so only a restart recovers', restartCase, async () => {
    // The gap this closes: with the tick loop parked, `status` failed and the job's one remedy, `start`,
    // answered "already running" — every five minutes, forever, with the board stopped.
    await started()
    writeFileSync(join(state, 'health.json'), '{"runtime":{"state":"ready"},"tick":{"state":"error","stage":"poll","detail":"stalled in poll 240000ms"}}')
    const r = await run(['--respect-stop', 'remedy'])
    expect(r.stdout).toMatch(/running and not beating.*restarting the router/)
    const calls = readFileSync(join(herdrDir, 'calls'), 'utf8')
    expect(calls).toContain('tab close w1:t1')
    expect(calls.match(/agent start superagent/g), 'stopped, then started again').toHaveLength(2)
    expect(existsSync(join(herdrDir, 'agent.superagent')), 'and a router is running for the next pass').toBe(true)
    // The fake router writes no health of its own, so this pass ends on the old file and reports 2; a real
    // router rewrites health.json on its first beat, and the next pass reads 0 with no restart to make.
    expect(r.status).toBe(2)
    writeFileSync(join(state, 'health.json'), '{"runtime":{"state":"ready"},"tick":{"state":"ok","n":1}}')
    expect((await run(['status'])).status, 'the stall is gone, so the remedy is over').toBe(0)
  })

  it('a health.json nobody rewrote restarts too: the loop that writes it is the loop that died', restartCase, async () => {
    await started()
    const file = join(state, 'health.json')
    writeFileSync(file, '{"runtime":{"state":"ready"},"tick":{"state":"ok","n":12}}')
    const old = new Date(Date.now() - 20 * 60_000 - 5_000)
    utimesSync(file, old, old)
    const r = await run(['--respect-stop', 'remedy'])
    expect(r.stdout).toMatch(/health.json is 20 min old: the tick loop that writes it is not running.*restarting the router/)
    expect(existsSync(join(state, 'watchdog-restart'))).toBe(true)
  })

  // SIGSTOP is the signal a worker's `kill` can send that no process can refuse: the engine stops, keeps its
  // pid, answers `kill -0`, and queues the SIGTERM `stop` sends it. Measured on the fleet box 2026-12-30
  // (agent-inbox#1288): a router stopped this way read `engine: up` to every health pass for as long as it stood.
  const stoppedEngine = async () => {
    await started()
    const engine = Number(readFileSync(join(herdrDir, 'engine.pid'), 'utf8').trim())
    process.kill(engine, 'SIGSTOP')
    await vi.waitFor(() => (psState(engine) ?? '').startsWith('T'), { timeout: 5_000 })
    return engine
  }
  const psState = (pid: number) => spawnSync('ps', ['-o', 'state=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim()

  itLinux('a stopped engine is a router that is not beating, not a router that is up', async () => {
    const engine = await stoppedEngine()
    const r = await run(['status'])
    expect(r.status, `a frozen engine is code 2, the code whose remedy resumes it (pid ${engine})`).toBe(2)
    expect(r.stderr, 'the line that fails must name the pid it froze and the signal that froze it').toContain(`engine (pid ${engine}) is stopped (SIGSTOP)`)
    expect(r.stderr, 'the health line a person reads must name the fault on its first line, not in the summary below it').toMatch(/^.*is stopped \(SIGSTOP\)/m)
    expect(r.stderr, 'the remedy it names is the one that clears it').toMatch(/superagent restart/)
  })

  itLinux('the health pass resumes a stopped engine and restarts through the cooldown it would otherwise sit in', restartCase, async () => {
    const engine = await stoppedEngine()
    writeFileSync(join(state, 'watchdog-restart'), String(Math.floor(Date.now() / 1000)))   // a restart a moment ago
    const r = await run(['--respect-stop', 'remedy'])
    expect(r.stdout, 'the cooldown guards a boot that loops; a frozen process cannot loop').toMatch(/the cooldown is lifted/)
    expect(readFileSync(join(herdrDir, 'calls'), 'utf8').match(/agent start superagent/g), 'stopped, then started again').toHaveLength(2)
    expect(psState(engine) ?? '', 'the old engine was resumed before it was ended, so its SIGTERM was heard').not.toMatch(/^T/)
    expect(existsSync(join(herdrDir, 'agent.superagent')), 'and a router is running for the next pass').toBe(true)
  })

  it('the guard line a person reads counts the freezes it survived, not only the signals it refused', async () => {
    // "armed, 2 refused" over a router that spent 42 s frozen reads as an all-clear, and SIGSTOP leaves no handler to record it.
    await started()
    const engine = Number(readFileSync(join(herdrDir, 'engine.pid'), 'utf8').trim())
    writeFileSync(join(state, 'signal-guard.json'), `${JSON.stringify({
      pid: engine, armedAt: '2026-12-30T00:00:00.000Z', refused: 2, last: null,
      freezes: 1, lastFreeze: { at: '2026-12-30T00:01:00.000Z', gapSeconds: 42.3 },
    })}\n`)
    expect((await run(['status'])).stdout).toMatch(/2 stop signal\(s\) refused, 1 freeze\(s\), last 42\.3s since/)
  })

  it('a stop asks a frozen engine to exit, and does not spend its grace on a signal it cannot hear', restartCase, async () => {
    // A stopped process does not run a handler: without the resume, SIGTERM sits in its queue for the whole
    // grace and SIGKILL is the only signal it answers, which is the shutdown that loses the panel and the beat.
    await stoppedEngine()
    const r = await run(['stop'], { PI_SUPERAGENT_GRACE: '8' })
    expect(r.status, r.stderr).toBe(0)
    const secs = Number(r.stdout.match(/stopped after (\d+)s/)?.[1] ?? 99)
    expect(secs, `resumed, it exits at once; unresumed, it exits to SIGKILL at the grace (${r.stdout.trim()})`).toBeLessThan(8)
  })

  it('a healthy beat clears the restart cooldown: a loop that dies in the boot after a watchdog restart dies within reach of the watchdog again', restartCase, async () => {
    // The 2026-11-11 outage lasted 25 min: the watchdog restarted the router, the loop died in that boot, and
    // the cooldown refused to touch it for its full window.
    await started()
    const stalled = '{"runtime":{"state":"ready"},"tick":{"state":"error","stage":"poll"}}'
    writeFileSync(join(state, 'health.json'), stalled)
    expect((await run(['--respect-stop', 'remedy'])).stdout).toMatch(/restarting the router/)
    expect(existsSync(join(state, 'watchdog-restart'))).toBe(true)
    writeFileSync(join(state, 'health.json'), '{"runtime":{"state":"ready"},"tick":{"state":"ok","n":1}}')
    expect((await run(['--respect-stop', 'remedy'])).stdout).toMatch(/nothing to do/)
    expect(existsSync(join(state, 'watchdog-restart')), 'the beat proved the restart worked').toBe(false)
    writeFileSync(join(state, 'health.json'), stalled)
    expect((await run(['--respect-stop', 'remedy'])).stdout, 'a second death is not swallowed by the cooldown of the recovery that preceded it').toMatch(/restarting the router/)
  })

  it('backup keeps one sqlite-safe copy of the database per day, and the last 14 days', async () => {
    sqlite(join(state, 'tickets.db'), 'create table t(x); insert into t values (42);')
    expect((await run(['backup'])).status).toBe(0)
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '')
    const dest = join(state, 'archive', `tickets-${day}.db`)
    expect(existsSync(dest), "today's copy").toBe(true)
    expect(sqlite(dest, 'select x from t').trim(), 'the copy is readable').toBe('42')
    expect((await run(['backup'])).stdout).toMatch(/today's copy exists/)
    rmSync(dest)
    for (let i = 1; i <= 15; i++) {
      const old = join(state, 'archive', `tickets-202610${String(i).padStart(2, '0')}.db`)
      writeFileSync(old, 'x')
      const when = new Date(Date.parse('2026-10-01T00:00:00Z') + i * 86_400_000)
      utimesSync(old, when, when)
    }
    await run(['backup'])
    expect(readdirSync(join(state, 'archive')).length, 'today plus the 13 newest').toBe(14)
  })

  it('the stall restart is rate limited, so a fault a restart cannot fix cannot restart the router forever', restartCase, async () => {
    await started()
    const stalled = '{"runtime":{"state":"ready"},"tick":{"state":"error","stage":"poll"}}'
    writeFileSync(join(state, 'health.json'), stalled)
    expect((await run(['--respect-stop', 'remedy'])).stdout).toMatch(/restarting the router/)
    writeFileSync(join(state, 'health.json'), stalled)   // the new router never came up beating
    const second = await run(['--respect-stop', 'remedy'])
    expect(second.stdout).toMatch(/restart suppressed, the last one was 0 min ago \(cooldown 30 min\)/)
    expect(second.status, 'a suppressed restart is not a failing health job').toBe(0)
    expect(readFileSync(join(herdrDir, 'calls'), 'utf8').match(/agent start superagent/g)).toHaveLength(2)
    writeFileSync(join(state, 'health.json'), stalled)
    expect((await run(['--respect-stop', 'remedy'], { PI_SUPERAGENT_RESTART_COOLDOWN_MIN: '0' })).stdout)
      .toMatch(/restarting the router/)
  })

  it('remedy names a part a restart cannot fix and leaves it alone: code 4 is an alarm, not a restart', async () => {
    await started()
    writeFileSync(join(state, 'health.json'), '{"runtime":{"state":"ready"},"source":{"state":"error","detail":"github poll failed 3x"}}')
    const r = await run(['--respect-stop', 'remedy'])
    expect(r.stdout).toMatch(/running with 1 failing part\(s\):.*github poll failed.*nothing to do, a restart will not fix it/)
    expect(readFileSync(join(herdrDir, 'calls'), 'utf8').match(/agent start superagent/g)).toHaveLength(1)
  })

  it('remedy keeps a deliberate stop deliberate, with no flag to remind it', async () => {
    await started(); await run(['stop'])
    const calls = readFileSync(join(herdrDir, 'calls'), 'utf8')
    const r = await run(['remedy'])
    expect(r.status).toBe(0)
    expect(r.stdout).toMatch(/manual stop marker present, leaving the router stopped/)
    expect(readFileSync(join(herdrDir, 'calls'), 'utf8')).toBe(calls)
    expect(existsSync(join(herdrDir, 'agent.superagent'))).toBe(false)
  })

  it('a remedy whose restart fails leaves no stop marker, so the next pass sees a router that is down', restartCase, async () => {
    // `stop` writes the manual-stop marker as a matter of record. Left behind by a start that failed, it reads
    // as "the operator stopped this on purpose": code 0, and the health check goes quiet on a router that is
    // simply not running.
    await started()
    writeFileSync(join(state, 'health.json'), '{"runtime":{"state":"ready"},"tick":{"state":"error","stage":"poll"}}')
    rmSync(join(state, 'ready'))   // so the start this restart performs cannot finish on the old ready file
    const r = await run(['--respect-stop', 'remedy'], { PI_SUPERAGENT_READY_WAIT: '1', FAKE_HERDR_READY: state })
    expect(r.stdout + r.stderr).toMatch(/the router did not report ready/)
    expect(r.status, 'a pass that leaves the router not beating is not a clean bill of health').toBe(2)
    expect(existsSync(join(state, 'stopped'))).toBe(false)
    expect((await run(['status'])).status, 'the next pass keeps working on it, instead of honouring a stop nobody made').toBe(2)
  })

  it('a stop asks pi to exit, closes the router tab, leaves a marker, and the check respects it', async () => {
    await started()
    expect((await run(['stop'])).status).toBe(0)
    const calls = readFileSync(join(herdrDir, 'calls'), 'utf8')
    expect(calls).toContain('agent send-keys superagent ctrl+c ctrl+c')
    expect(calls).toContain('tab close w1:t1')
    expect(existsSync(join(state, 'stopped'))).toBe(true)
    expect((await run(['status'])).status).toBe(0)
    expect((await run(['status'])).stdout).toMatch(/stopped by request/)
    expect((await run(['--respect-stop', 'start'])).stdout).toMatch(/left stopped/)
  })

  it('a SIGTERM delivered mid-`stop` is authorised: the marker was there first, so the guard refuses nothing', async () => {
    // A SIGTERM arriving before the marker is refused, and `stop` ends it in SIGKILL: the outage the guard
    // exists to prevent, performed by the operator's own command. The order that keeps it true is pinned last.
    await started({ FAKE_HERDR_ENGINE: GUARD_PILOT, GUARD_NODE_BIN: GUARD_BIN, FAKE_HERDR_STUCK: '1' })
    const engineFile = join(state, 'guard-engine.pid')
    await vi.waitFor(() => existsSync(engineFile), { timeout: 5_000 })
    const engine = Number(readFileSync(engineFile, 'utf8').trim())
    const stopping = run(['stop'])
    try {
      // Arming is the marker (guard-engine): a receipt means the guard is armed and the stop path has begun.
      await vi.waitFor(() => readReceipt(state)?.pid === engine, { timeout: 10_000 })
      try { process.kill(engine, 'SIGTERM') } catch { /* an authorised signal answered it first */ }
      const r = await stopping
      expect(r.status, r.stderr).toBe(0)
      const events = readFileSync(join(state, 'guard-events.jsonl'), 'utf8')
        .trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
      expect(events, 'the guard logged the authorisation the marker granted')
        .toContainEqual(expect.objectContaining({ event: 'router.stop.authorised', signal: 'SIGTERM' }))
      expect(readReceipt(state)!.refused, `the marker-first stop refused nothing; events: ${JSON.stringify(events)}`).toBe(0)
      expect(readReceipt(state)!.last).toMatchObject({ signal: 'SIGTERM', authorised: true })
    } finally {
      // The engine leads its own session, so only this kill cleans up a case that failed before the stop (normal runs: ESRCH).
      try { process.kill(engine, 'SIGKILL') } catch { /* gone */ }
    }
  })

  it('a router that will not exit loses its tab: its workers are their own sessions and stay', async () => {
    await started()
    const r = await run(['stop'], { FAKE_HERDR_STUCK: '1' })
    expect(r.stderr).toMatch(/did not exit/)
    expect(readFileSync(join(herdrDir, 'calls'), 'utf8')).toContain('tab close w1:t1')
    expect((await run(['status'])).stdout).toMatch(/stopped by request/)
  })

  it('start clears an intentional stop, so a human restart works', async () => {
    await started(); await run(['stop'])
    expect((await run(['start'])).status, portHint()).toBe(0)
    expect(existsSync(join(state, 'stopped'))).toBe(false)
  })

  it('--state moves everything: the stop marker, the place file and the settings stay out of the default', async () => {
    // The harness's state dir stands in for a live router's; this run must leave it untouched.
    const other = join(state, '..', 'other-state')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'config.env'), 'PI_SUPERAGENT_GITHUB_REPO=o/other\n')
    writeFileSync(join(state, 'config.env'), 'PI_SUPERAGENT_GITHUB_REPO=o/live\n')
    const flags = ['--state', other]
    // The pilot engine names the state directory it serves, so it has to be told the one --state moved to.
    const startOther = { FAKE_HERDR_READY: join(other, 'ready'), PI_SUPERAGENT_STATE: other }
    expect((await run([...flags, 'start'], startOther)).status, portHint()).toBe(0)
    expect(routerTab()).toContain('--env PI_SUPERAGENT_GITHUB_REPO=o/other')
    expect(existsSync(join(other, 'router.herdr'))).toBe(true)
    expect((await run([...flags, 'stop'])).status).toBe(0)
    expect(existsSync(join(other, 'stopped'))).toBe(true)
    expect(readdirSync(state).sort(), 'the default state dir gained nothing').toEqual(['config.env'])
  })

  it('an unknown flag is a usage error, not a silent success', async () => {
    expect((await run(['--deply', 'status'])).status).toBe(2)
  })

  // Issue #314: the watched checkout kept its `repo`-scoped token in a 0644 .git/config, where all ~20 worker
  // sessions per run could read it and `git remote -v` could print it. The deploy is the last place that can
  // refuse it before the workers start.
  it('refuses to deploy over a watched checkout whose remote URL carries the credential', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-sa-watch-')); dirs.push(root)
    const watched = join(root, 'pi-superagent')
    mkdirSync(join(watched, '.git'), { recursive: true })
    const secret = `ghp_${'x'.repeat(36)}`
    writeFileSync(join(watched, '.git', 'config'), `[remote "origin"]\n\turl = https://x-access-token:${secret}@github.com/kmatzen/pi-superagent.git\n`)
    const out = await run(['start'], { PI_SUPERAGENT_WATCHED_CHECKOUTS: watched })
    expect(out.status, out.stderr).toBe(1)
    expect(out.stderr).toMatch(/carries a git credential in the clear/)
    expect(out.stderr).toMatch(/remote set-url origin/)
    expect(out.stderr).toContain('x-access-token:***@github.com')
    expect(out.stderr, 'the guard must not publish the token it found').not.toContain(secret)
    expect(existsSync(join(herdrDir, 'calls')), 'nothing was started').toBe(false)
    // The same checkout with the credential moved out of the URL deploys, so the guard costs nothing when clean.
    writeFileSync(join(watched, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/kmatzen/pi-superagent.git\n')
    expect((await run(['start'], { PI_SUPERAGENT_WATCHED_CHECKOUTS: `${watched}:${watched}` })).status, 'a clean URL deploys').toBe(0)
  })

  it('refuses a watched checkout even inside the state dir: the operator\'s checkouts are never edited', async () => {
    const secret = `ghp_${'u'.repeat(36)}`
    const watched = join(state, 'operator-repo')
    mkdirSync(join(watched, '.git'), { recursive: true })
    writeFileSync(join(watched, '.git', 'config'), `[remote "origin"]\n\turl = https://x-access-token:${secret}@github.com/o/r.git\n`)
    const out = await run(['start'], { PI_SUPERAGENT_WATCHED_CHECKOUTS: watched })
    expect(out.status, out.stderr).toBe(1)
    expect(out.stderr).toMatch(/carries a git credential in the clear/)
    expect(readFileSync(join(watched, '.git', 'config'), 'utf8'), 'left as it was').toContain(secret)
    expect(existsSync(join(herdrDir, 'calls')), 'nothing was started').toBe(false)
  })

  it('refuses a leaked credential when the command it is running is a symlink into the checkout', async () => {
    // The install shape the operator's PATH points at: `<prefix>/bin/superagent` is a LINK into the package
    // (npm's global install leaves one, and a hand link into a checkout is the documented alternative). Then
    // BASH_SOURCE names the link, and a REPO_ROOT built from its dirname is `<prefix>`: no checkout there, so
    // the scan finds nothing, prints nothing, and the deploy proceeds over the leaked checkout below. Measured
    // on a linked install before the fix: `start` exited 0. The guard's own path is part of what it guards.
    const root = mkdtempSync(join(tmpdir(), 'pi-sa-link-')); dirs.push(root)
    const checkout = join(root, 'prefix', 'lib', 'node_modules', 'pi-superagent')
    mkdirSync(join(checkout, 'scripts'), { recursive: true })
    mkdirSync(join(checkout, '.git'), { recursive: true })
    // the script derives the stop marker's name from src/pi/signal-guard.ts and refuses to guess it: a fake checkout must ship it.
    mkdirSync(join(checkout, 'src', 'pi'), { recursive: true })
    writeFileSync(join(checkout, 'src', 'pi', 'signal-guard.ts'), "export const STOP_MARKER = 'stopped'\n")
    const secret = `ghp_${'s'.repeat(36)}`
    writeFileSync(join(checkout, '.git', 'config'), `[remote "origin"]\n\turl = https://x-access-token:${secret}@github.com/kmatzen/pi-superagent.git\n`)
    const target = join(checkout, 'scripts', 'superagent')
    copyFileSync(SCRIPT, target); chmodSync(target, 0o755)
    const link = join(root, 'superagent')
    symlinkSync(target, link)

    const out = await runFrom(link, ['start'])
    expect(out.status, out.stderr).toBe(1)
    expect(out.stderr).toMatch(/carries a git credential in the clear/)
    expect(out.stderr).toMatch(/pi-superagent\/\.git\/config line 2/) // realpath may add a /private prefix
    expect(out.stderr, 'the guard must not publish the token it found').not.toContain(secret)
    expect(existsSync(join(herdrDir, 'calls')), 'nothing was started').toBe(false)
  })

  it('cleans a ticket checkout that came back with a credential, and starts (operator, 2026-11-15)', async () => {
    // A worker pushes with the box's GitHub login; refusing here kept the fleet down 15 hours after a reboot.
    const secret = `ghp_${'y'.repeat(36)}`
    const config = join(state, 'work', 'TK-7', '.git', 'config')
    mkdirSync(join(state, 'work', 'TK-7', '.git'), { recursive: true })
    writeFileSync(config, `[remote "origin"]\n\turl = ssh://git@github.com/o/r.git\n[credential]\n\thelper = !f(){ echo password=${secret}; }; f\n`)
    const out = await run(['start'])
    expect(out.status, out.stderr).toBe(0)
    expect(out.stderr).toMatch(/removed a git credential from \S*work\/TK-7\/\.git\/config line 4/)
    expect(out.stderr).toContain('password=ghp_***')
    expect(out.stderr, 'the clean-up must not publish the token it removed').not.toContain(secret)
    expect(readFileSync(config, 'utf8'), 'the token is gone; an ssh user is an account, not a secret')
      .toBe('[remote "origin"]\n\turl = ssh://git@github.com/o/r.git\n[credential]\n')
    expect(readFileSync(join(herdrDir, 'calls'), 'utf8')).toMatch(/agent start superagent/)
  })

  it('refuses a ticket checkout that is a linked worktree, where the remotes live in the common dir', async () => {
    // Measured: 2 of the live ticket checkouts are `git worktree add` checkouts, whose `.git` is a FILE
    // pointing at <repo>/.git/worktrees/<name>. Reading only <checkout>/.git/config walks straight past them,
    // and the credential sits in the COMMON dir's config.
    const secret = `ghp_${'z'.repeat(36)}`
    const source = join(state, 'source-repo')
    execFileSync('git', ['init', '-q', source])
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'seed'], { cwd: source })
    execFileSync('git', ['-C', source, 'remote', 'add', 'origin', `https://x-access-token:${secret}@github.com/kmatzen/pi-superagent.git`])
    mkdirSync(join(state, 'work'), { recursive: true })
    execFileSync('git', ['-C', source, 'worktree', 'add', '-q', '-b', 'ticket', join(state, 'work', 'TK-9')])
    expect(existsSync(join(state, 'work', 'TK-9', '.git', 'config')), 'a linked worktree has no config of its own').toBe(false)
    const out = await run(['start'])
    expect(out.status, out.stderr).toBe(0)
    expect(out.stderr, 'the common dir is the file that holds the credential').toContain(join('source-repo', '.git', 'config'))
    expect(out.stderr).toContain('x-access-token:***@github.com')
    expect(out.stderr, 'the clean-up must not publish the token it removed').not.toContain(secret)
    expect(execFileSync('git', ['-C', source, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim())
      .toBe('https://github.com/kmatzen/pi-superagent.git')
  })

  it('refuses a ticket worktree linked to a repository outside the state dir: that one is not the fleet\'s to edit', async () => {
    const secret = `ghp_${'v'.repeat(36)}`
    const outside = mkdtempSync(join(tmpdir(), 'pi-sa-outside-')); dirs.push(outside)
    execFileSync('git', ['init', '-q', outside])
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'seed'], { cwd: outside })
    execFileSync('git', ['-C', outside, 'remote', 'add', 'origin', `https://x-access-token:${secret}@github.com/o/r.git`])
    mkdirSync(join(state, 'work'), { recursive: true })
    execFileSync('git', ['-C', outside, 'worktree', 'add', '-q', '-b', 'ticket', join(state, 'work', 'TK-10')])
    const out = await run(['start'])
    expect(out.status, out.stderr).toBe(1)
    expect(out.stderr).toMatch(/carries a git credential in the clear/)
    expect(out.stderr).not.toContain(secret)
    expect(readFileSync(join(outside, '.git', 'config'), 'utf8'), 'left as it was').toContain(secret)
    expect(existsSync(join(herdrDir, 'calls')), 'nothing was started').toBe(false)
  })

  it('cleans the checkout a worker cloned itself: work/<ticket>/repo, one level below the ticket dir', async () => {
    // The ticket prompt tells a worker to clone into its workspace, so the checkout lands at
    // <worktrees>/<ticket>/repo/. Measured on the live box: 26 of the 29 ticket checkouts are that shape, and
    // the one holding the exposed token today is one of them. Scanning only <worktrees>/<ticket>/.git says
    // "clean" about the deployment as it actually runs, then starts the router over the leak.
    const secret = `ghp_${'w'.repeat(36)}`
    mkdirSync(join(state, 'work', 'TK-11', 'repo', '.git'), { recursive: true })
    writeFileSync(join(state, 'work', 'TK-11', 'repo', '.git', 'config'), `[remote "origin"]\n\turl = https://x-access-token:${secret}@github.com/kmatzen/pi-superagent.git\n`)
    // Depth is bounded: a nested `.git` three levels down (a vendored dependency) is not scanned, so the
    // guard costs one directory listing at start, not a walk of a 2 GB tree.
    const nested = join(state, 'work', 'TK-12', 'repo', 'vendor', 'dep', '.git', 'config')
    mkdirSync(dirname(nested), { recursive: true })
    writeFileSync(nested, `[remote "origin"]\n\turl = https://x-access-token:${secret}@github.com/o/r.git\n`)
    const out = await run(['start'])
    expect(out.status, out.stderr).toBe(0)
    expect(out.stderr).toContain(join('work', 'TK-11', 'repo', '.git', 'config'))
    expect(out.stderr).toContain('x-access-token:***@github.com')
    expect(out.stderr, 'the clean-up must not publish the token it removed').not.toContain(secret)
    expect(readFileSync(join(state, 'work', 'TK-11', 'repo', '.git', 'config'), 'utf8'))
      .toBe('[remote "origin"]\n\turl = https://github.com/kmatzen/pi-superagent.git\n')
    expect(readFileSync(nested, 'utf8'), 'below the depth bound nothing is read or written').toContain(secret)
  })

  it('a restart on a box that leaked mid-life cleans the worker\'s clone and brings the fleet back', async () => {
    // `restart` is `stop; start`, and the boot service and the scheduled health check both start. Refusing here
    // ended the fleet until a person fixed the URL: after the 2026-11-15 reboot that was 15 hours with nobody told.
    const secret = `ghp_${'q'.repeat(36)}`
    const config = join(state, 'work', 'TK-14', 'repo', '.git', 'config')
    mkdirSync(dirname(config), { recursive: true })
    writeFileSync(config, '[remote "origin"]\n\turl = https://github.com/kmatzen/pi-superagent.git\n')
    expect((await run(['start'])).status, 'the fleet comes up clean').toBe(0)
    // A worker bakes the token into the remote while the router is live.
    writeFileSync(config, `[remote "origin"]\n\turl = https://x-access-token:${secret}@github.com/kmatzen/pi-superagent.git\n`)
    const out = await run(['restart'])
    expect(out.status, out.stderr).toBe(0)
    expect(out.stderr).toMatch(/removed a git credential from/)
    expect(out.stderr).not.toContain(secret)
    expect(readFileSync(config, 'utf8')).toBe('[remote "origin"]\n\turl = https://github.com/kmatzen/pi-superagent.git\n')
    expect(readFileSync(join(herdrDir, 'calls'), 'utf8').match(/agent start superagent/g), 'started again').toHaveLength(2)
  })

  it('start refuses a checkout whose code has uncommitted changes, unless told otherwise', async () => {
    // 2026-11-10: an edit to this script, never committed, ran live and posted on the board.
    const repo = mkdtempSync(join(tmpdir(), 'sa-guard-'))
    mkdirSync(join(repo, 'scripts'))
    mkdirSync(join(repo, 'src'))
    copyFileSync(SCRIPT, join(repo, 'scripts', 'superagent'))
    chmodSync(join(repo, 'scripts', 'superagent'), 0o755)
    writeFileSync(join(repo, 'src', 'x.ts'), 'export const x = 1\n')
    // the script reads the marker's name from the guard's source; ship it so the dirty check below is what refuses.
    mkdirSync(join(repo, 'src', 'pi'), { recursive: true })
    writeFileSync(join(repo, 'src', 'pi', 'signal-guard.ts'), "export const STOP_MARKER = 'stopped'\n")
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })
    git('init', '-q'); git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'seed')
    writeFileSync(join(repo, 'src', 'x.ts'), 'export const x = 2\n')
    const bin = join(repo, 'scripts', 'superagent')
    const refused = await runFrom(bin, ['start'], { PI_SUPERAGENT_ALLOW_DIRTY: '' })
    expect(refused.status).toBe(1)
    expect(refused.stderr).toContain('uncommitted changes to the code it runs')
    expect(refused.stderr).toContain('src/x.ts')
    const forced = await runFrom(bin, ['--allow-dirty', 'start'], { PI_SUPERAGENT_ALLOW_DIRTY: '' })
    expect(forced.stderr, 'the override gets past the guard').not.toContain('uncommitted changes')
    await runFrom(bin, ['stop'], { PI_SUPERAGENT_ALLOW_DIRTY: '' })
    rmSync(repo, { recursive: true, force: true })
  })

  it('intake is gone with the labels: it says so, exits non-zero, and touches nothing on GitHub', () => {
    const bin = join(state, 'bin'); mkdirSync(bin, { recursive: true })
    const calls = join(state, 'curl.calls')
    writeFileSync(join(bin, 'curl'), '#!/bin/bash\nprintf "%s\\n" "$*" >> "$CURL_LOG"\nexit 0\n')
    chmodSync(join(bin, 'curl'), 0o755)
    const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, CURL_LOG: calls, PI_SUPERAGENT_GITHUB_REPO: 'o/r' }
    const run = spawnSync(SCRIPT, ['intake', '3-5,7'], { encoding: 'utf8', env: { ...process.env, PI_SUPERAGENT_STATE: state, ...env } })
    expect(run.status, 'a removed verb is not a request that went through').toBe(2)
    expect(run.stderr).toContain('superagent intake is gone with the labels')
    expect(existsSync(calls), 'no GitHub write at all').toBe(false)
  })

  it('stop-ticket posts the reason to the panel and answers on its exit code', () => {
    // The operator's shell lever for the duplicate-worker case: untested since it shipped (audit 2026-11-11).
    const bin = join(state, 'bin'); mkdirSync(bin, { recursive: true })
    const calls = join(state, 'curl.calls')
    writeFileSync(join(bin, 'curl'), `#!/bin/bash
printf '%s\\n' "$*" >> "$CURL_LOG"
if [ -f "$(dirname "$0")/refuse" ]; then echo 'stop-ticket: the panel refused' >&2; exit 1; fi
echo '{"stopped":"TK-1"}'
`)
    chmodSync(join(bin, 'curl'), 0o755)
    writeFileSync(join(state, 'panel.port'), String(PANEL_PORT))
    writeFileSync(join(state, 'panel-token'), 'sekrit')
    const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, CURL_LOG: calls }
    const ok = spawnSync(SCRIPT, ['stop-ticket', 'TK-1', 'duplicate worker'], { encoding: 'utf8', env: { ...process.env, PI_SUPERAGENT_STATE: state, ...env } })
    expect(ok.status, ok.stderr).toBe(0)
    const logged = readFileSync(calls, 'utf8')
    expect(logged).toContain('-X POST')
    expect(logged).toContain(`api/tickets/TK-1/stop`)
    expect(logged).toContain('x-superagent-token: sekrit')
    expect(logged).toContain('duplicate worker')
    // The panel's refusal is the caller's answer: a stop that did not happen exits non-zero.
    writeFileSync(join(bin, 'refuse'), '1')
    const refused = spawnSync(SCRIPT, ['stop-ticket', 'TK-1'], { encoding: 'utf8', env: { ...process.env, PI_SUPERAGENT_STATE: state, ...env } })
    expect(refused.status).toBe(1)
  })

  it('abandon-pull posts the thread and the reason, and answers on its exit code', async () => {
    // The shell lever for a pull request that can never close (an archived fork): the panel has the endpoint, the
    // operator's shell had no way to ask it, so the ticket sat waiting on a read-only repository.
    const bin = join(state, 'bin2'); mkdirSync(bin, { recursive: true })
    const calls = join(state, 'abandon.calls')
    writeFileSync(join(bin, 'curl'), `#!/bin/bash
printf '%s\n' "$*" >> "$CURL_LOG"
if [ -f "$(dirname "$0")/refuse" ]; then echo '{"error":"Ticket has ended"}'; exit 0; fi
echo '{"abandoned":"github:o/r#14","reason":"the fork is archived"}'
`)
    chmodSync(join(bin, 'curl'), 0o755)
    writeFileSync(join(state, 'panel.port'), String(PANEL_PORT))
    writeFileSync(join(state, 'panel-token'), 'sekrit')
    const env = { PATH: `${bin}:${process.env.PATH ?? ''}`, CURL_LOG: calls }
    const run = (args: string[]) => spawnSync(SCRIPT, args, { encoding: 'utf8', env: { ...process.env, PI_SUPERAGENT_STATE: state, ...env } })
    const ok = await run(['abandon-pull', 'TK-1', 'o/r#14', 'the fork is archived'])
    expect(ok.status, ok.stderr).toBe(0)
    const logged = readFileSync(calls, 'utf8')
    expect(logged).toContain('-X POST')
    expect(logged).toContain('api/tickets/TK-1/abandon')
    expect(logged).toContain('x-superagent-token: sekrit')
    expect(logged).toContain('o/r#14')
    expect(logged).toContain('the fork is archived')
    // A panel that refused is a lever that did not move: the shell says so with its exit code, not with prose alone.
    writeFileSync(join(bin, 'refuse'), '1')
    expect((await run(['abandon-pull', 'TK-1', 'o/r#14', 'again'])).status).toBe(1)
    rmSync(join(bin, 'refuse'))
    expect((await run(['abandon-pull', 'TK-1'])).status, 'a thread is not optional').toBe(2)
  })

  it('the value config.env declares is the value the router starts with, not the one the shell inherited', async () => {
    // agent-inbox#1434, measured on the box: config.env declared PI_SUPERAGENT_MAX_WORKERS=14 and
    // PI_SUPERAGENT_REGRANT_CAP=1 (with the operator's reason as a trailing comment), the running router's
    // `/proc/<pid>/environ` carried 12 and 2, and every tick reported `cap=12` for four hours with the lane
    // reading `starved=9`. Two things made the declared file unable to speak: an inherited value won and said
    // nothing (a router stamps its environment into every child, the watchdog's `restart` included, so a
    // booted number became permanent), and the trailing comment made the value not-a-number, which
    // `configFrom` refuses at startup. The file wins now, the comment is the operator's note and not the
    // value, and the shadow is printed, so a declared setting cannot be mistaken for the running one.
    writeFileSync(join(state, 'config.env'),
      'PI_SUPERAGENT_MAX_WORKERS=14   # load 6.9 at 12 workers, builds offloaded\n'
      + 'PI_SUPERAGENT_REGRANT_CAP=1   # the sweep yields to any eval\n')
    const r = await started({ PI_SUPERAGENT_MAX_WORKERS: '12', PI_SUPERAGENT_REGRANT_CAP: '2' })
    const tab = routerTab()
    expect(tab).toContain('--env PI_SUPERAGENT_MAX_WORKERS=14')
    expect(tab).toContain('--env PI_SUPERAGENT_REGRANT_CAP=1')
    expect(tab, 'the inherited number is gone, not appended after it').not.toContain('PI_SUPERAGENT_MAX_WORKERS=12')
    expect(tab, 'the inherited number is gone, not appended after it').not.toContain('PI_SUPERAGENT_REGRANT_CAP=2')
    expect(tab, 'the operator\'s note is not part of the value').not.toContain('# load 6.9')
    expect(r.stderr).toMatch(/PI_SUPERAGENT_MAX_WORKERS=14 from .*config.env replaces the inherited PI_SUPERAGENT_MAX_WORKERS=12/)
  })

  it('a caller that must keep its own number names the key in PI_SUPERAGENT_ENV_OVERRIDE', async () => {
    writeFileSync(join(state, 'config.env'), 'PI_SUPERAGENT_MAX_WORKERS=14\nPI_SUPERAGENT_REGRANT_CAP=1\n')
    await started({ PI_SUPERAGENT_MAX_WORKERS: '12', PI_SUPERAGENT_ENV_OVERRIDE: 'PI_SUPERAGENT_MAX_WORKERS' })
    expect(routerTab()).toContain('--env PI_SUPERAGENT_MAX_WORKERS=12')
    expect(routerTab(), 'an override for one key does not override the others').toContain('--env PI_SUPERAGENT_REGRANT_CAP=1')
  })

  it('reads only PI_SUPERAGENT_* from config.env, and survives CRLF and stray spaces', async () => {
    // config.env is a 0600 file the operator edits by hand: a foreign key must not reach the router's
    // environment, a file edited on Windows must not put \r in every value, and `KEY = value` must not
    // kill the start with a bad substitution (audit 2026-11-11).
    writeFileSync(join(state, 'config.env'), 'PI_SUPERAGENT_TICK_MS=44444\r\nNODE_OPTIONS=--require=/tmp/pwn\r\nPI_SUPERAGENT_MAX_WORKERS = 3\n')
    await started()
    const routerEnv = routerTab()
    expect(routerEnv).toContain('PI_SUPERAGENT_TICK_MS=44444')
    expect(routerEnv).toContain('PI_SUPERAGENT_MAX_WORKERS=3')
    expect(routerEnv, 'a key that is not the router\'s is not exported').not.toContain('NODE_OPTIONS')
    expect(routerEnv).not.toMatch(/\r/)
  })

  // agent-inbox#1451, measured 2026-12-04 18:18Z: an eval worker's pane was registered under the router's own
  // name, `running` proved the router by that bare name alone, and `start` refused with `already running:
  // herdr agent superagent` for 20 minutes while the lane launched nothing. The router now proves its agent by
  // what it owns — the pane/tab it recorded, the pi session id it recorded, the pane's cwd — so a pane wearing
  // its name costs the router a name, never a start, a keystroke, or a tab close.
  describe('a pane wearing the router name is not the router', () => {
    // What herdr answers for the router's name when a stranger took it: the name, and no proof of ours.
    const wearRouterName = (name = 'superagent') => {
      writeFileSync(join(herdrDir, `agent.${name}`), 'w1:p99')
      writeFileSync(join(herdrDir, `agent.${name}.meta`),
        'pane=w1:p99\ntab=w1:t99\ncwd=/home/eval/worker-pane\nsession=11111111-2222-3333-4444-555555555555\nstatus=working\n')
    }
    const strangerPane = () => readFileSync(join(herdrDir, 'agent.superagent'), 'utf8')
    const calls = () => readFileSync(join(herdrDir, 'calls'), 'utf8')

    it('starts the router under its own name instead of refusing with "already running"', async () => {
      wearRouterName()
      const r = await run(['start'])
      expect(r.status, `${portHint()}\n${r.stderr}`).toBe(0)
      expect(r.stderr, 'the operator reads a name collision, not a broken start')
        .toMatch(/herdr agent superagent is a pane that is not this router/)
      expect(existsSync(join(herdrDir, 'start.superagent-r2.args')), 'the router booted under a numbered name').toBe(true)
      expect(readFileSync(join(state, 'router.herdr'), 'utf8'), 'and recorded the name it owns').toContain('name=superagent-r2')
      expect(strangerPane(), "the stranger's pane is untouched: renaming it is a person's call").toBe('w1:p99')
      expect(existsSync(join(herdrDir, 'closed')) ? readFileSync(join(herdrDir, 'closed'), 'utf8') : '',
        'no tab of a session this router does not own was closed').not.toContain('w1:t99')
      expect((await run(['status'])).status, 'the router is healthy under its own name').toBe(0)
      expect((await run(['start'])).stderr, 'and a second start sees the router, by the recorded name')
        .toMatch(/already running: herdr agent superagent-r2/)
    })

    it('says not running with code 1, so the health check starts a router it cannot prove', async () => {
      wearRouterName()
      const r = await run(['status'])
      expect(r.stdout + r.stderr).toMatch(/not running/)
      expect(r.status, 'code 1 is the code whose remedy is a start').toBe(1)
      expect(r.stdout + r.stderr, 'a pane that is not ours is never reported as the router tab').not.toMatch(/tab: up/)
      expect((await run(['remedy'])).status, 'and the remedy brings the router up around the stranger').toBe(0)
      expect(existsSync(join(herdrDir, 'start.superagent-r2.args'))).toBe(true)
    })

    it('takes a pane by its cwd: the router tab is the only one opened in the state dir', async () => {
      // No place file and no recorded session: the state a router booted by an older build is in. herdr
      // reports the pane's cwd, and only `start` opens a tab with --cwd "$STATE" — a worker pane is a ticket
      // checkout under $WORKTREES — so the cwd alone separates the router from every worker on the box.
      writeFileSync(join(herdrDir, 'agent.superagent'), 'w1:p7')
      writeFileSync(join(herdrDir, 'agent.superagent.meta'), `pane=w1:p7\ntab=w1:t7\ncwd=${state}\nsession=\nstatus=idle\n`)
      const r = await run(['status'])
      expect(r.stdout + r.stderr).toMatch(/tab: up \(herdr agent superagent in workspace superagent\)/)
      expect(r.stdout + r.stderr, 'a tab with no engine is code 2, whose remedy is a restart').toMatch(/running and not beating/)
    })

    it('asks its own agent to exit, and never the stranger wearing the name', async () => {
      await started()
      wearRouterName() // the router's pane is gone and a stranger took the name while the router kept running
      const r = await run(['stop'])
      expect(r.status, r.stdout + r.stderr).toBe(0)
      expect(strangerPane(), 'the stranger keeps its session: in pi a second ctrl+c exits it').toBe('w1:p99')
      expect(existsSync(join(herdrDir, 'agent.superagent.meta'))).toBe(true)
      expect(calls(), 'no keystroke went to a pane this router cannot prove').not.toMatch(/agent send-keys superagent/)
    })

    it('an engine alive under a stranger name is code 5, and the remedy recovers the lane', restartCase, async () => {
      await started()
      rmSync(join(herdrDir, 'agent.superagent'))
      rmSync(join(herdrDir, 'agent.superagent.meta'))
      wearRouterName()
      const s = await run(['status'])
      expect(s.status, s.stdout + s.stderr).toBe(5)
      expect(s.stdout + s.stderr, 'the engine is the router, the tab is not').toMatch(/running with no herdr tab/)
      const r = await run(['remedy'])
      expect(r.status, r.stdout + r.stderr).toBe(0)
      expect(existsSync(join(herdrDir, 'start.superagent-r2.args')), 'recovered under its own name').toBe(true)
      expect(strangerPane(), 'and the stranger was never touched by the recovery').toBe('w1:p99')
    })
  })
})

// The header of scripts/superagent states the invariant: `stop` writes the marker before it signals anything --
// it is the authority chain behind the 2026-11-30 outage guard. Prose cannot stop an edit that moves a line;
// these cases read the script text, so the move fails the suite at the commit that makes it, on any platform.
describe('`stop` writes the marker before it signals anything: offsets in the script text are the contract', () => {
  const text = readFileSync(SCRIPT, 'utf8')
  const stopBody = (): string => {
    const from = text.search(/^stop\(\) \{$/m)
    expect(from, 'scripts/superagent defines stop() at column 0').toBeGreaterThan(-1)
    const rel = text.slice(from).search(/^}$/m)
    expect(rel, 'stop() ends at a closing brace in column 0').toBeGreaterThan(-1)
    return text.slice(from, from + rel)
  }
  // Byte offsets of the script's own bytes: the comparison is over the file, not over UTF-16 string indices.
  const offsets = (body: string) => {
    const at = (re: RegExp): number => {
      const m = re.exec(body)
      return m === null ? -1 : Buffer.byteLength(body.slice(0, m.index))
    }
    return {
      marker: at(/: > "\$STOP_MARKER"/),
      keys: at(/^ {2,}own_agent_send_keys /m),
      engine: at(/^ {2,}stop_engine\b/m),
      kill: at(/^ {2,}kill\b/m),
    }
  }

  it('the marker write precedes the keystrokes, stop_engine, and any kill, by byte offset', () => {
    const o = offsets(stopBody())
    expect(o.marker, 'stop() writes the marker with `: > "$STOP_MARKER"`').toBeGreaterThan(-1)
    expect(o.keys, 'stop() asks its own agent to exit with keystrokes').toBeGreaterThan(-1)
    expect(o.engine, 'stop() escalates through stop_engine').toBeGreaterThan(-1)
    for (const [name, signal] of [['own_agent_send_keys', o.keys], ['stop_engine', o.engine], ['kill', o.kill]] as const) {
      if (signal < 0) continue
      expect(o.marker, `the guard authorises a signal only when the marker came first: the marker write must precede ${name}`).toBeLessThan(signal)
    }
  })

  it('catches the move the prose could not see: a signal line moved above the marker write', () => {
    const body = stopBody()
    const keysLine = '  own_agent_send_keys esc >/dev/null 2>&1\n'
    expect(body, 'the mutation moves the real line').toContain(keysLine)
    const moved = body.replace(keysLine, '').replace('  : > "$STOP_MARKER"', keysLine + '  : > "$STOP_MARKER"')
    const m = offsets(moved)
    expect(m.marker, 'keystrokes above the marker is the fault; the offsets above must report it').toBeGreaterThan(m.keys)
    const killed = body.replace('  : > "$STOP_MARKER"', '  kill -TERM "$(engine_list)" 2>/dev/null\n  : > "$STOP_MARKER"')
    const k = offsets(killed)
    expect(k.marker, 'an early kill is the same fault, and is reported the same way').toBeGreaterThan(k.kill)
  })

  it('the marker name is read from the guard constant, not restated: writer and reader cannot drift', () => {
    expect(text, 'the script keeps no literal stop-marker path of its own').not.toMatch(/STOP_MARKER="\$STATE\/[a-z]/)
    const m = text.match(/^STOP_MARKER_NAME="\$\(sed -nE "([^"]+)" "\$REPO_ROOT\/src\/pi\/signal-guard\.ts"/m)
    expect(m, 'the script derives the name with one sed of src/pi/signal-guard.ts').not.toBeNull()
    const derived = spawnSync('sed', ['-nE', m![1]!, GUARD_TS], { encoding: 'utf8' }).stdout.trim()
    expect(derived, 'the derivation reads the constant the guard arms and stop writes').toBe(STOP_MARKER)
  })
})
