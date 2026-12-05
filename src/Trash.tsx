import ThemeToggle from './ThemeToggle'
import type { Trashed } from './api'
import { ago } from './format'
import { TRASH_DAYS, daysLeft } from '../shared/trash'

/**
 * The trash, a screen on the same terms as About: the whole window, `‹ Projects` the way back. What a
 * card's Delete moved here waits TRASH_DAYS to be put back (server/trash.ts); Delete now is the one
 * press that cannot be undone, so it is the one that asks.
 *
 * A row per project rather than the dashboard's grid: what it holds is to be found and acted on, not
 * looked at, and a row keeps both buttons in reach at 320 px. The picture is the card's, kept with it.
 */
export default function Trash({
  items,
  busy,
  error,
  note,
  onBack,
  onPutBack,
  onDeleteNow,
}: {
  items: Trashed[]
  busy: boolean
  error: string | null
  /** What the last Put back did — under which name the project came back — or ''. */
  note: string
  onBack: () => void
  onPutBack: (t: Trashed) => void
  onDeleteNow: (t: Trashed) => void
}) {
  const left = (t: Trashed) => {
    const n = daysLeft(t.deletedAt)
    return n === 0 ? 'removed within the hour' : `${n} day${n === 1 ? '' : 's'} left`
  }
  const button = 'rounded-lg border border-current/15 px-3 py-1.5 text-sm hover:bg-current/5 aria-disabled:opacity-40'

  return (
    <div className="h-dvh overflow-y-auto bg-paper text-ink">
      <header className="sticky top-0 z-10 bg-paper/85 backdrop-blur border-b border-current/10">
        <div className="mx-auto max-w-3xl px-4 md:px-8 py-3 flex items-center gap-2">
          <button onClick={onBack} className="-ml-2 rounded-lg px-2 py-1 text-sm opacity-70 hover:opacity-100 hover:bg-current/5">
            ‹ Projects
          </button>
          <div className="flex-1" />
          <ThemeToggle className="flex" />
        </div>
      </header>

      <div className="mx-auto max-w-3xl px-4 md:px-8 py-6 md:py-10">
        <h2 className="text-2xl md:text-3xl font-semibold tracking-tight">Trash</h2>
        <p className="mt-2 text-sm opacity-60">
          A deleted project waits here {TRASH_DAYS} days, with its history and its data, then goes for good.
        </p>
        {/* A status, always rendered, so a screen reader says it when Put back fills it (Projects.tsx's hint). */}
        <p role="status" className={note ? 'mt-4 text-sm' : undefined}>
          {note}
        </p>
        {error && (
          <p role="alert" className="mt-4 text-sm text-red-500">
            {error}
          </p>
        )}

        {items.length === 0 ? (
          <p className="mt-16 text-center text-sm opacity-50">The trash is empty.</p>
        ) : (
          <ul className="mt-6 divide-y divide-current/10 border-y border-current/10">
            {items.map((t) => (
              <li key={t.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
                <div className="relative w-20 sm:w-28 aspect-16/10 shrink-0 overflow-hidden rounded-lg border border-current/10 bg-current/5">
                  {t.shotAt && (
                    <img
                      src={`/api/trash/${t.id}/screenshot?v=${encodeURIComponent(t.shotAt)}`}
                      alt=""
                      className="absolute inset-0 h-full w-full object-cover object-top"
                    />
                  )}
                </div>
                {/* At least 10rem, so on a phone the buttons wrap to a line of their own rather than
                    squeezing "Deleted 3d ago · 27 days left" to a word a line. */}
                <div className="min-w-40 flex-1">
                  <p className="truncate text-sm font-medium">{t.slug}</p>
                  <p className="text-xs opacity-50">
                    Deleted {ago(t.deletedAt)} · {left(t)}
                  </p>
                </div>
                {/* aria-disabled, never disabled: a button disabled under the focus drops it (Projects.tsx). */}
                <div className="flex shrink-0 gap-2">
                  <button
                    aria-label={`put back ${t.slug}`}
                    aria-disabled={busy}
                    className={button}
                    onClick={() => !busy && onPutBack(t)}
                  >
                    Put back
                  </button>
                  <button
                    aria-label={`delete ${t.slug} now`}
                    aria-disabled={busy}
                    className={`${button} text-red-500`}
                    onClick={() => !busy && onDeleteNow(t)}
                  >
                    Delete now
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
