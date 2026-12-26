import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * A `src/core/intake.ts:80` citation in a design doc is a promise to the next reader: open that file, land on that
 * line, and the thing the sentence named is there. Nothing kept that promise. Measured on main 2026-12-26, 15 of
 * the 52 `src/...:N` citations in `docs/*.md` pointed at a line that does not name what the sentence said — the
 * file had grown and the citation had not. `docs/design-capacity-liveness.md:326` sent a reader to `intake.ts:80`
 * for `SWEEP_REARM_BOUND`, which by then lived at `:93`; the drift is worst in `src/pi/extension.ts`, whose docs
 * still quote the ~2000-line file it was when they were written.
 *
 * So the citations get a check that reads them: a named identifier sits within `WINDOW` lines of the line it
 * cites, and a "nothing in the code implements it" claim names symbols that are really absent. Each failure
 * prints one line, `docs/x.md:326 -> src/core/intake.ts:80 does not name SWEEP_REARM_BOUND, found at :93`. Scope
 * is `docs/*.md` plus `ADAPTATION.md`; `docs/release-notes/` is dated speech about its own day, so it promises
 * nothing about today's lines.
 */
const ROOT = join(import.meta.dirname, '..')
const WINDOW = 5
const CITATION = /\bsrc\/[A-Za-z0-9_./-]+?\.ts:(\d+)(?:-(\d+))?\b/g
const UNIMPLEMENTED = /nothing in the code implements/i
const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/
const PROPER_NOUN = /^(GitHub|GitLab|JavaScript|TypeScript|SQLite|Markdown|Vitest|Node|Docker|Linux|macOS|Windows|Apache)$/i
const EXTENSION = /\.(ts|tsx|js|mjs|cjs|json|md|tla|sql|env|sh|py)\b/i

const docsAtRoot = (): string[] => [
  ...readdirSync(join(ROOT, 'docs'), { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => `docs/${e.name}`),
  'ADAPTATION.md',
].sort()

type Doc = { name: string, text: string }
type Unit = { start: number, text: string }
type World = { docs: Doc[], srcFiles: string[], read: (rel: string) => string | null }

const realWorld = (): World => ({
  docs: docsAtRoot().map((name) => ({ name, text: readFileSync(join(ROOT, name), 'utf8') })),
  srcFiles: (() => {
    const out: string[] = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
        const rel = `${dir}/${entry.name}`
        if (entry.isDirectory()) walk(rel)
        else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(rel)
      }
    }
    walk('src')
    return out.sort()
  })(),
  read: (rel) => (existsSync(join(ROOT, rel)) ? readFileSync(join(ROOT, rel), 'utf8') : null),
})

const lineAt = (text: string, index: number): number => text.slice(0, index).split('\n').length

/** The prose unit a reader reads as one thought: a bullet, numbered item, table row or heading, wrapped lines joined. */
const blocksOf = (text: string): Unit[] => {
  const structural = /^(\||[-*]\s|\d+\.\s|#{1,6}\s)/
  const merged: (Unit & { end: number })[] = []
  let pos = 0
  for (const line of text.split('\n')) {
    const start = pos
    pos += line.length + 1
    const end = pos - 1
    if (!line.trim()) continue
    const prev = merged[merged.length - 1]
    if (!structural.test(line.trim()) && prev && prev.end + 1 === start) {
      prev.text += `\n${line}`
      prev.end = end
    } else merged.push({ start, end, text: line })
  }
  return merged
}

const sentencesOf = (block: Unit): Unit[] => {
  const out: Unit[] = []
  let start = 0
  const re = /(?<=[.!?])(?:\n| )+(?=[A-Z`"'(*]|\d+\.\s)/g
  for (const m of block.text.matchAll(re)) {
    out.push({ start: block.start + start, text: block.text.slice(start, m.index) })
    start = (m.index ?? 0) + m[0].length
  }
  out.push({ start: block.start + start, text: block.text.slice(start) })
  return out
}

const sentences = (text: string): Unit[] => blocksOf(text).flatMap(sentencesOf)

const unitAt = (units: Unit[], index: number): string =>
  units.find((u) => index >= u.start && index < u.start + u.text.length + 1)?.text ?? ''

/**
 * The symbols a unit names, ranked: tier 1 `SCREAMING_CAPS` / `camelCase` / `PascalCase`, tier 2 a word in a code
 * span (`skipped`, `rearm`). The citation's own path fragments are dropped, so they cannot satisfy the check.
 */
const namedSymbols = (unit: string, citation: string): { name: string, tier: 1 | 2 }[] => {
  const drop = new Set(citation.split(/[/:.]/).filter(Boolean).concat('ts'))
  const found = new Map<string, 1 | 2>()
  const add = (name: string, tier: 1 | 2) => {
    if (name.length < 3 || drop.has(name) || !IDENT.test(name)) return
    const seen = found.get(name)
    if (seen === undefined || tier < seen) found.set(name, tier)
  }
  for (const span of unit.matchAll(/`([^`]+)`/gs)) {
    const body = span[1] ?? ''
    const withoutPaths = body.replace(/\b[\w./-]*\.(?:ts|tsx|js|mjs|cjs|json|md|tla|sql|env|sh|py)\b/g, ' ')
    for (const t of withoutPaths.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) add(t[0], 2)
    const head = body.trim()
    if (IDENT.test(head) && !EXTENSION.test(head)) add(head, 2)
  }
  for (const m of unit.matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) add(m[0], 1)
  for (const m of unit.matchAll(/\b[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*\b/g)) add(m[0], 1)
  for (const m of unit.matchAll(/\b[A-Z][a-z]+[A-Z][A-Za-z0-9]*\b/g)) if (!PROPER_NOUN.test(m[0])) add(m[0], 1)
  return [...found].map(([name, tier]) => ({ name, tier }))
}

const escaped = (name: string) => name.replaceAll('$', String.raw`\$`)

const best = (symbols: { name: string, tier: 1 | 2 }[]) =>
  [...symbols].sort((a, b) => a.tier - b.tier || b.name.length - a.name.length)[0]?.name

const declarationLine = (lines: string[], symbol: string): number => {
  const patterns = [
    new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:const|let|var|function\\*?|class|interface|type|enum)\\s+${symbol}\\b`),
    new RegExp(`^\\s*(?:public\\s+|private\\s+|readonly\\s+)*${symbol}\\s*[(<]`),
    new RegExp(`^\\s*${symbol}\\s*[?:]`),
  ]
  for (const re of patterns) {
    const at = lines.findIndex((l) => re.test(l))
    if (at >= 0) return at + 1
  }
  const hit = lines.findIndex((l) => l.includes(symbol))
  return hit >= 0 ? hit + 1 : 0
}

const citedFile = (citation: string): string => citation.replace(/:\d+(?:-\d+)?$/, '')
const shownLine = (citation: string): string => citation.replace(/:(\d+)-\1$/, ':$1')

/**
 * One diagnostic per citation whose line does not name a symbol its unit names; a unit naming none promises nothing.
 */
const citationProblems = (world: World): string[] => {
  const out: string[] = []
  for (const doc of world.docs) {
    const units = sentences(doc.text)
    for (const m of doc.text.matchAll(CITATION)) {
      const idx = m.index ?? 0
      const where = `${doc.name}:${lineAt(doc.text, idx)}`
      const rel = citedFile(m[0])
      const file = world.read(rel)
      if (file === null) {
        out.push(`${where} -> ${shownLine(m[0])} is not a file in this tree`)
        continue
      }
      const lines = file.split('\n')
      const from = Number(m[1])
      const to = Number(m[2] ?? m[1])
      if (from > lines.length) {
        out.push(`${where} -> ${shownLine(m[0])} is past the end of a ${lines.length}-line file`)
        continue
      }
      const symbols = namedSymbols(unitAt(units, idx), m[0])
      if (symbols.length === 0) continue
      const window = lines.slice(Math.max(0, from - 1 - WINDOW), Math.min(lines.length, to + WINDOW))
      const namesTheWindow = (name: string) => window.some((l) => new RegExp(String.raw`\b${escaped(name)}\b`).test(l))
      if (symbols.some((x) => namesTheWindow(x.name))) continue
      const named = best(symbols) ?? symbols[0]?.name ?? ''
      const at = declarationLine(lines, named)
      const found = at > 0 ? `found at :${at}` : 'found nowhere in the file'
      out.push(`${where} -> ${rel}:${from} does not name ${named}, ${found}`)
    }
  }
  return out
}

const hitsUnderSrc = (world: World, symbol: string): string | undefined => {
  const re = new RegExp(`\\b${symbol.replace(/\$/g, '\\$')}\\b`)
  for (const rel of world.srcFiles) {
    const text = world.read(rel)
    if (text === null) continue
    const at = text.split('\n').findIndex((l) => re.test(l))
    if (at >= 0) return `${rel}:${at + 1}`
  }
  return undefined
}

const sectionOf = (text: string, from: number): string => {
  const lines = text.split('\n')
  let offset = 0
  let level = 2
  const offsets: { start: number, text: string }[] = []
  for (const line of lines) {
    offsets.push({ start: offset, text: line })
    offset += line.length + 1
  }
  for (const l of offsets) {
    if (l.start > from) break
    const m = /^(#{1,6})\s/.exec(l.text)
    if (m) level = (m[1] ?? '').length
  }
  const end = offsets.find((l) => l.start > from && new RegExp(`^#{1,${level}}\\s`).test(l.text))
  return text.slice(from, end ? end.start : text.length)
}

/**
 * One diagnostic per "nothing in the code implements it" claim the code contradicts. A stale handoff is a stranger
 * building the same policy twice, so a section that promises an unimplemented policy may not name a shipped symbol.
 * The scope is the section, not the sentence: the claim is about the policies the section lists, and the symbols it
 * lists in code spans are those policies' vocabulary. Prose-to-name inference is deliberately absent: measured on
 * the flagged section, every word it shares with a name in `src/` ("worker", "report", "count", "reason") matched a
 * symbol, 30 of 36 lines noise, which reads worse than the stale handoff it hunts.
 */
const claimProblems = (world: World): string[] => {
  const out: string[] = []
  for (const doc of world.docs) {
    for (const m of doc.text.matchAll(new RegExp(UNIMPLEMENTED.source, 'gi'))) {
      const where = `${doc.name}:${lineAt(doc.text, m.index ?? 0)}`
      const named = new Map<string, string>()
      for (const s of namedSymbols(sectionOf(doc.text, m.index ?? 0), '')) {
        if (s.tier !== 1 || named.has(s.name)) continue
        const at = hitsUnderSrc(world, s.name)
        if (at) named.set(s.name, at)
      }
      for (const [name, at] of named) out.push(`${where} claims "nothing in the code implements" it, and ${name} exists at ${at}`)
    }
  }
  return out
}

const fixtureWorld = (docs: Record<string, string>, src: Record<string, string>): World => ({
  docs: Object.entries(docs).map(([name, text]) => ({ name, text })),
  srcFiles: Object.keys(src).sort(),
  read: (rel) => src[rel] ?? docs[rel] ?? null,
})

const SAMPLE_LINES = [
  'export const MAX_SELF_NUDGES = 2',
  'export const REGRANT_CAP = 2',
  ...Array.from({ length: 17 }, (_, i) => `const filler${i} = ${i}`),
  'export function mandateWithdrawn(ticket: { ended?: unknown }): boolean { return !!ticket.ended }',
]
const SAMPLE_SRC = SAMPLE_LINES.join('\n')
const SAMPLE_LINES_TOTAL = SAMPLE_LINES.length

describe('docs cite the code that exists', () => {
  it('prints one line per citation that does not name the symbol its sentence names', () => {
    const problems = citationProblems(fixtureWorld(
      { 'docs/a.md': 'The bound is `REGRANT_CAP` (`src/sample.ts:12`).\n' },
      { 'src/sample.ts': SAMPLE_SRC },
    ))
    expect(problems, `the cap sits on line 2 and the window is ±${WINDOW}, so :12 is stale and must say so`).toEqual([
      'docs/a.md:1 -> src/sample.ts:12 does not name REGRANT_CAP, found at :2',
    ])
  })

  it('accepts a citation inside the window, a range that spans the symbol, and a sentence that names none', () => {
    const world = fixtureWorld({
      'docs/a.md': 'The cap is `REGRANT_CAP` (`src/sample.ts:2`).\n\n'
        + 'The predicate is `mandateWithdrawn` (`src/sample.ts:16-19`).\n\n'
        + '| Rule | Where |\n| --- | --- |\n| A rule | `src/sample.ts:19` |\n',
    }, { 'src/sample.ts': SAMPLE_SRC })
    expect(citationProblems(world)).toEqual([])
  })

  it('names a missing file and a line past the end, because both send a reader nowhere', () => {
    const world = fixtureWorld({ 'docs/a.md': 'See `src/gone.ts:10` and `src/sample.ts:900`.\n' }, { 'src/sample.ts': SAMPLE_SRC })
    expect(citationProblems(world)).toEqual([
      'docs/a.md:1 -> src/gone.ts:10 is not a file in this tree',
      `docs/a.md:1 -> src/sample.ts:900 is past the end of a ${SAMPLE_LINES_TOTAL}-line file`,
    ])
  })

  it('fails a "nothing in the code implements" claim whose section names a symbol that ships', () => {
    const problems = claimProblems(fixtureWorld(
      { 'docs/a.md': '## Approved, not implemented\n\nNothing in the code implements it yet.\n\nThe cap is `REGRANT_CAP`, two per day.\n' },
      { 'src/sample.ts': SAMPLE_SRC },
    ))
    expect(problems, 'the section names the cap, and the cap is in src/').toEqual([
      'docs/a.md:3 claims "nothing in the code implements" it, and REGRANT_CAP exists at src/sample.ts:2',
    ])
  })

  it('passes a claim about a symbol the tree does not have, and reads the section, not the sentence', () => {
    const world = fixtureWorld(
      { 'docs/a.md': '## Approved, not implemented\n\nNothing in the code implements it yet.\n\nThe plan needs `planTheUnshippedThing`.\n\n## Shipped\n\n`REGRANT_CAP` lives here.\n' },
      { 'src/sample.ts': SAMPLE_SRC },
    )
    expect(claimProblems(world), 'the next section is not the claim about the missing one').toEqual([])
  })

  it('reads the section for the claim, so every policy it lists must really be missing', () => {
    const world = fixtureWorld(
      { 'docs/a.md': '## Approved, not implemented\n\nNothing in the code implements them yet.\n\n1. The nudge is `MAX_SELF_NUDGES`.\n2. The re-grant cap is `REGRANT_CAP`.\n' },
      { 'src/sample.ts': SAMPLE_SRC },
    )
    expect(claimProblems(world), 'the claim sits three lines above the shipped names, and both print').toEqual([
      'docs/a.md:3 claims "nothing in the code implements" it, and MAX_SELF_NUDGES exists at src/sample.ts:1',
      'docs/a.md:3 claims "nothing in the code implements" it, and REGRANT_CAP exists at src/sample.ts:2',
    ])
  })

  it('reads the whole tree: every citation in docs/*.md and ADAPTATION.md resolves', () => {
    const world = realWorld()
    expect(world.docs.map((d) => d.name)).toContain('ADAPTATION.md')
    const parsed = world.docs.reduce((n, d) => n + [...d.text.matchAll(CITATION)].length, 0)
    expect(parsed, 'a regex that stops matching would make this test green for nothing').toBeGreaterThan(40)
    expect(citationProblems(world), 'one line per stale citation, so the doc edit is mechanical').toEqual([])
  })

  it('reads the whole tree: no doc claims a policy is unimplemented that src/ has shipped', () => {
    expect(claimProblems(realWorld())).toEqual([])
  })
})
