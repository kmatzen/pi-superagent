import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  applyReceipt, declaredGreenCommand, makeGreenRunner, openVerdict, prCreateCall, prOpenGate,
  PR_OPEN_REFUSED, PR_OPEN_RUNNING,
} from '../src/pi/pr-open-gate.ts'
import { workerRole, type WorkerPi } from '../src/pi/worker-role.ts'

// Scratch lives under the repo: the guard the harness feeds commands to refuses /tmp paths (#299), and on fleet hosts os.tmpdir() *is* /tmp.
const scratch = mkdtempSync(join(process.cwd(), 'node_modules', '.propgate-'))
const tmp = () => mkdtempSync(join(scratch, 'propgate-'))
afterAll(() => { rmSync(scratch, { recursive: true, force: true }) })

describe('the gate rules', () => {
  it('reads the declared green command: the env declaration first, then the repo declaration, else nothing', () => {
    const root = tmp()
    writeFileSync(join(root, '.project-doctor.json'), JSON.stringify({ green: 'npm run check' }))
    expect(declaredGreenCommand(root, {})).toBe('npm run check')
    expect(declaredGreenCommand(root, { PI_SUPERAGENT_GREEN_COMMAND: 'bash scripts/check.sh' })).toBe('bash scripts/check.sh')
    expect(declaredGreenCommand(tmp(), {}), 'a repository that declares nothing leaves the gate inert').toBeUndefined()
    writeFileSync(join(root, '.project-doctor.json'), JSON.stringify({ green: '  ' }))
    expect(declaredGreenCommand(root, {}), 'a blank declaration is no declaration').toBeUndefined()
  })

  it('finds the pull request create and its body, inline or in the file the command names', () => {
    const root = tmp()
    writeFileSync(join(root, 'body.md'), 'the fix\n\nTest: npm test -> 12 passed\n')
    const at = prCreateCall(`cd ${root} && gh pr create --title x --body-file body.md`, '/w')!
    expect(at.root).toBe(root)
    expect(at.bodyFile).toBe(join(root, 'body.md'))
    expect(at.body).toContain('the fix')
    expect(prCreateCall('cd repo && gh pr create --body "ship it"', '/w')!.body).toBe('ship it')
    expect(prCreateCall('cd repo && gh pr create --body "x"', '/w')!.root).toBe('/w/repo')
    expect(prCreateCall('gh pr view 12 --json state', '/w')).toBeUndefined()
  })

  it('runs the command and keeps the exit code and the last line, stderr included', async () => {
    const root = tmp()
    const green = makeGreenRunner(30_000)
    expect(await green('echo building; echo "evalkit: 39 tests, 0 failures, 2 errors — RED" 1>&2; exit 1', root))
      .toEqual({ exitCode: 1, lastLine: 'evalkit: 39 tests, 0 failures, 2 errors — RED' })
    expect(await green('printf "line one\\n\\n  1485 passed (1485)  \\n"', root), 'the last non-empty line, trimmed of the padding shell leaves')
      .toEqual({ exitCode: 0, lastLine: '1485 passed (1485)' })
  })

  it('a run that hangs is an exit that is not zero, not a verdict that never comes', async () => {
    const green = makeGreenRunner(50)
    const run = await green('sleep 30', tmp())
    expect(run.exitCode).not.toBe(0)
    expect(run.lastLine).toMatch(/timed out/)
  })

  it('sets the Test: line from the captured line: replaced in place, appended when the body carried none', () => {
    const rewritten = applyReceipt('the fix\n\nTest: npm test -> 0 failures, 0 errors - OK\n\nPart of #1\n', 'npm run check', '2 errors — RED')
    expect(rewritten).toContain('Test: npm run check -> 2 errors — RED')
    expect(rewritten).not.toContain('0 errors - OK')
    expect(rewritten).toContain('Part of #1')
    const appended = applyReceipt('the fix\n', 'npm test', '1485 passed (1485)')
    expect(appended.trimEnd().endsWith('Test: npm test -> 1485 passed (1485)')).toBe(true)
  })

  it('the predicate: waiting-on-human only when the exit code is zero; a disagreeing receipt is refused', () => {
    const green: { exitCode: number, lastLine: string } = { exitCode: 0, lastLine: '1485 passed (1485)' }
    const red: { exitCode: number, lastLine: string } = { exitCode: 1, lastLine: '39 tests, 0 failures, 2 errors — RED' }
    expect(openVerdict('Test: npm test -> 1485 passed (1485)', green, 'npm test')).toEqual({ kind: 'open', exitCode: 0, label: 'waiting-on-human' })
    expect(openVerdict('Test: npm test -> 39 tests, 0 failures, 2 errors — RED', red, 'npm test'))
      .toEqual({ kind: 'open', exitCode: 1, label: 'needs-decision' })
    const refused = openVerdict('Test: npm test -> 39 tests, 0 failures, 0 errors - OK', red, 'npm test')
    expect(refused.kind).toBe('refuse')
    expect(openVerdict(undefined, red, 'npm test'), 'a body with no Test: line claims nothing, so it cannot disagree')
      .toEqual({ kind: 'open', exitCode: 1, label: 'needs-decision' })
    expect(PR_OPEN_REFUSED('0 errors - OK', red, 'npm test')).toMatch(/exit 1/)
  })
})

function fakePi() {
  const handlers = new Map<string, Array<(event?: unknown) => unknown>>()
  const pi: WorkerPi = {
    registerTool: () => {},
    on: (event, handler) => { handlers.set(event, [...(handlers.get(event) ?? []), handler]) },
    sendUserMessage: () => {},
  }
  const emit = (event: string, payload?: unknown) => (handlers.get(event) ?? []).map(h => h(payload))
  return { pi, emit }
}

interface Pane { dir: string, root: string, ghCalls: Array<{ args: string[], stdin?: string }>, call: () => unknown, open: () => void }

function workerPane(checkout: string, greenScript: string): Pane {
  const dir = tmp()
  writeFileSync(join(checkout, '.project-doctor.json'), JSON.stringify({ green: greenScript }))
  const ghCalls: Array<{ args: string[], stdin?: string }> = []
  const f = fakePi()
  workerRole(f.pi, {
    PI_SUPERAGENT_ROLE: 'worker', PI_SUPERAGENT_WORKER_DIR: dir, PI_SUPERAGENT_WORKSPACE: checkout,
    PI_SUPERAGENT_HOME_REPO: 'o/r', PI_REPORT_JUDGE: 'off',
  }, 1000, 1000, { gh: async (args, stdin) => { ghCalls.push({ args, ...(stdin !== undefined ? { stdin } : {}) }); return '' } })
  const command = `cd ${checkout} && gh pr create --title fix --body-file body.md`
  const call = () => f.emit('tool_call', { toolName: 'bash', input: { command } }).find(v => v)
  return {
    dir, root: checkout, ghCalls, call,
    open: () => f.emit('tool_result', { toolName: 'bash', content: [{ type: 'text', text: 'https://github.com/o/r/pull/12' }] }),
  }
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const settle = async (p: Pane, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const r = p.call()
    if (r === undefined) return undefined
    await sleep(10)
  }
  throw new Error('the gate never answered')
}

describe('the PR-open sequence gates the label on the green command', () => {
  it('a red green-command opens with no waiting-on-human, and the body records the failing line', async () => {
    const checkout = tmp()
    writeFileSync(join(checkout, 'green.sh'), '#!/bin/sh\necho "evalkit: 39 tests, 0 failures, 2 errors — RED"\nexit 1\n')
    const failing = 'evalkit: 39 tests, 0 failures, 2 errors — RED'
    writeFileSync(join(checkout, 'body.md'), `Fix the parser.\n\nTest: sh green.sh -> ${failing}\n\nPart of inbox#2164\n`)
    const p = workerPane(checkout, 'sh green.sh')
    expect(p.call(), 'the first open is held while the command runs').toMatchObject({ block: true, reason: PR_OPEN_RUNNING })
    expect(await settle(p), 'the command agrees with the receipt, so the open goes through').toBeUndefined()
    const body = readFileSync(join(checkout, 'body.md'), 'utf8')
    expect(body).toContain(`Test: sh green.sh -> ${failing}`)
    expect(body).toContain('Fix the parser.')
    p.open()
    for (const _ of Array(100)) { if (p.ghCalls.length) break; await sleep(10) }
    expect(p.ghCalls.length).toBeGreaterThan(0)
    const labels = p.ghCalls.filter(c => c.args.includes('--add-label'))
    expect(labels.map(c => c.args[c.args.indexOf('--add-label') + 1]), 'the red head earns no waiting-on-human').toEqual(['needs-decision'])
    expect(p.ghCalls.every(c => c.args.includes('--repo') && c.args[c.args.indexOf('--repo') + 1] === 'o/r'),
      'the repository rides on every command: a bare `gh pr edit` edits the checkout\'s own pull request (#1427)').toBe(true)
    expect(p.ghCalls.some(c => c.args.includes('--remove-label') && c.args[c.args.indexOf('--remove-label') + 1] === 'waiting-on-human'),
      'a create that carried the label has it taken back off').toBe(true)
    const comment = p.ghCalls.find(c => c.args[0] === 'pr' && c.args[1] === 'comment')
    expect(comment?.stdin, 'the failing last line is on the pull request as a comment').toContain(failing)
  })

  it('a receipt that disagrees with the run refuses the open: the pull request never opens', async () => {
    const checkout = tmp()
    writeFileSync(join(checkout, 'green.sh'), '#!/bin/sh\necho "evalkit: 39 tests, 0 failures, 2 errors — RED"\nexit 1\n')
    writeFileSync(join(checkout, 'body.md'), 'Fix the parser.\n\nTest: sh green.sh -> 39 tests, 0 failures, 0 errors - OK\n')
    const p = workerPane(checkout, 'sh green.sh')
    expect(p.call()).toMatchObject({ block: true, reason: PR_OPEN_RUNNING })
    let refused: { block: true, reason: string } | undefined
    for (const _ of Array(500)) {
      const r = p.call() as { block?: boolean, reason?: string } | undefined
      if (r && r.reason !== PR_OPEN_RUNNING) { refused = { block: true, reason: r.reason! }; break }
      await sleep(10)
    }
    expect(refused?.reason).toMatch(/Not opened/)
    expect(refused?.reason).toMatch(/39 tests, 0 failures, 0 errors - OK/)
    expect(refused?.reason).toMatch(/2 errors — RED/)
    expect(readFileSync(join(checkout, 'body.md'), 'utf8'), 'a refused open leaves the body untouched').toContain('0 errors - OK')
    expect(p.ghCalls, 'a refused open asks GitHub for nothing').toEqual([])
    p.open()
    expect(p.ghCalls, 'no open landed, so there is nothing to label').toEqual([])
  })

  it('a green head earns waiting-on-human, with the receipt set from the captured line', async () => {
    const checkout = tmp()
    writeFileSync(join(checkout, 'green.sh'), '#!/bin/sh\necho "1485 passed (1485)"\n')
    writeFileSync(join(checkout, 'body.md'), 'Fix the parser.\n\nTest: sh green.sh -> 1485 passed (1485)\n')
    const p = workerPane(checkout, 'sh green.sh')
    p.call()
    expect(await settle(p)).toBeUndefined()
    expect(readFileSync(join(checkout, 'body.md'), 'utf8')).toContain('Test: sh green.sh -> 1485 passed (1485)')
    p.open()
    for (const _ of Array(50)) { if (p.ghCalls.length) break; await sleep(10) }
    expect(p.ghCalls.filter(c => c.args.includes('--add-label')).map(c => c.args[c.args.indexOf('--add-label') + 1])).toEqual(['waiting-on-human'])
    expect(p.ghCalls.some(c => c.args[0] === 'pr' && c.args[1] === 'comment'), 'a green head owes no comment').toBe(false)
  })

  it('a repository that declares no green command is inert: the open is nobody\'s to refuse', async () => {
    const checkout = tmp()
    writeFileSync(join(checkout, 'body.md'), 'Fix the parser.\n')
    const dir = tmp()
    const ghCalls: Array<{ args: string[] }> = []
    const f = fakePi()
    workerRole(f.pi, {
      PI_SUPERAGENT_ROLE: 'worker', PI_SUPERAGENT_WORKER_DIR: dir, PI_SUPERAGENT_WORKSPACE: checkout,
      PI_SUPERAGENT_HOME_REPO: 'o/r', PI_REPORT_JUDGE: 'off',
    }, 1000, 1000, { gh: async args => { ghCalls.push({ args }); return '' } })
    expect(f.emit('tool_call', { toolName: 'bash', input: { command: 'gh pr create --title x --body-file body.md' } }).find(v => v)).toBeUndefined()
    f.emit('tool_result', { toolName: 'bash', content: [{ type: 'text', text: 'https://github.com/o/r/pull/12' }] })
    await sleep(20)
    expect(ghCalls).toEqual([])
  })
})
