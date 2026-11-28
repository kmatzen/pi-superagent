import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  capScratch, configFrom, diskHealth, diskLowEmitter, mergedWorktrees, sweepWorktrees, writeHealth, WORKER_TMP,
} from '../src/pi/extension.ts'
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
  })
})
