import Menu, { type Item } from './Menu'
import { Picture } from './ProjectCard'
import type { Folder, Project } from './api'
import { ago } from './format'
import { FolderIcon } from './icons'

/**
 * A folder on the dashboard, in the grid with the cards and the same size: a mosaic of the pictures of
 * its four most recently edited projects, as an iPhone's folder shows its first apps, its name, how many
 * projects it holds and when the newest was edited. A press anywhere on it opens it; its name is the
 * control a keyboard and a screen reader reach, as a card's is. Its ⋯ has Rename and Ungroup.
 */
export default function FolderTile({ folder, projects, items, onOpen, drop, marked }: {
  folder: Folder
  /** Newest first. Never empty: a folder with no project is gone (folders.ts). */
  projects: Project[]
  items: Item[]
  onOpen: () => void
  /** Its `data-drop` (drag.ts): a card dropped on it joins it. Marked while one is over it. */
  drop?: string
  marked?: boolean
}) {
  const cells = [0, 1, 2, 3].map((i) => projects[i])
  return (
    <li className="group" data-drop={drop}>
      <div
        aria-hidden
        onClick={onOpen}
        className={`grid aspect-16/10 cursor-pointer grid-cols-2 grid-rows-2 gap-1.5 rounded-2xl border bg-current/5 p-1.5 transition ${
          marked ? 'border-blue-500 ring-4 ring-blue-500/30' : 'border-current/10 group-hover:border-current/30'
        }`}
      >
        {cells.map((p, i) => (
          <div key={p?.slug ?? i} className="relative overflow-hidden rounded-lg bg-current/5">
            {p && <Picture p={p} />}
          </div>
        ))}
      </div>
      <div className="mt-3 flex items-start gap-2">
        <FolderIcon className="mt-0.5 size-3.5 shrink-0 opacity-50" />
        <div className="min-w-0 flex-1">
          <button onClick={onOpen} aria-label={`open folder ${folder.name}`} className="block max-w-full truncate text-sm font-medium hover:underline">
            {folder.name}
          </button>
          <p className="text-xs opacity-50">
            {projects.length} project{projects.length === 1 ? '' : 's'} · Edited {ago(projects[0]?.updatedAt)}
          </p>
        </div>
        <Menu label={`commands for folder ${folder.name}`} items={items} />
      </div>
    </li>
  )
}
