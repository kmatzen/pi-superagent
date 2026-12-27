import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/** A model no cfg names is never checked, and prose counts drift silently (agent-inbox#2119) — both are computed from the files here. */
const ROOT = join(import.meta.dirname, '..')
const FORMAL = join(ROOT, 'formal')

const modules = () =>
  readdirSync(FORMAL).filter((f) => f.endsWith('.tla')).map((f) => f.slice(0, -'.tla'.length)).sort()
const configs = () => readdirSync(FORMAL).filter((f) => f.endsWith('.cfg')).sort()

/** The first `\* SPEC <Module>` line, exactly as check-formal's `mod_of()` reads it: `sed -n 's/^\\\* SPEC \(…\)[[:space:]]*$/\1/p' | sed -n 1p`. */
const modOf = (cfgSource: string) =>
  cfgSource.match(/^\\\* SPEC ([A-Za-z_][A-Za-z0-9_]*)[ \t]*$/m)?.[1] ?? null

/** The module a configuration runs: its `\* SPEC` directive, else its own basename — check-formal's `${mod:-$name}`. */
const moduleRunBy = (cfg: string) =>
  modOf(readFileSync(join(FORMAL, cfg), 'utf8')) ?? cfg.slice(0, -'.cfg'.length)

const tlaMentions = (file: string) =>
  [...new Set([...readFileSync(join(ROOT, file), 'utf8').matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\.tla\b/g)].map((m) => m[1]))].sort()

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20,
}
const numberValue = (word: string) => NUMBER_WORDS[word.toLowerCase()] ?? Number(word)

/** Suite-size claims: a number within two words of the plural "models", so "One model, five configurations" stays out. */
const countClaims = (file: string) =>
  [...readFileSync(join(ROOT, file), 'utf8')
    .matchAll(/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|\d{1,3})\b(?:[ \t]+[A-Za-z0-9_+-]+){0,2}[ \t]+models\b/gi)]
    .map((m) => ({ claim: m[0], value: numberValue(m[1] ?? "") }))

const DOCS = ['README.md', 'formal/README.md', 'docs/formal-verification.md']

describe('formal model coverage', () => {
  it('has models to check', () => {
    expect(modules().length).toBeGreaterThan(0)
  })

  it('names an existing module in every configuration, as check-formal\'s guard requires', () => {
    const present = new Set(modules())
    const missing = configs()
      .filter((cfg) => !present.has(moduleRunBy(cfg)))
      .map((cfg) => `${cfg} runs ${moduleRunBy(cfg)}.tla, which does not exist`)
    expect(missing, missing.join('; ')).toEqual([])
  })

  it('checks every formal/*.tla model with at least one cfg', () => {
    const covered = new Set(configs().map(moduleRunBy))
    const uncovered = modules()
      .filter((m) => !covered.has(m))
      .map((m) => `${m}.tla is not checked by any cfg`)
    expect(uncovered, uncovered.join('; ')).toEqual([])
  })

  for (const doc of DOCS) {
    it(`lists the full current model set in ${doc}`, () => {
      expect(tlaMentions(doc)).toEqual(modules())
    })
  }

  for (const doc of DOCS) {
    it(`claims a model count in ${doc} that equals formal/`, () => {
      const n = modules().length
      const stale = countClaims(doc)
        .filter((c) => c.value !== n)
        .map((c) => `${doc}: "${c.claim}" claims ${c.value} models; formal/ has ${n}`)
      expect(stale, stale.join('; ')).toEqual([])
    })
  }
})
