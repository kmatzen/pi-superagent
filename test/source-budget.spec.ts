import { describe, expect, it } from 'vitest'
import { sweepRank, type SweepCandidate, type SweepPass } from '../src/core/intake.ts'

// The label gate did two jobs: it stopped a board flood, and it said who was allowed to ask. Removing it leaves
// the first job undone, and a source budget is the replacement: a bound on the *queue*, keyed by the login that
// authored the thread, so an automation account that opens forty issues cannot spend forty worker launches.
// The bound never deletes a thread from the board — the judge still sees it, and a person's ask is still an ask.
const at = (minute: number) => `2026-11-24T12:${String(minute).padStart(2, '0')}:00Z`

const from = (id: string, login: string, minute: number): SweepCandidate => ({
  thread: { source: 'github', id: `#${id}` }, updatedAt: at(minute), revision: `rev-${id}`,
  actor: { source: 'github', id: login }, text: `Issue ${id}`,
  channel: { source: 'github', thread: `#${id}`, address: { issue: id } }, meta: {},
})

describe('a source budget is a bound on the queue, not a door on the board', () => {
  const flood = [from('1', 'dep-bot', 1), from('2', 'dep-bot', 2), from('3', 'octocat', 3)]

  it('demotes the flooded source behind every in-budget thread, oldest first inside each group', () => {
    const rank = sweepRank(flood, login => login === 'dep-bot')
    expect(rank.map(c => c.thread.id), 'the person first, then the bot by age').toEqual(['#3', '#1', '#2'])
  })

  it('leaves the board order alone while the source is in budget: age is the only rank', () => {
    expect(sweepRank(flood).map(c => c.thread.id)).toEqual(['#1', '#2', '#3'])
    expect(sweepRank(flood, () => false).map(c => c.thread.id)).toEqual(['#1', '#2', '#3'])
    expect(sweepRank(flood, () => true).map(c => c.thread.id), 'a bound spent on everyone keeps board order')
      .toEqual(['#1', '#2', '#3'])
  })

  it('says the budget, not a verdict, when the pass spends its slot elsewhere', () => {
    const spent = new Set(['dep-bot'])
    const out: { thread: string, reason: string }[] = []
    const pass: SweepPass = {
      slots: 1, cursor: at(0), day: '2026-11-24', cooled: () => false, spend: () => {}, board: flood,
      overBudget: login => spent.has(login),
    }
    const swept = sweepRank(pass.board, pass.overBudget)[0]!
    expect(swept.thread.id, 'the slot goes to the thread the budget leaves standing').toBe('#3')
    for (const candidate of sweepRank(pass.board, pass.overBudget).slice(1)) {
      if (pass.overBudget?.(candidate.actor.id)) out.push({ thread: candidate.thread.id, reason: 'sourceBudgetSpent' })
    }
    expect(out, 'the flooded threads are named, counted, and still on the board')
      .toEqual([{ thread: '#1', reason: 'sourceBudgetSpent' }, { thread: '#2', reason: 'sourceBudgetSpent' }])
    expect(pass.board).toHaveLength(3)
  })
})
