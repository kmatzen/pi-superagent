// A brief's writing rule was only advice: a worker posted its 3,900-character to-do list as an update (2026-11-13). These are
// the error rules of the operator's own checker (~/.pi/agent/scripts/operator-text), plus that contract's Details limits.
// agent-inbox#2134: the worker brief promises this checker; reportTool refuses the first MAX_SHAPE_REFUSALS failing calls, then posts with hints.

/** The router puts `#123 ready:` in front of line 1, so the summary's own line 1 leaves two of the 25 words free. */
export const LEAD_WORDS = 23
export const HEAD_WORDS = 160
export const PARA_WORDS = 80
const BLOCK_LINES = 8
// Exported so the brief renders its caps from the checker's own numbers (agent-inbox#2134).
export const TABLE_ROWS = 5
export const DETAIL_BULLETS = 6
export const DETAIL_WORDS = 160
const QUESTION_WORDS = 40

const INSIDER: Array<[RegExp, string, boolean?]> = [
  [/(?<!\w)(~?\/[\w.-]+\/[\w./-]+|~?\/[\w.-]+)/, 'a file path'],
  [/\b[\w.-]+\/[\w.-]+[/.][\w./-]+\b/, 'a file path'],
  [/\b[0-9a-f]{7,40}\b/, 'a commit id'],
  // A repo-relative path is undecodable off-box; the harness checker has flagged these since TASK-82 and
  // this gate has not (fixture 13). Letter-initial first segment, so `12/13` stays a measurement, not a path.
  [/\b[a-z][\w.-]*\/[\w.-]+\b/, 'a file path'],
  [/\b\d+\s*\/\s*\d+\b/, 'a test score', true],
  [/\b\d+\s*(?:passed|passing|passes|pass|failed|failing|fails?|checks?)\b/, 'a test count', true],
  [/`[^`]+`/, 'a code span'],
]
/** A figure with a unit is the news on a ticket whose subject is that measurement (agent-inbox#1721, 17 refusals). */
const MEASUREMENT = /\b\d+(?:[.,]\d+)?\s*(?:%|\b(?:GB|MB|KB|TB|GiB|MiB|KiB|TiB)(?:\/s)?\b|\b(?:ms|us|ns|bps|Gbps|Mbps)\b|\b(?:s|sec|secs|seconds|min|mins|minutes|h|hr|hrs|hours|days|weeks)\b|[x×])/i
/** Actor, action and a unit is a reported finding; a bare "19/19 pass" has none of the three, so it stays refused. */
const NAMED_ACTOR = /\b(?:I|we|our|my|the (?:fleet|router|box|janitor|worker|team|build|server|node|runner|test suite|cleaner))\b/i
const NAMED_ACTION = /\b(?:fix(?:ed|es)?|add(?:ed|s)?|clear(?:ed|s)?|clean(?:ed|s)?|free(?:d|s)?|merge[ds]?|ship(?:s|ped)?|release[ds]?|move[ds]?|remov[ee]d|delet(?:ed|es)|start(?:ed|s)?|restore[ds]?|raise[ds]?|bump(?:ed|s)?|install(?:ed|s)?|wrote|built|found|report(?:ed|s)?|land(?:ed|s)?|open(?:ed|s)?|pass(?:ed|es)?|fail(?:s|ed)?|can (?:start|run|proceed))\b/i
const JARGON = ('worktree jsonl launchd tmux pane poller symlink md5 socket pid traceback stdin stdout regex daemon sha markdown '
  + 'footer lease heartbeat artifact cutover json rpc cdp e2e unit-test test-suite gate gates boilerplate idempotent fail-open fail-closed').split(' ')
const URL = /https?:\/\/\S+|www\.\S+/g
const FENCE = /^\s*(```|~~~)/
const TABLE_ROW = /^\s*\|.*\|\s*$/
const BULLET = /^(\s*)[-*+]\s+/
/** The break before the skippable part; bold is accepted, since the receipt is rendered markdown. */
const DETAILS_HEAD = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?(?:<details>|details?|skippable|for the record|appendix|background|evidence|proof|context|technical detail)\b(?:\s*\([^)]*\))?\s*[:-]?\s*(?:\*\*|__)?\s*[:-]?\s*$/i

const words = (text: string): number => (text.match(/[^\s]+/g) ?? []).length
const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&')

function stripCode(text: string): string {
  const out: string[] = []
  let fence = false
  for (const line of text.split('\n')) {
    if (FENCE.test(line)) { fence = !fence; continue }
    if (!fence) out.push(line)
  }
  return out.join('\n')
}

function prose(text: string): string {
  const out: string[] = []
  let fence = false
  for (const line of text.split('\n')) {
    if (FENCE.test(line)) { fence = !fence; continue }
    if (fence || TABLE_ROW.test(line) || line.trimStart().startsWith('#')) continue
    out.push(line)
  }
  return out.join('\n')
}

/** A `**bold**` lead emphasises the news; a leading `*` is not a bullet (pi-harness#74: `**Fix is in review.**` was refused). */
const EMPH = /^(?:\*\*|__)+/
const LIST_LEAD = /^\s*[-*+]\s/

function leadProblems(lead: string, leadLimit: number): string[] {
  if (!lead) return ['there is no first sentence: start with the news or the ask']
  const bare = lead.replace(EMPH, '').replace(/\*\*|__/g, '').trim()
  if (/^(?:#|```|\||>)/.test(bare) || LIST_LEAD.test(lead)) return ['line 1 is a heading, list or code, not a sentence: start with one plain sentence']
  const out: string[] = []
  const plain = bare.replace(URL, ' ')
  const n = words(plain)
  if (n > leadLimit) out.push(`line 1 is ${n} words (at most ${leadLimit}): keep it to the news, and move the rest down`)
  // Only the two number-shaped rules lift, so a path, commit id, code span or insider word refuses the same lead.
  const reports = MEASUREMENT.test(plain) && NAMED_ACTOR.test(plain) && NAMED_ACTION.test(plain)
  const insider = INSIDER.find(([pattern, , numbersOnly]) => pattern.test(plain) && !(numbersOnly && reports))
  if (insider) out.push(`line 1 contains ${insider[1]} (${plain.match(insider[0])![0].slice(0, 40)}): the reader has no context for it, so move it to Details`)
  const jargon = JARGON.filter(w => new RegExp(`\\b${escape(w)}\\b`, 'i').test(plain))
  if (jargon.length) out.push(`line 1 uses insider words (${jargon.slice(0, 4).join(', ')}): say it in common words`)
  return out
}

export interface VoiceOptions {
  leadWords?: number
  /** A first post may quote the failing line, so a fenced block is structure there; in a report, code goes last. */
  allowCode?: boolean
}

export function voiceProblems(summary: string, question?: string | null, options: VoiceOptions = {}): string[] {
  const leadWords = options.leadWords ?? LEAD_WORDS
  const lines = summary.split('\n')
  const leadAt = lines.findIndex(line => line.trim())
  const lead = leadAt < 0 ? '' : lines[leadAt]!.trim()
  const rest = leadAt < 0 ? lines : lines.slice(leadAt + 1)
  const cut = rest.findIndex(line => DETAILS_HEAD.test(line))
  const main = (cut < 0 ? rest : rest.slice(0, cut)).join('\n')
  const details = cut < 0 ? '' : rest.slice(cut + 1).join('\n')
  const head = leadAt < 0 ? main : `${lines[leadAt]}\n${main}`
  const out = leadProblems(lead, leadWords)
  const headWords = words(prose(head))
  if (headWords > HEAD_WORDS) out.push(`${headWords} words come before the Details line (at most ${HEAD_WORDS}): keep three short result lines, move the rest under Details or into notes`)
  stripCode(head).split(/\n\s*\n/).forEach((para, i) => {
    if (words(para) > PARA_WORDS) out.push(`paragraph ${i + 1} is ${words(para)} words (at most ${PARA_WORDS}): split it, or move it to Details`)
  })
  let run = 0
  for (const line of head.split('\n')) {
    run = line.trim() && !FENCE.test(line) ? run + 1 : 0
    if (run === BLOCK_LINES + 1) { out.push(`more than ${BLOCK_LINES} lines run together with no blank line: one idea per line, blank lines between blocks`); break }
  }
  if (!options.allowCode && head.split('\n').some(line => FENCE.test(line))) out.push('a code or log block comes before the Details line: code goes last, or into notes')
  const body = `${summary}\n${question ?? ''}`.split('\n')
  const rows = body.filter(line => TABLE_ROW.test(line) && !/^\s*\|[\s:|-]+\|\s*$/.test(line)).length
  if (rows > TABLE_ROWS) out.push(`a table has ${rows} rows (at most ${TABLE_ROWS}): summarise it in a few lines, and put the table in the pull request`)
  if (body.some(line => { const m = BULLET.exec(line); return m && Math.floor(m[1]!.replace(/\t/g, '        ').length / 2) + 1 >= 3 })) {
    out.push('a bullet is nested three levels deep (at most two): flatten it')
  }
  const bullets = details.split('\n').filter(line => BULLET.test(line)).length
  if (bullets > DETAIL_BULLETS || words(prose(details)) > DETAIL_WORDS) {
    out.push(`Details has ${bullets} bullets and ${words(prose(details))} words (at most ${DETAIL_BULLETS} and ${DETAIL_WORDS}): keep what the person may want; the rest goes into notes`)
  }
  if (question && words(question) > QUESTION_WORDS) out.push(`the question is ${words(question)} words (at most ${QUESTION_WORDS}): ask one short yes/no question`)
  return out
}

/** The shape contract in one sentence; brief, refusal and tool description interpolate it, so no number drifts. */
export const SHAPE_RULE_TEXT = 'What passes: line 1 is the news or the ask, in at most '
  + `${LEAD_WORDS} plain words; then at most ${HEAD_WORDS} words of short result lines before a line `
  + `"Details (skippable):", under which come at most ${DETAIL_BULLETS} short bullets. File paths, code names, `
  + 'commit ids, logs and what to check next go in notes, which only the next worker on this ticket reads.'

export const VOICE_REFUSED = (problems: readonly string[]): string => 'Not reported: the summary is posted on the issue for the person who asked, '
  + `and it fails the plain-language check:\n${problems.map(p => `- ${p}`).join('\n')}\n`
  + `${SHAPE_RULE_TEXT} Fix the shape and call ticket_report again.`

export const REPORT_WRITING = 'Write for the person who asked, as a helpful colleague who knows they have not seen your session. '
  + 'Start with the meaningful result or decision, name the subject, and connect what changed to why it matters. '
  + 'Use complete sentences and short paragraphs, with enough context to understand the result; the shape rules quoted beside this text are the only word budget. '
  + 'Keep necessary technical terms and explain unfamiliar ones. Put decision links and essential evidence next to the point they support; '
  + 'long logs and worker handoff instructions belong in notes. Distinguish proposed, tested, merged, and deployed work. '
  + 'When you need a decision, name the concrete action and target, explain why their input is needed, recommend an option when appropriate, '
  + 'and say what is waiting for their answer. Required approval stays pending; silence is not permission. '
  + 'When no action is needed, make that clear where the update could sound like an ask, but do not invent an ask or a ceremonial disclaimer for an ordinary answer.'

export const REPORT_EXAMPLES = 'Examples of wording, not facts about this ticket: '
  + 'Instead of "Fixed. Green. Merge #42", write "The upload fix is ready for review. It preserves progress after a disconnect, '
  + 'so users can retry without starting over. Please review [the retry fix](<pull request URL>); it is not deployed yet." '
  + 'Instead of "Credential issue. Need your go", write "I can read the repository, but cannot push the fix. '
  + 'Can you grant the bot write access to example/app? I cannot submit the change until it has access." '
  + 'Use the actual result, link, and authorization requirements of this ticket.'
