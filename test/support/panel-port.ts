import { createConnection, createServer } from 'node:net'
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'

// A panel port for a suite, held bound until all `peers` suites register one (the kernel re-issues a freed probe
// port): the window returns a port only when `ports.size >= peers`, or when no sibling registered at all (a lone
// suite shares nothing); short with a sibling present, it throws naming the ports seen, the files, and the count.
// The released port is asserted free with net.connect, so the child router can bind it.
export async function pickPanelPort(peers = 1): Promise<number> {
  const { port, release } = await kernelPort()
  const mine = register(port)
  try {
    if (peers > 1) await awaitPeers(peers, mine)
  } finally {
    rmSync(mine, { force: true })
    await release()
  }
  await assertFree(port)
  return port
}

function kernelPort(): Promise<{ port: number, release: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      resolve({ port, release: () => new Promise<void>(done => probe.close(() => done())) })
    })
  })
}

// PI_SA_PANEL_PORT_DIR points the suite at a stub peer dir; the shared default is what concurrent suites use.
function dir(): string {
  const path = process.env.PI_SA_PANEL_PORT_DIR ?? join(tmpdir(), 'pi-sa-panel-ports')
  mkdirSync(path, { recursive: true })
  return path
}

// PI_SA_PANEL_PORT_POLL_BEATS shortens the window so the stub-peer spec finishes in milliseconds: holding a
// test worker for the full 3 s window starves the peer suites that queue behind it on a small fork pool.

function register(port: number): string {
  const path = dir()
  const mine = join(path, `ports-${process.pid}`)
  appendFileSync(mine, `${port}\n`)
  return mine
}

async function awaitPeers(peers: number, mine: string): Promise<void> {
  const path = dir()
  const beats = Number(process.env.PI_SA_PANEL_PORT_POLL_BEATS ?? 60)
  let ports = collectPorts(path)
  let siblings = siblingFiles(path, mine).length
  for (let beat = 0; beat < beats && ports.size < peers; beat++) {
    await sleep(50)
    ports = collectPorts(path)
    siblings = siblingFiles(path, mine).length
  }
  if (ports.size >= peers) return
  // A suite that saw no sibling registration the whole window is alone on the runner: its port is not a
  // shared port, and a fork pool that schedules the peer suites serially (CI) must not fail on the absence.
  if (siblings === 0) return
  throw new Error(
    `pickPanelPort: timed out with ${ports.size} of ${peers} suite ports registered in ${path}:`
    + ` ports seen [${[...ports].join(', ')}], peer files [${readdirSafe(path).join(', ')}]`,
  )
}

function siblingFiles(path: string, mine: string): string[] {
  return readdirSafe(path).filter(name => join(path, name) !== mine)
}

function collectPorts(path: string): Set<number> {
  const ports = new Set<number>()
  for (const name of readdirSafe(path)) {
    for (const line of readSafe(join(path, name))) ports.add(Number(line))
  }
  return ports
}

// A free loopback port answers connect with ECONNREFUSED; an accepted connect means a sibling took the port.
async function assertFree(port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = createConnection({ host: '127.0.0.1', port })
    probe.once('connect', () => {
      probe.destroy()
      reject(new Error(`pickPanelPort: released port ${port} is not free — a listener answered the connect probe`))
    })
    probe.once('error', () => {
      probe.destroy()
      resolve()
    })
  })
}

function readdirSafe(path: string): string[] {
  try { return readdirSync(path) } catch { return [] }
}

function readSafe(path: string): string[] {
  try { return readFileSync(path, 'utf8').split('\n').filter(line => /^\d+$/.test(line)) } catch { return [] }
}
