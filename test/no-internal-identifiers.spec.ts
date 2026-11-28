import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * `npm publish` ships this tree from a personal account, so an employer identifier in it reaches strangers.
 * The scrubs (inbox#936, inbox#1085) were content edits, and content edits rot: the name was back on 76 branches.
 */
const ROOT = join(import.meta.dirname, '..')

// Every entry is absent from the rest of the tree, so the check is green until new text introduces one.
const FORBIDDEN = [
  'adobe', // the employer in any form: accounts, mail domain, org, gateway host, bucket
  'matzenbot', // the bot account's login, which lives in the employer's enterprise
  'blackburn', // the operator's surname, which no shipped string needs
  'pluto', // the employer's compute platform
  'teleport',
  'atscloud',
  'wipc', // the employer's access gateway and bastion hosts
  'caramel',
  'parfait',
  'transmute',
  'geocalib',
  'vggt',
  'spatial-utils3d', // internal project names
]

const filesCarrying = (needle: string): string[] => {
  // This file is the list, not a leak: its own needle literals are the one place they may appear.
  const self = ':(exclude)test/no-internal-identifiers.spec.ts'
  const run = spawnSync('git', ['grep', '-ilI', '--fixed-strings', '-e', needle, '--', '.', self], { cwd: ROOT, encoding: 'utf8' })
  // git grep exits 1 for "no match", which is the passing answer; anything else is a broken check.
  if (run.status !== 0 && run.status !== 1) throw new Error(`git grep ${needle} exited ${run.status}: ${run.stderr.trim()}`)
  return run.stdout.trim().split('\n').filter(Boolean)
}

describe('the shipped tree names no employer identifier', () => {
  it('lists every tracked file that carries one, so the fix is a scrub and not a grep', () => {
    const found: Record<string, string[]> = {}
    for (const needle of FORBIDDEN) {
      const files = filesCarrying(needle)
      if (files.length > 0) found[needle] = files
    }
    expect(found, 'scrub them first: account → kmatzen, inbox → inbox#NNN, internal project → widget/gadget, '
      + 'off-box work → a remote build, credential-bearing host → git.example-corp.com').toEqual({})
  })
})
