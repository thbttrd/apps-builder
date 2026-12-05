/**
 * An issue's instance on dc0 (the design log, *An issue in development is served at its own address*): apps-builder
 * served from the issue's worktree, live, with ports, a projects directory, a preview image and pods of its own,
 * reached through the gateway (scripts/gateway.ts) at `https://is-<N>.ab-dev.example.net`.
 *
 *   bun run instance up 131      ~/Codes/worktrees/apps-builder-is-131 served; its address printed
 *   bun run instance down 131    its unit stopped, its pods, projects and .env gone
 *   bun run instance list        what is up, and what is half there
 *
 * main's: run from ~/Codes/apps-builder. It reads dev's .env and projects and changes neither, nor dev's unit.
 * No secret is printed or put on a command line: the .env is written from here, and the check through the
 * gateway sends the origin header from here. Until the edge publishes the subtree (thbttrd/homelab-infra#95,
 * then contract 4), the address answers on dc0's loopback only, through the gateway.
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
}

/** Ports no instance takes: dev's, staging's defaults, the check suite's (#105 frees those) and the gateway's. */
export const RESERVED = [5173, 8787, 8788, 8797, 8798, 8799, 8897, 8898]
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
  say(`up at ${addressOf(cfg, n)}: on dc0's loopback through the gateway (:${cfg.gatewayPort}) until the edge publishes it`)
}

export async function down(n: number, cfg: Config): Promise<void> {
  const unit = unitOf(n)
  const say = (line: string) => cfg.say(`is-${n}: ${line}`)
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
  const issues = [...new Set([...units.keys(), ...trees, ...projects])].sort((a, b) => a - b)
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
