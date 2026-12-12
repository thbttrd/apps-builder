/**
 * An issue's instance on dc0 (the design log, *An issue in development is served at its own address*): apps-builder
 * served from the issue's worktree, live, with ports, a projects directory, a preview image and pods of its own,
 * reached through the gateway (scripts/gateway.ts) at `https://is-<N>.ab-dev.example.net`, behind the SSO.
 *
 *   bun run instance up 131      ~/Codes/worktrees/apps-builder-is-131 served and published; its address printed
 *   bun run instance down 131    its unit stopped, its pods, projects, .env and its resource at the edge gone
 *   bun run instance list        what is up, and what is half there
 *
 * main's: run from ~/Codes/apps-builder. It reads dev's .env and projects and changes neither, nor dev's unit.
 * No secret is printed or put on a command line: the .env is written from here, and the check through the
 * gateway sends the origin header from here.
 *
 * The address is public through one the SSO proxy resource per issue, `is-<N>.<subtree>`: SSO on, the gateway as its
 * one target, the origin header. `up` makes or completes it and `down` deletes it, through the SSO proxy's Integration
 * API on the edge host (infra02), where the API's key stays: each call is a script sent over ssh, the request's
 * body on its stdin. Nothing else at the edge is written: DNS, the previews' router and the subtree's wildcard
 * certificates exist once for every issue (thbttrd/homelab-infra#95), so a resource asks Let's Encrypt for nothing.
 */
import { existsSync } from 'node:fs'
import { chmod, mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { instanceId } from '../server/backend'
import { makePodman } from '../server/podman'

/** What a command printed and how it ended. */
export type Ran = { code: number; out: string }

export type Config = {
  /** dev's .env: the key and the secrets every instance shares, and where dev's projects are. */
  devEnv: string
  /** Where the issues' worktrees are: `<worktrees>/apps-builder-is-<N>`. */
  worktrees: string
  /** Where the instances' projects are: `<instances>/is-<N>`. */
  instances: string
  /** The user's systemd units, where the template is installed. */
  unitDir: string
  /** deploy/apps-builder-dev@.service, in the tree this command runs from. */
  unitTemplate: string
  /** The subtree: `ab-dev.example.net`. */
  domain: string
  gatewayPort: number
  /** systemctl and podman: what the tests stand in for. */
  system(cmd: string[]): Promise<Ran>
  /** Every pod, volume and network of the apps-builder with this id (server/podman.ts removeAll). */
  removePods(id: string): Promise<void>
  portFree(port: number): Promise<boolean>
  /** True once issue N's UI and its API answer through the gateway, with this origin header. */
  answers(issue: number, originSecret: string): Promise<boolean>
  say(line: string): void
  /** How long `up` waits for the instance to answer through the gateway. */
  waitMs: number
  /** The edge's zone, a the SSO proxy domain, under which the subtree is: `example.net`, `domain2`. */
  edgeZone: string
  edgeDomainId: string
  /** What an issue's resource leads to: the gateway, as the edge reaches it. */
  gatewayAddress: string
  /** One call to the SSO proxy's Integration API, made where its key is. The tests keep a the SSO proxy in memory. */
  pangolin: the SSO proxy
  /** True once issue N's address answers the SSO's redirect, under a valid certificate. */
  published(issue: number): Promise<boolean>
  /** How long `up` waits for that. */
  publishWaitMs: number
}

/**
 * `__ORG__` in the path and `"__SITE__"` in the body are replaced where the call is made: the organisation and
 * the site are the edge's to know. `message` is the SSO proxy's own word on a refusal; `data` is never printed, a
 * resource's row carrying its header's value.
 */
export type the SSO proxy = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', path: string, body?: unknown) => Promise<{ status: number; data?: any; message?: string }>

/**
 * Ports no instance takes: dev's, staging's defaults and the gateway's. The check suite has none to keep
 * clear of since #105: each run picks two free ones, which Linux hands out above every instance's.
 */
export const RESERVED = [5173, 8787, 8788, 8797, 8798, 8799]
/** Below Linux's ephemeral range (32768-60999), where every preview's free ports are picked. */
const FIRST_PORT = 20000
const LAST_PORT = 29999
/** The instance's own lines in its .env; everything else is dev's, as dev's file has it. */
const OWN = ['PORT', 'PREVIEW_PORT', 'VITE_PORT', 'AB_DEV_HOST', 'AB_PREVIEW_DOMAIN', 'AB_PREVIEW_SUFFIX', 'COOKIE_DOMAIN', 'AB_PROJECTS_DIR', 'AB_BIND_ADDRESS', 'AB_PREVIEW_IMAGE']
/** What dev's .env must give: without them the gateway, which checks dev's, and the instance disagree. */
const SHARED = ['AB_ORIGIN_SECRET', 'AB_PREVIEW_SECRET']
const DEV_IMAGE = 'localhost/apps-builder-preview:dev'

export type Ports = { ui: number; api: number; previews: number }

/** A .env's `NAME=value` lines, each value as written, quotes and all; comments and blank lines dropped. */
export function parseEnv(text: string): Map<string, string> {
  const vars = new Map<string, string>()
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)
    if (m) vars.set(m[1]!, m[2]!.trimEnd())
  }
  return vars
}

const unquote = (v: string | undefined) => v?.replace(/^(["'])(.*)\1$/, '$2')
const readText = (file: string) => Bun.file(file).text().catch(() => '')
const portsIn = (vars: Map<string, string>) =>
  ['VITE_PORT', 'PORT', 'PREVIEW_PORT'].map((k) => Number(unquote(vars.get(k)))).filter((p) => Number.isInteger(p) && p > 0)

export const treeOf = (cfg: Config, n: number) => join(cfg.worktrees, `apps-builder-is-${n}`)
export const projectsOf = (cfg: Config, n: number) => join(cfg.instances, `is-${n}`)
export const unitOf = (n: number) => `apps-builder-dev@is-${n}.service`
export const addressOf = (cfg: Config, n: number) => `https://is-${n}.${cfg.domain}`

/** An issue number as an address carries it, or an error. */
export function issueNumber(arg: string | undefined): number {
  if (!arg || !/^[1-9][0-9]{0,5}$/.test(arg)) throw new Error(`an issue's number, as 131: not "${arg ?? ''}"`)
  return Number(arg)
}

/** The header the gateway checks first (server/origin.ts), as a resource sends it. */
const ORIGIN_HEADER = 'X-Ab-Origin'

/** `is-131.ab-dev.example.net` gives 131; any other name, nothing. */
function issueOfName(cfg: Config, name: string): number | undefined {
  const m = name.endsWith(`.${cfg.domain}`) && name.slice(0, -cfg.domain.length - 1).match(/^is-([1-9][0-9]{0,5})$/)
  return m ? Number(m[1]) : undefined
}

/** Refuses, before the SSO proxy is called, any name that is not an issue's under the subtree. */
function mustBeIssueName(cfg: Config, name: string): void {
  if (issueOfName(cfg, name) === undefined || !cfg.domain.endsWith(`.${cfg.edgeZone}`))
    throw new Error(`"${name}" is not an issue's address (is-<number>.${cfg.domain}): nothing was asked of the edge`)
}

/** A call that must succeed; on a refusal, the SSO proxy's message only: a body can echo a header's value. */
async function edge(cfg: Config, method: Parameters<the SSO proxy>[0], path: string, body?: unknown): Promise<any> {
  const res = await cfg.pangolin(method, path, body)
  if (res.status < 200 || res.status > 299) throw new Error(`the SSO proxy answered ${res.status} to ${method} ${path}: ${res.message || 'no message'}`)
  return res.data
}

/** Every resource of the organisation: its id by its full name. */
async function resources(cfg: Config): Promise<Map<string, number>> {
  const data = await edge(cfg, 'GET', '/v1/org/__ORG__/resources?pageSize=500')
  return new Map((data?.resources ?? []).map((r: { fullDomain: string; resourceId: number }) => [r.fullDomain, r.resourceId]))
}

/** A resource's headers as its row has them: a list, or that list as JSON text. */
function headersOf(row: { headers?: unknown }): { name: string; value: string }[] {
  const h = typeof row.headers === 'string' ? JSON.parse(row.headers || 'null') : row.headers
  return Array.isArray(h) ? h : []
}

/**
 * The issue's resource, made or completed: SSO on, the gateway as its one target, the origin header and no
 * other. Only what is missing is written, so a second call writes nothing. Says what it did.
 */
export async function publish(cfg: Config, name: string, originSecret: string): Promise<string> {
  mustBeIssueName(cfg, name)
  const did: string[] = []
  let id = (await resources(cfg)).get(name)
  if (id === undefined) {
    const sub = name.slice(0, -cfg.edgeZone.length - 1)
    const made = await edge(cfg, 'PUT', '/v1/org/__ORG__/resource', { name: sub.split('.')[0], subdomain: sub, domainId: cfg.edgeDomainId, http: true, protocol: 'tcp' })
    id = made?.resourceId
    if (typeof id !== 'number') throw new Error(`the SSO proxy made a resource for ${name} and gave no id for it`)
    did.push('made')
  }
  const [ip, port] = cfg.gatewayAddress.split(':')
  const targets: { method: string; ip: string; port: number }[] = (await edge(cfg, 'GET', `/v1/resource/${id}/targets`))?.targets ?? []
  const led = targets.map((t) => `${t.method}://${t.ip}:${t.port}`)
  if (!led.length) {
    await edge(cfg, 'PUT', `/v1/resource/${id}/target`, { ip, method: 'http', port: Number(port), enabled: true, siteId: '__SITE__' })
    did.push('its target set')
  } else if (led.length > 1 || led[0] !== `http://${cfg.gatewayAddress}`)
    throw new Error(`resource ${id} (${name}) leads to ${led.join(' and ')}, not to the gateway alone (http://${cfg.gatewayAddress}): put that right in the SSO proxy`)
  const row = await edge(cfg, 'GET', `/v1/resource/${id}`)
  const headers = headersOf(row ?? {})
  if (row?.sso !== true || headers.length !== 1 || headers[0]!.name !== ORIGIN_HEADER || headers[0]!.value !== originSecret) {
    // This call replaces the whole list of headers, and its answer echoes it: nothing of it is read.
    await edge(cfg, 'POST', `/v1/resource/${id}`, { sso: true, headers: [{ name: ORIGIN_HEADER, value: originSecret }] })
    did.push('the SSO and the origin header set')
  }
  return `resource ${id}, ${did.length ? did.join(', ') : 'as it should be already'}`
}

/** The issue's resource deleted, and no other. False when there was none. */
export async function unpublish(cfg: Config, name: string): Promise<boolean> {
  mustBeIssueName(cfg, name)
  const id = (await resources(cfg)).get(name)
  if (id === undefined) return false
  await edge(cfg, 'DELETE', `/v1/resource/${id}`)
  return true
}

/** Runs a command that is no secret's and no test's to stand in for (cp, git). */
async function exec(cmd: string[], cwd?: string): Promise<Ran> {
  const p = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  return { code: await p.exited, out: out + err }
}

async function must(cfg: Config, cmd: string[]): Promise<Ran> {
  const ran = await cfg.system(cmd)
  if (ran.code !== 0) throw new Error(`${cmd.join(' ')} failed (${ran.code}): ${ran.out.trim()}`)
  return ran
}

/** The ports of every other issue's instance, as their .env files have them. */
async function othersPorts(cfg: Config, n: number): Promise<number[]> {
  const names = await readdir(cfg.worktrees).catch(() => [] as string[])
  const files = names.filter((d) => /^apps-builder-is-\d+$/.test(d) && d !== `apps-builder-is-${n}`).map((d) => join(cfg.worktrees, d, '.env'))
  return (await Promise.all(files.map(async (f) => portsIn(parseEnv(await readText(f)))))).flat()
}

/**
 * The instance's three ports: those its .env already has, so a second `up` writes the same file, else the
 * first three in a row from 20000 that are nobody's (RESERVED, dev's, another instance's) and free now.
 */
async function portsFor(cfg: Config, n: number, current: Map<string, string>, dev: Map<string, string>): Promise<Ports> {
  const taken = new Set([...RESERVED, ...portsIn(dev), ...(await othersPorts(cfg, n))])
  const [ui, api, previews] = ['VITE_PORT', 'PORT', 'PREVIEW_PORT'].map((k) => Number(unquote(current.get(k))))
  if ([ui, api, previews].every((p) => p! >= FIRST_PORT && p! <= LAST_PORT && !taken.has(p!))) return { ui: ui!, api: api!, previews: previews! }
  for (let base = FIRST_PORT; base + 2 <= LAST_PORT; base += 3) {
    const three = [base, base + 1, base + 2]
    if (three.some((p) => taken.has(p))) continue
    if ((await Promise.all(three.map((p) => cfg.portFree(p)))).every(Boolean)) return { ui: base, api: base + 1, previews: base + 2 }
  }
  throw new Error(`no three free ports in a row between ${FIRST_PORT} and ${LAST_PORT}`)
}

/** The preview image for this template lock: there, tagged from dev's when dev's has that lock, or built. */
async function imageFor(cfg: Config, tree: string, dev: Map<string, string>): Promise<{ image: string; how: string }> {
  const lock = new Bun.CryptoHasher('sha256').update(await Bun.file(join(tree, 'template', 'bun.lock')).arrayBuffer()).digest('hex')
  const image = `localhost/apps-builder-preview:lock-${lock.slice(0, 12)}`
  if ((await cfg.system(['podman', 'image', 'exists', image])).code === 0) return { image, how: 'there already' }
  const devImage = unquote(dev.get('AB_PREVIEW_IMAGE')) || DEV_IMAGE
  const devLock = await cfg.system(['podman', 'image', 'inspect', '--format', '{{index .Labels "ab.lock"}}', devImage])
  if (devLock.code === 0 && devLock.out.trim() === lock) {
    await must(cfg, ['podman', 'tag', devImage, image])
    return { image, how: `tagged from ${devImage}, which has this lock` }
  }
  // As scripts/check-preview.ts builds its own: this tree's Dockerfile and template.
  await must(cfg, ['podman', 'build', '-q', '-f', join(tree, 'deploy', 'preview.Dockerfile'), '--build-arg', `AB_LOCK=${lock}`, '-t', image, tree])
  return { image, how: 'built for this lock' }
}

/** dev's projects as they are now, with their chats and versions, without .data (the databases' files). */
async function copyProjects(from: string, to: string): Promise<number> {
  const partial = `${to}.partial`
  await rm(partial, { recursive: true, force: true })
  await mkdir(partial, { recursive: true })
  const entries = (await readdir(from)).filter((e) => e !== '.data')
  if (entries.length) {
    // --reflink: /home is btrfs, so the copy costs no disk until it diverges. dev's files are only read.
    const ran = await exec(['cp', '-a', '--reflink=auto', ...entries.map((e) => join(from, e)), partial])
    if (ran.code !== 0) {
      await rm(partial, { recursive: true, force: true })
      throw new Error(`copying ${from} failed: ${ran.out.trim()}`)
    }
  }
  // Whole or not at all: a copy cut short is never taken for the instance's projects.
  await rename(partial, to)
  return entries.filter((e) => !e.startsWith('.')).length
}

/** Whether the branch checked out in `tree` has contract 1: the suffix and the bind address. */
async function hasContract1(tree: string): Promise<boolean> {
  return existsSync(join(tree, 'server', 'preview-host.ts')) && (await readText(join(tree, 'server', 'api.ts'))).includes('AB_BIND_ADDRESS')
}

async function branchOf(tree: string): Promise<string> {
  const branch = (await exec(['git', '-C', tree, 'branch', '--show-current'])).out.trim()
  if (branch && !branch.includes('fatal')) return branch
  const sha = await exec(['git', '-C', tree, 'rev-parse', '--short', 'HEAD'])
  return sha.code === 0 ? `detached at ${sha.out.trim()}` : 'no branch'
}

export async function up(n: number, cfg: Config): Promise<void> {
  const tree = treeOf(cfg, n)
  const unit = unitOf(n)
  const say = (line: string) => cfg.say(`is-${n}: ${line}`)
  if (!existsSync(tree)) throw new Error(`is-${n}: no worktree at ${tree}. Make it first: git -C ~/Codes/apps-builder worktree add ${tree} -b <branch> origin/main`)
  if (!(await hasContract1(tree)))
    throw new Error(`is-${n}: the branch checked out in ${tree} (${await branchOf(tree)}) has no AB_PREVIEW_SUFFIX nor AB_BIND_ADDRESS (server/preview-host.ts): rebase it on main, then run up again`)
  if (!existsSync(join(tree, 'node_modules'))) throw new Error(`is-${n}: ${tree} has no node_modules: run bun install there first`)
  say(`worktree ${tree}, ${await branchOf(tree)}`)

  const dev = parseEnv(await readText(cfg.devEnv))
  const missing = SHARED.filter((k) => !unquote(dev.get(k)))
  if (missing.length) throw new Error(`is-${n}: ${cfg.devEnv} has no ${missing.join(' nor ')}`)
  const devProjects = unquote(dev.get('AB_PROJECTS_DIR')) || join(homedir(), 'Deployments', 'apps-builder', 'projects')
  if (!existsSync(devProjects)) throw new Error(`is-${n}: dev's projects directory ${devProjects} is not there`)

  const envFile = join(tree, '.env')
  const before = await readText(envFile)
  const ports = await portsFor(cfg, n, parseEnv(before), dev)
  const { image, how } = await imageFor(cfg, tree, dev)
  say(`preview image ${image}, ${how}`)

  const projects = projectsOf(cfg, n)
  if (existsSync(projects)) say(`projects kept as they are, in ${projects}`)
  else {
    await mkdir(cfg.instances, { recursive: true })
    const count = await copyProjects(devProjects, projects)
    say(`${count} projects copied from ${devProjects}, without their databases' files, to ${projects}`)
  }

  const own: Record<string, string | number> = {
    PORT: ports.api,
    PREVIEW_PORT: ports.previews,
    VITE_PORT: ports.ui,
    AB_DEV_HOST: `is-${n}.${cfg.domain}`,
    AB_PREVIEW_DOMAIN: `preview.${cfg.domain}`,
    AB_PREVIEW_SUFFIX: `is-${n}`,
    COOKIE_DOMAIN: `.${cfg.domain}`,
    AB_PROJECTS_DIR: projects,
    AB_BIND_ADDRESS: '127.0.0.1',
    AB_PREVIEW_IMAGE: image,
  }
  const text = [
    `# Issue ${n}'s instance, written by \`bun run instance up ${n}\` from ${cfg.devEnv}; \`down\` removes it.`,
    `# dev's lines first, as that file has them; then the instance's own.`,
    ...[...dev].filter(([k]) => !OWN.includes(k)).map(([k, v]) => `${k}=${v}`),
    ...OWN.map((k) => `${k}=${own[k]}`),
    '',
  ].join('\n')
  const changed = text !== before
  if (changed) {
    const tmp = `${envFile}.${process.pid}`
    await writeFile(tmp, text, { mode: 0o600 })
    await chmod(tmp, 0o600)
    await rename(tmp, envFile)
  }
  say(`.env ${changed ? 'written' : 'unchanged'} (readable by its owner only): ui ${ports.ui}, api ${ports.api}, previews ${ports.previews}, all on 127.0.0.1`)

  const installed = join(cfg.unitDir, 'apps-builder-dev@.service')
  const template = await Bun.file(cfg.unitTemplate).text()
  if ((await readText(installed)) !== template) {
    await mkdir(cfg.unitDir, { recursive: true })
    await writeFile(installed, template)
    await must(cfg, ['systemctl', '--user', 'daemon-reload'])
    say(`unit template installed: ${installed}`)
  }
  const active = (await cfg.system(['systemctl', '--user', 'is-active', '--quiet', unit])).code === 0
  // Enabled, so that it comes back after a reboot; a no-op when it already is, and runs.
  await must(cfg, ['systemctl', '--user', 'enable', '--now', unit])
  // bun reads .env once: a changed one takes a restart.
  if (active && changed) await must(cfg, ['systemctl', '--user', 'restart', unit])
  say(active ? (changed ? `${unit} restarted, its .env having changed` : `${unit} already running`) : `${unit} started`)

  const secret = unquote(dev.get('AB_ORIGIN_SECRET'))!
  const deadline = Date.now() + cfg.waitMs
  while (!(await cfg.answers(n, secret))) {
    if (Date.now() > deadline)
      throw new Error(`is-${n}: no answer through the gateway (127.0.0.1:${cfg.gatewayPort}) in ${Math.round(cfg.waitMs / 1000)} s. Its log: journalctl --user -u ${unit}`)
    await Bun.sleep(1000)
  }
  say(`answers on dc0 through the gateway (:${cfg.gatewayPort})`)

  // The instance stays up whatever the edge says: it is the address that is missing then, and the command fails.
  const name = `is-${n}.${cfg.domain}`
  const notPublic = (why: string) => new Error(`is-${n}: up on dc0, but its address ${addressOf(cfg, n)} is not public: ${why}. The instance stays up; run up again once that is put right`)
  try {
    say(`at the edge: ${await publish(cfg, name, secret)}`)
  } catch (e) {
    throw notPublic((e as Error).message)
  }
  const until = Date.now() + cfg.publishWaitMs
  while (!(await cfg.published(n))) {
    if (Date.now() > until) throw notPublic(`its resource is there, but the address did not answer the SSO's redirect under a valid certificate in ${Math.round(cfg.publishWaitMs / 1000)} s`)
    await Bun.sleep(1000)
  }
  say(`up at ${addressOf(cfg, n)}, behind the SSO`)
}

export async function down(n: number, cfg: Config): Promise<void> {
  const unit = unitOf(n)
  const say = (line: string) => cfg.say(`is-${n}: ${line}`)
  // The address first, so that nobody is sent to an instance on its way out. An edge that cannot be asked does
  // not keep the instance up: everything on dc0 goes, and the command fails at its end, naming what is left.
  let left: string | undefined
  try {
    say((await unpublish(cfg, `is-${n}.${cfg.domain}`)) ? `its resource at the edge deleted: ${addressOf(cfg, n)} is no longer public` : 'no resource at the edge to delete')
  } catch (e) {
    left = (e as Error).message
    say(`its resource at the edge could not be deleted (${left}): going on with what is on dc0`)
  }
  // Quiet when it was never installed or never up: down works whatever is left.
  const stopped = await cfg.system(['systemctl', '--user', 'disable', '--now', unit])
  say(stopped.code === 0 ? `${unit} stopped and disabled` : `${unit}: nothing to stop (${stopped.out.trim().split('\n')[0]})`)
  const projects = projectsOf(cfg, n)
  // Its server stops its own pods on the way out; whatever a hard kill left goes too.
  await cfg.removePods(instanceId(projects))
  say(`no pod, volume or network of instance ${instanceId(projects)} left`)
  if (existsSync(projects)) {
    // The databases' files belong to a uid of the pod's, which only podman unshare can remove.
    if (existsSync(join(projects, '.data'))) await must(cfg, ['podman', 'unshare', 'rm', '-rf', join(projects, '.data')])
    await rm(projects, { recursive: true, force: true })
    say(`projects removed: ${projects}`)
  } else say('no projects to remove')
  await rm(`${projects}.partial`, { recursive: true, force: true })
  const envFile = join(treeOf(cfg, n), '.env')
  const env = parseEnv(await readText(envFile))
  if (!existsSync(envFile)) say('no .env to remove')
  else if (unquote(env.get('AB_PREVIEW_SUFFIX')) !== `is-${n}`) say(`${envFile} left as it is: it is not the one up wrote (no AB_PREVIEW_SUFFIX=is-${n})`)
  else {
    await rm(envFile)
    say(`.env removed: ${envFile}`)
  }
  if (left) throw new Error(`is-${n}: down on dc0, but its resource may still be at the edge: ${left}. Run down again once the edge answers`)
  say('down')
}

export async function list(cfg: Config): Promise<void> {
  const units = new Map<number, string>()
  const listed = await cfg.system(['systemctl', '--user', 'list-units', '--all', '--plain', '--no-legend', '--full', 'apps-builder-dev@is-*.service'])
  for (const line of listed.out.split('\n')) {
    const m = line.trim().match(/^apps-builder-dev@is-(\d+)\.service\s+\S+\s+(\S+)/)
    if (m) units.set(Number(m[1]), m[2]!)
  }
  const trees = new Set<number>()
  for (const d of await readdir(cfg.worktrees).catch(() => [] as string[])) {
    const m = d.match(/^apps-builder-is-(\d+)$/)
    if (m && unquote(parseEnv(await readText(join(cfg.worktrees, d, '.env'))).get('AB_PREVIEW_SUFFIX')) === `is-${m[1]}`) trees.add(Number(m[1]))
  }
  const projects = new Set<number>()
  for (const d of await readdir(cfg.instances).catch(() => [] as string[])) {
    const m = d.match(/^is-(\d+)$/)
    if (m) projects.add(Number(m[1]))
  }
  // The issues that have a resource at the edge, or undefined when the edge cannot be asked.
  let published: Set<number> | undefined
  try {
    published = new Set([...(await resources(cfg)).keys()].map((name) => issueOfName(cfg, name)).filter((i) => i !== undefined))
  } catch (e) {
    cfg.say(`the edge could not be asked which addresses are public: ${(e as Error).message}`)
  }
  const issues = [...new Set([...units.keys(), ...trees, ...projects, ...(published ?? [])])].sort((a, b) => a - b)
  if (!issues.length) return cfg.say('no instance is up')
  for (const n of issues) {
    const state = units.get(n) ?? 'inactive'
    const up = state === 'active'
    const tree = treeOf(cfg, n)
    const hasTree = existsSync(tree)
    const half = [
      up && !hasTree && `a unit with no worktree (${unitOf(n)})`,
      up && !projects.has(n) && 'a unit with no projects',
      !up && projects.has(n) && `projects with no unit running (${projectsOf(cfg, n)})`,
      !up && trees.has(n) && `a .env with no unit running (${join(tree, '.env')})`,
      up && published && !published.has(n) && 'an instance with no resource at the edge: its address is not public',
      !up && published?.has(n) && 'a resource at the edge with no instance',
    ].filter(Boolean)
    const since = up ? (await cfg.system(['systemctl', '--user', 'show', unitOf(n), '-p', 'ActiveEnterTimestamp', '--value'])).out.trim() : ''
    const branch = hasTree ? await branchOf(tree) : 'no worktree'
    cfg.say(
      `is-${n}  ${addressOf(cfg, n)}  ${branch}  ${up ? `up since ${since}` : `unit ${state}`}` + (half.length ? `  · half there: ${half.join('; ')}` : ''),
    )
  }
}

/** The command as it runs on dc0. */
export function dc0(): Config {
  const home = homedir()
  const gatewayPort = Number(Bun.env.AB_GATEWAY_PORT ?? 8799)
  const domain = Bun.env.AB_GATEWAY_DOMAIN ?? 'ab-dev.example.net'
  return {
    devEnv: join(home, 'Codes', 'apps-builder', '.env'),
    worktrees: Bun.env.AB_WORKTREES ?? join(home, 'Codes', 'worktrees'),
    instances: join(home, 'Deployments', 'apps-builder', 'instances'),
    unitDir: join(home, '.config', 'systemd', 'user'),
    unitTemplate: join(import.meta.dir, '..', 'deploy', 'apps-builder-dev@.service'),
    domain,
    gatewayPort,
    system: (cmd) => exec(cmd),
    // removeAll() reads only its instance id: the data root is down's to remove, through podman unshare.
    removePods: (id) => makePodman(id, '').removeAll(),
    async portFree(port) {
      try {
        Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } }).stop(true)
        return true
      } catch {
        return false
      }
    },
    async answers(issue, originSecret) {
      const headers = { host: `is-${issue}.${domain}`, 'x-ab-origin': originSecret }
      const ok = (path: string) =>
        fetch(`http://127.0.0.1:${gatewayPort}${path}`, { headers, redirect: 'manual', signal: AbortSignal.timeout(5000) }).then(
          (r) => r.status === 200,
          () => false,
        )
      return (await ok('/')) && (await ok('/api/health'))
    },
    say: (line) => console.log(line),
    waitMs: 120_000,
    edgeZone: 'example.net',
    edgeDomainId: 'domain2',
    gatewayAddress: `${Bun.env.AB_GATEWAY_ADDRESS ?? '192.168.100.70'}:${gatewayPort}`,
    pangolin: overSsh(Bun.env.AB_EDGE_HOST ?? 'infra02'),
    async published(issue) {
      // fetch refuses a certificate that is not valid for the name: only the SSO's own redirect counts.
      const r = await fetch(`https://is-${issue}.${domain}/`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) }).catch(() => undefined)
      return !!r && [302, 307].includes(r.status) && (r.headers.get('location') ?? '').includes('/auth/resource/')
    },
    publishWaitMs: 90_000,
  }
}

const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

/**
 * the SSO proxy's Integration API as the edge host reaches it: its key in that host's
 * ~/Deployments/pangolin/.env, the API on the pangolin container's port 3003, in podman's network namespace.
 * The script is one brace group, so bash has read all of it before sed starts: what follows it on stdin is the
 * request's body. The key goes to curl through a file descriptor and never leaves that host; the body, which
 * may carry the origin header's value, is on no command line, here or there.
 */
export function overSsh(host: string): the SSO proxy {
  return async (method, path, body) => {
    const script = `{
set -euo pipefail
M=${sh(method)} P=${sh(path)}
source ~/Deployments/pangolin/.env
PIP=$(podman inspect pangolin --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')
sed "s/\\"__SITE__\\"/$PANGOLIN_SITE_ID/" | podman unshare --rootless-netns curl -sS -m 20 -w '\\n%{http_code}' -X "$M" \\
  -H @<(printf 'Authorization: Bearer %s\\n' "$PANGOLIN_API_KEY") -H 'Content-Type: application/json' \\
  --data-binary @- "http://$PIP:3003\${P//__ORG__/$PANGOLIN_ORG_ID}"
}
`
    const p = Bun.spawn(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host, 'bash -s'], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    p.stdin.write(script + (body === undefined ? '' : JSON.stringify(body)))
    p.stdin.end()
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
    const code = await p.exited
    const cut = out.lastIndexOf('\n')
    const status = Number(out.slice(cut + 1))
    // ssh's and curl's own words (no route, a refused login, a timeout): they carry no body.
    if (code !== 0 || !Number.isInteger(status) || status < 100) throw new Error(`the edge (${host}) could not be asked: ${err.trim().split('\n').at(-1) || `ssh ended with ${code}`}`)
    let answer: { data?: unknown; message?: string } = {}
    try {
      answer = JSON.parse(out.slice(0, cut))
    } catch {}
    return { status, data: answer.data, message: typeof answer.message === 'string' ? answer.message : undefined }
  }
}

if (import.meta.main) {
  const [verb, arg] = Bun.argv.slice(2)
  try {
    if (verb === 'up') await up(issueNumber(arg), dc0())
    else if (verb === 'down') await down(issueNumber(arg), dc0())
    else if (verb === 'list') await list(dc0())
    else throw new Error('usage: bun run instance up <N> | down <N> | list')
  } catch (e) {
    console.error((e as Error).message)
    process.exit(1)
  }
}
