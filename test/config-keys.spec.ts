import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  MAX_WORKERS_DEFAULT, REGRANT_CAP, SWEEP_REEVAL_DEFAULT_MINUTES, WAKE_DEFAULT_HOURS,
  WORKER_IDLE_PARK_DEFAULT_MINUTES, WORKER_LEASE_DEFAULT_MINUTES, WORKER_SPIN_DEFAULT_TURNS,
} from '../src/pi/extension.ts'

const ROOT = join(import.meta.dirname, '..')
const EXAMPLE = join(ROOT, 'config.example.env')
const SCRIPT = join(ROOT, 'scripts', 'superagent')

function documentedKeys(file: string): Set<string> {
  const keys = new Set<string>()
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const declaration = line.match(/^\s*#?\s*(PI_SUPERAGENT_[A-Z0-9_]+)\s*=/)
    if (declaration) keys.add(declaration[1]!)
  }
  return keys
}

/** The per-key cap of 5 keeps one failure message finite when a token is named in every file. */
function keysReadInCode(): Map<string, string[]> {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
    .flatMap(entry => entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)])
  const files = [...walk(join(ROOT, 'src')), SCRIPT].filter(f => { try { return statSync(f).isFile() && !f.endsWith('.map') } catch { return false } })
  const reads = new Map<string, string[]>()
  for (const file of files) {
    const rel = file.slice(ROOT.length + 1)
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      for (const match of line.matchAll(/PI_SUPERAGENT_[A-Z0-9_]+/g)) {
        const seen = reads.get(match[0])
        if (seen) { if (seen.length < 5) seen.push(`${rel}:${i + 1}`) } else reads.set(match[0], [`${rel}:${i + 1}`])
      }
    })
  }
  return reads
}

/** The script's default is a shell expansion, not an export: the `${KEY:-N}` line is the number it applies. */
function scriptDefault(key: string): string {
  const found = readFileSync(SCRIPT, 'utf8').match(new RegExp(`\\$\\{${key}:-([0-9]+(?:\\.[0-9]+)?)\\}`))
  expect(found, `${key}'s default must be readable from scripts/superagent as \${${key}:-N}`).not.toBeNull()
  return found![1]!
}

/** Imported, never re-typed: a re-typed number makes the test compare a copy, not the code's default. */
const codeDefaults: { key: string; applies: () => string; from: string }[] = [
  { key: 'PI_SUPERAGENT_WAKE_DEFAULT_HOURS', applies: () => String(WAKE_DEFAULT_HOURS), from: 'src/pi/extension.ts' },
  { key: 'PI_SUPERAGENT_REGRANT_CAP', applies: () => String(REGRANT_CAP), from: 'src/pi/extension.ts' },
  { key: 'PI_SUPERAGENT_SWEEP_REEVAL_MINUTES', applies: () => String(SWEEP_REEVAL_DEFAULT_MINUTES), from: 'src/pi/extension.ts' },
  { key: 'PI_SUPERAGENT_MAX_WORKERS', applies: () => String(MAX_WORKERS_DEFAULT), from: 'src/pi/extension.ts' },
  { key: 'PI_SUPERAGENT_WORKER_LEASE_MINUTES', applies: () => String(WORKER_LEASE_DEFAULT_MINUTES), from: 'src/pi/extension.ts' },
  { key: 'PI_SUPERAGENT_WORKER_SPIN_TURNS', applies: () => String(WORKER_SPIN_DEFAULT_TURNS), from: 'src/pi/extension.ts' },
  { key: 'PI_SUPERAGENT_WORKER_IDLE_PARK_MINUTES', applies: () => String(WORKER_IDLE_PARK_DEFAULT_MINUTES), from: 'src/pi/extension.ts' },
  { key: 'PI_SUPERAGENT_RESTART_COOLDOWN_MIN', applies: () => scriptDefault('PI_SUPERAGENT_RESTART_COOLDOWN_MIN'), from: 'scripts/superagent' },
  { key: 'PI_SUPERAGENT_HEALTH_STALE_MIN', applies: () => scriptDefault('PI_SUPERAGENT_HEALTH_STALE_MIN'), from: 'scripts/superagent' },
]

/** First declaration wins: a key restated later is commentary, and the shell takes the first line it reads. */
function exampleDefaults(file: string): Map<string, { value: string; line: number }> {
  const shown = new Map<string, { value: string; line: number }>()
  readFileSync(file, 'utf8').split('\n').forEach((raw, i) => {
    const declaration = raw.match(/^\s*#?\s*(PI_SUPERAGENT_[A-Z0-9_]+)\s*=\s*(.*)$/)
    if (declaration && !shown.has(declaration[1]!)) {
      shown.set(declaration[1]!, { value: declaration[2]!.replace(/\s*#.*$/, '').trim(), line: i + 1 })
    }
  })
  return shown
}

const reads = keysReadInCode()
const documented = documentedKeys(EXAMPLE)
const shown = exampleDefaults(EXAMPLE)

describe('every PI_SUPERAGENT_* key the code reads is documented in config.example.env (agent-inbox#2114)', () => {
  it('reads some keys, so this test cannot pass by finding none', () => {
    expect(reads.size, 'PI_SUPERAGENT_* tokens found in src/ and scripts/superagent').toBeGreaterThan(80)
    expect(reads.has('PI_SUPERAGENT_WAKE_DEFAULT_HOURS'), 'the key the audit names must be read in code').toBe(true)
  })

  it('documents every key the code reads', () => {
    const missing = [...reads.entries()].filter(([key]) => !documented.has(key))
      .map(([key, at]) => `${key} (read in code at ${at.join(', ')})`)
    expect(missing, `${missing.length} PI_SUPERAGENT_* keys are read in src/ or scripts/superagent and absent from config.example.env: ${missing.join('; ')}`).toEqual([])
  })

  it('shows each documented default exactly as the code applies it when the key is unset', () => {
    const disagreements = codeDefaults.flatMap(({ key, applies, from }) => {
      const expected = applies()
      const line = shown.get(key)
      if (!line) return [`${key} is absent from config.example.env; ${from} applies ${expected} when it is unset`]
      return line.value === expected ? []
        : [`config.example.env:${line.line} shows #${key}=${line.value}; ${from} applies ${expected} when the key is unset`]
    })
    expect(disagreements, 'a documented default that is not the default the code applies is the baseline nobody can read').toEqual([])
  })
})
