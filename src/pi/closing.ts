/** Workers never write a closing keyword for a board issue: GitHub closes the issue the moment that one pull request
 *  merges, while the ticket's other pull requests are still open (2026-11-13: merging the first of five closed #340). */
import { PUBLISHES } from './english.ts'

const KEYWORD = String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b\s*:?\s*`
const unquote = (s: string): string => s.replace(/^["']|["']$/g, '')
const REPO_FLAG = /(?:^|\s)(?:--repo|-R)(?:=|\s+)("[^"]+"|'[^']+'|[^\s;&|]+)/
const API_REPO = /\brepos\/([\w.-]+)\/([\w.-]+)/
const ghName = (s: string): string => unquote(s).replace(/^https?:\/\/github\.com\//, '').toLowerCase()

/** True when a publishing shell command lands in `home`: an explicit --repo or a `gh api repos/owner/name` path names
 *  the target, and a publishing command with neither runs in home's own checkout (agent-inbox#2135). */
function publishesToHome(command: string, home: string): boolean {
  if (!PUBLISHES.test(command)) return false
  const flag = REPO_FLAG.exec(command)?.[1]
  if (flag) return ghName(flag) === home.toLowerCase()
  if (/\bgh\s+api\b/.test(command)) {
    const api = API_REPO.exec(command)
    return !!api && `${api[1]}/${api[2]}`.toLowerCase() === home.toLowerCase()
  }
  return true
}

/** The first reference in `text` that would close an issue of `home` (`owner/name`) on merge, or undefined. */
export function closesBoardIssue(text: string, home: string): string | undefined {
  if (!home) return undefined
  const repo = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const qualified = new RegExp(`${KEYWORD}(?:${repo}#|https?://github\\.com/${repo}/issues/)\\d+`, 'i').exec(text)?.[0]
  // A bare `Closes #340` in a publishing command resolves against the repository it lands in — home's own checkout —
  // so the qualified check alone left open the very form the brief's prose forbids (agent-inbox#2135).
  return qualified ?? (publishesToHome(text, home) ? new RegExp(`${KEYWORD}#\\d+`, 'i').exec(text)?.[0] : undefined)
}

export const closingRefused = (phrase: string): string => `Not sent: "${phrase}" closes the ticket's issue as soon as this `
  + 'merges, while its other pull requests may still be open. Write "Part of" with the same reference instead; the router '
  + 'closes the issue when every pull request is done.'
