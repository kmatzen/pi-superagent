/**
 * What a worker's `ready` report has to be able to cite before a merge claim counts as finished.
 *
 * The standing orders a fleet worker is handed end with `arm auto-merge and PROVE the arming: reporting an
 * armed merge that is not armed is the failure I care about most`. That rule lives in a prompt, and a prompt
 * is a wish: a report that says "auto-merge armed, CI green" is accepted by every reader on the board and
 * none of them has looked at GitHub. Measured 2026-12-04 on the board (agent-inbox): a board issue was
 * closed as merged while its pull request was still open, unarm, and its head red.
 *
 * So the claim gets a source. This reads the three facts off GitHub — the test line the fleet's own order
 * puts in the pull request body, the checks at the head the merge would land, and the arming the API reports
 * back — and the report gate refuses a `ready` that cannot cite them. Every fact is a read, not a quote from
 * the worker, so the claim and the readback cannot disagree silently.
 *
 * No checks at the head is proven by the runner receipt when the repository's trunk has none either: 38 of the
 * 83 repositories the bot reaches run no build (agent-inbox#1641, operator ruling 2026-12-11), unread trunk = no.
 */
import { spawn } from 'node:child_process'
import { parsePull } from './pulls.ts'
import { contractGateProblems } from './intake-contract.ts'
import type { AsyncReportTool } from './report-tool.ts'

/** One pull request, as GitHub answers for it. Every field is a read; nothing is the worker's word. */
export interface PullEvidence {
  repo: string
  number: number
  /** The head the checks below belong to, so a green read cannot name a head that has since moved. */
  headSha: string
  /** The commit the checks are read at — the same head GitHub graded, not one read later. */
  checksSha: string
  merged: boolean
  draft: boolean
  /** GitHub's own verdict on landing this head on its base. */
  mergeable?: boolean
  mergeState?: string
  /** GitHub's rollup of the head: `success`, `failure`, `pending`, or unknown when it says nothing. */
  ci: string
  /** Whether the repository runs a build at all, read off its default branch: proof of a build's absence only. */
  trunkCi?: 'none' | 'checks' | 'unknown'
  /** The arming, read back: the standing orders' "must be non-null", as a value. */
  autoMergeArmed: boolean
  /** The body `gh pr create` wrote: where the fleet's `Test: <command> -> <last line>` line lives. */
  body: string
}

/** Reads one pull request. A read that fails is `undefined`, and the report gate says so. */
export type PullEvidenceReader = (repo: string, number: number) => Promise<PullEvidence | undefined>

/** What `gh api repos/<repo>/pulls/<n>` answers, as far as this reader looks into it. */
export interface GhPull {
  number?: number
  draft?: boolean
  merged?: boolean
  mergeable?: boolean | null
  mergeable_state?: string
  body?: string
  auto_merge?: unknown
  head?: { sha?: string }
}

/** What the check rollup answers for a commit: the same four answers the router's own checks read returns. */
export type GhChecks = 'passed' | 'pending' | 'failed' | 'none' | 'unknown'

export const CI_STATE: Record<GhChecks, string> = {
  passed: 'success', pending: 'still running', failed: 'failure', none: 'nowhere to be found', unknown: 'unknown',
}

const rollup = (state: string | null | undefined): GhChecks =>
  state === 'SUCCESS' ? 'passed' : state === 'PENDING' || state === 'EXPECTED' ? 'pending'
    : state === undefined || state === null ? 'none' : 'failed'

const CHECKS_QUERY = 'query($owner:String!,$name:String!,$ref:String!){ repository(owner:$owner,name:$name){'
  + ' object(expression:$ref){ ... on Commit { statusCheckRollup { state } } } } }'

/**
 * The checks at a head, read the way the router reads them: the commit's statusCheckRollup, not a list of
 * runs. Measured 2026-12-04 on agent-inbox#1427: `commits/<sha>/status` answers `{}` for a
 * commit whose Jenkins check is required and pending, so a gate built on it reads "no statuses" as green.
 */
export async function checksState(repo: string, sha: string,
  json: (args: string[]) => Promise<unknown>): Promise<string> {
  if (!sha) return 'unknown'
  const [owner, name] = repo.split('/')
  const out = await json(['api', 'graphql', '-f', `query=${CHECKS_QUERY}`, `-f=owner=${owner}`, `-f=name=${name}`, `-f=ref=${sha}`])
    .catch(() => undefined) as { data?: { repository?: { object?: { statusCheckRollup?: { state?: string } | null } } } } | undefined
  if (!out) return 'unknown'
  return CI_STATE[rollup(out.data?.repository?.object?.statusCheckRollup?.state)]!
}

const TRUNK_QUERY = 'query($owner:String!,$name:String!){ repository(owner:$owner,name:$name){ defaultBranchRef{ '
  + 'target{ ... on Commit { history(first:6){ nodes { statusCheckRollup { state } } } } } } } }'

/** Read the trunk, not the head: `none` at the head means both "no build here" and "not reported on it yet". */
export async function trunkChecksState(repo: string,
  json: (args: string[]) => Promise<unknown>): Promise<'none' | 'checks' | 'unknown'> {
  const [owner, name] = repo.split('/')
  const out = await json(['api', 'graphql', '-f', `query=${TRUNK_QUERY}`, `-f=owner=${owner}`, `-f=name=${name}`])
    .catch(() => undefined) as { data?: { repository?: { defaultBranchRef?: { target?: {
      history?: { nodes?: { statusCheckRollup?: { state?: string } | null }[] } | null } | null } | null } } | null } | undefined
  const nodes = out?.data?.repository?.defaultBranchRef?.target?.history?.nodes
  if (!nodes?.length) return 'unknown'
  return nodes.some(node => node?.statusCheckRollup) ? 'checks' : 'none'
}

export interface PullEvidenceReaderOptions {
  /** `gh api repos/<repo>/pulls/<n>` and `gh api graphql …`, as JSON. A rejection is a missing fact. */
  request: (repo: string, number: number) => Promise<PullEvidence | undefined>
  /** The repository a bare pull request number belongs to. */
  repo?: string
  /** Where a read that threw is recorded, so "the gate said nothing" is never the whole story. */
  fail?: (error: unknown, repo: string, number: number) => void
}

/**
 * The reader the worker's pane and the router's report path both use: a pull request read and the checks at
 * the head that read names. A pull request that cannot be read is a refused report, never a passed one —
 * a gate that is silent when its own read failed is a gate that passes whatever GitHub was not asked about.
 */
export function pullEvidenceReader(o: PullEvidenceReaderOptions): { read: PullEvidenceReader } {
  return {
    read: async (repo, number) => {
      try {
        return await o.request(repo, number)
      } catch (error) {
        o.fail?.(error, repo, number)
        return undefined
      }
    },
  }
}

/** The fleet's own evidence line, from the standing orders: `Test: <command> -> <last output line>`. */
export const TEST_LINE = /^[ \t>*-]*test[ \t]*:[ \t]*(\S[^\n]*?)[ \t]*$/im

/** A body line is the evidence line with its blockquote or list marker taken off; the marker is formatting. */
const plain = (line: string): string => line.replace(/^[ \t>*-]+/, '').trim()

/** The test line, read out of the pull request body: the command, and what it printed last. */
export function testLine(body: string): { line: string; command: string; result?: string } | undefined {
  const raw = body.match(TEST_LINE)?.[0]
  if (!raw) return undefined
  const line = plain(raw)
  const arrow = line.split(/\s->\s/)
  const command = (arrow[0] ?? '').replace(/^[Tt]est:[ \t]*/i, '').trim()
  const result = arrow.slice(1).join(' -> ').trim()
  return command ? { line, command, ...(result ? { result } : {}) } : undefined
}

export interface EvidenceProblem {
  url: string
  /** What the read says, one clause per missing fact, in the words the worker can act on. */
  missing: string[]
}

/** Where the runner receipt replaces green checks (ruling 2026-12-11, agent-inbox#1641): a receipt is still required. */
export const receiptIsTheProof = (evidence: PullEvidence, test?: { result?: string }): boolean =>
  evidence.ci === CI_STATE.none && evidence.trunkCi === 'none' && Boolean(test?.result)

/** The three facts a merge claim must cite, all of them read: a test that ran, CI green at that head, and the merge armed. */
export function evidenceProblems(evidence: PullEvidence | undefined, url: string): EvidenceProblem | undefined {
  if (!evidence) {
    return { url, missing: ['GitHub was not readable for it, so nothing about it is known — arm auto-merge and report again'] }
  }
  const missing: string[] = []
  const test = testLine(evidence.body)
  if (!test) {
    missing.push('its body carries no `Test: <command> -> <last output line>` line, so no test run is recorded on it')
  } else if (!test.result) {
    missing.push(`its test line \`${test.line}\` names a command and no result — paste the command's last output line after \`->\``)
  }
  if (evidence.draft) missing.push('it is still a draft, so nothing lands from it')
  if (evidence.mergeable === false) {
    missing.push(`GitHub says it is not mergeable (${evidence.mergeState ?? 'mergeable: false'}) — rebase it on its base`)
  }
  if (evidence.ci !== 'success' && !receiptIsTheProof(evidence, test)) {
    missing.push(evidence.ci === CI_STATE.none
      ? `its checks at head ${evidence.checksSha.slice(0, 7)} are ${evidence.ci} and its trunk reads \`${evidence.trunkCi ?? 'unknown'}\`: `
        + 'where the repository runs a build the merge has to show it green — a `Test:` line proves a run, not a build'
      : `its checks at head ${evidence.checksSha.slice(0, 7)} are ${evidence.ci}, not green`)
  }
  if (!evidence.merged && !evidence.autoMergeArmed) {
    missing.push('auto-merge is not armed and it is not merged: `gh pr merge <n> --repo <repo> --auto --squash`, '
      + 'then `gh pr view <n> --repo <repo> --json autoMergeRequest` — a null there is not an armed merge')
  }
  return missing.length ? { url, missing } : undefined
}

export const MERGE_SURFACE_REFUSED = (problems: readonly EvidenceProblem[]): string =>
  `report blocked with the merge surface: this ticket's work merges, and a ready report has to cite the merge `
  + `as GitHub reads it — a test that ran, checks green at the head (in a repository that runs no build at all, `
  + `the runner receipt stands in for the build), the merge armed, and an answer for every numbered comment of `
  + `the newest human review. Read back:\n`
  + problems.map(p => `- ${p.url}: ${p.missing.join('; ')}`).join('\n')
  + '\nNothing was reported; fix it, read it back, and call ticket_report again.'

/** The report is held while the reads run — the judge's shape, because the tool_call hook is synchronous. */
export const MERGE_SURFACE_READING = 'The merge surface is being read from GitHub: the test line on the pull request, '
  + 'its checks at the head it would land, and whether auto-merge is armed. Call ticket_report again in a few seconds and it will answer.'

/** A gate whose own read failed passes nothing: an unread merge is not a proven one, and the worker must know which it got. */
export const MERGE_SURFACE_UNREADABLE = (pullRequests: string): string =>
  `report blocked with the merge surface: GitHub answered nothing for ${pullRequests}, so its test, its checks and its `
  + 'arming are unknown, and an unread merge is not a proven one. Read it back yourself (`gh pr view <n> --repo <repo> '
  + '--json autoMergeRequest`), arm it if it is not, and call ticket_report again. Nothing was reported.'

/** A ready report on a merge-surface ticket, checked against GitHub. Silent when there is nothing to check. */
export async function mergeSurfaceProblems(
  pullRequests: readonly string[],
  read: PullEvidenceReader,
  contractGates: readonly string[] = [],
): Promise<EvidenceProblem[]> {
  const problems: EvidenceProblem[] = []
  for (const url of pullRequests) {
    const ref = parsePull(url)
    if (!ref) continue // report-tool.ts refuses a URL the router cannot follow; that refusal owns the wording
    const problem = evidenceProblems(await read(ref.repo, ref.number), url)
    if (problem) problems.push(problem)
  }
  const ungated = await contractGateProblems(contractGates, pullRequests, read)
  if (ungated.length) {
    problems.push({
      url: pullRequests.join(', '),
      missing: [`the ticket's intake contract names ${ungated.length} gate(s) these links carry no receipt for: `
        + ungated.map(g => `\`${g}\``).join(', ')
        + ' — add one line per gate to a pull request body: `Gate receipt: <gate> | <command> -> <last output line>`'],
    })
  }
  return problems
}

/**
 * The newest human review of a pull request, and what it got in answer, all of it read. `comments` is in
 * GitHub's order and index i is comment i+1 — the same 1..K numbering the review arrives numbered with in
 * the worker's brief (pulls.ts `onTheCode`), so the number the worker saw is the number this counts.
 */
export interface LatestHumanReview {
  reviewId: number
  author: string
  state: string
  at: string
  /** The review's comments on the code, in GitHub's order: the first is comment 1, as the brief numbers them. */
  comments: { id: number; path: string; line?: number }[]
  /** Ids above that GitHub shows a reply to: a row in the pull request's comment list with `in_reply_to_id` pointing at them. */
  answered: number[]
}

/** Reads a pull request's newest human review. A read that fails is `undefined`; "no human review" is an empty one. */
export type LatestHumanReviewReader = (repo: string, number: number) => Promise<LatestHumanReview | undefined>

/** `comment 3`, `comments 1 and 2`: the word, the digit, and any `,`/`and`/`&`/`/`/`or` continuation of the run. */
const COMMENT_WORD = /\bcomments?\s+#?(\d+)((?:\s*(?:,|and|&|\/|or)\s*#?\d+)*)/gi
/** `#3` names a number; a `2.` line is the enumerated report the prose asks for. `#34` is 34, never 3. */
const HASH_REF = /#(\d+)/g
const LIST_ITEM = /^[ \t]*(\d+)[.)][ \t]+\S/gm

/**
 * The comment numbers a report names: "list each number with what you did", made readable. A bare count
 * ("1485 passed") carries no marker and is deliberately not read as one.
 */
export function namedCommentNumbers(text: string): Set<number> {
  const out = new Set<number>()
  for (const m of text.matchAll(COMMENT_WORD)) {
    out.add(Number(m[1]))
    for (const d of (m[2] ?? '').matchAll(/\d+/g)) out.add(Number(d[0]))
  }
  for (const m of text.matchAll(HASH_REF)) out.add(Number(m[1]))
  for (const m of text.matchAll(LIST_ITEM)) out.add(Number(m[1]))
  return out
}

/** A report that speaks about the review at all is the one an unreadable review cannot be taken on its word for. */
const CLAIMS_REVIEW = /\b(review|comment|answer|address)/i

/**
 * What a `ready` report owes the numbered comments of a human review (agent-inbox#2130): the numbering is
 * produced by code and answered in prose, and prose was the only check — five numbered comments, two
 * answered, a report saying "addressed the review", and the person re-reads their own unanswered comments.
 * So the count moves to the report path: every comment of the newest human review must show a reply on
 * GitHub (`in_reply_to_id`) or have its number named in the report, and the refusal names the numbers that
 * have neither. An unreadable review refuses a report that speaks about the review and passes one that
 * does not: the uncounted review cannot prove coverage, and it has no claim of coverage to check.
 */
export async function reviewCoverageProblems(
  pullRequests: readonly string[],
  read: LatestHumanReviewReader,
  reportText: string,
): Promise<EvidenceProblem[]> {
  const problems: EvidenceProblem[] = []
  const named = namedCommentNumbers(reportText)
  for (const url of pullRequests) {
    const ref = parsePull(url)
    if (!ref) continue // report-tool.ts refuses a URL the router cannot follow; that refusal owns the wording
    const review = await read(ref.repo, ref.number)
    if (!review) {
      if (CLAIMS_REVIEW.test(reportText)) {
        problems.push({ url, missing: ['the reviews were not readable from GitHub, so no numbered comment is proven '
          + 'answered, and a review answered on your own word is a review not counted — answer each comment with a '
          + 'reply on GitHub, or report again once the read works and name the numbers there'] })
      }
      continue
    }
    const unanswered = review.comments
      .map((c, i) => ({ n: i + 1, covered: review.answered.includes(c.id) || named.has(i + 1) }))
      .filter(c => !c.covered)
      .map(c => c.n)
    if (unanswered.length) {
      problems.push({ url, missing: [`comment${unanswered.length > 1 ? 's' : ''} ${unanswered.join(', ')} unanswered `
        + `on its newest human review (${review.state.toLowerCase().replace(/_/g, ' ')} by ${review.author}): answer `
        + 'each on GitHub with a reply to the comment, or name its number in this report with what you did — the '
        + 'numbering is the one the review arrived with'] })
    }
  }
  return problems
}

/** How the tool says what it read: the three facts, each with the read that produced it. */
export function evidenceLines(e: PullEvidence): string[] {
  const test = testLine(e.body)
  const proven = receiptIsTheProof(e, test)
  return [
    `test: ${test ? `${test.command}${test.result ? ` -> ${test.result}` : ''} (its body)` : 'NONE — its body has no `Test: <command> -> <last line>` line'}`,
    `CI: ${e.ci} at head ${e.checksSha.slice(0, 7)}${e.checksSha !== e.headSha ? ` (its head has moved to ${e.headSha.slice(0, 7)} since)` : ''}`
      + (proven ? `, and none on the recent commits of its default branch: this repository runs no build, so the `
        + 'test line above is the proof (operator ruling 2026-12-11, agent-inbox#1641)'
        : e.ci === CI_STATE.none ? `, and its trunk checks read ${e.trunkCi ?? 'unknown'}` : ''),
    `merge: ${e.merged ? 'merged' : e.autoMergeArmed ? 'auto-merge armed' : 'NOT ARMED'}${e.draft ? ', draft' : ''}`
      + `${e.mergeable === undefined ? '' : `, mergeable: ${e.mergeable}${e.mergeState ? ` (${e.mergeState})` : ''}`}`,
  ]
}

export const MERGE_EVIDENCE_UNREADABLE = (repo: string, pr: number): string =>
  `not readable: ${repo}#${pr} answered nothing, so its test, its checks and its arming are unknown. Arm it with `
  + '`gh pr merge <n> --repo <repo> --auto --squash` and report only what you can read back.'

/**
 * The worker's side of the merge surface (agent-inbox#1430), shaped like `chain_rebase_lock`: a tool, so the
 * refusal is words the worker reads mid-run, and every fact in its answer is a read from GitHub. It is how a
 * worker satisfies the standing order it was handed — arm auto-merge, then prove the arming — and the same
 * read the report gate checks, so a report and a receipt cannot disagree.
 */
export function mergeEvidenceTool(read: PullEvidenceReader, who: { repo?: string },
  arm?: (repo: string, pr: number, mergeMethod: string) => Promise<string>): AsyncReportTool {
  return {
    name: 'merge_evidence', label: 'Read the merge surface',
    description: 'Read what a pull request can prove about landing: the `Test: <command> -> <last output line>` line in its '
      + 'body, the checks at its head, and whether auto-merge is armed. Use it before a ready report on a ticket whose work '
      + 'merges — the report is refused unless every pull request it names passes all three. action=arm arms auto-merge for '
      + 'you and reads the arming back, which is the proof the standing orders ask for; a merge you did not read back here is '
      + 'a merge you cannot report as armed. action=check (the default) reads and changes nothing.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['check', 'arm'] },
        pullRequest: { type: 'string', description: 'The URL gh pr create printed, e.g. https://github.com/o/r/pull/12.' },
        repo: { type: 'string', description: 'owner/name; defaults to this ticket\'s repository when a bare number is given.' },
        mergeMethod: { type: 'string', enum: ['squash', 'merge', 'rebase'], description: 'How the repo lands a link; squash is the fleet default.' },
      },
      required: ['pullRequest'],
    },
    execute: async (_id, args) => {
      const a = args as unknown as { action?: string; pullRequest: string; repo?: string; mergeMethod?: string }
      const text = String(a.pullRequest ?? '').trim()
      const ref = parsePull(text) ?? (/^#?\d+$/.test(text) && who.repo
        ? { repo: who.repo, number: Number(text.replace('#', '')) } : undefined)
      if (!ref) {
        return { isError: true, content: [{ type: 'text' as const,
          text: 'not a pull request URL: pass the URL gh pr create printed, e.g. https://github.com/<owner>/<repo>/pull/<number>.' }] }
      }
      const url = `https://github.com/${ref.repo}/pull/${ref.number}`
      let armNote = ''
      if (a.action === 'arm') {
        if (!arm) {
          return { isError: true, content: [{ type: 'text' as const,
            text: `arming is not open to this worker (no GitHub credential): arm it yourself with \`gh pr merge ${ref.number} --repo ${ref.repo} --auto --${a.mergeMethod ?? 'squash'}\` and check it here.` }] }
        }
        // The order's own verb, then the readback below: the arming is proven by what GitHub answers after, not
        // by what the command printed — a gh that printed "merging" and armed nothing is the failure named.
        const said = await arm(ref.repo, ref.number, a.mergeMethod ?? 'squash').catch(e => String(e))
        armNote = `\narm said: ${said.trim().slice(0, 300) || '(nothing)'}`
      }
      const evidence = await read(ref.repo, ref.number).catch(() => undefined)
      if (!evidence) return { content: [{ type: 'text', text: MERGE_EVIDENCE_UNREADABLE(ref.repo, ref.number) + armNote }] }
      const problems = evidenceProblems(evidence, url)
      return {
        content: [{ type: 'text', text: `${url}\n${evidenceLines(evidence).join('\n')}${armNote}\n`
          + (problems ? `not ready to report: ${problems.missing.join('; ')}` : 'ready: a merge claim naming this pull request is supported by these reads.') }],
      }
    },
  }
}
