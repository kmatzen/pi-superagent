export const POST_STRUCTURE = 'GitHub renders a single newline as a soft break, so text written as one line shows its reader '
  + 'one run-on paragraph. Write GitHub markdown in blocks: a blank line between every paragraph, heading, list, '
  + 'table and code fence, and two trailing spaces where a line is meant to break inside a paragraph. Write real '
  + 'newlines — never `\\n` escapes, never `<br>`.'

/** Only an unstructured paragraph is checked; this is not a budget for the whole explanation. */
export const RUN_ON_WORDS = 160

export const MAX_ACK_REFUSALS = 2

/** A judge that will not write a bar gets this many asks before the accept is parked for a person. */
export const MAX_BAR_REFUSALS = 2

export const ACK_FORMAT = 'The first reply on the issue: acknowledge the actual task and explain the next useful step '
  + 'in natural, complete sentences. Give enough context to show what you understood; do not reduce it to "On it" '
  + 'or repeat the whole ticket. Keep necessary names and technical terms. There is no fixed sentence count or word budget. '
  + POST_STRUCTURE

const FENCE = /^\s*(```|~~~)/
const BLOCK_MARKER = /^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||!\[|\[\^[^\]]+\])/
const TABLE_ROW = /^\s*\|.*\|\s*$/
const words = (text: string): number => (text.match(/[^\s]+/g) ?? []).length

export function postBlocks(text: string): string[] {
  const out: string[] = []
  let current: string[] = []
  let fence: string | null = null
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const open = FENCE.exec(line)
    if (fence) {
      current.push(line)
      if (open && open[1] === fence) { out.push(current.join('\n')); current = []; fence = null }
      continue
    }
    if (open) { fence = open[1]!; current.push(line); continue }
    if (line.trim()) { current.push(line); continue }
    if (current.length) { out.push(current.join('\n')); current = [] }
  }
  if (current.length) out.push(current.join('\n'))
  return out
}

export function runOnProblems(text: string): string[] {
  const wall = postBlocks(text ?? '').find(b => !TABLE_ROW.test(b)
    && !b.split('\n').some(line => BLOCK_MARKER.test(line)) && words(b) > RUN_ON_WORDS)
  if (!wall) return []
  return [`one block of ${words(wall)} words has no blank line and no markdown in it, so GitHub renders it as one `
    + 'run-on paragraph: break it into paragraphs and lists with blank lines between them']
}

/** Keeps every break, and keeps the two trailing spaces that *are* a hard break: a linter that strips them turns
 *  a hard break back into a soft one, which is the defect this file exists to fix. */
export function normalizePost(text: string): string {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n')
  const out: string[] = []
  let fence = false
  let blanks = 0
  for (const line of lines) {
    if (FENCE.test(line)) { fence = !fence; out.push(line.replace(/[ \t]+$/, '')); blanks = 0; continue }
    if (fence) { out.push(line); continue }
    if (!line.trim()) { blanks += 1; if (blanks <= 1) out.push(''); continue }
    blanks = 0
    out.push(/ {2,}$/.test(line) ? `${line.replace(/ +$/, '')}  ` : line.replace(/[ \t]+$/, ''))
  }
  while (out.length && !out.at(-1)!.trim()) out.pop()
  return out.join('\n')
}

const plainTitle = (title: string): string => String(title ?? '')
  .replace(/`/g, '').replace(/https?:\/\/\S+/g, '').replace(/\s+/g, ' ').trim().slice(0, 120)

/** Fallback acknowledgements omit path-bearing titles because they may contain private workspace details. */
const PATHLIKE = /\S*\/\S/

/** Composed from the accept's own fields, for a judge that will not write a first post that renders. */
export function fallbackAcknowledgement(title: string): string {
  const named = plainTitle(title)
  const subject = named && !PATHLIKE.test(named) ? `“${named}”` : 'this request'
  return `I'm working on ${subject}.\n\nI'll post the result on this issue. If you have more context, add a comment here.`
}

export const ACK_REFUSED = (problems: readonly string[]): string =>
  'Not decided: the acknowledgement is the first thing the person who asked reads on their issue, and it would '
  + 'not render as written:\n' + problems.map(p => `- ${p}`).join('\n') + '\n'
  + POST_STRUCTURE + '\n'
  + 'Keep the explanation and its facts; add paragraph breaks where the topic changes. '
  + 'Call ticket_decide again with the same evalId, kind, title, scope and reason, and '
  + 'the acknowledgement fixed. Nothing is decided yet.'

/** What a worker is told when a command would publish a wall of text, in the same voice as `NOT_ENGLISH`. */
export const PUBLISH_REFUSED = (problems: readonly string[]): string =>
  'Not sent: what this command publishes would not render as written:\n' + problems.map(p => `- ${p}`).join('\n') + '\n'
  + POST_STRUCTURE + '\n'
  + 'Rewrite the body in blocks and send it again.'

/** The judge's named refusal when its accept carries no bar and the ask's own text yields none either. */
export const BAR_REFUSED = 'Not accepted: this mandate names no pass bar, so nothing says what done looks like and a '
  + '`ready` report would be the worker\'s own word for it. Call ticket_decide again with the same evalId, kind, title, '
  + 'scope and reason, plus `bar`: the acceptance the ask states, or, when it states none, one line naming the change '
  + 'that must be in and the check that proves it. Nothing is decided yet.'

/** What the judge is told when its barless accept is parked for a person instead of decided. */
export const BAR_PARKED = 'Not accepted: recorded as `noPassBar` and parked for the person who asked, with the reason '
  + 'posted on their issue. No worker started, and nothing runs on it until they write the bar.'

/** What the person who asked reads on their issue when the accept is parked for want of a bar. */
export const NO_BAR_NOTICE = 'I have not started this request because I cannot tell what outcome you want me to verify.\n\n'
  + 'Please describe what successful work should look like—for example, a test that should pass or behavior you want changed. '
  + 'I will leave the issue open and wait for that clarification.'
