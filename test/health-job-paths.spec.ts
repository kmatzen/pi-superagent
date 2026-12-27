import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// Prose-to-code contract audited by agent-inbox#2142: prose promised a unit and a cadence the shipped tree did not keep.

const ROOT = join(import.meta.dirname, '..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

const tracked = new Set(
  execFileSync('git', ['ls-files'], { cwd: ROOT, encoding: 'utf8' }).split('\n').filter(Boolean),
)
const topLevelDirs = new Set([...tracked].map((p) => p.split('/')[0] ?? p))

// Allow-list of paths naming ANOTHER repository's files; honest only where the prose quotes that repo ("upstream's", "beads'").
const FOREIGN: Record<string, string> = {
  'docs/005-panel.md': "upstream pi-coding-agent's panel doc, named as \"upstream's docs/005-panel.md\" in scripts/superagent",
  'docs/architecture/index.md': "the beads repository's architecture doc, named as beads' own doc in docs/evaluation-beads-task-layer.md",
  'scripts/deploy.sh': "an example of a malformed `Target repo:` value in docs/operator-guide.md — an illustration of a path, not a path of this repository",
}

// The lookbehind drops home/relative/npm-scope positions; the extension floor drops `owner/repo` GitHub targets.
const REPO_PATH = /(?<![A-Za-z0-9_./~$@-])([A-Za-z0-9_.@-]+\/[A-Za-z0-9_.@+/-]+\.[A-Za-z0-9]+)(?![A-Za-z0-9])/g

export function untrackedRepoPaths(
  text: string,
  trackedSet: Set<string> = tracked,
  tops: Set<string> = topLevelDirs,
): string[] {
  // Paragraph join: prose wraps, and a path split across a wrap is exactly the audited promise (#2142 quoted one).
  const joined = text.replace(/\n#\s*/g, ' ').replace(/\n/g, ' ')
  const found = new Set<string>()
  for (const m of joined.matchAll(REPO_PATH)) {
    const path = m[1]
    if (!path) continue
    if (!tops.has(path.split('/')[0] ?? path)) continue
    if (trackedSet.has(path) || FOREIGN[path]) continue
    found.add(path)
  }
  return [...found]
}

const scannedFiles = [...tracked].filter((f) => f.startsWith('scripts/') || f.startsWith('docs/'))
const systemdUnits = readdirSync(join(ROOT, 'systemd')).sort()
const plists = readdirSync(join(ROOT, 'launchd')).filter((f) => f.endsWith('.plist'))
const plainService = 'systemd/superagent-router-watch.service'
const plainTimer = 'systemd/superagent-router-watch.timer'

const numericSettings = (text: string, key: string): number[] =>
  [...text.matchAll(new RegExp(`^${key}=(\\d+)$`, 'gm'))].map((m) => Number(m[1]))

const systemdIntervals = systemdUnits
  .filter((f) => f.endsWith('.timer'))
  .flatMap((f) => numericSettings(read(join('systemd', f)), 'OnUnitActiveSec'))
const plistInterval = Number(
  read('launchd/com.example.superagent-health.plist').match(/<key>StartInterval<\/key><integer>(\d+)<\/integer>/)?.[1] ?? 0,
)
const script = read('scripts/superagent')
const scriptJoined = script.replace(/\n#\s*/g, ' ').replace(/\n/g, ' ')
const proseCadences = [...scriptJoined.matchAll(/\bevery (\d+) s\b/g)].map((m) => Number(m[1]))

describe('repo-shaped paths named in scripts/* and docs/*', () => {
  it('are all files git tracks — a comment cannot promise a path the repository does not ship', () => {
    const missing = scannedFiles
      .flatMap((f) => untrackedRepoPaths(read(f)).map((p) => `${f}: ${p}`))
    expect(missing, 'prose names these paths; `git ls-files` does not list them').toEqual([])
  })

  it('catches the audited fault: the header promising a timer git does not list', () => {
    // The audited tree's tracked set had no plain pair; the predicate must name that gap, not wave it through.
    const auditedHeader =
      '# one-minute health job (systemd/superagent-router-watch.timer, launchd/ on macOS) is what brings back a router'
    const trackedWithoutThePair = new Set([...tracked].filter((f) => f !== plainTimer && f !== plainService))
    expect(untrackedRepoPaths(auditedHeader, trackedWithoutThePair, topLevelDirs)).toEqual([plainTimer])
  })

  it('does not fire on home paths, tmp paths, URLs, npm scopes or owner/repo mentions', () => {
    const prose =
      'logs go to /tmp/superagent-health.log and ~/.config/systemd/user, from $HOME/.npm-global/bin, ' +
      'see https://github.com/kmatzen/pi-superagent and the peer @earendil-works/pi-coding-agent, ' +
      'target owner/repo, docs/cli-reference/{ready,merge-slot} braces'
    expect(untrackedRepoPaths(prose)).toEqual([])
  })
})

describe('one health unit per supported kernel', () => {
  it('ships the Linux pair under systemd/ at the names the script header promises', () => {
    for (const unit of systemdUnits) {
      expect(unit, 'systemd/ carries one health unit family: superagent-router-watch, plain and templated')
        .toMatch(/^superagent-router-watch(@)?\.(service|timer)$/)
    }
    for (const rel of [plainService, plainTimer]) expect(tracked.has(rel), `${rel} must be shipped`).toBe(true)
  })

  it('ships exactly one Darwin health job, the launchd plist', () => {
    expect(plists).toEqual(['com.example.superagent-health.plist'])
  })
})

describe('prose cadence equals the shipped interval', () => {
  it('keeps every "every N s" in scripts/superagent equal to every health unit interval', () => {
    // Regression this exists for: main's header promised 60 s while its remedy comment said "every 300 s".
    expect(proseCadences.length).toBeGreaterThan(0)
    expect(systemdIntervals.length).toBeGreaterThan(0)
    expect(plistInterval).toBeGreaterThan(0)
    const intervals = [...systemdIntervals, plistInterval]
    for (const c of proseCadences) for (const i of intervals) expect(c, `prose says ${c} s, units run every ${i} s`).toBe(i)
  })

  it('binds the header line that makes the recovery promise to the plain timer', () => {
    const header = script.slice(0, script.indexOf('set -uo pipefail')).replace(/\n#\s*/g, ' ')
    expect(header).toMatch(/systemd\/superagent-router-watch\.timer/)
    expect(header).toMatch(/\bevery 60 s\b/)
  })
})

describe('the plain pair runs the pass launchd runs', () => {
  // Lazy read: the pre-fix tree lacks the pair, and a module-load ENOENT would collapse the suite to one unnamed red.
  const service = () => (tracked.has(plainService) ? read(plainService) : '')
  const timer = () => (tracked.has(plainTimer) ? read(plainTimer) : '')

  it('runs the remedy and rides the daily backup on it, keeping the exit-code contract first', () => {
    expect(service()).toMatch(/superagent --respect-stop remedy/)
    expect(service(), 'a unit that guessed its own verb could not express "restart a router that is up and not beating"')
      .not.toMatch(/--respect-stop (status|start|restart)\b/)
    expect(service()).toMatch(/superagent backup/)
    expect(service(), 'remedy\'s code is the job\'s code; backup rides it, as the plist does with exit "$rc"')
      .toMatch(/rc=\$\?; superagent backup; exit "\$rc"/)
  })

  it('names the restart cooldown the remedy is capped by, at the value the script defaults to', () => {
    const unitValue = Number(service().match(/^Environment=PI_SUPERAGENT_RESTART_COOLDOWN_MIN=(\d+)$/m)?.[1] ?? -1)
    const scriptDefault = Number(script.match(/knob_number PI_SUPERAGENT_RESTART_COOLDOWN_MIN "\$\{PI_SUPERAGENT_RESTART_COOLDOWN_MIN:-(\d+)\}" (\d+)/)?.[2])
    expect(unitValue, 'the knob contract lives in scripts/superagent; the unit names the value the scheduler runs with')
      .toBe(scriptDefault)
  })

  it('is a user unit with a login PATH, the herdr Wants, and a timeout that outlives a panel wait', () => {
    expect(service()).toMatch(/^Environment=PATH=.*\.npm-global\/bin/m)
    expect(service()).toMatch(/^Wants=herdr\.service$/m)
    expect(service()).toMatch(/^StandardOutput=journal$/m)
    expect(service(), 'the timer is what a person enables; the pass carries no [Install]').not.toMatch(/^\[Install\]$/m)
    const readyWait = Number(script.match(/PI_SUPERAGENT_READY_WAIT:?-(\d+)/)?.[1] ?? 0)
    expect(readyWait).toBeGreaterThan(0)
    const timeout = numericSettings(service(), 'TimeoutStartSec')[0] ?? 0
    expect(timeout, `a pass may wait READY_WAIT=${readyWait}s for the panel, and passes must not overlap`).toBeGreaterThanOrEqual(readyWait)
    expect(timeout).toBeLessThan(600)
  })

  it('is armed by a timer whose interval is the promise, tight and catch-up-free', () => {
    expect(timer()).toMatch(/^Unit=superagent-router-watch\.service$/m)
    expect(timer()).toMatch(/^WantedBy=timers\.target$/m)
    expect(timer()).toMatch(/^AccuracySec=1s$/m)
    expect(numericSettings(timer(), 'OnUnitActiveSec'), 'the number the prose quotes').toEqual([plistInterval])
    expect(timer()).not.toMatch(/^Persistent=true$/m)
  })

  it('parses as unit files, systemd-analyze verify', () => {
    if (spawnSync('systemd-analyze', ['--version'], { encoding: 'utf8' }).status !== 0) return
    const files = ['service', 'timer'].map((k) => join(ROOT, 'systemd', `superagent-router-watch.${k}`))
    if (!files.every((f) => existsSync(f))) {
      expect(tracked.has(plainService), 'the plain pair must ship before it can be verified').toBe(true)
      return
    }
    const verified = spawnSync('systemd-analyze', ['verify', ...files], { encoding: 'utf8' })
    expect(verified.status, verified.stderr).toBe(0)
    expect(verified.stderr, 'a warning naming our own unit is a fault in it, whatever the exit code says')
      .not.toMatch(/superagent-router-watch/)
  })
})

describe('the install stanza finds its units in the package', () => {
  it('ships systemd/ in files, because the operator guide copies from systemd/ in the package', () => {
    const pkg = JSON.parse(read('package.json'))
    expect(pkg.files).toContain('systemd')
  })
})
