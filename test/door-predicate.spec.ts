import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Which stop acts open a door is answered in one place: `mandateWithdrawn` / `doorOf` in `src/core/model.ts`, reading the
 * `ended.door` a stop records. A `kind` compared to a stop-kind literal anywhere else is the class
 * [kmatzen/pi-superagent#110](https://github.com/kmatzen/pi-superagent/issues/110) records: the router's wake loop carried
 * its own `kind !== 'conversation'`, so a second resumable act needed the same edit there with nothing linking the two.
 */
const ROOT = join(import.meta.dirname, '..')
const NAMES_A_KIND = /\bkind\s*(?:===|!==|==|!=)\s*['"](conversation|operator|loop|duplicate)['"]/g
const PREDICATE = 'src/core/model.ts'

/** Files allowed to answer "which act stopped this?" beside the predicate — empty by design: an entry is a second copy of
 * the door rule, added with the reason it cannot live in `model.ts`, never to make this scan green. */
const ALLOWED: string[] = []

/** Every `.ts` under `src/`, recursively; `readdirSync` throws on a missing tree, so an absent `src` fails the scan rather than passing it. */
function sources(dir = join(ROOT, 'src'), found: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) sources(path, found)
    else if (entry.endsWith('.ts')) found.push(relative(ROOT, path).split(sep).join('/'))
  }
  return found.sort()
}

function namingAKind(files: string[]): string[] {
  const hits: string[] = []
  for (const file of files) {
    const text = readFileSync(join(ROOT, file), 'utf8')
    const lines = text.split('\n')
    for (const match of text.matchAll(NAMES_A_KIND)) {
      const at = text.slice(0, match.index).split('\n').length - 1
      hits.push(`${file}:${at + 1}: ${lines[at]!.trim()}`)
    }
  }
  return hits
}

describe('the door is one predicate', () => {
  it('names no stop kind in a comparison outside the predicate file', () => {
    const found = namingAKind(sources())
      .filter(hit => !hit.startsWith(`${PREDICATE}:`) && !ALLOWED.some(file => hit.startsWith(`${file}:`)))
    expect(found, `which stop act opens a door is decided in ${PREDICATE}: read \`ended.door\` with \`doorOf\`, or call \`mandateWithdrawn\``).toEqual([])
  })

  it('sees the site it guards, so an empty list means the rule holds and not that the scan is blind', () => {
    // A scan that reads nothing is green, so prove the walk and the pattern work by pointing them at the site they guard.
    const inside = namingAKind(sources()).filter(hit => hit.startsWith(`${PREDICATE}:`))
    expect(inside.length, `${PREDICATE} names the acts it answers, and the scan reaches it`).toBeGreaterThan(0)
    expect(inside.join('\n'), 'the exception the whole rule rests on is a hit the scan found').toContain('conversation')
  })
})
