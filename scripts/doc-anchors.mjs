#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Docs cite code as `src/pi/extension.ts:155-158` and nothing checked those citations, so a doc line
// can point at a line the code left months ago. Rules and the tests that pin them: test/doc-code-anchors.spec.ts.

const WINDOW = 5
const MAX_QUOTE_GAP = 120
// Prose quotes the name, then cites it; a citation almost never introduces the name that follows it.
const CITE_AFTER_QUOTE = 8
const ADJACENT_GAP = 24
const DOC_EXCLUDES = ['docs/adr', 'docs/release-notes']
const PRUNE = ['node_modules', 'dist', 'build', 'coverage', '.next', 'out', '.venv', 'vendor']
const TARGETS = [/^src\/[A-Za-z0-9._/-]+\.ts$/, /^formal\/[A-Za-z0-9._-]+\.tla$/, /^docs\/[A-Za-z0-9._/-]+\.md$/]
const ANCHOR = /(?<![\w/.-])((?:src|formal|docs)\/[A-Za-z0-9._/-]+\.(?:ts|tla|md)):(\d+)(?:-(\d+))?/g
const CODE = /`([^`]+)`/g
const WORD = /[A-Za-z_$][A-Za-z0-9_$]{1,}/g
const CLAIM = /(?<![\w/.-])((?:src|formal|docs)\/[A-Za-z0-9._/-]+\.(?:ts|tla|md))\s+\(?\s*(\d{2,})\s+lines?\b/g
const CLAIM_PRONOUN = /\b(?:is|was|of)\s+\(?\s*(\d{2,})\s+lines?\b/
const PATH_ON_LINE = /(?<![\w/.-])((?:src|formal|docs)\/[A-Za-z0-9._/-]+\.(?:ts|tla|md))(?!:)/g
const BARE_NAME = /`([A-Za-z0-9._-]+\.(?:ts|tla|md))`/g
// "`skipped` at `src/core/intake.ts:63`" quotes `skipped`, not `at` — a function word occurs everywhere, so it can never be the quote.
const STOP = new Set('a an and are as at be been before by can did do does for from had has have he her his how i if in into is it its may no not of on one or our she so than that the their them then there they this to too up was we were what when which who will with you your'.split(' '))

const args = process.argv.slice(2)
const rootAt = args.indexOf('--root')
const root = rootAt >= 0 && args[rootAt + 1] ? args[rootAt + 1] : process.cwd()
const write = args.includes('--write')
const json = args.includes('--json')

const abs = (rel) => join(root, rel)
const readText = (rel) => readFileSync(abs(rel), 'utf8')
const readLines = (rel) => readText(rel).split('\n')
// A file's last newline ends its last line, it does not start a new one: this is `wc -l`.
const lineCount = (rel) => (readText(rel).endsWith('\n') ? readLines(rel).length - 1 : readLines(rel).length)
const isPathSpan = (text) => text.includes('/') || /\.(tla|tsx|ts|md)$/.test(text)

function docFiles() {
  const out = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(abs(dir))
    } catch {
      return
    }
    for (const name of entries) {
      if (PRUNE.includes(name)) continue
      const rel = dir ? `${dir}/${name}` : name
      const st = statSync(abs(rel))
      if (st.isDirectory()) walk(rel)
      else if (rel.endsWith('.md') && !DOC_EXCLUDES.some((x) => rel === x || rel.startsWith(`${x}/`))) out.push(rel)
    }
  }
  walk('docs')
  return out.sort()
}

const sourceCache = new Map()
function sourceFiles() {
  if (!sourceCache.has('all')) {
    const out = []
    const walk = (dir) => {
      let entries
      try {
        entries = readdirSync(abs(dir))
      } catch {
        return
      }
      for (const name of entries) {
        if (PRUNE.includes(name)) continue
        const rel = dir ? `${dir}/${name}` : name
        const st = statSync(abs(rel))
        if (st.isDirectory()) walk(rel)
        else if (/\.(ts|tsx|tla|md)$/.test(rel)) out.push(rel)
      }
    }
    for (const dir of ['src', 'formal', 'docs', 'web', 'scripts', 'bin']) walk(dir)
    sourceCache.set('all', out)
  }
  return sourceCache.get('all')
}

// Prose names a file by basename (`extension.ts`); an ambiguous basename is not the file the prose means.
function resolvePath(name) {
  if (existsSync(abs(name))) return name
  const base = name.split('/').pop()
  const hits = sourceFiles().filter((rel) => rel.split('/').pop() === base)
  return hits.length === 1 ? hits[0] : null
}

// Whole-word, because indexOf lets a short name match inside a longer identifier and pass an anchor.
function hasIdentifier(line, word) {
  let from = 0
  for (;;) {
    const i = line.indexOf(word, from)
    if (i === -1) return false
    const before = i === 0 ? '' : line[i - 1]
    const after = line[i + word.length] ?? ''
    if (!/[A-Za-z0-9_$]/.test(before) && !/[A-Za-z0-9_$]/.test(after)) return true
    from = i + 1
  }
}

const occurrences = (lines, word) => lines.map((l, i) => (hasIdentifier(l, word) ? i + 1 : 0)).filter(Boolean)

function nearest(lines, word, ref) {
  let best = null
  for (const n of occurrences(lines, word)) if (best === null || Math.abs(n - ref) < Math.abs(best - ref)) best = n
  return best
}

function lineStarts(text) {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1)
  return starts
}

const lineOf = (starts, offset) => {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (starts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

// The paragraph is the unit: markdown pairs backticks across a file, so one unbalanced one in prose
// would bind a citation to a word in the next section. A fenced block is a sample, not a citation.
function paragraphs(text) {
  const out = []
  let offset = 0
  let fence = false
  let cur = null
  for (const line of text.split('\n')) {
    const at = offset
    offset += line.length + 1
    if (/^\s*(```|~~~)/.test(line)) {
      fence = !fence
      cur = null
      continue
    }
    if (fence || !line.trim()) {
      cur = null
      continue
    }
    if (!cur) {
      cur = { start: at, text: line }
      out.push(cur)
    } else cur.text += '\n' + line
  }
  return out
}

function spansOf(paragraph) {
  const out = []
  for (const m of paragraph.text.matchAll(CODE)) {
    const body = m[1]
    if (isPathSpan(body)) continue
    const words = [...body.matchAll(/\.([A-Za-z_$][A-Za-z0-9_$]*)|([A-Za-z_$][A-Za-z0-9_$]*)/g)]
      .map((w) => ({ word: w[1] ?? w[0], member: w[1] ? 1 : 0 }))
      .filter((w) => w.word.length >= 3 && !STOP.has(w.word.toLowerCase()))
      .sort((a, b) => b.member - a.member || b.word.length - a.word.length)
    if (!words.length) continue
    out.push({ word: words[0].word, start: (m.index ?? 0) + paragraph.start, end: (m.index ?? 0) + m[0].length + paragraph.start })
  }
  return out
}

// The bounds of the table row an offset sits in, or null in prose: a markdown table packs one
// citation per row, and the row is the unit a quoted name can qualify.
function tableRow(paragraph, offset) {
  const local = offset - paragraph.start
  const from = paragraph.text.lastIndexOf('\n', local - 1) + 1
  const to = paragraph.text.indexOf('\n', local)
  const end = to === -1 ? paragraph.text.length : to
  if (!paragraph.text.slice(from, local).trimStart().startsWith('|')) return null
  return [paragraph.start + from, paragraph.start + end]
}

export function anchors(files = docFiles()) {
  const out = []
  for (const doc of files) {
    const text = readText(doc)
    const starts = lineStarts(text)
    for (const block of paragraphs(text)) {
      const quoted = spansOf(block)
      for (const m of block.text.matchAll(ANCHOR)) {
        if (!TARGETS.some((t) => t.test(m[1]))) continue
        const at = block.start + (m.index ?? 0)
        const end = at + m[0].length
        const from = Number(m[2])
        const to = m[3] ? Number(m[3]) : from
        // A table row is one sentence, a wrapped paragraph is one sentence: a name across a row
        // boundary qualifies a different citation, so a table cannot lend its names to its neighbours.
        const row = tableRow(block, at)
        const pick = quoted
          .filter((s) => s.end <= at || s.start >= end)
          .filter((s) => !row || (s.start >= row[0] && s.end <= row[1]))
          .map((s) => ({ word: s.word, gap: s.end <= at ? at - s.end : s.start - end, after: s.start >= end ? 1 : 0 }))
          .filter((c) => c.gap <= MAX_QUOTE_GAP)
          .sort((a, b) => a.gap + a.after * CITE_AFTER_QUOTE - b.gap - b.after * CITE_AFTER_QUOTE || a.after - b.after)[0]
        out.push({ doc, line: lineOf(starts, at), lineStart: starts[lineOf(starts, at) - 1] ?? 0, target: m[1], from, to, word: pick ? pick.word : null, quoted: pick ? pick.word : '', gap: pick ? pick.gap : null, at, text: m[0] })
      }
    }
  }
  return out
}

/** A "N lines" claim, attributed to the file the prose names — by path, basename, or the name cited above it. */
export function claims(files = docFiles()) {
  const out = []
  const add = (doc, line, target, reported) => {
    const resolved = resolvePath(target)
    if (resolved) out.push({ doc, line, target: resolved, reported, actual: lineCount(resolved) })
  }
  for (const doc of files) {
    const lines = readLines(doc)
    let named = null
    for (let i = 0; i < lines.length; i++) {
      for (const m of lines[i].matchAll(CLAIM)) add(doc, i + 1, m[1], Number(m[2]))
      const paths = [...lines[i].matchAll(PATH_ON_LINE)]
      if (paths.length) named = paths[paths.length - 1][1]
      const bare = [...lines[i].matchAll(BARE_NAME)]
      if (bare.length) named = bare[bare.length - 1][1]
      const pronoun = CLAIM_PRONOUN.exec(lines[i])
      if (pronoun && named) add(doc, i + 1, named, Number(pronoun[1]))
    }
  }
  return out
}

// Computed in check(), where the target's lines are at hand, so `--json` carries the replacement and no line number is invented for a name that left the file.
const citeSpan = (target, at, from, to) => (to > from ? `${target}:${at}-${at + (to - from)}` : `${target}:${at}`)

export function check() {
  const cache = new Map()
  const linesOf = (rel) => {
    if (!cache.has(rel)) cache.set(rel, existsSync(abs(rel)) ? readLines(rel) : null)
    return cache.get(rel)
  }
  const all = anchors()
  const stale = []
  for (const a of all) {
    const lines = linesOf(a.target)
    if (!lines) {
      stale.push({ ...a, actual: null, fix: 'rewrite the prose: the target file does not exist', reason: 'target file does not exist' })
      continue
    }
    if (a.to > lineCount(a.target)) {
      // Past the end the name may still sit in the file, so the fix is its line, not a prose rewrite.
      const at = a.word === null ? null : nearest(lines, a.word, a.to)
      stale.push({
        ...a,
        actual: null,
        fix: at === null ? 'rewrite the prose: the quoted name is not in the target' : citeSpan(a.target, at, a.from, a.to),
        reason: `line ${a.to} is past the end of a ${lineCount(a.target)}-line file`,
      })
      continue
    }
    if (a.word === null) continue
    const hits = occurrences(lines, a.word)
    if (!hits.length) {
      stale.push({ ...a, actual: null, fix: `rewrite the prose: \`${a.word}\` is not in ${a.target}`, reason: `${a.target} never mentions \`${a.word}\`` })
      continue
    }
    if (hits.some((n) => n >= a.from - WINDOW && n <= a.to + WINDOW)) continue
    const actual = nearest(lines, a.word, a.from)
    stale.push({ ...a, actual, fix: citeSpan(a.target, actual, a.from, a.to), reason: `\`${a.word}\` sits at ${a.target}:${actual}` })
  }
  const allClaims = claims()
  const wrongClaims = allClaims.filter((c) => c.reported !== c.actual).map((c) => ({ ...c, fix: `${c.actual} lines` }))
  return { anchors: all, stale, claims: allClaims, wrongClaims }
}

function table(rows, cols, header) {
  const body = rows.map((r) => cols.map((c) => String(r[c] ?? '—')))
  const w = header.map((h, i) => Math.max(h.length, ...body.map((row) => row[i].length)))
  const fmt = (row) => `  ${row.map((c, i) => c.padEnd(w[i])).join('  ')}`
  return [fmt(header), fmt(w.map((n) => '-'.repeat(n))), ...body.map(fmt)].join('\n')
}

export function report(result, out = console) {
  const { stale, wrongClaims } = result
  if (stale.length) {
    out.log(`\n${stale.length} stale anchor(s) of ${result.anchors.length} in docs/*.md:\n`)
    out.log(
      table(
        stale.map((s) => ({ ...s, reported: s.to > s.from ? `${s.from}-${s.to}` : s.from })),
        ['doc', 'line', 'quoted', 'target', 'reported', 'actual', 'fix', 'reason'],
        ['doc', 'line', 'quoted', 'target', 'reported', 'actual', 'paste this', 'why'],
      ),
    )
  }
  if (wrongClaims.length) {
    out.log(`\n${wrongClaims.length} stale "N lines" claim(s) of ${result.claims.length} in docs/*.md:\n`)
    out.log(
      table(
        wrongClaims.map((c) => ({ ...c, reason: `${c.actual - c.reported} lines off` })),
        ['doc', 'line', 'target', 'reported', 'actual', 'fix', 'reason'],
        ['doc', 'line', 'file', 'reported', 'actual', 'paste this', 'why'],
      ),
    )
  }
  return stale.length + wrongClaims.length
}

/** Move each anchor to the line its own quoted identifier sits on; a line number cannot repair prose whose name is gone. */
/** Moves only anchors the check calls stale; a quote far from its citation names nothing, so it gets a human. */
export function regenerate() {
  const cache = new Map()
  const linesOf = (rel) => {
    if (!cache.has(rel)) cache.set(rel, existsSync(abs(rel)) ? readLines(rel) : null)
    return cache.get(rel)
  }
  const staleKeys = new Set(check().stale.map((s) => `${s.doc}:${s.at}:${s.target}:${s.from}`))
  const unfixed = []
  let moved = 0
  for (const doc of docFiles()) {
    const lines = readLines(doc)
    const byLine = new Map()
    for (const a of anchors([doc])) {
      if (!staleKeys.has(`${a.doc}:${a.at}:${a.target}:${a.from}`)) continue
      if (!byLine.has(a.line)) byLine.set(a.line, [])
      byLine.get(a.line).push(a)
    }
    let touched = 0
    for (const [line, list] of [...byLine].sort((a, b) => b[0] - a[0])) {
      const edits = []
      for (const a of list) {
        const target = linesOf(a.target)
        if (!target || !existsSync(abs(a.target)) || a.word === null) continue
        if (a.gap !== null && a.gap > ADJACENT_GAP) {
          unfixed.push({ doc, line, target: a.target, reported: a.from, reason: `quotes \`${a.word}\` ${a.gap} chars from the citation, not beside it` })
          continue
        }
        const at = nearest(target, a.word, a.from)
        if (at === null) {
          unfixed.push({ doc, line, target: a.target, reported: a.from, reason: `\`${a.word}\` is not in the target at all` })
          continue
        }
        const span = a.to - a.from
        const text = span > 0 ? `${a.target}:${at}-${at + span}` : `${a.target}:${at}`
        if (text === a.text) continue
        edits.push({ at: a.at - a.lineStart, end: a.at - a.lineStart + a.text.length, text, from: a.from, to: at })
      }
      if (!edits.length) continue
      for (const e of edits.sort((x, y) => y.at - x.at)) lines[line - 1] = lines[line - 1].slice(0, e.at) + e.text + lines[line - 1].slice(e.end)
      for (const e of edits) console.log(`  ${doc}:${line}  ${e.from} -> ${e.to}`)
      moved += edits.length
      touched += edits.length
    }
    if (touched) writeFileSync(abs(doc), lines.join('\n'))
  }
  return { moved, unfixed }
}

if (write) {
  const { moved, unfixed } = regenerate()
  console.log(`\nrelocated ${moved} anchor(s)`)
  if (unfixed.length) {
    console.log('\nNot fixable by a line number — the prose quotes a name its target never carries:\n')
    console.log(table(unfixed, ['doc', 'line', 'target', 'reported', 'reason'], ['doc', 'line', 'target', 'reported', 'why']))
    console.log('\nRewrite that prose: the sentence describes code that moved file, renamed, or stopped existing.')
  }
}

const result = check()
if (json) {
  console.log(JSON.stringify({ anchors: result.anchors.length, claims: result.claims.length, stale: result.stale, wrongClaims: result.wrongClaims }))
  process.exit(result.stale.length + result.wrongClaims.length ? 1 : 0)
}
if (!report(result)) {
  console.log(`doc anchors: ${result.anchors.length} path:line refs and ${result.claims.length} line-count claims in docs/*.md, all current`)
  process.exit(0)
}
console.log('\nRegenerate the line numbers: node scripts/doc-anchors.mjs --write')
process.exit(1)
