import { createServer } from 'node:net'
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'

// A panel port for a suite, held bound until every suite has one: the kernel re-issues a freed probe port, and it must be free for the child router to bind.
export async function pickPanelPort(peers = 1): Promise<number> {
  const { port, release } = await kernelPort()
  const mine = register(port)
  if (peers > 1) await awaitPeers(peers)
  release()
  rmSync(mine, { force: true })
  return port
}

function kernelPort(): Promise<{ port: number, release: () => void }> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      resolve({ port, release: () => probe.close() })
    })
  })
}

function dir(): string {
  const path = join(tmpdir(), 'pi-sa-panel-ports')
  mkdirSync(path, { recursive: true })
  return path
}

function register(port: number): string {
  const path = dir()
  const mine = join(path, `ports-${process.pid}`)
  appendFileSync(mine, `${port}\n`)
  return mine
}

async function awaitPeers(peers: number): Promise<void> {
  const path = dir()
  for (let beat = 0; beat < 60; beat++) {
    const ports = new Set<number>()
    for (const name of readdirSafe(path)) {
      for (const line of readSafe(join(path, name))) ports.add(Number(line))
    }
    if (ports.size >= peers) return
    await sleep(50)
  }
}

function readdirSafe(path: string): string[] {
  try { return readdirSync(path) } catch { return [] }
}

function readSafe(path: string): string[] {
  try { return readFileSync(path, 'utf8').split('\n').filter(line => /^\d+$/.test(line)) } catch { return [] }
}
