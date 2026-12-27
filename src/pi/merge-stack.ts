/** The merge floor: which link of a stack lands next, and the wake that tells its worker its turn came. */
import { openBlockers, readyFront, type LockLease, type Locks, type Ticket, type TicketEdge } from '../core/index.ts'
import { parsePull, type PullState } from './pulls.ts'

export interface MergedLink { ticketId: string; url: string; at: string; by?: string }

/** A must-land-before link between two named pull requests: `from`'s head branch is `to`'s base branch. */
export interface PullMergeEdge { from: string; to: string }

export interface MergeFloorPorts {
  tickets: () => Ticket[]
  edges: () => TicketEdge[]
  locks: Locks
  wake: (ticket: Ticket, text: string, merged: MergedLink) => void
  log: (event: string, fields: Record<string, unknown>) => void
  leaseMs: () => number
  now: () => string
}

/** The stack a ticket belongs to: its parent, else the head of the `blocks` chain it hangs off. The floor is named
 * by the stack, never by the merging ticket, because that name is the one the next link can release. */
export function stackOf(ticketId: string, edges: readonly TicketEdge[]): string {
  const parent = edges.find(edge => edge.kind === 'parent' && edge.to === ticketId)
  if (parent) return parent.from
  const blockedBy = new Map<string, string>()
  for (const edge of edges) if (edge.kind === 'blocks' && !blockedBy.has(edge.to)) blockedBy.set(edge.to, edge.from)
  let head = ticketId
  const seen = new Set<string>([head])
  while (blockedBy.has(head) && !seen.has(blockedBy.get(head)!)) {
    seen.add(head)
    head = blockedBy.get(head)!
  }
  return head
}

/** Every ticket in the stack: the head's subtree, over both kinds of edge. */
export function stackMembers(head: string, edges: readonly TicketEdge[]): Set<string> {
  const out = new Set<string>([head])
  for (let i = 0; i < [...out].length; i++) {
    const from = [...out][i]!
    for (const edge of edges) if ((edge.kind === 'parent' || edge.kind === 'blocks') && edge.from === from) out.add(edge.to)
  }
  return out
}

/** The links of the stack that can land now, front first, excluding the head ticket and the one that holds the
 * floor. Read from the ready front, not from this merge's own edges, so a link that became ready while the floor
 * was held gets its turn on the next merge instead of waiting for an edge that will never arrive. */
export function stackFront(head: string, tickets: readonly Ticket[], edges: readonly TicketEdge[], holder?: string): Ticket[] {
  const inStack = stackMembers(head, edges)
  const byId = new Map(tickets.map(ticket => [ticket.id, ticket]))
  return readyFront(tickets, edges)
    .filter(entry => entry.ready && entry.ticketId !== head && entry.ticketId !== holder && inStack.has(entry.ticketId))
    .flatMap(entry => byId.get(entry.ticketId) ?? [])
}

/** One link landed: give the floor to the next and wake it, so no link lands on a base the link before it has not
 * moved under yet. A link that finds the floor taken is told to prepare, not to land — the floor is the right to
 * land, not the right to work. */
export function mergeFloor(ports: MergeFloorPorts, merged: MergedLink): { woke?: string; reason: string } {
  const edges = ports.edges()
  const head = stackOf(merged.ticketId, edges)
  const name = `merge:${head}`
  ports.locks.release(name, merged.ticketId)
  const open = ports.tickets().filter(ticket => ticket.id !== merged.ticketId)
  const holder = ports.locks.held(name)?.owner
  const [next] = stackFront(head, open, edges, holder)
  if (!next) {
    ports.log('merge.floor_free', { merged: merged.ticketId, floor: name, holder: holder ?? '' })
    return { reason: 'nothing ready in the stack' }
  }
  const lease = ports.locks.acquire(name, next.id, `${merged.url} merged`, ports.leaseMs())
  const minutes = lease ? Math.max(1, Math.round((Date.parse(lease.until) - Date.parse(ports.now())) / 60_000)) : 0
  ports.wake(next, lease ? landNowText(merged.url, minutes) : prepareText(merged.url, ports.locks.held(name)), merged)
  ports.log(lease ? 'merge.floor_given' : 'merge.floor_held',
    { merged: merged.ticketId, woke: next.id, floor: name, holder: lease ? next.id : (holder ?? ''), minutes })
  return { woke: next.id, reason: lease ? 'floor given' : 'told to prepare: the floor is held' }
}

function prepareText(mergedUrl: string, held: LockLease | undefined): string {
  return `${mergedUrl} merged, which unblocked your pull request. ${held?.owner ?? 'Another link'} in this stack`
    + ` holds the merge floor${held?.reason ? ` (${held.reason})` : ''}, so do not merge yours yet: rebase on what`
    + ' just landed, push, arm auto-merge if the repo uses it, and report where it stands. Your turn on the floor'
    + ' comes when the holder lands, and a wake will say so.'
}

export const landNowText = (mergedUrl: string, minutes: number): string =>
  `${mergedUrl} merged, and your pull request was waiting behind it. You hold the merge floor on this stack for`
  + ` ${minutes} minutes: rebase on what just landed if it moved your base, merge yours now, and report. Nothing else`
  + ' in the stack lands while you hold the floor, so merge it rather than leaving it armed. If it cannot land, say'
  + ' what is in the way and end your turn, which gives the floor up.'

/** Stack links read from the branches their pull reads carry: PR i.base.ref == PR j.head.ref in one repository means j
 *  lands before i. A head on its own base branch — a trunk sync — is not a link, and one name in two repositories is no edge. */
export function pullMergeEdges(pulls: readonly string[], states: (pull: string) => PullState | undefined): PullMergeEdge[] {
  const named = pulls.flatMap(url => {
    const ref = parsePull(url)
    const state = states(url)
    return ref && state?.baseRef && state.headRef
      ? [{ url, repo: ref.repo.toLowerCase(), baseRef: state.baseRef, headRef: state.headRef }]
      : []
  })
  const out: PullMergeEdge[] = []
  for (const base of named) {
    if (base.headRef === base.baseRef) continue
    for (const link of named) if (link.url !== base.url && link.repo === base.repo && link.baseRef === base.headRef) out.push({ from: base.url, to: link.url })
  }
  return out
}

/** A topological order of the stack links, kept as close to the declared order as the links allow: the declared order is
 *  the plan for everything the branches do not connect. `corrected` says the declared order put a link before its own
 *  unlanded base — a merged or closed base constrains nothing — and a cycle keeps the declared order, since none satisfies it. */
export function declaredMergeOrder(pulls: readonly string[], edges: readonly PullMergeEdge[],
                                   states: (pull: string) => PullState | undefined): { order: string[]; corrected: boolean } {
  const named = [...new Set(pulls)]
  const rank = new Map(named.map((url, i) => [url, i]))
  const landed = (url: string): boolean => {
    const state = states(url)
    return !!state && (state.merged || !state.open)
  }
  const bases = (url: string): string[] => edges
    .filter(edge => edge.to === url && edge.from !== url && rank.has(edge.from) && !landed(edge.from))
    .map(edge => edge.from)
  const order: string[] = []
  const placed = new Set<string>()
  let rest = named
  while (rest.length) {
    const i = rest.findIndex(url => bases(url).every(base => placed.has(base)))
    if (i < 0) { order.push(...rest); break }
    order.push(rest[i]!)
    placed.add(rest[i]!)
    rest = [...rest.slice(0, i), ...rest.slice(i + 1)]
  }
  const violated = edges.some(edge => rank.has(edge.from) && rank.has(edge.to) && edge.from !== edge.to
    && !landed(edge.from) && rank.get(edge.from)! > rank.get(edge.to)!)
  return { order, corrected: violated }
}
