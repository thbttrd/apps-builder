/**
 * Folders (the design log, *A project is managed from its card*): a name and the projects filed in it, as on
 * an iPhone's home screen. A project is in one folder or in none, folders hold no folders, and a folder
 * that loses its last project is gone.
 *
 * One file beside the projects, never in one: a project's files are its history and its archive, and
 * where it is filed is a fact about the dashboard, as its spend is a fact about the world (*Snapshots
 * and restore*). So a restore, in either mode, leaves it where it is, and neither the archive nor
 * History carries it. Per projects directory, as the projects are: dev's and staging's are separate.
 *
 *   .folders.json   { "folders": { "<id>": { "name": "Fox" } }, "in": { "<slug>": "<id>" } }
 */
import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { slugify } from '../shared/slug'
import { HttpError, PROJECTS_DIR, readJson, requireProject, writeJson } from './project'

const FILE = join(PROJECTS_DIR, '.folders.json')
/** A folder's name, once trimmed: the iPhone's are short too, and a tile has one line for it. */
export const FOLDER_NAME_MAX = 40

export type Folder = { id: string; name: string }
type Stored = { folders: Record<string, { name: string }>; in: Record<string, string> }

const isId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{8}$/.test(id)

/** The file, checked as project.json is: it can be edited by hand. What names no folder is dropped. */
async function read(): Promise<Stored> {
  const raw = await readJson<Partial<Stored>>(FILE, {})
  const folders: Stored['folders'] = {}
  for (const [id, f] of Object.entries(raw.folders ?? {})) {
    if (isId(id) && typeof f?.name === 'string' && f.name.trim()) folders[id] = { name: f.name.trim() }
  }
  const members: Stored['in'] = {}
  for (const [slug, id] of Object.entries(raw.in ?? {})) {
    if (slug === slugify(slug) && isId(id) && folders[id]) members[slug] = id
  }
  return { folders, in: members }
}

/**
 * Each project's folder, by slug, for the listing: one read of one file, whatever the number of
 * projects (*Two screens, not a sidebar*: nothing per project on a listing asked for after every action).
 */
export async function foldersBySlug(): Promise<Map<string, Folder>> {
  const s = await read()
  return new Map(Object.entries(s.in).map(([slug, id]) => [slug, { id, name: s.folders[id]!.name }]))
}

let queue: Promise<unknown> = Promise.resolve()

/**
 * Read, change, write, one at a time, as updateMeta does project.json: two moves made at once must not
 * each write back the file as they read it. Before the write, a membership whose project is gone (a
 * directory removed by hand) is dropped, and then every folder with no project left.
 */
function change<T>(fn: (s: Stored) => T | Promise<T>): Promise<T> {
  const next = queue
    .catch(() => {})
    .then(async () => {
      const s = await read()
      const out = await fn(s)
      for (const slug of Object.keys(s.in)) {
        if (!(await requireProject(slug).then(() => true, () => false))) delete s.in[slug]
      }
      const used = new Set(Object.values(s.in))
      for (const id of Object.keys(s.folders)) if (!used.has(id)) delete s.folders[id]
      await mkdir(PROJECTS_DIR, { recursive: true })
      await writeJson(FILE, s)
      return out
    })
  queue = next
  return next
}

/** A folder's name from a request: a string, 1 to 40 characters once trimmed, no other folder's without case. */
function nameOf(s: Stored, raw: unknown, except?: string): string {
  const name = typeof raw === 'string' ? raw.trim() : ''
  if (!name || name.length > FOLDER_NAME_MAX) throw new HttpError(400, `a folder's name is 1 to ${FOLDER_NAME_MAX} characters`)
  const clash = Object.entries(s.folders).find(([id, f]) => id !== except && f.name.toLowerCase() === name.toLowerCase())
  if (clash) throw new HttpError(409, `a folder named “${clash[1].name}” already exists`)
  return name
}

const folderIn = (s: Stored, id: string) => {
  const f = isId(id) ? s.folders[id] : undefined
  if (!f) throw new HttpError(404, `no folder "${id}"`)
  return f
}

/** New folder…: a folder of this name, with this project in it, out of the folder it was in. */
export async function newFolder(slug: string, name: unknown): Promise<Folder> {
  await requireProject(slug)
  return change((s) => {
    const folder = { id: randomBytes(4).toString('hex'), name: nameOf(s, name) }
    s.folders[folder.id] = { name: folder.name }
    s.in[slug] = folder.id
    return folder
  })
}

/** Move to folder › a folder, or Remove from folder (null). The folder it leaves, if now empty, is gone. */
export async function fileProject(slug: string, id: string | null): Promise<void> {
  await requireProject(slug)
  await change((s) => {
    if (id === null) delete s.in[slug]
    else {
      folderIn(s, id)
      s.in[slug] = id
    }
  })
}

export function renameFolder(id: string, name: unknown): Promise<Folder> {
  return change((s) => {
    const f = folderIn(s, id)
    f.name = nameOf(s, name, id)
    return { id, name: f.name }
  })
}

/** Ungroup: every project back on the dashboard, and the folder gone with its last one. */
export function ungroup(id: string): Promise<void> {
  return change((s) => {
    folderIn(s, id)
    for (const [slug, of] of Object.entries(s.in)) if (of === id) delete s.in[slug]
  })
}

/** The project leaves its folder — it is trashed or deleted — and the folder's id is answered, or undefined. */
export function leaveFolder(slug: string): Promise<string | undefined> {
  return change((s) => {
    const id = s.in[slug]
    delete s.in[slug]
    return id
  })
}

/** Put back from the trash: into the folder it was in, if that still exists; otherwise nothing is filed. */
export function rejoin(slug: string, id: string | undefined): Promise<void> {
  return change((s) => {
    if (id && s.folders[id]) s.in[slug] = id
  })
}

/** A rename moves the project's directory, and its slug with it: it stays in its folder. */
export function followRename(from: string, to: string): Promise<void> {
  return change((s) => {
    const id = s.in[from]
    delete s.in[from]
    if (id) s.in[to] = id
  })
}
