import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createPanelServer, type PanelSource } from '../src/pi/server.ts'

/**
 * The operator guide tells a person under pressure to copy-paste curl commands, and prose does not
 * re-check itself when the auth rule moves. The stop curl in docs/operator-guide.md was missing the
 * panel token the POST routes demand, so the documented lever answered 403 mid-incident and the
 * operator's fallback (superagent restart) is far wider than stopping one ticket (agent-inbox#2112).
 * This spec replays every fenced sh block in the guide that curls an /api/ path against a real panel
 * booted with a token fixture: a documented command that needs a credential it does not carry fails
 * the suite, naming the block and the refusal body.
 */

const GUIDE = readFileSync(join(import.meta.dirname, '..', 'docs', 'operator-guide.md'), 'utf8')

interface ShBlock { line: number; text: string }

/** The fenced sh blocks in the guide, each stamped with the line its command starts on, so a
 *  failure names the block a person can find in the file. */
function shBlocks(md: string): ShBlock[] {
  const out: ShBlock[] = []
  const lines = md.split('\n')
  let open = -1
  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i]!.trim()
    if (open < 0 && fence === '```sh') open = i + 1
    else if (open >= 0 && fence === '```') { out.push({ line: open + 1, text: lines.slice(open, i).join('\n') }); open = -1 }
  }
  return out
}

// The guide's curls all name the router's default port; the replay points them at the boot below.
const curlBlocks = shBlocks(GUIDE).filter(b => b.text.includes('curl') && b.text.includes('/api/'))

const TOKEN = 'panel-token-fixture'
const TICKET_ID = 'cafe0000f00d00000000000000000000'
const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'panel-doc-')); dirs.push(d); return d }

// A temp store holding the one ticket the guide's <id> names; stop and retry act on this.
const store = new Map<string, Record<string, unknown>>()
let paused = false
let port = 0
let close: () => Promise<void> = async () => {}

const source = {
  now: () => new Date().toISOString(),
  repos: {
    tickets: { list: () => [...store.values()], get: (id: string) => store.get(id) },
    threads: { list: () => [] },
    decisions: { byThread: () => [] },
    triggersOfThread: () => [],
    triggers: { disposition: () => undefined },
    edges: { list: () => [] },
    kv: { get: () => undefined, set: () => {} },
  },
  engine: {
    stopTicket: (id: string) => {
      const t = store.get(id)
      if (!t) throw new Error('no such ticket')
      t.ended = { outcome: 'stopped', at: new Date().toISOString() }
    },
    retryTicket: (id: string) => {
      const t = store.get(id)
      if (!t) throw new Error('no such ticket')
      return { ...t, assignments: [{ id: 'assignment-1', state: 'pending' }] }
    },
    abandonPull: (id: string) => {
      const t = store.get(id)
      if (!t) throw new Error('no such ticket')
      return t
    },
  },
  assessor: { waiting: () => [] },
  load: () => ({ running: 0, parked: 0, queued: 0, maxWorkers: 4 }),
  workers: () => [],
  log: () => {},
  health: () => ({}),
  isPaused: () => paused,
  setPaused: (v: boolean) => { paused = v },
  token: () => TOKEN,
  config: { githubRepo: 'o/r' },
} as unknown as PanelSource

// The guide reads the secret from ~/.pi/superagent/panel-token, so the fixture is a temp HOME with
// that file at mode 0600 as the router writes it. The replayed command then stays the guide's own.
const home = tmp()
mkdirSync(join(home, '.pi/superagent'), { recursive: true })
writeFileSync(join(home, '.pi/superagent/panel-token'), TOKEN + '\n', { mode: 0o600 })

interface Replay { status: number; body: string }

/** Run a block's shell text as written. Only the test's coordinates are swapped in: the store's
 *  ticket for <id>, the booted port for the guide's 8788, HOME for the token fixture. -sS and -w
 *  are capture plumbing around the documented arguments, never a change to them. Async because a
 *  synchronous spawn would block the loop the panel answers on and deadlock the curl. */
async function replay(block: ShBlock): Promise<Replay> {
  const command = block.text
    .replaceAll('<id>', TICKET_ID)
    .replaceAll('127.0.0.1:8788', `127.0.0.1:${port}`)
    .replace('curl ', "curl -sS -w '\\n%{http_code}' ")
  const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn('bash', ['-c', command], { env: { ...process.env, HOME: home }, timeout: 15_000 })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (d: Buffer) => { stdout += d })
    child.stderr.on('data', (d: Buffer) => { stderr += d })
    child.on('error', reject)
    child.on('close', status => resolve({ status, stdout, stderr }))
  })
  const out = r.stdout.replace(/\s+$/, '')
  const cut = out.lastIndexOf('\n')
  const status = Number(cut < 0 ? out : out.slice(cut + 1))
  const body = cut < 0 ? '' : out.slice(0, cut)
  if (!Number.isInteger(status) || status === 0) {
    throw new Error(`docs/operator-guide.md:${block.line} - the replay reached no HTTP status:\n$ ${command}\nexit ${r.status}\nstdout: ${r.stdout}\nstderr: ${r.stderr}`)
  }
  return { status, body }
}

beforeAll(async () => {
  store.set(TICKET_ID, { id: TICKET_ID, title: 'the ticket the guide stops', channels: [{ source: 'github', thread: 'github:7' }], assignments: [] })
  const panel = createPanelServer(source)
  await new Promise<void>(resolve => panel.server.listen(0, '127.0.0.1', resolve))
  port = (panel.server.address() as net.AddressInfo).port
  close = () => new Promise<void>(resolve => panel.server.close(() => resolve()))
})

afterAll(async () => {
  await close()
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

it('the guide has at least one curl block on an /api/ path (a parse that finds none tests nothing)', () => {
  expect(curlBlocks.length).toBeGreaterThanOrEqual(1)
})

for (const block of curlBlocks) {
  const label = `docs/operator-guide.md:${block.line}`
  it(`${label} - the documented curl is not refused for a missing credential`, async () => {
    const res = await replay(block)
    const said = `${label} - replaying the block as written\n\n${block.text}\n\nagainst a panel with the token fixture configured answered ${res.status}, body: ${res.body}`
    expect(res.status, said).not.toBe(403)
    expect(res.status, said).not.toBe(401)
  })
}

it('the guide stop curl ends the ticket: 200 {"stopped":<id>}', async () => {
  const block = curlBlocks.find(b => b.text.includes('/stop'))
  expect(block, 'docs/operator-guide.md must document a stop curl on /api/tickets/<id>/stop').toBeTruthy()
  const res = await replay(block!)
  expect(res.status, `docs/operator-guide.md:${block!.line} - the stop curl answered ${res.status}, body: ${res.body}`).toBe(200)
  expect(JSON.parse(res.body).stopped).toBe(TICKET_ID)
  expect(store.get(TICKET_ID)!.ended).toBeTruthy()
})
