/** Parent, child, and what blocks what: the writes that build the graph, and the front read off it. */
import { UserError } from './errors.ts'
import { readyFront, type ReadyFrontEntry } from './front.ts'
import { createsCycle } from './model.ts'
import type { TicketEdge, TicketEdgeKind } from './model.ts'
import { EnginePart, type EngineOptions } from './part.ts'

/** Links are not Inputs: stating a parentage changes no worker's turn, so it writes no ticket row and queues nothing. */
export class Graph extends EnginePart {
  constructor(options: EngineOptions) { super(options) }

  /** Record that `childId` is a part of `parentId`. A pair linked twice keeps its first edge. */
  parent(parentId: string, childId: string): TicketEdge {
    const existing = this.find('parent', parentId, childId)
    if (existing) return existing
    const held = this.repo.edges.list().find(edge => edge.kind === 'parent' && edge.to === childId)
    if (held) throw new UserError('hasParent', { child: childId, parent: held.from })
    const edge = this.add('parent', parentId, childId)
    this.emit('ticket.linked', { parent: parentId, child: childId })
    return edge
  }
  /** Record that `blockedId` cannot land until `blockerId` has. A pair linked twice keeps its first edge. */
  block(blockerId: string, blockedId: string): TicketEdge {
    const existing = this.find('blocks', blockerId, blockedId)
    if (existing) return existing
    const edge = this.add('blocks', blockerId, blockedId)
    this.emit('ticket.blocked', { blocker: blockerId, blocked: blockedId })
    return edge
  }
  /** @returns whether there was a `blocks` edge to drop. */
  unblock(blockerId: string, blockedId: string): boolean {
    if (!this.find('blocks', blockerId, blockedId)) return false
    const removed = this.repo.edges.remove('blocks', blockerId, blockedId)
    if (removed) this.emit('ticket.unblocked', { blocker: blockerId, blocked: blockedId })
    return removed
  }
  front(): ReadyFrontEntry[] { return readyFront(this.repo.tickets.list(), this.repo.edges.list()) }

  private find(kind: TicketEdgeKind, from: string, to: string): TicketEdge | undefined {
    return this.repo.edges.list().find(edge => edge.kind === kind && edge.from === from && edge.to === to)
  }
  private add(kind: TicketEdgeKind, from: string, to: string): TicketEdge {
    if (!from || !to) throw new UserError('unknownTicket')
    if (from === to) throw new UserError('selfEdge')
    for (const id of [from, to]) if (!this.repo.tickets.get(id)) throw new UserError('unknownTicket')
    if (createsCycle(this.repo.edges.list(), from, to)) throw new UserError('edgeCycle', { from, to })
    const edge: TicketEdge = { kind, from, to, at: this.now() }
    this.repo.edges.save(edge)
    return edge
  }
}
