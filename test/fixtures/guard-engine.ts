// The guard of src/pi/signal-guard.ts behind the engine pid: the shell pilot's pid answers kill -0 only, so no authorisation and no receipt can exist behind it.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// First listener answers pre-arm signals as the guard will (no marker: survive; marker: authorise): the runner SIGTERMs its own processes, and pre-arm refusals must not count.
let armed: (() => void) | null = null
process.on('SIGTERM', () => {
  if (armed) return
  const stateDir = process.env.PI_SUPERAGENT_STATE ?? ''
  const authorised = stateDir !== '' && existsSync(join(stateDir, 'stopped'))
  appendFileSync(join(stateDir, 'guard-events.jsonl'), JSON.stringify({ event: authorised ? 'router.stop.authorised' : 'router.signal_refused', signal: 'SIGTERM', pid: process.pid, by: 'preArm' }) + '\n')
  if (authorised) {
    try {
      const receipt = JSON.parse(readFileSync(join(stateDir, 'signal-guard.json'), 'utf8'))
      receipt.last = { signal: 'SIGTERM', at: new Date().toISOString(), authorised: true }
      writeFileSync(join(stateDir, 'signal-guard.json'), `${JSON.stringify(receipt)}\n`)
    } catch { /* no receipt before arming: the event line is the record */ }
    process.exit(0)
  }
})

const { armRouterSignals } = await import('../../src/pi/signal-guard.ts')

const stateDir = process.env.PI_SUPERAGENT_STATE ?? ''
if (!stateDir) {
  process.stderr.write('guard-engine: PI_SUPERAGENT_STATE is not set; the guard arms against a state directory.\n')
  process.exit(2)
}
// The pid the guard answers: the pid fake-herdr records is guard-pilot's shim, so a case signals via this file.
writeFileSync(join(stateDir, 'guard-engine.pid'), String(process.pid))
// Arm at the marker: every signal the guard answers is then after the marker, so refused counts only the stop path.
while (!existsSync(join(stateDir, 'stopped'))) await new Promise((resolve) => setTimeout(resolve, 10))
const log = (event: string, fields: Record<string, unknown>): void => {
  appendFileSync(join(stateDir, 'guard-events.jsonl'), JSON.stringify({ event, ...fields }) + '\n')
}
const disarm = armRouterSignals({
  stateDir,
  log,
  onStop: () => { disarm(); process.exit(0) },
})
armed = () => { disarm(); process.exit(0) }
process.stdout.write('armed\n')
setInterval(() => {}, 1000)
