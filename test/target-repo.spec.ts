import { describe, expect, it } from 'vitest'
import { declaredTargetRepo, isRepoName, repoFromLabel, repoFromLabelDescription, repoFromText, targetRepoBrief, targetRepoLine } from '../src/pi/target-repo.ts'

// agent-inbox#1929 pinned: the preflight prints the declared repository, or UNDECLARED beside the labels it saw — never an invented third.
const BOARD = 'acme/inbox'

describe('the carriers a ticket may declare its target repository in', () => {
  it('reads a `repo:<owner>/<name>` label, the per-ask spelling', () => {
    expect(repoFromLabel(['bug', 'repo:acme/video-lab'])).toBe('acme/video-lab')
    expect(repoFromLabel(['Repo = ACME/Video-Lab'])).toBe('ACME/Video-Lab')
    expect(repoFromLabel(['priority', 'video-lab'])).toBeUndefined()
  })

  it('reads a `Target repo:` line out of the ticket body, in the shapes a person actually writes', () => {
    for (const body of [
      'Target repo: acme/video-lab\n\nThe optimizer admits a cell twice.',
      '**Target repo:** acme/video-lab',
      '- repo: acme/video-lab',
      'Repo: acme/video-lab',
      '> Repository: acme/video-lab',
      'repo=acme/video-lab',
      '---\nrepo: acme/video-lab\n---\n\nThe ask.',
      'Target repo: `acme/video-lab`',
      'Target repo: [acme/video-lab](https://github.com/acme/video-lab)',
      'Target repo: https://github.com/acme/video-lab',
      'Target repo: acme/video-lab.',
    ]) expect(repoFromText(body), body.split('\n')[0]).toBe('acme/video-lab')
  })

  it('reads the board\'s standing convention off a label description, spelled once for every ticket', () => {
    const descriptions = { 'video-lab': 'Work lives in acme/video-lab', bug: 'Something isn\'t working' }
    expect(repoFromLabelDescription(['bug', 'video-lab'], descriptions)).toBe('acme/video-lab')
    expect(repoFromLabelDescription(['infra'], { infra: 'Work lives in acme_org/fleet-infra' })).toBe('acme_org/fleet-infra')
    expect(repoFromLabelDescription(['bug'], descriptions)).toBeUndefined()
    expect(repoFromLabelDescription(['video-lab'], {})).toBeUndefined()
  })

  it('prefers the ticket\'s own words over a label description, and the explicit label over both', () => {
    const descriptions = { 'video-lab': 'Work lives in acme/from-description' }
    const body = 'Target repo: acme/from-body\n\nThe ask.'
    expect(declaredTargetRepo({ labels: ['video-lab'], labelDescriptions: descriptions, texts: [body] }).repo)
      .toBe('acme/from-body')
    expect(declaredTargetRepo({ labels: ['repo:acme/from-label', 'video-lab'], labelDescriptions: descriptions, texts: [body] }))
      .toMatchObject({ repo: 'acme/from-label', by: 'repo-label' })
    expect(declaredTargetRepo({ labels: ['video-lab'], labelDescriptions: descriptions }).by).toBe('label-description')
  })
})

describe('what does NOT declare a repository', () => {
  it('refuses prose that cites a repository as evidence, which is the guess that cost the run', () => {
    const body = 'I resolved the real target from the citations: acme/video-lab is where the scripts live.\n'
      + 'Files: docs/decisions.md, scripts/epoch-triggers.py'
    expect(repoFromText(body)).toBeUndefined()
    expect(declaredTargetRepo({ labels: ['bug'], texts: [body] })).toEqual({ labels: ['bug'] })
  })

  it('refuses a path, a placeholder and a code-fenced quote of the fleet\'s own output', () => {
    expect(repoFromText('Target repo: scripts/deploy.sh')).toBeUndefined()
    expect(repoFromText('Target repo: <owner>/<name>')).toBeUndefined()
    expect(repoFromText('the fleet reports\n\n```\nrepo=acme/inbox\n```\n\nand that is the defect')).toBeUndefined()
    expect(isRepoName('a/b/c')).toBe(false)
    expect(isRepoName('acme/tool.py')).toBe(false)
  })

  it('names the value it refused, so a person can fix the line rather than guess why nothing was declared', () => {
    expect(declaredTargetRepo({ labels: [], texts: ['Target repo: scripts/deploy.sh'] })).toMatchObject({ rejected: 'scripts/deploy.sh' })
  })
})

describe('the line the preflight prints', () => {
  it('prints the declared repository, as the ticket spells it', () => {
    const target = declaredTargetRepo({ labels: ['repo:ACME/Video-Lab'], texts: [] })
    expect(targetRepoLine(target)).toBe('repo=ACME/Video-Lab')
  })

  it('prints UNDECLARED with the labels it saw, and never the issues board', () => {
    const target = declaredTargetRepo({ labels: ['agent-ready', 'enhancement'], texts: ['fix the janitor sweep'] })
    expect(targetRepoLine(target)).toBe('repo=UNDECLARED labels=[agent-ready,enhancement]')
    expect(targetRepoLine(target)).not.toContain(BOARD)
  })

  it('says an empty label set as empty, not as a missing read', () => {
    expect(targetRepoLine(declaredTargetRepo({ labels: [], texts: [] }))).toBe('repo=UNDECLARED labels=[]')
  })
})

describe('the brief the worker reads', () => {
  it('hands a declared repository to the worker with the clone, so it never searches for the tree', () => {
    const brief = targetRepoBrief(declaredTargetRepo({ labels: ['repo:acme/video-lab'], texts: [] }), BOARD)
    expect(brief).toContain('Target repo: acme/video-lab — declared on this ticket by its `repo:` label')
    expect(brief).toContain('git clone https://github.com/acme/video-lab.git')
    expect(brief).toContain('Do not search')
  })

  it('says UNDECLARED, names the labels, and refuses to offer the issues board as the answer', () => {
    const brief = targetRepoBrief(declaredTargetRepo({ labels: ['agent-ready'], texts: ['re-rank the pool'] }), BOARD)
    expect(brief).toMatch(/^Target repo: UNDECLARED — this ticket declares no target repository\. GitHub's labels on it are: agent-ready\./)
    expect(brief).toContain(`The issues board ${BOARD} is NOT the answer`)
    expect(brief).toContain('add a `Target repo: <owner>/<name>` line')
    expect(brief, 'the board is named as the thing to avoid, never as the place to work')
      .not.toMatch(/work in acme\/inbox|Clone it into your workspace and work there: `git clone https:\/\/github\.com\/acme\/inbox/)
  })

  it('says so plainly when the ticket carries no labels at all', () => {
    expect(targetRepoBrief(declaredTargetRepo({ labels: [], texts: [] }), BOARD)).toContain("GitHub's labels on it are: none")
  })
})
