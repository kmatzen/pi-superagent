/** The ready front: of the tickets in a parent/child graph, which ones can go now. */
import { liveTicket, openBlockers } from './model.ts'
import type { Ticket, TicketEdge } from './model.ts'
import { ticketStage } from './stage.ts'

/** One ticket of the graph, as the front-line read answers it. */
export interface ReadyFrontEntry {
  ticketId: string
  title: string
  parent?: string
  children: string[]
  /** The open tickets that must finish first, transitively. Empty is what makes `ready` true. */
  blockedBy: string[]
  /** 1 + the deepest wave among its open blockers; wave 1 has nothing in its way. */
  wave: number
  ready: boolean
  /** What the ticket itself is doing: `queued` has no worker yet, which is the half `ready` cannot tell you. */
  state: 'queued' | 'working' | 'waiting' | 'person' | 'ended'
}

const stateOf = (ticket: Ticket): ReadyFrontEntry['state'] => {
  const stage = ticketStage(ticket)
  if (stage.stage === 'ended') return 'ended'
  if (stage.stage === 'person') return 'person'
  if (stage.stage === 'idle') return 'waiting'
  return stage.action === 'queued' ? 'queued' : 'working'
}

/** Every ticket an edge touches, what blocks it, which can go now: ready first, then wave, then oldest. */
export function readyFront(tickets: readonly Ticket[], edges: readonly TicketEdge[]): ReadyFrontEntry[] {
  const parents = new Map<string, string>()
  const children = new Map<string, string[]>()
  const named = new Set<string>()
  for (const edge of edges) {
    if (edge.kind === 'parent') {
      parents.set(edge.to, edge.from)
      const list = children.get(edge.from)
      if (list) list.push(edge.to); else children.set(edge.from, [edge.to])
    }
    named.add(edge.from); named.add(edge.to)
  }
  const byId = new Map(tickets.map(ticket => [ticket.id, ticket]))
  const waves = new Map<string, number>()
  const wave = (ticketId: string, seen: Set<string>): number => {
    const known = waves.get(ticketId)
    if (known !== undefined) return known
    if (seen.has(ticketId)) return 1
    seen.add(ticketId)
    const depth = 1 + openBlockers(ticketId, tickets, edges)
      .reduce((deepest, blocker) => Math.max(deepest, wave(blocker, seen)), 0)
    waves.set(ticketId, depth)
    return depth
  }
  const entries = [...named].flatMap(id => {
    const ticket = byId.get(id)
    if (!ticket) return []
    const blockedBy = openBlockers(id, tickets, edges)
    const parent = parents.get(id)
    const kids = children.get(id) ?? []
    const ready = liveTicket(ticket) && blockedBy.length === 0
    return [{
      ticketId: id, title: ticket.title, ...(parent ? { parent } : {}), children: kids, blockedBy,
      wave: wave(id, new Set<string>()), ready, state: stateOf(ticket),
    } satisfies ReadyFrontEntry]
  })
  return entries.sort((a, b) => Number(b.ready) - Number(a.ready) || a.wave - b.wave
    || (byId.get(a.ticketId)!.createdAt).localeCompare(byId.get(b.ticketId)!.createdAt))
}
