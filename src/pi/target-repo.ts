/** The target repo a ticket DECLARES (agent-inbox#1929): print it only if declared, else UNDECLARED. Labels name a target here, never admit a ticket to the queue — intake stays label-blind (docs/design-triage-not-labels.md). */

export type DeclaredBy = 'repo-label' | 'body-field' | 'label-description'

export interface TargetRepo {
  repo?: string;
  by?: DeclaredBy;
  labels: string[];
  /** A declaration naming a path, not a repository: reported for a person to fix, never used as a target. */
  rejected?: string;
}

export interface DeclaredInput {
  labels?: readonly string[];
  /** The issue listing carries each label's description, so a board convention costs no second read. */
  labelDescriptions?: Readonly<Record<string, string>>;
  texts?: readonly (string | undefined)[];
}

const SHAPE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})\/[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/
// `docs/decisions.md` matches SHAPE, and #1917 cited paths exactly like it: a trailing extension is a path.
const IS_A_PATH = /\.[a-z]{1,5}$/i

export const isRepoName = (value: string): boolean => SHAPE.test(value) && !IS_A_PATH.test(value)

export const repoFromLabel = (labels: readonly string[]): string | undefined => {
  for (const label of labels) {
    const m = /^\s*repo\s*[:=]\s*(\S+)\s*$/i.exec(label)
    const repo = m?.[1]?.replace(/[`*_]+/g, '')
    if (repo && isRepoName(repo)) return repo
  }
  return undefined
}

export const repoFromLabelDescription = (labels: readonly string[],
  descriptions: Readonly<Record<string, string>>): string | undefined => {
  for (const label of labels) {
    const m = descriptions[label] ? /work lives in\s+([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)/i.exec(descriptions[label]!) : null
    if (m && isRepoName(m[1]!)) return m[1]
  }
  return undefined
}

const DECLARATION = /^\s*(?:[-*+>]\s*)?(?:#{1,6}\s*)?(?:\*\*|__)?\s*(?:(?:target|code|work|home|destination)\s+)?(?:repo|repository)\s*(?:\*\*|__)?\s*[:=]\s*(?:\*\*|__)?\s*(\S.*)$/i

const declarationValue = (raw: string): string => {
  const link = /^\[\s*([^\]]+?)\s*\]\([^)]*\)/.exec(raw.trim())
  const bare = (link ? link[1]! : raw.trim()).replace(/^[`*_]+/, '')
  const url = /^https?:\/\/[^\s]*github\.com\/(.+)$/i.exec(bare)
  return ((url ? url[1]! : bare).split(/[\s,;:)\]]+/)[0] ?? '').replace(/[`*_.;,)\]]+$/g, '').replace(/^\/+/, '')
}

export const declaredValueIn = (text: string | undefined): string | undefined => {
  if (!text) return undefined
  // Stripping fences first is what stops a ticket that QUOTES the fleet's `repo=…` line from declaring that repo.
  const lines = text.replace(/^```[\s\S]*?^```[ \t]*$/gmi, '').split(/\r?\n/)
  for (const line of lines) {
    const m = DECLARATION.exec(line)
    if (m) return declarationValue(m[1]!)
  }
  return undefined
}

export const repoFromText = (text: string | undefined): string | undefined => {
  const value = declaredValueIn(text)
  return value && isRepoName(value) ? value : undefined
}

export function declaredTargetRepo(input: DeclaredInput): TargetRepo {
  const labels = [...(input.labels ?? [])]
  const text = (input.texts ?? []).filter((t): t is string => !!t).join('\n')
  const descriptions = input.labelDescriptions ?? {}
  const repo = repoFromLabel(labels) ?? repoFromText(text) ?? repoFromLabelDescription(labels, descriptions)
  const by: DeclaredBy | undefined = repoFromLabel(labels) ? 'repo-label'
    : repoFromText(text) ? 'body-field'
      : repoFromLabelDescription(labels, descriptions) ? 'label-description' : undefined
  if (repo && by) return { repo, by, labels }
  const rejected = declaredValueIn(text)
  return { labels, ...(rejected ? { rejected } : {}) }
}

export const targetRepoLine = (target: TargetRepo): string =>
  target.repo ? `repo=${target.repo}` : `repo=UNDECLARED labels=[${target.labels.join(',')}]`

export const targetRepoBrief = (target: TargetRepo, board?: string): string => {
  if (target.repo) return [
    `Target repo: ${target.repo} — declared on this ticket${target.by === 'repo-label' ? ' by its `repo:` label'
      : target.by === 'label-description' ? " by a label's description" : ' in its own text'}.`,
    `Clone it into your workspace and work there: \`git clone https://github.com/${target.repo}.git\`. Do not search`,
    'the box for the repository, and do not open the change against any other tree; the ticket declared this one.',
  ].join('\n')
  return [
    `Target repo: UNDECLARED — this ticket declares no target repository. GitHub's labels on it are: ${target.labels.join(', ') || 'none'}.`,
    `The issues board${board ? ` ${board}` : ''} is NOT the answer: it carries asks, not the tree this ticket changes.`,
    'Resolve the repository from the ticket\'s own words, name it in your report, and when the words name none, report',
    'blocked naming what you need. To declare it for the next run, add a `Target repo: <owner>/<name>` line to the',
    'issue body, or a `repo:<owner>/<name>` label; the preflight reads both, and a worker starts in the right tree.',
  ].join('\n')
}
