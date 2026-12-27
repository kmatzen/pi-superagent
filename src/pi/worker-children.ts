/** The tree gate (agent-inbox#2136): the processes a worker's run left alive, read at report time. The claims ledger answers "is a GPU job still held"; this answers "is anything this run started still running", which is what the brief's "report ready only when nothing you started still runs" always meant. Same walk shape as `liveChildOfWorker` in worker-stall.ts: scope pids in, /proc read, attributed to the reporting process by start time, every field a seam. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { scopeUnit } from './worker-limits.ts'
import { scopeControlGroup, type NetworkChild, type StallProbePaths } from './worker-stall.ts'

/** Aliased on purpose: the refusal reads the same whoever found the child. */
export type RunChild = NetworkChild

/** Why pi/herdr are excluded: they are the run's shell, not its children. */
export const SHELL_COMMS: ReadonlySet<string> = new Set(['pi', 'herdr'])

export const isRunChildComm = (comm: string): boolean => !SHELL_COMMS.has(comm)

/** `ssh -n gpu-host tail -f log` is named by its verb and first bare argument, the way worker-stall names a stalled child. */
function named (command: string, comm: string): string {
  const words = command.split(/\s+/).filter(Boolean)
  const arg = words.findIndex((w, i) => i > 0 && w !== comm && !w.startsWith('-') && !w.includes('=') && words[i - 1]?.startsWith('-') !== true)
  const text = arg > 0 ? `${comm} ${words[arg]}` : comm
  return (words.length > text.split(' ').length ? `${text} …` : text).slice(0, 90)
}

interface Proc { pid: number; comm: string; command: string; ageSeconds: number; startTicks: number }

/** The `/proc` read over an explicit pid list, so a test walks a child of its own; field 22 of `stat` is start ticks since boot, the same attribution walk worker-stall.ts performs. */
function procInfo (pid: number, proc: string, clockTicks: number): Proc | undefined {
  try {
    const comm = readFileSync(join(proc, String(pid), 'comm'), 'utf8').trim()
    const command = readFileSync(join(proc, String(pid), 'cmdline'), 'utf8').replace(/\0/g, ' ').replace(/\s+/g, ' ').trim()
    const stat = readFileSync(join(proc, String(pid), 'stat'), 'utf8')
    const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19])
    // A procfs answering 0 says "no start time", not "started at boot": age unreadable means never named.
    if (!Number.isFinite(ticks) || ticks <= 0) return undefined
    const uptime = Number(readFileSync(join(proc, 'uptime'), 'utf8').split(' ')[0])
    if (!Number.isFinite(uptime)) return undefined
    return { pid, comm, command: command || comm, ageSeconds: Math.max(0, Math.round(uptime - ticks / clockTicks)), startTicks: ticks }
  } catch {
    return undefined
  }
}

/** The session's cgroup members — the tree its children inherit (Linux only, like the scopes). */
function scopeProcs (sessionId: string, paths: StallProbePaths): number[] {
  if (process.platform !== 'linux') return []
  const uid = paths.uid ?? (typeof process.getuid === 'function' ? process.getuid() : -1)
  if (uid < 0) return []
  const group = scopeControlGroup(scopeUnit(sessionId))
  if (!group) return []
  try {
    const file = join(paths.cgroupRoot ?? '/sys/fs/cgroup', group.replace(/^\//, ''), 'cgroup.procs')
    return readFileSync(file, 'utf8').split('\n').map(line => Number(line.trim())).filter(n => Number.isFinite(n) && n > 0)
  } catch {
    return []
  }
}

/** The live members of `pids` started after `rootPid`, oldest first, pi/herdr excluded: the run's descendants, not the lane's. `minAgeSeconds` is the closing-children grace window (`READY_GRACE_SECONDS`). */
export function liveRunChildren (pids: readonly number[], rootPid: number, minAgeSeconds = 0, paths: StallProbePaths = {}): RunChild[] {
  const root = procInfo(rootPid, paths.proc ?? '/proc', paths.clockTicks ?? 100)
  if (!root) return []
  return pids
    .filter(pid => pid !== rootPid)
    .map(pid => procInfo(pid, paths.proc ?? '/proc', paths.clockTicks ?? 100))
    .filter((p): p is Proc => p !== undefined && isRunChildComm(p.comm) && p.ageSeconds >= minAgeSeconds && p.startTicks > root.startTicks)
    .sort((a, b) => b.ageSeconds - a.ageSeconds)
    .map(p => ({ pid: p.pid, comm: p.comm, command: named(p.command, p.comm), ageSeconds: p.ageSeconds }))
}

/** The session scope's live descendants at report time: the tree read the hand-over gate consults, undefined when the run left nothing running. */
export function liveRunChild (sessionId: string, rootPid: number, minAgeSeconds = 0, paths: StallProbePaths = {}): RunChild | undefined {
  return liveRunChildren(scopeProcs(sessionId, paths), rootPid, minAgeSeconds, paths)[0]
}
