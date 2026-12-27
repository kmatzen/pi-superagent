import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  axisGate, evaluateWakeGate, wakeGateMain, WAKE_GATE_RC,
  type VerificationClaim, type WakeGateVerdict,
} from '../src/core/wake-gate.ts'

// Exit codes follow the wake-gate.py numbering the rule's provenance records: 3 schema, 5 idle-debt.
const FIRE = 'bo-round-12' // the spending branch: PR #90's gate drift lives in these bytes
const REF = 'trunk'

const axisViews = {
  [REF]: { table: '0.706', codePinned: '0.706' },
  [FIRE]: { table: '-0.3333', codePinned: '0.706' },
}
const gateCheck = { left_right_order: axisGate('left_right_order', axisViews) }

const claim = (checkId: string, ref: string, rc = 0, lines?: string[]): VerificationClaim =>
  ({ checkId, ref, rc, ...(lines ? { lines } : {}) })

const loopSpend = (v: WakeGateVerdict): 'spent' | 'refused' =>
  (v.rc === 0 && v.spendAllowed ? 'spent' : 'refused')

describe('wake-gate symmetry: a reference run is not a firing-ref run', () => {
  it('refuses the spend when check X ran on trunk and never on the firing ref', () => {
    const v = evaluateWakeGate({ firingRef: FIRE, referenceRefs: [REF], log: [claim('X', REF)] })
    expect(v.rc, 'idle-debt, in wake-gate.py numbering').toBe(WAKE_GATE_RC.IDLE_DEBT)
    expect(v.rc).not.toBe(0)
    expect(v.spendAllowed).toBe(false)
    expect(loopSpend(v)).toBe('refused')
    expect(v.lines.join('\n')).toContain('X')
    expect(v.lines.join('\n')).toContain(FIRE)
  })

  it('clears when the same wake records a run of X on the firing ref', () => {
    const v = evaluateWakeGate({
      firingRef: FIRE, referenceRefs: [REF],
      log: [claim('X', REF), claim('X', FIRE)],
    })
    expect(v.rc).toBe(0)
    expect(v.spendAllowed).toBe(true)
    expect(loopSpend(v)).toBe('spent')
  })

  it('control: a trunk-only run at the historical bad ref returns the UNSUPPORTED AXIS line with rc=1', () => {
    const v = evaluateWakeGate(
      { firingRef: FIRE, referenceRefs: [REF], log: [claim('left_right_order', REF)] },
      { checks: gateCheck },
    )
    expect(v.rc).toBe(1)
    expect(v.spendAllowed).toBe(false)
    expect(loopSpend(v)).toBe('refused')
    expect(v.lines).toContain('UNSUPPORTED AXIS IN GATE left_right_order: table=-0.3333 code-pinned=0.706')
  })

  it('control: the same check run at trunk is rc=0, so the gate discriminates the bad bytes', () => {
    const v = evaluateWakeGate(
      { firingRef: REF, referenceRefs: [REF], log: [claim('left_right_order', REF)] },
      { checks: gateCheck },
    )
    expect(v.rc).toBe(0)
    expect(loopSpend(v)).toBe('spent')
  })

  it('records the firing-ref run it executes itself, so the wake is self-documenting', () => {
    const v = evaluateWakeGate(
      { firingRef: REF, referenceRefs: [REF], log: [claim('left_right_order', REF)] },
      { checks: gateCheck },
    )
    const firingRun = v.runs.find(r => r.checkId === 'left_right_order' && r.ref === REF && r.rc === 0)
    expect(firingRun, 'the prefire assertion records its own run in the same wake').toBeDefined()
  })

  it('refuses a firing-ref run recorded in the wake that failed', () => {
    const v = evaluateWakeGate({
      firingRef: FIRE, referenceRefs: [REF],
      log: [
        claim('left_right_order', REF),
        claim('left_right_order', FIRE, 1, ['UNSUPPORTED AXIS IN GATE left_right_order: table=-0.3333 code-pinned=0.706']),
      ],
    })
    expect(v.rc).toBe(1)
    expect(loopSpend(v)).toBe('refused')
    expect(v.lines.join('\n')).toContain('UNSUPPORTED AXIS IN GATE')
  })

  it('lets a check claimed only on the firing ref through: the caller was checked', () => {
    const v = evaluateWakeGate({ firingRef: FIRE, referenceRefs: [REF], log: [claim('X', FIRE)] })
    expect(v.rc).toBe(0)
    expect(loopSpend(v)).toBe('spent')
  })

  it('flags a claim with no check id as a schema error (rc 3)', () => {
    const v = evaluateWakeGate({ firingRef: FIRE, referenceRefs: [REF], log: [claim('', REF)] })
    expect(v.rc).toBe(WAKE_GATE_RC.SCHEMA)
    expect(loopSpend(v)).toBe('refused')
  })
})

describe('the wake-gate command line', () => {
  const dirs: string[] = []
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

  it('reads a wake log file and exits with the verdict rc', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wake-gate-'))
    dirs.push(dir)
    const file = join(dir, 'wake.json')
    writeFileSync(file, JSON.stringify({ firingRef: FIRE, referenceRefs: [REF], log: [claim('X', REF)] }))
    const printed: string[] = []
    const rc = await wakeGateMain(['--wake', file], { log: s => printed.push(s) })
    expect(rc).toBe(WAKE_GATE_RC.IDLE_DEBT)
    expect(printed.join('\n')).toContain('X')
  })
})
