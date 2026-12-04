/** What a person reads on the thread when a worker's run ends: what happened, and what they can do next. */
import type { ReportOrigin } from './report-tool.ts'
import type { SavedPatch } from './patch-archive.ts'

export interface ReportedRun {
  state: string
  summary: string
  question?: string | null
  /** The pull requests the ticket now follows, by URL. */
  pullRequests?: readonly string[]
  /** When a fresh worker is called back to check what this run left running. */
  wakeAt?: string
  /** For the next worker on the ticket only: never part of a receipt. */
  notes?: string
  /** The local branch holding committed work this worker's credential could not push. */
  branch?: string
  /** The ticket workspace that holds `branch`, so the receipt's push command is copy-paste. */
  workspace?: string
  /** The bundle the router wrote of `branch`, when it could. A workspace is swept when the disk fills; this is not. */
  patch?: SavedPatch
}

const STILL_OPEN = 'The worker is still open: reply here to steer it, or close the issue to drop the ticket.'
/**
 * Whether a `waiting` report waits on a person to paste something: a token, the address a sign-in lands on, a
 * code. Measured 2026-12-01 on agent-inbox#448 — the worker's report said "paste the address you land on here
 * within two minutes" in its first line and "it runs until 06:40 UTC" in its last. The clock is the part that
 * reads as a demand, and it is the part a person away from the keyboard cannot meet.
 */
export const waitsOnPaste = (summary: string): boolean => /\bpaste[sd]?\b|\bpasting\b/i.test(summary)

/**
 * A minute-window deadline in the report's own words. A paste-dependent report loses it — the sentence it sat in
 * stays, the demand inside it goes. Nothing else is scrubbed: "within 20 minutes" about a build is a fact.
 */
const MINUTE_WINDOW = /[,(\s]*\bwithin\s+(?:a few|several|\d+|one|two|three|four|five|six|ten|fifteen|thirty|sixty)\s*(?:minutes?|mins?|min|seconds?|secs?|hours?|hrs?)\b[^.;\n]*/gi

/** The long fallback, named: the reply is the trigger, the watcher is only the fast path (agent-inbox#1321). */
const PASTE_WAIT = 'The paste is accepted at any hour: this report does not run out, and your reply is what starts the work again. '
  + 'A watcher polls this thread as the fast path, and a paste that lands after it stopped costs nothing.'
const IN_REVIEW = 'This ticket stays open until the pull request is merged or closed; comments and reviews on it go to the worker.'
const IN_REVIEW_MANY = 'This ticket stays open until its pull requests are merged or closed; comments, reviews and each merge go to the worker.'

/** One pull request keeps its one line; several are numbered in the order the worker said to merge them. */
function pullLines(urls: readonly string[], tracker?: string): string {
  if (urls.length === 1) return `\n\n**Pull request:** ${urls[0]}`
  return `\n\n**Pull requests, in merge order:**\n${urls.map((url, i) => `${i + 1}. ${url}`).join('\n')}`
    + (tracker ? `\n\nEach one's state, kept current: ${tracker}` : '')
}

/**
 * The patch a person pushes. Measured 2026-12-01: five tickets ended "done, and someone with rights must push
 * it" with no branch named on the issue, so the reader had to go hunting for the work (agent-inbox#1304).
 * The bundle is named too, because the workspace is on the disk the fleet keeps under a free-space floor: on
 * 2026-12-05 one of these patches was swept out of the very directory this line points at.
 */
function patchLines(branch: string, workspace?: string, patch?: SavedPatch): string {
  const safe = branch.replace(/[`\s]/g, '').slice(0, 200)
  const saved = patch ? `\n\nSafe copy (the workspace is swept when the disk fills; this is not): \`${patch.file}\` `
    + `\u2014 \`git clone --branch ${safe} ${patch.file}\` takes it with the history.` : ''
  if (!workspace) return `\n\n**Patch, ready for a person to push:** branch \`${safe}\` in this ticket's workspace.${saved}`
  return `\n\n**Patch, ready for a person to push:** branch \`${safe}\` in \`${workspace}\`. One command: `
    + `\`git -C ${workspace} push origin ${safe}\`${saved}`
}
/**
 * The terminal end, said out loud. A `ready` report with no pull request ends the ticket in the engine and
 * left nothing to read on the issue: no merge to wait for, no door closed, so the board kept asking (measured
 * 2026-11-09, #255 dispatched four workers after its merge). The router closes the issue with these words;
 * `superagent restart` is not a door, and neither is a label that stays on.
 */
const FINISHED = 'This ticket ends with the report: no pull request is open on it, so nothing runs it now, and this issue closes with it. '
  + 'A comment on the closed issue, or reopening it, starts the work again; nothing else does.'
/** A `ready` report whose work sits on an unpushed branch is not finished work: it lands when a person pushes it.
 *  Saying "the work that landed" here is how a closed ticket reads as shipped code that never left the box (#1304). */
const FINISHED_PATCH = 'This ticket ends with the report: no pull request is open on it, and this work lands when a person pushes '
  + 'the branch above. Nothing runs it now, and this issue closes with it. A comment on the closed issue, or reopening it, '
  + 'starts the work again; nothing else does. Push it, or comment here to keep the ticket open for it.'

// checksPending (inbox#667): a followed pull's checks are still running, so an event, not the timer, is the next check.
export function receiptText(thread: string, origin: ReportOrigin, run: ReportedRun, relaunched = false, tracker?: string,
  checksPending = false): string {
  const head = `${thread} ${run.state}: ${run.summary}`
  // A paste-dependent `waiting` end reads with its minute-window demand removed (agent-inbox#1321); the double
  // space the strip leaves is the only trace, and the sentence that carried it keeps its subject.
  const pasteHead = `${thread} ${run.state}: ${run.summary.replace(MINUTE_WINDOW, '')}`.replace(/\s{2,}/g, ' ')
  switch (origin) {
    case 'crash':
      return relaunched
        ? `${head}\n\nThe router started a fresh worker on it. If that one crashes too, nothing runs this ticket until \`superagent restart\`, and closing the issue drops it.`
        : `${head}\n\nNothing is working on this ticket now: \`superagent restart\` gives it a fresh worker, and closing the issue drops it.`
    case 'launch':
      return `${head}\n\nThe router tries again on every poll until the cause is fixed or the issue is closed.`
    case 'silent':
      return `${thread}: the worker stopped without reporting a result.\n\n${STILL_OPEN}`
    case 'worker': {
      const pulls = run.pullRequests?.length ? pullLines(run.pullRequests, tracker) : ''
      const patch = run.branch ? patchLines(run.branch, run.workspace, run.patch) : ''
      const next = !run.wakeAt ? '' : checksPending
        ? `\n\nNext check: a fresh worker the moment its pull-request checks finish; a timed backstop looks at it at ${run.wakeAt.slice(11, 16)} UTC if nothing fires.`
        : `\n\nNext check: a fresh worker looks at it at ${run.wakeAt.slice(11, 16)} UTC.`
      if (run.state === 'blocked') {
        return `${head}${pulls}${patch}\n\n${run.question ? `**Question:** ${run.question}\n\n` : ''}Reply here; the worker reads every comment.${next}`
      }
      // A person's paste gets the indefinite wording, not a clock: the wake is a re-check of the thread, and the
      // reply is what resumes the ticket (PR 28 `release-on-report`, PR 49 `wt/resume-on-person-reply`).
      if (run.state === 'waiting') return waitsOnPaste(run.summary)
        ? `${pasteHead}${pulls}${patch}\n\n${PASTE_WAIT}`
        : `${head}${pulls}${patch}${next}`
      if (run.state === 'failed') return `${head}${pulls}${patch}\n\n${STILL_OPEN}`
      if (run.state === 'ready' && !pulls) return `${head}${patch}\n\n${run.branch ? FINISHED_PATCH : FINISHED}`
      return run.state === 'ready' && pulls ? `${head}${pulls}\n\n${(run.pullRequests?.length ?? 0) > 1 ? IN_REVIEW_MANY : IN_REVIEW}` : `${head}${pulls}`
    }
  }
}

/**
 * The engine ends a ticket with its pull requests without a word; this is the word, on the issue. Each pull
 * carries its own outcome, because a ticket can open several: the engine ends it on the LAST close, and
 * naming every pull by that one outcome told the person that a merged pull request had been closed. A question the
 * worker asked and nobody answered rides along, because the ticket's end clears it and this is the thread's last word.
 */
export function pullEndText(thread: string, pulls: ReadonlyArray<{ url: string; outcome: 'merged' | 'closed'; confirmed?: boolean }>,
                            checkAt?: string, question?: string): string {
  const urls = (list: string[]): string => list.join(', ') || 'its pull request'
  const asked = question ? `\n\n**The question that was open when it ended:** ${question}` : ''
  // `confirmed: false` is a record a failed read left, not an outcome this account watched: GitHub answers 404 for a
  // repository it cannot see, and a board issue closed on "closed without merging" about a pull request that merged.
  const unseen = pulls.filter(p => p.confirmed === false).map(p => p.url)
  const seen = pulls.filter(p => p.confirmed !== false)
  const door = unseen.length
    ? `\n\n**I cannot see ${urls(unseen)}:** GitHub answers 404 for that repository, so its state is a record from a read `
      + 'I cannot repeat, not something I watched. Comment here when the work has landed and I will take your word for it.'
    : ''
  const merged = seen.filter(p => p.outcome === 'merged').map(p => p.url)
  const closed = seen.filter(p => p.outcome === 'closed').map(p => p.url)
  if (!seen.length && unseen.length) return `${thread}: this ticket ends, and I cannot say how ${urls(unseen)} ended.${door}${asked}`
  if (checkAt) {
    const what = [merged.length ? `${urls(merged)} merged` : '', closed.length ? `${urls(closed)} closed without merging` : ''].filter(Boolean).join(' and ')
    return `${thread}: ${what || `${urls([])} ended`}. A fresh worker still makes the check the last one asked for at ${checkAt.slice(11, 16)} UTC, `
      + 'and this issue stays open until it reports.' + door + asked
  }
  if (!closed.length) return `${thread} merged: ${urls(merged)}. This ticket is done.${door}${asked}`
  if (!merged.length) return `${thread}: ${urls(closed)} closed without merging, so this ticket ends. A comment here starts the work again.${door}${asked}`
  return `${thread}: ${urls(merged)} merged and ${urls(closed)} closed without merging, so this ticket ends with the work that landed. `
    + `A comment here starts the work again.${door}${asked}`
}

