/**
 * The pass bar: the words that say what done looks like. A Mandate without one authorizes work nobody can
 * call done, so a `ready` report is the worker's own word for it (agent-inbox#1313). An ask that writes its own
 * bar keeps those words; a plain ask gets one derived from its own text, by the same pass that writes the
 * Mandate's scope. Nothing here is a model call: the bar has to exist before a worker is launched on it.
 */

/** A heading that introduces a bar section, the way an ask writes it. */
const BAR_HEADING = /^\s*(?:#{1,6}\s*)?(?:\*\*)?(?:pass bar|acceptance criteria|acceptance tests?|exit criteria|definition of done)\b/i
/** A heading ends a bar section: the bar is what sits under its own heading, not the rest of the ask. */
const HEADING = /^\s*#{1,6}\s\S/
/** A line that states its own bar: `Done when the board loads in under a second.` */
const DONE_WHEN = /^\s*(?:[-*+]\s*)?(?:\*\*)?Done when\b(.*)$/i
// Quoted whole up to here: a longer bar stops being a line the worker reads.
const STATED_MAX = 600
const AIM_MAX = 200

/** One line in order: a bar written as a list is one sentence to the worker reading it in a brief. */
const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim()

const MARKER = /^\s*(?:#{1,6}\s*|[-*+]\s*|\d+[.)]\s*|>\s*)/

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 40)).trimEnd()}…`
}

/** The bar the ask writes for itself: a `Pass bar` / `Acceptance criteria` section, or a `Done when` line. */
export function statedBar(ask: string): string {
  const lines = String(ask ?? '').replace(/\r\n?/g, '\n').split('\n')
  const at = lines.findIndex(line => BAR_HEADING.test(line))
  if (at >= 0) {
    const items: string[] = []
    for (const line of lines.slice(at + 1)) {
      if (HEADING.test(line)) break
      const item = line.replace(MARKER, '').trim()
      if (item) items.push(item)
    }
    const text = collapse(items.join('; '))
    if (text) return clip(text, STATED_MAX)
  }
  const done = lines.map(line => DONE_WHEN.exec(line)).find(match => !!match)
  return done ? collapse(`Done when ${done[1] ?? ''}`) : ''
}

/** The ask's own words for the thing to do: the first line that says something. */
function aim(ask: string): string {
  for (const line of String(ask ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const text = collapse(line.replace(MARKER, ''))
    // A badge, a bare link, a rule, a heading of one word: lines with no ask in them.
    if (!text || !/[a-z]/i.test(text) || /^https?:\/\//i.test(text) || !/\s/.test(text)) continue
    return clip(text, AIM_MAX)
  }
  return ''
}

/**
 * The pass bar of an ask: the one it states, else one derived from its own words. Empty when the ask names
 * nothing to aim at — which is the case the accept gate refuses rather than launching a worker on a bar of air.
 */
export function passBar(ask: string): string {
  const text = String(ask ?? '')
  const stated = statedBar(text)
  if (stated) return stated
  const named = aim(text)
  if (!named) return ''
  return `Done when the change the ask names is in and works as stated — "${named}" — proved by the checks the `
    + 'repository defines for it, with the command and its result named in the report.'
}
