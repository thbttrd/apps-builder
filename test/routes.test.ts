/**
 * routes.ts's `app`, in-process: what a request meets once gate() has let it through. A preview's
 * page is same-site with the UI (`*.example.net`), so the browser sends the SSO cookie with its
 * requests to the UI's API, and the proxy stamps the origin header on them as on any other.
 */
import { expect, test } from 'bun:test'
import { creditReader } from '../server/model'
import { app } from '../server/routes'

// A write with no side effect here: there is no turn to stop on a project that does not exist.
const stop = (site?: string) =>
  app.request('/api/projects/no-such-project/chat/stop', { method: 'POST', headers: site ? { 'sec-fetch-site': site } : {} })

test("a write from another origin is refused: a preview's page, same-site, or any other site", async () => {
  expect((await stop('same-site')).status).toBe(403)
  expect((await stop('cross-site')).status).toBe(403)
})

test("the UI's own writes pass, and so do scripts and curl, which send no Sec-Fetch-Site", async () => {
  expect((await stop('same-origin')).status).toBe(200)
  expect((await stop()).status).toBe(200)
})

test('reads from another origin are not refused: the browser keeps their answer from the page', async () => {
  expect((await app.request('/api/health', { headers: { 'sec-fetch-site': 'same-site' } })).status).toBe(200)
})

test("an unknown project's archive is a 404", async () => {
  expect((await app.request('/api/projects/no-such-project/archive')).status).toBe(404)
})

// ── GET /api/credit (#109): OpenRouter answered by a stub `fetch`, as test/settings.test.ts stubs it ──

/** OpenRouter's two answers, as dev's key had them on 2026-11-30, with what each test changes. */
const credits = (total_credits: number, total_usage: number) => ({ data: { total_credits, total_usage } })
const keyInfo = (limit: number | null, limit_remaining: number | null) => ({
  data: {
    limit,
    limit_remaining,
    limit_reset: limit === null ? null : 'monthly',
    effective_budget: limit === null ? null : { resets_at: '2026-12-01T00:00:00.000Z' },
    usage: 11.04,
  },
})

/** A stub that answers each path from `answers`, and keeps every call it was made. */
function openRouter(answers: Record<string, () => Response | Promise<Response>>) {
  const calls: { url: string; init?: RequestInit }[] = []
  const get = (async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init })
    const path = String(url).replace('https://openrouter.ai/api/v1/', '')
    const answer = answers[path]
    if (!answer) throw new Error(`stub: no answer for ${url}`)
    return answer()
  }) as unknown as typeof fetch
  return { calls, get }
}
const ok = (body: unknown) => () => Response.json(body)

test("the credit left is OpenRouter's: the account's credits less its usage, or the key's limit left when that is smaller, and the answer says which", async () => {
  const at = Date.parse('2026-11-30T14:02:00Z')
  const account = openRouter({ credits: ok(credits(60, 50.14)), key: ok(keyInfo(50, 40.51)) })
  const a = await creditReader('sk-test', account.get, () => at)()
  expect(a).toEqual({ left: 60 - 50.14, of: 'account', at: '2026-11-30T14:02:00.000Z' })

  const key = openRouter({ credits: ok(credits(60, 10)), key: ok(keyInfo(50, 1.5)) })
  const k = await creditReader('sk-test', key.get, () => at)()
  expect(k).toEqual({ left: 1.5, of: 'key', every: 'monthly', resets: '2026-12-01T00:00:00.000Z', at: '2026-11-30T14:02:00.000Z' })

  // A key with no limit of its own reports none left: the account's figure is the only one.
  const unlimited = openRouter({ credits: ok(credits(20, 7.66)), key: ok(keyInfo(null, null)) })
  expect(await creditReader('sk-test', unlimited.get, () => at)()).toMatchObject({ left: 20 - 7.66, of: 'account' })
})

test('the key goes to OpenRouter in the Authorization header and is nowhere in the answer', async () => {
  const key = 'sk-or-v1-secret-not-to-leak'
  const { calls, get } = openRouter({ credits: ok(credits(60, 50)), key: ok(keyInfo(50, 40)) })
  const answer = await creditReader(key, get)()
  expect(calls.map((c) => [c.url, new Headers(c.init?.headers).get('authorization')])).toEqual([
    ['https://openrouter.ai/api/v1/credits', `Bearer ${key}`],
    ['https://openrouter.ai/api/v1/key', `Bearer ${key}`],
  ])
  expect(JSON.stringify(answer)).not.toContain('secret')
})

test('two asks within a minute make one call to OpenRouter; after a minute, a new one', async () => {
  let now = 1_000_000
  const { calls, get } = openRouter({ credits: ok(credits(60, 50)), key: ok(keyInfo(null, null)) })
  const ask = creditReader('sk-test', get, () => now)
  // Two at once share the reading on its way.
  await Promise.all([ask(), ask()])
  expect(calls.length).toBe(2)
  now += 59_000
  expect(await ask()).toMatchObject({ left: 10, at: new Date(1_000_000).toISOString() })
  expect(calls.length).toBe(2)
  now += 1_000
  expect(await ask()).toMatchObject({ left: 10, at: new Date(1_060_000).toISOString() })
  expect(calls.length).toBe(4)
})

test('OpenRouter refusing (401), erring (500) or silent past 5 s: the credit is unknown, not a 500, and the next ask tries again', async () => {
  for (const status of [401, 500]) {
    const { calls, get } = openRouter({ credits: () => new Response('no', { status }), key: ok(keyInfo(null, null)) })
    const ask = creditReader('sk-test', get, () => 1_000_000)
    expect(await ask()).toEqual({ left: null })
    await ask()
    expect(calls.filter((c) => c.url.endsWith('/credits')).length).toBe(2)
  }

  // Silent: an answer that never comes, until the reader's signal gives up on it. 50 ms here, 5 s in the server.
  const silent = () => new Promise<Response>(() => {})
  const hung = openRouter({ credits: silent, key: silent })
  const waits = (async (url: unknown, init?: RequestInit) =>
    Promise.race([
      hung.get(url as string, init),
      new Promise<never>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))),
    ])) as unknown as typeof fetch
  const ask = creditReader('sk-test', waits, () => 1_000_000, 50)
  const started = Date.now()
  expect(await ask()).toEqual({ left: null })
  expect(Date.now() - started).toBeLessThan(1_000)
  await ask()
  expect(hung.calls.length).toBe(4)

  // No key: unknown, without asking OpenRouter at all.
  const none = openRouter({})
  expect(await creditReader('', none.get)()).toEqual({ left: null })
  expect(none.calls.length).toBe(0)
})
// The route itself, which asks with the server's key, is check-preview's: there, without one, 200 and unknown.
// Not here, where the key is a fake one and the ask would go to openrouter.ai.
