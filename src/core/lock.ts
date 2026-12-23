/** An exclusive floor over a named resource, durable in the store, with a lease a dead holder cannot keep. */
import { key } from './ids.ts'

/** The shape `SqliteRepositories.kv` has, so the router's own store backs the lock table. */
export interface LockStore {
  get<T>(key: string): T | undefined
  set(key: string, value: unknown): void
  delete(key: string): void
}

/** `until` is the deadline a holder that died on the floor runs out against. `fence` is its generation, moved when
 *  the floor changes hands: a holder whose lease ran out mid-step reads as stale at the step it finishes, not only
 *  at a release it never reaches. A lease written before fences existed reads `fence: 0`. */
export interface LockLease { owner: string; at: string; until: string; reason: string; fence: number }

export const lockKey = (name: string): string => `lock:${key(name)}`
export const fenceKey = (name: string): string => `fence:${key(name)}`

/** One holder at a time, read from the store, so the floor outlives the pass that took it and `until` bounds a
 * holder that died on it. Callers take `acquire` inside `Repositories.atomic`, whose SQLite write lock is what makes
 * it exclusive: of two acquirers asking at once, exactly one gets the lease. */
export class Locks {
  constructor(private readonly store: LockStore, private readonly now: () => string = () => new Date().toISOString()) {}

  /** The lease on `name`; a lease past `until` reads as free. */
  held(name: string): LockLease | undefined {
    const lease = this.store.get<LockLease>(lockKey(name))
    if (!lease || lease.until <= this.now()) return undefined
    return { ...lease, fence: lease.fence ?? 0 }
  }
  /** Take the floor, or read undefined because someone else stands on it. Taking your own again extends the lease. */
  acquire(name: string, owner: string, reason: string, ttlMs: number): LockLease | undefined {
    const held = this.held(name)
    if (held && held.owner !== owner) return undefined
    const at = this.now()
    const fence = held && held.owner === owner ? held.fence : this.nextFence(name, held)
    const lease: LockLease = { owner, at, until: new Date(Date.parse(at) + ttlMs).toISOString(), reason, fence }
    this.store.set(lockKey(name), lease)
    return lease
  }
  /** Is this generation still on the floor? A holder a takeover displaced reads undefined: its step is no longer its own. */
  current(name: string, owner: string, fence?: number): LockLease | undefined {
    const held = this.held(name)
    if (!held || held.owner !== owner) return undefined
    return fence === undefined || held.fence === fence ? held : undefined
  }
  /** @returns false when `owner` does not hold it, which is the caller's bookkeeping being wrong, not a free floor. */
  release(name: string, owner: string): boolean {
    if (this.held(name)?.owner !== owner) return false
    this.store.delete(lockKey(name))
    return true
  }

  /** The counter is durable and never reused, so a generation the store has issued cannot be issued twice. */
  private nextFence(name: string, held: LockLease | undefined): number {
    const issued = Math.max(this.store.get<number>(fenceKey(name)) ?? 0, held?.fence ?? 0)
    const fence = issued + 1
    this.store.set(fenceKey(name), fence)
    return fence
  }
}
