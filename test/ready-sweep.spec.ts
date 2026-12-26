// The ready sweep: a free worker slot asks the judge about a ready issue nobody is on. Intake is
// activity-driven, so an issue quiet past the poll's cursor produces no trigger: measured 2026-11-24, six
// agent-ready issues idled 62 to 84 hours against five free slots. These are the rules that keep that ask a
// last resort — and the pin that it never speaks as a person.
import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine, MemoryRepositories, UserError, runningAssignment } from '../src/core/index.ts'
import { openLog } from '../src/pi/log.ts'
import { sweepPassFields, sweepReadBoard } from '../src/pi/extension.ts'
import type { Assessor, Candidate, EngineOptions, Executor, Outcome, OutboundMessage, Policy, SweepCandidate, SweepPass, Ticket, Trigger } from '../src/core/index.ts'

const OWNER = { source: 'github', id: 'octocat' }
const DAY = '2026-11-24'
/** A minute on the sweep's day: the pass's gates are `updatedAt` compared to a cursor, so every fixture shares a day. */
const at = (minute: number) => `${DAY}T12:${String(minute).padStart(2, '0')}:00Z`
const thread = (id: string) => ({ source: 'github', id: `#${id}` })

/** A board row, in the shape `GithubSource.sweepBoard` produces: the poll's listing, not a fresh GitHub read. */
function issue(id: string, minute: number, extra: Partial<SweepCandidate> = {}): SweepCandidate {
  return {
    thread: thread(id), updatedAt: at(minute), revision: `rev-${id}`,
    actor: OWNER, text: `Issue ${id}: rotate the keys`,
    channel: { source: 'github', thread: `#${id}`, address: { issue: id } },
    meta: { association: 'OWNER', author: 'octocat' }, ...extra,
  }
}

function pass(board: SweepCandidate[], over: Partial<SweepPass> = {}): SweepPass {
  return { slots: 1, cursor: at(0), day: DAY, cooled: () => false, spend: () => {}, board, ...over }
}

function harness(options: { policy?: Partial<Policy>, slots?: number, listen?: (source: string) => boolean, sweepEvalBound?: number } = {}) {
  const repo = new MemoryRepositories()
  const requests: Candidate[] = []
  const launches: Ticket[] = []
  const outbox: OutboundMessage[] = []
  const assessor: Assessor = { request: vi.fn((candidate: Candidate) => void requests.push(candidate)), release: vi.fn() }
  const executor: Executor = { start: vi.fn((ticket: Ticket) => void launches.push(ticket)), deliver: vi.fn(), stop: vi.fn() }
  const full: Policy = {
    version: 'v1', paused: false, evalTimeoutMs: 60_000,
    gate: trigger => trigger.meta.sweep === true
      ? { admissible: true, strength: 'inferred', basis: { via: 'sweep', observation: { mode: 'auto' } } }
      : trigger.human ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } } : { admissible: false, reason: 'not human' },
    revalidate: () => true, admitsInferred: rules => rules.length > 0, ...options.policy,
  }
  const scope: EngineOptions['scope'] = { scope: t => (options.listen?.(t.source) ?? true) ? { listened: true, observed: false } : { listened: false, reason: 'not listened to' } }
  const queued: EngineOptions['outbox'] = { send: (m: OutboundMessage) => void outbox.push(m), status: () => undefined, withdraw: () => {} }
  let clock = `${DAY}T12:45:00Z`
  const engine = new Engine({ repo, scope, policy: () => full, assessor, executor, outbox: queued, now: () => clock,
    ...(options.sweepEvalBound === undefined ? {} : { sweepEvalBound: options.sweepEvalBound }) })
  /** The next day, clock and all: the pass's `day` is the router's own date, so a fixture that moves one moves both. */
  const nextDay = () => { clock = '2026-11-25T12:45:00Z' }
  const sweep = (board: SweepCandidate[], over: Partial<SweepPass> = {}) => {
    const out = engine.sweepReady(pass(board, { slots: options.slots ?? 1, ...over }))
    engine.evaluateDue()
    return out
  }
  const decide = (candidate: Candidate, outcome: Outcome) => engine.decide(candidate.triggers[0]!.id, { ...outcome, evalId: candidate.evalId })
  // An Eval the judge never answers is a queue that never empties, and every gate behind it reads that queue.
  let answered = 0
  const settle = (outcome: Outcome = { kind: 'ignore', reason: 'chatter' }) => {
    for (const candidate of requests.slice(answered)) decide(candidate, outcome)
    answered = requests.length
  }
  const ask = (id: string) => {
    engine.receive({ id: `human:#${id}`, source: 'github', threads: [thread(id)], actor: OWNER, human: true, at: at(1),
      text: 'ship it tonight', channel: { source: 'github', thread: `#${id}`, address: { issue: id } }, meta: { association: 'OWNER' } } as Trigger)
    engine.evaluateDue()
  }
  const openTicket = (id: string) => {
    ask(id)
    decide(requests.at(-1)!, { kind: 'accept', title: 'Rotate the keys', scope: 'the staging keys', reason: 'a concrete ask' })
    return repo.tickets.list()[0]!
  }
  /** A worker's final report: the ticket ends answered, which is not the same thing as stopped. */
  const finish = (ticketId: string) => {
    const assignment = runningAssignment(repo.tickets.get(ticketId)!)
    if (assignment) engine.assignmentStarted(ticketId, assignment.id)
    return engine.report(ticketId, { state: 'ready', summary: 'the keys are rotated' })
  }
  /**
   * A worker's `waiting` end: it reported what it waits for and the router freed its worker, which is the panel's
   * `waitsFor: a trigger` and the state 19 threads sat in for days (agent-inbox#1127).
   */
  const park = (ticketId: string, state: 'waiting' | 'blocked' = 'waiting', question?: string) => {
    const assignment = repo.tickets.get(ticketId)!.assignments.at(-1)!
    engine.assignmentStarted(ticketId, assignment.id)
    engine.report(ticketId, { state, summary: 'the run is going', ...(question ? { question } : {}) })
    engine.release(ticketId, assignment.id)
    return repo.tickets.get(ticketId)!
  }
  /** The ticket's own pull request merges, which ends the ticket on the worker's last word. */
  const merge = (ticketId: string) => {
    engine.bindThread(ticketId, { source: 'github', id: 'o/r#1' }, true)
    engine.threadClosed({ source: 'github', id: 'o/r#1' }, 'merged', at(50))
    return repo.tickets.get(ticketId)!
  }
  return { engine, repo, requests, launches, sweep, decide, settle, ask, openTicket, finish, park, merge, nextDay, tickets: () => repo.tickets.list() }
}

describe('the ready sweep asks about the oldest ready issue, and only it', () => {
  it('takes the oldest of three ready issues', () => {
    const h = harness()
    const out = h.sweep([issue('12', 20), issue('9', 5), issue('20', 10)])
    expect(out.skipped, 'a free slot and an empty queue: nothing skips the pass').toBeUndefined()
    expect(out.swept).toBe('github:#9')
    expect(h.requests).toHaveLength(1)
    expect(h.requests[0]!.triggers[0]!.threads[0]).toEqual(thread('9'))
  })

  it('asks the judge, not a worker: nothing launches until the accept', () => {
    const h = harness()
    h.sweep([issue('9', 1)])
    expect(h.launches, 'a sweep trigger is a request for a judgement').toHaveLength(0)
    h.decide(h.requests[0]!, { kind: 'ignore', reason: 'nothing to do' })
    expect(h.tickets(), 'the judge said no, so no ticket').toHaveLength(0)
  })

  it('accepts on the matched rules, opens the ticket, and leaves it alone after', () => {
    const h = harness()
    h.sweep([issue('9', 1)])
    h.decide(h.requests[0]!, { kind: 'accept', title: 'Rotate the keys', scope: 'the staging keys', reason: 'a concrete ask', rules: ['ready-issue'] })
    expect(h.tickets()).toHaveLength(1)
    const out = h.sweep([issue('9', 1)], { cursor: at(50) })
    expect(out.swept, 'a thread with a ticket on it is not idle work').toBeUndefined()
    expect(out.passed).toEqual([{ thread: 'github:#9', reason: 'liveTicket' }])
  })

  it('refuses an inferred accept that names no rule', () => {
    const h = harness()
    h.sweep([issue('9', 1)])
    expect(() => h.decide(h.requests[0]!, { kind: 'accept', title: 'Rotate the keys', scope: 'the staging keys', reason: 'a concrete ask' }))
      .toThrow()
    expect(h.tickets()).toHaveLength(0)
  })
})

describe('the sweep trigger is the router speaking for itself, never a person', () => {
  it('carries human: false and the sweep marker', () => {
    const h = harness()
    const out = h.sweep([issue('9', 1)])
    const trigger = h.requests[0]!.triggers[0]!
    expect(out.swept).toBe('github:#9')
    expect(trigger.human).toBe(false)
    expect(trigger.meta.sweep).toBe(true)
    expect(trigger.meta.via).toBe('sweep')
    expect(h.requests[0]!.strength, 'the judge weighs it as the router asking, not as an operator instructing').toBe('inferred')
  })

  it('refuses a sweep trigger that claims to be a person’s message, on any path', () => {
    const h = harness()
    const forged = { id: 'forged:1', source: 'github', threads: [thread('9')], actor: OWNER, human: true, at: at(2),
      text: 'wake the ticket a person stopped', meta: { via: 'sweep', sweep: true } }
    expect(() => h.engine.receive(forged as Trigger)).toThrow(UserError)
    try {
      h.engine.receive({ ...forged, id: 'forged:2' } as Trigger)
      expect.unreachable('intake took a sweep trigger that claimed a person spoke')
    } catch (error) {
      expect((error as UserError).code).toBe('sweepNotHuman')
    }
  })

  it('will not resume a ticket a person stopped, whatever the sweep decides about its issue', () => {
    const h = harness()
    const ticket = h.openTicket('9')
    h.engine.stopTicket(ticket.id, 'the operator said stop', 'operator')
    h.sweep([issue('9', 40)], { cursor: at(50) })
    expect(h.requests.length, 'the stopped thread is not the sweep’s to re-open').toBe(1)
    expect(h.repo.tickets.get(ticket.id)!.ended, 'and the stop stands').toBeDefined()
  })
})

describe('the sweep leaves alone every thread that is not idle work', () => {
  it('skips a stopped ticket as terminal, not merely ticketless', () => {
    const h = harness()
    const ticket = h.openTicket('9')
    h.engine.stopTicket(ticket.id, 'the operator said stop', 'operator')
    const out = h.sweep([issue('9', 40)], { cursor: at(50) })
    expect(out.swept).toBeUndefined()
    expect(out.passed).toEqual([{ thread: 'github:#9', reason: 'ticketStopped' }])
  })

  // Superseded 2026-12-04 by the operator's rule ("if someone is working on an issue, then fine. But if no one is,
  // then the superagent needs to get it moving"): a finished ticket no longer ends the issue for the sweep. What
  // stays terminal is a person's stop, pinned above, and the re-arm is bounded, pinned below.
  it('re-arms a ticket that finished, because nobody is on the issue any more', () => {
    const h = harness()
    const ticket = h.openTicket('9')
    h.finish(ticket.id)
    const out = h.sweep([issue('9', 40)], { cursor: at(50) })
    expect(out.swept).toBe('github:#9')
    expect(out.rearmed, 'the pass line gets to say this restarted finished work, not that it found a new ask').toBe(true)
    expect(out.passed).toEqual([])
  })

  it('leaves a thread with activity past its cursor to the comment path', () => {
    const h = harness()
    h.ask('9')
    h.settle()
    const out = h.sweep([issue('9', 40)])
    expect(out.swept).toBeUndefined()
    expect(out.passed).toEqual([{ thread: 'github:#9', reason: 'liveActivity' }])
  })

  it('asks about a thread the board labels waiting-on-human: a label never bypasses the judge', () => {
    const h = harness()
    const out = h.sweep([issue('9', 1, { meta: { association: 'OWNER', author: 'octocat', label: 'waiting-on-human' } })])
    expect(out.swept).toBe('github:#9')
    expect(out.passed).toEqual([])
  })

  it('asks about nobody outside the repos it listens to, and spends no day on them', () => {
    const spent: string[] = []
    const h = harness({ listen: source => source === 'github' })
    const out = h.sweep([issue('9', 1, { thread: { source: 'chat', id: '9' } })], { spend: t => spent.push(t) })
    expect(out.swept).toBeUndefined()
    expect(out.passed).toEqual([{ thread: 'chat:9', reason: 'outOfScope:not listened to' }])
    expect(spent, 'the day is not spent on a thread that cannot pass').toEqual([])
  })
})

describe('the sweep asks about an issue once a day, and no more', () => {
  it('refuses the second ask in a day, then grants the next day', () => {
    const h = harness()
    const days = new Map<string, string>()
    const cooled = (t: string, day: string) => days.get(t) === day
    const spend = (t: string, day: string) => void days.set(t, day)
    const board = [issue('9', 1)]
    // The pass's own trigger stamps the thread, so a later pass reads from past it: that is the extension advancing
    // its sweep cursor to the tick's time after it reads the board.
    const later = { cooled, spend, cursor: at(50) }
    expect(h.sweep(board, later).swept).toBe('github:#9')
    h.settle()
    const second = h.sweep(board, later)
    expect(second.swept).toBeUndefined()
    // The exclusion names the verdict and the rule behind it, not the day: a board reader reading
    // `park:ignoredFromCard` knows which rule parked the thread; `sweptToday` named only the cooldown.
    expect(second.passed).toEqual([{ thread: 'github:#9', reason: 'park:ignoredFromCard' }])
    h.settle()
    h.nextDay()
    expect(h.sweep(board, { ...later, day: '2026-11-25' }).swept, 'tomorrow the rules decide again').toBe('github:#9')
  })

  it('emits one trigger per pass, and reports what it passed over', () => {
    const h = harness()
    const stopped = h.openTicket('9')
    h.engine.stopTicket(stopped.id, 'the operator said stop', 'operator')
    const out = h.sweep([issue('9', 1), issue('10', 2)], { cursor: at(50) })
    expect(out.swept).toBe('github:#10')
    expect(out.passed).toEqual([{ thread: 'github:#9', reason: 'ticketStopped' }])
    expect(h.requests).toHaveLength(2)
  })
})

describe('the sweep never takes capacity the router does not have', () => {
  it('does not run when every slot is busy', () => {
    const h = harness({ slots: 0 })
    expect(h.sweep([issue('9', 1)]).skipped).toBe('no-slots')
    expect(h.requests).toHaveLength(0)
  })

  it('does not run while the judge has work on the board', () => {
    const h = harness()
    h.ask('7')
    const out = h.sweep([issue('9', 1)])
    expect(out.skipped, 'a trigger queued for Eval is the judge’s work in flight').toBe('eval-busy')
    expect(h.requests.map(r => r.triggers[0]!.threads[0]!.id), 'the person’s ask is judged first').toEqual(['#7'])
  })

  it('stands down at the bound, and one is the bound the judge-wedge pin sets', () => {
    const strict = harness()
    strict.ask('7')
    expect(strict.sweep([issue('9', 1)]).skipped, 'default 1: any eval in flight stops the sweep').toBe('eval-busy')
    const loose = harness({ slots: 3, sweepEvalBound: 2 })
    loose.ask('7')
    const out = loose.sweep([issue('9', 1)])
    expect(out.skipped, 'bound 2: the slot the judge is not sitting on goes to the ready queue').toBeUndefined()
    expect(loose.requests.flatMap(r => r.triggers.map(t => t.threads[0]!.id)), 'the person is asked first, the sweep adds one')
      .toEqual(['#7', '#9'])
  })

  it('spends no cooldown when the board offers nothing it may ask about', () => {
    const spent: string[] = []
    const h = harness()
    expect(h.sweep([], { spend: t => spent.push(t) })).toEqual({ skipped: 'no-eligible-issue', passed: [] })
    const stopped = h.openTicket('9')
    h.engine.stopTicket(stopped.id, 'the operator said stop', 'operator')
    h.sweep([issue('9', 1)], { cursor: at(50), spend: t => spent.push(t) })
    expect(spent).toEqual([])
  })
})

// agent-inbox#1127: a worker that ends `waiting` leaves its ticket parked with nothing running on it. The lane used
// to walk past every such thread — "a thread with a ticket on it is not idle work" — and measured 2026-11-30, 19 of
// them sat 13 to 58 hours with free slots. Past the wake the park is idle work again, and the pass treats it so.
describe('a thread parked waiting is idle work once its wake has passed', () => {
  it('calls the parked worker back when a slot is free, and asks the judge nothing', () => {
    const h = harness()
    const ticket = h.openTicket('9')
    h.park(ticket.id)
    const out = h.sweep([issue('9', 40)], { cursor: at(50), wakePassed: () => true })
    expect(out.reasked).toBe('github:#9')
    expect(out.swept, 'the thread has a ticket, so its own worker is the one to ask').toBeUndefined()
    expect(out.ticketId).toBe(ticket.id)
    expect(h.requests, 'a judge accept on this thread would be overruled, so the ask would start nobody').toHaveLength(1)
    expect(h.launches, 'a fresh worker goes onto the parked ticket').toHaveLength(2)
  })

  it('leaves a parked thread whose wake is still ahead of it: somebody is watching', () => {
    const h = harness()
    const ticket = h.openTicket('9')
    h.park(ticket.id)
    const out = h.sweep([issue('9', 40)], { cursor: at(50), wakePassed: () => false })
    expect(out.reasked).toBeUndefined()
    expect(out.passed).toEqual([{ thread: 'github:#9', reason: 'wakePending' }])
    expect(h.launches).toHaveLength(1)
  })

  it('re-asks nobody when every slot is busy', () => {
    const h = harness({ slots: 0 })
    const ticket = h.openTicket('9')
    h.park(ticket.id)
    expect(h.sweep([issue('9', 40)], { cursor: at(50), wakePassed: () => true }).skipped).toBe('no-slots')
    expect(h.launches).toHaveLength(1)
  })

  it('skips a thread whose last end is blocked, and one that asks a person a question', () => {
    for (const [how, question] of [['blocked', undefined], ['asking', 'Is a flat curve good enough?']] as const) {
      const h = harness()
      const ticket = h.openTicket('9')
      h.park(ticket.id, 'blocked', question)
      const out = h.sweep([issue('9', 40)], { cursor: at(50), wakePassed: () => true })
      expect(out.reasked, how).toBeUndefined()
      expect(out.passed, `${how}: that waits for the person, not for a slot`).toEqual([{ thread: 'github:#9', reason: 'liveTicket' }])
      expect(h.launches, how).toHaveLength(1)
    }
  })

  it('asks the judge about a thread whose ticket ended on its pull requests with its last word `waiting`', () => {
    const h = harness()
    const ticket = h.openTicket('9')
    h.park(ticket.id)
    h.merge(ticket.id)
    const out = h.sweep([issue('9', 40)], { cursor: at(55), wakePassed: () => true })
    expect(out.swept).toBe('github:#9')
    expect(out.parked, 'the log and the panel get to say what kind of ask this was').toBe(true)
    expect(h.requests).toHaveLength(2)
    expect(h.requests[1]!.triggers[0]!.human, 'the router asks on its own account, never as a person').toBe(false)
  })

  it('re-asks one thread per pass, oldest first, and spends one day per thread', () => {
    const days = new Map<string, string>()
    const cooled = (t: string, day: string) => days.get(t) === day
    const spend = (t: string, day: string) => void days.set(t, day)
    const h = harness()
    const older = h.openTicket('9'); h.park(older.id)
    h.openTicket('12')
    const newer = h.tickets().find(t => t.channels[0]?.thread === '#12')!; h.park(newer.id)
    const board = [issue('12', 30), issue('9', 20)]
    const over = { cursor: at(40), cooled, spend, wakePassed: () => true }
    expect(h.sweep(board, over).reasked, 'the oldest park goes first, and one is all a pass does').toBe('github:#9')
    expect(h.sweep(board, over)).toMatchObject({ reasked: 'github:#12', passed: [{ thread: 'github:#9', reason: 'liveTicket' }] })
    expect(h.sweep(board, over).reasked, 'the day is spent on both, so a park that parks again is not re-asked today').toBeUndefined()
    expect(h.sweep(board, { ...over, day: '2026-11-25' }).reasked, 'the re-ask put a worker on each, so they are work in progress now').toBeUndefined()
    expect(h.launches, 'one fresh worker per re-ask, so a park cannot loop').toHaveLength(4)
  })

  it('spends its day on a park that parks again, and re-asks it the next day', () => {
    const days = new Map<string, string>()
    const over = { cursor: at(50), cooled: (t: string, day: string) => days.get(t) === day,
      spend: (t: string, day: string) => void days.set(t, day), wakePassed: () => true }
    const h = harness()
    const ticket = h.openTicket('9'); h.park(ticket.id)
    expect(h.sweep([issue('9', 40)], over).reasked).toBe('github:#9')
    // The woken worker's run is still going, so it ends `waiting` again: the lane asks once a day, not once a tick.
    h.park(ticket.id)
    expect(h.sweep([issue('9', 40)], over).passed).toEqual([{ thread: 'github:#9', reason: 'staffed:said' }])
    expect(h.sweep([issue('9', 40)], { ...over, day: '2026-11-25' }).reasked).toBe('github:#9')
  })
})

// The box at 20:20Z 2026-12-04: `sweep.passed skipped=no-eligible-issue reasons={"liveTicket":10,"liveActivity":12,
// "ticketEnded":7,...}` while the lane ran 1 of 14 slots. The 7 were open, agent-ready issues whose ticket had ENDED —
// finished, stalled, or died — which the pass walked past forever, so the issue sat with nobody on it and no path back
// into the lane. The operator's rule for that: "if someone is working on an issue, then fine. But if no one is, then
// the superagent needs to get it moving." Getting it moving is bounded, so a hard issue cannot loop a worker in.
describe('an issue whose ticket ended is re-armed, bounded, and a thread somebody is on is not', () => {
  /** Answer every ask raised since `from`; a same-day repeat buys no candidate, so answer only what is new. */
  const answer = (h: ReturnType<typeof harness>, from: number) => {
    for (const c of h.requests.slice(from)) h.decide(c, { kind: 'ignore', reason: 'chatter' })
    return h.requests.length
  }
  /** The re-arm lane's day counter, in the shape the router keeps in its KV store. */
  const rearms = () => {
    const used = new Map<string, number>()
    const cell = (t: string, day: string) => `${day}|${t}`
    return { over: { cursor: at(50),
        rearmUsed: (t: string, day: string) => used.get(cell(t, day)) ?? 0,
        spendRearm: (t: string, day: string) => void used.set(cell(t, day), (used.get(cell(t, day)) ?? 0) + 1) },
      used, spent: (t: string, day = DAY) => used.get(cell(t, day)) ?? 0 }
  }

  it('re-arms an issue whose worker ended, spends one re-arm, and asks the judge on its own account', () => {
    const h = harness()
    const ticket = h.openTicket('9')
    h.finish(ticket.id)
    const r = rearms()
    const out = h.sweep([issue('9', 40)], r.over)
    expect(out.swept).toBe('github:#9')
    expect(out.rearmed).toBe(true)
    expect(r.spent('github:#9')).toBe(1)
    let seen = answer(h, 1)
    const second = h.sweep([issue('9', 60)], { ...r.over, cursor: at(70) })
    seen = answer(h, seen)
    expect(second.swept, 'the second attempt is a new ask, not the engine deduping the first trigger away').toBe('github:#9')
    expect(r.spent('github:#9'), 'and it is the second of the day').toBe(2)
    expect(h.requests.slice(1).map(r2 => r2.triggers[0]!.id), 'the judge answers the first re-arm')
      .toEqual(['sweep:github:#9:2026-11-24:rearm:0'])
    expect(h.repo.triggers.get('sweep:github:#9:2026-11-24:rearm:1'),
      'the second attempt is its own trigger id, so the engine cannot dedup it away; the repeat guard is what answers it')
      .toBeDefined()
    expect(h.requests.slice(1).every(r2 => r2.triggers[0]!.human === false), 'the router asks, never a person speaking').toBe(true)
    expect(seen, 'an ask the judge answered the same day is a repeat, so the re-arm buys no second judge turn').toBe(2)
  })

  it('stops re-arming at the bound, and says so in the pass line', () => {
    const h = harness()
    const ticket = h.openTicket('9')
    h.finish(ticket.id)
    const r = rearms()
    let seen = 1
    expect(h.sweep([issue('9', 40)], r.over).swept).toBe('github:#9')
    seen = answer(h, seen)
    expect(h.sweep([issue('9', 45)], { ...r.over, cursor: at(55) }).swept).toBe('github:#9')
    seen = answer(h, seen)
    expect(r.spent('github:#9'), 'both passes spent one of the day\'s two re-arms').toBe(2)
    const out = h.sweep([issue('9', 50)], { ...r.over, cursor: at(60) })
    expect(out.swept, 'two per issue per day, then the sweep stops').toBeUndefined()
    expect(out.passed).toEqual([{ thread: 'github:#9', reason: 'rearmExhausted' }])
    expect(h.sweep([issue('9', 55)], { ...r.over, day: '2026-11-25', cursor: at(65) }).swept,
      'the bound is per day, so tomorrow the issue moves again').toBe('github:#9')
  })

  it('does not touch a thread with a worker running on it: somebody is working on that issue', () => {
    const h = harness()
    h.openTicket('9')
    const r = rearms()
    const out = h.sweep([issue('9', 40)], r.over)
    expect(out.swept).toBeUndefined()
    expect(out.passed).toEqual([{ thread: 'github:#9', reason: 'liveTicket' }])
    expect(r.spent('github:#9'), 'a running worker spends no re-arm').toBe(0)
    expect(h.launches, 'and no second worker goes onto it').toHaveLength(1)
  })

  it('does not touch an ended ticket whose wake is still ahead of it: the wake lane owns it', () => {
    const h = harness()
    const ticket = h.openTicket('9')
    h.finish(ticket.id)
    const r = rearms()
    const out = h.sweep([issue('9', 40)], { ...r.over, wakePassed: () => false })
    expect(out.swept).toBeUndefined()
    expect(out.passed).toEqual([{ thread: 'github:#9', reason: 'wakePending' }])
    expect(r.spent('github:#9'), 'a scheduled wake spends no re-arm').toBe(0)
  })

  it('leaves a parked worker with a wake ahead of it exactly as it was, and a person’s stop is still terminal', () => {
    const h = harness()
    const parked = h.openTicket('9')
    h.park(parked.id)
    expect(h.sweep([issue('9', 40)], { cursor: at(50), wakePassed: () => false }).passed)
      .toEqual([{ thread: 'github:#9', reason: 'wakePending' }])
    const stopped = h.openTicket('12')
    h.engine.stopTicket(stopped.id, 'the operator said stop', 'operator')
    const r = rearms()
    const out = h.sweep([issue('12', 45)], { ...r.over, cursor: at(50) })
    expect(out.passed).toEqual([{ thread: 'github:#12', reason: 'ticketStopped' }])
    expect(r.spent('github:#12'), 'a withdrawn Mandate is a decision, not idle work').toBe(0)
  })

  it('spends the re-arm counter, not the day’s one ordinary sweep, so a quiet issue keeps its ask', () => {
    const h = harness()
    const ticket = h.openTicket('9')
    h.finish(ticket.id)
    const days = new Map<string, string>()
    const over = { cursor: at(50), cooled: (t: string, day: string) => days.get(t) === day,
      spend: (t: string, day: string) => void days.set(t, day), rearmUsed: () => 0 }
    expect(h.sweep([issue('9', 40), issue('10', 41)], over).swept).toBe('github:#9')
    answer(h, 1)
    expect(h.sweep([issue('10', 42)], { ...over, cursor: at(60) }).swept,
      'the re-arm did not eat issue 10’s one ask of the day').toBe('github:#10')
  })

  // PR #218 promised the pass line shows what the sweep re-armed and printed none, so a re-armed issue read as a never-ticketed one (agent-inbox#1459).
  it('carries the day’s re-arm counts on the pass line as key=value tokens', () => {
    const h = harness()
    const ticket = h.openTicket('9')
    h.finish(ticket.id)
    const r = rearms()
    expect(h.sweep([issue('9', 40)], r.over).swept).toBe('github:#9')
    let seen = answer(h, 1)
    expect(h.sweep([issue('9', 45)], { ...r.over, cursor: at(55) }).swept).toBe('github:#9')
    seen = answer(h, seen)
    const out = h.sweep([issue('9', 50)], { ...r.over, cursor: at(60) })
    expect(out.passed, 'the third pass meets the issue past its bound').toEqual([{ thread: 'github:#9', reason: 'rearmExhausted' }])
    const dir = mkdtempSync(join(tmpdir(), 'pi-sweep-line-'))
    try {
      const rearmsRow = { day: DAY, perIssue: { 'github:#9': r.spent('github:#9') } }
      openLog(dir).line('info', 'sweep.passed', sweepPassFields(out, DAY, rearmsRow))
      expect(readFileSync(join(dir, 'engine.log'), 'utf8'))
        .toMatch(/sweep\.passed day=2026-11-24 skipped=no-eligible-issue passed=1 reasons=\{"rearmExhausted":1\} rearmed=2 rearmExhausted=1/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the sweep read position moves over ground a pass read', () => {
  // A frozen position skips a thread as `liveActivity` for ever, and its parked worker has no lane left (agent-inbox#1482).
  it('advances past a pass that read the board and passed on every candidate', () => {
    expect(sweepReadBoard('no-eligible-issue'), 'it read every candidate on the board').toBe(true)
    expect(sweepReadBoard(undefined), 'a pass that swept read the board too').toBe(true)
  })

  it('keeps the position over a pass that never reached the board', () => {
    expect(sweepReadBoard('no-slots'), 'the pass returned on the slot count').toBe(false)
    expect(sweepReadBoard('eval-busy'), 'the pass returned on the standing eval').toBe(false)
  })
})

describe('periodic judge reevaluation and duplicate-stop immunity', () => {
  it('does not treat a retired duplicate worker on the thread as a withdrawn operator stop', () => {
    const h = harness()
    const first = h.openTicket('9')
    h.finish(first.id)
    h.repo.tickets.save({
      ...first,
      id: 'dup-ticket',
      ended: { at: at(25), by: 'human', outcome: 'stopped', kind: 'operator',
        reason: 'duplicate live ticket on the same thread; the older ticket keeps the job' },
    })
    const th = h.repo.threads.get('github:#9')!
    th.subscriptions = [...th.subscriptions, 'dup-ticket']
    h.repo.threads.save(th)
    const out = h.sweep([issue('9', 40)], { cursor: at(50) })
    expect(out.swept, 'a retired duplicate never locks out the thread as ticketStopped').toBe('github:#9')
    expect(out.passed).toEqual([])
  })

  it('also spares threads with explicit kind=duplicate stops', () => {
    const h = harness()
    const first = h.openTicket('9')
    h.engine.stopTicket(first.id, 'duplicate live ticket on the same thread; the older ticket keeps the job', 'duplicate')
    const out = h.sweep([issue('9', 40)], { cursor: at(50) })
    expect(out.swept).toBe('github:#9')
    expect(out.passed).toEqual([])
  })

  it('re-asks the judge on a blocked open ticket once reevalMs elapses, bypassing repeat suppression', () => {
    let clock = `${DAY}T12:45:00Z`
    const repo = new MemoryRepositories()
    const requests: Candidate[] = []
    const assessor: Assessor = { request: vi.fn((c: Candidate) => void requests.push(c)), release: vi.fn() }
    const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
    const policy: Policy = {
      version: 'v1', paused: false, evalTimeoutMs: 60_000,
      gate: t => t.meta.sweep === true
        ? { admissible: true, strength: 'inferred', basis: { via: 'sweep', observation: { mode: 'auto' } } }
        : t.human ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } } : { admissible: false, reason: 'not human' },
      revalidate: () => true, admitsInferred: rules => rules.length > 0,
    }
    const engine = new Engine({
      repo, scope: { scope: () => ({ listened: true, observed: false }) }, policy: () => policy,
      assessor, executor, outbox: { send: () => {}, status: () => undefined, withdraw: () => {} }, now: () => clock,
    })
    const seen = new Map<string, string>()
    const passOpts = () => ({
      slots: 1, cursor: clock, day: DAY, board: [issue('9', 1)],
      reevalMs: 60 * 60_000,
      lastSweptAt: (t: string) => seen.get(t),
      markSwept: (t: string, when: string) => void seen.set(t, when),
    })
    engine.receive({ id: 'human:#9', source: 'github', threads: [thread('9')], actor: OWNER, human: true, at: at(1),
      text: 'Issue 9: rotate the keys', channel: { source: 'github', thread: '#9', address: { issue: '9' } }, meta: {} } as Trigger)
    engine.evaluateDue()
    engine.decide(requests[0]!.triggers[0]!.id, { kind: 'accept', title: 'Rotate', scope: 'keys', reason: 'ask', evalId: requests[0]!.evalId })
    const ticket = repo.tickets.list()[0]!
    const a = ticket.assignments.at(-1)!
    engine.assignmentStarted(ticket.id, a.id)
    engine.report(ticket.id, { state: 'blocked', summary: 'Waiting on wheel restore', question: 'Is it back?' })
    engine.release(ticket.id, a.id)

    const early = engine.sweepReady(passOpts())
    expect(early.swept).toBeUndefined()
    expect(early.passed).toEqual([{ thread: 'github:#9', reason: 'staffed:said' }])

    clock = `${DAY}T13:46:00Z`
    const first = engine.sweepReady(passOpts())
    engine.evaluateDue()
    expect(first.swept).toBe('github:#9')
    expect(requests).toHaveLength(2)
    expect(requests[1]!.triggers[0]!.meta.reeval).toBe(true)
    engine.decide(requests[1]!.triggers[0]!.id, { kind: 'ignore', reason: 'still blocked', evalId: requests[1]!.evalId })

    clock = `${DAY}T14:47:00Z`
    const second = engine.sweepReady(passOpts())
    engine.evaluateDue()
    expect(second.swept).toBe('github:#9')
    expect(requests).toHaveLength(3)
  })
})
