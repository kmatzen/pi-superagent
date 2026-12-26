import { readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { startVitest } from 'vitest/node'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CORE = 'test/core-engine.spec.ts'
const SQLITE = 'test/sqlite-engine.spec.ts'
const DOC = 'ADAPTATION.md'
// #2120: both engine specs in the nested run measured ~26s, so the hook needs far more than vitest's 10s default.
const NESTED_RUN_MS = 240_000

function titles(file: string): string[] {
  const source = readFileSync(join(root, file), 'utf8')
  return [...source.matchAll(/^[ \t]*it\(\s*'((?:[^'\\]|\\.)*)'\s*,/gm)].map(match => match[1]!.replace(/\\'/g, "'"))
}

interface Collected { type: string; tasks?: Collected[] }
function countTests(node: Collected): number {
  return (node.tasks ?? []).reduce((sum, child) => sum + (child.type === 'suite' ? countTests(child) : 1), 0)
}

// #2120: the nested run is what turns ADAPTATION.md's stated case counts into a measurement; one fork, these being the suite's two heaviest.
async function collectedFiles(files: string[]): Promise<Map<string, number>> {
  const vitest = await startVitest('test', files, {
    root, run: true, reporters: [], config: join(root, 'vitest.config.ts'),
    fileParallelism: false, pool: 'forks', maxWorkers: 1,
  })
  try {
    const counts = new Map<string, number>()
    for (const file of vitest?.state.getFiles() ?? []) counts.set(relative(root, file.name), countTests(file))
    expect([...counts.keys()].sort(), 'the nested run reported each file it was asked to collect')
      .toEqual([...files].sort())
    return counts
  } finally {
    await vitest?.close()
  }
}

function testsSection(): string {
  const doc = readFileSync(join(root, DOC), 'utf8')
  const section = doc.split('\n## ').find(part => part.startsWith('Tests\n'))
  expect(section, `${DOC} keeps a "## Tests" paragraph stating the case counts, for this spec to enforce`).toBeDefined()
  return `## ${section}`
}

describe('engine suite parity: the SQLite adapter covers every core case (agent-inbox#2120)', () => {
  const core = titles(CORE)
  const sqlite = titles(SQLITE)
  const collected = new Map<string, number>()

  beforeAll(async () => {
    for (const [name, count] of await collectedFiles([CORE, SQLITE])) collected.set(name, count)
  }, NESTED_RUN_MS)

  it('names every core case, so the comparison below compares the whole suite', () => {
    const duplicates = core.filter((title, at) => core.indexOf(title) !== at)
    expect(duplicates, `${CORE} has two cases under one title, which a subset check cannot see through`).toEqual([])
    expect(core, `${CORE}: the parse sees ${core.length} cases and vitest collects ${collected.get(CORE)}, so an
it() title exists that this spec cannot compare — every case is a single-quoted literal on the line that
opens it, and this suite's titles are how the SQLite adapter is matched to them`).toHaveLength(collected.get(CORE)!)
  })

  it('includes every core case by name in the SQLite suite', () => {
    const adapted = new Set(sqlite)
    const missing = core.filter(title => !adapted.has(title))
    expect(missing, `${missing.length} case(s) in ${CORE} have no ${SQLITE} counterpart, so those transitions are
proved on the in-memory store only, never against the store production serves — a persistence bug there
(src/pi/store.ts round-tripping a field, for example) passes the suite today:
${missing.map(title => `  - ${title}`).join('\n')}`).toEqual([])
  })

  it('counts the SQLite suite as vitest collects it, not as the doc remembers it', () => {
    const section = testsSection()
    const docCount = Number(/(\d+) cases vitest collects today/.exec(section)?.[1])
    const docCore = Number(/upstream engine suite: (\d+) cases/.exec(section)?.[1])
    expect(Number.isInteger(docCount) && Number.isInteger(docCore), `${DOC}'s "Tests" paragraph states both case
counts in the form this spec reads: "upstream engine suite: N cases" and "N cases vitest collects today"`)
      .toBe(true)
    expect(docCount, `${DOC} says the SQLite suite runs every core case, so its count cannot be under the
core suite's`).toBeGreaterThanOrEqual(docCore)
    expect(docCount, `${DOC} states ${docCount} SQLite cases, and vitest collects ${collected.get(SQLITE)} — this
paragraph is the runbook's only statement of the adapter's coverage, so it carries no second source of truth`)
      .toBe(collected.get(SQLITE)!)
    expect(docCore, `${DOC} states ${docCore} upstream cases, and vitest collects ${collected.get(CORE)} — the
baseline table above tracks the upstream revision, so this figure moves with it`).toBe(collected.get(CORE)!)
  })
})
