import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { pickPanelPort } from './support/panel-port.js'

// awaitPeers used to return silently when the 60x50 ms window expired short, so two suites took the same
// kernel port and `superagent start` died EADDRINUSE on a sibling's port (finding sup-scripts-04).
const STUB_PEER_PORT = 47123
const STUB_PEER_FILE = 'ports-99991'

let peerDir: string

beforeEach(() => {
  // One registered peer: pickPanelPort adds its own probe port, so 2 ports can never satisfy peers=3.
  peerDir = mkdtempSync(join(tmpdir(), 'panel-port-stub-'))
  writeFileSync(join(peerDir, STUB_PEER_FILE), `${STUB_PEER_PORT}\n`)
  process.env.PI_SA_PANEL_PORT_DIR = peerDir
  process.env.PI_SA_PANEL_PORT_POLL_BEATS = '4'
})

afterEach(() => {
  delete process.env.PI_SA_PANEL_PORT_DIR
  delete process.env.PI_SA_PANEL_PORT_POLL_BEATS
  rmSync(peerDir, { recursive: true, force: true })
})

describe('pickPanelPort', () => {
  it('rejects when the poll window ends with fewer ports than peers, naming the ports, the files, and the count',
    async () => {
      const picked = pickPanelPort(3)
      await expect(picked).rejects.toThrow(String(STUB_PEER_PORT))
      await expect(picked).rejects.toThrow(STUB_PEER_FILE)
      await expect(picked).rejects.toThrow(/of 3 suite ports/)
      await expect(picked).rejects.toThrow(peerDir)
    })

  it('returns a port when the window saw no sibling registration at all: a lone suite shares nothing',
    async () => {
      // The guard that keeps a serially scheduled fork pool (CI) green: short of peers, yes, but with no
      // sibling registered there is no suite this port could be shared with.
      rmSync(join(peerDir, STUB_PEER_FILE))
      await expect(pickPanelPort(2)).resolves.toBeGreaterThan(0)
    })
})
