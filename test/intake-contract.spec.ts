import { describe, expect, it } from 'vitest'
import { contractGates, contractGateProblems, gateReceipts, missingGateReceipts } from '../src/pi/intake-contract.ts'
import { mergeSurfaceProblems, type PullEvidence } from '../src/pi/merge-evidence.ts'

const GATES = ['evidence_reproduced', 'scope_confirmed', 'close_owner', 'ticket_closed_no_evidence', 'upstream_closed']

/** A ticket body as a filer files it: the mandate first, the contract block naming the gates a merge owes. */
const ticket = (gates: string[] = GATES): string => '## Fix the stage redirect\n\nMandate text.\n\n'
  + '```agent-inbox:intake-contract:v1\n'
  + JSON.stringify({ kind: 'agent-inbox:intake-contract:v1', module: 'github-mirror', source: 'o/r#7', gates,
    receipts_required: true, receipt_fields: ['gate', 'command', 'output'] }, null, 2)
  + '\n```\n'

const pr = (body: string): PullEvidence => ({
  repo: 'o/r', number: 12, headSha: 'c0ffee1234567890', checksSha: 'c0ffee1234567890', merged: false,
  draft: false, mergeable: true, mergeState: 'clean', ci: 'success', autoMergeArmed: true,
  body: 'Fix the stage redirect.\n\nTest: npm test -> 908 pass, 0 fail\n\n' + body + '\n',
})
const read = (e: PullEvidence) => async () => e
const receipt = (gate: string): string => `Gate receipt: ${gate} | uv run pytest tests/test_redirect.py -q -> 4 passed in 1.9s`

describe('the intake contract a filer writes and the merge judge reads', () => {
  it('reads the gate ids out of the fenced block, and none from a body that has no block', () => {
    expect(contractGates(ticket())).toEqual(GATES)
    expect(contractGates('## Mandate\n\nNo contract here.\n')).toEqual([])
    expect(contractGates('```agent-inbox:intake-contract:v1\n{not json\n```'), 'a block that will not parse names no gate, and refuses nothing').toEqual([])
    expect(contractGates(ticket([...GATES, 'evidence_reproduced'])), 'a repeated id is one gate').toEqual(GATES)
  })

  it('takes a receipt apart into the gate, the command, and the last line it printed', () => {
    expect(gateReceipts(receipt('evidence_reproduced')).get('evidence_reproduced'))
      .toEqual({ gate: 'evidence_reproduced', command: 'uv run pytest tests/test_redirect.py -q', output: '4 passed in 1.9s' })
    expect(gateReceipts('- Gate receipt: scope_confirmed | git remote -v -> origin https://github.com/o/r.git')
      .get('scope_confirmed')!.output).toBe('origin https://github.com/o/r.git')
    expect(gateReceipts(receipt('close_owner').replace(' -> 4 passed in 1.9s', '')).get('close_owner')!.output,
      'a command with no output pasted is a run claimed, not a run shown').toBeUndefined()
  })

  it('names every gate whose receipt omits the command or its last output line', () => {
    expect(missingGateReceipts(['evidence_reproduced'], receipt('evidence_reproduced'))).toEqual([])
    expect(missingGateReceipts(['evidence_reproduced'], '').map(m => m.gate)).toEqual(['evidence_reproduced'])
    expect(missingGateReceipts(['close_owner'], receipt('close_owner').replace(' -> 4 passed in 1.9s', ''))[0]!.why)
      .toMatch(/names a command and no output[\s\S]*last output line/)
  })

  it('refuses a completion whose receipts omit a gate the ticket names, for the gate it omitted', async () => {
    const partial = GATES.filter(g => g !== 'evidence_reproduced').map(receipt).join('\n')
    const problems = await mergeSurfaceProblems(['https://github.com/o/r/pull/12'], read(pr(partial)), GATES)
    expect(problems, 'a receipt set missing evidence_reproduced is not an admissible merge').toHaveLength(1)
    expect(problems[0]!.missing.join(' ')).toMatch(/no receipt for: `evidence_reproduced`/)
    expect(problems[0]!.missing.join(' '), 'the worker is told the shape that would pass').toMatch(/Gate receipt: <gate> \| <command> -> <last output line>/)
    for (const gate of GATES.filter(g => g !== 'evidence_reproduced')) {
      expect(problems[0]!.missing.join(' ')).not.toContain(`\`${gate}\``)
    }
  })

  it('admits the completion whose receipts each quote a command and its last output line', async () => {
    const complete = GATES.map(receipt).join('\n')
    expect(await mergeSurfaceProblems(['https://github.com/o/r/pull/12'], read(pr(complete)), GATES)).toEqual([])
  })

  it('says nothing about a ticket that names no gates, so an ordinary ticket keeps its ordinary floor', async () => {
    expect(await mergeSurfaceProblems(['https://github.com/o/r/pull/12'], read(pr('')), [])).toEqual([])
    expect(await contractGateProblems([], ['https://github.com/o/r/pull/12'], read(pr('')))).toEqual([])
  })

  it('counts a gate receipt on any link the report names, because one ticket often lands on two', async () => {
    const onFiler = GATES.slice(0, 3).map(receipt).join('\n')
    const onJudge = GATES.slice(3).map(receipt).join('\n')
    const links = ['https://github.com/o/r/pull/12', 'https://github.com/o/r/pull/13']
    const readOne = async (repo: string, number: number) => ({ repo, number, body: number === 12 ? onFiler : onJudge })
    expect(await contractGateProblems(GATES, links, readOne), 'the ticket sees one set of receipts over both links').toEqual([])
    expect(await contractGateProblems(GATES, [links[0]!], readOne)).toEqual(['ticket_closed_no_evidence', 'upstream_closed'])
  })

  it('refuses the report gate on the ticket body it read, in the words a worker can act on', async () => {
    const missing = await contractGateProblems(contractGates(ticket()), ['https://github.com/o/r/pull/12'],
      async () => ({ body: 'Fix it.\n\nTest: npm test -> 908 pass\n' }))
    expect(missing).toEqual(GATES)
  })
})
