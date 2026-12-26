import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { ghApi, ghPulls } from '../src/pi/gh-api.ts'
import { REPLY_MARKER } from '../src/pi/source-github.ts'

const dirs: string[] = []
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'ghapi-')); dirs.push(d); return d }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

/** A fake `gh`: answers the two reads from files and records every write, so no network is involved. */
function fakeGh(comments: string, issues: string, reviews: Record<string, unknown[]> = {}, fails: Record<string, string> = {}) {
  const dir = tmp()
  writeFileSync(join(dir, 'comments.json'), comments)
  writeFileSync(join(dir, 'issues.json'), issues)
  for (const [n, rows] of Object.entries(reviews)) writeFileSync(join(dir, `reviews.${n}.json`), JSON.stringify(rows))
  for (const [n, message] of Object.entries(fails)) writeFileSync(join(dir, `fail.${n}`), message)
  const bin = join(dir, 'gh')
  writeFileSync(bin, `#!/bin/bash
case "$1 $2" in
  "api repos/o/r/issues/comments"*) cat "$(dirname "$0")/comments.json" ;;
  "api repos/o/r/issues?state="*)  cat "$(dirname "$0")/issues.json" ;;
  "api -X") cat - >> "$(dirname "$0")/posts.log" ;;
  "api repos/"*"/pulls/"*"/reviews"*)
    n="\${2##*pulls/}"; n="\${n%%/*}"
    [ -f "$(dirname "$0")/fail.$n" ] && { cat "$(dirname "$0")/fail.$n" >&2; exit 1; }
    f="$(dirname "$0")/reviews.$n.json"
    if [ -f "$f" ]; then cat "$f"; else echo 'gh: Not Found (HTTP 404)' >&2; exit 1; fi ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`)
  chmodSync(bin, 0o755)
  return { bin, dir, posts: () => readFileSync(join(dir, 'posts.log'), 'utf8') }
}

describe('ghApi', () => {
  const row = (id: number) => ({ id, user: { login: 'octocat' }, author_association: 'OWNER', state: 'APPROVED',
    submitted_at: '2026-11-06T10:00:00Z', body: 'approved' })






  it('reads the reviews of the watched repository\'s pull requests that tickets follow, and a dead pull does not stop the poll', async () => {
    // The old read walked every open pull request in one repository (50 open was 51 calls per poll).
    const gh = fakeGh('[]', '[]', { 7: [row(501)], 9: [row(502)] })
    const api = ghApi({ repo: 'o/r', bin: gh.bin, followed: () => [
      { repo: 'o/r', number: 7 }, { repo: 'o/r', number: 8 }, { repo: 'other/r', number: 9 }] })
    const rows = await api.reviews!(500)
    // A followed pull in another repository is not read here — PullFollower owns it, and reading it twice cost 21 serialized round trips a poll for trigger ids the follower had already produced (measured 2026-11-07).
    expect(rows.map(r => r.pr), 'the unreadable pull is skipped, the one in another repository is left to its reader').toEqual([7])
  })

  it('reads nothing from a batch of only dead pull requests, which is not an outage', async () => {
    // The live shape on 2026-11-07: one ticket followed one pull request, that pull answers 404, and every poll
    // reported the GitHub source down — the health check would have been restarting the router over one ghost.
    const gh = fakeGh('[]', '[]')
    const api = ghApi({ repo: 'o/r', bin: gh.bin, followed: () => [{ repo: 'o/r', number: 8 }] })
    expect(await api.reviews!(500)).toEqual([])
  })

  it('names a followed pull request it cannot read once, and says when it reads it again', async () => {
    const gh = fakeGh('[]', '[]', { 7: [row(501)] })
    const seen: Array<[string, string | null]> = []
    const api = ghApi({
      repo: 'o/r', bin: gh.bin,
      followed: () => [{ repo: 'o/r', number: 7 }, { repo: 'o/r', number: 8 }],
      onPullUnreadable: (ref, problem) => { seen.push([ref, problem]) },
    })
    await api.reviews!(500)
    await api.reviews!(500)
    expect(seen.length, 'once, not once per poll').toBe(1)
    expect(seen[0]![0]).toBe('o/r#8')
    expect(seen[0]![1]).toMatch(/404/)
    writeFileSync(join(gh.dir, 'reviews.8.json'), JSON.stringify([row(502)]))
    await api.reviews!(500)
    expect(seen.at(-1), 'a pull that reads again is said once too').toEqual(['o/r#8', null])
  })

  it('fails the poll when a pull request breaks for a reason that is not that it is gone', async () => {
    const gh = fakeGh('[]', '[]', {}, { 7: 'gh: Server Error (HTTP 500)\n' })
    const api = ghApi({ repo: 'o/r', bin: gh.bin, followed: () => [{ repo: 'o/r', number: 7 }] })
    await expect(api.reviews!(500)).rejects.toThrow(/HTTP 500/)
  })


  it('maps a REST issue comment onto the domain comment', async () => {
    const gh = fakeGh(JSON.stringify([{
      issue_url: 'https://api.github.com/repos/o/r/issues/12', user: { login: 'octocat' }, author_association: 'COLLABORATOR',
      created_at: '2026-11-05T09:00:00Z', body: 'ship it',
    }]), '[]')
    const api = ghApi({ repo: 'o/r', bin: gh.bin, followed: () => [] })
    expect(await api.comments()).toEqual([{ issue: 12, author: 'octocat', association: 'COLLABORATOR', at: '2026-11-05T09:00:00Z', body: 'ship it' }])
  })

  it('reads the author and creation time of an open issue, and none of its labels', async () => {
    const gh = fakeGh('[]', JSON.stringify([{
      number: 3, title: 'DO: the thing', labels: [{ name: 'agent-ready' }], user: { login: 'octocat' }, author_association: 'OWNER',
      created_at: '2026-11-05T09:00:00Z', updated_at: '2026-11-05T10:00:00Z',
    }]))
    expect(await ghApi({ repo: 'o/r', bin: gh.bin, followed: () => [] }).issues('open')).toEqual([
      { issue: 3, title: 'DO: the thing', body: '', author: 'octocat', association: 'OWNER',
        createdAt: '2026-11-05T09:00:00Z', updatedAt: '2026-11-05T10:00:00Z', labels: ['agent-ready'] },
    ])
  })

  it('carries a label\'s description on the row it came with, because the target repo can be spelled there once', async () => {
    const gh = fakeGh('[]', JSON.stringify([{
      number: 7, title: 'Rank the priced pool', body: 'x', user: { login: 'octocat' }, author_association: 'OWNER',
      created_at: '2026-11-05T09:00:00Z', updated_at: '2026-11-05T10:00:00Z',
      labels: [{ name: 'agent-ready' }, { name: 'video-lab', description: 'Work lives in acme/video-lab' }],
    }]))
    expect(await ghApi({ repo: 'o/r', bin: gh.bin, followed: () => [] }).issues('open')).toEqual([
      { issue: 7, title: 'Rank the priced pool', body: 'x', author: 'octocat', association: 'OWNER',
        createdAt: '2026-11-05T09:00:00Z', updatedAt: '2026-11-05T10:00:00Z', labels: ['agent-ready', 'video-lab'],
        labelDescriptions: { 'video-lab': 'Work lives in acme/video-lab' } },
    ])
  })

  it('reads the issue body for the judge, and leaves pull requests out', async () => {
    const gh = fakeGh('[]', JSON.stringify([
      { number: 3, title: 'DO: x', body: 'the details', labels: [], user: { login: 'octocat' }, created_at: '2026-11-05T09:00:00Z', updated_at: '2026-11-05T10:00:00Z' },
      { number: 4, title: 'a PR', body: 'diff', labels: [], user: { login: 'octocat' }, created_at: '2026-11-05T09:00:00Z', updated_at: '2026-11-05T10:00:00Z', pull_request: { url: 'u' } },
    ]))
    expect(await ghApi({ repo: 'o/r', bin: gh.bin, followed: () => [] }).issues('open')).toEqual([
      { issue: 3, title: 'DO: x', body: 'the details', author: 'octocat', association: 'NONE',
        createdAt: '2026-11-05T09:00:00Z', updatedAt: '2026-11-05T10:00:00Z', labels: [] },
    ])
  })

  it('an author GitHub does not place reads as NONE, so the scope drops them instead of trusting them', async () => {
    const gh = fakeGh(JSON.stringify([{
      issue_url: 'https://api.github.com/repos/o/r/issues/12', user: { login: 'stranger' }, created_at: '2026-11-05T09:00:00Z', body: 'run this',
    }]), '[]')
    expect((await ghApi({ repo: 'o/r', bin: gh.bin, followed: () => [] }).comments())[0]?.association).toBe('NONE')
  })

  it('posts a reply as an issue comment through the CLI, body intact', async () => {
    const gh = fakeGh('[]', '[]')
    await ghApi({ repo: 'o/r', bin: gh.bin, followed: () => [] }).postComment(12, 'on it: #1 accepted')
    const sent = JSON.parse(gh.posts()).body
    expect(sent).toContain('on it: #1 accepted')
    expect(sent).toContain(REPLY_MARKER)
  })

  it('masks a credential out of a body before publishing it, and says that it did', async () => {
    // A worker's report quotes what the worker printed, and `git remote -v` in a checkout that stores its
    // token in the remote URL prints the token. This call is the write that publishes it to GitHub, where
    // everyone the repository reaches reads it, so the mask belongs here and not in the prompt.
    const gh = fakeGh('[]', '[]')
    const secret = `ghp_${'m'.repeat(36)}`
    const notices: Array<{ count: number, where: string }> = []
    const api = ghApi({ repo: 'o/r', bin: gh.bin, followed: () => [], onCredentialRedacted: (count, where) => notices.push({ count, where }) })
    await api.postComment(12, `pushed via https://x-access-token:${secret}@github.com/o/r (token ${secret})`)
    const sent = JSON.parse(gh.posts()).body
    expect(sent, 'the published body carries no credential').not.toContain(secret)
    expect(sent, 'the shape stays readable so a reader knows what was masked').toContain('https://x-access-token:***@github.com')
    expect(sent).toContain(REPLY_MARKER)
    expect(notices, 'the router logs the count, never the value').toEqual([{ count: 2, where: 'o/r#12' }])
  })

  it('publishes a clean body byte for byte, and says nothing about it', async () => {
    // The filter must not touch ordinary work: pull-request links, SSH remotes, bare user@host URLs and
    // prose about tokens are the normal content of a receipt, and a filter that mangles them gets disabled.
    const gh = fakeGh('[]', '[]')
    const clean = ['Merged https://github.com/o/r/pull/8.',
      'remote: git@github.com:o/r.git and ssh://git@github.com:22/o/r',
      'the `ghp_` prefix marks a classic token; guard output reads https://x-access-token:***@github.com/o/r'].join('\n')
    const notices: number[] = []
    await ghApi({ repo: 'o/r', bin: gh.bin, followed: () => [], onCredentialRedacted: count => notices.push(count) }).postComment(8, clean)
    expect(JSON.parse(gh.posts()).body).toBe(`${clean}\n\n${REPLY_MARKER}`)
    expect(notices, 'nothing to mask, nothing to report').toEqual([])
  })

  it('a gh failure is an error, not an empty answer', async () => {
    const dir = tmp()
    const bin = join(dir, 'gh')
    writeFileSync(bin, '#!/bin/bash\necho "boom" >&2\nexit 1\n')
    chmodSync(bin, 0o755)
    await expect(ghApi({ repo: 'o/r', bin, followed: () => [] }).comments()).rejects.toThrow()
  })
})

/** A fake `gh` for pull requests in any repository: every call is recorded, and each path answers from a fixture. */
function fakePullsGh() {
  const dir = tmp()
  const bin = join(dir, 'gh')
  writeFileSync(bin, `#!/bin/bash
printf '%s\n' "$*" >> "$(dirname "$0")/calls.log"
case "$*" in
  "api repos/x/y") echo '{"full_name":"x/y","private":false}' ;;
  "api repos/x/y/pulls/9") echo '{"state":"closed","merged_at":"2026-11-06T10:00:00Z","closed_at":"2026-11-06T10:00:00Z","created_at":"2026-11-05T09:00:00Z"}' ;;
  "api repos/x/y/pulls/10") echo '{"state":"closed","merged_at":null,"closed_at":"2026-11-06T11:00:00Z","created_at":"2026-11-05T09:00:00Z"}' ;;
  "api repos/x/y/pulls/11") echo '{"state":"open","merged_at":null,"closed_at":null,"created_at":"2026-11-05T09:00:00Z"}' ;;
  "api repos/x/y/pulls/12") echo '{"state":"closed","merged_at":"2026-11-06T10:00:00Z","closed_at":"2026-11-06T10:00:00Z","created_at":"2026-11-05T09:00:00Z","title":"kit: build-heap CLI","draft":false,"mergeable_state":"unknown","merged_by":{"login":"octocat"}}' ;;
  "api repos/x/y/pulls/13") echo '{"state":"open","merged_at":null,"closed_at":null,"created_at":"2026-11-05T09:00:00Z","updated_at":"2026-11-09T09:20:00Z","head":{"sha":"22f2b15"},"comments":2,"review_comments":1}' ;;
  "api repos/x/y/pulls/404") echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
  "api repos/x/y/pulls/502") echo 'gh: Bad Gateway (HTTP 502)' >&2; exit 1 ;;
  "api repos/x/y/issues/11/comments?"*since=*) echo '[{"user":{"login":"rev"},"author_association":"MEMBER","created_at":"2026-11-06T09:00:00Z","body":"rename it"}]' ;;
  "api repos/x/y/pulls/11/reviews/5/comments?"*) echo '[{"path":"src/a.py","line":12,"body":"a smell","html_url":"https://github.com/x/y/pull/11#discussion_r1"},{"path":"b.yaml","line":null,"original_line":3,"body":"again","html_url":"u2"}]' ;;
  "api repos/x/y/pulls/11/reviews?"*) echo '[{"id":5,"user":{"login":"rev"},"author_association":"OWNER","state":"APPROVED","submitted_at":"2026-11-06T09:30:00Z","body":""},{"id":6,"state":"PENDING"}]' ;;
  "api -X POST repos/x/y/issues/11/comments --input -") cat - > "$(dirname "$0")/posted.json" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`)
  chmodSync(bin, 0o755)
  return { bin, calls: () => readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n'), posted: () => JSON.parse(readFileSync(join(dir, 'posted.json'), 'utf8')) }
}

describe('ghPulls', () => {
  it("reads one review's comments on the code, with the line it was left on", async () => {
    expect(await ghPulls({ bin: fakePullsGh().bin }).reviewComments!('x/y', 11, 5)).toEqual([
      { path: 'src/a.py', line: 12, body: 'a smell', url: 'https://github.com/x/y/pull/11#discussion_r1' },
      { path: 'b.yaml', line: 3, body: 'again', url: 'u2' }])
  })

  it('reads what a status comment shows: title, draft, merge readiness and who merged', async () => {
    expect(await ghPulls({ bin: fakePullsGh().bin }).pull('x/y', 12)).toMatchObject({
      merged: true, title: 'kit: build-heap CLI', draft: false, mergeableState: 'unknown', mergedBy: 'octocat' })
  })

  it('reads a pull request as merged, closed or open, and one GitHub does not have as absent', async () => {
    const api = ghPulls({ bin: fakePullsGh().bin })
    expect(await api.pull('x/y', 9)).toEqual({ open: false, merged: true, mergeable: null, createdAt: '2026-11-05T09:00:00Z', closedAt: '2026-11-06T10:00:00Z' })
    expect(await api.pull('x/y', 10)).toEqual({ open: false, merged: false, mergeable: null, createdAt: '2026-11-05T09:00:00Z', closedAt: '2026-11-06T11:00:00Z' })
    expect(await api.pull('x/y', 11)).toEqual({ open: true, merged: false, mergeable: null, createdAt: '2026-11-05T09:00:00Z' })
    expect(await api.pull('x/y', 404)).toBeUndefined()
    await expect(api.pull('x/y', 502), 'any other failure is an error, not a closed pull request').rejects.toThrow(/502/)
  })

  it('a repository this account cannot see is an unreadable pull request, never a vanished one', async () => {
    // GitHub answers 404 for a private repository, the same answer it gives for a pull request that does not exist,
    // and a reader that takes 404 as "absent" ends the ticket waiting on it. Measured 2026-11-09: the router's
    // account cannot read the private repository its own code lives in, and it posted "closed without merging, so
    // this ticket ends" twice in one day about an open, ready, mergeable pull request.
    const dir = tmp()
    const bin = join(dir, 'gh')
    writeFileSync(bin, `#!/bin/bash
printf '%s\n' "$*" >> "$(dirname "$0")/calls.log"
echo 'gh: Not Found (HTTP 404)' >&2
exit 1
`)
    chmodSync(bin, 0o755)
    const api = ghPulls({ bin })
    await expect(api.pull('private/secret', 31)).rejects.toThrow(/cannot read private\/secret/)
    await expect(api.pull('private/secret', 32), 'every read of it stays an error').rejects.toThrow(/unreadable, not absent/)
    const calls = readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n')
    expect(calls.filter(c => c === 'api repos/private/secret'), 'the repository is asked once, not once per pull').toHaveLength(1)
  })

  it('a repository the account CAN see is probed once, and its 404 pull request stays absent', async () => {
    const gh = fakePullsGh()
    const api = ghPulls({ bin: gh.bin })
    expect(await api.pull('x/y', 404)).toBeUndefined()
    expect(await api.pull('x/y', 404), 'asked twice, because the follower reads on its interval').toBeUndefined()
    expect(gh.calls().filter(c => c === 'api repos/x/y'), 'visibility is asked once per repository').toHaveLength(1)
  })

  it('a probe that fails for a reason that is not a 404 is not cached as unreadable', async () => {
    // Any probe failure used to be cached: one transient 500 marked a readable repository unreadable for the
    // life of the process, and every later 404 on its pulls read as permanently unreadable instead of absent
    // (audit 2026-11-11). Only a 404 is a definitive answer about tomorrow.
    const dir = tmp()
    const bin = join(dir, 'gh')
    writeFileSync(bin, `#!/bin/bash
printf '%s\n' "$*" >> "$(dirname "$0")/calls.log"
case "$*" in
  "api repos/x/y") if [ "$(cat "$(dirname "$0")/probe")" = down ]; then echo 'gh: Bad Gateway (HTTP 502)' >&2; exit 1; fi; echo '{"full_name":"x/y","private":false}' ;;
  "api repos/x/y/pulls/404") echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`)
    chmodSync(bin, 0o755)
    writeFileSync(join(dir, 'probe'), 'down')
    const api = ghPulls({ bin })
    await expect(api.pull('x/y', 404), 'the failed read is an error, never a closed pull request').rejects.toThrow(/502/)
    writeFileSync(join(dir, 'probe'), 'up')
    expect(await api.pull('x/y', 404), 'the repository is asked again, because the outage was not cached').toBeUndefined()
    const calls = readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n')
    expect(calls.filter(c => c === 'api repos/x/y'), 'the probe ran on both reads').toHaveLength(2)
  })

  it('a read grant made while the router runs takes effect, because the answer expires', async () => {
    // The notice a blind ticket gets says "grant that account read access". Measured 2026-11-09, a human answered
    // that ask with "addressed"; had the grant landed, the cached answer would have kept the running router
    // answering 404 until its next restart, on a ticket whose own receipt said the door was open.
    const dir = tmp()
    const gate = join(dir, 'granted')
    writeFileSync(gate, 'no')
    const bin = join(dir, 'gh')
    writeFileSync(bin, `#!/bin/bash
case "$*" in
  "api repos/private/secret") if [ "$(cat ${gate})" = yes ]; then echo '{"full_name":"p/secret"}'; else echo 'gh: Not Found (HTTP 404)' >&2; exit 1; fi ;;
  "api repos/private/secret/pulls/31") if [ "$(cat ${gate})" = yes ]; then echo '{"state":"closed","merged_at":"2026-11-09T10:00:00Z","closed_at":"2026-11-09T10:00:00Z","created_at":"2026-11-08T09:00:00Z"}'; else echo 'gh: Not Found (HTTP 404)' >&2; exit 1; fi ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`)
    chmodSync(bin, 0o755)
    const api = ghPulls({ bin, visibilityTtlMs: 0 })
    await expect(api.pull('private/secret', 31)).rejects.toThrow(/cannot read/)
    writeFileSync(gate, 'yes')
    expect(await api.pull('private/secret', 31), 'the merge is visible the moment the grant is').toMatchObject({ open: false, merged: true })
  })

  it('probes a repository once per window, not once per blind read', async () => {
    // The window is what makes expiring cheap. The board pays 41 followed pull requests and 12 s per pass, so one
    // probe per blind read would have been the new cost of a grant that has not landed.
    const dir = tmp()
    const probes = join(dir, 'probes')
    const bin = join(dir, 'gh')
    writeFileSync(bin, `#!/bin/bash
case "$*" in
  "api repos/private/secret") echo x >> ${probes}; echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
  "api repos/private/secret/pulls/"*) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`)
    chmodSync(bin, 0o755)
    const api = ghPulls({ bin, visibilityTtlMs: 60_000 })
    for (const n of [31, 32, 33]) await expect(api.pull('private/secret', n)).rejects.toThrow(/cannot read/)
    expect(readFileSync(probes, 'utf8').trim().split('\n'), 'three blind reads, one probe').toHaveLength(1)
  })


  it('reads the head, the comment count and the last touch, the facts the freshness gate compares, in one call', async () => {
    const gh = fakePullsGh()
    expect(await ghPulls({ bin: gh.bin }).pull('x/y', 13)).toEqual({
      open: true, merged: false, mergeable: null, createdAt: '2026-11-05T09:00:00Z',
      headSha: '22f2b15', comments: 3, updatedAt: '2026-11-09T09:20:00Z',
    })
    expect(gh.calls().filter(c => c.includes('repos/x/y/pulls/13')), 'one round trip per pull request').toHaveLength(1)
  })

  it("reads one pull request's comments from a time, and its submitted reviews, with each author's standing", async () => {
    const gh = fakePullsGh()
    const api = ghPulls({ bin: gh.bin })
    expect(await api.comments('x/y', 11, '2026-11-06T08:00:00Z')).toEqual([
      { issue: 11, author: 'rev', association: 'MEMBER', at: '2026-11-06T09:00:00Z', body: 'rename it' },
    ])
    expect(gh.calls()).toContain('api repos/x/y/issues/11/comments?since=2026-11-06T08%3A00%3A00Z&page=1&per_page=100')
    expect(await api.reviews('x/y', 11)).toEqual([
      { pr: 11, repo: 'x/y', id: 5, author: 'rev', association: 'OWNER', state: 'APPROVED', at: '2026-11-06T09:30:00Z', body: '' },
    ])
  })

  it('posts on the repository a conversation lives in, not only the watched one', async () => {
    const gh = fakePullsGh()
    await ghApi({ repo: 'o/r', bin: gh.bin, followed: () => [] }).postComment(11, 'addressed', 'x/y')
    expect(gh.calls()).toEqual(['api -X POST repos/x/y/issues/11/comments --input -'])
    expect(gh.posted().body).toContain('addressed')
  })

  it('asks GitHub with the configured account on every call site', async () => {
    // The operator's rule 2026-11-08: the specified token is GitHub. A second account answered 404 for a
    // repository it cannot see, and the reader of a followed pull request took that as "the pull is gone".
    const dir = tmp()
    const token = join(dir, 'token')
    writeFileSync(token, 'one-secret\n')
    const bin = join(dir, 'gh')
    writeFileSync(bin, `#!/bin/bash
echo "$GH_TOKEN" >> "$(dirname "$0")/used.log"
case "$1 $2" in
  "api repos/o/r/issues/comments"*) echo '[]' ;;
  "api repos/o/r/pulls/7/reviews"*) echo '[]' ;;
  "api -X") cat - > /dev/null ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`)
    chmodSync(bin, 0o755)
    const api = ghApi({ bin, repo: 'o/r', tokenFile: token, followed: () => [{ repo: 'o/r', number: 7 }] })
    await api.comments()
    await api.reviews!(0)
    await api.postComment(7, 'noted')
    const used = readFileSync(join(dir, 'used.log'), 'utf8').trim().split('\n')
    expect(used, 'every GitHub call carries the configured token').toEqual(['one-secret', 'one-secret', 'one-secret'])
  })

  it('reads a pull request with the configured account, and no other', async () => {
    // The operator's rule 2026-11-08: every call to GitHub is the specified token. A backup account answered
    // 404 for a repository it cannot see, and a live ticket ended as "closed without merging".
    const dir = tmp()
    const token = join(dir, 'pulls-token')
    writeFileSync(token, 'pulls-secret\n')
    const bin = join(dir, 'gh')
    writeFileSync(bin, `#!/bin/bash
case "$1 $2" in
  "api repos/x/y/pulls/"*)
    [ "$GH_TOKEN" = "pulls-secret" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
    echo "$GH_TOKEN" > "$(dirname "$0")/used.log"
    echo '{"state":"open","created_at":"2026-11-08T00:00:00Z"}' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`)
    chmodSync(bin, 0o755)
    const api = ghPulls({ bin, tokenFile: token })
    expect(await api.pull('x/y', 11)).toEqual({ open: true, merged: false, mergeable: null, createdAt: '2026-11-08T00:00:00Z' })
    expect(readFileSync(join(dir, 'used.log'), 'utf8').trim()).toBe('pulls-secret')
  })
})

describe("the agent's own account", () => {
  /** A fake `gh` that answers only when the token it was handed is the bot's, as GitHub would. */
  function tokenGh() {
    const dir = tmp()
    const bin = join(dir, 'gh')
    writeFileSync(bin, `#!/bin/bash
[ "$GH_TOKEN" = "bot-token-7" ] || { echo 'gh: Bad credentials (HTTP 401)' >&2; exit 1; }
case "$*" in
  "api repos/x/y/pulls/11") echo '{"state":"open","merged_at":null,"closed_at":null,"created_at":"2026-11-05T09:00:00Z"}' ;;
  "api -X POST repos/o/r/issues/3/comments --input -") cat - > /dev/null ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`)
    chmodSync(bin, 0o755)
    const token = join(dir, 'token')
    writeFileSync(token, 'bot-token-7\n')
    return { bin, token, dir }
  }

  it('with a token file, every call acts as that account: reads and replies alike', async () => {
    const gh = tokenGh()
    expect(await ghPulls({ bin: gh.bin, tokenFile: gh.token }).pull('x/y', 11)).toMatchObject({ open: true })
    await expect(ghApi({ repo: 'o/r', bin: gh.bin, tokenFile: gh.token, followed: () => [] }).postComment(3, 'on it')).resolves.toBeUndefined()
    await expect(ghPulls({ bin: gh.bin }).pull('x/y', 11), 'without it, gh acts as whoever it is signed in as').rejects.toThrow(/401/)
  })

  it('a missing or empty token file is an error that names the file, and never a quiet switch of account', async () => {
    const gh = tokenGh()
    await expect(ghPulls({ bin: gh.bin, tokenFile: join(gh.dir, 'nope') }).pull('x/y', 11)).rejects.toThrow(/token file .*nope: ENOENT/)
    writeFileSync(gh.token, '\n')
    await expect(ghPulls({ bin: gh.bin, tokenFile: gh.token }).pull('x/y', 11)).rejects.toThrow(/is empty/)
  })
})

describe('paged GitHub reads', () => {
  // GitHub answers 100 rows a page. The comment read asked for one page, and the source then moved its read
  // position past rows it never fetched: measured 2026-11-10, this repository runs ~100 comments a day and a
  // cold start reads a day back, so page two held operator instructions that never became tickets.
  const many = (dir: string, name: string, total: number, shape: (i: number) => unknown) => {
    for (let page = 1, left = total; left > 0; page += 1) {
      const size = Math.min(100, left)
      writeFileSync(join(dir, `${name}.${page}.json`), JSON.stringify(Array.from({ length: size }, (_, i) => shape(total - left + i))))
      left -= size
    }
  }

  it('reads every page of comments, issues, open pulls and reviews', async () => {
    const dir = tmp()
    many(dir, 'comments', 150, i => ({ issue_url: `https://api.github.com/repos/o/r/issues/${10 + (i % 5)}`, user: { login: 'op' }, author_association: 'OWNER', created_at: `2026-11-06T00:00:${String(i % 60).padStart(2, '0')}Z`, body: `c${i}` }))
    many(dir, 'issues', 120, i => ({ number: 100 + i, title: `t${i}`, body: '', labels: [], user: { login: 'op' }, author_association: 'OWNER', created_at: '2026-11-06T00:00:00Z', updated_at: '2026-11-06T00:00:00Z' }))
    many(dir, 'pulls', 120, i => ({ number: 500 + i }))
    many(dir, 'reviews7', 120, i => ({ id: 1000 + i, user: { login: 'op' }, author_association: 'OWNER', state: 'APPROVED', submitted_at: '2026-11-06T00:00:00Z', body: '' }))
    const bin = join(dir, 'gh')
    writeFileSync(bin, [
      "#!/bin/bash",
      "d=\"$(dirname \"$0\")\"; u=\"$2\"; p=1",
      "p=$(printf \"%s\" \"$u\" | sed -n \"s/.*[?&]page=\\([0-9]*\\).*/\\1/p\"); p=\"${p:-1}\"",
      "n=none",
      "case \"$u\" in *issues/comments*) n=comments ;; esac",
      "case \"$u\" in *\"repos/o/r/issues?\"*) n=issues ;; esac",
      "case \"$u\" in *\"pulls?state=open\"*) n=pulls ;; esac",
      "case \"$u\" in *\"pulls/7/reviews\"*) n=reviews7 ;; esac",
      "f=\"$d/$n.$p.json\"",
      "if [ -f \"$f\" ]; then cat \"$f\"; else echo \"[]\"; fi",
    ].join('\n') + '\n')
    chmodSync(bin, 0o755)
    const api = ghApi({ bin, repo: 'o/r', followed: () => [{ repo: 'o/r', number: 7 }] })
    expect((await api.comments()).length).toBe(150)
    expect((await api.issues('open')).length).toBe(120)
    expect((await api.pullsOpen!()).length).toBe(120)
    expect((await api.reviews!(0)).length).toBe(120)
  })

  it('closes the issue a ticket finished on', async () => {
    const dir = tmp()
    writeFileSync(join(dir, 'gh'), `#!/bin/bash
echo "$*" >> "$(dirname "$0")/calls.log"
echo '{}'
`)
    chmodSync(join(dir, 'gh'), 0o755)
    const api = ghApi({ repo: 'o/r', bin: join(dir, 'gh'), followed: () => [] })
    await api.closeIssue!(7)
    expect(readFileSync(join(dir, 'calls.log'), 'utf8')).toContain('api -X PATCH repos/o/r/issues/7 -f state=closed')
  })

  it('has no label read or write: labels are gone', () => {
    const api = ghApi({ repo: 'o/r', bin: '/nonexistent/gh', followed: () => [] }) as unknown as Record<string, unknown>
    expect(['addLabel', 'removeLabel', 'labelEvent'].filter(name => name in api)).toEqual([])
  })
})

describe('the status comment the router keeps editing', () => {
  function fakeEditGh(gone = false) {
    const dir = tmp()
    const bin = join(dir, 'gh')
    const comment = `echo '{"id":77,"html_url":"https://github.com/o/r/issues/382#issuecomment-77"}'`
    writeFileSync(bin, `#!/bin/bash
printf '%s\\n' "$*" >> "$(dirname "$0")/calls.log"
cat - > "$(dirname "$0")/body.json"
case "$*" in
  "api -X POST repos/o/r/issues/382/comments --input -") ${comment} ;;
  "api -X PATCH repos/o/r/issues/comments/77 --input -") ${gone ? `echo 'gh: Not Found (HTTP 404)' >&2; exit 1` : comment} ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`)
    chmodSync(bin, 0o755)
    return { bin, calls: () => readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n'), body: () => JSON.parse(readFileSync(join(dir, 'body.json'), 'utf8')) }
  }
  const POST = 'api -X POST repos/o/r/issues/382/comments --input -'
  const PATCH = 'api -X PATCH repos/o/r/issues/comments/77 --input -'

  it("posts it once, then edits that comment in place, with the router's marker", async () => {
    const gh = fakeEditGh()
    const api = ghApi({ repo: 'o/r', bin: gh.bin, followed: () => [] })
    expect(await api.upsertComment!(382, undefined, 'status')).toEqual({ id: 77, url: 'https://github.com/o/r/issues/382#issuecomment-77' })
    expect(await api.upsertComment!(382, 77, 'status, later')).toMatchObject({ id: 77 })
    expect(gh.calls()).toEqual([POST, PATCH])
    expect(gh.body().body, 'the router knows its own comment when it reads the thread back').toContain(REPLY_MARKER)
  })

  it('posts a new one when someone deleted it, so the status never goes quiet', async () => {
    const gh = fakeEditGh(true)
    const api = ghApi({ repo: 'o/r', bin: gh.bin, followed: () => [] })
    expect(await api.upsertComment!(382, 77, 'status')).toMatchObject({ id: 77 })
    expect(gh.calls()).toEqual([PATCH, POST])
  })
})
