/**
 * The gateway: one port on dc0, the only one of all the issues' instances that the edge reaches (the design log,
 * *An issue in development is served at its own address*). Starting or stopping an instance changes nothing
 * here, nor in Traefik's file.
 *
 *   is-<N>.ab-dev.example.net                  issue N's UI, its vite (VITE_PORT)
 *   <slug>--is-<N>.preview.ab-dev.example.net  issue N's dispatcher (PREVIEW_PORT), with the ab_preview cookie only
 *
 * The origin header first, as server/origin.ts: 403 without it, 503 with the secret unset, and no instance is
 * contacted. Then the cookie for a preview, checked here and again by the instance's dispatcher: a branch that
 * breaks its own check does not put its previews on the internet. Pages, redirects, streamed answers and
 * websockets (vite's HMR, with their subprotocol) pass as they are, the Host kept: the instance's vite allows
 * only its own name, and its dispatcher reads the slug and the suffix from it.
 *
 * An instance's ports are read from its worktree's .env, which `instance up` writes and `instance down`
 * removes (scripts/instance.ts): no .env, no instance. No TLS and no SSO: the edge does both.
 *
 * It is main's: deploy/apps-builder-gateway.service runs it from ~/Codes/apps-builder, whatever an issue's
 * branch holds, and bun loads that tree's .env, dev's, for the two secrets every instance shares.
 *
 *   bun scripts/gateway.ts      AB_GATEWAY_PORT (8799), AB_GATEWAY_DOMAIN (ab-dev.example.net), AB_WORKTREES (~/Codes/worktrees)
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import { ORIGIN_HEADER, matches, refused } from '../server/origin'

/** An issue's instance's two ports the edge leads to, both on 127.0.0.1. */
export type Ports = { ui: number; dispatcher: number }

export type GatewayOptions = {
  /** The subtree: `ab-dev.example.net`. */
  domain: string
  originSecret: string | undefined
  previewSecret: string | undefined
  /** Issue N's instance's ports, or undefined when none is up. */
  portsOf(issue: number): Promise<Ports | undefined>
}

/** One browser websocket piped to the instance's. */
type Pipe = {
  target: string
  protocol: string
  headers: Record<string, string>
  upstream?: WebSocket
  /** Frames that arrived before the instance's socket opened. Dropping them loses HMR events. */
  queue: (string | Buffer<ArrayBuffer>)[]
}

/** An issue number as an address carries it: no leading zero, six digits at most. */
const ISSUE = '([1-9][0-9]{0,5})'

/** Where a Host leads: issue N's UI or dispatcher, or nowhere. */
export function routeOf(host: string, domain: string): { issue: number; to: 'ui' | 'dispatcher' } | undefined {
  const name = host.toLowerCase().replace(/:\d+$/, '')
  if (!name.endsWith(`.${domain}`)) return undefined
  const sub = name.slice(0, -domain.length - 1)
  const ui = sub.match(new RegExp(`^is-${ISSUE}$`))
  if (ui) return { issue: Number(ui[1]), to: 'ui' }
  // The slug's own form is the instance's to judge (server/preview-host.ts): a 404 there.
  const preview = sub.match(new RegExp(`^[a-z0-9-]+--is-${ISSUE}\\.preview$`))
  if (preview) return { issue: Number(preview[1]), to: 'dispatcher' }
  return undefined
}

const previewCookie = (req: Request) =>
  (req.headers.get('cookie') ?? '')
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith('ab_preview='))
    ?.slice('ab_preview='.length)

/** The upgrade's own headers go; the rest, Host, cookie and origin header included, reach the instance. */
const HANDSHAKE = ['connection', 'upgrade', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-protocol']

export function gateway(o: GatewayOptions): { fetch: (req: Request, server: Bun.Server<Pipe>) => Promise<Response | undefined>; websocket: Bun.WebSocketHandler<Pipe> } {
  return {
    async fetch(req, server) {
      const status = refused(o.originSecret, req.headers.get(ORIGIN_HEADER))
      if (status) return new Response(null, { status })
      const host = req.headers.get('host') ?? ''
      const route = routeOf(host, o.domain)
      if (!route) return new Response(`not an issue's address: ${host || 'no host'}`, { status: 404 })
      if (route.to === 'dispatcher' && !matches(previewCookie(req), o.previewSecret)) return new Response(null, { status: 401 })
      const down = () => new Response(`no instance is up for issue ${route.issue}`, { status: 502 })
      const ports = await o.portsOf(route.issue)
      if (!ports) return down()
      const url = new URL(req.url)
      const at = `127.0.0.1:${route.to === 'ui' ? ports.ui : ports.dispatcher}${url.pathname}${url.search}`

      if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
        // As dispatch.ts does for a preview's vite: a fetch() cannot carry an upgrade, and a wrong subprotocol
        // fails silently, the page rendering and HMR never firing.
        const protocol = (req.headers.get('sec-websocket-protocol') ?? '').split(',')[0]?.trim() ?? ''
        const headers = Object.fromEntries([...req.headers].filter(([name]) => !HANDSHAKE.includes(name)))
        const upgraded = server.upgrade(req, {
          data: { target: `ws://${at}`, protocol, headers, queue: [] },
          headers: protocol ? { 'Sec-WebSocket-Protocol': protocol } : undefined,
        })
        return upgraded ? undefined : new Response('upgrade failed', { status: 400 })
      }

      // redirect: 'manual', so a 30x reaches the browser as a 30x. decompress: false, so a compressed answer
      // passes as it came: decoded here, it would leave with its Content-Encoding and be undecodable.
      return fetch(new Request(`http://${at}`, req), { redirect: 'manual', decompress: false }).catch(down)
    },

    websocket: {
      open(ws) {
        const { target, protocol, headers } = ws.data
        // Bun's WebSocket takes headers, Host among them, in its second argument.
        const upstream = new WebSocket(target, { protocols: protocol ? [protocol] : [], headers } as unknown as string[])
        upstream.binaryType = 'arraybuffer'
        ws.data.upstream = upstream
        upstream.onopen = () => {
          for (const frame of ws.data.queue) upstream.send(frame)
          ws.data.queue.length = 0
        }
        upstream.onmessage = (e) => ws.send(typeof e.data === 'string' ? e.data : new Uint8Array(e.data as ArrayBuffer))
        upstream.onclose = () => ws.close()
        upstream.onerror = () => ws.close()
      },
      message(ws, frame) {
        const upstream = ws.data.upstream
        if (upstream?.readyState === WebSocket.OPEN) upstream.send(frame)
        else ws.data.queue.push(frame)
      },
      close(ws) {
        ws.data.upstream?.close()
      },
    },
  }
}

/** A port as a .env line gives it, or undefined: anything but a whole number in 1-65535. */
const port = (v: string | undefined) => (v && /^\d{1,5}$/.test(v) && Number(v) > 0 && Number(v) < 65536 ? Number(v) : undefined)

/** The two ports in an instance's .env (`VITE_PORT`, `PREVIEW_PORT`), or undefined when it has no such file or not both. */
export async function portsFromEnv(file: string): Promise<Ports | undefined> {
  const text = await Bun.file(file).text().catch(() => '')
  const value = (name: string) => text.match(new RegExp(`^${name}=["']?(\\d+)["']?\\s*$`, 'm'))?.[1]
  const ui = port(value('VITE_PORT'))
  const dispatcher = port(value('PREVIEW_PORT'))
  return ui && dispatcher ? { ui, dispatcher } : undefined
}

if (import.meta.main) {
  const PORT = Number(Bun.env.AB_GATEWAY_PORT ?? 8799)
  const DOMAIN = Bun.env.AB_GATEWAY_DOMAIN ?? 'ab-dev.example.net'
  const WORKTREES = Bun.env.AB_WORKTREES ?? join(homedir(), 'Codes', 'worktrees')
  const handlers = gateway({
    domain: DOMAIN,
    originSecret: Bun.env.AB_ORIGIN_SECRET,
    previewSecret: Bun.env.AB_PREVIEW_SECRET,
    portsOf: (issue) => portsFromEnv(join(WORKTREES, `apps-builder-is-${issue}`, '.env')),
  })
  // Every interface: the edge reaches it from infra02, and dc0's firewall lets only infra02 in
  // (thbttrd/homelab-infra#95). The origin header is the boundary all the same (server/origin.ts).
  // idleTimeout at Bun's longest: a turn's stream can be quiet for as long as the instance's 120 s allow.
  Bun.serve<Pipe>({ port: PORT, idleTimeout: 255, ...handlers })
  console.log(`apps-builder gateway — :${PORT} · is-<N>.${DOMAIN} and <slug>--is-<N>.preview.${DOMAIN} · ports from ${WORKTREES}/apps-builder-is-<N>/.env`)
}
