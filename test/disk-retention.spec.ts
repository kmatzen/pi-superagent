import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, afterAll, describe, expect, it } from 'vitest'
import {
  capScratch, clearTicketScratch, configFrom, createRouterExtension, diskHealth, diskLowEmitter, folderGrowthWarnings,
  folderGrowthWarner, mergedWorktrees, sweepWorktrees, writeHealth, WORKER_TMP,
  type PiLike, type RegisteredTool,
} from '../src/pi/extension.ts'
import type { FolderSample } from '../src/pi/extension.ts'
import type { RouterConfig, SdkSurface } from '../src/pi/router.ts'
import type { GithubApi, IssueComment, IssueState } from '../src/pi/source-github.ts'
import { receiptText } from '../src/pi/receipts.ts'
import type { Ticket } from '../src/core/index.ts'

const dirs: string[] = []
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'sa-disk-')); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const git = (dir: string, ...args: string[]): void => {
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', dir, ...args], { encoding: 'utf8' })
}

/** A checkout with one commit on no remote: what a squash-merge leaves, and what never-pushed work looks like. */
const seed = (root: string, name: string): string => {
  const origin = mkdtempSync(join(tmpdir(), 'sa-disk-origin-'))
  dirs.push(origin)
  git(origin, 'init', '-q', '--bare', '.')
  const dir = join(root, name, 'repo')
  mkdirSync(join(root, name), { recursive: true })
  spawnSync('git', ['clone', '-q', origin, dir], { encoding: 'utf8' })
  writeFileSync(join(dir, 'f'), 'x')
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'work')
  return dir
}

const aged = (path: string, ms: number): void =>
  utimesSync(path, new Date(Date.now() - ms), new Date(Date.now() - ms))

const readdir = (dir: string): string[] => readdirSync(dir).sort()

const GB = 1024 ** 3

describe('retention of ended tickets', () => {
  it('names the tickets whose pull request merged, and only those', () => {
    const tickets = [
      { id: 'merged', ended: { at: 'x', by: 'executor', outcome: 'merged' } },
      { id: 'closed', ended: { at: 'x', by: 'executor', outcome: 'closed' } },
      { id: 'done', ended: { at: 'x', by: 'executor', outcome: 'completed' } },
      { id: 'open' },
    ] as unknown as Ticket[]
    expect([...mergedWorktrees(tickets)]).toEqual(['merged'])
  })

  it('removes an ended ticket whose pull request merged in one sweep, keeping the live ticket and the unsaved one', async () => {
    const root = tmp()
    seed(root, 'ended-merged')
    seed(root, 'live-ticket')
    seed(root, 'ended-unsaved')
    aged(join(root, 'ended-merged'), 9 * 86_400_000)
    aged(join(root, 'ended-unsaved'), 8 * 86_400_000)
    const swept = await sweepWorktrees(root, new Set(['live-ticket']), 0, Infinity, async () => 0,
      { merged: name => name === 'ended-merged' })
    expect(swept).toMatchObject({ removed: 1, mergedRemoved: 1, keptWork: 1, keptWorkIds: ['ended-unsaved'] })
    expect(readdir(root)).toEqual(['ended-unsaved', 'live-ticket'])
  })

  it('keeps a merged ticket whose checkout has uncommitted edits, because a merge says nothing about them', async () => {
    const root = tmp()
    const checkout = seed(root, 'ended-merged')
    writeFileSync(join(checkout, 'wip.py'), 'work in progress\n')
    aged(join(root, 'ended-merged'), 9 * 86_400_000)
    const swept = await sweepWorktrees(root, new Set(), 0, Infinity, async () => 0, { merged: () => true })
    expect(swept).toMatchObject({ removed: 0, keptWork: 1, keptWorkIds: ['ended-merged'] })
    expect(existsSync(join(checkout, 'wip.py'))).toBe(true)
  })

  it('skips a work directory the janitor took mid-sweep and keeps deleting the rest', async () => {
    const root = tmp()
    seed(root, 'gone-first')
    seed(root, 'settled-a')
    seed(root, 'settled-b')
    aged(join(root, 'gone-first'), 9 * 86_400_000)
    aged(join(root, 'settled-a'), 8 * 86_400_000)
    aged(join(root, 'settled-b'), 7 * 86_400_000)
    // The janitor deletes the directory between readdir and stat; deleting it in the reader is that race, made deterministic.
    const taken = join(root, 'gone-first')
    const swept = await sweepWorktrees(root, new Set(), 0, Infinity, async () => 0, {
      mtimeOf: path => {
        if (path !== taken) return statSync(path).mtimeMs
        rmSync(taken, { recursive: true, force: true })
        return undefined
      },
      merged: () => true,
    })
    expect(swept).toMatchObject({ removed: 2, mergedRemoved: 2 })
    expect(readdir(root)).toEqual([])
  })

  it('skips a work directory the janitor takes while the sweep works on the ones it listed before it', async () => {
    const root = tmp()
    for (const name of ['gone-mid-pass', 'busy-first']) {
      // A ticket directory with no checkout is the shape that reaches the pass's second read of a listed name.
      mkdirSync(join(root, name), { recursive: true })
      writeFileSync(join(root, name, 'report.md'), 'notes')
    }
    aged(join(root, 'gone-mid-pass'), 9 * 86_400_000)
    aged(join(root, 'busy-first'), 8 * 86_400_000)
    // The loop spends a git round trip per entry, so the janitor can take a name this pass listed; `merged` is the call inside that window.
    const taken = join(root, 'gone-mid-pass')
    const swept = await sweepWorktrees(root, new Set(), 0, Infinity, async () => 0, {
      merged: name => {
        if (name === 'busy-first') rmSync(taken, { recursive: true, force: true })
        return true
      },
    })
    expect(swept).toMatchObject({ removed: 1, mergedRemoved: 1, bare: 1 })
    expect(readdir(root)).toEqual([])
  })
})

describe('the per-ticket scratch cap', () => {
  const scratch = (root: string, name: string, files: [string, number][]): string => {
    const dir = join(root, name, WORKER_TMP)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.gitignore'), '*\n')
    files.forEach(([file, ageMs], i) => {
      const path = join(dir, file)
      writeFileSync(path, String(i))
      aged(path, ageMs)
    })
    return dir
  }

  it('takes the oldest scratch until the directory fits the cap, and reports the bytes', async () => {
    const root = tmp()
    const dir = scratch(root, 'ended', [['old', 3_000], ['mid', 2_000], ['new', 1_000]])
    const sizes: Record<string, number> = { [dir]: 3000, [join(dir, 'old')]: 2000, [join(dir, 'mid')]: 500, [join(dir, 'new')]: 500 }
    const took = await capScratch(dir, 500, async path => sizes[path] ?? 0)
    expect(took).toEqual({ removed: ['old', 'mid'], bytes: 2500 })
    expect(existsSync(join(dir, 'new'))).toBe(true)
    expect(existsSync(join(dir, '.gitignore')), 'the ignore guard survives').toBe(true)
  })

  it('leaves a directory under the cap alone, and counts no bytes', async () => {
    const root = tmp()
    const dir = scratch(root, 'small', [['one', 1_000]])
    expect(await capScratch(dir, 10 * 1024 ** 3, async () => 1024)).toEqual({ removed: [], bytes: 0 })
    expect(existsSync(join(dir, 'one'))).toBe(true)
  })

  it('reclaims an ended ticket\'s scratch in a sweep and keeps a running ticket\'s', async () => {
    const root = tmp()
    const ended = scratch(root, 'ended', [['old', 3_000], ['new', 1_000]])
    const live = scratch(root, 'running', [['old', 3_000], ['new', 1_000]])
    const sizes: Record<string, number> = {
      [ended]: 3000, [join(ended, 'old')]: 2000, [join(ended, 'new')]: 1000,
      [live]: 9000, [join(live, 'old')]: 8000, [join(live, 'new')]: 1000,
    }
    const swept = await sweepWorktrees(root, new Set(['running']), 20, Infinity, async path => sizes[path] ?? 0,
      { live: new Set(['running']), scratchCapBytes: 1000 })
    expect(swept).toMatchObject({ removed: 0, scratchRemoved: 2000, scratchKept: 9000 })
    expect(existsSync(join(ended, 'old')), 'the ended ticket\'s oldest scratch is gone').toBe(false)
    expect(existsSync(join(live, 'old')), 'a running ticket writes there now').toBe(true)
  })
})

describe('the disk floor as one number on every surface', () => {
  const FLOOR = 22 * GB

  it('calls a reading ok, warn under the floor, and error where launches pause', () => {
    expect(diskHealth(40 * GB, FLOOR)).toMatchObject({ state: 'ok', freeGb: 40, floorGb: 22 })
    expect(diskHealth(18 * GB, FLOOR)).toMatchObject({ state: 'warn', freeGb: 18 })
    expect(diskHealth(10 * GB, FLOOR, '2026-11-28T04:00:00.000Z')).toMatchObject({ state: 'error', freeGb: 10 })
    expect(diskHealth(18 * GB, FLOOR)!.detail).toContain('under the 22 GB floor')
    expect(diskHealth(18 * GB, 0), 'no floor configured is no opinion').toBeNull()
    expect(diskHealth(Number.POSITIVE_INFINITY, FLOOR), 'an unreadable filesystem invents no alarm').toBeNull()
  })

  it('carries freeGb in health.json, the file superagent status reads', () => {
    const dir = tmp()
    writeHealth(dir, null, undefined, null, null, diskHealth(18 * GB, FLOOR))
    const health = JSON.parse(readFileSync(join(dir, 'health.json'), 'utf8')) as Record<string, never>
    expect(health.disk).toMatchObject({ state: 'warn', freeGb: 18, floorGb: 22 })
    writeHealth(dir, null)
    expect('disk' in JSON.parse(readFileSync(join(dir, 'health.json'), 'utf8')), 'no reading writes no block').toBe(false)
  })

  it('emits disk.low once per period under the floor, and again as soon as it breaches afresh', () => {
    let now = 1_000_000
    const said: number[] = []
    const emit = diskLowEmitter(900_000, d => said.push(d.freeGb), () => now)
    expect(emit(diskHealth(18 * GB, FLOOR)!)).toBe(true)
    now += 60_000
    expect(emit(diskHealth(17 * GB, FLOOR)!), 'the next beat stays quiet').toBe(false)
    now += 840_000
    expect(emit(diskHealth(16 * GB, FLOOR)!), 'the period is due').toBe(true)
    now += 60_000
    expect(emit(diskHealth(30 * GB, FLOOR)!), 'a healthy reading says nothing').toBe(false)
    now += 60_000
    expect(emit(diskHealth(15 * GB, FLOOR)!), 'a fresh breach speaks at once').toBe(true)
    expect(said).toEqual([18, 16, 15])
  })

  it('reads the scratch cap and the alarm period from the environment', () => {
    const base = { PI_SUPERAGENT_ROLE: 'router', PI_SUPERAGENT_STATE: '/tmp/sa-state' }
    expect(configFrom(base)?.scratchCapGb, 'unset leaves the cap to the default').toBeUndefined()
    expect(configFrom({ ...base, PI_SUPERAGENT_SCRATCH_CAP_GB: '9' })?.scratchCapGb).toBe(9)
    expect(configFrom({ ...base, PI_SUPERAGENT_DISK_LOW_EVERY_MS: '60000' })?.diskLowEveryMs).toBe(60_000)
    expect(configFrom({ ...base, PI_SUPERAGENT_FOLDER_WATCH_MS: '60000' })?.folderWatchMs).toBe(60_000)
    expect(configFrom({ ...base, PI_SUPERAGENT_FOLDER_WARN_EVERY_MS: '900000' })?.folderWarnEveryMs).toBe(900_000)
  })
})

const reading = (entries: Record<string, readonly [bytes: number, free: number]>): Map<string, FolderSample> =>
  new Map(Object.entries(entries).map(([job, [bytes, free]]) => [job, { bytes, free }]))

describe('a running job\'s folder growth against the free-space floor', () => {
  const FLOOR = 22 * GB

  it('names the job whose growth took the box under the floor, with the size it measured', () => {
    const alerts = folderGrowthWarnings(reading({ 'tk-a': [8 * GB, 26 * GB] }), reading({ 'tk-a': [20 * GB, 12 * GB] }), FLOOR)
    expect(alerts).toMatchObject([{ job: 'tk-a', bytes: 20 * GB, grewBytes: 12 * GB, freeGb: 12, floorGb: 22 }])
    expect(alerts[0]!.detail, 'the size a person acts on, and the job it belongs to, are in the line').toContain('tk-a')
    expect(alerts[0]!.detail).toContain('20 GB')
    expect(alerts[0]!.detail).toContain('12 GB free')
  })

  it('says nothing while the box stays above the floor', () => {
    expect(folderGrowthWarnings(reading({ a: [8 * GB, 40 * GB] }), reading({ a: [20 * GB, 30 * GB] }), FLOOR)).toEqual([])
  })

  it('says nothing about a folder that did not grow: that breach is disk.low\'s to say', () => {
    expect(folderGrowthWarnings(reading({ a: [20 * GB, 26 * GB] }), reading({ a: [20 * GB, 12 * GB] }), FLOOR)).toEqual([])
    expect(folderGrowthWarnings(reading({ a: [20 * GB, 26 * GB] }), reading({ a: [18 * GB, 12 * GB] }), FLOOR),
      'a folder that shrank with the box under the floor is not the cause').toEqual([])
  })

  it('says nothing when the growth is smaller than the shortfall, so it is not the growth that did it', () => {
    expect(folderGrowthWarnings(reading({ a: [8 * GB, 22 * GB] }), reading({ a: [9 * GB, 12 * GB] }), FLOOR)).toEqual([])
  })

  it('names the jobs that filled it together, biggest grower first', () => {
    const alerts = folderGrowthWarnings(
      reading({ big: [2 * GB, 22 * GB], small: [2 * GB, 22 * GB] }),
      reading({ big: [8 * GB, 12 * GB], small: [7 * GB, 12 * GB] }), FLOOR)
    expect(alerts.map(a => a.job), '12 GB is under the floor by 10, and the two folders grew 6 and 5 GB').toEqual(['big', 'small'])
  })

  it('names a job that keeps filling a box already deep under the floor', () => {
    // A bar on the shortfall alone goes silent about a steady filler at the moment it does the most damage.
    const alerts = folderGrowthWarnings(reading({ a: [24 * GB, 8 * GB] }), reading({ a: [27 * GB, 6 * GB] }), FLOOR)
    expect(alerts.map(a => a.job)).toEqual(['a'])
  })

  it('has no opinion without a floor, without a previous reading, or on a filesystem it cannot read', () => {
    expect(folderGrowthWarnings(reading({ a: [8 * GB, 12 * GB] }), reading({ a: [20 * GB, 12 * GB] }), 0),
      'no floor configured is no opinion').toEqual([])
    expect(folderGrowthWarnings(new Map(), reading({ a: [20 * GB, 12 * GB] }), FLOOR),
      'a first reading is a baseline, and a router restart re-baselines').toEqual([])
    expect(folderGrowthWarnings(reading({ a: [8 * GB, Number.POSITIVE_INFINITY] }),
      reading({ a: [20 * GB, Number.POSITIVE_INFINITY] }), FLOOR),
      'an unreadable filesystem invents no accusation').toEqual([])
  })

  it('warns once per period per job, speaks again when the period is due, and afresh as soon as the floor clears', () => {
    let now = 1_000_000
    const said: string[] = []
    const warn = folderGrowthWarner(900_000, g => said.push(g.job), () => now)
    const floor = FLOOR
    expect(warn(reading({ a: [8 * GB, 26 * GB] }), floor), 'the first reading is a baseline').toEqual([])
    now += 60_000
    expect(warn(reading({ a: [20 * GB, 12 * GB] }), floor), 'the growth that crossed speaks').toHaveLength(1)
    now += 60_000
    expect(warn(reading({ a: [26 * GB, 9 * GB] }), floor), 'the next pass stays quiet').toEqual([])
    now += 840_000
    expect(warn(reading({ a: [30 * GB, 8 * GB] }), floor), 'the period is due, and it is still growing').toHaveLength(1)
    now += 60_000
    expect(warn(reading({ a: [30 * GB, 40 * GB] }), floor), 'space back above the floor says nothing').toEqual([])
    now += 60_000
    expect(warn(reading({ a: [44 * GB, 11 * GB] }), floor), 'a fresh crossing speaks at once').toHaveLength(1)
    expect(said).toEqual(['a', 'a', 'a'])
  })

  it('throttles each job on its own clock, because the warning lands on that ticket', () => {
    let now = 0
    const said: string[] = []
    const warn = folderGrowthWarner(900_000, g => said.push(g.job), () => now)
    warn(reading({ a: [1 * GB, 26 * GB], b: [1 * GB, 26 * GB] }), FLOOR)
    now += 60_000
    expect(warn(reading({ a: [9 * GB, 14 * GB], b: [8 * GB, 14 * GB] }), FLOOR), 'both grew over the shortfall').toHaveLength(2)
    now += 60_000
    expect(warn(reading({ a: [14 * GB, 10 * GB] }), FLOOR), 'only a grew on this pass, and it is throttled').toEqual([])
    expect(said.sort()).toEqual(['a', 'b'])
  })
})

// agent-inbox#2132: the prose said "delete what you made that is not code before a ready report", a finishing
// worker skipped it, and its 6 GB `.venv` was the byte that tripped disk.low and paused launches fleet-wide.
// The sweep moves to the report boundary: `reported()` runs `clearTicketScratch` before the receipt goes out.
const reportFixture = (deps: { sizeOf?: (dir: string) => Promise<number> } = {}) => {
  const dir = tmp()
  const work = join(dir, 'work')
  const issues: IssueState[] = []
  const posts: Array<{ issue: number; body: string }> = []
  const sizes: Record<string, number> = {}
  const githubApi: GithubApi = {
    issues: async () => [...issues],
    issueState: async () => 'open' as const,
    comments: async () => [] as IssueComment[],
    postComment: async (issue: number, body: string) => { posts.push({ issue, body }) },
    closeIssue: async () => {},
  }
  interface Spy { prompts: string[]; report: ((args: Record<string, unknown>) => unknown) | undefined }
  const workers: Spy[] = []
  const judgePrompts: string[] = []
  const sdk: SdkSurface = {
    createAgentSession: async (options) => {
      const tool = (options.customTools as RegisteredTool[])[0]!
      if (tool.name === 'ticket_decide') {
        return { session: { sessionId: 'judge', prompt: async (t: string) => { judgePrompts.push(t) },
          subscribe: () => () => {}, abort: () => {}, dispose: () => {} } }
      }
      const spy: Spy = { prompts: [], report: args => tool.execute('call-1', args as never) }
      workers.push(spy)
      return { session: { sessionId: `w${workers.length}`, prompt: async (t: string) => { spy.prompts.push(t) },
        subscribe: () => () => {}, abort: () => {}, dispose: () => {} } }
    },
    SessionManager: { inMemory: () => ({}) },
    DefaultResourceLoader: class { constructor(_options: Record<string, unknown>) {} async reload() {} },
    getAgentDir: () => dir,
  }
  const tools = new Map<string, RegisteredTool>()
  const sent: string[] = []
  const pi: PiLike = {
    registerTool: t => { tools.set(t.name, t) },
    sendUserMessage: (text: string) => { sent.push(text) },
    on: () => () => {},
  }
  const config: RouterConfig = {
    dataDir: dir, worktreeRoot: work, self: 'pi-superagent', githubRepo: 'o/r', prepare: 'true',
    bots: new Set(['fleet-answer-loop']), tickMs: 5, judgeSettleGraceMs: 25, scratchCapGb: 4,
    // No disk floor: these tests seed fat (virtual) workspaces, and the pressure pass must not be the one sweeping.
    minFreeGb: 0,
  }
  // Existence-aware so a periodic pass never re-reads a byte the report-boundary sweep already freed.
  const sizeOf = async (path: string): Promise<number> => (existsSync(path) ? sizes[path] ?? 0 : 0)
  const running = createRouterExtension(pi, { config, sdk, githubApi, now: () => new Date().toISOString(),
    ...(deps.sizeOf ? { sizeOf: deps.sizeOf } : { sizeOf }) })
  runningRouter = running
  const open = async () => {
    await running.tick()
    issues.push({ issue: 77, title: 'DO: rotate the keys', body: 'Rotate the staging keys today.', author: 'octocat',
      association: 'OWNER', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
    await running.tick()
    await settle()
    const evalId = /Assess eval (\S+)/.exec(judgePrompts.at(-1) ?? sent.at(-1) ?? '')?.[1]!
    tools.get('ticket_decide')!.execute('d-1', { evalId, kind: 'accept', reason: 'the operator asked',
      title: 'Rotate the keys', scope: 'the staging keys', acknowledgement: 'on it' } as never)
    await running.tick()
  }
  return { dir, work, posts, workers, open, running, sizes }
}
let runningRouter: { stop(): void } | undefined
afterEach(() => { runningRouter?.stop(); runningRouter = undefined })
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 25))

/** A checkout with one commit and an untracked note, a fat `.venv`, and `.tmp` scratch: 5 GB of non-code bytes
 *  over the fixture's 4 GB cap, with the sizes the injected `sizeOf` reads back. */
function seedWorkspaceInto(ws: string, sizes: Record<string, number>): void {
  const checkout = join(ws, 'repo')
  mkdirSync(checkout, { recursive: true })
  spawnSync('git', ['init', '-q', checkout], { encoding: 'utf8' })
  writeFileSync(join(checkout, 'f'), 'x')
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', checkout, 'add', '-A'], { encoding: 'utf8' })
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-C', checkout, 'commit', '-q', '-m', 'work'], { encoding: 'utf8' })
  writeFileSync(join(checkout, 'notes.md'), 'what the agent found, never committed\n')
  mkdirSync(join(checkout, '.venv'), { recursive: true })
  writeFileSync(join(checkout, '.venv', 'torch.so'), 'x')
  mkdirSync(join(ws, WORKER_TMP), { recursive: true })
  writeFileSync(join(ws, WORKER_TMP, '.gitignore'), '*\n')
  writeFileSync(join(ws, WORKER_TMP, 'old.bin'), 'x')
  aged(join(ws, WORKER_TMP, 'old.bin'), 60_000)
  writeFileSync(join(ws, WORKER_TMP, 'new.bin'), 'x')
  sizes[join(ws, WORKER_TMP)] = 5 * GB
  sizes[join(ws, WORKER_TMP, 'old.bin')] = 3 * GB
  sizes[join(ws, WORKER_TMP, 'new.bin')] = 2 * GB
  sizes[join(checkout, '.venv')] = 2 * GB
}

describe('the report-boundary scratch sweep (agent-inbox#2132)', () => {
  it('clearTicketScratch frees a 5 GB .tmp/.venv over a 4 GB cap, oldest scratch first, and never touches the work', async () => {
    const root = tmp()
    const ws = join(root, 'ticket')
    const sizes: Record<string, number> = {}
    seedWorkspaceInto(ws, sizes)
    const took = await clearTicketScratch(ws, 4 * GB, async path => sizes[path] ?? 0)
    expect(took).toEqual({ removed: ['old.bin'], venvs: 1, bytes: 5 * GB })
    expect(existsSync(join(ws, WORKER_TMP, 'old.bin')), 'the oldest scratch goes first').toBe(false)
    expect(existsSync(join(ws, WORKER_TMP, 'new.bin')), 'a worker reads what it wrote last').toBe(true)
    expect(existsSync(join(ws, 'repo', '.venv')), 'a finished run’s venv is rebuilt from the lock file').toBe(false)
    expect(existsSync(join(ws, 'repo', 'notes.md')), 'untracked notes are work').toBe(true)
    expect(existsSync(join(ws, 'repo', 'f')), 'tracked files are never this sweep’s').toBe(true)
    const log = execFileSync('git', ['-C', join(ws, 'repo'), 'log', '--oneline'], { encoding: 'utf8' })
    expect(log.trim().split('\n'), 'commits are untouched').toHaveLength(1)
  })

  it('clearTicketScratch sweeps nothing under the cap, and nothing with the cap switched off', async () => {
    const root = tmp()
    const sizes: Record<string, number> = {}
    const ws = join(root, 'ticket')
    seedWorkspaceInto(ws, sizes)
    sizes[join(ws, WORKER_TMP)] = 1 * GB
    sizes[join(ws, WORKER_TMP, 'old.bin')] = 500 * 1024 ** 2
    sizes[join(ws, WORKER_TMP, 'new.bin')] = 500 * 1024 ** 2
    sizes[join(ws, 'repo', '.venv')] = 0
    expect(await clearTicketScratch(ws, 4 * GB, async path => sizes[path] ?? 0)).toEqual({ removed: [], venvs: 0, bytes: 0 })
    expect(existsSync(join(ws, WORKER_TMP, 'old.bin'))).toBe(true)
    expect(existsSync(join(ws, 'repo', '.venv')), 'under the cap nothing is swept, venv included').toBe(true)
    const off = join(root, 'cap-off')
    seedWorkspaceInto(off, sizes)
    expect(await clearTicketScratch(off, 0, async path => sizes[path] ?? 0), 'a cap of 0 switches the sweep off').toEqual({ removed: [], venvs: 0, bytes: 0 })
    expect(existsSync(join(off, 'repo', '.venv'))).toBe(true)
  })

  it('names the freed GB in the ready receipt, and a clean report says nothing about scratch', () => {
    const swept = receiptText('#2132', 'worker', { state: 'ready', summary: 'the fix is merged', scratchFreedGb: 5 })
    expect(swept).toMatch(/Scratch swept[^\n]*freed 5\.0 GB/)
    expect(receiptText('#2132', 'worker', { state: 'ready', summary: 'the fix is merged' })).not.toMatch(/Scratch swept/)
  })

  it('reporting ready with a 5 GB overage sweeps it at report time: scratch.capped in engine.log, the GB on the thread, the work left alone', async () => {
    const f = reportFixture()
    await f.open()
    expect(f.workers).toHaveLength(1)
    const [id] = readdirSync(f.work)
    const ws = join(f.work, id!)
    seedWorkspaceInto(ws, f.sizes)
    f.workers[0]!.report!({ state: 'ready', summary: 'keys rotated' })
    await settle()
    await f.running.tick()
    expect(readFileSync(join(f.dir, 'engine.log'), 'utf8')).toMatch(/scratch\.capped.*freedMb=5120/)
    expect(f.posts.map(p => p.body).join('\n')).toMatch(/Scratch swept[^\n]*5\.0 GB/)
    expect(existsSync(join(ws, WORKER_TMP, 'old.bin'))).toBe(false)
    expect(existsSync(join(ws, WORKER_TMP, 'new.bin'))).toBe(true)
    expect(existsSync(join(ws, 'repo', '.venv'))).toBe(false)
    expect(existsSync(join(ws, 'repo', 'f')), 'tracked files untouched').toBe(true)
    expect(existsSync(join(ws, 'repo', 'notes.md')), 'untracked notes untouched').toBe(true)
  }, 30_000)

  it('a clean workspace at report time produces no sweep, no log line and no receipt line', async () => {
    const f = reportFixture()
    await f.open()
    const [id] = readdirSync(f.work)
    const ws = join(f.work, id!)
    seedWorkspaceInto(ws, f.sizes)
    f.sizes[join(ws, WORKER_TMP)] = 1 * GB
    f.sizes[join(ws, WORKER_TMP, 'old.bin')] = 500 * 1024 ** 2
    f.sizes[join(ws, WORKER_TMP, 'new.bin')] = 500 * 1024 ** 2
    f.sizes[join(ws, 'repo', '.venv')] = 0
    f.workers[0]!.report!({ state: 'ready', summary: 'keys rotated' })
    await settle()
    await f.running.tick()
    expect(readFileSync(join(f.dir, 'engine.log'), 'utf8')).not.toMatch(/scratch\.capped/)
    expect(f.posts.map(p => p.body).join('\n')).not.toMatch(/Scratch swept/)
    expect(existsSync(join(ws, WORKER_TMP, 'old.bin'))).toBe(true)
    expect(existsSync(join(ws, 'repo', '.venv'))).toBe(true)
  }, 30_000)
})
