import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const UNIT_DIR = join(import.meta.dirname, '..', 'systemd')
const service = readFileSync(join(UNIT_DIR, 'superagent-router-watch@.service'), 'utf8')
const timer = readFileSync(join(UNIT_DIR, 'superagent-router-watch@.timer'), 'utf8')
const script = readFileSync(join(import.meta.dirname, '..', 'scripts', 'superagent'), 'utf8')
const guide = readFileSync(join(import.meta.dirname, '..', 'docs', 'operator-guide.md'), 'utf8')

const settings = (text: string, key: string): number[] =>
  [...text.matchAll(new RegExp(`^${key}=(\\d+)$`, 'gm'))].map((m) => Number(m[1]))

describe('systemd/superagent-router-watch@.service + @.timer', () => {
  it('asks the script for the remedy, the way launchd does, and never guesses a verb from a status', () => {
    expect(service).toMatch(/superagent --state %f --respect-stop remedy/)
    expect(service, 'a unit that guessed its own verb could not express "restart a router that is up and not beating"')
      .not.toMatch(/--respect-stop (status|start|restart)\b/)
    expect(script).toMatch(/^\s*remedy\)/m)
  })

  it('runs the installed superagent command, not a script in one particular checkout', () => {
    expect(service).not.toMatch(/cd "\$HOME|\.\/scripts\/superagent/)
    expect(service).toMatch(/Environment=PATH=.*\.npm-global\/bin/)
  })

  it('is one pass per state directory, so a box with two lanes heals both', () => {
    expect(service).toMatch(/^ExecStart=.*--state %f/m)
    expect(timer).toMatch(/^Unit=superagent-router-watch@%i\.service$/m)
    expect(timer).toMatch(/^WantedBy=timers\.target$/m)
    expect(service).not.toMatch(/^WantedBy=/m)
  })

  it('comes back inside the two minutes a SIGKILLed router is promised, and says how tightly', () => {
    for (const value of [...settings(timer, 'OnBootSec'), ...settings(timer, 'OnUnitActiveSec')]) {
      expect(value).toBeLessThanOrEqual(60)
    }
    expect(timer, 'systemd defaults to a one-minute window, which stretches a 60 s timer to 120 s of quiet')
      .toMatch(/^AccuracySec=1s$/m)
    expect(timer, 'a health pass has no missed occurrence to catch up on').not.toMatch(/^Persistent=true$/m)
  })

  it('refuses to overlap itself, because a start waits a minute for the panel to answer', () => {
    const readyWait = Number(script.match(/PI_SUPERAGENT_READY_WAIT:?-(\d+)/)?.[1] ?? 0)
    expect(readyWait).toBeGreaterThan(0)
    const timeout = settings(service, 'TimeoutStartSec')[0] ?? 0
    expect(timeout, `a pass may wait READY_WAIT=${readyWait}s for the panel, and a second pass must not start a router beside the first`).toBeGreaterThanOrEqual(readyWait)
    expect(timeout).toBeLessThan(600)
  })

  it('is a user unit, because a router writes the worktrees and credentials of the person who owns them', () => {
    expect(service).not.toMatch(/^\[Install\]$/m)
    expect(service).toMatch(/^Wants=herdr\.service$/m)
    expect(service).toMatch(/^StandardOutput=journal$/m)
  })

  it('parses as a unit file, at the instance name the guide tells an operator to type', () => {
    if (spawnSync('systemd-analyze', ['--version'], { encoding: 'utf8' }).status !== 0) return
    const state = '/home/u/.pi/superagent'
    const instance = spawnSync('systemd-escape', ['--path', state], { encoding: 'utf8' }).stdout.trim()
    expect(instance).toMatch(/pi-superagent$/)
    const dir = mkdtempSync(join(tmpdir(), 'router-watch-units-'))
    try {
      const files = ['service', 'timer'].map((kind) => {
        const file = join(dir, `superagent-router-watch@${instance}.${kind}`)
        copyFileSync(join(UNIT_DIR, `superagent-router-watch@.${kind}`), file)
        return file
      })
      const verified = spawnSync('systemd-analyze', ['verify', ...files], { encoding: 'utf8' })
      expect(verified.status, verified.stderr).toBe(0)
      expect(verified.stderr, 'a warning naming our own unit is a fault in it, whatever the exit code says')
        .not.toMatch(/superagent-router-watch/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('is the file the script header promises, and the one the operator guide installs', () => {
    expect(script).toMatch(/superagent-router-watch@/)
    expect(guide).toMatch(/superagent-router-watch@/)
    expect(guide).toMatch(/systemd-escape --path/)
    expect(guide).toMatch(/systemctl --user enable --now/)
    expect(guide, 'the interval a person is told to install is the interval the timer ships with').toMatch(/60/)
  })
})
