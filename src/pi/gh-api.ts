/** GitHub through the `gh` CLI, as the account it is signed in as or as the one a token file names. */
import { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { publishBody, type GithubApi, type IssueComment, type IssueState, type PrReview } from './source-github.ts'
import { countCredentials } from './git-credentials.ts'
import type { PullApi } from './pulls.ts'

export interface GhOptions {
  bin?: string
  /** A file holding the token of the account to act as; unset, gh acts as the account it is signed in as. */
  tokenFile?: string
  /**
   * Called with the NUMBER of credentials masked out of a body this account is publishing. The count is the
   * point: a masked post must leave a trace in the log, and the value must not. Unset, the mask still runs.
   */
  onCredentialRedacted?: (count: number, where: string) => void
  /**
   * Called for every `gh` process this API is about to spawn. The fan-out is the tick's cost — 41 followed pull
   * requests measured 12 s per pass (2026-11-09, #303) — and the arithmetic that explains it had never been
   * counted, so this is the number that goes into the tick's log line.
   */
  onCall?: (args: readonly string[]) => void
  /**
   * How long a repository's readability is trusted before it gets probed again (default 15 minutes): "grant that
   * account read access" is the fix a ticket asks a human for, and an answer that never expires lands it at restart.
   */
  visibilityTtlMs?: number
}

export interface GithubApiOptions extends GhOptions {
  repo: string
  /**
   * The pull requests whose reviews matter. Reviews have no repository-wide feed, so a read costs one call
   * per pull request: asking for every open one made the tick grow with the repository (50 open pull requests
   * was 51 round trips per poll), while the tickets only ever wait on the ones they follow. Only the watched
   * repository's entries are read from here — a followed pull in another repository is PullFollower's, and a
   * caller that passes it gets the cost of the read and none of the effect.
   */
  followed: () => Array<{ repo: string; number: number }>
  /**
   * Read reviews as another account, the one that opens the pull requests. A router watches one repository and
   * opens its pull requests in others, and an organization repository is invisible to an account outside the
   * org: measured live 2026-11-07, six followed pull requests answered 404 to the watched token, and the
   * account that opened them read a review request in one call. The pulls account usually has no token file —
   * it is the account `gh` is signed in as — so this is an account, not a second token.
   */

  /**
   * Called when a followed pull request's reviews go unreadable (a string) or readable again (null). A 404
   * is permanent — the pull is deleted, moved, or private to this account — and a ticket that follows it
   * waits for a review nobody will ever read. Silence is the defect: measured 2026-11-07 with a ghost pull
   * that stalled a ticket with no reason a person could see.
   */
  onPullUnreadable?: (ref: string, problem: string | null) => void
}

// A pull request's conversation comments arrive with an /issues/N url too (a pull request is issue N);
// a row with no number is skipped, never filed under #0.
const issueOf = (url: string): number => Number(/\/issues\/(\d+)/.exec(url)?.[1] ?? 0)
// An absent association reads as no access: the scope then drops the author instead of trusting them.
const associationOf = (row: { author_association?: string }): string => row.author_association ?? 'NONE'

// Asynchronous on purpose: execFileSync held the router's event loop for every round trip (1.5-4 s a
// pass), and the panel and the judge froze with it.
// Re-read on change, not on every call: a tick makes about six calls, and a rotated token still lands
// on the next mtime tick without a restart.
let cachedToken: { file: string, mtimeMs: number, token: string } | undefined

/**
 * GitHub answers 100 rows a page: a read that stops at the first page hides what came after it, and the
 * caller then moves its read position past rows it never saw. Measured live: this repository runs about 100
 * comments a day, and a cold start reads a day back, which lands on exactly that cliff.
 */
async function paged<T>(call: (args: string[]) => Promise<string>, url: (page: number) => string, map: (row: any) => T): Promise<T[]> {
  const out: T[] = []
  for (let page = 1; ; page += 1) {
    const rows = JSON.parse((await call(['api', `${url(page)}&per_page=100`])) || '[]') as unknown[]
    out.push(...rows.map(map))
    if (rows.length < 100) return out
  }
}

export const ghCall = ({ bin = 'gh', tokenFile, onCall }: GhOptions) => (args: string[], stdin?: string): Promise<string> => new Promise((resolve, reject) => {
  onCall?.(args)
  let env = process.env
  if (tokenFile) {
    // Read on every call, so a rotated token takes effect without a restart; only gh's environment holds it.
    let token = ''
    try {
      const mtimeMs = statSync(tokenFile).mtimeMs
      if (cachedToken?.file === tokenFile && cachedToken.mtimeMs === mtimeMs) token = cachedToken.token
      else { token = readFileSync(tokenFile, 'utf8').trim(); cachedToken = { file: tokenFile, mtimeMs, token } }
    } catch (error) {
      reject(new Error(`cannot read the GitHub token file ${tokenFile}: ${(error as NodeJS.ErrnoException).code ?? 'unreadable'}`))
      return
    }
    if (!token) { reject(new Error(`the GitHub token file ${tokenFile} is empty`)); return }
    env = { ...process.env, GH_TOKEN: token }
  }
  const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env })
  let out = ''
  let err = ''
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { out += chunk })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { err += chunk })
  child.on('error', reject)
  child.on('close', code => code === 0
    ? resolve(out)
    : reject(new Error(`gh ${args.slice(0, 2).join(' ')} exited ${code}: ${err.trim().slice(0, 300)}`)))
  // gh may exit before reading stdin (for example, on an auth failure). Its exit reports the cause.
  child.stdin.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') reject(error) })
  child.stdin.end(stdin)
})

type ReviewRow = { id: number; user?: { login: string } | null; author_association?: string; state: string; submitted_at?: string; body?: string }
type CommentRow = { user?: { login: string }; author_association?: string; created_at: string; body: string }

export function ghApi(options: GithubApiOptions): GithubApi {
  const call = ghCall(options)
  // One account, the configured token file: the operator's rule 2026-11-08. A second account's 404 on a
  // repository it cannot see ended a live ticket (a private-app pull request at 09:36, merged 16:45), so no call asks one.
  const deadPulls = new Set<string>()
  const openPulls = async (): Promise<Array<{ number: number }>> => {
    const open: Array<{ number: number }> = []
    for (let page = 1; ; page += 1) {
      const got = JSON.parse((await call(['api', `repos/${options.repo}/pulls?state=open&per_page=100&page=${page}`])) || '[]')
      open.push(...got)
      if (got.length < 100) break
    }
    return open
  }
  return {
    async comments(since) {
      const rows = await paged(call, page => `repos/${options.repo}/issues/comments?sort=created&direction=asc${since ? `&since=${encodeURIComponent(since)}` : ''}&page=${page}`,
        (r: { issue_url: string; user?: { login: string }; author_association?: string; created_at: string; body: string }) =>
          ({ url: r.issue_url, issue: issueOf(r.issue_url), author: r.user?.login ?? 'anonymous', association: associationOf(r), at: r.created_at, body: r.body }))
      // A row with no issue number is a pull-request review body: filing it under #0 reads as a real thread.
      return rows.filter(r => /\/issues\/\d+/.test(r.url)).map(({ url, ...rest }) => rest)
    },

    async issueState(issue) {
      // The fact one sweep needs, asked directly. A page of open issues is a hint: absence from it is how a
      // live ticket got stopped on 2026-11-09 while its issue sat open. 'unknown' on a failed read, so the
      // caller keeps the ticket alive rather than acting on a guess.
      try {
        const row = JSON.parse(await call(['api', `repos/${options.repo}/issues/${issue}`])) as { state?: string }
        return row.state === 'closed' ? 'closed' : 'open'
      } catch {
        return 'unknown'
      }
    },

    async issues(state) {
      // GitHub pages at 100; an unpaginated read hides every issue past the newest page, forever.
      const rows: Array<{ number: number; title: string; body?: string | null; user?: { login: string }; author_association?: string; created_at: string; updated_at: string; pull_request?: unknown; labels?: Array<{ name?: string; description?: string | null }> }> = []
      for (let page = 1; ; page += 1) {
        const got = JSON.parse((await call(['api', `repos/${options.repo}/issues?state=${state}&per_page=100&page=${page}`])) || '[]')
        rows.push(...got)
        if (got.length < 100) break
      }
      // The issues endpoint lists pull requests too; opening a pull request is a delivery, not a request.
      return rows.filter(r => !r.pull_request).map(r => ({
        issue: r.number, title: r.title, body: r.body ?? '',
        author: r.user?.login ?? 'anonymous', association: associationOf(r), createdAt: r.created_at, updatedAt: r.updated_at,
        labels: (r.labels ?? []).map(l => l.name ?? '').filter(Boolean),
        // Descriptions ride the poll's own row (no second read); the key stays absent so an undecorated board maps to the same bytes.
        ...((r.labels ?? []).some(l => l.name && l.description)
          ? { labelDescriptions: Object.fromEntries((r.labels ?? [])
            .filter(l => l.name && l.description).map(l => [l.name as string, l.description as string])) }
          : {}),
      }))
    },

    async postComment(issue, body, repo) {
      // This call is the one that publishes into a GitHub issue, and a worker's report quotes what the worker
      // printed: the `git remote -v` output of a checkout that stores its token in the remote URL. The issue
      // body is public to everyone the repository reaches, so the mask goes on the write, not on the prompt
      // that told the worker to paste. Counted, so the router logs that it masked without logging what.
      const hits = countCredentials(body)
      if (hits) options.onCredentialRedacted?.(hits, `${repo ?? options.repo}#${issue}`)
      const payload = JSON.stringify({ body: publishBody(body) })
      await call(['api', '-X', 'POST', `repos/${repo ?? options.repo}/issues/${issue}/comments`, '--input', '-'], payload)
    },

    async upsertComment(issue, commentId, body, repo) {
      const hits = countCredentials(body)
      if (hits) options.onCredentialRedacted?.(hits, `${repo ?? options.repo}#${issue}`)
      const payload = JSON.stringify({ body: publishBody(body) })
      const target = repo ?? options.repo
      const written = (out: string) => { const r = JSON.parse(out) as { id: number; html_url: string }; return { id: r.id, url: r.html_url } }
      if (commentId) {
        try {
          return written(await call(['api', '-X', 'PATCH', `repos/${target}/issues/comments/${commentId}`, '--input', '-'], payload))
        } catch (error) {
          // Someone deleted it: a new one takes its place rather than the status going quiet.
          if (!/HTTP 404|Not Found/i.test(String(error))) throw error
        }
      }
      return written(await call(['api', '-X', 'POST', `repos/${target}/issues/${issue}/comments`, '--input', '-'], payload))
    },

    async pullsOpen() {
      return (await openPulls()).map(pr => pr.number)
    },

    async createIssue(title, body, repo) {
      // The same mask and shape as every other post (agent-inbox#928); its marker also stops ingest waking a worker on the router's own alert.
      const hits = countCredentials(body)
      if (hits) options.onCredentialRedacted?.(hits, `${repo ?? options.repo}#new-issue`)
      const payload = JSON.stringify({ title, body: publishBody(body) })
      const row = JSON.parse(await call(['api', '-X', 'POST', `repos/${repo ?? options.repo}/issues`, '--input', '-'], payload)) as { number?: number }
      // A create that answers no number did not create anything the caller can follow up on.
      if (typeof row.number !== 'number') throw new Error(`gh issue create answered no number for "${title.slice(0, 60)}"`)
      return row.number
    },

    async reviews(sinceId) {
      // Only the watched repository's: a followed pull elsewhere belongs to PullFollower, which owns its thread name, cursor and budget, and reading it here too cost 21 serialized round trips a poll for trigger ids already produced (measured 2026-11-07, seven foreign follows, 20 s ticks).
      const targets = options.followed().filter(p => p.repo.toLowerCase() === options.repo.toLowerCase())
      // Reported once per pull, not once per poll: 2880 polls a day is not a log.
      const out: PrReview[] = []
      for (const pr of targets) {
        let rows: ReviewRow[]
        try {
          rows = await paged<ReviewRow>(call, page => `repos/${pr.repo}/pulls/${pr.number}/reviews?page=${page}`, r => r)
        } catch (error) {
          // GitHub answers 404 for a pull request that is gone, moved, or private to this account, and that is
          // a fact about one pull, not an outage. Measured live 2026-11-07: a followed pull answering 404 threw
          // out of the whole read, so no review reached any ticket, and once it was the only pull in the batch
          // every poll reported the source down. Skipping it loses nothing — the cursor is per source, so a
          // pull that becomes readable again is read from where it left off.
          const problem = String(error)
          if (!/HTTP 404/.test(problem)) throw error
          const ref = `${pr.repo}#${pr.number}`
          if (!deadPulls.has(ref)) {
            deadPulls.add(ref)
            options.onPullUnreadable?.(ref, problem.slice(0, 200))
          }
          continue
        }
        if (deadPulls.delete(`${pr.repo}#${pr.number}`)) options.onPullUnreadable?.(`${pr.repo}#${pr.number}`, null)
        for (const r of rows) if (r.id > sinceId && r.submitted_at) {
          out.push({ pr: pr.number, repo: pr.repo, id: r.id, author: r.user?.login ?? 'anonymous', association: associationOf(r), state: r.state, at: r.submitted_at, body: r.body ?? '' })
        }
      }
      return out.sort((a, b) => a.id - b.id)
    },

    async commentsFor(issue, repo) {
      const rows = JSON.parse((await call(['api', `repos/${repo ?? options.repo}/issues/${issue}/comments?per_page=100&sort=created&direction=desc`])) || '[]') as CommentRow[]
      return rows.map(r => ({ issue, author: r.user?.login ?? 'anonymous', association: associationOf(r), at: r.created_at, body: r.body }))
    },

    // Idempotent at GitHub: closing a closed issue answers with the closed issue.
    async closeIssue(issue) {
      await call(['api', '-X', 'PATCH', `repos/${options.repo}/issues/${issue}`, '-f', 'state=closed'])
    },
  }
}

// GitHub's rollup of one commit's checks: REST needs two calls for it and still misses one half.
const CHECKS_QUERY = 'query($owner:String!,$name:String!,$ref:String!){ repository(owner:$owner,name:$name){'
  + ' object(expression:$ref){ ... on Commit { statusCheckRollup { state } } } } }'

/** The 404 no retry answers: GitHub says 404 for a private repository the token cannot see, so "I can never read
 * this" (a door a person can grant, and a waiting ticket must be told) stays separable from "the network failed
 * this time" (a retry). Measured 2026-11-09: 24 unreadable reads in one day, logged and never said. */
export interface UnreadablePullError extends Error { readonly unreadablePull: true }
export const unreadablePullError = (message: string): UnreadablePullError =>
  Object.assign(new Error(message), { unreadablePull: true as const })
export const isUnreadablePull = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { unreadablePull?: unknown }).unreadablePull === true

/** Pull requests in any repository the operator's gh can read, by number: the ones tickets follow. */
export function ghPulls(options: GhOptions = {}): PullApi {
  const call = ghCall(options)
  /**
   * Whether this account can read a repository at all, asked once per repository. GitHub answers **404**, not 403,
   * for a private repository the token cannot see, and a caller that reads a 404 on a pull request as "GitHub has
   * no such pull request" ends the ticket that waits on it. Measured 2026-11-09: the router's account cannot see
   * the private repository its own code lives in, so it told the board twice in one day that an open, ready, mergeable
   * pull request had "closed without merging, so this ticket ends" — a false terminal end on the live fix, posted
   * in the router's own voice. Absent and unreadable are different answers, and only the first one ends a wait.
   *
   * The answer EXPIRES, because a grant is the fix this tells a human to make: measured 2026-11-09, a human answered
   * that ask with "addressed" and the running router kept answering 404 to a ticket it told twice a day the door was open.
   */
  const visibility = new Map<string, { readable: boolean; at: number }>()
  const visibilityTtlMs = options.visibilityTtlMs ?? 15 * 60_000
  /**
   * Whether this account can read a repository, asked once per visibility window — but only a 404 is a definitive
   * "no", and only it is cached. A probe that fails any other way (a rate limit, a bad minute) says nothing
   * about tomorrow: cached, it marked a readable repository unreadable for the life of the process, and every
   * later 404 on its pulls read as permanently unreadable instead of absent. Uncached, the next pass asks again.
   */
  const repoReadable = async (repo: string): Promise<boolean> => {
    const known = visibility.get(repo)
    if (known !== undefined && Date.now() - known.at < visibilityTtlMs) return known.readable
    const readable = await call(['api', `repos/${repo}`]).then(() => true, (error: unknown) => {
      if (!/HTTP 404/.test(String(error))) throw error
      return false
    })
    visibility.set(repo, { readable, at: Date.now() })
    return readable
  }
  return {
    async pull(repo, number) {
      try {
        const r = JSON.parse(await call(['api', `repos/${repo}/pulls/${number}`])) as
          { state: string; merged_at?: string | null; closed_at?: string | null; mergeable?: boolean | null; created_at: string;
            updated_at?: string; comments?: number; review_comments?: number;
            title?: string; draft?: boolean; mergeable_state?: string; merged_by?: { login?: string } | null;
            head?: { sha?: string; ref?: string }; base?: { ref?: string }; auto_merge?: unknown }
        const closedAt = r.merged_at ?? r.closed_at
        // headSha / comments / updatedAt ride in the same payload, so the freshness gate reads a pull request once.
        // Absent keys stay absent: a caller that has no fact must not be handed a placeholder for one.
        return { open: r.state === 'open', merged: Boolean(r.merged_at), mergeable: r.mergeable ?? null, createdAt: r.created_at, ...(closedAt ? { closedAt } : {}),
          ...(r.title ? { title: r.title } : {}), ...(r.draft !== undefined ? { draft: r.draft } : {}),
          ...(r.mergeable_state ? { mergeableState: r.mergeable_state } : {}), ...(r.merged_by?.login ? { mergedBy: r.merged_by.login } : {}),
          ...(r.head?.sha ? { headSha: r.head.sha } : {}),
          ...(r.base?.ref ? { baseRef: r.base.ref } : {}), ...(r.head?.ref ? { headRef: r.head.ref } : {}), ...(r.auto_merge !== undefined && r.auto_merge !== null ? { autoMergeArmed: true } : {}),
          ...(r.comments === undefined && r.review_comments === undefined
            ? {} : { comments: (r.comments ?? 0) + (r.review_comments ?? 0) }),
          ...(r.updated_at ? { updatedAt: r.updated_at } : {}) }
      } catch (error) {
        if (!/HTTP 404|Not Found/i.test(String(error))) throw error
        if (await repoReadable(repo)) return undefined
        throw unreadablePullError(`HTTP 404 reading pull request ${repo}#${number}, and this account cannot read ${repo} either: `
          + 'GitHub answers 404 for a private repository it cannot see, so the pull request is unreadable, not absent')
      }
    },
    async checks(repo, sha) {
      // `expression` takes the SHA as a String; as a GitObjectID variable GitHub answers Type mismatch.
      const [owner, name] = repo.split('/')
      const out = JSON.parse(await call(['api', 'graphql', '-f', `query=${CHECKS_QUERY}`, `-f=owner=${owner}`, `-f=name=${name}`, `-f=ref=${sha}`])) as
        { data?: { repository?: { object?: { statusCheckRollup?: { state?: string } | null } } }, errors?: unknown[] }
      if (out.errors?.length) throw new Error(`graphql check rollup for ${repo}@${sha.slice(0, 10)}: ${JSON.stringify(out.errors[0]).slice(0, 200)}`)
      const state = out.data?.repository?.object?.statusCheckRollup?.state
      if (state === undefined || state === null) return 'none'
      if (state === 'SUCCESS') return 'passed'
      // The enum's rest (ERROR, FAILURE, TIMED_OUT, CANCELLED, ACTION_REQUIRED) is a red build; EXPECTED is queued.
      if (state === 'PENDING' || state === 'EXPECTED') return 'pending'
      return 'failed'
    },
    async comments(repo, number, since) {
      return paged(call, page => `repos/${repo}/issues/${number}/comments?${since ? `since=${encodeURIComponent(since)}&` : ''}page=${page}`,
        (r: CommentRow) => ({ issue: number, author: r.user?.login ?? 'anonymous', association: associationOf(r), at: r.created_at, body: r.body }))
    },
    async reviews(repo, number) {
      // Paged like every other read: a pull request's reviews past the first 100 were never seen by the
      // follower, which then ended the ticket's wait on a review it never read.
      const rows = await paged<ReviewRow>(call, page => `repos/${repo}/pulls/${number}/reviews?page=${page}`, r => r)
      return rows.filter(r => r.submitted_at).map(r => ({
        pr: number, repo, id: r.id, author: r.user?.login ?? 'anonymous', association: associationOf(r), state: r.state, at: r.submitted_at!, body: r.body ?? '',
      }))
    },
    async reviewComments(repo, number, reviewId) {
      const rows = await paged<{ path?: string; line?: number | null; original_line?: number | null; body?: string; html_url?: string }>(call,
        page => `repos/${repo}/pulls/${number}/reviews/${reviewId}/comments?page=${page}`, r => r)
      return rows.map(r => {
        const line = r.line ?? r.original_line
        return { path: r.path ?? '', ...(line ? { line } : {}), body: r.body ?? '', url: r.html_url ?? '' }
      })
    },
  }
}

export type { IssueComment, IssueState }
