/**
 * scripts/gateway.ts in front of two made-up instances, issues 7 and 8: each a Bun.serve on a free port for its
 * UI and one for its dispatcher, which say who they are, what Host and headers reached them, and keep count.
 * No real instance, as board.test.ts keeps a the git server that is not one.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeEach, expect, test } from 'bun:test'
import { type Ports, gateway, portsFromEnv } from '../scripts/gateway'
import { TMP } from './fixtures'

const DOMAIN = 'ab-dev.example.test'
const ORIGIN = 'gateway-origin'
const COOKIE = 'gateway-cookie'
const stamped = { 'x-ab-origin': ORIGIN }

/** Every request that reached a made-up instance: `ui 7 GET /path`. */
let calls: string[] = []

function fakeServer(issue: number, kind: 'ui' | 'dispatcher') {
  return Bun.serve<{ protocol: string; host: string }>({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req, server) {
      const url = new URL(req.url)
      calls.push(`${kind} ${issue} ${req.method} ${url.pathname}`)
      if (req.headers.get('upgrade') === 'websocket') {
        const protocol = req.headers.get('sec-websocket-protocol') ?? ''
        const ok = server.upgrade(req, {
          data: { protocol, host: req.headers.get('host') ?? '' },
          headers: protocol ? { 'Sec-WebSocket-Protocol': protocol } : undefined,
        })
        return ok ? undefined : new Response('no upgrade', { status: 400 })
      }
      if (url.pathname === '/moved') return new Response(null, { status: 302, headers: { location: '/elsewhere' } })
      if (url.pathname === '/stream') {
        return new Response(
          new ReadableStream({
            async start(c) {
              c.enqueue(new TextEncoder().encode('first '))
              await Bun.sleep(500)
              c.enqueue(new TextEncoder().encode('last'))
              c.close()
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      return Response.json({
        kind,
        issue,
        host: req.headers.get('host'),
        origin: req.headers.get('x-ab-origin'),
        cookie: req.headers.get('cookie'),
        path: `${url.pathname}${url.search}`,
        body: req.method === 'POST' ? await req.text() : undefined,
      })
    },
    websocket: {
      open(ws) {
        ws.send(`hello from ${kind} ${issue}, protocol ${ws.data.protocol}, host ${ws.data.host}`)
      },
      message(ws, frame) {
        if (typeof frame === 'string') ws.send(`${kind} ${issue} got ${frame}`)
        else ws.send(new Uint8Array([...frame].reverse()))
      },
    },
  })
}

const instances = new Map<number, Ports>()
const servers = [7, 8].flatMap((issue) => {
  const ui = fakeServer(issue, 'ui')
  const dispatcher = fakeServer(issue, 'dispatcher')
  instances.set(issue, { ui: ui.port!, dispatcher: dispatcher.port! })
  return [ui, dispatcher]
})
// Issue 9's .env names ports nothing listens on: its unit is stopped, or still starting.
const closed = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() })
instances.set(9, { ui: closed.port!, dispatcher: closed.port! })
closed.stop(true)

const serve = (originSecret: string | undefined) =>
  Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    ...gateway({ domain: DOMAIN, originSecret, previewSecret: COOKIE, portsOf: async (n) => instances.get(n) }),
  })
const gw = serve(ORIGIN)
const unset = serve(undefined)
const at = `http://127.0.0.1:${gw.port}`

afterAll(() => {
  for (const s of [...servers, gw, unset]) s.stop(true)
})
beforeEach(() => {
  calls = []
})

const get = (host: string, headers: Record<string, string> = stamped, path = '/', base = at) =>
  fetch(`${base}${path}`, { headers: { ...headers, host }, redirect: 'manual' })

/** A websocket through the gateway: its protocol, and every message it gets until `until` returns true. */
function socket(host: string, headers: Record<string, string>, send: (ws: WebSocket) => void, until: (got: unknown[]) => boolean) {
  return new Promise<{ protocol: string; got: unknown[]; opened: boolean }>((resolve) => {
    const got: unknown[] = []
    const ws = new WebSocket(`ws://127.0.0.1:${gw.port}/hmr?token=t`, { protocols: ['vite-hmr'], headers: { ...headers, host } } as unknown as string[])
    ws.binaryType = 'arraybuffer'
    let opened = false
    const done = () => (ws.close(), resolve({ protocol: ws.protocol, got, opened }))
    const timer = setTimeout(done, 3000)
    ws.onopen = () => ((opened = true), send(ws))
    ws.onmessage = (e) => {
      got.push(typeof e.data === 'string' ? e.data : [...new Uint8Array(e.data as ArrayBuffer)])
      if (until(got)) (clearTimeout(timer), done())
    }
    ws.onerror = () => (clearTimeout(timer), resolve({ protocol: '', got, opened }))
  })
}

test('without the origin header a request is a 403, and with the secret unset a 503: no instance is called', async () => {
  const ui = `is-7.${DOMAIN}`
  const preview = `demo--is-7.preview.${DOMAIN}`
  expect((await get(ui, {})).status).toBe(403)
  expect((await get(ui, { 'x-ab-origin': 'gateway-origiX' })).status).toBe(403)
  expect((await get(preview, { cookie: `ab_preview=${COOKIE}` })).status).toBe(403)
  // The cluster's stamp is not apps-builder's.
  expect((await get(ui, { 'x-origin-auth': ORIGIN })).status).toBe(403)
  const ws = await socket(ui, {}, () => {}, () => true)
  expect(ws.opened).toBe(false)
  const base = `http://127.0.0.1:${unset.port}`
  expect((await get(ui, stamped, '/', base)).status).toBe(503)
  expect((await get(preview, { ...stamped, cookie: `ab_preview=${COOKIE}` }, '/', base)).status).toBe(503)
  expect(calls).toEqual([])
})

test('`is-7.<subtree>` reaches issue 7’s UI and `is-8.<subtree>` issue 8’s, each with the Host it was sent', async () => {
  const seven = await (await get(`is-7.${DOMAIN}`, stamped, '/src/main.tsx?v=1')).json()
  expect(seven).toMatchObject({ kind: 'ui', issue: 7, host: `is-7.${DOMAIN}`, origin: ORIGIN, path: '/src/main.tsx?v=1' })
  const eight = await (await get(`IS-8.${DOMAIN}:443`)).json()
  expect(eight).toMatchObject({ kind: 'ui', issue: 8, host: `IS-8.${DOMAIN}:443` })
  // A POST's body passes, as the UI's /api calls go through its vite's proxy.
  const posted = await fetch(`${at}/api/projects`, { method: 'POST', headers: { ...stamped, host: `is-8.${DOMAIN}` }, body: '{"name":"x"}' })
  expect(await posted.json()).toMatchObject({ issue: 8, body: '{"name":"x"}' })
  expect(calls).toEqual(['ui 7 GET /src/main.tsx', 'ui 8 GET /', 'ui 8 POST /api/projects'])
})

test('`demo--is-7.preview.<subtree>` reaches issue 7’s dispatcher with the cookie; without it the answer is a 401 and the dispatcher is not called', async () => {
  const host = `demo--is-7.preview.${DOMAIN}`
  const cookie = `theme=dark; ab_preview=${COOKIE}`
  const page = await (await get(host, { ...stamped, cookie })).json()
  expect(page).toMatchObject({ kind: 'dispatcher', issue: 7, host, origin: ORIGIN, cookie })
  expect((await get(`demo--is-8.preview.${DOMAIN}`, { ...stamped, cookie }).then((r) => r.json())).issue).toBe(8)
  calls = []
  expect((await get(host)).status).toBe(401)
  expect((await get(host, { ...stamped, cookie: 'ab_preview=nope' })).status).toBe(401)
  const ws = await socket(host, stamped, () => {}, () => true)
  expect(ws.opened).toBe(false)
  expect(calls).toEqual([])
})

test('a websocket upgrade reaches the instance with its subprotocol, and frames pass both ways', async () => {
  // 'early' is sent the moment the browser's socket opens, before the gateway's own to the instance is: queued, not lost.
  const ui = await socket(`is-7.${DOMAIN}`, stamped, (ws) => (ws.send('early'), ws.send(new Uint8Array([1, 2, 3]))), (got) => got.length === 3)
  expect(ui.protocol).toBe('vite-hmr')
  expect(ui.got).toEqual([`hello from ui 7, protocol vite-hmr, host is-7.${DOMAIN}`, 'ui 7 got early', [3, 2, 1]])
  const preview = await socket(`demo--is-8.preview.${DOMAIN}`, { ...stamped, cookie: `ab_preview=${COOKIE}` }, (ws) => ws.send('ping'), (got) => got.length === 2)
  expect(preview.protocol).toBe('vite-hmr')
  expect(preview.got).toEqual([`hello from dispatcher 8, protocol vite-hmr, host demo--is-8.preview.${DOMAIN}`, 'dispatcher 8 got ping'])
  expect(calls).toEqual(['ui 7 GET /hmr', 'dispatcher 8 GET /hmr'])
})

test('an answer that streams arrives piece by piece, not at its end', async () => {
  const r = await get(`is-7.${DOMAIN}`, stamped, '/stream')
  expect(r.headers.get('content-type')).toBe('text/event-stream')
  const reader = r.body!.getReader()
  const started = Date.now()
  const first = new TextDecoder().decode((await reader.read()).value)
  const firstAt = Date.now() - started
  let rest = ''
  for (let c = await reader.read(); !c.done; c = await reader.read()) rest += new TextDecoder().decode(c.value)
  const endAt = Date.now() - started
  expect(first).toBe('first ')
  expect(rest).toBe('last')
  // The instance waits 500 ms between its two pieces: the first came before that wait was over.
  expect(endAt - firstAt).toBeGreaterThan(300)
})

test('a redirect from an instance arrives as a redirect', async () => {
  const r = await get(`is-7.${DOMAIN}`, stamped, '/moved')
  expect(r.status).toBe(302)
  expect(r.headers.get('location')).toBe('/elsewhere')
})

test('an issue with no instance is a 502 that names it; a host of neither form is a 404', async () => {
  for (const host of [`is-131.${DOMAIN}`, `is-9.${DOMAIN}`]) {
    const r = await get(host)
    expect(r.status).toBe(502)
    expect(await r.text()).toBe(`no instance is up for issue ${host.split('.')[0]!.slice(3)}`)
  }
  const preview = await get(`demo--is-131.preview.${DOMAIN}`, { ...stamped, cookie: `ab_preview=${COOKIE}` })
  expect(preview.status).toBe(502)
  expect(await preview.text()).toBe('no instance is up for issue 131')
  for (const host of [
    `apps-builder.dev.example.net`,
    DOMAIN,
    `is-7.other.test`,
    `is-07.${DOMAIN}`,
    `is-7.preview.${DOMAIN}`,
    `demo.preview.${DOMAIN}`,
    `demo--is-7.${DOMAIN}`,
    `x.is-7.${DOMAIN}`,
    '',
  ]) {
    const r = await get(host)
    expect([host, r.status]).toEqual([host, 404])
  }
  expect(calls).toEqual([])
})

test('an instance’s ports are read from its worktree’s .env; no file, or one without both, is no instance', async () => {
  const dir = join(TMP, 'gateway-env')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, '.env')
  writeFileSync(file, 'PORT=20394\nOPENROUTER_API_KEY=sk-x\nVITE_PORT=20393\nPREVIEW_PORT="20395"\n')
  expect(await portsFromEnv(file)).toEqual({ ui: 20393, dispatcher: 20395 })
  writeFileSync(file, 'PORT=20394\nVITE_PORT=20393\n')
  expect(await portsFromEnv(file)).toBeUndefined()
  writeFileSync(file, 'VITE_PORT=20393\nPREVIEW_PORT=99999\n')
  expect(await portsFromEnv(file)).toBeUndefined()
  expect(await portsFromEnv(join(dir, 'none', '.env'))).toBeUndefined()
})
