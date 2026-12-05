/**
 * scripts/instance.ts without systemd or podman: what `up`, `down` and `list` write, and what they would run,
 * in a scratch directory with a dev of its own (a .env, two projects with versions and a chat, a database's
 * files) and worktrees made up for the occasion. cp and git are real.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { beforeEach, expect, test } from 'bun:test'
import { instanceId } from '../server/backend'
import { type Config, RESERVED, down, list, parseEnv, up } from '../scripts/instance'
import { TMP } from './fixtures'

const ROOT = join(TMP, 'instance')
rmSync(ROOT, { recursive: true, force: true })
const DEV_ENV = join(ROOT, 'apps-builder', '.env')
const DEV_PROJECTS = join(ROOT, 'dev-projects')
const WORKTREES = join(ROOT, 'worktrees')
const INSTANCES = join(ROOT, 'instances')
const KEY = 'sk-or-v1-made-up-key-0123456789'
const ORIGIN = 'made-up-origin-secret-4f1c'
const PREVIEW = 'made-up-preview-secret-9b2e'
const LOCK = 'lock A\n'
const IMAGE = `localhost/apps-builder-preview:lock-${createHash('sha256').update(LOCK).digest('hex').slice(0, 12)}`

const git = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd })
  if (p.exitCode !== 0) throw new Error(p.stderr.toString())
  return p.stdout.toString().trim()
}
const write = (file: string, text: string) => (mkdirSync(join(file, '..'), { recursive: true }), writeFileSync(file, text))

// dev: its .env, its projects with their versions and chats, and a database's files under .data.
write(
  DEV_ENV,
  [
    '# dev',
    'PORT=8797',
    'PREVIEW_PORT=8798',
    'AB_DEV_HOST=apps-builder.dev.example.net',
    'AB_PREVIEW_DOMAIN=preview.apps-builder.dev.example.net',
    'COOKIE_DOMAIN=.apps-builder.dev.example.net',
    `AB_PREVIEW_SECRET="${PREVIEW}"`,
    `AB_PROJECTS_DIR=${DEV_PROJECTS}`,
    '',
    `OPENROUTER_API_KEY=${KEY}`,
    `AB_ORIGIN_SECRET=${ORIGIN}`,
    '',
  ].join('\n'),
)
for (const [slug, versions] of [['guestbook', 2], ['tetris', 1]] as const) {
  const dir = join(DEV_PROJECTS, slug)
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q', '-b', 'main')
  for (let v = 1; v <= versions; v++) {
    write(join(dir, 'src', 'App.tsx'), `export default () => <h1>${slug} v${v}</h1>\n`)
    write(join(dir, '.apps-builder', 'chat.json'), JSON.stringify([{ role: 'user', text: `make ${slug} v${v}` }]))
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', `turn ${v}`)
  }
}
write(join(DEV_PROJECTS, '.shots', 'guestbook.png'), 'png')
write(join(DEV_PROJECTS, '.folders.json'), '{}')
write(join(DEV_PROJECTS, '.data', 'guestbook', 'pg', 'PG_VERSION'), '17\n')

/** A worktree as `git worktree add` and `bun install` leave it; `contract1: false` is a branch from before it. */
function tree(n: number, contract1 = true): string {
  const dir = join(WORKTREES, `apps-builder-is-${n}`)
  write(join(dir, 'server', 'api.ts'), contract1 ? 'const BIND = Bun.env.AB_BIND_ADDRESS\n' : 'Bun.serve({ port })\n')
  if (contract1) write(join(dir, 'server', 'preview-host.ts'), 'export {}\n')
  write(join(dir, 'template', 'bun.lock'), LOCK)
  write(join(dir, 'deploy', 'preview.Dockerfile'), 'FROM scratch\n')
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  git(dir, 'init', '-q', '-b', `feature-${n}`)
  git(dir, 'add', '-A')
  git(dir, 'commit', '-q', '-m', 'start')
  return dir
}

/** Every file under these directories, by its path, with a hash of its bytes. */
function snapshot(...dirs: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (root: string, dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(root, p)
      else out[`${root}:${relative(root, p)}`] = createHash('sha256').update(readFileSync(p)).digest('hex')
    }
  }
  for (const d of dirs) walk(d, d)
  return out
}
const DEV_BEFORE = snapshot(join(ROOT, 'apps-builder'), DEV_PROJECTS)

/** What ran and what was said in this test; and over the whole file, for the secrets' check. */
let ran: string[][] = []
let said: string[] = []
const everRan: string[][] = []
const everSaid: string[] = []
const active = new Set<string>()
const images = new Set<string>()
const busy = new Set<number>()
const podsRemoved: string[] = []
beforeEach(() => {
  ran = []
  said = []
})

const cfg: Config = {
  devEnv: DEV_ENV,
  worktrees: WORKTREES,
  instances: INSTANCES,
  unitDir: join(ROOT, 'units'),
  unitTemplate: join(import.meta.dir, '..', 'deploy', 'apps-builder-dev@.service'),
  domain: 'ab-dev.example.net',
  gatewayPort: 8799,
  async system(cmd) {
    ran.push(cmd)
    everRan.push(cmd)
    const ok = { code: 0, out: '' }
    const unit = cmd.at(-1)!
    if (cmd[0] === 'podman') {
      if (cmd[1] === 'image' && cmd[2] === 'exists') return { code: images.has(unit) ? 0 : 1, out: '' }
      if (cmd[1] === 'image' && cmd[2] === 'inspect') return { code: 0, out: 'another lock\n' }
      if (cmd[1] === 'build') images.add(cmd[cmd.indexOf('-t') + 1]!)
      if (cmd[1] === 'unshare') rmSync(unit, { recursive: true, force: true })
      return ok
    }
    if (cmd.includes('is-active')) return { code: active.has(unit) ? 0 : 3, out: '' }
    if (cmd.includes('enable')) active.add(unit)
    if (cmd.includes('disable')) active.delete(unit)
    if (cmd.includes('list-units')) return { code: 0, out: [...active].map((u) => `${u} loaded active running apps-builder`).join('\n') }
    if (cmd.includes('show')) return { code: 0, out: 'Tue 2026-12-01 23:40:00 CET\n' }
    return ok
  },
  async removePods(id) {
    podsRemoved.push(id)
  },
  portFree: async (port) => !busy.has(port),
  answers: async () => true,
  say(line) {
    said.push(line)
    everSaid.push(line)
  },
  waitMs: 1000,
}

const envOf = (n: number) => parseEnv(readFileSync(join(WORKTREES, `apps-builder-is-${n}`, '.env'), 'utf8'))
const portsOf = (n: number) => ['VITE_PORT', 'PORT', 'PREVIEW_PORT'].map((k) => Number(envOf(n).get(k)))
const has = (cmd: string[]) => ran.some((c) => c.join(' ') === cmd.join(' '))

test('the `.env` written for issue 131 has dev’s key and secrets, and its own ports, names, projects directory, bind address and image: none of dev’s values for those', async () => {
  tree(131)
  await up(131, cfg)
  const file = join(WORKTREES, 'apps-builder-is-131', '.env')
  expect(statSync(file).mode & 0o777).toBe(0o600)
  const text = readFileSync(file, 'utf8')
  const env = parseEnv(text)
  const dev = parseEnv(readFileSync(DEV_ENV, 'utf8'))
  expect(env.get('OPENROUTER_API_KEY')).toBe(KEY)
  expect(env.get('AB_ORIGIN_SECRET')).toBe(ORIGIN)
  expect(env.get('AB_PREVIEW_SECRET')).toBe(`"${PREVIEW}"`)
  expect(Object.fromEntries([...env].filter(([k]) => !['OPENROUTER_API_KEY', 'AB_ORIGIN_SECRET', 'AB_PREVIEW_SECRET', 'PORT', 'PREVIEW_PORT', 'VITE_PORT'].includes(k)))).toEqual({
    AB_DEV_HOST: 'is-131.ab-dev.example.net',
    AB_PREVIEW_DOMAIN: 'preview.ab-dev.example.net',
    AB_PREVIEW_SUFFIX: 'is-131',
    COOKIE_DOMAIN: '.ab-dev.example.net',
    AB_PROJECTS_DIR: join(INSTANCES, 'is-131'),
    AB_BIND_ADDRESS: '127.0.0.1',
    AB_PREVIEW_IMAGE: IMAGE,
  })
  for (const k of ['PORT', 'PREVIEW_PORT', 'AB_DEV_HOST', 'AB_PREVIEW_DOMAIN', 'COOKIE_DOMAIN', 'AB_PROJECTS_DIR']) expect(env.get(k)).not.toBe(dev.get(k))
  // One line per name: dev's PORT replaced, not followed by a second one bun would also read.
  const names = text.split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => l.split('=')[0])
  expect(names.length).toBe(new Set(names).size)
  // The image built for this lock, as check-preview builds its own; the unit installed, enabled and started.
  expect(ran.find((c) => c[1] === 'build')).toEqual([
    'podman', 'build', '-q', '-f', join(WORKTREES, 'apps-builder-is-131', 'deploy', 'preview.Dockerfile'),
    '--build-arg', `AB_LOCK=${createHash('sha256').update(LOCK).digest('hex')}`, '-t', IMAGE, join(WORKTREES, 'apps-builder-is-131'),
  ])
  expect(readFileSync(join(ROOT, 'units', 'apps-builder-dev@.service'), 'utf8')).toBe(readFileSync(cfg.unitTemplate, 'utf8'))
  expect(has(['systemctl', '--user', 'daemon-reload'])).toBe(true)
  expect(has(['systemctl', '--user', 'enable', '--now', 'apps-builder-dev@is-131.service'])).toBe(true)
  expect(said.at(-1)).toBe("is-131: up at https://is-131.ab-dev.example.net: on dc0's loopback through the gateway (:8799) until the edge publishes it")
})

test('two issues never get the same port, nor dev’s (5173, 8797, 8798), nor staging’s defaults (8787, 8788), nor the check suite’s (8897, 8898, for as long as #105 has not freed them)', async () => {
  busy.add(20003) // something else on dc0 holds it now
  tree(132)
  tree(133)
  await up(132, cfg)
  await up(133, cfg)
  busy.clear()
  const all = [131, 132, 133].flatMap(portsOf)
  expect(new Set(all).size).toBe(9)
  for (const p of [5173, 8797, 8798, 8787, 8788, 8897, 8898, 8799]) {
    expect(RESERVED).toContain(p)
    expect(all).not.toContain(p)
  }
  expect(all).not.toContain(20003)
  for (const p of all) expect(p >= 20000 && p < 32768).toBe(true)
})

test('the copy has each of dev’s projects with its versions and its chat, and no database’s files; dev’s directory is as it was', async () => {
  const copy = join(INSTANCES, 'is-131')
  for (const slug of ['guestbook', 'tetris']) {
    expect(git(join(copy, slug), 'log', '--format=%s')).toBe(git(join(DEV_PROJECTS, slug), 'log', '--format=%s'))
    expect(readFileSync(join(copy, slug, '.apps-builder', 'chat.json'), 'utf8')).toBe(readFileSync(join(DEV_PROJECTS, slug, '.apps-builder', 'chat.json'), 'utf8'))
    expect(git(join(copy, slug), 'status', '--porcelain')).toBe('')
  }
  expect(git(join(copy, 'guestbook'), 'log', '--format=%s')).toBe('turn 2\nturn 1')
  expect(existsSync(join(copy, '.shots', 'guestbook.png'))).toBe(true)
  expect(existsSync(join(copy, '.data'))).toBe(false)
  expect(existsSync(`${copy}.partial`)).toBe(false)
  expect(snapshot(join(ROOT, 'apps-builder'), DEV_PROJECTS)).toEqual(DEV_BEFORE)
})

test('`up` a second time writes the same `.env` and leaves the projects alone', async () => {
  const file = join(WORKTREES, 'apps-builder-is-131', '.env')
  const first = readFileSync(file, 'utf8')
  const copy = join(INSTANCES, 'is-131')
  // What the instance did meanwhile: a project made, one deleted.
  write(join(copy, 'made-there', 'index.html'), 'x')
  rmSync(join(copy, 'tetris'), { recursive: true })
  await up(131, cfg)
  expect(readFileSync(file, 'utf8')).toBe(first)
  expect(existsSync(join(copy, 'made-there'))).toBe(true)
  expect(existsSync(join(copy, 'tetris'))).toBe(false)
  expect(ran.some((c) => ['build', 'tag', 'restart', 'daemon-reload'].some((w) => c.includes(w)))).toBe(false)
  expect(said).toContain('is-131: apps-builder-dev@is-131.service already running')
  // dev's key changed since: the file follows, and the running instance is restarted to read it.
  const dev = readFileSync(DEV_ENV, 'utf8')
  writeFileSync(DEV_ENV, dev.replace(KEY, `${KEY}-rotated`))
  try {
    await up(131, cfg)
    expect(envOf(131).get('OPENROUTER_API_KEY')).toBe(`${KEY}-rotated`)
    expect(portsOf(131)).toEqual(['VITE_PORT', 'PORT', 'PREVIEW_PORT'].map((k) => Number(parseEnv(first).get(k))))
    expect(has(['systemctl', '--user', 'restart', 'apps-builder-dev@is-131.service'])).toBe(true)
  } finally {
    writeFileSync(DEV_ENV, dev)
    await up(131, cfg)
  }
})

test('`up` for a number with no worktree, or for a branch without the suffix’s code, is refused, saying which', async () => {
  expect(up(140, cfg)).rejects.toThrow(`is-140: no worktree at ${join(WORKTREES, 'apps-builder-is-140')}`)
  tree(141, false)
  expect(up(141, cfg)).rejects.toThrow(
    `is-141: the branch checked out in ${join(WORKTREES, 'apps-builder-is-141')} (feature-141) has no AB_PREVIEW_SUFFIX nor AB_BIND_ADDRESS (server/preview-host.ts): rebase it on main`,
  )
  await Bun.sleep(50)
  expect(existsSync(join(WORKTREES, 'apps-builder-is-141', '.env'))).toBe(false)
  expect(existsSync(join(INSTANCES, 'is-141'))).toBe(false)
  expect(ran).toEqual([])
})

test('`down` removes that issue’s projects and `.env`, and nothing of another issue’s or of dev’s', async () => {
  const copy = join(INSTANCES, 'is-132')
  // Its preview's database, made while it was up: files only podman unshare removes.
  write(join(copy, '.data', 'guestbook', 'pg', 'PG_VERSION'), '17\n')
  const others = snapshot(join(INSTANCES, 'is-131'), join(INSTANCES, 'is-133'))
  const othersEnv = [131, 133].map((n) => readFileSync(join(WORKTREES, `apps-builder-is-${n}`, '.env'), 'utf8'))
  await down(132, cfg)
  expect(existsSync(copy)).toBe(false)
  expect(existsSync(join(WORKTREES, 'apps-builder-is-132', '.env'))).toBe(false)
  expect(existsSync(join(WORKTREES, 'apps-builder-is-132', 'server', 'api.ts'))).toBe(true)
  expect(has(['systemctl', '--user', 'disable', '--now', 'apps-builder-dev@is-132.service'])).toBe(true)
  expect(has(['podman', 'unshare', 'rm', '-rf', join(copy, '.data')])).toBe(true)
  expect(podsRemoved.at(-1)).toBe(instanceId(copy))
  expect(podsRemoved).not.toContain(instanceId(DEV_PROJECTS))
  expect(snapshot(join(INSTANCES, 'is-131'), join(INSTANCES, 'is-133'))).toEqual(others)
  expect([131, 133].map((n) => readFileSync(join(WORKTREES, `apps-builder-is-${n}`, '.env'), 'utf8'))).toEqual(othersEnv)
  expect(snapshot(join(ROOT, 'apps-builder'), DEV_PROJECTS)).toEqual(DEV_BEFORE)
  // Again, with nothing up; then for an issue whose worktree is already gone.
  await down(132, cfg)
  rmSync(join(WORKTREES, 'apps-builder-is-133'), { recursive: true })
  await down(133, cfg)
  expect(existsSync(join(INSTANCES, 'is-133'))).toBe(false)
  // A .env that `up` did not write is left where it is.
  writeFileSync(join(WORKTREES, 'apps-builder-is-141', '.env'), 'PORT=1\n')
  await down(141, cfg)
  expect(readFileSync(join(WORKTREES, 'apps-builder-is-141', '.env'), 'utf8')).toBe('PORT=1\n')
})

test('`list` gives each instance’s issue, address, branch and since when, and what is half there', async () => {
  tree(160)
  await up(160, cfg)
  tree(161)
  await up(161, cfg)
  active.delete('apps-builder-dev@is-161.service') // stopped by hand: its projects and .env are still there
  said = []
  await list(cfg)
  expect(said).toContain('is-131  https://is-131.ab-dev.example.net  feature-131  up since Tue 2026-12-01 23:40:00 CET')
  expect(said).toContain('is-160  https://is-160.ab-dev.example.net  feature-160  up since Tue 2026-12-01 23:40:00 CET')
  expect(said.find((l) => l.startsWith('is-161'))).toBe(
    `is-161  https://is-161.ab-dev.example.net  feature-161  unit inactive  · half there: projects with no unit running (${join(INSTANCES, 'is-161')}); a .env with no unit running (${join(WORKTREES, 'apps-builder-is-161', '.env')})`,
  )
  // A unit whose worktree was removed under it.
  rmSync(join(WORKTREES, 'apps-builder-is-160'), { recursive: true })
  said = []
  await list(cfg)
  expect(said.find((l) => l.startsWith('is-160'))).toBe(
    'is-160  https://is-160.ab-dev.example.net  no worktree  up since Tue 2026-12-01 23:40:00 CET  · half there: a unit with no worktree (apps-builder-dev@is-160.service)',
  )
  for (const n of [131, 160, 161]) await down(n, cfg)
  said = []
  await list(cfg)
  expect(said).toEqual(['no instance is up'])
})

test('no secret is in what the command prints or on a command line it runs', () => {
  // Every line said and every command run in this file: up, the refusals, down and list.
  expect(everSaid.length).toBeGreaterThan(30)
  expect(everRan.length).toBeGreaterThan(30)
  const seen = [...everSaid, ...everRan.map((c) => c.join(' '))].join('\n')
  for (const secret of [KEY, ORIGIN, PREVIEW]) expect(seen).not.toContain(secret)
})
