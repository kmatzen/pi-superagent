import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

/** A model header naming a function the code no longer declares proves nothing (agent-inbox#2032); this reads every header against src/. */
const ROOT = join(import.meta.dirname, '..')
const FORMAL = join(ROOT, 'formal')
const SRC = join(ROOT, 'src')

const srcFiles: string[] = []
for (const dir of readdirSync(SRC, { withFileTypes: true })) {
  if (!dir.isDirectory()) continue
  for (const f of readdirSync(join(SRC, dir.name))) {
    if (f.endsWith('.ts')) srcFiles.push(join(SRC, dir.name, f))
  }
}

/** TLA comments nest (`(* … (* … *) … *)`), so ranges are depth-counted; `\*` runs to end of line. */
const commentRanges = (text: string): Array<[number, number]> => {
  const ranges: Array<[number, number]> = []
  let i = 0
  while (i < text.length) {
    if (text.startsWith('(*', i)) {
      let depth = 1
      const start = i + 2
      i += 2
      while (i < text.length && depth > 0) {
        if (text.startsWith('(*', i)) depth++
        else if (text.startsWith('*)', i)) depth--
        i += 2
      }
      ranges.push([start, Math.max(start, i - 2)])
    } else if (text.startsWith('\\*', i)) {
      const nl = text.indexOf('\n', i)
      const end = nl === -1 ? text.length : nl
      ranges.push([i + 2, end])
      i = end
    } else i++
  }
  return ranges
}

const TS_FILE = /\b[A-Za-z0-9._-]+\.ts\b/g
const QUALIFIED = /\b([A-Z][A-Za-z0-9_]*)\.([a-z][A-Za-z0-9_]*)\b/g
const WORD = /^[A-Za-z_][A-Za-z0-9_]*$/
const FILE_EXT = /\.(tla|ts|tsx|js|jsx|mjs|cjs|md|cfg|json|ya?ml|sh|env|txt|png|jpe?g|css|html|xml|jar|go|mod|sum|pdf|com|org|io|net)$/i

export type HeaderSymbol = { line: number, fn: string, label: string, files: string[] }

export const headerSymbols = (text: string): HeaderSymbol[] => {
  const out: HeaderSymbol[] = []
  const seen = new Set<string>()
  const push = (line: number, fn: string, label: string, files: string[]) => {
    const key = `${line}\u0000${fn}`
    if (!seen.has(key)) { seen.add(key); out.push({ line, fn, label, files }) }
  }
  const lineAt = (base: number, offset: number) => text.slice(0, base + offset).split('\n').length
  for (const [start, end] of commentRanges(text)) {
    let offset = start
    for (const ln of text.slice(start, end).split('\n')) {
      const line = lineAt(0, offset)
      const files = [...ln.matchAll(TS_FILE)].map((m) => m[0])
      for (const m of ln.matchAll(QUALIFIED)) {
        const fn = m[2] ?? ''
        if (fn && !FILE_EXT.test(m[0])) push(line, fn, m[0], files)
      }
      if (files.length) {
        for (const m of ln.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)) {
          const w = m[1] ?? ''
          if (w) push(line, w, w, files)
        }
        for (const par of ln.matchAll(/\(([^()]*\bin\s+[A-Za-z0-9._-]+\.ts[^()]*)\)/g)) {
          const inner = (par[1] ?? '').replace(/\bin\s+[A-Za-z0-9._-]+\.ts\b/g, ' ')
          for (const frag of inner.split(/[+,]/)) {
            const w = frag.trim().replace(/^`+|`+$/g, '')
            if (WORD.test(w) && !/^(in|the|and|on|by|of|to|a|is)$/i.test(w)) push(line, w, w, files)
          }
        }
      }
      offset += ln.length + 1
    }
  }
  return out
}

/** A function declaration in one file: named function, name-bound binding, method, or interface method. An object-literal property (`regrant: (…) => …`) is an assignment, not a declaration — the header must name a symbol. */
const declares = (file: string, fn: string): boolean => {
  const source = readFileSync(file, 'utf8')
  const name = fn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const decl = new RegExp(
    `^[ \\t]*(?:export\\s+)?(?:async\\s+)?function\\s+${name}\\s*[(<]`
    + `|\\b(?:const|let|var)\\s+${name}\\b[^=;]*=`
    + `|^[ \\t]*(?:(?:export|async|static|private|protected|public|readonly|declare)\\s+)*${name}\\s*\\([\\s\\S]{0,400}?\\)\\s*(?::[^{;]+)?[{;]`,
    'm',
  )
  return decl.test(source)
}

const namedFiles = (base: string): string[] => srcFiles.filter((p) => p.endsWith('/' + base))

const findUndeclared = (file: string, symbols: HeaderSymbol[]): string[] => {
  const missing: string[] = []
  for (const s of symbols) {
    const candidates = s.files.length ? [...new Set(s.files.flatMap(namedFiles))] : srcFiles
    if (candidates.some((p) => declares(p, s.fn))) continue
    const where = s.files.length
      ? candidates.length ? candidates.map((p) => relative(ROOT, p)).join(', ') : `no src/**/${s.files.join(' or ')} exists`
      : 'anywhere under src/'
    missing.push(`${file}:${s.line} names \`${s.label}\` — \`${s.fn}\` is not declared ${where}; update the header to the function that exists now`)
  }
  return missing
}

const models = () => readdirSync(FORMAL).filter((f) => f.endsWith('.tla')).sort()

describe('formal model action headers resolve to code', () => {
  it('has model comments to check', () => {
    expect(models().length).toBeGreaterThan(0)
  })

  it('every implementation function a model header names is declared under src/', () => {
    const failures = models().flatMap((m) =>
      findUndeclared(`formal/${m}`, headerSymbols(readFileSync(join(FORMAL, m), 'utf8'))))
    expect(failures, failures.join('\n')).toEqual([])
  })

  it('fails naming the model file:line when a header names a deleted function', () => {
    const synthetic = '---- MODULE Synthetic ----\n(* Tickets.goneFunction (tickets.ts): a header written before the rename. *)\nX == TRUE\n'
    const failures = findUndeclared('formal/Synthetic.tla', headerSymbols(synthetic))
    expect(failures).toHaveLength(1)
    expect(failures[0]).toContain('formal/Synthetic.tla:2')
    expect(failures[0]).toContain('goneFunction')
  })

  it('resolves a header that names a function that exists', () => {
    const synthetic = '---- MODULE Synthetic ----\n(* Intake.receive (intake.ts): the shipped intake door. *)\nX == TRUE\n'
    expect(findUndeclared('formal/Synthetic.tla', headerSymbols(synthetic))).toEqual([])
  })
})
