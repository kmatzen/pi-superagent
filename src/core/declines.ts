/** The answer a refusal owes the ask it refused: a Decision in a store nobody opens is a blank page. */
import { key } from './ids.ts'
import { ruleMatched } from './coverage.ts'
import { reasonText } from './reasons.ts'
import type { Reason } from './reasons.ts'
import type { ChannelRef, Decision, Trigger } from './model.ts'

/** The id carries the ask's words, so a copy says it once and a restated ask is answered on its own (agent-inbox#1530). */
export const declineNoticeId = (threadKey: string, askText: string): string => key('decline', threadKey, askText)

/** Not refusals of an ask: a ticket owns those asks, a refused command answers itself, and an unanswered queue answers nothing. */
const NOT_AN_ASK: ReadonlySet<string> = new Set(['startedTicket', 'acceptedBefore', 'routed', 'forwarded', 'observed',
  'stopUnknown', 'stopNotExplicit', 'noAdmissible', 'policyChanged', 'timeout', 'ownerOnThread'])

/** The accept the Thread's own Ticket overrules: routed, not refused, so it owes no page (agent-inbox#1749 posted it, naming an exited worker). */
export const ownerOnThread = (ticketId: string, workerLive: boolean): Reason => ({
  code: 'ownerOnThread',
  values: {
    ticket: ticketId,
    worker: workerLive ? 'its worker gets this thread\'s messages'
      : 'no worker of it is running, so this ask starts nothing on its own',
  },
})

export const isDecline = (decision: Decision): boolean => decision.kind === 'ignore' && !decision.ticketId
  && !decision.reason.some(reason => NOT_AN_ASK.has(reason.code))

const quote = (text: string): string => text.trim().split('\n').map(line => `> ${line}`).join('\n')

/** The judge's prose goes in a blockquote: past `RUN_ON_WORDS` a bare paragraph renders as one wall on GitHub. */
export function declineText(decision: Decision): string {
  const said = decision.reason.find(reason => reason.code === 'said')?.values?.text
  const reason = (said ?? reasonText(decision.reason)).trim()
  return [
    'Routing decision: **not agent work right now** — the judge refused this ask, so no worker starts on it.',
    '',
    'The answer is recorded here because a Decision kept in the router\'s own store is indistinguishable from no answer.',
    '',
    'Reason given:',
    '',
    quote(reason),
    '',
    `Rule matched: \`${ruleMatched(decision)}\`. Judged ${decision.at} as a ${decision.strength === 'explicit' ? 'person\'s' : 'ready-sweep'} ask.`,
    '',
    'A comment here, or an edit that changes what the ask asks, puts it back to the judge.',
  ].join('\n')
}

/** The refusal's message, by the id that keeps it from going out twice; `null` when it is no refusal or has no page. */
export function declineMessage(decision: Decision, trigger: Trigger | undefined): { id: string; channel: ChannelRef; text: string } | null {
  if (!trigger?.channel || !isDecline(decision)) return null
  return { id: declineNoticeId(decision.threadKey, trigger.text), channel: trigger.channel, text: declineText(decision) }
}
