import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'

/**
 * The classes on inbox#1235, pinned. The count the ticket carries is a snapshot of a moving board, so what
 * has to be stable is the decision: given a repository's state and the board's mirror index, one reason wins.
 * The script is a .mjs, so it is loaded by URL — tsc sees `any`, vitest runs it as the shipped file.
 */
type Mod = {
  classify: (a: {
    item: { repo: string; num: number }
    meta: { archived: boolean; has_issues: boolean } | null
    mirroredRepos: Set<string>
    board: Map<string, { open: Set<number>; closed: Set<number> }>
    boardRepo?: string
  }) => string | null
  mirrorTarget: (title: string | null, body: string | null) => string | null
}

let mod: Mod

beforeAll(async () => {
  mod = await import(pathToFileURL(join(import.meta.dirname, '..', 'scripts', 'measure-mirror-untracked.mjs')).href) as Mod
})

const item = { repo: 'acme/widgets', num: 12 }
const readable = { archived: false, has_issues: true }
const empty = new Map<string, { open: Set<number>; closed: Set<number> }>()
const mirrored = new Set(['acme/widgets'])
const entry = (open: number[], closed: number[]) =>
  new Map([['acme/widgets#12', { open: new Set(open), closed: new Set(closed) }]])

const decide = (over: Partial<Parameters<Mod['classify']>[0]> = {}) =>
  mod.classify({ item, meta: readable, mirroredRepos: mirrored, board: empty, ...over })

describe('the reason a mirrored board cannot carry an open item', () => {
  it('is no-read-access when the probe identity gets 404 on the repository', () => {
    expect(decide({ meta: null })).toBe('no-read-access')
  })

  it('is tracked (null) while a board mirror of the item is open', () => {
    expect(decide({ board: entry([901], []) })).toBeNull()
  })

  it('is repo-archived before anything else, because a read-only repository can be neither labelled nor closed', () => {
    expect(decide({ meta: { archived: true, has_issues: true }, mirroredRepos: mirrored, board: entry([], [902]) }))
      .toBe('repo-archived')
  })

  it('is issues-disabled when the repository turned issues off, even with a closed mirror pointing at it', () => {
    expect(decide({ meta: { archived: false, has_issues: false }, board: entry([], [903]) })).toBe('issues-disabled')
  })

  it('is repo-not-mirrored when no board mirror names the repository at all', () => {
    expect(decide({ mirroredRepos: new Set(['acme/other']) })).toBe('repo-not-mirrored')
  })

  it('is board-mirror-closed when the board finished the work and upstream is still open', () => {
    expect(decide({ board: entry([], [904]) })).toBe('board-mirror-closed')
  })

  it('is item-unlabelled when the repository is mirrored and this item carries no mirror', () => {
    expect(decide()).toBe('item-unlabelled')
  })

  it('is on-the-board for the board repository itself, which the mirror does not mirror', () => {
    expect(decide({ item: { repo: 'acme/board', num: 7 }, boardRepo: 'acme/Board' })).toBe('on-the-board')
  })

  it('matches the repository case-insensitively, the way GitHub does', () => {
    expect(decide({ item: { repo: 'ACME/Widgets', num: 12 }, boardRepo: 'acme/other' })).toBe('item-unlabelled')
  })
})

describe('the upstream item a board mirror stands for', () => {
  it('reads the Mirrored-from header, which is the mirror\'s own statement of its target', () => {
    expect(mod.mirrorTarget('[widgets#12] Title', '## Mirrored from Acme/Widgets #12\n\nbody')).toBe('acme/widgets#12')
  })

  it('does not credit a mirror to an item the body merely mentions after the header', () => {
    const body = '## Mirrored from Acme/Widgets #12\n\nBlocking https://github.com/acme/other/issues/99'
    expect(mod.mirrorTarget('[widgets#12] Title', body)).toBe('acme/widgets#12')
  })

  it('falls back to the first upstream link when the header is absent', () => {
    expect(mod.mirrorTarget('Title', 'Upstream https://github.com/acme/widgets/issues/12 has the detail.'))
      .toBe('acme/widgets#12')
  })

  it('names nothing for a board issue that points at no upstream item', () => {
    expect(mod.mirrorTarget('Board housekeeping', 'No upstream here.')).toBeNull()
  })
})
