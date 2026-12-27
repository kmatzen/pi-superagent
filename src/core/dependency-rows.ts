/** Schema on write, freshness at each wake, cadence derived from a row's due timestamp (inbox#2024). */

import { readFileSync } from 'node:fs'

/** Numbering shared with wake-gate.py and src/core/wake-gate.ts: 3 schema, 4 overdue, 6 window. */
export const DEPENDENCY_ROWS_RC = {
  CLEAR: 0,
  CHECK_FAILED: 1,
  SCHEMA: 3,
  OVERDUE: 4,
  /** A waiting-wake schedule whose wakeInMinutes is a literal, not derived from a row's due timestamp. */
  WINDOW: 6,
} as const

export interface DependencyRow {
  command: string
  expected: string
  measured_on: string
  reprobe_hours: number
  note?: string
}

interface SchemaNode {
  type?: string
  required?: string[]
  properties?: Record<string, SchemaNode>
  additionalProperties?: boolean
  minLength?: number
  minimum?: number
  exclusiveMinimum?: number
  format?: string
  enum?: unknown[]
}

let cachedSchema: SchemaNode | undefined

/** The .json file is the single source of truth; validateAgainstSchema is its dependency-free interpreter. */
export function dependencyRowSchema(): SchemaNode {
  if (!cachedSchema) {
    const url = new URL('./dependency-rows.schema.json', import.meta.url)
    cachedSchema = JSON.parse(readFileSync(url, 'utf8')) as SchemaNode
  }
  return cachedSchema
}

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

const typeOf = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v)

const commandOf = (row: unknown): string =>
  row && typeof row === 'object' && typeof (row as DependencyRow).command === 'string' && (row as DependencyRow).command !== ''
    ? (row as DependencyRow).command
    : JSON.stringify(row)

/** Interprets the schema's keywords with no dependency. `required` is enforced as
 * required-and-non-null: a null measured_on can no more be re-probed than a missing one. */
export function validateAgainstSchema(schema: SchemaNode, value: unknown, path = '$'): string[] {
  const errors: string[] = []
  if (schema.type && typeOf(value) !== schema.type) {
    return [`${path}: expected type ${schema.type}, got ${typeOf(value)}`]
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: ${JSON.stringify(value)} is not one of the allowed values ${JSON.stringify(schema.enum)}`)
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: expected a string of at least ${schema.minLength} character(s), got ${JSON.stringify(value)}`)
    }
    if (schema.format === 'date-time' && !DATE_TIME.test(value)) {
      errors.push(`${path}: expected an ISO 8601 date-time, got ${JSON.stringify(value)}`)
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: expected a number >= ${schema.minimum}, got ${value}`)
    }
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
      errors.push(`${path}: expected a number > ${schema.exclusiveMinimum}, got ${value}`)
    }
  }
  if (typeOf(value) === 'object') {
    const obj = value as Record<string, unknown>
    for (const req of schema.required ?? []) {
      if (obj[req] === undefined) errors.push(`${path}.${req}: required — a row without it cannot be re-probed`)
      else if (obj[req] === null) errors.push(`${path}.${req}: required and must be non-null`)
    }
    const props = schema.properties ?? {}
    for (const [name, child] of Object.entries(obj)) {
      const childSchema = props[name]
      if (!childSchema) {
        if (schema.additionalProperties === false) errors.push(`${path}.${name}: not a property of the dependency-row schema`)
        continue
      }
      errors.push(...validateAgainstSchema(childSchema, child, `${path}.${name}`))
    }
  }
  return errors
}

export interface DependencyRowsVerdict {
  rc: number
  /** The wake may act on these rows — spend, merge, unfreeze — only when true. */
  spendAllowed: boolean
  /** True when the refusal is "re-run the probe and update the row first", not "this input is malformed". */
  reprobeRequired: boolean
  lines: string[]
}

const decide = (rc: number, lines: string[], reprobeRequired: boolean): DependencyRowsVerdict => ({
  rc,
  spendAllowed: rc === DEPENDENCY_ROWS_RC.CLEAR,
  reprobeRequired,
  lines,
})

export function dependencyRowWriteErrors(row: unknown): string[] {
  return validateAgainstSchema(dependencyRowSchema(), row)
}

export function checkDependencyRowsForWrite(rows: unknown[]): DependencyRowsVerdict {
  const lines = rows.flatMap((row, i) => dependencyRowWriteErrors(row).map(e => `row ${i}: ${e}`))
  if (lines.length) return decide(DEPENDENCY_ROWS_RC.SCHEMA, lines, false)
  return decide(DEPENDENCY_ROWS_RC.CLEAR, [], false)
}

export function dependencyRowDueMs(row: DependencyRow): number {
  return Date.parse(row.measured_on) + row.reprobe_hours * 3_600_000
}

export interface WakeRowsInput {
  now: string
  rows: unknown[]
  /** The commands of the rows this wake acts on; every row when omitted. */
  actsOn?: string[]
  /** Minutes until a waiting wake fires; the gate requires a row's due minutes, not a literal. */
  wakeInMinutes?: number
}

interface JudgedRow {
  row?: DependencyRow
  errors: string[]
}

/** A stored row failing the schema evaluates as overdue, not trusted: an unverifiable row gets re-measured. */
export function evaluateDependencyRows(input: WakeRowsInput): DependencyRowsVerdict {
  const schemaErrors: string[] = []
  if (typeof input.now !== 'string' || !DATE_TIME.test(input.now)) schemaErrors.push('now must be an ISO 8601 date-time')
  if (!Array.isArray(input.rows)) schemaErrors.push('rows must be an array of dependency rows')
  if (input.actsOn !== undefined && (!Array.isArray(input.actsOn) || input.actsOn.some(c => typeof c !== 'string' || c === ''))) {
    schemaErrors.push('actsOn must be an array of non-empty row commands')
  }
  if (schemaErrors.length) return decide(DEPENDENCY_ROWS_RC.SCHEMA, schemaErrors, false)

  const now = Date.parse(input.now)
  const rows = input.rows
  const judged: JudgedRow[] = rows.map(row => {
    const errors = validateAgainstSchema(dependencyRowSchema(), row)
    return errors.length ? { errors } : { row: row as DependencyRow, errors: [] }
  })

  if (input.actsOn) {
    const carried = new Set(rows.map(commandOf))
    for (const command of input.actsOn) {
      if (!carried.has(command)) schemaErrors.push(`actsOn names a row this wake does not carry: ${command}`)
    }
    if (schemaErrors.length) return decide(DEPENDENCY_ROWS_RC.SCHEMA, schemaErrors, false)
  }

  // Literal-cadence rejection belongs to wakes that carry rows; a working wake has no due to derive from.
  if (input.wakeInMinutes !== undefined && rows.length > 0) {
    const dueMinutes = judged
      .filter((j): j is { row: DependencyRow; errors: [] } => j.row !== undefined)
      .map(j => Math.round((dependencyRowDueMs(j.row) - now) / 60_000))
      .filter(m => m >= 0)
    const w = input.wakeInMinutes
    if (!Number.isInteger(w) || w < 0 || !dueMinutes.includes(w)) {
      const due = dueMinutes.length ? dueMinutes.join(', ') : 'none: no row has a due timestamp at or after now'
      return decide(DEPENDENCY_ROWS_RC.WINDOW, [
        `wake window: wakeInMinutes=${w} is a literal, not derived from any row's due timestamp (rows are due in ${due} minutes) — schedule the wake at a row's measured_on + reprobe_hours, not a round cadence`,
      ], true)
    }
  }

  const actedOn = input.actsOn ? judged.filter(j => input.actsOn!.includes(commandOf(j.row))) : judged
  const overdue: string[] = []
  for (const j of actedOn) {
    if (!j.row) {
      overdue.push(`OVERDUE: row ${commandOf(j.row)} fails the dependency-row schema (${j.errors.join('; ')}) — re-measure it into a conformant row before acting on it`)
      continue
    }
    const dueMs = dependencyRowDueMs(j.row)
    if (now > dueMs) {
      const past = ((now - dueMs) / 3_600_000).toFixed(1)
      overdue.push(`OVERDUE: ${j.row.command} was measured at ${j.row.measured_on} with reprobe_hours ${j.row.reprobe_hours} and expired ${past} h ago — re-run the probe and update the row before any spend decision`)
    }
  }
  if (overdue.length) return decide(DEPENDENCY_ROWS_RC.OVERDUE, overdue, true)
  return decide(DEPENDENCY_ROWS_RC.CLEAR, [], false)
}

export interface DependencyRowsIo {
  log: (line: string) => void
  readFile?: (path: string) => Promise<string>
}

export async function dependencyRowsMain(argv: string[], io: DependencyRowsIo): Promise<number> {
  const readFile = io.readFile ?? ((p: string) => import('node:fs/promises').then(fs => fs.readFile(p, 'utf8')))
  const flag = (name: string): string | undefined => {
    const at = argv.indexOf(name)
    return at >= 0 ? argv[at + 1] : undefined
  }
  const usage = 'usage: dependency-rows --rows <rows.json> [--write | --now <iso> [--wake-in-minutes N] [--acts-on <command>[,<command>]]]'
  const file = flag('--rows')
  if (!file) {
    io.log(usage)
    return DEPENDENCY_ROWS_RC.SCHEMA
  }
  let rows: unknown
  try {
    rows = JSON.parse(await readFile(file))
    if (!Array.isArray(rows)) throw new Error('the rows file must hold a JSON array of dependency rows')
  } catch (e) {
    io.log(`dependency-rows: cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`)
    return DEPENDENCY_ROWS_RC.SCHEMA
  }
  let verdict: DependencyRowsVerdict
  if (argv.includes('--write')) {
    verdict = checkDependencyRowsForWrite(rows as unknown[])
  } else {
    const now = flag('--now')
    if (!now) {
      io.log(usage)
      return DEPENDENCY_ROWS_RC.SCHEMA
    }
    const wakeInMinutes = flag('--wake-in-minutes')
    const actsOn = flag('--acts-on')
    verdict = evaluateDependencyRows({
      now,
      rows: rows as unknown[],
      ...(wakeInMinutes !== undefined ? { wakeInMinutes: Number(wakeInMinutes) } : {}),
      ...(actsOn !== undefined ? { actsOn: actsOn.split(',') } : {}),
    })
  }
  for (const line of verdict.lines) io.log(line)
  io.log(verdict.spendAllowed
    ? 'dependency-rows: clear, the wake may act on these rows'
    : verdict.reprobeRequired
      ? `dependency-rows: re-probe required before acting (rc ${verdict.rc})`
      : `dependency-rows: refused (rc ${verdict.rc})`)
  return verdict.rc
}
