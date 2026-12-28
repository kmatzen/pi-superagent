/**
 * The stacked-chain rebase lock and its merge wake (agent-inbox#1315): the pass bar is exclusion, stale
 * recovery inside a named bound, and the wake for the link above a merge — each asserted at the minute the
 * code names, because "eventually" is what left a person to relay a merge by hand.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { SqliteRepositories } from '../src/pi/store.ts'
import { LINKS_KEY, LOCKS_KEY, RebaseLocks, REBASE_LOCK_STALE_MS, linksAbove, rebaseLockName, wakeStackAbove, type ChainLink, type PullRefs, type RebaseLock, type StackWake } from '../src/pi/stack.ts'
import { lockKey } from '../src/core/index.ts'
import { chainRebaseLockTool, minutes } from '../src/pi/stack-tool.ts'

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
  it('refuses the second worker on a chain and names the chain, the holder, and the branch it must not touch', async () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    const first = locks.acquire(link62)
    expect(first.granted, 'the first worker takes the chain').toBe(true)

    const second = locks.acquire(link63)
    expect(second.granted, 'the link above it is the same chain').toBe(false)
    expect(second.chain, 'both workers reach the chain by its root, #61').toBe(first.chain)
    expect(second.lock?.holder).toBe('#62 (aaaa)')

    const tool = chainRebaseLockTool(locks, { thread: '#63', holder: '#63 (bbbb)', repo: REPO }, c.now)
    const said = (await tool.execute('c1', { action: 'acquire', branch: 'wt/report-bar', pr: 63, basePr: 62 })).content[0]!.text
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

  it('speaks through the worker\'s tool, and the tool is the refusal the worker reads', async () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    const tool = chainRebaseLockTool(locks, { thread: '#62', holder: '#62 (aaaa)', repo: REPO }, c.now)
    expect((await tool.execute('c', { action: 'acquire', branch: 'wt/ci-smoke-honesty', pr: 62, basePr: 61 })).content[0]!.text)
      .toContain('lock held: chain kmatzen/cubist#61')
    expect((await tool.execute('c', { action: 'renew', branch: 'wt/ci-smoke-honesty', pr: 62, basePr: 61 })).content[0]!.text,
      'a renew of a chain the worker holds moves its own clock').toContain('lock held')

    const other = chainRebaseLockTool(locks, { thread: '#63', holder: '#63 (bbbb)', repo: REPO }, c.now)
    const noRepo = chainRebaseLockTool(locks, { thread: '#63', holder: '#63 (bbbb)' }, c.now)
    expect((await other.execute('c', { action: 'renew', branch: 'wt/report-bar', pr: 63, basePr: 62 })).content[0]!.text)
      .toContain('is being rebased by someone else')
    expect((await other.execute('c', { action: 'release', branch: 'wt/report-bar', pr: 63, basePr: 62 })).content[0]!.text)
      .toContain('not released')
    expect((await tool.execute('c', { action: 'release', branch: 'wt/ci-smoke-honesty', pr: 62, basePr: 61 })).content[0]!.text)
      .toContain('released: chain kmatzen/cubist#61 is free')
    expect((await noRepo.execute('c', { action: 'acquire', branch: 'wt/report-bar', pr: 63, basePr: 62 })).isError,
      'a chain lock with no repository named is a question, not a lock').toBe(true)
  })

  // agent-inbox#2140: the staleness a worker obeys is REBASE_LOCK_STALE_MS rendered, never a literal that survives the constant changing.
  it('says the staleness bound in its own prose from REBASE_LOCK_STALE_MS, so worker words and lease cannot drift', async () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    const stale = minutes(REBASE_LOCK_STALE_MS)
    const tool = chainRebaseLockTool(locks, { thread: '#62', holder: '#62 (aaaa)', repo: REPO }, c.now)
    expect(tool.description, 'the description renders minutes(REBASE_LOCK_STALE_MS): a changed constant changes the sentence').toContain(`nobody renews for ${stale}`)
    expect(tool.description, 'no "N minutes" literal stands beside the constant the tool enforces').not.toMatch(/\d+ minutes/)
    const said = (await tool.execute('c', { action: 'acquire', branch: 'wt/ci-smoke-honesty', pr: 62, basePr: 61 })).content[0]!.text
    expect(said, 'the grant names the same bound the lease enforces').toContain(`A lock goes stale ${stale} after its last word`)
    expect(said, 'and the grant retells it as no literal').not.toMatch(/\d+ minutes/)
  })

  it('refuses a basePr GitHub disagrees with, names the base it reports, and keys the granted lock from the read', async () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    // GitHub's own facts, the refs the merge gate's reader answers for a pull request: #62 sits on #61's head branch.
    const pullRefs = async (_repo: string, pr: number): Promise<PullRefs> =>
      ({ 61: { baseRef: 'main', headRef: 'wt/prep' },
        62: { baseRef: 'wt/prep', headRef: 'wt/ci-smoke-honesty' },
        99: { baseRef: 'main', headRef: 'wt/something-else' } } as Record<number, PullRefs>)[pr] ?? {}
    // #61's worker takes its chain first, and gives it back when its rebase lands.
    const root = locks.acquire({ repo: REPO, thread: '#61', holder: '#61 (9999)', branch: 'wt/prep', pr: 61 })
    expect(locks.release({ repo: REPO, holder: '#61 (9999)', branch: 'wt/prep', chain: root.chain! }).released).toBe(true)

    const tool = chainRebaseLockTool(locks, { thread: '#62', holder: '#62 (aaaa)', repo: REPO }, c.now, pullRefs)
    // The worker copies the wrong number out of the prose: it says #99.
    const typed = (await tool.execute('c1', { action: 'acquire', branch: 'wt/ci-smoke-honesty', pr: 62, basePr: 99 })).content[0]!.text
    expect(typed, 'the prose number is refused, not granted').toContain('refused')
    expect(typed, 'the refusal corrects with the base GitHub reports').toContain('its base is #61')
    expect(locks.locks[`${REPO.toLowerCase()}#99`], 'the typed number keys no chain').toBeUndefined()

    // The same worker states the base as a branch, and the read disagrees with that claim too.
    const branch = (await tool.execute('c2', { action: 'acquire', branch: 'wt/ci-smoke-honesty', pr: 62, baseBranch: 'main' })).content[0]!.text
    expect(branch).toContain('refused')
    expect(branch, 'the branch claim is corrected to the pull request stacked under it').toContain('its base is #61')

    // Restated with the base GitHub reports, the lock lands on the chain key #61's worker locked.
    const fixed = (await tool.execute('c3', { action: 'acquire', branch: 'wt/ci-smoke-honesty', pr: 62, basePr: 61 })).content[0]!.text
    expect(fixed, 'the corrected statement takes the chain').toContain('lock held')
    expect(locks.links['pr:kmatzen/cubist#62']!.chain, 'the granted lock lands on the chain key #61\'s worker locked, not one keyed #99')
      .toBe(root.chain)
    expect(locks.locks[root.chain!]!.holder).toBe('#62 (aaaa)')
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

  it('refuses the generation a takeover displaced, at the minute the worker names as its push', async () => {
    const c = useClock()
    const { locks, warned } = memoryLocks(c.clock)
    const mine = locks.acquire(link62)
    c.advance(21)
    const theirs = locks.acquire(link63)

    const checked = locks.check({ ...link62, fence: mine.fence! })
    expect(checked.current, 'the displaced generation does not stand on the chain').toBe(false)
    expect(checked.holder, 'and the answer names who does').toBe(link63.holder)

    const said = (await toolFor(locks, { thread: '#62', holder: link62.holder }, c.now)
      .execute('c1', { action: 'check', branch: link62.branch, pr: 62, basePr: 61, fence: mine.fence! })).content[0]!.text
    expect(said).toContain('STOP')
    expect(said, 'the push is the step to stop').toContain(`do not push ${link62.branch}`)
    expect(said, 'the new holder, by the words a refusal says back').toContain(link63.holder)
    expect(said, 'whose chain it is now, and since when').toContain('since 10:21 UTC')
    expect(warned.filter(w => w.event === 'stack.check_stale'), 'every stale read is on the log, the tool call included').toHaveLength(2)
  })

  it('refuses it too when the lease ran out and nobody took the chain: an open chain is not a safe push', async () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    const mine = locks.acquire(link62)
    c.advance(21)
    const checked = locks.check({ ...link62, fence: mine.fence! })
    expect(checked.current).toBe(false)
    expect(checked.open, 'nobody stands on it, so nothing collides yet').toBe(true)
    const said = (await toolFor(locks, { thread: '#62', holder: link62.holder }, c.now)
      .execute('c1', { action: 'check', branch: link62.branch, pr: 62, basePr: 61, fence: mine.fence! })).content[0]!.text
    expect(said).toContain('STOP')
    expect(said, 'the rebase is the stale part, not only the lock').toContain('rebase')
  })

  it('says the chain is the caller\'s when its own generation still stands, and reads without renewing', async () => {
    const c = useClock()
    const { locks } = memoryLocks(c.clock)
    const mine = locks.acquire(link62)
    c.advance(19)
    const said = (await toolFor(locks, { thread: '#62', holder: link62.holder }, c.now)
      .execute('c1', { action: 'check', branch: link62.branch, pr: 62, basePr: 61, fence: mine.fence! })).content[0]!.text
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
