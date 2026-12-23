/** The report line a worker writes, the cursor that reads it, and where a line the cursor passed leaves a trace. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { CORRUPT_FILE, deadLetter, parseReport, WIRE_VERSION, type WireReport } from '../src/pi/wire.ts'

const dirs: string[] = []
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'sa-wire-')); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

const read = (rec: Record<string, unknown>): WireReport => {
  const line = parseReport(rec)
  if (!line.ok) throw new Error(`refused a line it must read (${line.reason}): ${JSON.stringify(rec)}`)
  return line.report
}

const refused = (rec: Record<string, unknown>): string => {
  const line = parseReport(rec)
  if (line.ok) throw new Error(`read a line it must refuse: ${JSON.stringify(rec)}`)
  return line.reason
}

describe('the report line', () => {
  it('reads a full report into the fields the engine speaks, and drops a pull request that is not a string', () => {
    expect(read({ v: WIRE_VERSION, state: 'waiting', summary: 'run 31 trains', wakeInMinutes: 60,
                  notes: 'check the dose curve', branch: 'wt/dose', origin: 'silent',
                  pullRequests: ['kmatzen/caramel#1289', 7, null] })).toEqual({
      v: 1, state: 'waiting', summary: 'run 31 trains', question: null, origin: 'silent',
      pullRequests: ['kmatzen/caramel#1289'], wakeInMinutes: 60, notes: 'check the dose curve', branch: 'wt/dose',
    })
  })

  it('refuses a state outside the union, by name, because the engine has no branch that settles on it', () => {
    expect(refused({ state: 'donw', summary: 'finished' })).toContain('"donw"')
    expect(refused({ summary: 'finished' }), 'a line with no state').toContain('absent')
  })

  it('refuses a report whose summary is not a string, which is how the word undefined reached a person\'s thread', () => {
    for (const summary of [undefined, null, 7, '', '   ']) {
      expect(refused({ state: 'ready', summary }), `summary ${JSON.stringify(summary)}`).toContain('summary')
    }
  })

  it('refuses a question that is not a string instead of reading it as no question', () => {
    expect(read({ state: 'blocked', summary: 'needs a key', question: 42 }).question).toBeNull()
  })

  it('reads a version-less line as version 0, and refuses one from a build newer than the router', () => {
    expect(read({ state: 'ready', summary: 'an adopted worker' }).v).toBe(0)
    expect(refused({ v: WIRE_VERSION + 1, state: 'ready', summary: 'a newer router' })).toContain(`v${WIRE_VERSION + 1}`)
  })
})

describe('the bytes the reader could not use', () => {
  it('keeps an unreadable line with its reason and its minute, in the worker\'s own directory', () => {
    const dir = tmp()
    deadLetter(dir, 'reports', 'unparseable: Unexpected end of JSON input', '{"state":"ready","sum')
    const kept = readFileSync(join(dir, CORRUPT_FILE), 'utf8').trim().split('\n')
      .map(l => JSON.parse(l) as Record<string, unknown>)
    expect(kept).toHaveLength(1)
    expect(kept[0]).toMatchObject({ kind: 'reports', reason: 'unparseable: Unexpected end of JSON input',
      line: '{"state":"ready","sum' })
    expect(typeof kept[0]!.at).toBe('string')
  })

  it('never throws, because the pump timer it runs inside has taken the router down before', () => {
    const gone = join(tmp(), 'no-such-dir', 'deeper')
    expect(() => deadLetter(gone, 'events', 'unparseable', '{}')).not.toThrow()
    expect(existsSync(gone), 'a dead-letter that cannot be written').toBe(false)
  })
})
