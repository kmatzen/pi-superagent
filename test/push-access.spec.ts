import { describe, expect, it } from 'vitest'
import {
  namedRepos, parseTokenMap, preflightRefusal, probePushAccess, pullModeOf, pushAccessCache, selectTokenFile,
  selectWorkCredential, type PushAccess,
} from '../src/pi/push-access.ts'

const BOT = '/state/github-token'
const PERSONAL = '/state/github-token-kmatzen'

describe('which credential a worker gets', () => {
  it('reads owner/repo, owner/* and * entries, splitting on the first =', () => {
    expect(parseTokenMap('kmatzen/pi-superagent=/tok/personal')).toEqual([{ prefix: 'kmatzen/pi-superagent', file: '/tok/personal' }])
    expect(parseTokenMap('kmatzen/*=/tok/personal')).toEqual([{ prefix: 'kmatzen/*', file: '/tok/personal' }])
    // A path may carry `=`; a repository name may not, so the first `=` is the boundary.
    expect(parseTokenMap('o/r=/tok/a=b')[0]!.file).toBe('/tok/a=b')
    expect(parseTokenMap('o/r=/tok/one\nother/*=/tok/two').map(r => r.file)).toEqual(['/tok/one', '/tok/two'])
    expect(parseTokenMap('o/r=/one, other/r=/two')).toHaveLength(2)
  })

  it('drops the malformed entries instead of widening a credential to every repository', () => {
    // Each of these, accepted, would hand a personal-repository token to workers it was never scoped for.
    expect(parseTokenMap('=/tok/no-prefix')).toEqual([])
    expect(parseTokenMap('o/r=relative/path')).toEqual([])
    expect(parseTokenMap('o/r=')).toEqual([])
    expect(parseTokenMap('bogusprefix')).toEqual([])
    expect(parseTokenMap('o/r=/tok/okgarbage=')).toEqual([{ prefix: 'o/r', file: '/tok/okgarbage=' }])
    expect(parseTokenMap('')).toEqual([])
    expect(parseTokenMap(undefined)).toEqual([])
  })

  it('prefers the exact repository, then the owner, then the global rule', () => {
    const rules = parseTokenMap('*=/tok/any kmatzen/*=/tok/personal kmatzen/pi-superagent=/tok/exact')
    expect(selectTokenFile('kmatzen/pi-superagent', rules, BOT)).toBe('/tok/exact')
    expect(selectTokenFile('kmatzen/other', rules, BOT)).toBe('/tok/personal')
    expect(selectTokenFile('someone/repo', rules, BOT)).toBe('/tok/any')
  })

  it('falls back to the deployment token when no rule names the repository', () => {
    const rules = parseTokenMap('kmatzen/*=/tok/personal')
    // The safe direction: the extra credential never reaches a worker whose repository was not named for it.
    expect(selectTokenFile('other_org/agent-inbox', rules, BOT)).toBe(BOT)
    expect(selectTokenFile(undefined, rules, BOT)).toBe(BOT)
    expect(selectTokenFile('kmatzen/pi-superagent', [], BOT)).toBe(BOT)
    expect(selectTokenFile('kmatzen/pi-superagent', [])).toBeUndefined()
  })

  it('matches a repository written in any case', () => {
    expect(selectTokenFile('Kmatzen/Pi-SuperAgent', parseTokenMap('kmatzen/pi-superagent=/tok/x'), BOT)).toBe('/tok/x')
  })
})

describe('the credential a worker on an ask board is handed', () => {
  // The box's real map: a personal owner, and the ask board's own org, each by owner wildcard.
  const rules = parseTokenMap('kmatzen/*=/tok/personal other_org/*=/tok/bot')

  it('follows the code repository a mirrored ask names, not the board it arrived on', () => {
    // Measured 2026-12-23 (agent-inbox#1304): the channel's rule won, so a mirrored ask got the board's bot and a 403.
    const work = selectWorkCredential('other_org/agent-inbox', ['kmatzen/pi-superagent'], rules, BOT)
    expect(work).toEqual({ repo: 'kmatzen/pi-superagent', file: '/tok/personal', fromTicket: true })
  })

  it('keeps the board\'s credential when the channel names the rule most precisely', () => {
    const exact = parseTokenMap('other_org/agent-inbox=/tok/bot kmatzen/*=/tok/personal')
    expect(selectWorkCredential('other_org/agent-inbox', ['kmatzen/pi-superagent'], exact, BOT))
      .toEqual({ repo: 'other_org/agent-inbox', file: '/tok/bot', fromTicket: false })
  })

  it('moves for no repository the rules never named, so prose cannot pull a credential along', () => {
    const work = selectWorkCredential('other_org/agent-inbox', ['someone-else/repo', 'and/or'], rules, BOT)
    expect(work).toEqual({ repo: 'other_org/agent-inbox', file: '/tok/bot', fromTicket: false })
    expect(selectWorkCredential(undefined, ['kmatzen/pi-superagent'], rules, BOT).file).toBe('/tok/personal')
    // No rules at all is the deployment before this setting existed: one credential, unchanged behaviour.
    expect(selectWorkCredential('other_org/agent-inbox', ['kmatzen/pi-superagent'], [], BOT))
      .toEqual({ repo: 'other_org/agent-inbox', file: BOT, fromTicket: false })
    expect(selectWorkCredential(undefined, [], [])).toEqual({ repo: undefined, file: undefined, fromTicket: false })
  })

  it('takes the most specific rule of the repositories a ticket names', () => {
    const specific = parseTokenMap('kmatzen/*=/tok/personal kmatzen/other=/tok/other other_org/*=/tok/bot')
    expect(selectWorkCredential('other_org/agent-inbox', ['kmatzen/pi-superagent', 'kmatzen/other'], specific, BOT)
      .file).toBe('/tok/other')
  })
})

describe('the repository a ticket names', () => {
  it('finds the code repository in the ask, because the channel address names the ask board', () => {
    expect(namedRepos(['Fix the last-step stall on kmatzen/pi-superagent: workers cannot push', undefined]))
      .toEqual(['kmatzen/pi-superagent'])
    expect(namedRepos(['Work in Kmatzen/Pi-SuperAgent'])).toEqual(['kmatzen/pi-superagent'])
    expect(namedRepos(['mirrored from kmatzen/pi-superagent #181 into other_org/agent-inbox']))
      .toEqual(['kmatzen/pi-superagent', 'other_org/agent-inbox'])
    expect(namedRepos(['x/y and z/w'], 1)).toEqual(['x/y'])
  })

  it('does not spend a probe on a path, a pull request URL, or a file', () => {
    expect(namedRepos(['read src/pi/push-access.ts and docs/operator-guide.md'])).toEqual([])
    expect(namedRepos(['https://github.com/kmatzen/pi-superagent/pull/181'])).toEqual([])
    expect(namedRepos([])).toEqual([])
    // Prose like `and/or` matches the shape and is returned: the caller probes it, and GitHub's 404 rules it out.
    expect(namedRepos(['pick one and/or the other'])).toEqual(['and/or'])
  })
})

const access = (over: Partial<PushAccess>): PushAccess => ({ repo: 'o/r', push: false, verdict: 'read', detail: 'x', ...over })

describe('the preflight capability check', () => {
  it('reads permissions.push, the bit a 403 on git push enforces', async () => {
    const calls: string[][] = []
    const probe = async (repo: string, file: string) => { calls.push([repo, file]); return 'true\n' }
    const yes = await probePushAccess('o/r', '/tok', probe)
    expect(yes).toMatchObject({ push: true, verdict: 'push' })
    expect(pullModeOf(yes)).toBe('pull-request')
    expect(calls).toEqual([['o/r', '/tok']])
  })

  it('says a credential that reads but cannot push, and that is the patch-and-receipt mode, not a refusal', async () => {
    // Measured 2026-12-01: the bot has read on kmatzen/pi-superagent. Five tickets ended there at a push wall.
    const no = await probePushAccess('kmatzen/pi-superagent', BOT, async () => 'false')
    expect(no).toMatchObject({ push: false, verdict: 'read' })
    expect(pullModeOf(no)).toBe('patch-and-receipt')
    expect(preflightRefusal('kmatzen/pi-superagent', no)).toBeUndefined()
    expect(no.detail).toMatch(/cannot push[\s\S]*read only/)
    expect(no.detail).not.toContain(BOT)
  })

  it('refuses a repository GitHub says this credential cannot read, and says so at the start', async () => {
    const denied = await probePushAccess('o/r', '/tok', async () => { throw new Error('gh: 404 Not Found') })
    expect(denied).toMatchObject({ push: false, verdict: 'denied' })
    const why = preflightRefusal('o/r', denied)
    expect(why).toMatch(/Preflight failed for o\/r/)
    expect(why).toMatch(/PI_SUPERAGENT_WORKER_TOKEN_FILES/)
    expect(preflightRefusal('o/r', access({ verdict: 'push', push: true }))).toBeUndefined()
    expect(preflightRefusal(undefined, denied)).toBeUndefined()
  })

  it('changes nothing when the question never reached GitHub, so an offline box keeps its old brief', async () => {
    // Measured: a fleet with no gh on PATH, a proxy down or a rate limit answers with an error that says nothing
    // about the repository. Refusing on that stopped 91 launches, which is a worse failure than the one it fixed.
    for (const message of ['connect ETIMEDOUT 140.82.112.10:443', 'gh: command not found', '429 Too Many Requests']) {
      const gone = await probePushAccess('o/r', BOT, async () => { throw new Error(message) })
      expect(gone.push).toBeNull()
      expect(gone.verdict).toBe('unreachable')
      expect(pullModeOf(gone)).toBeUndefined()
      expect(preflightRefusal('o/r', gone)).toBeUndefined()
    }
    const junk = await probePushAccess('o/r', BOT, async () => 'maybe')
    expect(junk.verdict).toBe('unreachable')
    expect(junk.detail).toMatch(/GitHub answered maybe/)
    expect(pullModeOf(undefined)).toBeUndefined()
  })

  it('says so when no credential is configured, and never echoes the token', async () => {
    const none = await probePushAccess('o/r', undefined, async () => 'true')
    expect(none.verdict).toBe('unreachable')
    expect(none.detail).toMatch(/no GitHub credential is configured for o\/r/)
    expect(await probePushAccess('  ', BOT, async () => 'true')).toMatchObject({ verdict: 'unreachable' })
    expect((await probePushAccess('o/r', BOT, async () => '')).detail).toMatch(/answered nothing/)
  })
})

describe('the probe cache', () => {
  it('asks GitHub once per repository and credential, then answers from the cache', async () => {
    let n = 0
    const cache = pushAccessCache(async () => { n++; return 'true' })
    await cache('o/r', BOT)
    await cache('o/r', BOT)
    expect(n).toBe(1)
    // A different credential on the same repository is a different answer, so it is a different key.
    await cache('o/r', PERSONAL)
    expect(n).toBe(2)
  })

  it('runs concurrent probes for one key once', async () => {
    let n = 0
    const cache = pushAccessCache(async () => { n++; return 'true' })
    const [a, b] = await Promise.all([cache('o/r', BOT), cache('o/r', BOT)])
    expect(n).toBe(1)
    expect(a).toEqual(b)
  })

  it('re-probes after the TTL and not before it', async () => {
    let at = 0
    let answer = 'true'
    const cache = pushAccessCache(async () => answer, 1000, () => at)
    expect((await cache('o/r', BOT)).push).toBe(true)
    answer = 'false'
    expect((await cache('o/r', BOT)).push).toBe(true)
    at = 1000
    expect((await cache('o/r', BOT)).push).toBe(false)
  })

  it('does not cache a probe that failed, so one network blip cannot pin the mode for the whole TTL', async () => {
    let fail = true
    const cache = pushAccessCache(async () => { if (fail) throw new Error('network'); return 'true' })
    expect((await cache('o/r', BOT)).verdict).toBe('unreachable')
    fail = false
    expect((await cache('o/r', BOT)).push).toBe(true)
  })
})
