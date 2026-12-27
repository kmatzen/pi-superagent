import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const ROOT = join(import.meta.dirname, '..')
const plist = readFileSync(join(ROOT, 'launchd', 'com.example.superagent-health.plist'), 'utf8')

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

// superagent doctor reads the job the box INSTALLED; nothing read it before, and the 2026-11-09 job below exits 0 on a stall.

const SCRIPT = join(ROOT, 'scripts', 'superagent')
const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'sa-doctor-')); dirs.push(d); return d }

// PATH leads with a launchctl that exits 1 — the box's "no live job" answer — so cases read the plist under their own HOME, not a macOS dev box's real job.
const noLiveJob = (): string => {
  const bin = tmp()
  writeFileSync(join(bin, 'launchctl'), '#!/bin/sh\nexit 1\n')
  chmodSync(join(bin, 'launchctl'), 0o755)
  return bin
}

const installPlist = (home: string, body: string) => {
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true })
  writeFileSync(join(home, 'Library', 'LaunchAgents', 'com.example.superagent-health.plist'), body)
}

const doctorRun = (home: string, bin: string) => spawnSync(SCRIPT, ['doctor'], {
  encoding: 'utf8',
  env: { ...process.env, HOME: home, PI_SUPERAGENT_STATE: join(home, 'state'), PATH: `${bin}:${process.env.PATH ?? ''}` },
})
const say = (r: ReturnType<typeof doctorRun>) => `${r.stdout}${r.stderr}`

const healthPlist = (command: string, path: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.example.superagent-health</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>-c</string>
    <string>${command}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${path}</string>
  </dict>
</dict>
</plist>
`

// Why .npm-global/bin: the shipped template's PATH resolves superagent from __HOME__/.npm-global/bin.
const renderShipped = (home: string) => plist.replaceAll('__HOME__', home)
const putOnJobPath = (home: string, ...names: string[]) => {
  const bin = join(home, '.npm-global', 'bin')
  mkdirSync(bin, { recursive: true })
  for (const n of names) { writeFileSync(join(bin, n), '#!/bin/sh\ntrue\n'); chmodSync(join(bin, n), 0o755) }
}

describe('superagent doctor — reads the installed health job', () => {
  it('refuses the job that cds into a checkout and runs ./scripts/superagent, naming cd and the path', () => {
    const home = tmp()
    installPlist(home, healthPlist('cd "$HOME/git/pi-superagent" &amp;&amp; ./scripts/superagent remedy', '/usr/bin:/bin'))
    const r = doctorRun(home, noLiveJob())
    expect(r.status, say(r)).not.toBe(0)
    expect(say(r)).toContain('cd')
    expect(say(r)).toContain('scripts/superagent')
    expect(say(r)).toContain('launchctl bootstrap')
  })

  it('accepts the shipped template rendered the way the runbook renders it', () => {
    const home = tmp()
    putOnJobPath(home, 'superagent', 'pi', 'herdr')
    installPlist(home, renderShipped(home))
    const r = doctorRun(home, noLiveJob())
    expect(r.status, say(r)).toBe(0)
  })

  it('refuses a job whose PATH no longer resolves superagent, naming PATH', () => {
    const home = tmp()
    putOnJobPath(home, 'superagent', 'pi', 'herdr')
    installPlist(home, renderShipped(home).replace(`:${home}/.npm-global/bin`, ''))
    const r = doctorRun(home, noLiveJob())
    expect(r.status, say(r)).not.toBe(0)
    expect(say(r)).toContain('PATH')
    expect(say(r)).toContain('superagent')
  })

  it('reads the live job from launchctl print, where the box can answer', () => {
    const home = tmp() // no plist anywhere: only what launchctl prints
    const live = [
      'gui/501/com.example.superagent-health = {',
      '\tstate = not running',
      '',
      '\tprogram arguments = (',
      '\t\t/bin/bash',
      '\t\t-c',
      '\t\t"cd \\"$HOME/git/pi-superagent\\" && ./scripts/superagent remedy"',
      '\t)',
      '',
      '\tenvironment = {',
      '\t\tPATH => "/usr/bin:/bin"',
      '\t\tHOME => "/Users/example"',
      '\t}',
      '}',
    ].join('\n')
    const bin = tmp()
    writeFileSync(join(bin, 'launchctl'), `#!/bin/sh\ncat <<'LIVE'\n${live}\nLIVE\n`)
    chmodSync(join(bin, 'launchctl'), 0o755)
    const r = doctorRun(home, bin)
    expect(r.status, say(r)).not.toBe(0)
    expect(say(r)).toContain('cd')
    expect(say(r)).toContain('scripts/superagent')
  })
})
