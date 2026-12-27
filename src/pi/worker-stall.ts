/** A silent turn is a dead pipe as often as deep work (agent-inbox#1688: a worker's own `ssh` outlived its command by 3 h 32 m), and a child's stdout is unreadable, so the process tree is the evidence. */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { scopeUnit } from './worker-limits.ts'

/** `procfs` writes `starttime` in 100 Hz ticks since boot, whatever `USER_HZ` a program's `clock()` sees. */
const CLOCK_TICKS = 100

export interface WorkerProcess {
  pid: number
  comm: string
  command: string
  ageSeconds: number
  startTicks: number
}

/** These are the commands whose read can block forever on a connection that died with no FIN. */
export const NETWORK_COMMANDS: ReadonlySet<string> = new Set(['ssh', 'sftp', 'scp', 'kubectl', 'nc'])

export interface NetworkChild {
  pid: number
  comm: string
  command: string
  ageSeconds: number
}

export type NetworkChildProbe = (sessionId: string, minAgeSeconds: number) => NetworkChild | undefined

/** Reads the tree of the process that reports, at report time, for the `ready` gate: undefined when nothing of the run is left running. */
export type LiveChildProbe = () => NetworkChild | undefined

/** A `ready` report arrives while the worker is closing its children, and a refusal is re-reportable: that race is the grace window. */
export const READY_GRACE_SECONDS = 120

/** The oldest hit is the hang; a younger one is a poll that has not come back yet, and naming it misleads. */
export function stalledNetworkChild (
  processes: readonly WorkerProcess[],
  minAgeSeconds: number,
  commands: ReadonlySet<string> = NETWORK_COMMANDS,
): NetworkChild | undefined {
  const hits = processes.filter(p => commands.has(p.comm) && p.ageSeconds >= minAgeSeconds)
  if (hits.length === 0) return undefined
  const oldest = hits.reduce((a, b) => (b.ageSeconds > a.ageSeconds ? b : a))
  return { pid: oldest.pid, comm: oldest.comm, command: named(oldest), ageSeconds: oldest.ageSeconds }
}

/** `ssh -n -o ConnectTimeout=15 gpu-remote-0 tail -f log` is named `ssh gpu-remote-0`: the verb, and the first word no flag took. */
function named (p: WorkerProcess): string {
  const words = p.command.split(/\s+/).filter(Boolean)
  const host = words.findIndex((w, i) => i > 0 && w !== p.comm && !w.startsWith('-') && !w.includes('=') && words[i - 1]?.startsWith('-') !== true)
  const text = host > 0 ? `${p.comm} ${words[host]}` : p.comm
  return (words.length > text.split(' ').length ? `${text} …` : text).slice(0, 90)
}

export function ageOf (seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s < 90) return `${s} s`
  const minutes = Math.round(s / 60)
  if (minutes < 90) return `${minutes} m`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} m`
}

/** Every field is a seam, so a test points `proc` at a fixture tree instead of the live one. */
export interface StallProbePaths {
  cgroupRoot?: string
  proc?: string
  uid?: number
  clockTicks?: number
}

/** A worker's `pi` runs in `scopeUnit(sessionId)` and its children inherit it, so that scope is the session's tree (Linux only, like the scopes). */
export function networkChildOfWorker (sessionId: string, minAgeSeconds: number, paths: StallProbePaths = {}): NetworkChild | undefined {
  return networkChildrenOf(workerScopeProcs(sessionId, paths) ?? [], minAgeSeconds, paths)
}

/** The pids of the session's scope — the tree a worker's children inherit. */
function workerScopeProcs (sessionId: string, paths: StallProbePaths): number[] | undefined {
  if (process.platform !== 'linux') return undefined
  const uid = paths.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1)
  if (uid < 0) return undefined
  const group = scopeControlGroup(scopeUnit(sessionId))
  if (!group) return undefined
  const file = join(paths.cgroupRoot ?? '/sys/fs/cgroup', group.replace(/^\//, ''), 'cgroup.procs')
  return cgroupProcs(file)
}

/** The `/proc` read over an explicit pid list, which is the seam a test uses with a child of its own. */
export function networkChildrenOf (pids: readonly number[], minAgeSeconds: number, paths: StallProbePaths = {}): NetworkChild | undefined {
  const procs = pids
    .map(pid => processInfo(pid, paths.proc ?? '/proc', paths.clockTicks))
    .filter((p): p is WorkerProcess => p !== undefined)
  return stalledNetworkChild(procs, minAgeSeconds)
}

/** The processes of `pids` that outlived the work that opened them: older than `minAgeSeconds` and started after `rootPid` — scope members predating the report are the lane's, not the run's. */
export function liveChildrenOf (pids: readonly number[], rootPid: number, minAgeSeconds: number, paths: StallProbePaths = {}): NetworkChild | undefined {
  const proc = paths.proc ?? '/proc'
  const root = procInfo(rootPid, proc, paths.clockTicks)
  if (!root) return undefined
  // Attribution compares start ticks to start ticks: a procfs answering the field in non-100 Hz units (the CI runner) clamps every whole-second age to 0 and collapses age order to 0 < 0.
  const hits = pids
    .filter(pid => pid !== rootPid)
    .map(pid => procInfo(pid, proc, paths.clockTicks))
    .filter((p): p is WorkerProcess => p !== undefined)
    .filter(p => p.ageSeconds >= minAgeSeconds && p.startTicks > root.startTicks)
  if (hits.length === 0) return undefined
  const oldest = hits.reduce((a, b) => (b.ageSeconds > a.ageSeconds ? b : a))
  return { pid: oldest.pid, comm: oldest.comm, command: named(oldest), ageSeconds: oldest.ageSeconds }
}

/** The scope of agent-inbox#2037's `ready` gate: `networkChildOfWorker` over every command, attributed to the reporting process by start time. */
export function liveChildOfWorker (sessionId: string, rootPid: number, minAgeSeconds: number, paths: StallProbePaths = {}): NetworkChild | undefined {
  return liveChildrenOf(workerScopeProcs(sessionId, paths) ?? [], rootPid, minAgeSeconds, paths)
}

export function scopeControlGroup (unit: string, run: typeof execFileSync = execFileSync): string | undefined {
  if (typeof process.getuid !== 'function') return undefined
  try {
    const out = run('systemctl', ['--user', 'show', '-p', 'ControlGroup', '--value', unit], {
      env: { ...process.env, XDG_RUNTIME_DIR: `/run/user/${process.getuid()}` }, encoding: 'utf8', timeout: 5_000,
    })
    const group = String(out).trim()
    return group.startsWith('/') ? group : undefined
  } catch {
    return undefined
  }
}

function cgroupProcs (file: string): number[] {
  try {
    return readFileSync(file, 'utf8').split('\n').map(line => Number(line.trim())).filter(n => Number.isFinite(n) && n > 0)
  } catch {
    return []
  }
}

function processInfo (pid: number, proc: string, clockTicks?: number): WorkerProcess | undefined {
  const p = procInfo(pid, proc, clockTicks)
  return p !== undefined && NETWORK_COMMANDS.has(p.comm) ? p : undefined
}

function procInfo (pid: number, proc: string, clockTicks?: number): WorkerProcess | undefined {
  try {
    const comm = readFileSync(join(proc, String(pid), 'comm'), 'utf8').trim()
    const command = readFileSync(join(proc, String(pid), 'cmdline'), 'utf8').replace(/\0/g, ' ').replace(/\s+/g, ' ').trim()
    // Field 22 is clock ticks since boot, and the last `)` ends `comm`, which may hold spaces and brackets.
    const stat = readFileSync(join(proc, String(pid), 'stat'), 'utf8')
    const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const ticks = Number(after[19])
    // Field 22 reading 0 is a sandboxed procfs answering "no start time", not a boot-era process: the age is
    // unreadable, so the process is not attributable as this run's child and no probe should name it.
    if (!Number.isFinite(ticks) || ticks <= 0) return undefined
    const uptime = Number(readFileSync(join(proc, 'uptime'), 'utf8').split(' ')[0])
    if (!Number.isFinite(uptime)) return undefined
    const hz = clockTicks ?? CLOCK_TICKS
    return { pid, comm, command: command || comm, ageSeconds: Math.max(0, Math.round(uptime - ticks / hz)), startTicks: ticks }
  } catch {
    return undefined
  }
}
