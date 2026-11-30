import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The engine reads PI_SUPERAGENT_* from the shell; inheriting them makes the suite test a live engine.
const keys = Object.keys(process.env).filter(k => k.startsWith('PI_SUPERAGENT_'))
for (const k of keys) delete process.env[k]

// A worker on this fleet runs inside a herdr pane, so HERDR_ENV, HERDR_SOCKET_PATH, HERDR_BIN_PATH, HERDR_TAB_ID,
// HERDR_WORKSPACE_ID and HERDR_PANE_ID are in its shell, and every spec that spawns the script under test
// spreads ...process.env into it. The stub below hides `herdr` *by name* only: a pane's HERDR_BIN_PATH is an
// absolute path to the real binary, which walks straight past PATH, and on the real one its stale-tab sweep
// closed the live router's worker tabs. The pane's variables stay in the pane.
export function scrubPaneEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const leaked = Object.keys(env).filter(k => k.startsWith('HERDR_'))
  for (const k of leaked) delete env[k]
  return leaked
}
export const paneKeysScrubbed = scrubPaneEnv()

const stub = mkdtempSync(join(tmpdir(), 'suite-stub-bin-'))

// A router built from the environment reaches herdr by name, and on the real one its stale-tab sweep closed the
// live router's worker tabs: on the suite's PATH, `herdr` is a stub that refuses every call.
writeFileSync(join(stub, 'herdr'), '#!/bin/sh\necho \'{"error":{"code":"test_suite","message":"tests never call the real herdr"}}\' >&2\nexit 1\n')
chmodSync(join(stub, 'herdr'), 0o755)

/** One line per `gh` call the suite made, so a test can prove the stub was reached and count the calls. */
export const suiteGhCalls = join(stub, 'gh.calls')

// Refuses as the real CLI does with no GH_TOKEN (exit 4), so src/'s failure path stays under test, only instantly.
writeFileSync(join(stub, 'gh'), '#!/bin/sh\n'
  + '# The gh stand-in for the suite. A spec that needs gh to answer puts its own bin ahead of this one, or names\n'
  + '# it absolutely with ghBin. Every call is recorded, so a test can count the calls the suite really made.\n'
  + `printf '%s\\n' "gh $*" >> '${suiteGhCalls}' 2>/dev/null\n`
  + 'echo \'gh: To use GitHub CLI in this context, set the GH_TOKEN environment variable.\' >&2\n'
  + 'exit 4\n')
chmodSync(join(stub, 'gh'), 0o755)
process.env.PATH = `${stub}:${process.env.PATH ?? ''}`
