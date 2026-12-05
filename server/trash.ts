/**
 * The trash (the design log, *A project is managed from its card*): Delete on a card moves a project here
 * whole, where it waits 30 days to be put back, and is then removed for good.
 *
 *   .trash/<id>/entry.json   { slug, deletedAt, folder? }
 *   .trash/<id>/project/     the project's directory, as it was: files, history, settings, spend
 *   .trash/<id>/shot.png     its card's picture, and frames/ its versions' pictures
 *
 * Beside the projects, as .shots is: `.trash` is not its own slugify, so listProjects never lists it, and
 * to every route that takes a slug a trashed project is no project (requireProject). It leaves its name
 * behind, free for a new project at once, and two projects of one name can wait here: so an entry is
 * named by an id of its own, and a project put back under a name taken since gets -2 to -9.
 *
 * Its databases stay. On the cluster their volume is named by the project's dataId (kube.ts), which
 * nothing here touches. Under podman it is named by the slug (podman.ts), so it is moved aside under
 * `.trash-<id>` while the project is here: a new project of the same name must not start on it.
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readdir, rename, rm, rmdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { backend } from './backend'
import { leaveFolder, rejoin } from './folders'
import { type Project, projectOf, stopPreview } from './previews'
import { HttpError, META, PROJECTS_DIR, framesDir, isDataId, projectDir, readJson, requireProject, shotPath, writeJson } from './project'
import { DAY_MS, TRASH_DAYS } from '../shared/trash'

const TRASH = join(PROJECTS_DIR, '.trash')
/** How long a project waits in the trash before reapTrash removes it for good: the trash screen counts from it too. */
export const TRASH_MS = TRASH_DAYS * DAY_MS

/** A project in the trash, as GET /api/trash lists it. `shotAt` busts its picture, as the listing's does. */
export type Trashed = { id: string; slug: string; deletedAt: string; shotAt?: string }
/** `folder`: the one it was filed in (folders.ts), which a put back returns it to if it still exists. */
type Entry = { slug: string; deletedAt: string; folder?: string }

/** An entry's directory, or a 404 for an id that cannot be one: ids are made here, 12 hex digits. */
function entryDir(id: string): string {
  if (!/^[0-9a-f]{12}$/.test(id)) throw new HttpError(404, `nothing in the trash under "${id}"`)
  return join(TRASH, id)
}

/** What the databases are kept under while the project is here, for the backend that names them by slug. */
const dataKey = (id: string) => `.trash-${id}`

async function entryOf(id: string): Promise<Entry> {
  const entry = await readJson<Entry | null>(join(entryDir(id), 'entry.json'), null)
  if (!entry) throw new HttpError(404, `nothing in the trash under "${id}"`)
  return entry
}

/** Where the card's picture is kept with the project; there is no file when it never ran. */
export const trashShot = (id: string) => join(entryDir(id), 'shot.png')

/**
 * Delete on a card: the preview stopped, then the project and its pictures moved here, its databases
 * aside. The caller has stopped its turn first, as DELETE does (routes.ts). The data moves first: when it
 * cannot, nothing has; when the project then cannot, the data goes back.
 */
export async function trashProject(slug: string): Promise<Trashed> {
  const dir = await requireProject(slug)
  await stopPreview(slug)
  const id = randomBytes(6).toString('hex')
  const at = join(TRASH, id)
  const entry: Entry = { slug, deletedAt: new Date().toISOString() }
  await mkdir(at, { recursive: true })
  await writeJson(join(at, 'entry.json'), entry)
  try {
    await backend.renameData(slug, dataKey(id))
  } catch (e) {
    await rm(at, { recursive: true, force: true })
    throw e
  }
  try {
    await rename(dir, join(at, 'project'))
  } catch (e) {
    await backend.renameData(dataKey(id), slug).catch((r) => console.error(`[trash ${slug}] data not moved back:`, (r as Error).message))
    await rm(at, { recursive: true, force: true })
    throw e
  }
  // A project that never ran has no pictures: nothing to move.
  await rename(shotPath(slug), join(at, 'shot.png')).catch(() => {})
  await rename(framesDir(slug), join(at, 'frames')).catch(() => {})
  // Out of its folder, which is gone if it was the last: kept in the entry for a put back.
  const folder = await leaveFolder(slug)
  if (folder) await writeJson(join(at, 'entry.json'), { ...entry, folder } satisfies Entry)
  return trashedOf(id)
}

async function trashedOf(id: string): Promise<Trashed> {
  const { slug, deletedAt } = await entryOf(id)
  const shot = await stat(trashShot(id)).catch(() => null)
  return { id, slug, deletedAt, ...(shot && { shotAt: shot.mtime.toISOString() }) }
}

/** What the trash holds, the newest deletion first. An entry that cannot be read is left out. */
export async function listTrash(): Promise<Trashed[]> {
  const ids = await readdir(TRASH).catch(() => [] as string[])
  const all = await Promise.all(ids.map((id) => trashedOf(id).catch(() => null)))
  return all.filter((t) => t !== null).sort((a, b) => b.deletedAt.localeCompare(a.deletedAt))
}

/**
 * Back on the dashboard, stopped, as it was: under its name if it is free, or the first free of -2 to -9,
 * as createUnique names a project from its prompt. All ten taken is a 409, and it stays here. Into the
 * folder it was in, if that still exists: one whose last project this was went when it was trashed.
 */
export async function putBack(id: string): Promise<Project> {
  const at = entryDir(id)
  const { slug, folder } = await entryOf(id)
  // Room for the suffix inside slugify's 40, and no separator left at the cut (createUnique).
  const base = slug.slice(0, 37).replace(/-+$/, '')
  for (let n = 1; n <= 9; n++) {
    const to = n === 1 ? slug : `${base}-${n}`
    const target = projectDir(to)
    // mkdir is the lock, as in createProject: a create of the same name cannot slip in between. The
    // rename below then replaces the empty directory it made.
    const claimed = await mkdir(target).then(
      () => true,
      (e: NodeJS.ErrnoException) => {
        if (e.code === 'EEXIST') return false
        throw e
      },
    )
    if (!claimed) continue
    try {
      await backend.renameData(dataKey(id), to)
    } catch (e) {
      await rmdir(target).catch(() => {})
      throw e
    }
    try {
      await rename(join(at, 'project'), target)
    } catch (e) {
      await backend.renameData(to, dataKey(id)).catch(() => {})
      await rmdir(target).catch(() => {})
      throw e
    }
    // Pictures left under this name by nothing that exists any more give way to the project's own.
    await mkdir(dirname(shotPath(to)), { recursive: true })
    await rm(shotPath(to), { force: true })
    await rm(framesDir(to), { recursive: true, force: true })
    await rename(join(at, 'shot.png'), shotPath(to)).catch(() => {})
    await rename(join(at, 'frames'), framesDir(to)).catch(() => {})
    await rm(at, { recursive: true, force: true })
    await rejoin(to, folder)
    return projectOf(to)
  }
  throw new HttpError(409, `"${slug}" and "${base}-2" to "${base}-9" are all taken: rename one of them to put it back`)
}

/**
 * Gone for good: what DELETE does to a project, done to one in the trash. Its databases first: if their
 * volume can't go, it stays here to be removed again, rather than a volume nothing points at holding its
 * data against the quota (*kube.ts's failure paths*).
 */
export async function removeForGood(id: string): Promise<void> {
  const at = entryDir(id)
  await entryOf(id)
  const { dataId } = await readJson<{ dataId?: unknown }>(join(at, 'project', META), {})
  await backend.removeData(dataKey(id), isDataId(dataId) ? dataId : '')
  await rm(at, { recursive: true, force: true })
}

/** Removes for good what has waited TRASH_MS. api.ts runs it at boot and every hour; `now` is the tests'. */
export async function reapTrash(now = Date.now()): Promise<void> {
  for (const t of await listTrash()) {
    if (now - Date.parse(t.deletedAt) < TRASH_MS) continue
    await removeForGood(t.id).then(
      () => console.log(`[trash] "${t.slug}" waited 30 days: removed for good`),
      (e) => console.error(`[trash] "${t.slug}" (${t.id}) not removed:`, (e as Error).message),
    )
  }
}
