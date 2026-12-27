/**
 * `waiting-on-human` is earned by the green command, not stamped at open (agent-inbox#2164).
 *
 * The campaign merge lane tells a worker to file "verdict + receipt + label `waiting-on-human`", so it stamps the
 * label and writes the `Test:` line as prose in its own body — both halves of its merge justification, from itself.
 * Measured 2026-12-26 on agent-inbox: PR #2161 sat labelled `waiting-on-human` while the green command on its head
 * printed `39 tests, 0 failures, 2 errors — RED` under a body claiming `0 errors - OK`, and a red pull request read
 * as ready to everyone scanning the queue, because in a human-merge lane the label and the receipt ARE the queue.
 *
 * So the label becomes a post-verification state, evaluated by code at open time. This gate watches the worker's
 * `gh pr create`, runs the repository's declared green command on the head being opened, and keeps two facts: the
 * exit code and the last output line, verbatim. The body's `Test:` line is set from the captured line only, and a
 * body that claims a line the run did not print is refused, not corrected — the disagreement IS the forgery. The
 * label then follows the exit code. The predicate enforced here is one implication:
 * `label == waiting-on-human` implies `exit(green_command on head) == 0`.
 */
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { testLine, TEST_LINE } from './merge-evidence.ts'

export interface GreenRun {
  /** A run that never answered, timed out, or could not start is NOT a zero. */
  exitCode: number
  /** The last non-empty output line of stdout and stderr together, verbatim. */
  lastLine: string
}

export type GreenRunner = (command: string, cwd: string) => Promise<GreenRun>

/** A green command is a build plus a suite: minutes, not seconds. Past this it is a hung command, not a verdict. */
export const GREEN_TIMEOUT_MS = 15 * 60_000

export function makeGreenRunner(timeoutMs = GREEN_TIMEOUT_MS): GreenRunner {
  return (command, cwd) => new Promise<GreenRun>(resolve => {
    let child
    try {
      // detached gives the command its own process group: a killed `sh` whose children inherit its stdio pipes keeps the verdict open.
      child = spawn('/bin/sh', ['-c', command], { cwd, detached: true })
    } catch {
      resolve({ exitCode: 127, lastLine: `the green command could not start: ${command}` })
      return
    }
    let out = ''
    const collect = (chunk: Buffer): void => { if (out.length < 2_000_000) out += String(chunk) }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try { if (child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL') } catch { child.kill('SIGKILL') }
    }, timeoutMs)
    child.on('error', () => {
      clearTimeout(timer)
      resolve({ exitCode: 127, lastLine: `the green command could not start: ${command}` })
    })
    child.on('close', code => {
      clearTimeout(timer)
      const lines = out.split('\n').map(l => l.trim()).filter(Boolean)
      if (timedOut) resolve({ exitCode: 124, lastLine: `the green command timed out after ${Math.round(timeoutMs / 60_000)} minutes and was killed` })
      else resolve({ exitCode: code ?? 124, lastLine: lines.at(-1) ?? 'the green command printed nothing' })
    })
  })
}

/**
 * `PI_SUPERAGENT_GREEN_COMMAND` first (the fleet's declaration for a repo whose verdict lives somewhere unusual),
 * then the repo's own `.project-doctor.json` `green`. No declaration is an inert gate: silence changes nothing.
 */
export function declaredGreenCommand(root: string, env: NodeJS.ProcessEnv): string | undefined {
  const fromEnv = env.PI_SUPERAGENT_GREEN_COMMAND?.trim()
  if (fromEnv) return fromEnv
  try {
    const declared = JSON.parse(readFileSync(join(root, '.project-doctor.json'), 'utf8')) as { green?: unknown }
    return typeof declared.green === 'string' && declared.green.trim() ? declared.green.trim() : undefined
  } catch {
    return undefined
  }
}

export interface PrCreateCall {
  /** Where the pushed head is checked out: the `cd` prefix resolved against the workspace. */
  root: string
  body?: string
  /** When `--body-file <path>` names one: the gate rewrites this file's `Test:` line before the open. */
  bodyFile?: string
}

const PR_CREATE = /\bgh\s+pr\s+create\b/
const unquote = (s: string): string => s.replace(/^["']|["']$/g, '')
const flagValue = (command: string, flag: string): string | undefined => {
  const m = new RegExp(`--${flag}(?:=|\\s+)("[^"]+"|'[^']+'|[^\\s;&|]+)`).exec(command)
  return m ? unquote(m[1]!) : undefined
}

export function prCreateCall(command: string, workspace: string): PrCreateCall | undefined {
  if (!PR_CREATE.test(command)) return undefined
  // The same `cd <path> &&` read `publishedText` makes: the command runs where the head is checked out.
  const cd = /^\s*cd\s+("[^"]+"|'[^']+'|[^\s;&|]+)\s*&&/.exec(command)?.[1]
  const root = cd ? (isAbsolute(unquote(cd)) ? unquote(cd) : join(workspace, unquote(cd))) : workspace
  const file = flagValue(command, 'body-file')
  if (file && file !== '-') {
    const bodyFile = isAbsolute(file) ? file : join(root, file)
    try {
      return { root, bodyFile, body: readFileSync(bodyFile, 'utf8') }
    } catch {
      return { root } // a body file the gate cannot read is checked by nothing: the mismatch rule falls back to the command's text
    }
  }
  const inline = flagValue(command, 'body')
  return inline !== undefined ? { root, body: inline } : { root }
}

/** The body with its `Test:` line set from the captured line: replaced in place when the author wrote one, appended when none. */
export function applyReceipt(body: string, command: string, lastLine: string): string {
  const receipt = `Test: ${command} -> ${lastLine}`
  const raw = body.match(TEST_LINE)
  if (raw?.index === undefined) return `${body.trimEnd()}\n\n${receipt}\n`
  return body.slice(0, raw.index) + receipt + body.slice(raw.index + raw[0].length)
}

/** `refuse` is the disagreement path: the pull request never opens. */
export type OpenVerdict =
  | { kind: 'refuse', reason: string }
  | { kind: 'open', exitCode: number, label: 'waiting-on-human' | 'needs-decision' }

/** The block the worker reads while the command runs — the merge gate's shape, because the tool_call hook is synchronous. */
export const PR_OPEN_RUNNING = 'The declared green command is running on this head before the pull request opens: its exit '
  + 'code decides whether `waiting-on-human` goes on the pull request, and its last output line becomes the body\'s '
  + '`Test:` line. Run the same command again when it finishes and it will answer.'

export const PR_OPEN_REFUSED = (claimed: string, green: GreenRun, command: string): string =>
  `Not opened: the body's Test: line claims \`${claimed}\` and the declared green command \`${command}\` on this head `
  + `answered \`${green.lastLine}\` (exit ${green.exitCode}). The receipt is the command's verbatim last output line, `
  + 'never a summary of it, and a receipt that disagrees with the run is refused — not corrected. Fix the body, the code, '
  + 'or both, and open again with what the command printed.'

/**
 * The claimed and captured lines must agree, else the open is refused; the label then follows the exit code. A body
 * with no `Test:` line claims nothing, so it cannot disagree — the receipt is appended, from the captured line only.
 */
export function openVerdict(body: string | undefined, green: GreenRun, command: string): OpenVerdict {
  const claimed = body === undefined ? undefined : testLine(body)?.result
  if (claimed && claimed !== green.lastLine) return { kind: 'refuse', reason: PR_OPEN_REFUSED(claimed, green, command) }
  return green.exitCode === 0
    ? { kind: 'open', exitCode: 0, label: 'waiting-on-human' }
    : { kind: 'open', exitCode: green.exitCode, label: 'needs-decision' }
}

export interface PrOpenGateDeps {
  workspace: string
  env: NodeJS.ProcessEnv
  run: GreenRunner
  /** GitHub as this worker speaks it — the same `gh` the report judge reads with. */
  gh: (args: string[], stdin?: string) => Promise<string>
  /** Where each verdict is recorded, so "the gate said nothing" is never the whole story. */
  record?: (entry: Record<string, unknown>) => void
}

export interface PrOpenGate {
  /** From a pi `tool_call` event: hold while the command runs, refuse a disagreement, let an agreement through. */
  onToolCall: (event: unknown) => { block: true, reason: string } | undefined
  /** From a pi `tool_result` event: when the open landed, apply the label the exit code earned. */
  onToolResult: (event: unknown) => void
}

const PULL_URL = /https?:\/\/github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/pull\/(\d+)/
const resultText = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? (content as Array<{ text?: string }>).map(b => b?.text ?? '').join('\n') : ''

/**
 * The gate, wired to one worker's events. The first `gh pr create` starts the run, repeats read it, and the first
 * bash result carrying a pull request URL spends the earned label. A re-open after a refusal gets a fresh verdict.
 */
export function prOpenGate(deps: PrOpenGateDeps): PrOpenGate {
  let reading: { key: string; settled: boolean; verdict?: OpenVerdict; green?: GreenRun } | undefined
  let earned: { label: string; exitCode: number; lastLine: string; command: string } | undefined

  const onToolCall = (event: unknown): { block: true, reason: string } | undefined => {
    const call = event as { toolName?: string, input?: Record<string, unknown> } | undefined
    if (call?.toolName !== 'bash' || typeof call.input?.command !== 'string') return undefined
    const command = call.input.command
    const at = prCreateCall(command, deps.workspace)
    if (!at) return undefined
    const green = declaredGreenCommand(at.root, deps.env)
    if (!green) {
      deps.record?.({ verdict: 'inert', reason: 'the repository declares no green command' })
      return undefined
    }
    if (!reading || reading.key !== command) {
      reading = { key: command, settled: false }
      deps.run(green, at.root).then(
        result => {
          if (reading?.key !== command) return
          reading.green = result
          reading.verdict = openVerdict(at.body, result, green)
          reading.settled = true
        },
        error => {
          // A gate whose own run failed passes nothing: say so and let the worker reopen.
          deps.record?.({ verdict: 'run-failed', reason: String(error).slice(0, 300) })
          if (reading?.key === command) reading.settled = true
        },
      ).catch(() => {})
      return { block: true, reason: PR_OPEN_RUNNING }
    }
    if (!reading.settled) return { block: true, reason: PR_OPEN_RUNNING }
    const { verdict, green: result } = reading
    reading = undefined // the verdict is spent: a re-open runs the command again, it does not reuse an old read
    if (!verdict || !result) {
      return { block: true, reason: `Not opened: the green command \`${green}\` did not answer, and an unrun command is not a `
        + 'green one. Run it yourself, fix what it reports, and open again.' }
    }
    if (verdict.kind === 'refuse') {
      deps.record?.({ verdict: 'refused', exitCode: result.exitCode, claimed: testLine(at.body ?? '')?.result, captured: result.lastLine })
      return { block: true, reason: verdict.reason }
    }
    // The two agree, so the body's `Test:` line becomes the captured line: the author's summary is no longer an input.
    if (at.bodyFile && at.body !== undefined) {
      try {
        writeFileSync(at.bodyFile, applyReceipt(at.body, green, result.lastLine))
      } catch {
        // A file the gate cannot rewrite was already checked for agreement; the refusal above is the guarantee.
      }
    }
    earned = { label: verdict.label, exitCode: result.exitCode, lastLine: result.lastLine, command: green }
    deps.record?.({ verdict: 'open', exitCode: result.exitCode, label: verdict.label, captured: result.lastLine })
    return undefined
  }

  const onToolResult = (event: unknown): void => {
    const e = event as { toolName?: string, content?: unknown } | undefined
    if (!earned || e?.toolName !== 'bash') return
    const url = PULL_URL.exec(resultText(e.content))
    if (!url) return // the open did not land: no pull request exists to label
    const open = earned
    earned = undefined
    const repo = `${url[1]}/${url[2]}`
    const number = url[3]!
    // The opposite label goes off too: a create that carried `--label waiting-on-human` keeps it past a red command otherwise.
    const opposite = open.label === 'waiting-on-human' ? 'needs-decision' : 'waiting-on-human'
    const calls: Array<Promise<unknown>> = [
      deps.gh(['pr', 'edit', number, '--repo', repo, '--add-label', open.label, '--remove-label', opposite]).catch(() => undefined),
    ]
    if (open.exitCode !== 0) {
      const body = `The declared green command \`${open.command}\` exited ${open.exitCode} on this head, so this pull request `
        + `is not labelled \`waiting-on-human\`. Its last output line:\n\n\`\`\`\n${open.lastLine}\n\`\`\`\n`
      calls.push(deps.gh(['pr', 'comment', number, '--repo', repo, '--body-file', '-'], body).catch(() => undefined))
    }
    void Promise.allSettled(calls).then(() => {
      deps.record?.({ verdict: 'labelled', repo, number, label: open.label, exitCode: open.exitCode })
    })
  }

  return { onToolCall, onToolResult }
}
