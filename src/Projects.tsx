import { useId, useState } from 'react'
import { slugify } from '../shared/slug'
import { MoveToFolder, RenameFolder } from './FolderDialogs'
import FolderTile from './FolderTile'
import type { Item } from './Menu'
import ProjectCard from './ProjectCard'
import { sharedName, useCardDrag } from './drag'
import { TrashIcon } from './icons'
import ThemeToggle from './ThemeToggle'
import type { Credit, Folder, Project } from './api'
import { creditTitle, known, money } from './format'

/** A folder as the screen draws it: its projects, newest first, and its last edit, which is theirs. */
type Group = { folder: Folder; projects: Project[]; updatedAt: string }

/** Recency, not the server's alphabetical order: this screen is "what was I last doing". */
const newestFirst = (a: { updatedAt?: string }, b: { updatedAt?: string }) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')

export default function Projects({
  projects,
  busy,
  error,
  version,
  credit,
  onAbout,
  onOpen,
  onNew,
  onDelete,
  trashed,
  onTrash,
  folder,
  onFolder,
  onMove,
  onNewFolder,
  onRenameFolder,
  onUngroup,
  onGroup,
}: {
  projects: Project[]
  busy: boolean
  error: string | null
  /** null until /api/version answers, and for good if it never does. */
  version: string | null
  /** The credit left on OpenRouter, shown beside the version while it is known. */
  credit: Credit | null
  onAbout: () => void
  onOpen: (slug: string) => void
  /** Opens the start page, with the name typed here, or '' to have it named from the prompt. */
  onNew: (name: string) => void
  /** Moves it to the trash, at once: it can be put back for 30 days. */
  onDelete: (slug: string) => void
  /** How many projects the trash holds: its link shows only when there is one. */
  trashed: number
  onTrash: () => void
  /** The folder open in place of the dashboard, or null. App keeps it, so a project opened from a folder comes back to it. */
  folder: string | null
  onFolder: (id: string | null) => void
  /** Move to folder (an id) or Remove from folder (null). */
  onMove: (slug: string, folder: string | null) => void
  /** New folder…, with this project in it. Rejects with the server's refusal, which the dialog says. */
  onNewFolder: (slug: string, name: string) => Promise<unknown>
  onRenameFolder: (id: string, name: string) => Promise<unknown>
  onUngroup: (id: string) => void
  /**
   * Two cards dropped one on the other (drag.ts): a folder named `name` made with `target`, `dragged`
   * moved into it. The folder, for its name to be typed over at once, or undefined when it failed.
   */
  onGroup: (dragged: string, target: string, name: string) => Promise<Folder | undefined>
}) {
  const [query, setQuery] = useState('')
  const hint = useId()
  /** The project whose Move to folder… is open, and the folder whose Rename is. */
  const [moving, setMoving] = useState<Project | null>(null)
  const [renaming, setRenaming] = useState<Folder | null>(null)

  // One field searches and creates, so the text is read one way for both: as the slug the
  // server would make of what Create sends — trimmed, both here and there, since a leading
  // space costs slugify one of its 40 characters. That is what Create would make, and what a
  // search now looks for: "My Todo" finds my-todo-app, which the raw text never did. A name
  // is taken when its slug is in the listing, which is the server's 409 as of the last
  // refresh — a project made or deleted in another tab since shows up at the next one.
  const name = query.trim()
  const slug = slugify(name)
  const taken = projects.some((p) => p.slug === slug)
  /** Something typed that makes no slug: '!!!', or a name in a script slugify drops. */
  const nameless = name !== '' && slug === ''
  /** Why Create is off, said under the field; '' when it is not. */
  const refusal = taken
    ? `“${slug}” already exists.`
    : nameless
      ? 'A name needs a letter or a digit (a–z, 0–9).'
      : ''

  // Folders exist through their projects: one with none is gone (folders.ts), so they are read off the listing.
  const groups = new Map<string, Group>()
  for (const p of [...projects].sort(newestFirst)) {
    if (!p.folder) continue
    const g = groups.get(p.folder.id) ?? { folder: p.folder, projects: [], updatedAt: p.updatedAt ?? '' }
    g.projects.push(p)
    groups.set(p.folder.id, g)
  }
  // A folder that is gone meanwhile — its last project moved out, here or in another tab — gives back the dashboard.
  const open = folder ? groups.get(folder) : undefined
  /*
    What the grid draws. While the field has text, no folder: every project that matches is a card, wherever
    it is filed — by its slug, or by its folder's name — and says its folder; the search covers every project,
    in a folder or not. Otherwise, an open folder's cards, or the dashboard: the projects in no folder and a
    tile per folder, sorted together by last edit, a folder counting as its newest project.
  */
  const lower = name.toLowerCase()
  const shown: ({ card: Project; named: boolean } | { group: Group })[] = name
    ? projects
        .filter((p) => p.slug.includes(slug) || (!!lower && !!p.folder?.name.toLowerCase().includes(lower)))
        .sort(newestFirst)
        .map((p) => ({ card: p, named: true }))
    : open
      ? open.projects.map((p) => ({ card: p, named: false }))
      : [
          ...projects.filter((p) => !p.folder).map((p) => ({ card: p, named: false, updatedAt: p.updatedAt })),
          ...[...groups.values()].map((g) => ({ group: g, updatedAt: g.updatedAt })),
        ].sort(newestFirst)
  const folders = [...groups.values()].map((g) => g.folder).sort((a, b) => a.name.localeCompare(b.name))

  /*
    Dragging a card, with a mouse (drag.ts): on the dashboard onto another card — a new folder of the two,
    named for what they share, its name then open to be typed over — or onto a tile, which it joins; in an
    open folder onto the place that takes it out. Each does what the menu's command does, by its route.
    Off while the field has text.
  */
  const { drag, start } = useCardDrag(!name, async (dragged, target) => {
    if (target.kind === 'folder') onMove(dragged, target.id)
    else if (target.kind === 'out') onMove(dragged, null)
    else {
      const made = await onGroup(dragged, target.slug, sharedName(target.slug, dragged, folders.map((f) => f.name)))
      if (made) setRenaming(made)
    }
  })
  /** What a card or a tile may take while a card is dragged: on the dashboard, every other card and every tile. */
  const dashboard = !name && !open

  /** A card's commands: what a project can do from the screen, Remove from folder only when it is in one. */
  const cardItems = (p: Project): Item[] => [
    { label: 'Download', href: `/api/projects/${p.slug}/archive`, download: `${p.slug}.tar.gz` },
    { label: 'Move to folder…', onSelect: () => setMoving(p) },
    ...(p.folder ? [{ label: 'Remove from folder', onSelect: () => onMove(p.slug, null) }] : []),
    { label: 'Delete', danger: true, disabled: busy, onSelect: () => onDelete(p.slug) },
  ]

  return (
    <div className="h-dvh overflow-y-auto bg-paper text-ink">
      <header className="sticky top-0 z-10 bg-paper/85 backdrop-blur border-b border-current/10">
        <div className="mx-auto max-w-6xl px-4 md:px-8 py-3 flex items-baseline gap-2">
          <h1 className="font-semibold tracking-tight text-sm opacity-70">apps-builder</h1>
          {/* The version is the way in to About, because a number with no explanation
              behind it is the thing people screenshot and ask about. It degrades to the
              word when the fetch failed — the screen is then the only place that says
              why, so it must stay reachable. */}
          <button
            onClick={onAbout}
            title="version, changelog, and what this instance is running"
            className="rounded-md px-1.5 py-0.5 font-mono text-xs opacity-40 hover:opacity-100 hover:bg-current/5"
          >
            {version ?? 'About'}
          </button>
          {/* The spend counter's format and look. Nothing at all when it is unknown: no key, or
              OpenRouter did not answer. */}
          {known(credit) && (
            <span title={creditTitle(credit)} className="font-mono text-xs opacity-45">
              {money(credit.left)} left
            </span>
          )}
          <div className="flex-1" />
          {/* `self-center` because the row is `items-baseline` — which is what keeps the
              version chip sitting on the wordmark's baseline, and which a group of icons
              with no text in it would otherwise hang off the bottom of. */}
          <ThemeToggle className="flex self-center" />
        </div>
      </header>

      <div className="mx-auto max-w-6xl px-4 md:px-8 py-6 md:py-10">
        {/* An open folder takes the grid's place, as the iPhone's does the screen's: its name is the
            heading, and the way back is above it, where ‹ Projects is on the other screens. */}
        {open && (
          <button
            onClick={() => onFolder(null)}
            className="-ml-2 mb-1 rounded-lg px-2 py-1 text-sm opacity-70 hover:opacity-100 hover:bg-current/5"
          >
            ‹ All projects
          </button>
        )}
        <div className="flex items-center justify-between gap-4">
          <h2 className="min-w-0 truncate text-2xl md:text-3xl font-semibold tracking-tight">{open ? open.folder.name : 'Projects'}</h2>
          {/* Only while it holds something: an empty trash is nothing to go and see. */}
          {trashed > 0 && (
            <button
              onClick={onTrash}
              aria-label={`trash, ${trashed} project${trashed === 1 ? '' : 's'}`}
              className="-mr-2 flex items-center gap-1.5 rounded-lg px-2 py-1 text-sm opacity-70 hover:opacity-100 hover:bg-current/5"
            >
              <TrashIcon className="size-4" />
              Trash
              <span className="rounded-full bg-current/10 px-1.5 text-xs tabular-nums">{trashed}</span>
            </button>
          )}
        </div>

        {/*
          One field, where there used to be a search and a Create that opened a second field
          for the name: the search looked like the place to name a new project, and was not.
          A form, so Enter creates as the button does, and a search input, whose ✕ and
          Escape clear it in Chrome and Safari. `enterKeyHint`, because a phone labels a
          search field's Enter "Search", and here Enter makes a project. The field is never
          disabled: disabling it would drop the focus.

          Create opens the start page, which asks what to build; the project is made there,
          from the prompt. So Create works with the field empty — the prompt names the project
          then — and a name typed here is the one it gets.
        */}
        <form
          className="mt-5 md:mt-6 flex items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (taken || nameless) return
            onNew(name)
          }}
        >
          <input
            type="search"
            aria-label="search or create a project"
            aria-describedby={refusal ? hint : undefined}
            enterKeyHint="go"
            className="min-w-0 flex-1 rounded-xl border border-current/15 bg-transparent px-3.5 py-2.5 text-base md:text-sm outline-none focus:border-current/40"
            // Short, because at 320 px "Search or create a project…" was cut to "…a proj";
            // the aria-label has the whole of it.
            placeholder="Search or create…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            className="rounded-xl bg-ink text-paper px-4 py-2.5 text-sm shrink-0 aria-disabled:opacity-40"
            // aria-disabled, never disabled: a button that becomes disabled under the focus
            // drops it to <body> — a name typed into it that turns out taken, for one. onSubmit
            // refuses both.
            aria-disabled={taken || nameless}
            title={slug ? (taken ? `“${slug}” already exists` : `create “${slug}”`) : 'start a new project'}
          >
            Create
          </button>
        </form>
        {/* Said, not just a greyed button: the server's refusal used to say why, and the
            button's title is out of reach on a phone. Always rendered, as a status, so a
            screen reader says it as it changes — aria-describedby is read only on focus, and
            a region that mounts with its text in it is often not announced at all. */}
        <p id={hint} role="status" className={refusal ? 'mt-2 px-1 text-sm opacity-60' : undefined}>
          {refusal}
        </p>

        {/* An alert, since the focus now stays on Create through a failure: nothing else
            would say that it failed. */}
        {error && (
          <p role="alert" className="mt-4 text-sm text-red-500">
            {error}
          </p>
        )}

        {/* A taken name always shows its own card, so here the name is free: say so. */}
        {shown.length === 0 ? (
          <p className="mt-16 text-center text-sm opacity-50">
            {projects.length === 0
              ? 'No projects yet. Press Create to start one.'
              : `Nothing matches “${query.trim()}”. Press Create to make it.`}
          </p>
        ) : (
          <ul className="mt-6 grid gap-x-5 gap-y-7 sm:grid-cols-2 lg:grid-cols-3">
            {shown.map((item) =>
              'group' in item ? (
                <FolderTile
                  key={`folder ${item.group.folder.id}`}
                  drop={`folder:${item.group.folder.id}`}
                  marked={drag?.over === `folder:${item.group.folder.id}`}
                  folder={item.group.folder}
                  projects={item.group.projects}
                  onOpen={() => onFolder(item.group.folder.id)}
                  items={[
                    { label: 'Rename', onSelect: () => setRenaming(item.group.folder) },
                    { label: 'Ungroup', disabled: busy, onSelect: () => onUngroup(item.group.folder.id) },
                  ]}
                />
              ) : (
                <ProjectCard
                  key={item.card.slug}
                  drop={dashboard ? `card:${item.card.slug}` : undefined}
                  marked={drag?.over === `card:${item.card.slug}`}
                  lifted={drag?.slug === item.card.slug}
                  onPointerDown={start(item.card.slug)}
                  p={item.card}
                  folder={item.named ? item.card.folder?.name : undefined}
                  items={cardItems(item.card)}
                  onOpen={onOpen}
                />
              ),
            )}
          </ul>
        )}
        {drag && (
          <>
            {/* The card under the pointer, as its name: the card itself stays in the grid, faded. */}
            <div
              aria-hidden
              className="pointer-events-none fixed z-50 rounded-lg border border-current/15 bg-paper px-2.5 py-1 text-sm font-medium shadow-lg"
              style={{ left: drag.x + 12, top: drag.y + 12 }}
            >
              {drag.slug}
            </div>
            {/* In an open folder, the way out: fixed at the bottom of the window, so nothing in the grid moves
                when it appears under the card being dragged. */}
            {open && (
              <div
                data-drop="out"
                className={`fixed inset-x-4 bottom-4 z-40 mx-auto max-w-xl rounded-2xl border-2 border-dashed px-4 py-5 text-center text-sm backdrop-blur ${
                  drag.over === 'out' ? 'border-blue-500 bg-blue-500/15' : 'border-current/30 bg-paper/90'
                }`}
              >
                Drop here to take it out of “{open.folder.name}”
              </div>
            )}
          </>
        )}
        {moving && (
          <MoveToFolder
            slug={moving.slug}
            folders={folders}
            current={moving.folder?.id}
            onPick={(id) => onMove(moving.slug, id)}
            onCreate={(folderName) => onNewFolder(moving.slug, folderName)}
            onClose={() => setMoving(null)}
          />
        )}
        {renaming && (
          <RenameFolder folder={renaming} onRename={(folderName) => onRenameFolder(renaming.id, folderName)} onClose={() => setRenaming(null)} />
        )}
      </div>
    </div>
  )
}
