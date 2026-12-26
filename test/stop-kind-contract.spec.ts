import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/** The prose contract behind "a person's stop is final" (agent-inbox#2121, finding sup-docs-11): the record in `docs/design-thread-and-mandate-lifecycles.md` and the code must say one thing. */
const ROOT = join(import.meta.dirname, '..')
const MODEL = 'src/core/model.ts'
const TLA = 'formal/Ticket.tla'
const DOC = 'docs/design-thread-and-mandate-lifecycles.md'

const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8')
const lineOf = (path: string, needle: string): number => read(path).split('\n').findIndex(line => line.includes(needle)) + 1
const sorted = (kinds: string[]): string[] => [...kinds].sort()
const norm = (text: string): string => text.replace(/\s+/g, ' ').trim()

/** Read off the declaration, not a copy kept here: a copy is the second source of truth this spec exists to kill. */
const tsStopKinds = (): string[] => {
  const declaration = new RegExp('export type TicketStopKind = ([^\\n]+)').exec(read(MODEL))?.[1]
  expect(declaration, `${MODEL} declares no TicketStopKind union`).toBeTruthy()
  return [...declaration!.matchAll(/'([^']+)'/g)].map(match => String(match[1]))
}
const KINDS = tsStopKinds()
const kindWord = KINDS.join('|')

/** A door site branches on a kind literal. Recording one is not a door: `stopTicket(id, r, 'conversation')`
 *  writes a kind, and `kind: TicketStopKind = 'operator'` declares one without reading it. */
const TS_DOOR = new RegExp(`\\bkind\\s*[=!]==?\\s*'(${kindWord})'`, 'g')
/** In TLA `=` compares and `#` is "not equal"; a guard reads `tickets[k].stopKind`, an `EXCEPT` assignment
 *  writes `![k].stopKind`, and that leading `!` is the whole difference (`Wake` resets the kind that way). */
const TLA_DOOR = new RegExp(`(?<!!\\[[^\\]]*\\]\\.)\\bstopKind\\s*(?:=[^=]|#)\\s*"(${kindWord})"`, 'g')

interface Site {
  file: string
  line: number
  text: string
}

const tsFiles = (dir: string): string[] => readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? tsFiles(`${dir}/${entry.name}`) : entry.name.endsWith('.ts') ? [`${dir}/${entry.name}`] : [])

const kindNamingSites = (): Site[] => [...tsFiles('src'), TLA].flatMap(file => read(file).split('\n').flatMap((text, index) =>
  [...text.matchAll(file.endsWith('.ts') ? TS_DOOR : TLA_DOOR)].map(() => ({ file, line: index + 1, text: text.trim() }))))

const declaredSites = (): string[][] => {
  const block = /```door-sites\n([\s\S]*?)```/.exec(read(DOC))?.[1]
  if (!block) return []
  return block.split('\n').filter(row => row.includes('|')).map(row => row.split('|').map(cell => cell.trim()))
    .flatMap(([file, snippet, count]) => Array.from({ length: Number(count ?? '1') || 1 }, () => [String(file), String(snippet)]))
}

/** The record's pre-block shape (`file:line` refs in prose) is checked too, so a doc in that shape fails on a ref a moved line left behind instead of passing vacuously. */
const declaredLineRefs = (): { file: string, line: number }[] => {
  const doc = read(DOC)
  const at = doc.indexOf('Counted today:')
  if (at < 0) return []
  const refs: { file: string, line: number }[] = []
  let file = ''
  for (const match of doc.slice(at, doc.indexOf('`.', at) + 2).matchAll(/`(src\/[^`]+|formal\/[^`]+):(\d+)`|`:(\d+)`/g)) {
    if (match[1]) file = match[1]
    const line = Number(match[2] ?? match[3])
    if (file && Number.isFinite(line)) refs.push({ file, line })
  }
  return refs
}

const doorPredicates = (): string[] =>
  [...read(MODEL).matchAll(/^export (?:const|function) (\w*[Mm]andateWithdrawn\w*)/gm)].map(match => String(match[1]))
/** Anything that reconstructs a door from the stop record is a row in the record's `door-predicates` block. */
const declaredPredicates = (): string[] => {
  const block = /```door-predicates\n([\s\S]*?)```/.exec(read(DOC))?.[1]
  if (!block) return ['mandateWithdrawn']
  return block.split('\n').filter(row => row.includes('|')).map(row => String(row.split('|')[0]?.trim()))
}

describe('the stop-kind set: the model, the formal model, and what TLC proves over', () => {
  it('declares the same set in TicketStopKind and in TypeOK, so I1 is proved over the kinds the code has', () => {
    const typeSet = [...read(TLA).matchAll(/stopKind:\s*\{([^}]*)\}/g)]
    expect(typeSet, `${TLA} declares no stopKind set in TypeOK`).toHaveLength(1)
    const tlaKinds = [...String(typeSet[0]?.[1]).matchAll(/"([^"]+)"/g)].map(match => String(match[1]))
    const missing = sorted(KINDS.filter(kind => !tlaKinds.includes(kind)))
    const extra = sorted(tlaKinds.filter(kind => kind !== 'none' && !KINDS.includes(kind)))
    expect(missing, `${MODEL}:${lineOf(MODEL, 'export type TicketStopKind')} records stop kind(s) `
      + `${missing.join(', ')} that ${TLA}:${lineOf(TLA, 'stopKind: {')} does not allow, so TLC's I1 `
      + `(the proof behind "a person's stop is final") never reaches a state with that kind`).toEqual([])
    expect(extra, `${TLA}:${lineOf(TLA, 'stopKind: {')} allows stop kind(s) ${extra.join(', ')} that no `
      + `TicketStopKind can record`).toEqual([])
    // "none" is the model's not-stopped value: the set is the code's kinds plus it.
    expect(sorted(tlaKinds), 'TypeOK allows the model\'s kinds plus "none"').toEqual(sorted([...KINDS, 'none']))
  })

  it('names only kinds the model has', () => {
    const enumerated = [...read(TLA).matchAll(/kind\s*\\in\s*\{([^}]*)\}/g)]
      .flatMap(set => [...String(set[1]).matchAll(/"([^"]+)"/g)].map(match => String(match[1])))
    const unknown = sorted([...new Set(enumerated)].filter(kind => !KINDS.includes(kind)))
    expect(unknown, `${TLA} branches on stop kind(s) ${unknown.join(', ')} that TicketStopKind does not have`).toEqual([])
  })

  it('produces every kind the model can record, so I1 covers each of them', () => {
    const produced = new Set<string>()
    for (const set of read(TLA).matchAll(/kind\s*\\in\s*\{([^}]*)\}/g))
      for (const match of String(set[1]).matchAll(/"([^"]+)"/g)) produced.add(String(match[1]))
    for (const assign of read(TLA).matchAll(/!\[[^\]]*\]\.stopKind\s*=\s*"([^"]+)"/g)) produced.add(String(assign[1]))
    produced.delete('none')
    const unreachable = sorted(KINDS.filter(kind => !produced.has(kind)))
    expect(unreachable, `${TLA} can never record a stop with kind(s) ${unreachable.join(', ')}, so I1 `
      + '("a stop that withdraws the Mandate is absorbing") is not proved over it — add the kind to the '
      + 'stop action\'s `kind \\in { … }` set and to the matching quantifier in `Next`').toEqual([])
  })
})

describe('the door-site list the design record declares', () => {
  const sites = kindNamingSites()
  const countByFile = (files: string[]): Map<string, number> =>
    files.reduce((map, file) => map.set(file, (map.get(file) ?? 0) + 1), new Map<string, number>())

  it('reads sites from the code at all, so the check cannot pass by finding nothing', () => {
    expect(sites.length, 'no site in src/ or formal/ names a stop kind — the grep is broken').toBeGreaterThan(0)
    expect(sites.some(site => site.file === MODEL), 'the predicate itself is not among the sites').toBe(true)
  })

  it('declares every site that names a kind, and restates the list when a line moves', () => {
    const block = declaredSites()
    const refs = declaredLineRefs()
    expect(block.length || refs.length, `${DOC} declares no door-site list — neither a fenced `
      + '`door-sites` block nor a "Counted today:" sentence — so nothing keeps the record and the code in step').toBeGreaterThan(0)

    const declared = (block.length
      ? block.map(([file, snippet]) => ({ file: String(file), says: `text \`${snippet}\``,
        matches: sites.filter(site => site.file === file && norm(site.text).includes(norm(String(snippet)))) }))
      : refs.map(ref => ({ file: ref.file, says: `line ${ref.line}`,
        matches: sites.filter(site => site.file === ref.file && site.line === ref.line) })))

    const problems: string[] = []
    for (const entry of declared) {
      if (entry.matches.length) continue
      const here = sites.filter(site => site.file === entry.file).map(site => `${site.file}:${site.line}`).join(', ') || '(none)'
      problems.push(`${DOC} declares a site at ${entry.file} by ${entry.says}; no kind-naming site there matches it. The sites there now are ${here}.`)
    }
    for (const site of sites) {
      if (declared.some(entry => entry.matches.includes(site))) continue
      problems.push(`${site.file}:${site.line} decides something by naming a stop kind — \`${site.text}\` — and ${DOC} does not declare it.`)
    }
    const declaredFiles = countByFile(declared.map(entry => entry.file))
    const actualFiles = countByFile(sites.map(site => site.file))
    for (const [file, count] of actualFiles) {
      const declaredCount = declaredFiles.get(file) ?? 0
      if (declaredCount !== count) problems.push(`${DOC} declares ${declaredCount} kind-naming site(s) in ${file}; the code has ${count}.`)
    }
    for (const file of declaredFiles.keys())
      if (!actualFiles.has(file)) problems.push(`${DOC} declares kind-naming sites in ${file}; the code has none.`)

    expect(problems, `the door sites the record declares and the ones the code has are not one list:\n${problems.join('\n')}`).toEqual([])
  })
})

describe('the door stays one predicate', () => {
  it('keeps mandateWithdrawn the single exported door, and gives any second one a row in the record', () => {
    const exported = sorted(doorPredicates())
    const declared = sorted(declaredPredicates())
    expect(exported.length, `${MODEL} exports no *MandateWithdrawn predicate — the grep is broken`).toBeGreaterThan(0)
    expect(exported, `${MODEL} exports ${exported.join(', ')} reconstructing a door from the stop record, `
      + `and ${DOC} declares ${declared.join(', ')}. A maintainer follows the record to learn which predicate `
      + 'to call, so a second door is a row there.').toEqual(declared)
  })

  it('quotes the predicate body in the record exactly as the code writes it', () => {
    const body = new RegExp("export const mandateWithdrawn = \\([^)]*\\): boolean =>\\n?([\\s\\S]*?)\\nexport ")
      .exec(read(MODEL))?.[1]
    expect(body, `${MODEL} declares no mandateWithdrawn arrow to compare against`).toBeTruthy()
    const quote = [...read(DOC).matchAll(/```ts\n([\s\S]*?)```/g)].map(match => match[1] ?? '')
      .find(text => text.includes('ticket.ended') && text.includes('kind'))
    expect(quote, `${DOC} no longer quotes the body of mandateWithdrawn, so record and code are two sources`).toBeTruthy()
    expect(norm(String(quote)), `${DOC} quotes a door the code does not compute`).toBe(norm(String(body)))
  })
})
