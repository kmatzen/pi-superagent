import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const plist = readFileSync(join(import.meta.dirname, '..', 'launchd', 'com.example.superagent-health.plist'), 'utf8')

describe('launchd/com.example.superagent-health.plist', () => {
  it('asks the script for the remedy, instead of guessing one from a failing status', () => {
    expect(plist).toMatch(/superagent --respect-stop remedy/)
    // The mapping (1 start · 2 restart · 0, 3, 4 nothing) lives in scripts/superagent, where a test can run
    // it. A job that shells `status || start` cannot express "restart a router that is up and not beating",
    // and `start` refuses a running router: the stall was a loud no-op every five minutes.
    expect(plist).not.toMatch(/--respect-stop (status|start|restart)\b/)
  })

  it('runs the installed superagent command, not a script in one particular checkout', () => {
    // The job installed on the box this was written on (2026-11-09) runs `cd $HOME/git/pi-superagent` and then
    // ./scripts/superagent, which checks and heals whatever repository that path names today, and predates
    // the remedy mapping. This test is what says so; the fix is to re-render this file and reload the job.
    expect(plist).not.toMatch(/scripts\/superagent<|cd "/)
    expect(plist).toMatch(/superagent --respect-stop remedy/)
  })

  it('keeps a deliberate stop deliberate, and never runs as a KeepAlive pair with the router', () => {
    expect(plist).toContain('--respect-stop')
    expect(plist).not.toMatch(/<key>KeepAlive<\/key>/)
    expect(plist).toMatch(/<key>StartInterval<\/key><integer>\d+<\/integer>/)
    expect(plist).toMatch(/superagent backup/) // the daily database copy rides the five-minute job
  })

  it('lets the remedy exit code reach launchd, so the code contract is readable by the scheduler', () => {
    // The logger pipelines used to swallow it: the job always exited 0, and "each code keeps one meaning,
    // so a scheduled check can act on it" (scripts/superagent) was a contract nothing could read (audit
    // 2026-11-11). pipefail carries remedy's code past the logger; exit "$rc" makes it the job's own.
    expect(plist).toMatch(/set -o pipefail; superagent --respect-stop remedy/)
    expect(plist).toMatch(/rc=\$\?; superagent backup/)
    expect(plist).toMatch(/exit "\$rc"/)
  })

  it('names herdr, node and pi on the job PATH, because launchd hands a job an empty one', () => {
    const path = plist.match(/<key>PATH<\/key><string>([^<]+)<\/string>/)?.[1] ?? ''
    expect(path).toContain('/opt/homebrew/bin')
    expect(path).toContain('/.npm-global/bin')
    expect(plist).toMatch(/<key>HOME<\/key><string>[^<]+<\/string>/)
  })

  it('writes its own log, so a silent restart loop is at least visible somewhere', () => {
    expect(plist).toMatch(/StandardOutPath[\s\S]*superagent-health\.log/)
    expect(plist).toMatch(/StandardErrorPath[\s\S]*superagent-health\.log/)
  })

  it('dates every line it logs, because launchd does not, and a repeating remedy must read as one', () => {
    expect(plist).toMatch(/date -u \+%FT%TZ/)
  })

  it('is XML a plist parser accepts: the double hyphen is forbidden inside a comment', () => {
    for (const comment of plist.match(/<!--[\s\S]*?-->/g) ?? []) {
      expect(comment.slice(4, -3), comment.slice(0, 60)).not.toContain('--')
    }
  })
})

// The cases above read the shipped file; the installed job is the artifact that heals the box, so these drive check/install against a fake launchctl.
const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'superagent')
const FAKE_LAUNCHCTL = join(import.meta.dirname, 'fixtures', 'fake-launchctl')
chmodSync(FAKE_LAUNCHCTL, 0o755) // a checkout that lost the bit, the way fixtures/fake-herdr needed

describe('superagent launchd check / install', () => {
  const dirs: string[] = []
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
  const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'launchd-job-')); dirs.push(d); return d }

  // The stale install the guide records as healing nothing: a `cd` into a checkout plus a `status` remedy.
  const staleJob = (home: string) => `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>com.example.superagent-health</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-c</string>
    <string>cd ${home}/git/pi-superagent &amp;&amp; ./scripts/superagent status</string>
  </array>
</dict>
</plist>
`
  const installed = (home: string) => join(home, 'Library', 'LaunchAgents', 'com.example.superagent-health.plist')
  const installStale = (home: string) => {
    mkdirSync(dirname(installed(home)), { recursive: true })
    writeFileSync(installed(home), staleJob(home))
  }
  const run = (home: string, args: string[], extra: Record<string, string> = {}) =>
    spawnSync(SCRIPT, ['--state', tmp(), ...args], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { ...process.env, HOME: home, PI_SUPERAGENT_LAUNCHCTL: FAKE_LAUNCHCTL, FAKE_LAUNCHCTL_DIR: join(home, 'launchctl'), ...extra },
    })
  const say = (r: ReturnType<typeof run>) => `${r.stdout}${r.stderr}`

  it('refuses a stale installed job, naming the installed command and the shipped one', () => {
    const home = tmp()
    installStale(home)
    const r = run(home, ['launchd', 'check'])
    expect(r.status, say(r)).toBe(1)
    expect(say(r)).toContain(`cd ${home}/git/pi-superagent && ./scripts/superagent status`) // the installed spelling
    expect(say(r)).toContain('superagent --respect-stop remedy') // the shipped spelling
  }, 30000) // Its own budget: one spawn of scripts/superagent is 90 ms idle, 2.5 s under a full-suite run (measured 2026-12-27), and the 5 s default loses it at the box's core count.

  it('names a box with no job installed, and points at the command that fixes it', () => {
    const home = tmp()
    const r = run(home, ['launchd', 'check'])
    expect(r.status, say(r)).toBe(1)
    expect(say(r)).toContain('launchd install')
  }, 30000) // Same budget as its neighbours: every case here spawns the script.

  it('install renders with HOME, boots out the stale job before it bootstraps, and check is clean after', () => {
    const home = tmp()
    installStale(home)
    const first = run(home, ['launchd', 'install'])
    expect(first.status, say(first)).toBe(0)
    expect(say(first)).toContain(installed(home))
    const rendered = readFileSync(installed(home), 'utf8')
    expect(rendered).toContain('--respect-stop remedy')
    expect(rendered, 'launchd expands neither ~ nor $HOME, so the file on disk carries the home').not.toContain('__HOME__')
    expect(rendered).toContain(home)
    const calls = readFileSync(join(home, 'launchctl', 'calls'), 'utf8')
    expect(calls.indexOf('bootout')).toBeGreaterThanOrEqual(0)
    expect(calls.indexOf('bootout'), calls).toBeLessThan(calls.indexOf('bootstrap'))
    const after = run(home, ['launchd', 'check'])
    expect(after.status, say(after)).toBe(0)
    expect(say(after)).toContain(installed(home)) // the clean answer prints the rendered path
  }, 30000) // Two spawns (install, then check) inside the 5 s default: timed out at 6.6 s under a full-file run (2026-12-27).

  it('compares the job launchctl has loaded, not only the file on disk', () => {
    const home = tmp()
    expect(run(home, ['launchd', 'install']).status).toBe(0) // the file on disk is the shipped one
    const loaded = JSON.stringify(['/bin/bash', '-c', 'cd /Users/dev/git/pi-superagent && ./scripts/superagent status'])
    const r = run(home, ['launchd', 'check'], { FAKE_LAUNCHCTL_ARGS: loaded })
    expect(r.status, say(r)).toBe(1)
    expect(say(r)).toContain('cd /Users/dev/git/pi-superagent && ./scripts/superagent status')
    expect(say(r)).toContain('superagent --respect-stop remedy')
  }, 30000) // Three spawns (install, check with a fake loaded job) inside the 5 s default: timed out at 5.4 s under a full-file run (2026-12-27).

  it('refuses a loaded job that runs no remedy, even with no checkout path involved', () => {
    const home = tmp()
    expect(run(home, ['launchd', 'install']).status).toBe(0)
    const r = run(home, ['launchd', 'check'], { FAKE_LAUNCHCTL_ARGS: JSON.stringify(['/usr/local/bin/superagent', 'status']) })
    expect(r.status, say(r)).toBe(1)
    expect(say(r)).toContain('/usr/local/bin/superagent status')
    expect(say(r)).toContain('--respect-stop remedy')
  }, 30000) // Two spawns inside the 5 s default: timed out at 5.6 s under a full-file run (2026-12-27).
})
