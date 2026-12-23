/** Which GitHub credential a worker gets per repository, and what that credential may do there (agent-inbox#1304). */
import { ghCall } from './gh-api.ts'

/** How a ticket's work reaches its repository. */
export type PullMode = 'pull-request' | 'patch-and-receipt'

export interface TokenRule {
  prefix: string;
  file: string;
}

/** `owner/repo=/path` entries, split on whitespace/`,`/`;`/newline, and on the FIRST `=` (a repo name cannot carry one, a path can). Malformed entries are dropped, never widened to `*`. */
export function parseTokenMap(spec?: string): TokenRule[] {
  if (!spec?.trim()) return []
  const rules: TokenRule[] = []
  for (const entry of spec.split(/[\s,;]+/)) {
    if (!entry) continue
    const at = entry.indexOf('=')
    if (at <= 0) continue
    const prefix = entry.slice(0, at).trim().toLowerCase()
    const file = entry.slice(at + 1).trim()
    if (!prefix || !file) continue
    if (!file.startsWith('/')) continue
    if (prefix !== '*' && !/^[a-z0-9._-]+\/[a-z0-9._*-]+$/i.test(prefix)) continue
    rules.push({ prefix, file })
  }
  return rules
}

/** Exact repo (3) beats owner wildcard (2) beats global wildcard (1); 0 = no match. */
const specificity = (rule: TokenRule, repo: string): number => {
  if (rule.prefix === '*') return 1
  if (rule.prefix.endsWith('/*')) return rule.prefix.slice(0, -2) === repo.split('/')[0] ? 2 : 0
  return rule.prefix === repo ? 3 : 0
}

/**
 * `owner/repo` mentions in a ticket's own words. In asks-only mode the code repository is named in the text — the
 * channel address names the ask board — so this is where the repository a worker will really push to is found.
 */
export function namedRepos(texts: readonly (string | undefined)[], limit = 6): string[] {
  const found = new Set<string>()
  for (const text of texts) {
    for (const m of (text ?? '').matchAll(/(?<![\w./-])([a-z0-9][a-z0-9_-]{0,38}\/[a-z0-9][a-z0-9._-]{0,38})(?![\w./-])/gi)) {
      const repo = m[1]!.toLowerCase()
      // A URL path, a file path and a prose `and/or` all match the shape; a probe settles it, and 404s are ignored.
      // Owner names carry no dot on GitHub; a repo segment ending in a file extension is a path, not a repository.
      if (/\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|py|go|rs|tla|cfg|sh|ya?ml|txt|java|cpp|hpp|c|h|lock)$/i.test(repo)) continue
      found.add(repo)
      if (found.size >= limit) return [...found]
    }
  }
  return [...found]
}

/** Most specific rule wins, else `fallback` — the direction that keeps a per-repository credential from reaching a worker whose repository was never named for it. */
export function selectTokenFile(repo: string | undefined, rules: readonly TokenRule[], fallback?: string): string | undefined {
  const match = bestRule(repo, rules)
  return match?.rule.file ?? fallback
}

function bestRule(repo: string | undefined, rules: readonly TokenRule[]): { rule: TokenRule; score: number } | undefined {
  if (!repo) return undefined
  const target = repo.trim().toLowerCase()
  let best: { rule: TokenRule; score: number } | undefined
  for (const rule of rules) {
    const score = specificity(rule, target)
    if (score && (!best || score > best.score)) best = { rule, score }
  }
  return best
}

export interface WorkCredential {
  /** The repository the worker's work lands in, so the probe and the handover can name the same pair. */
  repo?: string;
  file?: string;
  /** True when that is a repository the ticket named, not the channel's own: the board's credential is not its credential. */
  fromTicket: boolean;
}

/**
 * The credential a worker is handed: the one that WRITES the repository its work lands in. Selecting by the ticket's
 * channel alone is right on a code board and wrong on an ask board, where the channel is the tracker and the ticket's
 * own text names the code (measured 2026-12-23, agent-inbox#1304: a mirrored ask for a personal repository was handed
 * the board's bot, told by its brief to open a pull request, and stalled at the 403 the deployment already knew).
 * The most specific rule still wins; on a tie the repository the TICKET named beats the channel's, because on an ask
 * board the channel is always the tracker — `owner/*` on the code owner outranks `owner/*` on the board. A name no
 * rule names gets nothing, so a repository mentioned in prose never pulls a credential along with it.
 */
export function selectWorkCredential(channelRepo: string | undefined, named: readonly string[],
  rules: readonly TokenRule[], fallback?: string): WorkCredential {
  const channel = bestRule(channelRepo, rules)
  let best: { match: { rule: TokenRule; score: number }; repo: string; fromTicket: boolean } | undefined
  if (channel && channelRepo) best = { match: channel, repo: channelRepo.trim().toLowerCase(), fromTicket: false }
  for (const candidate of named) {
    const repo = candidate.trim().toLowerCase()
    const match = bestRule(repo, rules)
    if (!match) continue
    // Higher specificity wins outright; on a tie the named repository wins, so the channel keeps an exact-repo rule.
    if (!best || match.score > best.match.score || (match.score === best.match.score && !best.fromTicket)) {
      best = { match, repo, fromTicket: true }
    }
  }
  if (!best) {
    const repo = channelRepo?.trim().toLowerCase()
    // `exactOptionalPropertyTypes`: an absent credential is an absent key, not a key holding undefined.
    return { ...(repo ? { repo } : {}), ...(fallback ? { file: fallback } : {}), fromTicket: false }
  }
  return { repo: best.repo, file: best.match.rule.file, fromTicket: best.fromTicket }
}

export interface PushAccess {
  repo: string;
  /** GitHub's own answer: true, false, or null when the question never reached GitHub. */
  push: boolean | null;
  /** `push` and `read` came from GitHub; `denied` is GitHub refusing this credential; `unreachable` is no answer. */
  verdict: 'push' | 'read' | 'denied' | 'unreachable';
  /** Plain words for the brief, the log and the receipt. Never carries the token. */
  detail: string;
}

export type PushProbe = (repo: string, tokenFile: string) => Promise<string>

const answer = (repo: string, verdict: PushAccess['verdict'], push: boolean | null, detail: string): PushAccess =>
  ({ repo, push, verdict, detail })

/**
 * Reads `permissions.push`, the bit a 403 on `git push` enforces — NOT `viewerPermission`, which measured 2026-12-02
 * answers `null` for both of this box's `repo`-scope classic PATs (it needs `read:user`) while this matched reality.
 */
export async function probePushAccess(repo: string, tokenFile: string | undefined, probe: PushProbe): Promise<PushAccess> {
  const target = repo.trim()
  if (!target) return answer(target, 'unreachable', null, 'no target repository')
  if (!tokenFile) return answer(target, 'unreachable', null, `no GitHub credential is configured for ${target}`)
  let result: string
  try {
    result = await probe(target, tokenFile)
  } catch (error) {
    const why = (String(error).replace(/^Error:\s*/, '').split('\n')[0] ?? 'no answer').slice(0, 200)
    // GitHub refusing to name the repository IS an answer. gh missing, a proxy down, a rate limit are not: a fleet
    // with no network keeps the brief it had before this check existed instead of waking into a mode nobody asked for.
    // A status number is what GitHub says; "command not found" is gh saying it is not installed, which is no
    // answer about the repository at all. Measured: matching the prose made every launch on a gh-less box a refusal.
    return /\b(?:403|404)\b|resource not accessible|must have admin|access denied/i.test(why)
      ? answer(target, 'denied', false, `${target} is not readable by this credential (GitHub answered ${why})`)
      : answer(target, 'unreachable', null, `could not check push access on ${target}: ${why}`)
  }
  const text = result.trim().toLowerCase()
  if (text === 'true') return answer(target, 'push', true, `the credential can push to ${target}`)
  if (text === 'false') return answer(target, 'read', false, `the credential cannot push to ${target}: it has read only`)
  return answer(target, 'unreachable', null, `push access on ${target} is unreadable (GitHub answered ${text.slice(0, 60) || 'nothing'})`)
}

export const ghPushProbe = (bin?: string): PushProbe => async (repo, tokenFile) =>
  await ghCall({ bin: bin ?? 'gh', tokenFile })(['api', `repos/${repo}`, '--jq', '.permissions.push'])

/** The mode the check selects, or undefined for no answer: silence changes nothing, so an offline box keeps its brief. */
export const pullModeOf = (access: PushAccess | undefined): PullMode | undefined =>
  access?.push === true ? 'pull-request' : access?.push === false ? 'patch-and-receipt' : undefined

/** Refuse only a repository GitHub says this credential cannot read. Read-only is not a refusal: that is `patch-and-receipt`. */
export const preflightRefusal = (repo: string | undefined, access: PushAccess | undefined): string | undefined => {
  if (!repo || !access || access.verdict !== 'denied') return undefined
  return `Preflight failed for ${repo}: ${access.detail}. This worker's GitHub credential cannot read that `
    + 'repository, so it can neither clone it nor open a pull request. Nothing was run. Fix the credential '
    + '(PI_SUPERAGENT_WORKER_TOKEN_FILE, or PI_SUPERAGENT_WORKER_TOKEN_FILES for a per-repository token), '
    + 'then comment on the issue to start the work again.'
}

/** Cached: the router polls, and a probe per ticket per poll spends the shared token's rate limit (it starved this box on 2026-11-18). A push grant changes only when a person changes it. */
export function pushAccessCache(probe: PushProbe, ttlMs = 10 * 60_000, now: () => number = Date.now) {
  const seen = new Map<string, { at: number; access: PushAccess }>()
  const inflight = new Map<string, Promise<PushAccess>>()
  return async (repo: string, tokenFile: string | undefined): Promise<PushAccess> => {
    const key = `${repo} ${tokenFile ?? ''}`
    const hit = seen.get(key)
    if (hit && now() - hit.at < ttlMs) return hit.access
    const running = inflight.get(key)
    if (running) return await running
    const work = (async (): Promise<PushAccess> => {
      const access = await probePushAccess(repo, tokenFile, probe)
      // Only a KNOWN answer is cached: a transient failure would pin the deployment into patch-and-receipt for the TTL.
      if (access.push !== null) seen.set(key, { at: now(), access })
      return access
    })().finally(() => inflight.delete(key))
    inflight.set(key, work)
    return await work
  }
}
