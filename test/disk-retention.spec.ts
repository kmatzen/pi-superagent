import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import {
  capScratch, clearTicketScratch, configFrom, createRouterExtension, diskHealth, diskLowEmitter, folderGrowthWarnings,
  folderGrowthWarner, mergedWorktrees, sweepWorktrees, writeHealth, WORKER_TMP,
  type PiLike, type RegisteredTool,
} from '../src/pi/extension.ts'
import type { FolderSample } from '../src/pi/extension.ts'
import type { RouterConfig, SdkSurface } from '../src/pi/router.ts'
import type { GithubApi, IssueComment, IssueState } from '../src/pi/source-github.ts'
import { SqliteRepositories } from '../src/pi/store.ts'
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

describe('the report-boundary scratch sweep (agent-inbox#2132)', () => {
  // The sweep that replaces the prose at router.ts:289: it runs at the report, over the launch's cap, and sweeps only what git does not keep.
  const seedWorkspace = (ws: string): string => {
    const origin = mkdtempSync(join(tmpdir(), 'sa-report-origin-'))
    dirs.push(origin)
    git(origin, 'init', '-q', '--bare', '.')
    mkdirSync(ws, { recursive: true })
    spawnSync('git', ['clone', '-q', origin, join(ws, 'repo')], { encoding: 'utf8' })
    writeFileSync(join(ws, 'repo', 'f'), 'tracked work\n')
    git(join(ws, 'repo'), 'add', '-A')
    git(join(ws, 'repo'), 'commit', '-q', '-m', 'work')
    return join(ws, 'repo')
  }
  const putScratch = (ws: string, name: string, ageMs: number): string => {
    const dir = join(ws, WORKER_TMP)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, '.gitignore'), '*\n')
    const path = join(dir, name)
    writeFileSync(path, name)
    aged(path, ageMs)
    return path
  }
  const putVenv = (checkout: string, ageMs: number): string => {
    mkdirSync(join(checkout, '.venv'), { recursive: true })
    writeFileSync(join(checkout, '.venv', 'python'), 'rebuilt from the lock file')
    aged(join(checkout, '.venv'), ageMs)
    return join(checkout, '.venv')
  }
  const commits = (dir: string): string[] =>
    spawnSync('git', ['-C', dir, 'log', '--oneline'], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean)

  it('sweeps the over-cap non-code bytes oldest-first and leaves tracked files, commits and the rest alone', async () => {
    const ws = join(tmp(), 'tk')
    const checkout = seedWorkspace(ws)
    putScratch(ws, 'old', 3_000)
    putScratch(ws, 'mid', 2_000)
    putScratch(ws, 'new', 1_000)
    putVenv(checkout, 4_000)
    writeFileSync(join(checkout, 'scratch.dat'), 'untracked build output')
    // 5 GB of non-code bytes over a 4 GB cap: 3 GB of `.tmp`, a 1.5 GB `.venv`, a 0.5 GB untracked file.
    const sizes: Record<string, number> = {
      [join(ws, WORKER_TMP)]: 3 * GB, [join(ws, WORKER_TMP, 'old')]: 2 * GB,
      [join(ws, WORKER_TMP, 'mid')]: 0.75 * GB, [join(ws, WORKER_TMP, 'new')]: 0.25 * GB,
      [join(checkout, '.venv')]: 1.5 * GB, [join(checkout, 'scratch.dat')]: 0.5 * GB,
    }
    const took = await clearTicketScratch(ws, 4 * GB, async path => sizes[path] ?? 0)
    expect(took.bytes, 'the overage is freed, oldest scratch first').toBe(2 * GB)
    expect(took.removed).toEqual(['.tmp/old'])
    expect(existsSync(join(ws, WORKER_TMP, 'old')), 'the oldest scratch is gone').toBe(false)
    expect(existsSync(join(ws, WORKER_TMP, 'mid')), 'the bytes that fit the cap stay').toBe(true)
    expect(existsSync(join(checkout, '.venv')), '.venv goes only when the scratch capping cannot cover the overage').toBe(true)
    expect(existsSync(join(checkout, 'scratch.dat')), 'untracked entries go last, and this one was not needed').toBe(true)
    expect(existsSync(join(ws, WORKER_TMP, '.gitignore')), 'the ignore guard survives').toBe(true)
    expect(readFileSync(join(checkout, 'f'), 'utf8'), 'tracked files are never swept').toBe('tracked work\n')
    expect(commits(checkout), 'commits are never swept').toHaveLength(1)
  })

  it('drops a .venv when the overage is the environment, and keeps every scratch byte that fits', async () => {
    const ws = join(tmp(), 'tk')
    const checkout = seedWorkspace(ws)
    putScratch(ws, 'keep', 1_000)
    putVenv(checkout, 2_000)
    const sizes: Record<string, number> = {
      [join(ws, WORKER_TMP)]: 0.5 * GB, [join(ws, WORKER_TMP, 'keep')]: 0.5 * GB, [join(checkout, '.venv')]: 4.5 * GB,
    }
    const took = await clearTicketScratch(ws, 4 * GB, async path => sizes[path] ?? 0)
    expect(took).toMatchObject({ bytes: 4.5 * GB })
    expect(took.removed).toEqual(['repo/.venv'])
    expect(existsSync(join(checkout, '.venv'))).toBe(false)
    expect(existsSync(join(ws, WORKER_TMP, 'keep')), 'the sweep takes the environment, not the worker\'s recent scratch').toBe(true)
  })

  it('sweeps untracked entries when .tmp and .venv cannot cover the overage, oldest first', async () => {
    const ws = join(tmp(), 'tk')
    const checkout = seedWorkspace(ws)
    writeFileSync(join(checkout, 'a.dat'), 'older output')
    aged(join(checkout, 'a.dat'), 9_000)
    writeFileSync(join(checkout, 'b.dat'), 'newer output')
    aged(join(checkout, 'b.dat'), 1_000)
    const sizes: Record<string, number> = { [join(checkout, 'a.dat')]: 3 * GB, [join(checkout, 'b.dat')]: 2.5 * GB }
    const took = await clearTicketScratch(ws, 4 * GB, async path => sizes[path] ?? 0)
    expect(took.bytes).toBe(3 * GB)
    expect(took.removed).toEqual(['repo/a.dat'])
    expect(existsSync(join(checkout, 'a.dat'))).toBe(false)
    expect(existsSync(join(checkout, 'b.dat')), 'the newest output is the one a worker reads again').toBe(true)
    expect(commits(checkout)).toHaveLength(1)
  })

  it('a workspace under the cap produces no sweep: nothing measured over, nothing removed, nothing said', async () => {
    const ws = join(tmp(), 'tk')
    const checkout = seedWorkspace(ws)
    putScratch(ws, 'one', 1_000)
    putVenv(checkout, 2_000)
    const sizes: Record<string, number> = {
      [join(ws, WORKER_TMP)]: 1 * GB, [join(ws, WORKER_TMP, 'one')]: 1 * GB, [join(checkout, '.venv')]: 2 * GB,
    }
    expect(await clearTicketScratch(ws, 4 * GB, async path => sizes[path] ?? 0)).toEqual({ removed: [], bytes: 0 })
    expect(existsSync(join(ws, WORKER_TMP, 'one'))).toBe(true)
    expect(existsSync(join(checkout, '.venv'))).toBe(true)
  })

  it('a missing workspace, a zero cap, and a git that cannot answer are all no-ops, never an error', async () => {
    const root = tmp()
    expect(await clearTicketScratch(join(root, 'never-created'), 4 * GB, async () => 9 * GB)).toEqual({ removed: [], bytes: 0 })
    const ws = join(root, 'tk')
    const checkout = seedWorkspace(ws)
    putScratch(ws, 'one', 1_000)
    const big = async () => 9 * GB
    expect((await clearTicketScratch(ws, 0, big)).bytes, 'a zero cap switches the sweep off').toBe(0)
    expect(existsSync(join(ws, WORKER_TMP, 'one'))).toBe(true)
    expect(commits(checkout)).toHaveLength(1)
  })
})

describe('the sweep a ready report triggers (agent-inbox#2132)', () => {
  // The ask's own numbers, through the real router: 5 GB of scratch over a 4 GB cap, judged at report time.
  const settle = () => new Promise<void>(resolve => setTimeout(resolve, 15))
  const until = async (ok: () => boolean, ms = 8000) => {
    for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 25))
  }
  const liveRouters: Array<{ stop(): void }> = []
  afterEach(() => { for (const r of liveRouters.splice(0)) r.stop() })

  interface Spy { prompts: string[]; report?: (args: Record<string, unknown>) => unknown }
  function reportFixture(scratchCapGb: number, sizes: Record<string, number>) {
    const dir = tmp()
    const feed: { issues: IssueState[]; comments: IssueComment[]; posts: Array<{ issue: number; body: string }> }
      = { issues: [], comments: [], posts: [] }
    const api: GithubApi = {
      issues: async () => [...feed.issues],
      issueState: async () => 'open',
      comments: async () => [...feed.comments],
      postComment: async (issue, body) => { feed.posts.push({ issue, body }) },
      closeIssue: async () => {},
      createIssue: async () => 999,
    }
    const config: RouterConfig = {
      dataDir: dir, worktreeRoot: join(dir, 'work'), self: 'pi-superagent', githubRepo: 'o/r', prepare: 'true',
      bots: new Set(), tickMs: 5, minFreeGb: 0, maxConcurrent: 1, scratchCapGb,
    }
    const workers: Spy[] = []
    const judge: Spy = { prompts: [] }
    const sdk: SdkSurface = {
      createAgentSession: async (options) => {
        const tool = (options.customTools as RegisteredTool[])[0]!
        if (tool.name === 'ticket_decide') {
          judge.report = args => tool.execute('judge-1', args as never)
          return { session: { sessionId: 'judge', prompt: async (t: string) => { judge.prompts.push(t) },
            subscribe: () => () => {}, abort: () => {}, dispose: () => {} } }
        }
        const spy: Spy = { prompts: [], report: args => tool.execute('call-1', args as never) }
        workers.push(spy)
        return { session: { sessionId: `w${workers.length}`, prompt: async (t: string) => { spy.prompts.push(t) },
          subscribe: () => () => {}, abort: () => {}, dispose: () => {} } }
      },
      SessionManager: { inMemory: () => ({}) },
      DefaultResourceLoader: class { async reload() {} },
      getAgentDir: () => dir,
    }
    const pi: FakePi = { tools: new Map(), registerTool: t => { pi.tools.set(t.name, t) }, sendUserMessage: () => {}, on: () => () => {} }
    const running = createRouterExtension(pi, {
      config, sdk, githubApi: api, now: () => new Date().toISOString(),
      scopesWork: () => false, capWorkerGroup: () => true, sizeOf: async path => sizes[path] ?? 4096,
    })
    liveRouters.push(running)
    const accept = () => {
      const evalId = /Assess eval (\S+)/.exec(judge.prompts.at(-1) ?? '')?.[1]
      if (!evalId) return false
      judge.report!({ evalId, kind: 'accept', reason: 'the operator asked', title: 'Ship it', scope: 'the named change', acknowledgement: 'on it' })
      return true
    }
    const ticketId = (n: string) => {
      const store = new SqliteRepositories(join(dir, 'tickets.db'))
      try { return store.tickets.open().find(t => t.channels.some(c => c.thread === `#${n}`))?.id }
      finally { store.close() }
    }
    return { dir, feed, api, config, workers, running, accept, ticketId,
      addComment: (n: string, author: string, body: string, at = '2026-12-20T09:00:00Z') => {
        if (!feed.issues.some(i => String(i.issue) === n)) feed.issues.push({
          issue: Number(n), title: 'DO: the thing', author: 'pi-superagent', association: 'OWNER',
          createdAt: '2026-12-19T09:00:00Z', updatedAt: at })
        feed.comments.push({ issue: Number(n), author, association: 'OWNER', at, body })
      },
      receipts: (n: string) => feed.posts.filter(p => String(p.issue) === n).map(p => p.body).join('\n'),
      trail: () => readFileSync(join(dir, 'engine.log'), 'utf8'),
    }
  }

  async function workerOn(f: ReturnType<typeof reportFixture>, issue: string, seed: (ws: string) => void) {
    f.addComment(issue, 'octocat', 'the only ask')
    await f.running.tick()
    await settle()
    expect(f.accept()).toBe(true)
    await until(() => f.workers.length === 1)
    const ws = join(f.config.worktreeRoot, f.ticketId(issue)!)
    seed(ws)
    return ws
  }

  it('a ready report over the cap logs scratch.capped, frees the overage, states the GB, and keeps the work', async () => {
    const sizes: Record<string, number> = {}
    const f = reportFixture(4, sizes)
    const ws = await workerOn(f, '111', dir => {
      const origin = mkdtempSync(join(tmpdir(), 'sa-report-origin-'))
      dirs.push(origin)
      git(origin, 'init', '-q', '--bare', '.')
      mkdirSync(dir, { recursive: true })
      spawnSync('git', ['clone', '-q', origin, join(dir, 'repo')], { encoding: 'utf8' })
      writeFileSync(join(dir, 'repo', 'f'), 'tracked work\n')
      git(join(dir, 'repo'), 'add', '-A')
      git(join(dir, 'repo'), 'commit', '-q', '-m', 'work')
      mkdirSync(join(dir, WORKER_TMP), { recursive: true })
      writeFileSync(join(dir, WORKER_TMP, '.gitignore'), '*\n')
      writeFileSync(join(dir, WORKER_TMP, 'old'), 'old bytes')
      writeFileSync(join(dir, WORKER_TMP, 'new'), 'new bytes')
      aged(join(dir, WORKER_TMP, 'old'), 3_000)
      aged(join(dir, WORKER_TMP, 'new'), 1_000)
      mkdirSync(join(dir, 'repo', '.venv'), { recursive: true })
      writeFileSync(join(dir, 'repo', '.venv', 'python'), 'env')
    })
    // 5 GB of `.tmp`/`.venv` over the fixture's 4 GB cap, read as the sweep reads the workspace.
    Object.assign(sizes, {
      [join(ws, WORKER_TMP)]: 3 * GB, [join(ws, WORKER_TMP, 'old')]: 2 * GB,
      [join(ws, WORKER_TMP, 'new')]: 1 * GB, [join(ws, 'repo', '.venv')]: 1.5 * GB,
    })
    await f.workers[0]!.report!({ state: 'ready', summary: 'the change is in review' })
    await until(() => f.receipts('111').includes('Scratch cleared'))
    const receipt = f.receipts('111')
    expect(receipt).toContain('Scratch cleared')
    expect(receipt, 'the receipt states the freed GB, the number a person reads').toMatch(/2 GB/)
    expect(f.trail()).toMatch(/scratch\.capped/)
    expect(existsSync(join(ws, WORKER_TMP, 'old')), 'the overage is freed at report time').toBe(false)
    expect(existsSync(join(ws, WORKER_TMP, 'new')), 'the scratch that fits the cap stays').toBe(true)
    expect(existsSync(join(ws, 'repo', '.venv'))).toBe(true)
    expect(readFileSync(join(ws, 'repo', 'f'), 'utf8')).toBe('tracked work\n')
    expect(spawnSync('git', ['-C', join(ws, 'repo'), 'log', '--oneline'], { encoding: 'utf8' }).stdout.trim().split('\n')).toHaveLength(1)
  }, 30_000)

  it('a ready report on a clean workspace produces no sweep and the receipt says nothing about scratch', async () => {
    const sizes: Record<string, number> = {}
    const f = reportFixture(4, sizes)
    const ws = await workerOn(f, '222', dir => {
      mkdirSync(join(dir, WORKER_TMP), { recursive: true })
      writeFileSync(join(dir, WORKER_TMP, '.gitignore'), '*\n')
      writeFileSync(join(dir, WORKER_TMP, 'one'), 'small scratch')
      mkdirSync(join(dir, 'repo', '.venv'), { recursive: true })
      writeFileSync(join(dir, 'repo', '.venv', 'python'), 'env')
    })
    Object.assign(sizes, { [join(ws, WORKER_TMP)]: 1 * GB, [join(ws, WORKER_TMP, 'one')]: 1 * GB, [join(ws, 'repo', '.venv')]: 2 * GB })
    await f.workers[0]!.report!({ state: 'ready', summary: 'shipped, nothing left behind' })
    await until(() => f.receipts('222').includes('Ready:'))
    expect(f.receipts('222'), 'no overage, no sweep, no scratch line').not.toContain('Scratch cleared')
    expect(f.trail(), 'a clean dir logs no scratch.capped').not.toMatch(/scratch\.capped/)
    expect(existsSync(join(ws, WORKER_TMP, 'one'))).toBe(true)
    expect(existsSync(join(ws, 'repo', '.venv'))).toBe(true)
  }, 30_000)
})

interface FakePi extends PiLike { tools: Map<string, RegisteredTool> }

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
