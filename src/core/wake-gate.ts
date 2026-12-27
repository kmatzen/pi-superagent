/** A wake that verified a check on a reference (trunk, the spec) has said nothing about the bytes that act on it. */

export const WAKE_GATE_RC = {
  CLEAR: 0,
  CHECK_FAILED: 1,
  SCHEMA: 3,
  IDLE_DEBT: 5,
} as const

export interface VerificationClaim {
  checkId: string
  ref: string
  rc: number
  lines?: string[]
}

export interface WakeGateInput {
  /** The consumer bytes that act on this wake: the branch that fires, the caller that spends. */
  firingRef: string
  /** Refs that are references — trunk, main, the spec, the calibration table. */
  referenceRefs: string[]
  /** Everything this wake verified, in the order it ran. */
  log: VerificationClaim[]
}

/** A check the gate can execute itself on the firing bytes — the prefire assertion. */
export type FireCheck = (ref: string) => { rc: number; lines: string[] }

export interface WakeGateOptions {
  checks?: Record<string, FireCheck>
}

export interface WakeGateVerdict {
  rc: number
  spendAllowed: boolean
  lines: string[]
  /** The wake's log plus every firing-ref run the gate executed itself, so the wake is self-documenting. */
  runs: VerificationClaim[]
}

export function evaluateWakeGate(input: WakeGateInput, options: WakeGateOptions = {}): WakeGateVerdict {
  const schema: string[] = []
  if (typeof input.firingRef !== 'string' || input.firingRef === '') schema.push('firingRef must be a non-empty string')
  if (!Array.isArray(input.referenceRefs) || input.referenceRefs.some(r => typeof r !== 'string' || r === '')) schema.push('referenceRefs must be an array of non-empty strings')
  if (!Array.isArray(input.log)) schema.push('log must be an array of verification claims')
  const log: VerificationClaim[] = Array.isArray(input.log) ? input.log : []
  for (const claim of log) {
    if (typeof claim?.checkId !== 'string' || claim.checkId === '') schema.push(`claim with no checkId: ${JSON.stringify(claim)}`)
    if (typeof claim?.ref !== 'string' || claim.ref === '') schema.push(`claim with no ref (check ${claim?.checkId ?? '?'}): ${JSON.stringify(claim)}`)
    if (!Number.isInteger(claim?.rc)) schema.push(`claim ${claim?.checkId ?? '?'}@${claim?.ref ?? '?'} has no integer rc`)
  }
  const runs: VerificationClaim[] = [...log]
  const debt: string[] = []
  const failed: { rc: number; lines: string[] }[] = []
  const referenceRefs = new Set(input.referenceRefs ?? [])
  const claimedOnReference = [...new Set(log.filter(c => referenceRefs.has(c.ref) && c.ref !== input.firingRef).map(c => c.checkId))]
  for (const checkId of claimedOnReference) {
    const onFiring = runs.filter(r => r.checkId === checkId && r.ref === input.firingRef)
    const last = onFiring.at(-1)
    if (!last) {
      const refs = [...new Set(log.filter(c => c.checkId === checkId && referenceRefs.has(c.ref)).map(c => c.ref))]
      const check = options.checks?.[checkId]
      if (!check) {
        debt.push(`INADMISSIBLE: ${checkId} was verified on reference ref(s) ${refs.join(', ')} and has no run on firing ref ${input.firingRef}: run ${checkId} on the firing bytes in this wake before spending`)
        continue
      }
      const result = check(input.firingRef)
      runs.push({ checkId, ref: input.firingRef, rc: result.rc, lines: result.lines })
      if (result.rc !== 0) failed.push({ rc: result.rc, lines: result.lines })
      continue
    }
    // The last recorded firing-ref run is the measurement; an earlier failure fixed and re-run this wake is clear.
    if (last.rc !== 0) failed.push({ rc: last.rc, lines: last.lines ?? [] })
  }
  // Admissibility outranks a measured failure: a wake that never looked at the firing bytes has no standing.
  if (schema.length) return { rc: WAKE_GATE_RC.SCHEMA, spendAllowed: false, lines: schema, runs }
  if (debt.length) return { rc: WAKE_GATE_RC.IDLE_DEBT, spendAllowed: false, lines: debt, runs }
  const [firstFailure] = failed
  if (firstFailure) return { rc: firstFailure.rc, spendAllowed: false, lines: failed.flatMap(f => f.lines.length ? f.lines : ['firing-ref run failed']), runs }
  return { rc: WAKE_GATE_RC.CLEAR, spendAllowed: true, lines: [], runs }
}

export interface AxisSpec {
  table: string
  codePinned: string
}

/** The calibration-table gate: the table's axis value must equal the value the code pins, per ref. */
export function axisGate(axis: string, views: Record<string, AxisSpec>): FireCheck {
  return (ref) => {
    const spec = views[ref]
    if (!spec) return { rc: 1, lines: [`UNSUPPORTED: gate ${axis} has no ${axis} table on ${ref}`] }
    const table = Number(spec.table)
    const pinned = Number(spec.codePinned)
    if (!Number.isFinite(table) || !Number.isFinite(pinned)) return { rc: 1, lines: [`UNSUPPORTED: gate ${axis} on ${ref} has a non-numeric axis: table=${spec.table} code-pinned=${spec.codePinned}`] }
    if (table !== pinned) return { rc: 1, lines: [`UNSUPPORTED AXIS IN GATE ${axis}: table=${spec.table} code-pinned=${spec.codePinned}`] }
    return { rc: 0, lines: [] }
  }
}

export interface WakeGateIo {
  log: (line: string) => void
  readFile?: (path: string) => Promise<string>
}

/** The command line: `wake-gate --wake wake.json`. The registry of self-executable checks is code, so the CLI judges recorded runs only. */
export async function wakeGateMain(argv: string[], io: WakeGateIo): Promise<number> {
  const readFile = io.readFile ?? ((p: string) => import('node:fs/promises').then(fs => fs.readFile(p, 'utf8')))
  const at = argv.indexOf('--wake')
  const file = at >= 0 ? argv[at + 1] : undefined
  if (!file) {
    io.log('usage: wake-gate --wake <wake.json> {firingRef, referenceRefs, log}')
    return WAKE_GATE_RC.SCHEMA
  }
  let input: WakeGateInput
  try {
    input = JSON.parse(await readFile(file)) as WakeGateInput
  } catch (e) {
    io.log(`wake-gate: cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`)
    return WAKE_GATE_RC.SCHEMA
  }
  const verdict = evaluateWakeGate(input)
  for (const line of verdict.lines) io.log(line)
  io.log(verdict.spendAllowed ? `wake-gate: admissible on ${input.firingRef}` : `wake-gate: spend refused on ${input.firingRef} (rc ${verdict.rc})`)
  return verdict.rc
}
