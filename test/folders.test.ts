/**
 * Folders (folders.ts) on scratch projects, with no server: the routes in-process, as routes.test.ts
 * calls them, and real git for the restore. A rename and the trash stop a preview, so the backend is
 * faked as previews.test.ts fakes it, with nothing running: no podman is called from here.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, mock, test } from 'bun:test'
import { TMP } from './fixtures'

mock.module('../server/backend', () => ({
  INSTANCE: 'unit',
  backend: {
    remove: async () => {},
    removeAll: async () => {},
    dataVolume: async () => undefined,
    removeData: async () => {},
    renameData: async () => {},
  },
}))
const { foldersBySlug, newFolder, fileProject, ungroup } = await import('../server/folders')
const { listProjects, renameProject } = await import('../server/previews')
const { checkpoint, restoreSnapshot } = await import('../server/git')
const { trashProject, putBack } = await import('../server/trash')
const { app } = await import('../server/routes')

/** A project as far as folders need one — a package.json — and a commit, for the restore. */
function project(slug: string): string {
  const dir = join(TMP, slug)
  mkdirSync(join(dir, '.apps-builder'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{}')
  writeFileSync(join(dir, 'App.tsx'), 'v1')
  Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
  return slug
}
const folderOf = async (slug: string) => (await foldersBySlug()).get(slug)
const post = (path: string, body: unknown, method = 'POST') =>
  app.request(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

test('a project is in one folder at most: moved to a second, it has left the first', async () => {
  const [a1, a2, b1] = [project('fo-a1'), project('fo-a2'), project('fo-b1')]
  const a = await newFolder(a1, 'Alpha')
  await fileProject(a2, a.id)
  const b = await newFolder(b1, 'Beta')
  await fileProject(a1, b.id)
  expect((await folderOf(a1))?.id).toBe(b.id)
  expect((await folderOf(a2))?.id).toBe(a.id)
  expect([...(await foldersBySlug()).values()].filter((f) => f.id === a.id)).toHaveLength(1)
})

test('a folder that loses its last project is gone', async () => {
  const only = project('fo-only')
  const f = await newFolder(only, 'Lonely')
  await fileProject(only, null)
  expect(await folderOf(only)).toBeUndefined()
  expect([...(await foldersBySlug()).values()].some((x) => x.id === f.id)).toBe(false)
  // Gone, so its name is free again, and an id that named it is a 404.
  expect((await newFolder(only, 'Lonely')).name).toBe('Lonely')
  expect((await post(`/api/projects/${only}/folder`, { folder: f.id }, 'PUT')).status).toBe(404)
})

test('a rename keeps the project in its folder, and so does a restore in either mode', async () => {
  const dir = join(TMP, project('fo-renamed'))
  const f = await newFolder('fo-renamed', 'Renames')
  const moved = await renameProject('fo-renamed', 'Fo Moved')
  expect(moved.slug).toBe('fo-moved')
  expect(moved.folder).toEqual(f)
  expect(await folderOf('fo-renamed')).toBeUndefined()
  const at = join(TMP, 'fo-moved')
  const first = await checkpoint(at, 'turn 1: v1')
  writeFileSync(join(at, 'App.tsx'), 'v2')
  await checkpoint(at, 'turn 2: v2')
  for (const mode of ['code', 'code+chat'] as const) {
    await restoreSnapshot('fo-moved', first!, mode)
    expect([mode, (await folderOf('fo-moved'))?.id]).toEqual([mode, f.id])
  }
  expect(dir).not.toBe(at)
})

test('ungrouping a folder leaves its projects listed with no folder', async () => {
  const [u1, u2] = [project('fo-u1'), project('fo-u2')]
  const f = await newFolder(u1, 'Ungroup me')
  await fileProject(u2, f.id)
  expect((await app.request(`/api/folders/${f.id}`, { method: 'DELETE' })).status).toBe(204)
  const listed = (await listProjects()).filter((p) => p.slug === u1 || p.slug === u2)
  expect(listed.map((p) => [p.slug, p.folder])).toEqual([
    [u1, undefined],
    [u2, undefined],
  ])
  await expect(ungroup(f.id)).rejects.toThrow('no folder')
})

test("a folder's name is trimmed, 1 to 40 characters, and taken by one folder: a clash is a 409, an empty one a 400", async () => {
  const [n1, n2] = [project('fo-n1'), project('fo-n2')]
  const made = await post('/api/folders', { project: n1, name: '  Fox  ' })
  expect(made.status).toBe(201)
  const fox = (await made.json()) as { id: string; name: string }
  expect(fox.name).toBe('Fox')
  expect((await post('/api/folders', { project: n2, name: 'fox' })).status).toBe(409)
  expect(((await (await post('/api/folders', { project: n2, name: 'FOX' })).json()) as { error: string }).error).toContain('“Fox” already exists')
  expect((await post('/api/folders', { project: n2, name: '   ' })).status).toBe(400)
  expect((await post('/api/folders', { project: n2, name: 'x'.repeat(41) })).status).toBe(400)
  expect((await post('/api/folders', { project: n2, name: 'x'.repeat(40) })).status).toBe(201)
  expect((await post(`/api/folders/${fox.id}`, { name: 'X'.repeat(40) }, 'PATCH')).status).toBe(409)
  expect(((await (await post(`/api/folders/${fox.id}`, { name: ' Fox on a road ' }, 'PATCH')).json()) as { name: string }).name).toBe('Fox on a road')
  // Its own name, in another case, is not a clash with itself.
  expect((await post(`/api/folders/${fox.id}`, { name: 'FOX ON A ROAD' }, 'PATCH')).status).toBe(200)
})

test('put back from the trash, a project returns to its folder, or to none when the folder is gone', async () => {
  const [t1, t2] = [project('fo-t1'), project('fo-t2')]
  const f = await newFolder(t1, 'Trashy')
  await fileProject(t2, f.id)
  // The folder keeps t2 while t1 is in the trash, so t1 goes back into it.
  const first = await trashProject(t1)
  expect(await folderOf(t1)).toBeUndefined()
  expect((await putBack(first.id)).folder).toEqual(f)
  // Both trashed: the folder went with its last project, so the one put back is in none.
  const a = await trashProject(t1)
  const b = await trashProject(t2)
  expect([...(await foldersBySlug()).values()].some((x) => x.id === f.id)).toBe(false)
  expect((await putBack(a.id)).folder).toBeUndefined()
  expect((await putBack(b.id)).folder).toBeUndefined()
})

test('two cards dropped together are named for what their names share, cut at a word, and never a taken name', async () => {
  const { sharedName } = await import('../src/drag')
  expect(sharedName('running-fox-2', 'running-fox-glm')).toBe('running-fox')
  expect(sharedName('tip-splitter-5', 'tip-splitter-6')).toBe('tip-splitter')
  expect(sharedName('tetris', 'tetris-2')).toBe('tetris')
  expect(sharedName('abc', 'abd')).toBe('New folder')
  expect(sharedName('stone-age', 'tip-splitter')).toBe('New folder')
  expect(sharedName('tetris', 'tetris-2', ['Tetris', 'tetris 2'])).toBe('tetris 3')
})
