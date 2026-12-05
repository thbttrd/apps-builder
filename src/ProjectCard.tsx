import Menu, { type Item } from './Menu'
import type { Project } from './api'
import { ago } from './format'

/**
 * One project on the projects screen: its picture, its name, when it was edited, and its ⋯ (Menu.tsx).
 * `folder` is said under the name when the card is shown away from its folder — a search's results,
 * which draw every project that matches as a card, wherever it is filed.
 */
export default function ProjectCard({ p, folder, items, onOpen, drop, marked, lifted, onPointerDown }: {
  p: Project
  folder?: string
  items: Item[]
  onOpen: (slug: string) => void
  /** Its `data-drop` (drag.ts) when another card may be dropped on it; marked while one is over it. */
  drop?: string
  marked?: boolean
  /** It is the card being dragged. */
  lifted?: boolean
  onPointerDown?: (e: React.PointerEvent) => void
}) {
  return (
    <li
      className={`group ${lifted ? 'opacity-40' : ''}`}
      data-drop={drop}
      onPointerDown={onPointerDown}
      // Not the browser's own drag of a picture or of selected text: drag.ts drags the card.
      onDragStart={(e) => e.preventDefault()}
    >
      {/* The thumbnail opens it too, for a pointer: an overlay, not a wrapper, since a
          <button> may not contain an <iframe>. Not a second control: the name below is
          the one a keyboard and a screen reader reach. */}
      <div
        className={`relative aspect-16/10 overflow-hidden rounded-2xl border bg-current/5 transition ${
          marked ? 'border-blue-500 ring-4 ring-blue-500/30' : 'border-current/10 group-hover:border-current/30'
        }`}
      >
        <Picture p={p} live />
        <div aria-hidden className="absolute inset-0 cursor-pointer" onClick={() => onOpen(p.slug)} />
      </div>

      <div className="mt-3 flex items-start gap-2">
        <span
          aria-hidden
          className={`mt-1.5 size-1.5 rounded-full shrink-0 ${p.running ? 'bg-emerald-500' : 'bg-current/25'}`}
          title={p.running ? `running on :${p.port}` : 'stopped'}
        />
        <div className="flex-1 min-w-0">
          <button
            className="block max-w-full truncate text-sm font-medium hover:underline"
            onClick={() => onOpen(p.slug)}
            aria-label={`open ${p.slug}`}
          >
            {p.slug}
          </button>
          {folder && <p className="truncate text-xs opacity-70">in {folder}</p>}
          <p className="text-xs opacity-50">
            {/* The dot's colour, in words. */}
            <span className="sr-only">{p.running ? 'Running. ' : 'Stopped. '}</span>
            Edited {ago(p.updatedAt)} · {p.turns} turn{p.turns === 1 ? '' : 's'}
          </p>
        </div>
        {/* Where the × was, which showed at md and up only under the pointer and so
            was missed: visible at every width, and the way to every command a card
            has. Download is the browser's own: a link, saved as the server names it.
            Delete asks nothing: it moves the project to the trash, from which it can be
            put back. */}
        <Menu label={`commands for ${p.slug}`} items={items} />
      </div>
    </li>
  )
}

/**
 * What a project looks like, filling a positioned box: a card's picture, and a cell of a folder tile's
 * mosaic. `live`: a running project shows itself, in an iframe; a mosaic's cell never does, as four
 * running apps in one tile would be four apps served for a thumbnail.
 */
export function Picture({ p, live = false }: { p: Project; live?: boolean }) {
  return !p.built ? (
    /* Before its first build a project's preview is the template, running or
       photographed: the one thing not to show as what the project is. */
    <div className="absolute inset-0 grid place-items-center bg-linear-to-br from-sky-400/15 via-fuchsia-400/10 to-orange-400/15">
      {live && <span className="text-xs opacity-50">not built yet</span>}
    </div>
  ) : live && p.running && p.url ? (
    /*
      A running project's card is the running app itself: free, and always
      current. A stopped one falls through to the last frame recordShot()
      wrote — see "Preview screenshots" in the private design log. (This comment used
      to say there was no screenshotter, eight lines above the branch that
      renders one.) Three times the card's size scaled back to a third lays
      the app out at a desktop width — a card-width viewport would render
      its phone layout instead.
    */
    <iframe
      src={p.url}
      title={`${p.slug} preview`}
      tabIndex={-1}
      loading="lazy"
      className="absolute left-0 top-0 w-[300%] h-[300%] origin-top-left scale-[0.3333] pointer-events-none border-0 bg-white"
    />
  ) : p.shotAt ? (
    /* Stopped, but it has been photographed: show what it looked like the
       last time it ran. The dot below is what says it is not live now. */
    <img
      src={`/api/projects/${p.slug}/screenshot?v=${encodeURIComponent(p.shotAt)}`}
      alt=""
      className="absolute inset-0 w-full h-full object-cover object-top"
    />
  ) : (
    <div className="absolute inset-0 grid place-items-center bg-linear-to-br from-emerald-400/10 via-transparent to-sky-400/15">
      {live && <span className="text-xs opacity-40">never run</span>}
    </div>
  )
}
