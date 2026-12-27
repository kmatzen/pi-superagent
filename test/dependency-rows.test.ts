import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  checkDependencyRowsForWrite, dependencyRowSchema, dependencyRowsMain,
  evaluateDependencyRows, DEPENDENCY_ROWS_RC,
  type DependencyRowsVerdict,
} from '../src/core/dependency-rows.ts'

// Every case fails on current main: src/core/dependency-rows.ts does not exist there, so the import cannot resolve (inbox#2024).

const NOW = '2026-12-26T12:00:00.000Z'
const HOUR = 3_600_000
const iso = (msFromNow: number) => new Date(Date.parse(NOW) + msFromNow).toISOString()

type Row = Record<string, unknown>
const probeRow = (over: Row = {}): Row => ({
  command: 'gh pr view 302 --json mergedAt --jq .mergedAt',
  expected: 'a non-null merge timestamp',
  measured_on: iso(-1 * HOUR),
  reprobe_hours: 4,
  ...over,
})

const loopSpend = (v: DependencyRowsVerdict): 'spent' | 'refused' =>
  (v.rc === 0 && v.spendAllowed ? 'spent' : 'refused')

describe('schema on write: a row without its probe is not a row (rc 3 analog)', () => {
  const { command, expected, reprobe_hours: window } = probeRow()

  it('rejects a row with no measured_on, naming the field', () => {
    const row = probeRow()
    delete row.measured_on
    const v = checkDependencyRowsForWrite([row])
    expect(v.rc).toBe(DEPENDENCY_ROWS_RC.SCHEMA)
    expect(v.spendAllowed).toBe(false)
    expect(v.lines.join('\n')).toContain('measured_on')
    expect(loopSpend(v)).toBe('refused')
  })

  it('rejects a null measured_on: non-null means non-null, not merely present', () => {
    const v = checkDependencyRowsForWrite([probeRow({ measured_on: null })])
    expect(v.rc).toBe(DEPENDENCY_ROWS_RC.SCHEMA)
    expect(v.lines.join('\n')).toContain('measured_on')
  })

  it('rejects each missing probe field, an empty command, a non-positive window, and a non-ISO timestamp', () => {
    for (const row of [
      { expected, reprobe_hours: window },
      { command, reprobe_hours: window },
      { command, expected, measured_on: iso(0) },
      probeRow({ command: '' }),
      probeRow({ expected: '' }),
      probeRow({ reprobe_hours: 0 }),
      probeRow({ reprobe_hours: -2 }),
      probeRow({ measured_on: 'yesterday' }),
    ]) {
      expect(checkDependencyRowsForWrite([row]).rc, JSON.stringify(row)).toBe(DEPENDENCY_ROWS_RC.SCHEMA)
    }
  })

  it('accepts a complete probe row', () => {
    const v = checkDependencyRowsForWrite([probeRow(), probeRow({ command: 'aip job status gate-1', note: 'optional context' })])
    expect(v.rc).toBe(DEPENDENCY_ROWS_RC.CLEAR)
    expect(v.spendAllowed).toBe(true)
  })

  it('the schema file itself stays the source of truth: all four probe fields required', () => {
    const schema = dependencyRowSchema()
    expect(schema.required).toEqual(expect.arrayContaining(['command', 'expected', 'measured_on', 'reprobe_hours']))
    expect(schema.type).toBe('object')
    expect(schema.properties?.measured_on?.type).toBe('string')
    expect(schema.properties?.measured_on?.format).toBe('date-time')
    expect(schema.properties?.reprobe_hours?.type).toBe('number')
  })
})

describe('freshness at the wake: re-probe before any spend decision (rc 4 analog)', () => {
  it('refuses the spend and demands a re-probe for a row past reprobe_hours', () => {
    const v = evaluateDependencyRows({ now: NOW, rows: [probeRow({ measured_on: iso(-10 * HOUR) })] })
    expect(v.rc, 'overdue, in wake-gate.py numbering').toBe(DEPENDENCY_ROWS_RC.OVERDUE)
    expect(v.spendAllowed).toBe(false)
    expect(v.reprobeRequired).toBe(true)
    expect(v.lines.join('\n')).toContain('gh pr view 302')
    expect(v.lines.join('\n')).toContain('re-run the probe')
    expect(loopSpend(v)).toBe('refused')
  })

  it('lets the wake act on a row inside its window', () => {
    const v = evaluateDependencyRows({ now: NOW, rows: [probeRow()] })
    expect(v.rc).toBe(0)
    expect(loopSpend(v)).toBe('spent')
  })

  it('the boundary is fresh: now - measured_on == reprobe_hours passes (the predicate is <=)', () => {
    const v = evaluateDependencyRows({ now: NOW, rows: [probeRow({ measured_on: iso(-4 * HOUR) })] })
    expect(v.rc).toBe(0)
    expect(loopSpend(v)).toBe('spent')
  })

  it('a stored row that fails the schema evaluates as overdue, not trusted', () => {
    const v = evaluateDependencyRows({ now: NOW, rows: [probeRow({ measured_on: null })] })
    expect(v.rc).toBe(DEPENDENCY_ROWS_RC.OVERDUE)
    expect(v.reprobeRequired).toBe(true)
    expect(v.lines.join('\n')).toContain('schema')
    expect(loopSpend(v)).toBe('refused')
  })

  it('a blocker recorded as prose evaluates as overdue: a row must be a probe', () => {
    const v = evaluateDependencyRows({ now: NOW, rows: ['blocked on the merge'] })
    expect(v.rc).toBe(DEPENDENCY_ROWS_RC.OVERDUE)
    expect(loopSpend(v)).toBe('refused')
  })

  it('only the rows the wake acts on gate the spend', () => {
    const stale = probeRow({ command: 'gh pr view 302 --json mergedAt --jq .mergedAt', measured_on: iso(-10 * HOUR) })
    const fresh = probeRow({ command: 'gh api rate_limit', measured_on: iso(0) })
    const rows = [stale, fresh]
    const acts = evaluateDependencyRows({ now: NOW, rows, actsOn: ['gh api rate_limit'] })
    expect(acts.rc).toBe(0)
    expect(loopSpend(acts)).toBe('spent')
    const actsOnStale = evaluateDependencyRows({ now: NOW, rows, actsOn: [String(stale.command)] })
    expect(actsOnStale.rc).toBe(DEPENDENCY_ROWS_RC.OVERDUE)
    expect(loopSpend(actsOnStale)).toBe('refused')
  })

  it('the loop spends only after the forced re-probe updates the row', () => {
    const stale = probeRow({ measured_on: iso(-10 * HOUR) })
    const before = evaluateDependencyRows({ now: NOW, rows: [stale] })
    expect(loopSpend(before)).toBe('refused')
    const reProbed = evaluateDependencyRows({ now: NOW, rows: [probeRow({ measured_on: NOW })] })
    expect(loopSpend(reProbed)).toBe('spent')
  })

  it('a wake acting on a row it does not carry is a schema error (rc 3)', () => {
    const v = evaluateDependencyRows({ now: NOW, rows: [probeRow()], actsOn: ['gh pr view 999 --json state'] })
    expect(v.rc).toBe(DEPENDENCY_ROWS_RC.SCHEMA)
    expect(loopSpend(v)).toBe('refused')
  })
})

describe('wake cadence derives from a due timestamp (rc 6 analog, AGENTS.md:53)', () => {
  // probeRow() was measured 1 h ago with a 4 h window: its due is 180 minutes from NOW.
  it('rejects a wake scheduled with wakeInMinutes=30 when no row is due in 30 minutes', () => {
    const v = evaluateDependencyRows({ now: NOW, rows: [probeRow()], wakeInMinutes: 30 })
    expect(v.rc, 'window, in wake-gate.py numbering').toBe(DEPENDENCY_ROWS_RC.WINDOW)
    expect(v.spendAllowed).toBe(false)
    expect(v.lines.join('\n')).toContain('wakeInMinutes=30')
    expect(v.lines.join('\n')).toContain('180')
    expect(loopSpend(v)).toBe('refused')
  })

  it('accepts the cadence derived from the row: due in 180 minutes schedules wakeInMinutes=180', () => {
    const v = evaluateDependencyRows({ now: NOW, rows: [probeRow()], wakeInMinutes: 180 })
    expect(v.rc).toBe(0)
    expect(loopSpend(v)).toBe('spent')
  })

  it('a wake carrying only schema-invalid rows has no due timestamp and cannot schedule a cadence', () => {
    const v = evaluateDependencyRows({ now: NOW, rows: [probeRow({ measured_on: null })], wakeInMinutes: 30 })
    expect(v.rc).toBe(DEPENDENCY_ROWS_RC.WINDOW)
    expect(loopSpend(v)).toBe('refused')
  })

  it('a working wake with no rows keeps its literal cadence: the rejection is for waiting wakes', () => {
    const v = evaluateDependencyRows({ now: NOW, rows: [], wakeInMinutes: 30 })
    expect(v.rc).toBe(0)
    expect(loopSpend(v)).toBe('spent')
  })
})

describe('the dependency-rows command line', () => {
  const dirs: string[] = []
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
  const rowsFile = (rows: unknown): string => {
    const dir = mkdtempSync(join(tmpdir(), 'dependency-rows-'))
    dirs.push(dir)
    const file = join(dir, 'rows.json')
    writeFileSync(file, JSON.stringify(rows))
    return file
  }

  it('gates the write: a row without measured_on exits 3', async () => {
    const bad = probeRow()
    delete bad.measured_on
    const printed: string[] = []
    const rc = await dependencyRowsMain(['--rows', rowsFile([bad]), '--write'], { log: s => printed.push(s) })
    expect(rc).toBe(DEPENDENCY_ROWS_RC.SCHEMA)
    expect(printed.join('\n')).toContain('measured_on')
  })

  it('gates the wake: a stale row exits 4 with the re-probe line', async () => {
    const printed: string[] = []
    const rc = await dependencyRowsMain(['--rows', rowsFile([probeRow({ measured_on: iso(-10 * HOUR) })]), '--now', NOW], { log: s => printed.push(s) })
    expect(rc).toBe(DEPENDENCY_ROWS_RC.OVERDUE)
    expect(printed.join('\n')).toContain('re-probe required')
  })

  it('gates the schedule: a literal 30 on rows due in 180 exits 6', async () => {
    const rc = await dependencyRowsMain(['--rows', rowsFile([probeRow()]), '--now', NOW, '--wake-in-minutes', '30'], { log: () => {} })
    expect(rc).toBe(DEPENDENCY_ROWS_RC.WINDOW)
  })
})
