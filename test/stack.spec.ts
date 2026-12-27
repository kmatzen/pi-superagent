/**
 * The stacked-chain rebase lock and its merge wake (agent-inbox#1315): the pass bar is exclusion, stale
 * recovery inside a named bound, and the wake for the link above a merge — each asserted at the minute the
 * code names, because "eventually" is what left a person to relay a merge by hand.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { workerRole, type WorkerPi } from '../src/pi/worker-role.ts'
import { SqliteRepositories } from '../src/pi/store.ts'
import { LINKS_KEY, LOCKS_KEY, RebaseLocks, REBASE_LOCK_STALE_MS, linksAbove, rebaseLockName, wakeStackAbove, type ChainLink, type RebaseLock, type StackWake } from '../src/pi/stack.ts'
import { lockKey } from '../src/core/index.ts'
import { chainRebaseLockTool } from '../src/pi/stack-tool.ts'

const REPO = 'kmatzen/cubist'
const T0 = '2026-12-02T10:00:00.000Z'
const MIN = 60_000

const dirs: string[] = []
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'sa-stack-')); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

/** A clock the test turns, so "20 minutes" is a fact the test reads, not a wall it waits against. */
function useClock(at = T0) {
  const state = { at: Date.parse(at) }
  return { clock: () => new Date(state.at).toISOString(),
    now: () => state.at,
    advance: (minutes: number) => { state.at += minutes * MIN } }
}

/** The keeper over a Map: the logic, with no database under it. */
function memoryLocks(clock: () => string, warn?: (event: string, fields: Record<string, unknown>) => void) {
  const rows = new Map<string, unknown>()
  const warned: Array<{ event: string; fields: Record<string, unknown> }> = []
  const say = (event: string, fields: Record<string, unknown>): void => { warned.push({ event, fields }); warn?.(event, fields) }
  const store = { kv: { get: <T>(key: string): T | undefined => rows.get(key) as T | undefined,
    set: (key: string, value: unknown) => { rows.set(key, value) }, delete: (key: string) => { rows.delete(key) } } }
  return { locks: new RebaseLocks(store, clock, say), rows, warned }
}

const link62 = { repo: REPO, thread: '#62', holder: '#62 (aaaa)', branch: 'wt/ci-smoke-honesty', pr: 62, basePr: 61 }
const link63 = { repo: REPO, thread: '#63', holder: '#63 (bbbb)', branch: 'wt/report-bar', pr: 63, basePr: 62 }

describe('the chain rebase lock', () => {
  it('refuses the second worker on a chain and names the chain, the holder, and the branch it must not touch', () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    const first = locks.acquire(link62)
    expect(first.granted, 'the first worker takes the chain').toBe(true)

    const second = locks.acquire(link63)
    expect(second.granted, 'the link above it is the same chain').toBe(false)
    expect(second.chain, 'both workers reach the chain by its root, #61').toBe(first.chain)
    expect(second.lock?.holder).toBe('#62 (aaaa)')

    const tool = chainRebaseLockTool(locks, { thread: '#63', holder: '#63 (bbbb)', repo: REPO }, c.now)
    const said = tool.execute('c1', { action: 'acquire', branch: 'wt/report-bar', pr: 63, basePr: 62 }).content[0]!.text
    expect(said).toContain('refused')
    expect(said, 'the chain it cannot rebase').toContain(first.chain)
    expect(said, 'and by whom').toContain('#62 (aaaa)')
    expect(said, 'the branch it must leave alone').toContain('Do not rebase, force-push, or touch wt/report-bar')
    expect(said, 'when the lock is takeable').toContain('10:20 UTC')
    expect(locks.locks[first.chain!]!.holder, 'the refusal moved nothing: the holder is untouched').toBe('#62 (aaaa)')
  })

  it('puts every link of one stack on one chain, by the record each link left', () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    locks.acquire({ repo: REPO, thread: '#61', holder: '#61 (9999)', branch: 'wt/prep', pr: 61 })
    const second = locks.acquire(link62)
    const third = locks.acquire(link63)
    expect(second.chain, 'a worker rebasing #63 collides with the one rebasing #62').toBe(third.chain)
    expect(third.chain, 'the chain is named by its root link').toBe('kmatzen/cubist#61')
    expect(linksAbove(locks.links, { repo: REPO, number: 61 }).map(l => l.thread), 'only the link stacked on #61 sits above it').toEqual(['#62'])
  })

  it('keys a chain by its base branch when the stack names a branch, not a number', () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    const a = locks.acquire({ repo: REPO, thread: '#70', holder: '#70 (a)', branch: 'wt/b', baseBranch: 'wt/ci-smoke-honesty' })
    const b = locks.acquire({ repo: REPO, thread: '#71', holder: '#71 (b)', branch: 'wt/c', baseBranch: 'wt/ci-smoke-honesty' })
    expect(b.chain).toBe(a.chain)
    expect(a.chain).toBe('kmatzen/cubist:wt/ci-smoke-honesty')
    expect(b.granted).toBe(false)
  })

  it('takes a lock left untouched for 20 minutes, and refuses it one minute before', () => {
    const c = useClock()
    const warns: Array<Record<string, unknown>> = []
    const { locks } = memoryLocks(c.clock, event => warns.push({ event }))
    locks.acquire(link62)

    c.advance(REBASE_LOCK_STALE_MS / MIN - 1)
    expect(locks.acquire(link63).granted, `${REBASE_LOCK_STALE_MS / MIN - 1} min of silence is a slow worker, not a dead one`).toBe(false)

    c.advance(1)
    const took = locks.acquire(link63)
    expect(took.granted, 'at the bound the chain is free work again — a stale lock must never strand it').toBe(true)
    expect(took.tookOver).toBe('#62 (aaaa)')
    expect(locks.locks[took.chain]!.tookOver).toEqual({ from: '#62 (aaaa)', at: c.clock() })
    expect(warns, 'the takeover is an event the router logs').toEqual([{ event: 'stack.lock_taken_over' }])
  })

  it('never takes a lock from a holder that keeps speaking, however long the chain has been held', () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    locks.acquire(link62)
    for (const _ of [0, 1, 2]) {
      c.advance(REBASE_LOCK_STALE_MS / MIN - 1)
      expect(locks.renew(link62).granted, 'the holder renews by speaking').toBe(true)
    }
    c.advance(REBASE_LOCK_STALE_MS / MIN - 1)
    expect(locks.acquire(link63).granted, '45 minutes in, the chain is still the living holder\'s').toBe(false)
    expect(locks.locks[locks.chainOf(link63)]!.holder).toBe('#62 (aaaa)')
  })

  it('is given back by its holder, and by nobody else', () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    const chain = locks.acquire(link62).chain
    expect(locks.release({ ...link63, chain: chain! }).released, 'a worker that lost the chain cannot free it').toBe(false)
    expect(locks.release({ ...link62, chain: chain! }).released).toBe(true)
    expect(locks.acquire(link63).granted, 'the next worker starts at once, not at the bound').toBe(true)
  })

  it('refuses across two connections to the router\'s store, which is what two worker processes are', () => {
    const c = useClock()
    const file = join(tmp(), 'tickets.db')
    const router = new RebaseLocks(new SqliteRepositories(file), c.clock)
    const workerA = new RebaseLocks(new SqliteRepositories(file), c.clock)
    const workerB = new RebaseLocks(new SqliteRepositories(file), c.clock)
    expect(router.acquire(link62).granted).toBe(true)
    expect(workerA.acquire(link63).granted, 'a second process reads what the first wrote').toBe(false)
    expect(workerB.acquire(link63).granted, 'and so does a third').toBe(false)
    workerA.release({ ...link62, chain: workerA.chainOf(link62) })
    expect(workerB.acquire(link63).granted, 'the release lands in the store, not in one process').toBe(true)
  })

  it('speaks through the worker\'s tool, and the tool is the refusal the worker reads', () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    const tool = chainRebaseLockTool(locks, { thread: '#62', holder: '#62 (aaaa)', repo: REPO }, c.now)
    expect(tool.execute('c', { action: 'acquire', branch: 'wt/ci-smoke-honesty', pr: 62, basePr: 61 }).content[0]!.text)
      .toContain('lock held: chain kmatzen/cubist#61')
    expect(tool.execute('c', { action: 'renew', branch: 'wt/ci-smoke-honesty', pr: 62, basePr: 61 }).content[0]!.text,
      'a renew of a chain the worker holds moves its own clock').toContain('lock held')

    const other = chainRebaseLockTool(locks, { thread: '#63', holder: '#63 (bbbb)', repo: REPO }, c.now)
    const noRepo = chainRebaseLockTool(locks, { thread: '#63', holder: '#63 (bbbb)' }, c.now)
    expect(other.execute('c', { action: 'renew', branch: 'wt/report-bar', pr: 63, basePr: 62 }).content[0]!.text)
      .toContain('is being rebased by someone else')
    expect(other.execute('c', { action: 'release', branch: 'wt/report-bar', pr: 63, basePr: 62 }).content[0]!.text)
      .toContain('not released')
    expect(tool.execute('c', { action: 'release', branch: 'wt/ci-smoke-honesty', pr: 62, basePr: 61 }).content[0]!.text)
      .toContain('released: chain kmatzen/cubist#61 is free')
    expect(noRepo.execute('c', { action: 'acquire', branch: 'wt/report-bar', pr: 63, basePr: 62 }).isError,
      'a chain lock with no repository named is a question, not a lock').toBe(true)
  })
})

describe('the activity heartbeat on the chain lock (agent-inbox#2128)', () => {
  /** The pi the worker role runs in; the lock keeper under it is the real store, so the test proves the wiring, not a mock. */
  function fakePi() {
    const handlers = new Map<string, Array<(event?: unknown) => unknown>>()
    const tools: Array<{ name: string; execute: (id: string, args: Record<string, unknown>) => { content: { text: string }[] } }> = []
    const pi: WorkerPi = {
      registerTool: tool => { tools.push(tool as never) },
      on: (event, handler) => { handlers.set(event, [...(handlers.get(event) ?? []), handler]) },
      sendUserMessage: () => {},
    }
    const emit = (event: string, payload?: unknown) => (handlers.get(event) ?? []).map(h => h(payload))
    return { pi, tools, emit }
  }

  function workerSession() {
    const dir = tmp()
    const state = tmp()
    const f = fakePi()
    expect(workerRole(f.pi, {
      PI_SUPERAGENT_ROLE: 'worker', PI_SUPERAGENT_WORKER_DIR: dir, PI_SUPERAGENT_STATE: state,
      PI_SUPERAGENT_ISSUE: '62', PI_SUPERAGENT_HOME_REPO: REPO, PI_REPORT_JUDGE: 'off',
    })).toBe(true)
    const tool = f.tools.find(t => t.name === 'chain_rebase_lock')
    expect(tool, 'a worker whose router names a state dir is offered the chain lock').toBeDefined()
    return { dir, state, f, tool: tool! }
  }

  it('keeps a holder that emits tool activity for 40 simulated minutes the holder, and refuses the second worker', () => {
    const { dir, state, f, tool } = workerSession()
    vi.useFakeTimers({ now: Date.parse(T0) })
    try {
      expect(tool.execute('c', { action: 'acquire', branch: 'wt/ci-smoke-honesty', pr: 62, basePr: 61 }).content[0]!.text)
        .toContain('lock held')
      // 5 s is `activity()`'s own cadence; 40 min is the long rebase the prose used to hand to a model's memory.
      for (const _tick of Array.from({ length: 40 * 12 })) {
        vi.advanceTimersByTime(5_000)
        f.emit('tool_execution_start')
      }
      const fresh = new RebaseLocks(new SqliteRepositories(join(state, 'tickets.db')))
      const chain = fresh.chainOf(link63)
      expect(fresh.locks[chain]!.holder, 'at t+40min of tool activity the lock is still the worker\'s').toBe(`#62 (${basename(dir)})`)
      expect(fresh.acquire(link63).granted, 'the second worker rebasing the chain is refused at t+40min').toBe(false)
    } finally { vi.useRealTimers() }
  })

  it('hands the chain to the next worker once the holder\'s activity goes silent for the stale bound', () => {
    const { state, tool } = workerSession()
    vi.useFakeTimers({ now: Date.parse(T0) })
    try {
      expect(tool.execute('c', { action: 'acquire', branch: 'wt/ci-smoke-honesty', pr: 62, basePr: 61 }).content[0]!.text)
        .toContain('lock held')
      vi.advanceTimersByTime(REBASE_LOCK_STALE_MS + 60_000) // 21 quiet minutes, no activity event
      const fresh = new RebaseLocks(new SqliteRepositories(join(state, 'tickets.db')))
      expect(fresh.acquire(link63).granted,
        'the takeover is for a worker that stopped speaking, not one that kept working').toBe(true)
    } finally { vi.useRealTimers() }
  })

  it('names the links this holder is the chain holder on, and none it has lost', () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    locks.acquire(link62)
    expect(locks.heldBy({ repo: REPO, thread: '#62', holder: link62.holder }).map(l => l.chain),
      'the holder\'s own link is the one its heartbeat renews').toEqual([locks.chainOf(link62)])
    expect(locks.heldBy({ repo: REPO, thread: '#62', holder: '#62 (ghost)' }), 'a worker that is not the holder renews nothing').toHaveLength(0)
    expect(locks.heldBy({ repo: REPO, thread: '#63', holder: link63.holder }), 'a worker with no link on the chain renews nothing').toHaveLength(0)
    c.advance(REBASE_LOCK_STALE_MS / MIN + 1)
    expect(locks.acquire(link63).granted).toBe(true)
    expect(locks.heldBy({ repo: REPO, thread: '#62', holder: link62.holder }),
      'the displaced holder\'s heartbeat renews nothing: a chain taken over stays with the taker').toHaveLength(0)
  })

  it('says the takeover is a silence, and no longer sends the new holder to eyeball the old branch', () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    locks.acquire(link62)
    c.advance(REBASE_LOCK_STALE_MS / MIN + 1)
    const tool = chainRebaseLockTool(locks, { thread: '#63', holder: '#63 (bbbb)', repo: REPO }, c.now)
    const said = tool.execute('c', { action: 'acquire', branch: 'wt/report-bar', pr: 63, basePr: 62 }).content[0]!.text
    expect(said, 'the chain is granted as a takeover').toContain('yours now')
    expect(said, 'and it names the worker that went quiet').toContain('#62 (aaaa)')
    expect(said, 'a living worker\'s activity renews its lock, so a 20-minute silence proves the holder died — '
      + 'the new holder is not sent to check their branch for a race the code cannot see').not.toContain('check their branch')
  })
})

describe('the merge wake for the link above', () => {
  /** A link as its worker recorded it. `basePr: null` means the chain's root: it sits on the trunk, not on a link. */
  const recorded = (over: { thread: string; key?: string; repo?: string; branch?: string; pr?: number; basePr?: number | null }): ChainLink => ({
    key: over.key ?? `thread:${over.thread}`, thread: over.thread, repo: over.repo ?? REPO, branch: over.branch ?? `wt/${over.thread}`,
    chain: `${REPO.toLowerCase()}#61`, holder: `${over.thread} (x)`, at: T0, touchedAt: T0,
    ...(over.basePr === null ? {} : { basePr: over.basePr ?? 61 }),
    ...(over.pr ? { pr: over.pr } : {}),
  })

  it('wakes the link above a merged link once, and skips a ticket that has ended', () => {
    const links: Record<string, ChainLink> = {
      above: recorded({ thread: '#62', pr: 62 }),
      // Two of one ticket's links sat on the merged one: one wake, not a storm.
      also: recorded({ thread: '#62', key: 'thread:#62-also', branch: 'wt/other', pr: 64 }),
      ended: recorded({ thread: '#65', pr: 65 }),
      below: recorded({ thread: '#61', key: 'thread:#61', basePr: null, pr: 61 }),
      elsewhere: recorded({ thread: '#70', key: 'thread:#70', repo: 'kmatzen/widget' }),
    }
    const wakes: StackWake[] = []
    const woke = wakeStackAbove(links, { repo: REPO, number: 61 }, {
      live: thread => thread !== '#65',
      wake: wake => wakes.push(wake),
    }, T0)
    expect(wakes).toHaveLength(1)
    expect(woke[0]!.thread).toBe('#62')
    expect(woke[0]!.links.map(l => l.branch).sort()).toEqual(['wt/#62', 'wt/other'])
    expect(linksAbove(links, { repo: REPO, number: 61 }).map(l => l.thread).sort()).toEqual(['#62', '#62', '#65'])
  })

  it('is the lock\'s own bookkeeping too: a merged link gives the chain back', () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    const chain = locks.acquire(link62).chain
    expect(locks.chainOfPull({ repo: REPO, number: 62 })?.thread).toBe('#62')
    locks.releaseForPull({ repo: REPO, number: 62 })
    expect(locks.locks[chain!], 'the landed link holds nothing').toBeUndefined()
    expect(locks.acquire(link63).granted, 'the link above can take the chain the moment its base lands').toBe(true)
  })

  it('keeps the chain\'s records in the router\'s store, where the panel and a restart both read them', () => {
    const c = useClock()
    const file = join(tmp(), 'tickets.db')
    const store = new SqliteRepositories(file)
    new RebaseLocks(store, c.clock).acquire(link62)
    const links = new SqliteRepositories(file).kv.get<Record<string, ChainLink>>(LINKS_KEY)
    expect(links!['pr:kmatzen/cubist#62']!.basePr, 'a restart still knows #62 is stacked on #61').toBe(61)
    store.close()
  })
})

describe('the generation a lock grant carries', () => {
  const toolFor = (locks: RebaseLocks, who: { thread: string; holder: string }, at: () => number) =>
    chainRebaseLockTool(locks, { ...who, repo: REPO }, at)

  it('hands the grant a fence, keeps it across a renew, and moves it when the chain changes hands', () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    const first = locks.acquire(link62)
    expect(first.fence, 'the grant names the generation it stands on').toBe(1)

    c.advance(10)
    expect(locks.renew(link62).fence, 'a renew by the living holder is the same generation').toBe(first.fence)

    c.advance(21)
    const takeover = locks.acquire(link63)
    expect(takeover.granted, 'a lease nobody renewed for 20 minutes is takeable').toBe(true)
    expect(takeover.fence, 'and the chain starts a new generation').toBeGreaterThan(first.fence!)
  })

  it('refuses the generation a takeover displaced, at the minute the worker names as its push', () => {
    const c = useClock()
    const { locks, warned } = memoryLocks(c.clock)
    const mine = locks.acquire(link62)
    c.advance(21)
    const theirs = locks.acquire(link63)

    const checked = locks.check({ ...link62, fence: mine.fence! })
    expect(checked.current, 'the displaced generation does not stand on the chain').toBe(false)
    expect(checked.holder, 'and the answer names who does').toBe(link63.holder)

    const said = toolFor(locks, { thread: '#62', holder: link62.holder }, c.now)
      .execute('c1', { action: 'check', branch: link62.branch, pr: 62, basePr: 61, fence: mine.fence! }).content[0]!.text
    expect(said).toContain('STOP')
    expect(said, 'the push is the step to stop').toContain(`do not push ${link62.branch}`)
    expect(said, 'the new holder, by the words a refusal says back').toContain(link63.holder)
    expect(said, 'whose chain it is now, and since when').toContain('since 10:21 UTC')
    expect(warned.filter(w => w.event === 'stack.check_stale'), 'every stale read is on the log, the tool call included').toHaveLength(2)
  })

  it('refuses it too when the lease ran out and nobody took the chain: an open chain is not a safe push', () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    const mine = locks.acquire(link62)
    c.advance(21)
    const checked = locks.check({ ...link62, fence: mine.fence! })
    expect(checked.current).toBe(false)
    expect(checked.open, 'nobody stands on it, so nothing collides yet').toBe(true)
    const said = toolFor(locks, { thread: '#62', holder: link62.holder }, c.now)
      .execute('c1', { action: 'check', branch: link62.branch, pr: 62, basePr: 61, fence: mine.fence! }).content[0]!.text
    expect(said).toContain('STOP')
    expect(said, 'the rebase is the stale part, not only the lock').toContain('rebase')
  })

  it('says the chain is the caller\'s when its own generation still stands, and reads without renewing', () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    const mine = locks.acquire(link62)
    c.advance(19)
    const said = toolFor(locks, { thread: '#62', holder: link62.holder }, c.now)
      .execute('c1', { action: 'check', branch: link62.branch, pr: 62, basePr: 61, fence: mine.fence! }).content[0]!.text
    expect(said).toContain('lock is yours')
    expect(said, 'and it is the push the check clears').toContain(`Push ${link62.branch}`)
    c.advance(2)
    expect(locks.check({ ...link62, fence: mine.fence! }).current,
      'a check 21 minutes after the grant: the probe renewed nothing').toBe(false)
  })

  it('will not let a dead generation free the chain, which is the case a name cannot tell apart', () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    const mine = locks.acquire(link62)
    c.advance(21)
    // The same ticket started again: the holder's name is the same words, so only the number separates them.
    const again = locks.acquire(link62)
    expect(again.fence, 'the restarted worker takes the floor as a new generation').toBeGreaterThan(mine.fence!)

    const given = locks.release({ ...link62, fence: mine.fence! })
    expect(given.released, 'the worker standing on the old number cannot hand the chain back').toBe(false)
    expect(given.staleFence).toBe(true)
    expect(locks.locks[again.chain]!.holder, 'the chain stays with the generation standing on it').toBe(link62.holder)
    expect(locks.release({ ...link62, fence: again.fence! }).released, 'and the live generation gives it back').toBe(true)
  })

  it('reads a lock a previous deploy granted, which has no number to compare', () => {
    const c = useClock()
    const { locks, rows } = memoryLocks(c.clock)
    const mine = locks.acquire(link62)
    const record = rows.get(LOCKS_KEY) as Record<string, RebaseLock>
    delete record[mine.chain]!.fence
    rows.set(LOCKS_KEY, record)
    const lease = rows.get(lockKey(rebaseLockName(mine.chain))) as { fence?: number }
    delete lease.fence
    rows.set(lockKey(rebaseLockName(mine.chain)), lease)

    expect(locks.check({ ...link62 }).current,
      'a worker from before the fence has no number to pass, so its name stands').toBe(true)
    expect(locks.release({ ...link62, fence: 9 }).released, 'and it is not refused for a number it never got').toBe(true)
  })
})
