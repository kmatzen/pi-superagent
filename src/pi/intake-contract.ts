/** A merge carries a receipt for every gate id the ticket's `agent-inbox:intake-contract:v1` block names (agent-inbox#1989). */
import { parsePull } from './pulls.ts'

/** The arrow is what makes a receipt evidence: its right half cannot be written before the command ran. */
const ARROW = /\s->\s/
const CONTRACT_BLOCK = /^```agent-inbox:intake-contract:v1[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/m
const GATE_RECEIPT = /^[ \t>*-]*gate[ \t]+receipt[ \t]*:[ \t]*([a-z][a-z0-9_]{2,})[ \t]*[:|][ \t]*(\S[^\n]*?)[ \t]*$/img

export interface GateReceipt {
  gate: string
  command: string
  output?: string
}

export function contractGates(issueBody: string): string[] {
  const raw = issueBody.match(CONTRACT_BLOCK)?.[1]
  if (!raw) return []
  try {
    const gates = (JSON.parse(raw) as { gates?: unknown }).gates
    return Array.isArray(gates) ? [...new Set(gates.filter((g): g is string => typeof g === 'string' && g.length > 0))] : []
  } catch {
    return []
  }
}

export function gateReceipts(body: string): Map<string, GateReceipt> {
  const found = new Map<string, GateReceipt>()
  for (const match of body.matchAll(GATE_RECEIPT)) {
    const parts = (match[2] ?? '').split(ARROW)
    const command = (parts[0] ?? '').trim()
    const output = parts.slice(1).join(' -> ').trim()
    found.set(match[1]!, { gate: match[1]!, command, ...(output ? { output } : {}) })
  }
  return found
}

export function missingGateReceipts(gates: readonly string[], body: string): { gate: string; why: string }[] {
  const receipts = gateReceipts(body)
  const missing: { gate: string; why: string }[] = []
  for (const gate of gates) {
    const receipt = receipts.get(gate)
    if (!receipt) missing.push({ gate, why: `no \`Gate receipt: ${gate} | <command> -> <last output line>\` line on it` })
    else if (!receipt.command) missing.push({ gate, why: 'its receipt names the gate and no command' })
    else if (!receipt.output) missing.push({ gate, why: `its receipt \`${receipt.command}\` names a command and no output — paste that command's last output line after \`->\`` })
  }
  return missing
}

const gateReceiptsFor = (body: string, gates: readonly string[]): GateReceipt[] => {
  const receipts = gateReceipts(body)
  return gates.map(gate => receipts.get(gate)).filter((r): r is GateReceipt => Boolean(r?.output))
}

/** One ticket's receipts may sit on different links it names, so coverage is checked over their union. */
export async function contractGateProblems(gates: readonly string[], pullRequests: readonly string[],
  read: (repo: string, number: number) => Promise<{ body: string } | undefined>): Promise<string[]> {
  if (!gates.length) return []
  const bodies: string[] = []
  for (const url of pullRequests) {
    const ref = parsePull(url)
    if (!ref) continue
    const evidence = await read(ref.repo, ref.number).catch(() => undefined)
    if (evidence?.body) bodies.push(evidence.body)
  }
  const covered = new Set(gateReceiptsFor(bodies.join('\n\n'), gates).map(r => r.gate))
  return gates.filter(gate => !covered.has(gate))
}
