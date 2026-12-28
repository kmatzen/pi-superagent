#!/usr/bin/env node
// Count the open issues and pull requests a set of authors opened that the board mirror does not track,
// per repository, with the reason each one is untrackable. Reproduce the tracking list on inbox#1235:
//
//   node scripts/measure-mirror-untracked.mjs \
//        --author alice:~/.config/gh/alice-token --author bob:~/.config/gh/bob-token \
//        --board "$PI_SUPERAGENT_REPO" --probe-token-file ~/.config/gh/mirror-reader-token
//
// Every token file named above must be mode 0600: the script reads one only through
// scripts/lib/secret-file.mjs, which refuses a file readable beyond its owner (any group or other bit),
// naming the file, exiting non-zero, and printing nothing of the token's value.
// Why the identities are separate, and why the count moves with them: the search API returns only items in
// repositories the calling token can read, so a token enumerates its own author's view completely and
// nobody else's. Measured 2026-12-04: `author:kmatzen is:issue state:open` totals 100 as the bot and 119 as
// kmatzen — the 19-item gap is the no-read-access class, which a bot-run count structurally cannot see.
// The probe identity is the mirror's reader: the repository it cannot read is the item it cannot track.
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { readSecretFile } from './lib/secret-file.mjs'

const PAGE = 100
const SEARCH_CAP = 1000 // the search API stops paging at 1000 hits; past it the count is a floor

const expand = (p) => (p || '').replace(/^~(?=$|\/)/, homedir())

const ghJson = (args, token, { quiet = false } = {}) => {
  const env = token ? { ...process.env, GH_TOKEN: token } : process.env
  return JSON.parse(execFileSync('gh', args, {
    encoding: 'utf8', maxBuffer: 64 << 20, env,
    stdio: quiet ? ['ignore', 'pipe', 'ignore'] : ['inherit', 'pipe', 'inherit'],
  }))
}

const loginOf = (token) => ghJson(['api', 'user', '--jq', '{login: .login}'], token).login

// The refusal names the file and never the value, so the message is safe to print; 2 matches the arg errors.
const readToken = (file, label) => {
  if (!file) return undefined
  try {
    return readSecretFile(expand(file), label)
  } catch (error) {
    console.error(`measure-mirror-untracked: ${error.message}`)
    process.exit(2)
  }
}

/** Every hit of a search query, paged. Returns {total, items, capped}. */
const search = (query, token) => {
  const items = []
  let total = 0
  for (let page = 1; ; page += 1) {
    const res = ghJson(['api', `search/issues?q=${encodeURIComponent(query)}`
      + `&per_page=${PAGE}&page=${page}`, '--jq', '{total_count, items: [.items[] | {repo: .repository_url, num: .number,'
      + ' title, kind: .pull_request, url: .html_url, state, body}]}'], token)
    total = res.total_count
    items.push(...res.items)
    if (res.items.length < PAGE || items.length >= Math.min(total, SEARCH_CAP)) break
    if (page * PAGE >= SEARCH_CAP) return { total, items, capped: true }
  }
  return { total, items, capped: total > SEARCH_CAP }
}

// A board mirror names its upstream item in its header: `## Mirrored from owner/repo #123`. Anything else it
// links (a blocking PR, a related issue) is not its target, so counting every link would credit a mirror to
// items the mirror only mentions — measured on inbox#1235, that is the difference between 24 viewpath items
// "mirrored and closed" and the truth, which is that viewpath has no mirror at all.
const MIRRORED_FROM = /Mirrored from\s+([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\s*#(\d+)/i
const UPSTREAM = /github\.com\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)\/(?:issues|pull)\/(\d+)/i

/** The upstream item a board mirror stands for, or null when the body names none. */
export const mirrorTarget = (title, body) => {
  const text = `${title ?? ''}\n${body ?? ''}`
  const from = MIRRORED_FROM.exec(text)
  if (from) return `${from[1]}#${from[2]}`.toLowerCase()
  const link = UPSTREAM.exec((body ?? '').slice(0, 600) + (title ?? ''))
  return link ? `${link[1]}/${link[2]}#${link[3]}`.toLowerCase() : null
}

/** repo -> {open:Set, closed:Set} of upstream items a board mirror points at, plus the mirrored repo set. */
const boardIndex = (board, label, token) => {
  const byItem = new Map()
  const repos = new Set()
  const { items, capped } = search(`repo:${board} label:${label}`, token)
  for (const it of items) {
    const target = mirrorTarget(it.title, it.body)
    if (!target) continue
    const repo = target.split('#')[0]
    repos.add(repo)
    const set = byItem.get(target) ?? { open: new Set(), closed: new Set() }
    set[it.state === 'open' ? 'open' : 'closed'].add(it.num)
    byItem.set(target, set)
  }
  return { byItem, repos, capped }
}

/** Read the repository as the mirror's reader does: null when that token cannot read it at all. */
const repoMeta = (repo, token) => {
  try {
    return ghJson(['api', `repos/${repo}`, '--jq', '{archived, has_issues, viewer: .viewer_permission}'], token, { quiet: true })
  } catch {
    return null
  }
}

/**
 * The one reason this item is not on the board, in the order the classes were observed on inbox#1235.
 * `null` means the mirror does track it, so it is not part of the count.
 */
export const classify = ({ item, meta, mirroredRepos, board, boardRepo }) => {
  if (boardRepo && item.repo === boardRepo.toLowerCase()) return 'on-the-board'
  if (!meta) return 'no-read-access' // the probe token gets 404/451 on the repository
  const entry = board.get(`${item.repo}#${item.num}`)
  if (entry?.open.size) return null // mirrored and open: tracked
  if (meta.archived) return 'repo-archived' // read-only: the mirror cannot label it, the board cannot close it
  if (!meta.has_issues) return 'issues-disabled' // the mirror reads issues; the repository turned them off
  if (!mirroredRepos.has(item.repo.toLowerCase())) return 'repo-not-mirrored' // personal / third-party scope
  if (entry?.closed.size) return 'board-mirror-closed' // finished on the board, still open upstream
  return 'item-unlabelled' // repository is mirrored, this item carries no mirror label
}

const REASONS = {
  'no-read-access': 'the probe token cannot read the repository (grant it read)',
  'repo-archived': 'the repository is archived (read-only)',
  'issues-disabled': 'issues are turned off on the repository',
  'repo-not-mirrored': 'the repository has no mirror entry (personal / third-party scope)',
  'board-mirror-closed': 'the board mirror is closed while the upstream item is open',
  'item-unlabelled': 'the repository is mirrored; this item carries no mirror label',
  'on-the-board': 'the item is on the board itself — the mirror mirrors upstream repositories, not the board',
}

// Both shapes arrive here: .../repos/owner/name (the search item's repository_url) and .../owner/name/issues/N.
const repoOf = (url) => {
  const parts = url.split('?')[0].split('/').filter(Boolean)
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`.toLowerCase()
}

export const main = (argv) => {
  const args = { author: [], board: process.env.PI_SUPERAGENT_REPO || '', label: 'github-mirror', json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    if (a === '--author') args.author.push(argv[++i])
    else if (a === '--board') args.board = argv[++i]
    else if (a === '--mirror-label') args.label = argv[++i]
    else if (a === '--probe-token-file') args.probe = argv[++i]
    else if (a === '--json') args.json = true
    else if (a === '--help' || a === '-h') {
      console.log('usage: node scripts/measure-mirror-untracked.mjs --author login[:tokenfile] [--author ...]'
        + ' --board owner/repo [--mirror-label github-mirror] [--probe-token-file path] [--json]')
      return 0
    } else { console.error(`unknown argument: ${a}`); return 2 }
  }
  if (!args.author.length) { console.error('give at least one --author login[:tokenfile]'); return 2 }
  if (!args.board) { console.error('give --board owner/repo (the ticket board carrying the mirror label)'); return 2 }
  // Every credential is read, and mode-refused, before the first gh call: a refused file stops the run before any token reaches a request.
  const probe = readToken(args.probe, "the mirror reader's token")
  const tokens = args.author.map((spec) => readToken(spec.split(':')[1], `the token for ${spec.split(':')[0]}`))
  const who = loginOf(probe)

  const notes = []
  const authors = []
  const items = new Map()
  for (const [i, spec] of args.author.entries()) {
    const [login] = spec.split(':')
    const token = tokens[i]
    const seen = loginOf(token)
    authors.push({ login, token_login: seen })
    if (seen !== login) {
      notes.push(`${login}: enumerated as ${seen}, which sees only the repositories ${seen} can read —`
        + ' its no-read-access items are missing from this count by construction')
    }
    for (const kind of ['issue', 'pr']) {
      const res = search(`author:${login} is:${kind} state:open`, token)
      if (res.capped) notes.push(`${login} is:${kind}: ${res.total} hits, past the 1000-hit search page cap`
        + ' — the count is a floor')
      for (const it of res.items) {
        const repo = repoOf(it.repo)
        items.set(`${repo}#${it.num}`, { repo, num: it.num, kind, title: it.title, url: it.url })
      }
      notes.push(`${login} is:${kind}: total_count ${res.total}, collected ${res.items.length}`)
    }
  }

  const board = boardIndex(args.board, args.label, probe)
  if (board.capped) notes.push(`board mirrors: past the 1000-hit search page cap — the tracked set is a floor`)

  const metas = new Map()
  for (const it of items.values()) if (!metas.has(it.repo)) metas.set(it.repo, repoMeta(it.repo, probe))

  const byReason = {}, byRepo = {}
  let tracked = 0
  for (const it of items.values()) {
    const meta = metas.get(it.repo)
    const r = (byRepo[it.repo] ??= { untracked: 0, open_items: 0, tracked: 0, readable: meta !== null, reasons: {} })
    r.open_items += 1
    const reason = classify({ item: it, meta, mirroredRepos: board.repos, board: board.byItem, boardRepo: args.board })
    if (!reason) { tracked += 1; r.tracked += 1; continue }
    byReason[reason] = (byReason[reason] ?? 0) + 1
    r.untracked += 1
    r.reasons[reason] = (r.reasons[reason] ?? 0) + 1
  }

  const out = {
    as_of: new Date().toISOString(),
    board: args.board,
    mirror_label: args.label,
    probe_identity: who,
    authors,
    enumerated: items.size,
    tracked,
    untracked: items.size - tracked,
    by_reason: byReason,
    by_repo: Object.fromEntries(Object.entries(byRepo)
      .sort((a, b) => b[1].untracked - a[1].untracked || a[0].localeCompare(b[0]))),
    notes,
  }
  if (args.json) console.log(JSON.stringify(out, null, 2))
  else {
    console.log(`${out.as_of.slice(0, 10)} — ${out.enumerated} open items enumerated as`
      + ` ${authors.map((a) => `${a.login}(token:${a.token_login})`).join(', ')},`
      + ` probe identity ${out.probe_identity}, board ${out.board} label ${out.mirror_label}`)
    console.log(`tracked by the mirror: ${out.tracked}   NOT tracked: ${out.untracked}`)
    for (const [reason, n] of Object.entries(byReason).sort((a, b) => b[1] - a[1])) {
      console.log(`  ${String(n).padStart(4)}  ${reason} — ${REASONS[reason]}`)
    }
    console.log('\nper repository (untracked / open items enumerated):')
    for (const [repo, r] of Object.entries(byRepo)) {
      const reasons = Object.entries(r.reasons).map(([k, v]) => `${k}=${v}`).join(',')
      console.log(`  ${String(r.untracked).padStart(4)} / ${String(r.open_items).padStart(4)}  ${repo}`
        + `${r.readable ? '' : '  [unreadable by the probe identity]'}  ${reasons}`)
    }
    console.log('\nnotes:')
    for (const n of notes) console.log(`  - ${n}`)
  }
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)))
