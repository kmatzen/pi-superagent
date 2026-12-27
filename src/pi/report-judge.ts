/**
Word counts made workers drop facts (33 of 91 fleet comments under 520 characters, 2026-12-03), so the operator
asked for a judge that reads the same issue page they read and rules on one thing: after this, can they act?
 */

export type JudgeDraft = { state: string; summary: string; question?: string | null }
export type IssuePage = { title: string; body: string; comments: Array<{ author: string; at: string; body: string }> }
export type JudgeVerdict = { enough: boolean; missing: string[] }
export type JudgeRun = (prompt: string) => Promise<string>

export const JUDGE_SYSTEM = `You are the operator of a fleet of coding agents, reading one issue page. It is your only
window into this work: no chat, no terminal, no code access, and nothing outside this page. At the end of the page is a
report a worker wants to post.

Decide one thing: after reading this report, can you act? You can act when the page tells you:
- what the worker did or found, in words a person outside the codebase reads without guessing;
- the size or effect of it, with units, when the work is about speed, size, count, cost or risk;
- what happens next by itself, and what you specifically must do, including "nothing";
- what is unresolved, and when the worker speaks again;
- what each link is for, when a link is offered.

When the report asks for a decision, the reader must know the concrete action and target, why their input is needed,
and what is waiting for their answer. A real choice should include enough context to compare the options and understand
the worker's recommendation. Required approval stays pending: silence is not permission. Do not invent a decision,
a deadline, or a request for approval when the work does not need one. An ordinary answer need not carry a ceremonial
"No decision needed" sentence. Distinguish a proposed change from a tested, merged, or deployed one.

Judge only what a reader of this page can understand and act on. Do not judge style, taste, length, tone, formatting,
punctuation, file paths, identifiers, units of measurement, counts of tests, the ticket's own vocabulary, or how the
work was done. When the ticket is about a measurement — free disk, build time, size, cost, count, speed — the figure IS
the news: a report that names the number, its unit, and what it is measured against is complete on that point, and
refusing it for carrying the figure refuses the only wording that can carry the ticket. Do not invent requirements the
page does not raise. A short report that is complete passes. A report that names a decision you must make and gives
what that decision needs passes.`

export function judgePrompt(page: IssuePage, draft: JudgeDraft): string {
  const comments = (page.comments ?? []).slice(-30)
  const thread = comments.length
    ? comments.map(c => `--- ${c.author} at ${c.at}\n${c.body.trim().slice(0, 2000)}`).join('\n\n')
    : '(no earlier comments)'
  return `${JUDGE_SYSTEM}

=== ISSUE ===
${page.title}

${(page.body ?? '').trim() || '(no description)'}

=== COMMENTS, OLDEST FIRST ===
${thread}

=== REPORT THE WORKER WANTS TO POST (state: ${draft.state}) ===
${(draft.summary ?? '').trim()}
${draft.question ? `\nQUESTION IT ASKS: ${String(draft.question).trim()}` : ''}

Answer with JSON only: {"enough": true|false, "missing": ["one thing you cannot act on, in plain words", ...]}
One sentence per item: name what is missing, not how you would rewrite it, and quote the report's own words the item
is about — code drops every item that quotes no phrase from the report, and a verdict whose items are all dropped
counts as enough, so a verdict that names no phrase from the report changes nothing. If you can act,
return {"enough": true, "missing": []}.`
}

export function parseVerdict(text: string): JudgeVerdict | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const raw = JSON.parse(text.slice(start, end + 1)) as { enough?: unknown; missing?: unknown }
    if (typeof raw.enough !== 'boolean') return null
    const missing = Array.isArray(raw.missing) ? raw.missing.map(m => String(m).trim()).filter(Boolean) : []
    return { enough: raw.enough, missing: raw.enough ? [] : missing.slice(0, 6) }
  } catch {
    return null
  }
}

export const JUDGE_REFUSED = (missing: readonly string[]): string =>
  'The report review found information a reader needs before they can act:\n'
  + missing.map(m => `- ${m}`).join('\n')
  + '\nKeep the useful explanation and facts, add the missing context, then call ticket_report again. '
  + 'Do not shorten the report just to satisfy a style formula or invent a request for approval.'

/** The prompt's closing instruction, made code (agent-inbox#2129): an item is actionable only when it quotes a
 *  phrase from the report (backticks/straight/curly, case- and whitespace-normalised); all-dropped reads as enough. */
const QUOTED_SPAN = /`[^`]+`|"[^"]+"|“[^”]+”/g
const normalise = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim()

export function quotableVerdict(verdict: JudgeVerdict, draft: JudgeDraft):
  { verdict: JudgeVerdict; unquoted: string[] } {
  if (verdict.enough || verdict.missing.length === 0) return { verdict, unquoted: [] }
  const summary = normalise(draft.summary ?? '')
  const unquotable = (item: string): boolean => {
    const spans = item.match(QUOTED_SPAN) ?? []
    return !spans.some(span => {
      const quoted = normalise(span.slice(1, -1))
      return quoted !== '' && summary.includes(quoted)
    })
  }
  const unquoted = verdict.missing.filter(unquotable)
  const missing = verdict.missing.filter(item => !unquotable(item))
  if (missing.length === 0) return { verdict: { enough: true, missing: [] }, unquoted }
  return { verdict: { enough: false, missing }, unquoted }
}

/** The worker's judge.jsonl sink, so a verdict dropped for quoting nothing is a countable event, not a silent pass. */
export type JudgeLog = (record: { verdict: 'unquoted'; items: string[] }) => void

export function makeJudge(page: () => Promise<IssuePage>, run: JudgeRun, log?: JudgeLog) {
  return async (draft: JudgeDraft): Promise<JudgeVerdict> => {
    const verdict = parseVerdict(await run(judgePrompt(await page(), draft)))
    if (!verdict) throw new Error('the judge answered without the JSON it was asked for')
    const quotable = quotableVerdict(verdict, draft)
    if (quotable.unquoted.length) log?.({ verdict: 'unquoted', items: quotable.unquoted })
    return quotable.verdict
  }
}

/** A judge that cannot run must not silence the fleet, and a judge that never agrees must not trap the worker. */
export function judgeGate(judge: ((draft: JudgeDraft) => Promise<JudgeVerdict>) | undefined, maxRefusals = 2) {
  let refusals = 0
  return async (draft: JudgeDraft): Promise<{ allow: boolean; note?: string }> => {
    if (!judge) return { allow: true }
    let verdict: JudgeVerdict
    try {
      verdict = await judge(draft)
    } catch (error) {
      return { allow: true, note: `the report judge could not read it (${String(error).slice(0, 120)}), so the report posted unjudged` }
    }
    if (verdict.enough) return { allow: true }
    if (refusals >= maxRefusals) {
      return { allow: true, note: `the judge still found gaps after ${refusals} rewrites: ${verdict.missing.join('; ')}` }
    }
    refusals += 1
    return { allow: false, note: JUDGE_REFUSED(verdict.missing) }
  }
}

export const issueFromText = (text: string): number | undefined => {
  const found = /#(\d{1,7})\b/.exec(text ?? '')
  return found ? Number(found[1]) : undefined
}

/** The judge reads with the worker's own model class, the operator's choice on 2026-12-03. */
export function piJudge(model?: string, spawn: (args: string[], input: string) => Promise<string> = runPi,
  timeoutMs = 90_000): JudgeRun {
  return prompt => withTimeout(spawn(['--print', ...(model ? ['--model', model] : [])], prompt), timeoutMs,
    `the report judge did not answer in ${timeoutMs / 1000}s`)
}

function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    work.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
  })
}

async function runPi(args: string[], input: string): Promise<string> {
  const { spawn } = await import('node:child_process')
  return new Promise((resolve, reject) => {
    const child = spawn('pi', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve(out) : reject(new Error(`pi exited ${code}: ${err.slice(0, 200)}`)))
    child.stdin.end(input)
  })
}

export const issuePage = async (repo: string, issue: number | undefined,
  call: (args: string[], stdin?: string) => Promise<string>): Promise<IssuePage> => {
  if (!repo || !issue) throw new Error('the report judge needs a repo and an issue number to read the page')
  const meta = JSON.parse(await call(['api', `repos/${repo}/issues/${issue}`])) as { title?: string; body?: string }
  const rows = JSON.parse(await call(['api',
    `repos/${repo}/issues/${issue}/comments?per_page=100&sort=created&direction=desc`])) as
    Array<{ user?: { login?: string }; created_at?: string; body?: string }>
  return {
    title: meta.title ?? '',
    body: meta.body ?? '',
    comments: rows.reverse().map(r => ({ author: r.user?.login ?? 'anonymous', at: r.created_at ?? '', body: r.body ?? '' })),
  }
}

export const JUDGE_READING = 'The report judge is reading the issue page as its operator does. '
  + 'Call ticket_report again in a few seconds and it will answer.'

/** The tool_call hook is synchronous, so the judge runs behind it: a report is held while the page is
 *  being read, and the same draft is judged once. Gaps come back as the operator's own words. */
export const MAX_JUDGE_REFUSALS = 2

export type Review = { block?: string; reading?: boolean; gaps?: string[]; refusals?: number }

/** The tool_call hook is synchronous, so the judge runs behind it: a report is held while the page is being
 *  read, and the same draft is judged once. The caller keeps the draft: a worker that ends its turn during a
 *  hold must not lose the report, which is the defect the operator named on 2026-12-03. */
export function reportReviewer(judge: ((draft: JudgeDraft) => Promise<JudgeVerdict>) | undefined, maxRefusals = 2) {
  let slot: { key: string; settled: boolean; verdict?: JudgeVerdict; error?: string } | undefined
  let refusals = 0
  const keyOf = (d: JudgeDraft): string => `${d.state}|${d.summary}|${d.question ?? ''}`
  return (draft: JudgeDraft): Review => {
    if (!judge) return {}
    const key = keyOf(draft)
    if (!slot || slot.key !== key) {
      slot = { key, settled: false }
      judge(draft).then(
        verdict => { if (slot?.key === key) { slot.verdict = verdict; slot.settled = true } },
        error => { if (slot?.key === key) { slot.error = String(error); slot.settled = true } })
      return { block: JUDGE_READING, reading: true }
    }
    if (!slot.settled) return { block: JUDGE_READING, reading: true }
    if (slot.error) return {}
    const verdict = slot.verdict!
    if (verdict.enough) return {}
    if (refusals >= maxRefusals) return { gaps: verdict.missing, refusals }
    refusals += 1
    return { block: JUDGE_REFUSED(verdict.missing), gaps: verdict.missing, refusals }
  }
}
