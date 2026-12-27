import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { checkoutRepository, DELEGATION_TOOLS, decideToolCall, parallelFanout, prepareWorkspace, routeOwnerCredential, scratchPathProblems, setupProblems, signalProblems, ticketWriteProblems, WorkspaceError, longWait } from '../src/pi/workspace.ts'
import { workerToolPolicy } from '../src/pi/worker-role.ts'

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'pi-ws-')); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

describe('the worker environment', () => {
  it('binds relative paths to the workspace like absolute ones', () => {
    const policy = { blocked: ['gh'], workspace: '/ws/t1' }
    expect(decideToolCall({ toolName: 'write', args: { path: '../../.ssh/authorized_keys' } }, policy)).toBeDefined()
    expect(decideToolCall({ toolName: 'edit', args: { path: 'src/main.ts' } }, policy)).toBeUndefined()
  })
  it('blocks blocked commands through absolute paths and backticks', () => {
    const policy = { blocked: ['gh'], workspace: '/ws/t1' }
    expect(decideToolCall({ toolName: 'bash', args: { command: '/usr/bin/gh pr merge main' } }, policy)).toBeDefined()
    expect(decideToolCall({ toolName: 'bash', args: { command: '`which gh` api repos/x/y/issues' } }, policy)).toBeDefined()
    expect(decideToolCall({ toolName: 'bash', args: { command: 'git status' } }, policy)).toBeUndefined()
  })
  it('prepares a directory per ticket with the ticket variables set', () => {
    const root = tmp()
    const w = prepareWorkspace({ root, ticketId: 'TK-1', stateDir: root, prepare: 'echo "$PI_SUPERAGENT_TICKET in $PI_SUPERAGENT_DIR" > prepared.txt' })
    expect(readFileSync(join(w.dir, 'prepared.txt'), 'utf8')).toContain('TK-1 in')
    expect(w.dir).toBe(join(root, 'TK-1'))
  })

  it('refuses a repository that is not one owner and one name', async () => {
    const root = tmp()
    const w = prepareWorkspace({ root, ticketId: 'TK-9', stateDir: root })
    for (const bad of ['../evil', 'org/..', 'org/.', '/repo', 'repo', 'org/repo/extra', 'org/repo;rm -rf /', 'org/_', 'ORG/REPO ']) {
      await expect(checkoutRepository(w, bad, 'TK-9'), bad).rejects.toThrow(/invalid GitHub repository/)
    }
  })

  it('publishes a complete ticket clone, retries failed clones and preserves edits on resume', async () => {
    const root = tmp()
    const source = join(root, 'source')
    execFileSync('git', ['init', '-q', source])
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'seed'], { cwd: source })
    const workspace = prepareWorkspace({ root, ticketId: 'TK-1', stateDir: root })
    const gh = join(root, 'gh')
    vi.stubEnv('PATH', `${root}:${process.env.PATH}`)
    try {
      writeFileSync(gh, '#!/bin/sh\ntouch partial; exit 1\n', { mode: 0o755 })
      await expect(checkoutRepository(workspace, 'org/repo', 'TK-1')).rejects.toThrow(/cannot prepare/)
      expect(existsSync(join(workspace.dir, 'partial'))).toBe(false)
      writeFileSync(gh, `#!/bin/sh\n[ "$3" = github.com/org/repo ] && git clone -q "${source}" .\n`)
      await checkoutRepository(workspace, 'org/repo', 'TK-1')
      // Enterprise-managed accounts carry an underscore, and they are the accounts this board runs on.
      writeFileSync(gh, `#!/bin/sh\n[ "$3" = github.com/acme_corp/super-agent-board ] && git clone -q "${source}" .\n`)
      await checkoutRepository(prepareWorkspace({ root, ticketId: 'TK-2', stateDir: root }), 'acme_corp/super-agent-board', 'TK-2')
      expect(execFileSync('git', ['branch', '--show-current'], { cwd: workspace.dir, encoding: 'utf8' }).trim()).toBe('superagent/TK-1')
      writeFileSync(join(workspace.dir, 'unfinished'), 'draft')
      await checkoutRepository(workspace, 'org/repo', 'TK-1')
      expect(readFileSync(join(workspace.dir, 'unfinished'), 'utf8')).toBe('draft')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('a failed prepare is the ticket\'s failure, with the command\'s own words', () => {
    const root = tmp()
    expect(() => prepareWorkspace({ root, ticketId: 'TK-2', stateDir: root, prepare: 'echo "no such remote" >&2; exit 3' }))
      .toThrowError(WorkspaceError)
    try { prepareWorkspace({ root, ticketId: 'TK-2', stateDir: root, prepare: 'echo "no such remote" >&2; exit 3' }) }
    catch (e) { expect((e as WorkspaceError).code).toBe('prepare-failed'); expect((e as WorkspaceError).message).toMatch(/no such remote/) }
  })

  it('refuses a ticket id that would escape the workspace root', () => {
    const root = tmp()
    expect(() => prepareWorkspace({ root, ticketId: '../../etc', stateDir: root })).toThrow(/refusing a workspace named/)
  })

  it('a blocked command is a shim that says what it refused, first on PATH', () => {
    const root = tmp()
    const w = prepareWorkspace({ root, ticketId: 'TK-3', stateDir: root, blockedCommands: ['gh-publish'] })
    // Non-login, the shell a worker's command runs in: a login shell's profile can replace PATH wholesale and drop the shim dir.
    const ran = spawnSync('/bin/sh', ['-c', 'gh-publish repo'], { env: { ...process.env, PATH: w.path }, encoding: 'utf8' })
    expect(ran.status).toBe(126)
    expect(ran.stderr).toMatch(/gh-publish is blocked for ticket workers/)
    expect(w.path.split(':')[0]!).toBe(join(root, 'worker-bin'))
    expect(existsSync(join(root, 'worker-bin', 'gh-publish'))).toBe(true)
    expect(statSync(join(root, 'worker-bin', 'gh-publish')).mode & 0o111).toBeTruthy()
  })

  it('the prepare script runs with the operator\'s own environment', () => {
    const root = tmp()
    const w = prepareWorkspace({ root, ticketId: 'TK-prep', stateDir: root, prepare: 'echo "$HOME" > prep-home.txt' })
    expect(readFileSync(join(w.dir, 'prep-home.txt'), 'utf8').trim()).toBe(process.env.HOME)
  })

  it('setup problems name the place a person can fix', () => {
    const root = tmp()
    expect(setupProblems({ root: join(root, 'work'), stateDir: join(root, 'nope') })).toEqual([
      { code: 'state-missing', place: 'Deployment', detail: `no state directory at ${join(root, 'nope')}` },
    ])
  })
})

describe('the worker tool-call boundary', () => {
  const policy = { blocked: ['gh', 'kubectl'], workspace: '/ws/TK-9' }
  it('a ticket worker cannot hand the work to a session the ticket does not own', () => {
    for (const tool of DELEGATION_TOOLS) {
      expect(decideToolCall({ toolName: tool, args: {} }, policy)?.deny).toContain(tool)
    }
    expect(decideToolCall({ toolName: 'subagent', args: {} }, { ...policy, allowDelegation: true })).toBeUndefined()
  })

  const allow = (call: Parameters<typeof decideToolCall>[0]) => expect(decideToolCall(call, policy)).toBeUndefined()

  it('refuses a blocked command even when it is buried in a pipeline', () => {
    expect(decideToolCall({ toolName: 'bash', args: { command: 'cd /ws/TK-9 && git status | gh pr create' } }, policy)?.deny).toMatch(/gh is blocked/)
    expect(decideToolCall({ toolName: 'bash', args: { command: 'gh pr merge 9' } }, policy)?.deny).toMatch(/gh is blocked/)
  })

  it('does not refuse a word that merely contains the name', () => {
    allow({ toolName: 'bash', args: { command: 'git log --oneline | head' } })
    allow({ toolName: 'bash', args: { command: './gh-publish-dry --check' } })
  })

  it('keeps writes inside the ticket workspace', () => {
    allow({ toolName: 'write', args: { path: '/ws/TK-9/src/a.ts' } })
    expect(decideToolCall({ toolName: 'edit', args: { path: '/Users/octocat/git/other/x.ts' } }, policy)?.deny).toMatch(/outside this ticket's workspace/)
    allow({ toolName: 'edit', args: { path: 'relative/x.ts' } })
  })
})

describe('waits that would hold a person\'s review back', () => {
  it('refuses one command that waits minutes, and lets short waits and local loops through', () => {
    // 2026-11-12: workers slept 300-600 s per command polling CI while the operator's reviews queued behind them.
    expect(longWait('sleep 300')).toMatch(/sleep 300 waits past 60 s/)
    expect(longWait('git push && sleep 2m && gh pr checks 12')).toMatch(/sleep 2m/)
    expect(longWait('gh pr checks 12 --watch')).toMatch(/a watch blocks until CI finishes/)
    expect(longWait('gh run watch 4567 --exit-status')).toMatch(/a watch blocks/)
    expect(longWait('until gh pr checks 12 | grep -q pass; do sleep 30; done')).toMatch(/a loop that polls GitHub/)
    expect(longWait('sleep 60; gh pr checks 12')).toBeUndefined()
    expect(longWait('until curl -s localhost:3000 >/dev/null; do sleep 1; done')).toBeUndefined()
    expect(longWait('echo "sleep 900 seconds is too long"'), 'a word in a string is not a sleep').toBeUndefined()
  })

  it('re-scans the payloads a wrapper runs: bash -c, sh -c, env, python -c, watch, tail -f and $(…)', () => {
    // agent-inbox#2139: a worker routed the whole sleep one layer down and the guard, reading only the outer command, let it through.
    expect(longWait("bash -c 'sleep 300' && gh pr checks")).toMatch(/sleep 300 waits past 60 s/)
    expect(longWait('sh -c "sleep 5m"')).toMatch(/sleep 5m/)
    expect(longWait("env FOO=1 bash -c 'sleep 120'")).toMatch(/sleep 120/)
    expect(longWait('python3 -c "import time; time.sleep(900)"')).toMatch(/time\.sleep\(900\)/)
    expect(longWait('watch -n5 gh pr checks')).toMatch(/watch/)
    expect(longWait('tail -f build.log')).toMatch(/tail -f/)
    expect(longWait('echo $(sleep 300)')).toMatch(/sleep 300/)
    // agent-inbox#2139: a wrapper is not a ban — step polling under the cap stays allowed.
    expect(longWait('bash -c "sleep 30; gh pr checks 12"')).toBeUndefined()
    expect(longWait('python -c "print(1)"')).toBeUndefined()
    expect(longWait('sleep 60')).toBeUndefined()
  })

  it('the guard refuses a long wait with the way to poll instead', () => {
    const verdict = decideToolCall({ toolName: 'bash', args: { command: 'sleep 600' } }, { blocked: [], workspace: '/w', allowDelegation: false })
    expect(verdict?.deny).toMatch(/one `gh pr checks`.*then `sleep 60` at most/)
  })
})

describe('a worker cannot archive work out of the box (agent-inbox#1504)', () => {
  const policy = { blocked: [], workspace: '/w', allowDelegation: false }
  const deny = (command: string) => decideToolCall({ toolName: 'bash', args: { command } }, policy)?.deny
  it('refuses git bundle create, and names the route that delivers', () => {
    expect(deny('git bundle create /tmp/x.bundle --all')).toBeDefined()
    expect(deny('cd /w/repo && git -C . bundle create ../safe.bundle main')).toBeDefined()
    expect(deny('git bundle create /tmp/x.bundle main')).toMatch(/not how work leaves this box/)
    expect(deny('git bundle create /tmp/x.bundle main')).toMatch(/forking the repository/)
  })
  it('leaves every git route to GitHub open', () => {
    expect(decideToolCall({ toolName: 'bash', args: { command: 'git push origin main' } }, policy)).toBeUndefined()
    expect(decideToolCall({ toolName: 'bash', args: { command: 'git bundle list-heads ./.tmp-bundle/x.bundle' } }, policy)).toBeUndefined()
    expect(decideToolCall({ toolName: 'bash', args: { command: 'gh repo fork o/r --remote-name fork' } }, policy)).toBeUndefined()
  })
})

describe('a worker cannot speak on the ticket thread from bash (agent-inbox#2124)', () => {
  // PI_SUPERAGENT_BLOCKED ships commented out, so the default deployment blocks no names: only this guard refuses.
  const policy = { blocked: [], workspace: '/w', allowDelegation: false }
  const deny = (command: string) => decideToolCall({ toolName: 'bash', args: { command } }, policy)?.deny

  it('refuses ticket edits and reply comments, and names ticket_report as the only channel', () => {
    for (const command of [
      'gh issue comment 7 --repo o/r --body x',
      'gh issue edit 7 --title y',
      'gh pr comment 8 --body z',
      'gh issue close 7',
    ]) {
      expect(deny(command), command).toMatch(/ticket_report/)
    }
    for (const verb of ['reopen', 'label', 'assign', 'delete', 'develop', 'unlock']) {
      expect(deny(`gh issue ${verb} 7`), verb).toMatch(/ticket_report/)
    }
    expect(deny('cd /w/repo && gh issue comment 7 --body "done"')).toMatch(/ticket_report/)
    expect(ticketWriteProblems('gh issue comment 7')).toMatch(/ticket_report/)
    expect(ticketWriteProblems('gh pr create')).toBeUndefined()
  })

  it('leaves every route the mandate needs open', () => {
    for (const command of [
      'gh pr create --title t --body b',
      'gh pr view 8',
      'gh pr merge 8 --auto',
      'gh pr checks 8',
      'gh issue view 7',
      'gh repo fork o/r --remote-name fork',
    ]) {
      expect(decideToolCall({ toolName: 'bash', args: { command } }, policy), command).toBeUndefined()
    }
  })
})

describe('a signal the run did not earn (agent-inbox#2123)', () => {
  // Signals need proof of ownership: on 2026-11-30 a worker's `pgrep -x pi` matched the live router and the fleet was down for five minutes.
  const worker = () => {
    const dir = join(tmp(), 'worker')
    const pidDir = join(dir, 'pids')
    mkdirSync(pidDir, { recursive: true })
    return { dir, pidDir }
  }
  const denyFor = (pidDir: string) => (command: string) =>
    // The scratch rule reads literals outside the workspace as RAM-disk writes, so this fixture's workspace is its worker dir, as in a real run.
    decideToolCall({ toolName: 'bash', args: { command } }, { blocked: [], workspace: join(pidDir, '..'), pidDir })?.deny

  it('refuses the name sweeps: pkill, pgrep and killall signal every process that matches the name', () => {
    const { pidDir } = worker()
    const deny = denyFor(pidDir)
    expect(deny('pkill -f train.py')).toMatch(/pkill, pgrep and killall are refused/)
    expect(deny('pgrep -x pi'), 'the outage line rides with the refusal, so the worker reads why').toMatch(/five minutes/)
    expect(deny('killall python')).toMatch(/pkill, pgrep and killall are refused/)
    expect(deny('sudo pkill -9 -f pi'), 'sudo does not ride past the guard').toMatch(/pkill, pgrep and killall are refused/)
    expect(deny('ps aux | pkill -9 -f train.py'), 'a pipe does not ride past the guard').toMatch(/pkill, pgrep and killall are refused/)
    expect(deny('kill 1 || pkill -f node'), 'a chain does not ride past the guard').toMatch(/pkill, pgrep and killall are refused/)
  })

  it('refuses kill of a pid no pid file under the worker dir names, and says how to earn one', () => {
    const { pidDir } = worker()
    const deny = denyFor(pidDir)
    expect(deny('kill 4242'), 'no pid file exists, so no pid is this run\'s').toMatch(/4242/)
    expect(deny('kill 4242'), 'the refusal carries the pid-file ritual').toMatch(/echo \$! > .*pids\/run\.pid/)
    expect(deny('kill -9 4242'), 'a signal option does not hide the pid').toMatch(/4242/)
    expect(deny('kill -s KILL 4242'), 'nor does a spelled-out one').toMatch(/4242/)
    expect(deny('kill 4242 5153'), 'every pid on the line is checked').toMatch(/5153/)
    writeFileSync(join(pidDir, 'run.pid'), '5153\n')
    expect(denyFor(pidDir)('kill 5153'), 'a pid the run wrote into a pid file is the run\'s own').toBeUndefined()
    expect(denyFor(pidDir)('kill 4242'), 'the file names 5153, and 4242 is still a stranger').toMatch(/4242/)
  })

  it('allows the pid-file ritual the brief teaches, and ordinary commands with it', () => {
    const { dir, pidDir } = worker()
    writeFileSync(join(pidDir, 'run.pid'), '4242\n')
    const deny = denyFor(pidDir)
    expect(deny(`kill $(cat ${join(dir, 'pids/run.pid')})`)).toBeUndefined()
    expect(deny('kill $!'), 'the run\'s own last background job is its own').toBeUndefined()
    expect(deny('kill -l'), 'listing signals signals nothing').toBeUndefined()
    expect(deny('echo "pkill is dangerous"'), 'a word in a string is not a sweep').toBeUndefined()
    expect(deny('git status && echo done')).toBeUndefined()
    expect(deny(`kill $(cat ${join(dir, 'pids/../escape.pid')})`), 'a read out of the pid dir is not this run\'s pid file').toMatch(/cat/)
    expect(deny('kill $(cat /run/other.pid)'), 'a pid file in no dir this run writes is not this run\'s').toMatch(/other\.pid/)
  })

  it('the predicate speaks on its own, for callers outside decideToolCall', () => {
    const { pidDir } = worker()
    expect(signalProblems('pgrep -x pi', pidDir)).toMatch(/five minutes/)
    expect(signalProblems('kill 4242', pidDir)).toMatch(/4242/)
    expect(signalProblems('git push', pidDir)).toBeUndefined()
  })

  it('the worker role points the guard at the run\'s own pid dir', () => {
    const { dir, pidDir } = worker()
    expect(workerToolPolicy({ PI_SUPERAGENT_WORKER_DIR: dir }).pidDir).toBe(pidDir)
    expect(workerToolPolicy({}).pidDir, 'no worker dir named means the guard falls back to the workspace pid dir').toBeUndefined()
  })
})

describe('scratch that would fill the RAM disk (agent-inbox#2125)', () => {
  const policy = { blocked: [], workspace: '/ws/TK-9', allowDelegation: false }
  const deny = (command: string) => decideToolCall({ toolName: 'bash', args: { command } }, policy)?.deny

  it('refuses a bash command that writes scratch to a literal /tmp path', () => {
    // /tmp is a RAM disk, and the write/edit branch already applies the workspace rule to `path`; bash trusted prose (agent-inbox#2125).
    expect(deny('tar xzf a.tgz -C /tmp/x')).toMatch(/\$TMPDIR/)
    expect(deny('tar xzf a.tgz -C /tmp/x')).toContain('/ws/TK-9')
    expect(deny('python train.py --out /tmp/out')).toMatch(/\/tmp\/out/)
    expect(deny('mktemp -d -p /tmp')).toBeDefined()
    expect(deny('TMPDIR=/tmp make -j4')).toBeDefined()
    expect(deny('make > /tmp/build.log 2>&1')).toBeDefined()
    expect(deny('cd repo && tar xzf a.tgz -C "/tmp/x"')).toBeDefined()
  })

  it('allows the same commands when scratch lands in $TMPDIR or the workspace', () => {
    const commands = [
      'tar xzf a.tgz -C "$TMPDIR/x"',
      'python train.py --out "$TMPDIR/out"',
      'mktemp -d -p "$TMPDIR"',
      'tar xzf a.tgz -C build/x',
      'python train.py --out build/out',
      'mktemp -d -p ./.tmp',
      'make > .tmp/build.log 2>&1',
      'grep -r TMPDIR src/ | head',
      'kill $(cat /ws/TK-9/pids/run.pid)',
    ]
    for (const command of commands) {
      expect(decideToolCall({ toolName: 'bash', args: { command } }, policy), command).toBeUndefined()
    }
  })

  it('scratchPathProblems names the literal, $TMPDIR and the workspace', () => {
    const problems = scratchPathProblems('tar xzf a.tgz -C /tmp/x && python train.py --out /tmp/out', '/ws/TK-9')
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('/tmp/x')
    expect(problems[0]).toContain('/tmp/out')
    expect(problems[0]).toMatch(/\$TMPDIR/)
    expect(problems[0]).toContain('/ws/TK-9')
    expect(scratchPathProblems('ls -la src', '/ws/TK-9')).toEqual([])
    // A workspace that lives under /tmp (test fixtures, CI tmpdirs) is still the allowed target, as in the write/edit rule.
    expect(scratchPathProblems('kill $(cat /tmp/pi-ws-x/worker/pids/run.pid)', '/tmp/pi-ws-x/worker')).toEqual([])
  })
})

describe('the clone carries its owner credential', () => {
  // --local, because this host's own global config lists the gh login and would answer for the clone.
  const listed = (dir: string) => execFileSync('git', ['-C', dir, 'config', '--local', '--get-all',
    'credential.https://github.com.helper'], { encoding: 'utf8' }).split('\n')

  it('writes the owner into the host section git consults, behind the clear sentinel', () => {
    const dir = tmp()
    execFileSync('git', ['init', '-q', dir])
    const helper = join(dir, 'git-credential-owner')
    writeFileSync(helper, '#!/bin/sh\n')
    chmodSync(helper, 0o755)
    routeOwnerCredential(dir, 'kmatzen/pi-superagent', helper)
    const list = listed(dir)
    expect(list[0]).toBe('')
    expect(list).toContain(`!${helper} kmatzen`)
  })

  it('writes nothing when the deployment names no helper, so the gh login stays in play', () => {
    const dir = tmp()
    execFileSync('git', ['init', '-q', dir])
    routeOwnerCredential(dir, 'kmatzen/pi-superagent', undefined)
    expect(() => listed(dir)).toThrow()
    routeOwnerCredential(dir, 'kmatzen/pi-superagent', join(dir, 'absent-helper'))
    expect(() => listed(dir)).toThrow()
  })

  it('writes nothing into a workspace directory that is not a clone, nor into its ancestor repo', () => {
    const root = tmp()
    const ancestor = join(root, 'ancestor')
    execFileSync('git', ['init', '-q', ancestor])
    const workspace = join(ancestor, 'work', 'TK-1')
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(workspace, 'notes'), 'a resumed directory with no clone in it')
    const helper = join(root, 'git-credential-owner')
    writeFileSync(helper, '#!/bin/sh\n', { mode: 0o755 })
    routeOwnerCredential(workspace, 'kmatzen/pi-superagent', helper)
    expect(readFileSync(join(ancestor, '.git', 'config'), 'utf8')).not.toContain('credential')
  })

  it('is what git asks on a real fetch: the clone answers, and the clear sentinel drops the inherited login', () => {
    const root = tmp()
    const home = join(root, 'home')
    mkdirSync(home)
    // Stand in for this host's global config: the gh login that answers github.com today, for every clone.
    const inherited = join(home, 'gh-login-helper')
    writeFileSync(inherited, "#!/bin/sh\nprintf 'username=gh-login\\npassword=inherited-gh-secret\\n\\n'\n", { mode: 0o755 })
    writeFileSync(join(home, '.gitconfig'), `[credential "https://github.com"]\n\thelper = "!${inherited}"\n`)
    const helper = join(root, 'git-credential-owner')
    writeFileSync(helper, '#!/bin/sh\nprintf \'username=x-access-token\\npassword=owner-%s\\n\\n\' "$1"\n', { mode: 0o755 })

    const routed = join(root, 'routed-clone')
    const plain = join(root, 'plain-clone')
    execFileSync('git', ['init', '-q', routed])
    execFileSync('git', ['init', '-q', plain])
    routeOwnerCredential(routed, 'kmatzen/pi-superagent', helper)

    // git's own request on an HTTP fetch: protocol, host, capabilities — and no path to read an owner from.
    const ask = (dir: string) => execFileSync('git', ['-C', dir, 'credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\ncapability[]=state\n\n', encoding: 'utf8', timeout: 30_000,
      env: { ...process.env, HOME: home, GIT_TERMINAL_PROMPT: '0' },
    })
    expect(ask(routed)).toContain('password=owner-kmatzen')
    // The un-routed clone is the bug this branch fixes: the host's gh login answers a personal-repo push.
    expect(ask(plain)).toContain('password=inherited-gh-secret')
  })

  it('reaches a fresh clone and a resumed workspace, once each', async () => {
    const root = tmp()
    const source = join(root, 'source')
    execFileSync('git', ['init', '-q', source])
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'seed'], { cwd: source })
    const gh = join(root, 'gh')
    writeFileSync(gh, `#!/bin/sh\n[ "$3" = github.com/kmatzen/pi-superagent ] && git clone -q "${source}" .\n`, { mode: 0o755 })
    const helper = join(root, 'git-credential-owner')
    writeFileSync(helper, '#!/bin/sh\n', { mode: 0o755 })
    vi.stubEnv('PATH', `${root}:${process.env.PATH}`)
    try {
      const workspace = prepareWorkspace({ root, ticketId: 'TK-7', stateDir: root })
      await checkoutRepository(workspace, 'kmatzen/pi-superagent', 'TK-7', helper)
      expect(listed(workspace.dir)).toContain(`!${helper} kmatzen`)
      writeFileSync(join(workspace.dir, 'unfinished'), 'draft')
      await checkoutRepository(workspace, 'kmatzen/pi-superagent', 'TK-7', helper)
      expect(readFileSync(join(workspace.dir, 'unfinished'), 'utf8')).toBe('draft')
      // The clear sentinel makes a resume idempotent: two writes, not a helper list that grows per launch.
      expect(listed(workspace.dir).filter(line => line.startsWith('!'))).toEqual([`!${helper} kmatzen`])
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('parallel fan-out past the worker\'s CPU budget (agent-inbox#2133)', () => {
  // A 2-core worker budget: ceil(cpuPercent/100) cores, the same number the brief prints.
  const policy = { blocked: [], workspace: '/ws/TK-9', allowDelegation: false, cpuPercent: 200 }
  const deny = (command: string) => decideToolCall({ toolName: 'bash', args: { command } }, policy)?.deny

  it('refuses unbounded fan-out with the allowed count in the message', () => {
    for (const command of ['make -j', 'pytest -n auto', 'xargs -P0', 'make -j16']) {
      const reason = deny(command)
      expect(reason, command).toBeDefined()
      expect(reason, command).toContain('2')
    }
  })

  it('refuses every unbounded shape the finding named', () => {
    expect(deny('make -j --no-print-directory all')).toBeDefined()
    expect(deny('make --jobs')).toBeDefined()
    expect(deny('make -j$(nproc)')).toBeDefined()
    expect(deny('make --jobs=$(nproc)')).toBeDefined()
    expect(deny('make -j 0')).toBeDefined()
    expect(deny('cmake --build . --parallel')).toBeDefined()
    expect(deny('cmake --build . --parallel(auto)')).toBeDefined()
    expect(deny('pytest -n logical/2 tests/')).toBeDefined()
    expect(deny('make -j ${NPROC}')).toBeDefined()
  })

  it('refuses a numeric fan-out above the budget and states the cap', () => {
    expect(deny('make -j 16')).toMatch(/2/)
    expect(deny('make --jobs=8')).toMatch(/2/)
    expect(deny('xargs -P 8')).toMatch(/2/)
    expect(deny('pytest -n4')).toMatch(/2/)
    expect(deny('ssh host "make -j8"')).toMatch(/2/)
    expect(parallelFanout('make -j16', 2)).toContain('-j2')
  })

  it('passes fan-out within the budget and flags that mean something else', () => {
    const commands = [
      'make -j2', 'make -j 2', 'make --jobs=2', 'pytest -n2', 'pytest -n 2', 'pytest',
      'xargs -n 1000', 'grep -n foo src/', 'rsync -Pav src/ dst/', 'cp -n a b',
      'cmake --build . --parallel 2',
      'ssh host "make -j2"',
    ]
    for (const command of commands) {
      expect(decideToolCall({ toolName: 'bash', args: { command } }, policy), command).toBeUndefined()
    }
  })

  it('caps numeric fan-out only when a budget is named, and always refuses unbounded shapes', () => {
    const noBudget = { blocked: [], workspace: '/ws/TK-9', allowDelegation: false }
    expect(decideToolCall({ toolName: 'bash', args: { command: 'make -j16' } }, noBudget)).toBeUndefined()
    expect(decideToolCall({ toolName: 'bash', args: { command: 'make -j' } }, noBudget)).toBeDefined()
    expect(parallelFanout('pytest', 2)).toBeUndefined()
    expect(parallelFanout('pytest -n auto', 2)).toMatch(/-n2/)
  })

  it('the worker role threads the launch-derived core count into the policy', () => {
    expect(workerToolPolicy({ PI_SUPERAGENT_WORKER_CPU_PERCENT: '200' }).cpuPercent).toBe(200)
    expect(workerToolPolicy({}).cpuPercent).toBeUndefined()
    expect(workerToolPolicy({ PI_SUPERAGENT_WORKER_CPU_PERCENT: 'not-a-number' }).cpuPercent, 'a garbage budget is no budget, not a cap of NaN').toBeUndefined()
  })
})
