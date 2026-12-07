import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

/** The cfg's file name used to be the module name, so `TicketBudget-nofill.cfg` checked a module that does not exist, and no PR check could see it; the exit code is what the nightly `formal` job acts on, so the exit code is what these assert. */
const ROOT = join(import.meta.dirname, '..')
const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

/** The jar is written empty on purpose: the script downloads one when it is absent, and a test must not. */
const checkout = () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-formal-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(join(dir, 'formal'))
  copyFileSync(join(ROOT, 'scripts', 'check-formal'), join(dir, 'scripts', 'check-formal'))
  writeFileSync(join(dir, 'tla2tools.jar'), '')
  return dir
}

/** TLC's measured contract (tla2tools v1.7.4): exit 0 on a pass, 13 on a violation; `-version` answers the script's java probe. */
const fakeJava = (dir: string, verdict: 'pass' | 'violate' | 'crash') => {
  const path = join(dir, 'fake-java.sh')
  const body = verdict === 'pass'
    ? 'echo "Model checking completed. No error has been found."\n'
      + 'echo "87 states generated, 24 distinct states found, 0 states left on queue."\nexit 0\n'
    : verdict === 'violate'
      ? 'echo "Error: Temporal properties were violated."\n'
        + 'echo "46 states generated, 18 distinct states found, 0 states left on queue."\nexit 13\n'
      : 'echo "Error: Parsing or semantic analysis failed."\nexit 70\n'
  writeFileSync(path, '#!/bin/sh\nfor a in "$@"; do [ "$a" = "-version" ] && exit 0; done\n' + body)
  chmodSync(path, 0o755)
  return path
}

const spec = (dir: string, module: string) => writeFileSync(join(dir, 'formal', `${module}.tla`), `---- MODULE ${module} ----\n====\n`)
const config = (dir: string, file: string, directives = '') => writeFileSync(join(dir, 'formal', `${file}.cfg`), directives + 'CONSTANTS\n  Cap = 2\n')

const run = (dir: string, java: string) => spawnSync(join(dir, 'scripts', 'check-formal'), [], {
  encoding: 'utf8',
  env: { ...process.env, JAVA: java, TLA2TOOLS_JAR: join(dir, 'tla2tools.jar') },
})
const out = (r: { status: number | null, stdout: string, stderr: string }) => `${r.stdout}${r.stderr}`

describe('scripts/check-formal configuration directives', () => {
  it('checks an undeclared configuration exactly as it always did', () => {
    const dir = checkout()
    spec(dir, 'Sweep'); config(dir, 'Sweep')
    const r = run(dir, fakeJava(dir, 'pass'))
    expect(out(r)).toContain('24 distinct states found')
    expect(out(r)).toContain('proof complete')
    expect(r.status).toBe(0)
  })

  it('fails an undeclared configuration that violates, with a non-zero exit', () => {
    const dir = checkout()
    spec(dir, 'Sweep'); config(dir, 'Sweep')
    const r = run(dir, fakeJava(dir, 'violate'))
    expect(out(r)).toMatch(/^Sweep:\s+FAILED$/m)
    expect(r.status, 'the nightly job acts on the exit code, not on the text').toBe(1)
  })

  it('runs one module under several configurations, named by `\* SPEC <Module>`', () => {
    const dir = checkout()
    spec(dir, 'TicketBudget')
    config(dir, 'TicketBudget-refill', '\\* SPEC TicketBudget\n')
    const r = run(dir, fakeJava(dir, 'pass'))
    expect(out(r), 'the failure this file exists for').not.toContain('FAILED')
    expect(r.status).toBe(0)
  })

  it('names the missing directive, rather than the missing file, when a configuration points at no module', () => {
    const dir = checkout()
    config(dir, 'TicketBudget-refill', '\\* SPEC TicketBudget\n')
    const r = run(dir, fakeJava(dir, 'crash'))
    expect(out(r)).toContain('no formal/TicketBudget.tla')
    expect(out(r)).toContain('SPEC')
    expect(r.status).toBe(1)
  })

  it('accepts a configuration whose declared verdict is what TLC produced', () => {
    const dir = checkout()
    spec(dir, 'TicketBudget')
    config(dir, 'TicketBudget-nofill', '\\* SPEC TicketBudget\n\\* EXPECT "Temporal properties were violated"\n')
    const r = run(dir, fakeJava(dir, 'violate'))
    expect(out(r)).toContain('expected violation reproduced')
    expect(out(r)).toContain('proof complete')
    expect(r.status).toBe(0)
  })

  it('fails a configuration that promised a verdict and did not produce one, and says which', () => {
    const dir = checkout()
    spec(dir, 'TicketBudget')
    config(dir, 'TicketBudget-nofill', '\\* SPEC TicketBudget\n\\* EXPECT "Temporal properties were violated"\n')
    const r = run(dir, fakeJava(dir, 'pass'))
    expect(out(r)).toContain('FAILED — expected "Temporal properties were violated"')
    expect(out(r).trim(), 'a run that ends without naming why is the defect this script exists to catch').not.toMatch(/FAILED$/)
    expect(r.status).toBe(1)
  })
})
