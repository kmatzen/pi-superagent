import { describe, expect, it } from 'vitest'
import { Engine, MemoryRepositories, UserError, type Candidate, type OutboundMessage, type Policy } from '../src/core/index.ts'
import { SessionAssessor, renderCandidate, renderCandidateFor, type SessionPilot } from '../src/pi/assessor.ts'
import { INFERRED_RULES } from '../src/pi/router.ts'
import type { Trigger } from '../src/core/index.ts'

function fixture(evalTimeoutMs = 60_000, memo?: { get(key: string): string | undefined; set(key: string, reason: string): void }) {
  const repo = new MemoryRepositories()
  const delivered: Array<{ text: string; evalId: string }> = []
  const pilot: SessionPilot = { deliver: (text, meta) => { delivered.push({ text, evalId: meta.evalId }) } }
  let engine!: Engine
  const assessor = new SessionAssessor(() => engine, pilot, memo ? { memo } : {})
  const outbox: OutboundMessage[] = []
  let clock = 0
  const policy: Policy = {
    version: 'v1', paused: false, evalTimeoutMs,
    gate: t => (t.human ? { admissible: true, strength: 'explicit', basis: { via: 'listed' } } : { admissible: false, reason: 'not human' }),
    revalidate: () => true,
    admitsInferred: rules => rules.length > 0,
  }
  engine = new Engine({
    repo,
    scope: { scope: () => ({ listened: true, observed: false }) },
    policy: () => policy,
    assessor,
    executor: { start: () => {}, deliver: () => {}, stop: () => {} },
    outbox: { send: m => { if (!outbox.some(o => o.id === m.id)) outbox.push(m) }, status: id => (outbox.some(o => o.id === id) ? 'pending' : undefined), withdraw: () => {} },
    now: () => new Date(Date.UTC(2026, 10, 5, 0, 0, clock)).toISOString(),
  })
  const ask = (text = 'merge the green build tonight', id = 'github:#1:abc'): Trigger => {
    const t: Trigger = {
      id, source: 'github', threads: [{ source: 'github', id: '#1' }],
      actor: { source: 'github', id: 'octocat' }, human: true, at: '2026-11-05T09:00:00Z', text,
      channel: { source: 'github', thread: '#1', address: { issue: '1' } }, meta: {},
    }
    engine.receive(t)
    engine.evaluateDue()
    return t
  }
  const tick = (seconds: number) => { clock += seconds; engine.evaluateDue() }
  return { repo, engine, assessor, delivered, outbox, ask, tick }
}

describe('SessionAssessor', () => {
  it('delivers the candidate to the session, once per eval', () => {
    const f = fixture()
    f.ask()
    expect(f.delivered).toHaveLength(1)
    expect(f.delivered[0]!.text).toContain('merge the green build tonight')
    expect(f.delivered[0]!.text).toContain('ticket_decide')
    f.engine.evaluateDue()
    expect(f.delivered).toHaveLength(1)
  })

  it('an accept from the session becomes a ticket, and the acknowledgement reaches the thread', () => {
    const f = fixture()
    f.ask()
    const evalId = f.delivered[0]!.evalId
    f.assessor.decide(evalId, { kind: 'accept', title: 'Ship tonight', scope: 'the green build', reason: 'the operator asked', acknowledgement: 'on it, tonight' })
    expect(f.repo.tickets.open()).toHaveLength(1)
    expect(f.outbox.map(o => o.text)).toContain('on it, tonight')
    expect(f.assessor.waiting()).toHaveLength(0)
  })

  it('an ignore is a decision, not a hang: no ticket, the ask is told, nothing waiting', () => {
    const f = fixture()
    f.ask('saw the screenshot, funny')
    f.assessor.decide(f.delivered[0]!.evalId, { kind: 'ignore', reason: 'chatter, no request' })
    expect(f.repo.tickets.open()).toHaveLength(0)
    // The refusal is said on the page the ask was written on: silence read as no answer (agent-inbox#1530).
    expect(f.outbox.map(o => o.kind)).toEqual(['notice'])
    expect(f.outbox[0]!.text).toContain('not agent work right now')
    expect(f.assessor.waiting()).toHaveLength(0)
  })

  it('a timed-out eval is asked again, and a late answer to the copy it replaced decides the card', () => {
    // The re-ask is the same card, so the late answer is the answer to it: refusing it is what made a re-filed card
    // undecidable, every answer losing the race to the next copy (kmatzen/pi-superagent#257).
    const f = fixture(30_000)
    f.ask()
    const dead = f.delivered[0]!.evalId
    f.tick(60)
    // REQUEUES: a busy assessor does not lose the request, so a fresh eval is delivered.
    expect(f.delivered.map(d => d.evalId)).toHaveLength(2)
    expect(f.assessor.waiting().map(w => w.evalId)).toEqual([f.delivered[1]!.evalId])
    f.assessor.decide(dead, { kind: 'accept', title: 'Late', scope: 's', reason: 'r', acknowledgement: 'on it' })
    expect(f.repo.tickets.open().map(t => t.title), 'the card is decided, on the eval that stands').toEqual(['Late'])
    expect(f.repo.decisions.byThread('github:#1').at(-1)!.evalId).toBe(f.delivered[1]!.evalId)
    expect(f.assessor.waiting()).toHaveLength(0)
    // Two more expiries and the engine records it unavailable: the panel must show nobody waiting.
    f.tick(60)
    f.tick(60)
    expect(f.assessor.waiting()).toHaveLength(0)
  })

  it('a late answer to a copy is spent: the card it decided is not decided twice', () => {
    const f = fixture(30_000)
    f.ask()
    const dead = f.delivered[0]!.evalId
    f.tick(60)
    f.assessor.decide(dead, { kind: 'accept', title: 'Late', scope: 's', reason: 'r', acknowledgement: 'on it' })
    expect(f.repo.tickets.open()).toHaveLength(1)
    // The copy the late answer decided is finished, and its own id was answered: a second verdict is refused.
    expect(() => f.assessor.decide(dead, { kind: 'ignore', reason: 'chatter' })).toThrow('has finished or a later eval replaced it')
    expect(() => f.assessor.decide(f.delivered[1]!.evalId, { kind: 'accept', title: 'Twice', scope: 's', reason: 'r' }))
      .toThrow('has finished or a later eval replaced it')
    expect(f.repo.tickets.open().map(t => t.title)).toEqual(['Late'])
  })

  it('a late answer naming a card the Thread now judges beside a new ask keeps today\'s refusal', () => {
    // A copy is the same words from the same actor; a new ask on the Thread is not, and the person must decide the
    // trigger's current eval. This is the refusal the fix must not widen (#257).
    const f = fixture(30_000)
    f.ask('the disk on the box is nearly full, pause launches')
    const dead = f.delivered[0]!.evalId
    f.tick(60)
    f.ask('the release build is green, land it', 'github:#1:def')
    f.tick(60)
    expect(f.delivered, 'the eval that stands judges the new ask with the card').toHaveLength(3)
    expect(() => f.assessor.decide(dead, { kind: 'ignore', reason: 'chatter' })).toThrow('has finished or a later eval replaced it')
    expect(f.repo.decisions.byThread('github:#1')).toEqual([])
  })

  it('an answer the engine refuses still frees the slot: a refused verdict is not a permanent jam', () => {
    // The one in-flight slot is the assessor's whole capacity. Left held by a refusal — a replaced eval, an
    // inferred accept on unnamed rules — every later candidate queues behind it forever (#1281).
    const delivered: string[] = []
    const engine = { decide: () => { throw new UserError('notExplicit') }, candidateDelivered: () => {} }
    const assessor = new SessionAssessor(() => engine as never, { deliver: (_t, m) => { delivered.push(m.evalId) } })
    const candidate = (id: string): Candidate => ({
      evalId: id, policyVersion: 'v1', strength: 'explicit', thread: { key: `github:#${id}` },
      triggers: [{ id: `github:#${id}:abc`, source: 'github', threads: [{ source: 'github', id: `#${id}` }],
        actor: { source: 'github', id: 'octocat' }, human: true, at: '2026-11-05T09:00:00Z', text: 'work',
        channel: { source: 'github', thread: `#${id}`, address: { issue: id } }, meta: {} }], tickets: [],
    }) as never
    assessor.request(candidate('e1'))
    assessor.request(candidate('e2'))
    expect(delivered).toEqual(['e1'])
    expect(() => assessor.decide('e1', { kind: 'accept', title: 't', scope: 's', reason: 'r' })).toThrow(/explicit requests/)
    expect(delivered, 'the next ask goes out on the freed slot').toEqual(['e1', 'e2'])
    expect(assessor.inFlightEval).toBe('e2')
  })

  it('a delivery that throws frees the slot, says so, and does not cascade', () => {
    const stuck: Array<{ where: string; eval: string }> = []
    const assessor = new SessionAssessor(() => ({ candidateDelivered: () => {} }) as never,
      { deliver: () => { throw new Error('no session') } },
      { onStuck: (where, evalId) => { stuck.push({ where, eval: evalId }) } })
    const candidate = (id: string): Candidate => ({ evalId: id, policyVersion: 'v1', strength: 'explicit',
      thread: { key: `github:#${id}` }, triggers: [{ id: id, actor: { source: 'github', id: 'octocat' }, human: true,
        at: '2026-11-05T09:00:00Z', text: 'work', meta: {} }], tickets: [] }) as never
    assessor.request(candidate('e1'))
    expect(stuck).toEqual([{ where: 'deliver', eval: 'e1' }])
    expect(assessor.inFlightEval, 'the queue is free for the next ask').toBeNull()
    assessor.request(candidate('e2'))
    expect(stuck, 'the second ask is tried too, and reported on its own').toHaveLength(2)
  })

  it('waiting() names the eval the panel should put in front of a person', () => {
    const f = fixture()
    f.ask()
    expect(f.assessor.waiting()).toEqual([{ evalId: f.delivered[0]!.evalId, triggers: 1, thread: 'github:#1' }])
  })

  it('one question at a time: a burst of candidates does not steer every message into one turn', () => {
    const f = fixture()
    f.ask()
    for (const n of ['2', '3']) {
      f.engine.receive({
        id: `github:#${n}:abc`, source: 'github', threads: [{ source: 'github', id: `#${n}` }],
        actor: { source: 'github', id: 'octocat' }, human: true, at: '2026-11-05T09:00:00Z', text: `work ${n}`,
        channel: { source: 'github', thread: `#${n}`, address: { issue: n } }, meta: {},
      } as never)
    }
    f.engine.evaluateDue()
    expect(f.delivered).toHaveLength(1)
    expect(f.assessor.waiting()).toHaveLength(3)
    f.assessor.decide(f.delivered[0]!.evalId, { kind: 'ignore', reason: 'queued' })
    expect(f.delivered).toHaveLength(2)
    f.assessor.decide(f.delivered[1]!.evalId, { kind: 'ignore', reason: 'queued' })
    expect(f.delivered).toHaveLength(3)
  })

  it('the prompt shows the asker, the thread, and the tickets it must not duplicate', () => {
    const candidate = {
      evalId: 'e1', key: 'github:#2', id: '#2', strength: 'explicit', policyVersion: 'v1',
      thread: { key: 'github:#2' } as never,
      triggers: [{ id: 't1', actor: { source: 'github', id: 'ci-bot' }, human: false, at: '2026-11-05T09:00:00Z', text: 'build red' } as never],
      tickets: [{ id: 'TK1', title: 'Fix the build', ended: undefined } as never],
    } as unknown as Candidate
    const text = renderCandidate(candidate)
    expect(text).toContain('ci-bot (not human)')
    expect(text).toContain('github:#2')
    expect(text).toContain('Fix the build (open)')
  })

  it('a bare artifact reaches the judge as the request itself, not as chatter', () => {
    const candidate = {
      evalId: 'e1', key: 'github:#191', id: '#191', strength: 'explicit', policyVersion: 'v1',
      thread: { key: 'github:#191' } as never,
      triggers: [{
        id: 't1', actor: { source: 'github', id: 'octocat' }, human: true, at: '2026-11-07T01:09:00Z',
        text: 'https://example.sentry.io/issues/7829822666/?project=4511909839699968',
      } as never],
      tickets: [],
    } as unknown as Candidate
    const text = renderCandidateFor('o/r')(candidate)
    expect(text, 'an alert link is the ask; the judge must not file it as chatter')
      .toMatch(/An artifact on its own[\s\S]*IS the request/)
    expect(text, 'an inferred accept needs named rules, or the policy refuses it')
      .toContain('artifact-implies-request')
  })

  it('a thread that is only a link the judge cannot read is a gap to report, not a subject to invent', () => {
    const candidate = {
      evalId: 'e2', key: 'github:#1390', id: '#1390', strength: 'explicit', policyVersion: 'v1',
      thread: { key: 'github:#1390' } as never,
      triggers: [{
        id: 't1', actor: { source: 'github', id: 'matzen' }, human: true, at: '2026-12-03T18:04:00Z',
        text: 'https://workspace.slack.com/archives/D05JU0AS4GM/p1796320926289549',
      } as never],
      tickets: [],
    } as unknown as Candidate
    const text = renderCandidateFor('o/r')(candidate)
    expect(text, 'a bare link carries no ask: the judge names the gap instead of guessing a subject')
      .toMatch(/link whose text never came with it[\s\S]*unavailable[\s\S]*never title a ticket after a subject you guessed/)
    expect(text, 'a sentry link is still a real ask, so the artifact rule has to survive this one')
      .toMatch(/An artifact on its own[\s\S]*IS the request/)
    // Both clauses above name a bare login-gated alert link, so the prompt has to say which one wins.
    expect(text, 'reachability, not the link host, decides which of the two rules applies')
      .toMatch(/Which rule applies is reachability[\s\S]*the artifact rule stands[\s\S]*cannot open its page/)
  })

  it('the prompt\u2019s rule vocabulary is exactly the registry the gate reads (agent-inbox#2137)', () => {
    const candidate = {
      evalId: 'e1', key: 'github:#7', id: '#7', strength: 'inferred', policyVersion: 'v2',
      thread: { key: 'github:#7' } as never,
      triggers: [{
        id: 't1', actor: { source: 'github', id: 'router' }, human: false, at: '2026-11-05T12:00:00Z',
        text: 'the ready sweep asks for a free slot', meta: { sweep: true },
      } as never],
      tickets: [],
    } as unknown as Candidate
    const ids = INFERRED_RULES.filter(r => r.enabled).map(r => r.id)
    for (const prompt of [renderCandidate(candidate), renderCandidateFor('o/r')(candidate)]) {
      const listed = /Admissible rule ids: (\S.*)\./.exec(prompt)
      expect(listed, 'the prompt enumerates the ids a rules list may name').not.toBeNull()
      expect(listed![1]!.split(', '), 'prompt and gate read one list: the rendered ids are INFERRED_RULES\u2019 ids')
        .toEqual(ids)
    }
  })
})

describe('the assessor memo', () => {
  it('a candidate whose trigger set was answered ignore is answered on the spot, with no judge turn', async () => {
    const kv = new Map<string, string>()
    const memo = { get: (k: string) => kv.get(k), set: (k: string, v: string) => { kv.set(k, v) } }
    const delivered: string[] = []
    const calls: Array<{ what: string; args: unknown[] }> = []
    const fake = { candidateDelivered: (...a: unknown[]) => calls.push({ what: 'delivered', args: a }),
                   decide: (...a: unknown[]) => calls.push({ what: 'decide', args: a }) }
    const assessor = new SessionAssessor(() => fake as never, { deliver: (_t, meta) => { delivered.push(meta.evalId) } }, { memo })
    const trigger: Trigger = { id: 'github:#1:abc', source: 'github', threads: [{ source: 'github', id: '#1' }],
      actor: { source: 'github', id: 'octocat' }, human: true, at: '2026-11-05T09:00:00Z', text: 'get green', channel: { source: 'github', thread: '#1', address: { issue: '1' } }, meta: {} }
    const candidate = { evalId: 'e1', policyVersion: 'v1', strength: 'explicit', basis: { via: 'listed' }, triggers: [trigger], tickets: [] } as never
    memo.set('github:#1:abc|explicit', 'the open ticket owns this')
    assessor.request(candidate)
    expect(delivered, 'the judge is not asked a second time').toEqual([])
    expect(calls.map(c => c.what), 'the engine is told, outside this command').toEqual(['delivered'])
    await new Promise(resolve => setImmediate(resolve))
    expect(calls.map(c => c.what), 'then answered with the recorded ignore').toEqual(['delivered', 'decide'])
    expect(calls[1]!.args[1]).toMatchObject({ kind: 'ignore', reason: 'the open ticket owns this', evalId: 'e1' })
    expect(assessor.waiting(), 'nothing is pending on the judge').toEqual([])
  })
})
