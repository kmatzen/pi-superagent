/**
 * The credential guard: a remote URL that carries `user:token@` is a live secret written into a file git
 * creates 0644, so every user and every process on the box can read it, and every `git remote -v`,
 * `git config --list`, failed push or verbose `ls-remote` an agent prints publishes it into a transcript.
 * Measured on the deployment box (issue #314): the watched checkout's `.git/config` held a 40-character
 * `ghp_` classic token with `repo` scope — read/write on every repository the account reaches — in a
 * `-rw-r--r--` file, with ~20 worker sessions per router run able to print it.
 *
 * Nothing here deletes the credential: it finds it, says where it is with the secret masked, and hands over
 * the fix. A finding is only ever carried as a masked string, so the guard cannot become the leak it detects.
 */
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import type { LogLevel } from './log.ts'

/** One credential found in one git config file. */
export interface CredentialFinding {
  /** The config file that holds it, so the operator edits the right one. */
  file: string
  /** The config key that holds it, e.g. `remote.origin.url`. */
  key: string
  /** The value with the secret replaced: safe to log, safe to put in an issue body. */
  masked: string
  /** Octal mode of that file: `644` is the finding, `600` is the shape that is acceptable. */
  mode: string
  /** True when any user on the box can read the file — the reason this is urgent, not cosmetic. */
  worldReadable: boolean
}

/**
 * `scheme://user:secret@host`. A bare `user@host` names an account; only the password half is a secret. The
 * password may not be a run of `*`: that is this module's own mask, and masking must be idempotent — the
 * guard prints `https://x-access-token:***@github.com/…`, a worker quotes that line in its report, and a
 * scanner that reads its own output as a credential cries wolf on every quote of a refusal.
 */
const USERINFO = /([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/\s@"]*):(?!\*+@)([^/\s@"]*)@/
/**
 * GitHub's own token shapes: a `credential.helper` line can carry one with no URL around it. Deliberately
 * not global: `.test()` on a global regex advances `lastIndex`, and the next call resumes there, so a value
 * whose token sits before the previous match ends scans clean. Measured with two token-bearing remotes in
 * one file — origin reported, backup dropped, deploy allowed. The guard does not get to miss the second one.
 *
 * Slack's shapes ride along: this pattern is the definition of "credential-shaped" for the ingest guard too,
 * and the ask that added it named `xox` beside `ghp_`. The first segment must be digits (Slack's are IDs): a
 * shape that accepted letters there matched the prose `xoxb-not-a-token`, measured.
 */
const TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|xox[a-z]-\d{6,}-[A-Za-z0-9-]{6,}|xoxe\.[A-Za-z0-9.-]{10,}|xapp-\d-[A-Za-z0-9-]{10,})\b/
/** The same shapes, global, for masking *every* occurrence inside one value. */
const TOKENS = new RegExp(TOKEN.source, 'g')
/**
 * `USERINFO`, global: one config value can carry two credentials, and a masker that stops at the first one
 * publishes the rest. Measured: a value with two credential-bearing URLs masked the first and left the
 * second whole in the finding — the finding is the thing that gets logged, posted and printed.
 */
const URL_CREDENTIALS = new RegExp(USERINFO.source, 'g')
/** Git's section header, brackets already stripped by the caller: `name` or `name "subsection"`. A
 * `url.<base>.insteadOf` base lands in that subsection, so a token can live in the header and nowhere else. */
const HEADER = /^([^\s\]"]+)\s*(?:"([^"]*)"\s*)?$/

/** True when a config value carries a credential: userinfo in a URL, or a GitHub token in plain text. */
export const holdsCredential = (value: string): boolean => USERINFO.test(value) || TOKEN.test(value)

/** Replace the secret with `***`, keeping the scheme, the account name and the host so the finding is locatable. */
export const maskSecret = (value: string): string => value
  .replace(URL_CREDENTIALS, (_all, scheme: string, user: string) => `${scheme}://${user}:***@`)
  .replace(TOKENS, (token: string) => `${token.slice(0, 4)}***`)
  .trim()
  .slice(0, 140)

/**
 * Both edges, one mask: masking only the outbound reply leaves the secret stored on the inbound read.
 * The router publishes a worker's report into a GitHub issue, and a report that quotes what the worker
 * printed quotes what the checkout stored: `git remote -v` output is the leak, and the issue body is the
 * publication. The ticket that opened this class named it — the board redacts credential-shaped strings, the
 * transcript carrying them upstream does not — so the mask sits on the write, where it cannot be skipped by
 * whatever a future prompt tells a worker to paste. It keeps the shape (`https://x-access-token:***@github…`)
 * so a reader can still tell what was there, and it never invents: a body with nothing to mask comes back
 * byte-identical.
 */
export const redactCredentials = (text: string): string => text
  .replace(URL_CREDENTIALS, (_all, scheme: string, user: string) => `${scheme}://${user}:***@`)
  .replace(TOKENS, (token: string) => `${token.slice(0, 4)}***`)

/** How many credentials a text carries. A count is loggable; the value is not. */
const CREDENTIAL_SHAPES = new RegExp(`${USERINFO.source}|${TOKEN.source}`, 'g')
export const countCredentials = (text: string): number => (text.match(CREDENTIAL_SHAPES) ?? []).length

/** Git's value syntax, reduced to what the scan needs: quotes, and a comment outside them. */
const unquote = (raw: string): string => {
  const value = raw.trim()
  if (value.startsWith('"')) {
    const end = value.lastIndexOf('"')
    return end > 0 ? value.slice(1, end) : value.slice(1)
  }
  const comment = value.search(/\s#/)
  return comment === -1 ? value : value.slice(0, comment).trim()
}

/** Every `key = value` in one git config file whose value carries a credential. */
export function scanGitConfig(file: string): Array<{ key: string; masked: string }> {
  const found: Array<{ key: string; masked: string }> = []
  let section = ''
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const header = /^\[(.+)\]$/.exec(line)
    if (header) {
      section = header[1]!.trim().replace(/\s+/g, ' ')
      // A section NAME holds a credential too, and that is a documented way to make a token the store:
      // `[url "https://x-access-token:ghp_…@github.com/"] insteadOf = git@github.com:`. Reading only the
      // `key = value` lines calls that file clean — measured, 0 findings — while the shell guard's line grep
      // refuses the same file, so `status` said clean and `start` refused. One answer, from both.
      const named = HEADER.exec(section)
      if (named && holdsCredential(`${named[1]} ${named[2] ?? ''}`)) {
        found.push({ key: `${named[1]} (section name)`, masked: maskSecret(named[2] ?? named[1]!) })
      }
      continue
    }
    const entry = /^([A-Za-z0-9._-]+)\s*=\s*(.*)$/.exec(line)
    if (!entry) continue
    const value = unquote(entry[2]!)
    if (!holdsCredential(value)) continue
    found.push({ key: section ? `${section}.${entry[1]}` : entry[1]!, masked: maskSecret(value) })
  }
  return found
}

/**
 * The config files that name this checkout's remotes. A linked worktree keeps only its own settings in
 * `gitdir/`, and its remotes live in the common dir's config, so both are read; a `.git` file (submodule,
 * linked worktree) points at the real git dir.
 */
export function gitConfigFiles(dir: string): string[] {
  const dirs: string[] = []
  const gitref = join(dir, '.git')
  if (existsSync(gitref) && statSync(gitref).isDirectory()) dirs.push(gitref)
  else if (existsSync(gitref)) {
    const pointer = /^gitdir:\s*(.+)$/m.exec(readFileSync(gitref, 'utf8'))
    if (pointer) dirs.push(isAbsolute(pointer[1]!) ? pointer[1]! : resolve(dir, pointer[1]!.trim()))
  }
  // A path that is itself a git dir (a bare repo, a `.git` handed over directly).
  else if (existsSync(join(dir, 'HEAD')) && existsSync(join(dir, 'objects'))) dirs.push(dir)

  const files = new Set<string>()
  for (const gitdir of dirs) {
    for (const candidate of [join(gitdir, 'config'), ...commonDir(gitdir).map(common => join(common, 'config'))]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) files.add(candidate)
    }
  }
  return [...files]
}

const commonDir = (gitdir: string): string[] => {
  const file = join(gitdir, 'commondir')
  if (!existsSync(file)) return []
  const value = readFileSync(file, 'utf8').trim()
  return value ? [isAbsolute(value) ? value : resolve(gitdir, value)] : []
}

/** The credential findings for one checkout: every config file that names its remotes, mode included. */
export function findEmbeddedGitCredentials(dir: string): CredentialFinding[] {
  const findings: CredentialFinding[] = []
  for (const file of gitConfigFiles(dir)) {
    let mode = '????'
    let worldReadable = false
    try {
      const stat = lstatSync(file)
      mode = (stat.mode & 0o777).toString(8)
      worldReadable = (stat.mode & 0o077) !== 0
    } catch { /* the file vanished between the listing and the stat: nothing to report */ }
    for (const hit of scanGitConfig(file)) {
      findings.push({ file, ...hit, mode, worldReadable })
    }
  }
  return findings
}

/** The directories under a worktree root, bounded: a live root held 84 ticket directories, and this runs at startup. */
export function childDirs(root: string, limit = 300): string[] {
  if (!existsSync(root)) return []
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .slice(0, limit)
      .map(entry => join(root, entry.name))
  } catch {
    return []
  }
}

/** A directory holding a checkout: `.git` as a directory, or as the file a linked worktree or submodule leaves. */
const isCheckout = (dir: string): boolean => existsSync(join(dir, '.git'))

/**
 * The checkouts under a worktree root, one level past the ticket directory.
 *
 * `prepareWorkspace` makes `<root>/<ticket>/` and the product's own clone lands there. A worker told "clone the
 * repository into your workspace" lands in `<root>/<ticket>/repo/` — measured on the deployment box: 26 of the
 * 29 live ticket checkouts are that shape, and the one holding the exposed `repo`-scoped token was one of them.
 * A scan that stops at the ticket directory reports a leaking deployment clean, so it goes one level down and
 * stops: only a directory that is itself a checkout counts, which keeps a `node_modules` full of nested `.git`
 * directories out of the walk.
 */
export function checkoutDirs(root: string, limit = 300): string[] {
  const dirs: string[] = []
  for (const dir of childDirs(root, limit)) {
    dirs.push(dir)
    if (isCheckout(dir)) continue
    for (const sub of childDirs(dir, 40)) if (isCheckout(sub)) dirs.push(sub)
  }
  return dirs
}

/** The one-line fix, with no secret in it: the URL stops being the credential store. */
export const credentialFix = (dir: string): string =>
  `git -C ${dir} remote set-url origin <the same URL with the user:token@ part removed>, then supply the `
  + 'password from a 0600 file with a repo-local credential helper (docs/operator-guide.md, "Keep the git credential out of .git/config")'

/** What the guard says about one checkout, ready for a problem detail, a log line or a start refusal. */
export const describeCredentials = (dir: string, findings: CredentialFinding[]): string =>
  findings
    .map(f => `${f.file} keeps a credential in ${f.key} = ${f.masked}${f.worldReadable ? ` (mode ${f.mode}: readable by every user on this box)` : ''}`)
    .join('; ')
    + ` — ${credentialFix(dir)}`

/** A checkout whose git config carries a credential, in the shape `setupProblems` carries. */
export function credentialProblem(dir: string, place: string): { code: string; place: string; detail: string } | undefined {
  const findings = findEmbeddedGitCredentials(dir)
  return findings.length
    ? { code: 'git-credential-in-url', place, detail: describeCredentials(dir, findings) }
    : undefined
}

/**
 * Options for `purgeWorkerHomes` — the startup sweep of `<state>/worker-homes`, which deletes a home holding
 * a credential only after a revocation names that credential's fingerprint (agent-inbox#2116).
 */
export interface PurgeWorkerHomesOptions {
  /** Fingerprints already recorded as revoked: the caller's list, beside the on-disk records — the per-home `.git-credentials.revoked` and `<state>/revoked-credentials` (see `readRevokedFingerprints`). */
  revoked?: Iterable<string>
  /** Where the pass reports; the router hands in `log.line`, a test hands in a collector. */
  log?: (level: LogLevel, event: string, fields: Record<string, unknown>) => void
}

export interface WorkerHomesPurgeReport {
  /** Masked path + fingerprint of each credential-bearing home the pass refused to delete. */
  pending: Array<{ file: string; fingerprint: string }>
  /** Masked path of each credential-bearing home deleted under a revocation. */
  purged: string[]
  /** Homes with no credential, deleted as the unconditional sweep deleted them. */
  swept: number
}

/** The stable, non-secret handle on one credential file: first 12 hex of its sha256. The log names it; a revocation must repeat it. */
export const credentialFingerprint = (content: string): string =>
  createHash('sha256').update(content).digest('hex').slice(0, 12)

/** Fingerprints recorded in `<dataDir>/revoked-credentials` — one per line, `#` starts a comment; absent file means none. */
export function readRevokedFingerprints(dataDir: string): Set<string> {
  const file = join(dataDir, 'revoked-credentials')
  try {
    if (!existsSync(file)) return new Set()
    return new Set(readFileSync(file, 'utf8').split('\n')
      .map(line => line.split('#')[0]!.trim().toLowerCase()).filter(Boolean))
  } catch { return new Set() }
}

/** Sweep `<state>/worker-homes`: log every credential (masked, fingerprinted — `credential.worker_homes_pending`), delete a credential-bearing home only after a revocation names its fingerprint — the unconditional startup `rmSync` this replaces destroyed the token's inventory before any human could revoke (agent-inbox#2116); homes without credentials are swept as before. */
export function purgeWorkerHomes(dataDir: string, options: PurgeWorkerHomesOptions = {}): WorkerHomesPurgeReport {
  const log = options.log ?? (() => {})
  const report: WorkerHomesPurgeReport = { pending: [], purged: [], swept: 0 }
  const revoked = readRevokedFingerprints(dataDir)
  for (const fp of options.revoked ?? []) revoked.add(String(fp).trim().toLowerCase())
  for (const home of childDirs(join(dataDir, 'worker-homes'))) {
    const file = join(home, '.git-credentials')
    let content: string | null = null
    try {
      const text = existsSync(file) && statSync(file).isFile() ? readFileSync(file, 'utf8') : null
      // A credential file with nothing credential-shaped in it holds no live token: no inventory, no gate.
      if (text !== null && text.split('\n').some(holdsCredential)) content = text
    } catch { content = null }
    if (content === null) {
      rmSync(home, { recursive: true, force: true })
      report.swept += 1
      continue
    }
    const fingerprint = credentialFingerprint(content)
    // The marker must name the fingerprint itself, so a marker for one token cannot speak for another home.
    let named = false
    try {
      const marker = join(home, '.git-credentials.revoked')
      named = existsSync(marker) && readFileSync(marker, 'utf8').toLowerCase().includes(fingerprint)
    } catch { named = false }
    const masked = maskSecret(file)
    if (named || revoked.has(fingerprint)) {
      rmSync(home, { recursive: true, force: true })
      report.purged.push(masked)
    } else {
      report.pending.push({ file: masked, fingerprint })
    }
  }
  if (report.pending.length) log('warn', 'credential.worker_homes_pending', { count: report.pending.length, files: report.pending.map(p => `${p.file}#${p.fingerprint}`) })
  if (report.purged.length) log('info', 'credential.worker_homes_purged', { count: report.purged.length, files: report.purged })
  return report
}
