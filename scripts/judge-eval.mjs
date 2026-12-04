#!/usr/bin/env node
// The evidence for merging the judge: replays real fleet reports and shows what it would have refused.
//   PI_BOARD_REPO=o/r PI_BOARD_AUTHOR=bot node --experimental-strip-types scripts/judge-eval.mjs [count] [--model id] [--repo o/r] [--all-states]
import { execFileSync } from 'node:child_process'
import { judgePrompt, parseVerdict } from '../src/pi/report-judge.ts'

const args = process.argv.slice(2)
const num = (args.find(a => /^\d+$/.test(a)) ? Number(args.find(a => /^\d+$/.test(a))) : 8)
const modelIndex = args.indexOf('--model')
const model = modelIndex >= 0 ? String(args[modelIndex + 1] ?? '') : (args.find(a => a.startsWith('--model=')) ?? '').replace('--model=', '')
const repoIndex = args.indexOf('--repo')
const repo = repoIndex >= 0 ? String(args[repoIndex + 1]) : (process.env.PI_BOARD_REPO ?? '')
if (!repo) { console.error('name the board: --repo owner/name or PI_BOARD_REPO'); process.exit(2) }
const states = args.includes('--all-states') ? ['ready', 'blocked', 'waiting'] : ['ready']
// Only the fleet's own reports carry the `#<n> state:` lead, so the author filter names the writer account.
const author = process.env.PI_BOARD_AUTHOR ?? ''
const gh = (...a) => JSON.parse(execFileSync('gh', ['api', ...a, '--jq', '.'], { encoding: 'utf8', maxBuffer: 1 << 26 }))

const recent = gh(`repos/${repo}/issues/comments?per_page=100&sort=created&direction=desc`, '--jq', '.')
  .map(c => ({ issue: Number(c.issue_url.split('/').pop()), author: c.user?.login ?? '', at: c.created_at, body: c.body }))
  .filter(c => /^#\d+ (ready|blocked|waiting)\b/.test(c.body.trim()) && (!author || c.author === author))
const seen = new Set()
const picked = []
for (const c of recent) {
  const state = /^\#\d+ (\w+)/.exec(c.body.trim())[1]
  if (!states.includes(state) || seen.has(c.issue) || /Judge gaps/.test(c.body)) continue
  seen.add(c.issue); picked.push(c)
  if (picked.length >= num) break
}
console.log(`replaying ${picked.length} reports from ${repo} (${states.join(', ')})\n`)
let refused = 0
for (const c of picked) {
  const issue = gh(`repos/${repo}/issues/${c.issue}`, '--jq', '.')
  const comments = gh(`repos/${repo}/issues/${c.issue}/comments?per_page=100&sort=created&direction=asc`, '--jq', '.')
    .filter(x => x.created_at < c.at)
    .map(x => ({ author: x.user?.login ?? 'anonymous', at: x.created_at, body: x.body ?? '' }))
  const prompt = judgePrompt({ title: issue.title, body: issue.body ?? '', comments },
    { state: /^\#\d+ (\w+)/.exec(c.body.trim())[1], summary: c.body })
  let verdict = null
  try {
    const out = execFileSync('pi', ['--print', ...(model ? ['--model', model] : [])],
      { input: prompt, encoding: 'utf8', maxBuffer: 1 << 26, timeout: 180_000 })
    verdict = parseVerdict(out)
  } catch (error) {
    console.log(`#${c.issue} JUDGE FAILED ${String(error).slice(0, 90)}`)
    continue
  }
  if (!verdict) { console.log(`#${c.issue} answered without JSON`); continue }
  if (!verdict.enough) refused += 1
  console.log(`#${c.issue} ${verdict.enough ? 'would post  ' : 'WOULD REFUSE'}  ${issue.title.slice(0, 52)}`)
  for (const gap of verdict.missing) console.log(`             - ${gap}`)
}
console.log(`\nverdict: ${refused} of ${picked.length} would be sent back for a rewrite`)
