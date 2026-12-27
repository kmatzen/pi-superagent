import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

// doctor reads the job that is INSTALLED; every test above reads the shipped template. The box this was
// written on ran `cd $HOME/git/pi-superagent && ./scripts/superagent` every five minutes, healing nothing,
// while every template test stayed green (agent-inbox#2141).
const LABEL = 'com.example.superagent-health'
const SCRIPT = join(ROOT, 'scripts', 'superagent')
const homes: string[] = []
afterAll(() => { for (const d of homes) rmSync(d, { recursive: true, force: true }) })

function homeWithJob(plistBody: string, bins: string[]): string {
  const home = mkdtempSync(join(tmpdir(), 'sa-doctor-'))
  homes.push(home)
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true })
  writeFileSync(join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`), plistBody)
  const bin = join(home, '.npm-global', 'bin')
  mkdirSync(bin, { recursive: true })
  for (const b of bins) writeFileSync(join(bin, b), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  return home
}

function runDoctor(home: string) {
  return spawnSync('bash', [SCRIPT, 'doctor'], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
    timeout: 30_000,
  })
}
const say = (r: ReturnType<typeof runDoctor>) => `${r.stdout}${r.stderr}`

const plantedPlist = (command: string, pathValue: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>-c</string><string>${command}</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>${pathValue}</string></dict>
</dict>
</plist>
`

describe('superagent doctor reads the installed job, not the template', () => {
  it('refuses the 2026-11-09 job: a cd and the checkout script, naming both fields', () => {
    // the command decoded by plistlib reads: cd "/home/whoever/git/pi-superagent" && ./scripts/superagent remedy
    const command = 'cd "/home/whoever/git/pi-superagent" &amp;&amp; ./scripts/superagent remedy'
    const home = homeWithJob(plantedPlist(command, '/usr/bin:/bin'), [])
    const r = runDoctor(home)
    expect(r.status, say(r)).not.toBe(0)
    const out = say(r)
    expect(out, out).toMatch(/cd/)
    expect(out, out).toMatch(/scripts\/superagent/)
    expect(out, out).toContain('launchctl bootstrap') // the refusal carries the command that fixes it
  })

  it('accepts the rendered shipped template, because the shipped job is what a good install looks like', () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-doctor-'))
    homes.push(home)
    const rendered = plist.replaceAll('__HOME__', home)
    mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true })
    writeFileSync(join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`), rendered)
    const bin = join(home, '.npm-global', 'bin') // a PATH directory the template declares
    mkdirSync(bin, { recursive: true })
    for (const b of ['superagent', 'pi', 'herdr']) writeFileSync(join(bin, b), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const r = runDoctor(home)
    expect(r.status, say(r)).toBe(0)
  })

  it('refuses a job whose PATH no longer resolves superagent, the fault an nvm-installed npm leaves', () => {
    const home = mkdtempSync(join(tmpdir(), 'sa-doctor-'))
    homes.push(home)
    // the shipped template's PATH minus ~/.npm-global/bin, where the stub superagent lives
    const rendered = plist.replaceAll('__HOME__', home).replace(`:${home}/.npm-global/bin`, '')
    mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true })
    writeFileSync(join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`), rendered)
    const bin = join(home, '.npm-global', 'bin')
    mkdirSync(bin, { recursive: true })
    for (const b of ['superagent', 'pi', 'herdr']) writeFileSync(join(bin, b), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    const r = runDoctor(home)
    expect(r.status, say(r)).not.toBe(0)
    const out = say(r)
    expect(out, out).toMatch(/PATH/)
    expect(out, out).toMatch(/superagent/)
    expect(out, out).toContain('launchctl bootstrap')
  })
})
