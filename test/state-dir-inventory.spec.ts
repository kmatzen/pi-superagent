import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The state table in docs/architecture.md drifted from the code it inventories (agent-inbox#2117), so drift in either direction fails here.
const ROOT = join(import.meta.dirname, '..')
const SRC_PI = join(ROOT, 'src', 'pi')
const SCRIPT = join(ROOT, 'scripts', 'superagent')
const DOC = join(ROOT, 'docs', 'architecture.md')

interface CodePath {
  path: string
  at: string
}

/** `const NAME = 'literal'` in `src/pi/*.ts` — the indirections a `join(stateDir, NAME)` hides from the regex. */
function stringConstants(): Map<string, string> {
  const consts = new Map<string, string>()
  for (const file of readdirSync(SRC_PI)) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts') || file.endsWith('.spec.ts')) continue
    for (const m of readFileSync(join(SRC_PI, file), 'utf8').matchAll(/\bconst ([A-Z][A-Z0-9_]*) = '([^']+)'/g)) {
      if (!consts.has(m[1]!)) consts.set(m[1]!, m[2]!)
    }
  }
  return consts
}

function joinedName(arg: string | undefined, konst: string | undefined, consts: Map<string, string>): string | undefined {
  if (arg) return arg
  return konst ? consts.get(konst) : undefined
}

function codePaths(): CodePath[] {
  const consts = stringConstants()
  const found: CodePath[] = []
  const push = (path: string, at: string): void => {
    const first = path.split('/').filter(Boolean)[0]
    if (first) found.push({ path: first, at })
  }

  // The variables that name the state directory root in TypeScript.
  const STATE_VAR = 'cfg\\.dataDir|config\\.dataDir|dataDir|stateDir'
  for (const file of readdirSync(SRC_PI)) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts') || file.endsWith('.spec.ts')) continue
    const text = readFileSync(join(SRC_PI, file), 'utf8')
    const at = (index: number): string => `${file}:${text.slice(0, index).split('\n').length}`
      for (const m of text.matchAll(new RegExp(`join\\(\\s*(?:${STATE_VAR})\\s*,\\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z][A-Za-z0-9_]*))`, 'g'))) {
      const name = joinedName(m[1] ?? m[2], m[3], consts)
      if (name) push(name, at(m.index!))
    }
    // `${<stateVar>}/<name>` — the template-literal shape of the same writes.
    for (const m of text.matchAll(new RegExp(`\\$\\{(?:cfg\\.dataDir|config\\.dataDir|dataDir)\\}/([A-Za-z0-9_.-]+)`, 'g'))) {
      push(m[1]!.replace(/\.+$/, ''), at(m.index!))
    }
    // join(record.dir, '<name>' | NAME) — a per-worker file; `record.dir` is a `workers/<session>/` directory.
    for (const m of text.matchAll(/\bjoin\(\s*record\.dir\s*,\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z][A-Za-z0-9_]*))/g)) {
      const name = joinedName(m[1] ?? m[2], m[3], consts)
      if (name) found.push({ path: `workers/<session>/${name}`, at: at(m.index!) })
    }
  }

  // The shell: every `$STATE/<name>` / `${STATE}/<name>` path in the start script.
  const shell = readFileSync(SCRIPT, 'utf8')
  for (const m of shell.matchAll(/\$\{?STATE\}?\/([A-Za-z0-9_.-]+)/g)) {
    push(m[1]!.replace(/\.+$/, ''), `scripts/superagent:${shell.slice(0, m.index!).split('\n').length}`)
  }
  return found
}

function tableRows(): string[] {
  const doc = readFileSync(DOC, 'utf8')
  const section = doc.split('\n').slice(doc.split('\n').findIndex(l => l.startsWith('## The state directory')))
  const body = section.slice(1, section.slice(1).findIndex(l => l.startsWith('## ')) + 1).join('\n')
  const rows: string[] = []
  for (const line of body.split('\n')) {
    if (!line.trimStart().startsWith('|')) continue
    const cell = line.split('|')[1]?.trim() ?? ''
    if (!cell || /^-+$/.test(cell.replace(/\s/g, '')) || cell === 'Path') continue
    // One cell can name several paths: "`health.json`, `setup.json`, `ready`".
    for (const path of cell.split(',').map(s => s.replace(/`/g, '').trim()).filter(Boolean)) {
      rows.push(path.replace(/\/$/, ''))
    }
  }
  return rows
}

const keys = (paths: CodePath[]): Map<string, CodePath> => new Map(paths.map(p => [p.path, p]))

describe('state-directory inventory (docs/architecture.md vs the code)', () => {
  const code = keys(codePaths())
  const rows = tableRows()

  it('finds the table and the writes at all, so an empty set is never a pass', () => {
    expect(rows.length, 'the state-directory table in docs/architecture.md has rows to check').toBeGreaterThan(5)
    expect(code.size, 'the extraction found code paths under the state directory').toBeGreaterThan(10)
  })

  it('every path the code writes under the state dir has a table row', () => {
    const undocumented = [...code.keys()].filter(k => !rows.some(r => r === k || r.startsWith(`${k}/`) || k.startsWith(`${r}/`))).sort()
    expect(
      undocumented,
      `the code writes these paths under the state directory with no row in the docs/architecture.md state table: ${
        undocumented.map(k => `\`${k}\` (${code.get(k)!.at})`).join(', ')
      }. Add a row for each, or stop writing the path.`,
    ).toEqual([])
  })

  it('every table row is a path the code touches (no stale rows)', () => {
    const stale = rows.filter(r => ![...code.keys()].some(k => k === r || k.startsWith(`${r}/`) || r.startsWith(`${k}/`))).sort()
    expect(
      stale,
      `the docs/architecture.md state table names paths the code never writes: ${stale.map(r => `\`${r}\``).join(', ')}. Delete the row.`,
    ).toEqual([])
  })
})
