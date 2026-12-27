#!/usr/bin/env node
// CI gate serialising PRs onto shared hot files (agent-inbox#2183; the sweep_state.py conflict pattern,
// agent-inbox#2175, at trunk scale). The full convention: docs/operator-guide.md, "Several issues target the same file".
// usage: merge-serialisation.mjs check | format-scope --base <ref> --paths <p>[,<p>...]; exit 1 violated, 2 cannot run
//
// Exit: 0 obey, 1 violated (output names the offender), 2 the check could not run; GH_BIN stubs gh in tests.

import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'

const GROUP_LABEL = /^merge-group:(.+):(\d+)$/

export function parseGroupLabel(name) {
  const m = GROUP_LABEL.exec(name)
  return m ? { path: m[1], order: Number(m[2]) } : null
}

export function groupPaths(pr) {
  const paths = new Map()
  for (const label of pr.labels ?? []) {
    const g = parseGroupLabel(label.name ?? '')
    if (g) paths.set(g.path, g.order)
  }
  return paths
}

const older = (a, b) => (a.createdAt < b.createdAt ? true : a.createdAt > b.createdAt ? false : a.number < b.number)

// createdAt is second-resolution: the number tiebreak keeps a same-second tie a single answer.
export function serialisationFailures(pr, openPrs) {
  const touched = new Set((pr.files ?? []).map((f) => f.path))
  const failures = []
  for (const other of openPrs) {
    if (other.number === pr.number || !older(other, pr)) continue
    const groups = groupPaths(other)
    for (const path of touched) {
      const touches = (other.files ?? []).some((f) => f.path === path)
      if (touches && !groups.has(path)) {
        failures.push({ path, olderNumber: other.number, olderCreatedAt: other.createdAt })
      }
    }
  }
  return failures
}

const numstat = (lines) => lines.trim().split('\n').filter(Boolean).map((l) => l.split('\t').slice(0, 2).join(' '))

export function numstatEqual(plainOut, ignoreWsOut) {
  return JSON.stringify(numstat(plainOut)) === JSON.stringify(numstat(ignoreWsOut))
}

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', cwd })
  if (r.status !== 0) {
    const why = `${cmd} ${args.join(' ')} exited ${r.status}: ${(r.stderr || r.stdout || '').trim()}`
    throw new Error(why)
  }
  return r.stdout
}

function ghPrs(github) {
  const gh = process.env.GH_BIN ?? 'gh'
  const args = ['pr', 'list', '--state', 'open', '--json', 'number,createdAt,labels,files', '--limit', '300']
  if (github) args.push('--repo', github)
  return JSON.parse(run(gh, args))
}

function fail(lines) {
  console.error('merge-serialisation: FAIL')
  for (const l of lines) console.error(`  ${l}`)
  return 1
}

function formatScopeViolations(base, paths) {
  const violations = []
  for (const path of paths) {
    const plain = run('git', ['diff', '--numstat', base, '--', path])
    const noWs = run('git', ['diff', '-w', '--numstat', base, '--', path])
    if (!numstatEqual(plain, noWs)) {
      violations.push({ path, plain: numstat(plain).join('; ') || '(none)', noWs: numstat(noWs).join('; ') || '(none)' })
    }
  }
  return violations
}

function cmdFormatScope(rest) {
  const { values } = parseArgs({ args: rest, options: { base: { type: 'string' }, paths: { type: 'string' } } })
  if (!values.base || !values.paths) throw new Error('format-scope needs --base <ref> and --paths <p>[,<p>...]')
  const violations = formatScopeViolations(values.base, values.paths.split(',').filter(Boolean))
  if (violations.length > 0) {
    return fail(violations.map((v) => `format-scope: ${v.path} has whitespace-only hunks: `
      + `git diff --numstat shows ${v.plain}, git diff -w --numstat shows ${v.noWs}. `
      + 'In a merge-group file, revert the reformat and keep only the content lines your issue changes.'))
  }
  console.log('merge-serialisation: format-scope OK')
  return 0
}

function cmdCheck() {
  const prNumber = Number(process.env.PR_NUMBER)
  if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error('check needs PR_NUMBER (the open PR this runs on)')
  const github = process.env.GITHUB_REPOSITORY || undefined
  const open = ghPrs(github)
  const pr = open.find((p) => p.number === prNumber)
  if (!pr) throw new Error(`PR #${prNumber} is not in the open PR list for ${github ?? 'this repo'}`)

  const serial = serialisationFailures(pr, open)
  const groupSet = new Set()
  for (const p of open) for (const path of groupPaths(p).keys()) groupSet.add(path)
  const touchedGroups = (pr.files ?? []).map((f) => f.path).filter((path) => groupSet.has(path))
  const base = process.env.GIT_BASE_REF
    || (touchedGroups.length > 0 ? run('git', ['merge-base', 'HEAD', 'origin/HEAD']).trim() : '')
  const format = formatScopeViolations(base, touchedGroups)

  const lines = serial.map((f) => `serialisation: ${f.path} — older open PR #${f.olderNumber} `
    + `(created ${f.olderCreatedAt}) touches it with no merge-group label for that path. A person must order the group: `
    + `add merge-group:${f.path}:<n> to the PR (and its issue), lowest n merges first.`)
  lines.push(...format.map((v) => `format-scope: ${v.path} has whitespace-only hunks: `
    + `git diff --numstat shows ${v.plain}, git diff -w --numstat shows ${v.noWs}. Revert the reformat.`))
  if (lines.length > 0) return fail(lines)

  console.log(`merge-serialisation: OK — #${prNumber} shares no path with an unlabelled older open PR, `
    + `and its merge-group paths (${touchedGroups.join(', ') || 'none'}) carry no whitespace-only hunks.`)
  return 0
}

try {
  const [mode, ...rest] = process.argv.slice(2)
  const code = mode === 'check' ? cmdCheck() : mode === 'format-scope' ? cmdFormatScope(rest) : null
  if (code === null) throw new Error('usage: merge-serialisation.mjs check | format-scope --base <ref> --paths <p>[,<p>...]')
  process.exit(code)
} catch (e) {
  console.error(`merge-serialisation: ${e.message}`)
  process.exit(2)
}
