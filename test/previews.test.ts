/**
 * A preview's life in previews.ts, its pod faked: backend.ts is mocked (run hands back the fake pod's
 * address, remove records the name), and the fake pod is one Bun.serve answering the control port and
 * vite as the real ones do. Under test: Stop, the reaper that stops a preview nobody uses, check_app starting
 * a stopped one, and a start moving a project to the template's dependencies (a real `bun install`, from
 * bun's cache or the registry).
 * mock.module holds for the whole `bun test` process: no other test file starts or stops a preview.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, mock, test } from 'bun:test'
import { TMP } from './fixtures'
import { chromePath } from '../server/shots'
import type { Project } from '../server/previews'
import type { Trashed } from '../server/trash'

const removed: string[] = []
/** removeData fails, as a PVC delete the API refuses does. */
let dataRefused = false
/** What was asked of the databases' volume: `rename <from> <to>` and `remove <key> <dataId>`. */
const dataCalls: string[] = []
/** The preview image's ab.lock label, as podman reads it: '' is an image with none, which is not asked more. */
let builtFrom = ''
const pod = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req) {
    const { pathname } = new URL(req.url)
    if (pathname === '/_ab/push') return new Response(null, { status: 204 })
    // The line's long poll, held until apps-builder lets go of it.
    if (pathname === '/_ab/line') return new Promise<Response>((r) => req.signal.addEventListener('abort', () => r(new Response(null, { status: 204 }))))
    return new Response('ok')
  },
})
const address = `http://127.0.0.1:${pod.port}`
mock.module('../server/backend', () => ({
  INSTANCE: 'unit',
  backend: {
    imageLock: async () => builtFrom,
    run: async () => ({ vite: address, control: address }),
    remove: async (name: string) => void removed.push(name),
    removeAll: async () => {},
    exited: () => new Promise<void>(() => {}),
    logs: async () => '',
    dataVolume: async () => undefined,
    removeData: async (key: string, dataId: string) => {
      if (dataRefused) throw new Error('delete data-x: 500 the API refused')
      dataCalls.push(`remove ${key} ${dataId}`)
    },
    renameData: async (from: string, to: string) => void dataCalls.push(`rename ${from} ${to}`),
  },
}))
const { addressOf, deleteProject, listProjects, projectOf, reapIdle, startPreview } = await import('../server/previews')
const { TRASH_MS, listTrash, reapTrash } = await import('../server/trash')
const { COMMIT, checkpoint, noteOutsideEdits } = await import('../server/git')
const { websocket } = await import('../server/dispatch')
const { app } = await import('../server/routes')
const { claimed } = await import('../server/agent')
const { tools } = await import('../server/tools')

/** A project as far as a start needs one: a package.json, and the template's lockfile. */
async function started(slug: string): Promise<string> {
  const dir = join(TMP, slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{}')
  copyFileSync(join(import.meta.dir, '..', 'template', 'bun.lock'), join(dir, 'bun.lock'))
  await startPreview(slug, false)
  return slug
}
const runs = async (slug: string) => (await projectOf(slug)).running
const never = () => false

test('Stop stops the preview, and answers the project as the listing now shows it', async () => {
  const slug = await started('stop-me')
  const r = await app.request(`/api/projects/${slug}/stop`, { method: 'POST' })
  expect(r.status).toBe(200)
  expect(((await r.json()) as { running: boolean }).running).toBe(false)
  expect(removed).toContain(`ab-unit-${slug}`)
})

test('Stop is refused while a turn runs on the project: its check_app would start it again', async () => {
  const slug = await started('mid-turn')
  const r = await claimed(slug, 'busy', async () => app.request(`/api/projects/${slug}/stop`, { method: 'POST' }))
  expect(r.status).toBe(409)
  expect(await runs(slug)).toBe(true)
})

test('the reaper stops a preview nobody uses, and only that one', async () => {
  const slug = await started('idle-app')
  await reapIdle(() => true, 0)
  expect(await runs(slug)).toBe(true) // a turn runs on it
  await reapIdle(never, 60_000)
  expect(await runs(slug)).toBe(true) // started a moment ago
  await reapIdle(never, 0)
  expect(await runs(slug)).toBe(false)
})

test('a request to the preview, or check_app, counts as use', async () => {
  const slug = await started('used-app')
  await Bun.sleep(40)
  addressOf(slug) // what the dispatcher and check_app call on every request
  await reapIdle(never, 30)
  expect(await runs(slug)).toBe(true)
  await Bun.sleep(40)
  await reapIdle(never, 30)
  expect(await runs(slug)).toBe(false)
})

test('an open HMR socket keeps it: a tab or a gallery card shows it', async () => {
  const slug = await started('watched-app')
  const ws = { data: { slug, target: `ws://127.0.0.1:${pod.port}/`, protocol: '', queue: [] }, send() {}, close() {} }
  websocket.open?.(ws as never)
  await reapIdle(never, 0)
  expect(await runs(slug)).toBe(true)
  websocket.close?.(ws as never, 1000, '')
  await reapIdle(never, 30)
  expect(await runs(slug)).toBe(true) // the tab closed just now: maybe a reload
  await Bun.sleep(40)
  await reapIdle(never, 30)
  expect(await runs(slug)).toBe(false)
})

test('check_app starts a stopped preview, as the Start button does, and its browser half looks at that one', async () => {
  // Stopped: a project that has never been started, as a dev restart leaves every one.
  const slug = 'checked-stopped'
  const dir = join(TMP, slug)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{}')
  copyFileSync(join(import.meta.dir, '..', 'template', 'bun.lock'), join(dir, 'bun.lock'))
  expect(await runs(slug)).toBe(false)
  const report = String(await tools(slug, dir).check_app.execute!({ path: '/', viewport: 'desktop', steps: [] }, { toolCallId: 'c', messages: [] } as never))
  expect(await runs(slug)).toBe(true)
  // Neither checkApp's sentence for a preview it was given no address of, nor the tool's for a start that failed.
  expect(report).not.toContain('not running, and it could not be started')
  expect(report).not.toContain('preview start failed')
  // The page it read is the started pod's: `preview: <its address>/ at desktop …`. Without a chromium, the
  // browser half says it could not check, and that is all this box can show.
  if (chromePath()) expect(report).toContain(`preview: ${address}/ at desktop`)
}, 60_000)

test("a delete whose database volume can't be removed keeps the project: nothing points at a lost volume", async () => {
  const slug = await started('keeps-its-data')
  dataRefused = true
  await expect(deleteProject(slug)).rejects.toThrow('the API refused')
  dataRefused = false
  expect(existsSync(join(TMP, slug, 'package.json'))).toBe(true)
  await deleteProject(slug) // and the retry goes through
  expect(existsSync(join(TMP, slug))).toBe(false)
})

// ── the trash ───────────────────────────────────────────────────────────────

/** A started project with a commit, a database's dataId and its pictures, as one that has run has. */
async function lived(slug: string): Promise<string> {
  const dir = join(TMP, slug)
  mkdirSync(join(dir, '.apps-builder'), { recursive: true })
  writeFileSync(join(dir, '.apps-builder', 'project.json'), JSON.stringify({ usd: 0.42, turns: 3, dataId: 'abcd1234' }))
  writeFileSync(join(dir, 'App.tsx'), 'v1')
  mkdirSync(join(TMP, '.shots', slug), { recursive: true })
  writeFileSync(join(TMP, '.shots', `${slug}.png`), 'card')
  writeFileSync(join(TMP, '.shots', slug, 'abc1234.png'), 'frame')
  await started(slug)
  Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
  await checkpoint(dir, 'turn 1: v1')
  return slug
}
const trash = async (slug: string) => {
  const r = await app.request(`/api/projects/${slug}/trash`, { method: 'POST' })
  expect(r.status).toBe(201)
  return (await r.json()) as Trashed
}
const putBack = (id: string) => app.request(`/api/trash/${id}/put-back`, { method: 'POST' })
const entry = (id: string, ...p: string[]) => join(TMP, '.trash', id, ...p)
const listed = async (slug: string) => (await listProjects()).some((p) => p.slug === slug)

test('a project moved to the trash is out of the listing and its pod is removed; its files, its pictures and its database volume are kept', async () => {
  const slug = await lived('trash-me')
  dataCalls.length = 0
  const t = await trash(slug)
  expect(t.slug).toBe(slug)
  expect(await listed(slug)).toBe(false)
  expect(removed).toContain(`ab-unit-${slug}`)
  expect(existsSync(join(TMP, slug))).toBe(false)
  expect(readFileSync(entry(t.id, 'project', 'App.tsx'), 'utf8')).toBe('v1')
  expect(readFileSync(entry(t.id, 'shot.png'), 'utf8')).toBe('card')
  expect(readFileSync(entry(t.id, 'frames', 'abc1234.png'), 'utf8')).toBe('frame')
  // Moved aside under podman, where the volume is named by the slug; never removed.
  expect(dataCalls).toEqual([`rename ${slug} .trash-${t.id}`])
  expect((await listTrash()).map((x) => x.id)).toContain(t.id)
})

test('put back, it is listed again, stopped, with its history and the same data id', async () => {
  const [t] = (await listTrash()).filter((x) => x.slug === 'trash-me')
  dataCalls.length = 0
  const r = await putBack(t!.id)
  expect(r.status).toBe(200)
  const p = (await r.json()) as Project
  expect([p.slug, p.running, p.dataId, p.usd, p.turns]).toEqual(['trash-me', false, 'abcd1234', 0.42, 3])
  expect(await listed('trash-me')).toBe(true)
  expect(Bun.spawnSync(['git', 'log', '--format=%s'], { cwd: join(TMP, 'trash-me') }).stdout.toString().trim()).toBe('turn 1: v1')
  expect(readFileSync(join(TMP, '.shots', 'trash-me.png'), 'utf8')).toBe('card')
  expect(dataCalls).toEqual([`rename .trash-${t!.id} trash-me`])
  expect(existsSync(entry(t!.id))).toBe(false)
})

test("a trashed project's name is free at once; put back under a name taken since, it comes back with -2", async () => {
  const t = await trash(await lived('reused'))
  // A new project of the name: what createProject's mkdir would find free.
  mkdirSync(join(TMP, 'reused'))
  writeFileSync(join(TMP, 'reused', 'package.json'), '{}')
  const p = (await (await putBack(t.id)).json()) as Project
  expect(p.slug).toBe('reused-2')
  expect(readFileSync(join(TMP, 'reused-2', 'App.tsx'), 'utf8')).toBe('v1')
  expect(readFileSync(join(TMP, 'reused', 'package.json'), 'utf8')).toBe('{}')
})

test('put back when its name and -2 to -9 are all taken, it stays in the trash and the 409 says why', async () => {
  const t = await trash(await lived('crowded'))
  for (const n of ['crowded', ...[2, 3, 4, 5, 6, 7, 8, 9].map((i) => `crowded-${i}`)]) mkdirSync(join(TMP, n), { recursive: true })
  const r = await putBack(t.id)
  expect(r.status).toBe(409)
  expect(((await r.json()) as { error: string }).error).toContain('are all taken')
  expect(existsSync(entry(t.id, 'project', 'App.tsx'))).toBe(true)
})

test('a trashed project is no project to the other routes: a start is a 404', async () => {
  const t = await trash(await lived('nowhere'))
  for (const [method, path] of [
    ['POST', 'start'],
    ['GET', 'archive'],
    ['GET', 'files'],
    ['GET', 'history'],
  ] as const) {
    expect([path, (await app.request(`/api/projects/nowhere/${path}`, { method })).status]).toEqual([path, 404])
  }
  expect(t.slug).toBe('nowhere')
})

test('after 30 days in the trash a project is removed for good, volume included; at 29 it is kept', async () => {
  const t = await trash(await lived('thirty-days'))
  dataCalls.length = 0
  await reapTrash(Date.parse(t.deletedAt) + TRASH_MS - 86_400_000)
  expect(existsSync(entry(t.id, 'project'))).toBe(true)
  expect(dataCalls).toEqual([])
  await reapTrash(Date.parse(t.deletedAt) + TRASH_MS)
  expect(existsSync(entry(t.id))).toBe(false)
  expect(dataCalls).toContain(`remove .trash-${t.id} abcd1234`)
})

test("a removal whose volume can't be removed leaves the project in the trash", async () => {
  const t = await trash(await lived('stubborn'))
  dataRefused = true
  expect((await app.request(`/api/trash/${t.id}`, { method: 'DELETE' })).status).toBe(500)
  dataRefused = false
  expect(existsSync(entry(t.id, 'project', 'App.tsx'))).toBe(true)
  expect((await app.request(`/api/trash/${t.id}`, { method: 'DELETE' })).status).toBe(204) // and the retry goes through
  expect(existsSync(entry(t.id))).toBe(false)
})

// ── a project follows the template's dependencies ──────────────────────────
const TEMPLATE = join(import.meta.dir, '..', 'template')
/** The template's package.json and bun.lock from 2026-09-19 to v0.27.1: what every project made then carries. */
const OLD = join(import.meta.dir, 'fixtures', 'template-2026-09-19')
/** The template from 2026-11-26 until three.js came in (#115): the lock every project on dev was on then. */
const BEFORE_THREE = join(import.meta.dir, 'fixtures', 'template-2026-11-26')
const git = (dir: string, ...a: string[]) => Bun.spawnSync(['git', ...a], { cwd: dir }).stdout.toString().trim()

/** A project made from an older template (`from`), as createProject left it. */
async function oldProject(slug: string, manifest?: string, from = OLD): Promise<string> {
  const dir = join(TMP, slug)
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), manifest ?? readFileSync(join(from, 'package.json'), 'utf8'))
  copyFileSync(join(from, 'bun.lock'), join(dir, 'bun.lock'))
  copyFileSync(join(TEMPLATE, '.gitignore'), join(dir, '.gitignore'))
  writeFileSync(join(dir, 'src', 'Home.tsx'), 'export default () => <h1>the app</h1>\n')
  Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
  await checkpoint(dir, COMMIT.scaffold)
  return dir
}

test("a start moves a project made from an older template to the template's dependencies, in a commit of its own", async () => {
  // Its own name and a script of its own: only the two dependency fields are the template's to set.
  const mine = { ...JSON.parse(readFileSync(join(OLD, 'package.json'), 'utf8')), name: 'tip-splitter' }
  mine.scripts.lint = 'echo none'
  const dir = await oldProject('old-template', `${JSON.stringify(mine, null, 2)}\n`)
  expect(Bun.spawnSync([process.execPath, 'install', '--frozen-lockfile'], { cwd: dir }).exitCode).toBe(0)
  const installed = () => JSON.parse(readFileSync(join(dir, 'node_modules/typescript/package.json'), 'utf8')).version
  const template = JSON.parse(readFileSync(join(TEMPLATE, 'package.json'), 'utf8'))
  expect(installed()).not.toBe(template.devDependencies.typescript)
  // A write of a turn in flight (check_app starts a preview mid-turn): not the move's to commit.
  writeFileSync(join(dir, 'src', 'Home.tsx'), 'export default () => <h1>half written</h1>\n')

  expect((await startPreview('old-template', false)).running).toBe(true)

  const moved = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  expect(readFileSync(join(dir, 'bun.lock'), 'utf8')).toBe(readFileSync(join(TEMPLATE, 'bun.lock'), 'utf8'))
  expect(moved).toEqual({ ...mine, dependencies: template.dependencies, devDependencies: template.devDependencies })
  expect(installed()).toBe(template.devDependencies.typescript)
  expect(git(dir, 'log', '-1', '--format=%s')).toBe('template: dependencies updated')
  expect(git(dir, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort()).toEqual(['bun.lock', 'package.json'])
  expect(git(dir, 'status', '--porcelain', '--', 'src', 'package.json', 'bun.lock')).toBe('M src/Home.tsx')
  // The next turn is told of package.json's versions, and not handed the lock to read.
  const note = (await noteOutsideEdits(dir)) ?? ''
  expect(note).toContain(`+    "typescript": "${template.devDependencies.typescript}"`)
  expect(note).not.toContain('bun.lock')
  // And the next start has nothing to move.
  await app.request('/api/projects/old-template/stop', { method: 'POST' })
  expect((await startPreview('old-template', false)).running).toBe(true)
  expect(git(dir, 'log', '--format=%s').split('\n').filter((s) => s.startsWith('template: '))).toHaveLength(1)
}, 120_000)

test('a project on the lock before three.js is moved to it, and tsc passes a file importing three and three/addons/controls/OrbitControls.js', async () => {
  const dir = await oldProject('before-three', undefined, BEFORE_THREE)
  copyFileSync(join(TEMPLATE, 'tsconfig.json'), join(dir, 'tsconfig.json'))
  expect(Bun.spawnSync([process.execPath, 'install', '--frozen-lockfile'], { cwd: dir }).exitCode).toBe(0)
  // A scene as the builder writes one: three itself, and an addon by its path under three/addons/.
  writeFileSync(
    join(dir, 'src', 'Scene.ts'),
    "import * as THREE from 'three'\n" +
      "import { OrbitControls } from 'three/addons/controls/OrbitControls.js'\n" +
      'export function mount(canvas: HTMLCanvasElement): () => void {\n' +
      '  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true })\n' +
      '  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100)\n' +
      '  const controls = new OrbitControls(camera, canvas)\n' +
      '  const distance: number = controls.maxDistance\n' +
      '  camera.position.set(0, 0, Math.min(distance, 5))\n' +
      '  return () => { controls.dispose(); renderer.dispose() }\n' +
      '}\n',
  )
  // As check_app runs it (pilot.ts): the project's own tsc, from its node_modules.
  const tsc = () => Bun.spawnSync(['node', join(dir, 'node_modules/typescript/bin/tsc'), '--noEmit', '--pretty', 'false'], { cwd: dir })
  expect(tsc().stdout.toString()).toContain("Cannot find module 'three'")

  expect((await startPreview('before-three', false)).running).toBe(true)

  const template = JSON.parse(readFileSync(join(TEMPLATE, 'package.json'), 'utf8'))
  expect(template.dependencies.three).toMatch(/^\d+\.\d+\.\d+$/)
  expect(template.devDependencies['@types/three']).toMatch(/^\d+\.\d+\.\d+$/)
  expect(readFileSync(join(dir, 'bun.lock'), 'utf8')).toBe(readFileSync(join(TEMPLATE, 'bun.lock'), 'utf8'))
  expect(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dependencies.three).toBe(template.dependencies.three)
  expect(git(dir, 'log', '--format=%s')).toBe('template: dependencies updated\nscaffold')
  const checked = tsc()
  expect(checked.stdout.toString() + checked.stderr.toString()).toBe('')
  expect(checked.exitCode).toBe(0)
}, 120_000)

test('a project that cannot be moved is refused, its two files as they were', async () => {
  const dir = await oldProject('not-movable', '{ not json')
  await expect(startPreview('not-movable', false)).rejects.toThrow("could not be moved to the template's dependencies")
  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe('{ not json')
  expect(readFileSync(join(dir, 'bun.lock'), 'utf8')).toBe(readFileSync(join(OLD, 'bun.lock'), 'utf8'))
  expect(git(dir, 'status', '--porcelain')).toBe('')
  expect((await projectOf('not-movable')).running).toBe(false)
})

test('a preview image built from another lock is refused before anything is moved', async () => {
  const dir = await oldProject('stale-image')
  builtFrom = 'the sha256 of another lock'
  await expect(startPreview('stale-image', false)).rejects.toThrow('was built from another template/bun.lock')
  builtFrom = ''
  expect(readFileSync(join(dir, 'bun.lock'), 'utf8')).toBe(readFileSync(join(OLD, 'bun.lock'), 'utf8'))
  expect(git(dir, 'log', '-1', '--format=%s')).toBe('scaffold')
})
