import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/** Docs prose about formal proof must equal formal/last-run.json and the cfg set (agent-inbox#2038). */
const ROOT = join(import.meta.dirname, '..')
const FORMAL = join(ROOT, 'formal')
const DOC = join(FORMAL, 'last-run.json')
const DOC_REL = 'formal/last-run.json'
const VERIF = join(ROOT, 'docs', 'formal-verification.md')
const VERIF_REL = 'docs/formal-verification.md'
const README = join(FORMAL, 'README.md')
const README_REL = 'formal/README.md'

type Receipt = { cfg: string; module: string; states: number | null; distinct: number | null; verdict: string; ts: string }

const modOf = (src: string) => src.match(/^\\\* SPEC ([A-Za-z_][A-Za-z0-9_]*)[ \t]*$/m)?.[1] ?? null
const expectOf = (src: string) => src.match(/^\\\* EXPECT "(.*)"[ \t]*$/m)?.[1] ?? null

type Declared = { cfg: string; file: string; module: string; expect: string | null }
const declaredCfgs = (): Declared[] =>
  readdirSync(FORMAL)
    .filter((f) => f.endsWith('.cfg'))
    .sort()
    .map((f) => {
      const src = readFileSync(join(FORMAL, f), 'utf8')
      const cfg = f.slice(0, -'.cfg'.length)
      return { cfg, file: f, module: modOf(src) ?? cfg, expect: expectOf(src) }
    })

const modules = () =>
  [...new Set(readdirSync(FORMAL).filter((f) => f.endsWith('.tla')).map((f) => f.slice(0, -'.tla'.length)))]

const receipt = (): Receipt[] => JSON.parse(readFileSync(DOC, 'utf8')) as Receipt[]

type Row = { line: number; cells: string[]; text: string }
const tableFor = (file: string, headerWord: RegExp): { header: string[]; rows: Row[] } => {
  const lines = readFileSync(file, 'utf8').split('\n')
  const rows: Row[] = []
  let header: string[] | null = null
  let captured: string[] | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!/^\s*\|/.test(line)) { header = null; continue }
    const cells = line.split('|').slice(1, -1).map((c) => c.trim())
    if (header === null) {
      if (cells.some((c) => headerWord.test(c))) header = cells
      continue
    }
    if (/^[\s|:-]+$/.test(line)) continue
    captured = captured ?? header
    rows.push({ line: i + 1, cells, text: line })
  }
  return { header: captured ?? [], rows }
}

const cellOf = (row: Row, header: string[], word: RegExp) =>
  row.cells[header.findIndex((h) => word.test(h))] ?? ''

/** A row's cfg: the `<name>.cfg` it names, else a `<Module>.tla` whose module has exactly one cfg. */
const rowCfg = (row: Row, cfgs: Declared[]): { cfg: Declared | null; why: string | null } => {
  const named = [...row.text.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*(?:-[A-Za-z0-9_]+)*)\.cfg\b/g)]
    .map((m) => m[1])
  const hits = cfgs.filter((c) => named.includes(c.cfg))
  if (hits.length === 1) return { cfg: hits[0]!, why: null }
  if (hits.length > 1) return { cfg: null, why: `names ${hits.map((h) => h.cfg + '.cfg').join(', ')}` }
  const tlaModules = [...new Set([...row.text.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\.tla\b/g)].map((m) => m[1]))]
  const byModule = cfgs.filter((c) => tlaModules.includes(c.module))
  if (byModule.length === 1) return { cfg: byModule[0]!, why: null }
  if (byModule.length > 1) {
    return { cfg: null, why: `names ${tlaModules.join(', ')}.tla, configured by ${byModule.map((c) => c.cfg + '.cfg').join(', ')} — key the row by one .cfg` }
  }
  return { cfg: null, why: 'names no formal/*.cfg and no formal/*.tla' }
}

const stateCount = (cell: string): { text: string; value: number } | null => {
  const m = cell.match(/\d[\d,]*/)
  return m ? { text: m[0], value: Number(m[0].replace(/,/g, '')) } : null
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20,
}

describe('formal last-run receipt and the docs that quote it', () => {
  const cfgs = declaredCfgs()

  it('emits one record per formal/*.cfg, with the declared module and verdict', () => {
    const runs = receipt()
    const problems: string[] = []

    const byCfg = new Map(runs.map((r) => [r.cfg, r]))
    for (const c of cfgs) {
      const r = byCfg.get(c.cfg)
      if (!r) { problems.push(`${c.file} has no record in ${DOC_REL}`); continue }
      const keys = Object.keys(r).sort().join(',')
      if (keys !== 'cfg,distinct,module,states,ts,verdict')
        problems.push(`${DOC_REL}: record ${c.cfg} has fields ${keys}, expected cfg,distinct,module,states,ts,verdict`)
      if (r.module !== c.module)
        problems.push(`${DOC_REL}: ${c.cfg} records module ${r.module}, the cfg declares ${c.module}`)
      const want = c.expect ?? 'pass'
      if (r.verdict !== want)
        problems.push(`${DOC_REL}: ${c.cfg} records verdict "${r.verdict}", expected "${want}"${c.expect ? ' (the declared \\* EXPECT verdict)' : ''}`)
      const countOk = (v: number | null) => v === null || (Number.isInteger(v) && v >= 0)
      if (!countOk(r.states) || !countOk(r.distinct))
        problems.push(`${DOC_REL}: ${c.cfg} records states=${r.states} distinct=${r.distinct}, expected non-negative integers (or null for an initial-state counterexample)`)
      if (want === 'pass' && (r.states === null || r.distinct === null))
        problems.push(`${DOC_REL}: ${c.cfg} passed, so TLC printed its final counts; states=${r.states} distinct=${r.distinct} records a run that did not complete`)
      if (!r.ts || Number.isNaN(Date.parse(r.ts)))
        problems.push(`${DOC_REL}: ${c.cfg} has no parsable ts`)
    }
    const onDisk = new Set(cfgs.map((c) => c.cfg))
    for (const r of runs)
      if (!onDisk.has(r.cfg)) problems.push(`${DOC_REL}: record ${r.cfg} matches no formal/*.cfg`)

    expect(problems, problems.join('; ')).toEqual([])
  })

  it('keeps docs/formal-verification.md a view of the receipt and the cfg set', () => {
    const headerWord = /states/i
    const runs = new Map(receipt().map((r) => [r.cfg, r]))
    const { header, rows } = tableFor(VERIF, headerWord)
    const problems: string[] = []

    const seen = new Map<string, Row>()
    for (const row of rows) {
      const { cfg, why } = rowCfg(row, cfgs)
      if (!cfg) { problems.push(`${VERIF_REL}:${row.line} row ${why}`); continue }
      if (seen.has(cfg.cfg)) { problems.push(`${VERIF_REL}:${row.line} is a second row for ${cfg.cfg}.cfg (first at :${seen.get(cfg.cfg)!.line})`); continue }
      seen.set(cfg.cfg, row)
      const run = runs.get(cfg.cfg)
      if (!run) { problems.push(`${VERIF_REL}:${row.line} ${cfg.cfg} is not in ${DOC_REL}`); continue }
      const cell = cellOf(row, header, headerWord)
      const count = stateCount(cell)
      if (run.distinct === null) {
        // Initial-state counterexample: TLC prints no counts, so the cell must carry the em dash, never a fabricated number.
        if (count) problems.push(`${VERIF_REL}:${row.line} states cell "${cell}" shows ${count.text}, but the last run of ${cfg.cfg}.cfg recorded no state counts (initial-state counterexample): the cell must carry "—"`)
      } else if (!count) {
        problems.push(`${VERIF_REL}:${row.line} states cell "${cell}" carries no number`)
      } else if (count.value !== run.distinct) {
        problems.push(`${VERIF_REL}:${row.line} states ${count.text} != last run ${run.distinct}`)
      }
      if (cfg.expect && !row.text.includes(cfg.expect))
        problems.push(`${VERIF_REL}:${row.line} does not record ${cfg.cfg}.cfg's declared verdict "${cfg.expect}"`)
    }
    for (const c of cfgs)
      if (!seen.has(c.cfg)) problems.push(`formal/${c.module}.tla (${c.cfg}.cfg) is not in the doc table`)

    expect(problems, problems.join('; ')).toEqual([])
  })

  it('states the configuration count in docs/formal-verification.md from the cfg set', () => {
    const doc = readFileSync(VERIF, 'utf8')
    const claim = doc.match(/checks (\d+) configurations of ([a-z]+|\d+) models/i)
    const want = `${cfgs.length} configurations of ${modules().length} models`
    expect(
      claim ? `${claim[1]} configurations of ${NUMBER_WORDS[claim[2]!.toLowerCase()] ?? claim[2]} models` : null,
      `${VERIF_REL}: the model-count sentence must read "checks ${want}" (formal/ has ${cfgs.length} .cfg over ${modules().length} .tla); found: ${doc.match(/checks [^.]*models/i)?.[0] ?? 'nothing'}`,
    ).toBe(want)
  })

  it('keeps formal/README.md state counts equal to the receipt', () => {
    const headerWord = /states/i
    const runs = new Map(receipt().map((r) => [r.cfg, r]))
    const { header, rows } = tableFor(README, headerWord)
    const problems: string[] = []

    const seen = new Map<string, Row>()
    for (const row of rows) {
      const { cfg, why } = rowCfg(row, cfgs)
      if (!cfg) { problems.push(`${README_REL}:${row.line} row ${why}`); continue }
      if (seen.has(cfg.cfg)) { problems.push(`${README_REL}:${row.line} is a second row for ${cfg.cfg}.cfg`); continue }
      seen.set(cfg.cfg, row)
      const run = runs.get(cfg.cfg)
      if (!run) { problems.push(`${README_REL}:${row.line} ${cfg.cfg} is not in ${DOC_REL}`); continue }
      const cell = cellOf(row, header, headerWord)
      const count = stateCount(cell)
      if (run.distinct === null) {
        if (count) problems.push(`${README_REL}:${row.line} states cell "${cell}" shows ${count.text}, but the last run of ${cfg.cfg}.cfg recorded no state counts (initial-state counterexample): the cell must carry "—"`)
      } else if (!count) {
        problems.push(`${README_REL}:${row.line} states cell "${cell}" carries no number`)
      } else if (count.value !== run.distinct) {
        problems.push(`${README_REL}:${row.line} states ${count.text} != last run ${run.distinct}`)
      }
    }
    for (const c of cfgs)
      if (!seen.has(c.cfg)) problems.push(`${README_REL} has no row for formal/${c.module}.tla (${c.cfg}.cfg)`)

    expect(problems, problems.join('; ')).toEqual([])
  })
})
