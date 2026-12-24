// Two implementations of one rule: the harness checker (python) and this gate (typescript). The operator
// reads text that passed only one, so the vendored table is what makes a threshold change in one repo
// fail a build in the other: test/fixtures/voice-parity.json, exported from pi-harness.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { DETAIL_BULLETS, DETAIL_WORDS, LEAD_WORDS, PARA_WORDS, TABLE_ROWS, voiceProblems } from '../src/pi/voice.ts'

type Fixture = { body: string, kinds: string[] }
const table = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/voice-parity.json', import.meta.url)), 'utf8')) as {
  canonical: Record<string, number>
  fixtures: Fixture[]
  leadFixtures: Fixture[]
}

/** Harness rule names to the sentence this file emits for the same failure. */
const RULE_SENTENCES: Record<string, RegExp> = {
  LEAD_MISSING: /no first sentence|heading, list or code/,
  LEAD_LONG: /line 1 is \d+ words/,
  LEAD_INSIDER: /line 1 contains/,
  LEAD_JARGON: /line 1 uses insider words/,
}

const fired = (body: string): string[] => {
  const problems = voiceProblems(body)
  return Object.entries(RULE_SENTENCES).filter(([, re]) => problems.some(p => re.test(p))).map(([k]) => k).sort()
}

const cases = [...table.leadFixtures, ...table.fixtures]

describe('the harness and this gate rule the same way', () => {
  it.each(cases.map((c, i) => [i, c] as const))('fixture %i: %s', (_i, c) => {
    expect(fired(c.body)).toEqual([...c.kinds].sort())
  })

  it('refuses a bullet as a lead and accepts a bolded one', () => {
    expect(fired('- shipped the fix')).toContain('LEAD_MISSING')
    expect(fired('**The fix is in review, and it is green.**')).toEqual([])
  })

  it('reads the same canonical numbers', () => {
    expect(LEAD_WORDS).toBe(table.canonical.leadWordsWithRouterPrefix)
    expect(PARA_WORDS).toBe(table.canonical.paraWords)
    expect(DETAIL_BULLETS).toBe(table.canonical.detailBullets)
    expect(DETAIL_WORDS).toBe(table.canonical.detailWords)
    expect(TABLE_ROWS).toBe(table.canonical.tableRows)
  })
})
