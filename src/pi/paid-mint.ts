// Lane A's mint (agent-inbox#1566): a per-ask authorization as ONE grant record. Keyed to the assignment, not
// the ticket: keyed to the ticket, one label buys a standing paid run. Design: docs/operator-guide.md.
import { readFileSync } from 'node:fs'
import { grantFromComment, readPaidLedger, appendPaidRecord, type Grant, type PaidEntry, type PaidPolicy } from './paid-lane.ts'
import { parsePaidModelLabels } from './delegation.ts'

// The assignment that spends it, ceilinged at a day: "end of this assignment, plus a day ceiling".
export const GRANT_LIFE_HOURS = 8
export const GRANT_LIFE_CEILING_HOURS = 24
// One per ticket per day: a label buys a delegation, not a paid run, and relaunches mint no second one.
export const GRANTS_PER_TICKET_DAY = 1
const DAY_MS = 86_400_000

export interface MintRequest {
  ticket: string
  // A relaunch resumes its own grant; a later assignment inherits nothing (AC4).
  session: string
  labels: readonly string[]
  // Human bodies only: a worker's own comment is not a human ask. Newest last.
  asks: readonly string[]
  seatLogin: string
  policy: PaidPolicy
  now: string
  lifeHours?: number
  perTicketDay?: number
  id?: string
}

export type Mint = { ok: true; grant: Grant; minted: boolean } | { ok: false; reason: string }

const ASK_SHAPE = 'a comment on the ticket of exactly:\n'
  + '```\npaid-model: <the one question, in your own words>\nmodel: <model id>\ncap: <usd>\n```'

// Refusals name the missing authorization in the exact words to write: the reader is at a GitHub thread.
export function mintGrant(req: MintRequest): Mint {
  if (!req.seatLogin.trim()) {
    return { ok: false, reason: 'the paid lane spends a named person\'s paid seat, and this deployment cannot name'
      + ' it: point PI_SUPERAGENT_PAID_SEAT_FILE at a seat file with {login, access} and run scripts/paid-seat-up.mjs.'
      + ' A lane that cannot say whose account it spends does not spend (AC11).' }
  }
  const labelled = req.labels.filter(label => label.startsWith('paid-model='))
  if (!labelled.length) {
    return { ok: false, reason: `no paid-model label on ${req.ticket}. A person labels the ticket per ask:`
      + ' `paid-model=<model>:<usd>` is the money and the model ceiling, and nothing mints it for them.' }
  }
  if (labelled.length > 1) {
    return { ok: false, reason: `${req.ticket} carries ${labelled.length} paid-model labels (${labelled.join(', ')}).`
      + ' One label is one ask; a person removes the ones they do not mean.' }
  }
  const [grant_] = parsePaidModelLabels(labelled)
  if (!grant_) {
    return { ok: false, reason: `the paid-model label on ${req.ticket} names no model and cap: write`
      + ' `paid-model=<model>:<usd>`, e.g. `paid-model=github-copilot/claude-sonnet-5.5:0.50`.' }
  }
  const ask = [...req.asks].reverse()
    .map(text => grantFromComment(text, { ticket: req.ticket, session: req.session }, req.now))
    .find((g): g is Grant => g !== undefined)
  if (!ask) {
    return { ok: false, reason: `the label on ${req.ticket} names the money and nothing to spend it on. Write`
      + ` ${ASK_SHAPE} The question in that comment is the only text the paid lane is allowed to send (AC15), so`
      + ' a worker cannot supply it.' }
  }
  if (ask.model !== grant_.model) {
    return { ok: false, reason: `${req.ticket}'s label authorises ${grant_.model} and its comment asks for`
      + ` ${ask.model}. A money authorization with two models in it is a typo, so nothing is minted.` }
  }
  if (ask.capUsd > grant_.capUsd) {
    return { ok: false, reason: `${req.ticket}'s label caps the ask at $${grant_.capUsd.toFixed(2)} and its comment`
      + ` asks for $${ask.capUsd.toFixed(2)}. Lower the comment or raise the label; the lane does not pick.` }
  }
  if (ask.uses > 1) {
    return { ok: false, reason: `the comment on ${req.ticket} asks for ${ask.uses} uses of one grant. A label buys`
      + ' one bounded delegation, not a standing paid run; a person writes a fresh comment per ask.' }
  }
  if (!req.policy.models.includes(ask.model)) {
    return { ok: false, reason: `${ask.model} is outside this deployment's paid model scope`
      + ` (${req.policy.models.join(', ')}). A person adds it to PI_SUPERAGENT_PAID_MODELS to allow it.` }
  }
  const life = Math.min(req.lifeHours ?? GRANT_LIFE_HOURS, GRANT_LIFE_CEILING_HOURS) * 3_600_000
  return {
    ok: true,
    minted: true,
    grant: {
      id: req.id ?? `g-${req.ticket.replace(/^[^a-zA-Z0-9]+/, '').replace(/[^a-zA-Z0-9]+/g, '-')}-${req.session.slice(0, 8)}`,
      ticket: req.ticket, session: req.session, scope: ask.scope, model: ask.model, capUsd: ask.capUsd,
      uses: 1, mintedAt: req.now, expiresAt: new Date(Date.parse(req.now) + life).toISOString(),
    },
  }
}

export function grantsMintedFor(file: string, ticket: string, now: string, windowMs = DAY_MS): number {
  const since = Date.parse(now) - windowMs
  return grantRecords(file).filter(g => g.ticket === ticket && Date.parse(g.mintedAt) >= since).length
}

export function grantMintedFor(file: string, ticket: string, session: string): Grant | undefined {
  return grantRecords(file).filter(g => g.ticket === ticket && g.session === session).pop()
}

const grantRecords = (file: string): Grant[] => readPaidLedger(file)
  .filter((e): e is Extract<PaidEntry, { type: 'grant' }> => e.type === 'grant')
  .map(e => e.grant)

// "Exactly one per ask" is a fact about the ledger: the same assignment gets its grant back, a new one does not.
export function mintPaidGrant(file: string, req: MintRequest): Mint {
  const mint = mintGrant(req)
  if (!mint.ok) return mint
  const same = grantMintedFor(file, req.ticket, req.session)
  if (same) return { ok: true, grant: same, minted: false }
  const budget = req.perTicketDay ?? GRANTS_PER_TICKET_DAY
  const bought = grantsMintedFor(file, req.ticket, req.now)
  if (bought >= budget) {
    return { ok: false, reason: `${req.ticket} has already bought ${bought} paid delegation${bought === 1 ? '' : 's'} in`
      + ' the last day, and its ledger is the record. A label buys one delegation, not a paid run: a person posts a'
      + ' fresh `paid-model:` comment when the ask genuinely grew, and a deployment raises the budget with'
      + ' PI_SUPERAGENT_PAID_GRANTS_PER_TICKET_DAY.' }
  }
  appendPaidRecord(file, { type: 'grant', at: req.now, grant: mint.grant })
  return mint
}

// The seat file the broker signs from (G9). A refresh token in it is a finding, not config: it makes every cap
// advisory, because the lane can renew the access token it was told to spend.
export interface SeatFile { login?: string; access?: string; refresh?: string }

// An unreadable seat is a refusal, never a lane guessing whose account it spends (AC11).
export function readPaidSeat(file: string, readText?: (file: string) => string): { login: string; problems: string[] } {
  const problems: string[] = []
  if (!file) return { login: '', problems: ['PI_SUPERAGENT_PAID_SEAT_FILE names no seat file'] }
  let seat: SeatFile
  try {
    seat = JSON.parse((readText ?? defaultRead)(file)) as SeatFile
  } catch (error) {
    return { login: '', problems: [`the seat file ${file} cannot be read as JSON: ${(error as Error).message}`] }
  }
  if (!seat.login?.trim()) problems.push('the seat file names no login, so the lane cannot say whose account it spends (AC11)')
  if (!seat.access?.trim()) problems.push('the seat file holds no access token, so the broker has nothing to hand the lane')
  if (seat.refresh) problems.push('the seat file carries a refresh token, which the paid lane must never hold: a renewable seat makes every cap advisory (AC17)')
  return { login: seat.login?.trim() ?? '', problems }
}

const defaultRead = (file: string): string => readFileSync(file, 'utf8')

export const PAID_ENV_KEYS = [
  'PI_SUPERAGENT_PAID', 'PI_SUPERAGENT_PAID_MODELS', 'PI_SUPERAGENT_FREE_MODELS',
  'PI_SUPERAGENT_PAID_CAP_DELEGATION_USD', 'PI_SUPERAGENT_PAID_CAP_ASSIGNMENT_USD', 'PI_SUPERAGENT_PAID_CAP_DAY_USD',
  'PI_SUPERAGENT_PAID_CAP_ACCOUNT_MONTH_USD', 'PI_SUPERAGENT_PAID_CONCURRENCY', 'PI_SUPERAGENT_PAID_GRANTS_PER_TICKET_DAY',
  'PI_SUPERAGENT_PAID_LEDGER', 'PI_SUPERAGENT_PAID_SEAT_FILE', 'PI_SUPERAGENT_PAID_AGENT_DIR',
] as const

// Keys only, never a credential: the seat token stays in the seat file, which a worker never reads (G9).
export const paidLaneEnv = (env: NodeJS.ProcessEnv): Record<string, string> =>
  Object.fromEntries(PAID_ENV_KEYS.flatMap(key => env[key] ? [[key, env[key]!]] : []))

// The mint's answer, in the brief: a refusal the worker only discovers by trying reads as a broken fleet.
export const mintBrief = (mint: Mint): string => mint.ok
  ? `\n\nPAID DELEGATION, ONE (grant ${mint.grant.id}): ${mint.grant.model}, capped at $${mint.grant.capUsd.toFixed(2)},`
    + ` for this question and no other:\n  "${mint.grant.scope}"\nSend that sentence word for word as the task: the`
    + ' lane refuses a question you composed, because yours is already derived from the code you read. That call is'
    + ' the one you get, and the grant dies with this assignment. Everything else runs on the free local model.'
  : `\n\nPAID DELEGATION, REFUSED: ${mint.reason}\nDo not ask a paid model anything: every paid call is refused before`
    + ' it leaves, and the free local model is the path. A person sees this refusal on the ticket too, so name what'
    + ' is missing in your report instead of working around it.'
