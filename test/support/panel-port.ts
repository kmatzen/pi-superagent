import { createServer } from 'node:net'

// A band per suite, because a probe must close before the child router binds, and the kernel re-issues a freed port to whoever asks next.
export async function pickPanelPort(base: number, span: number): Promise<number> {
  for (let tryNo = 0; tryNo < 60; tryNo++) {
    const port = base + Math.floor(Math.random() * span)
    if (await isFree(port)) return port
  }
  throw new Error(`no free panel port in ${base}..${base + span} after 60 tries`)
}

function isFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)))
  })
}
