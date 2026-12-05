import { useEffect, useState } from 'react'
import Changes from './Changes'
import Files from './Files'
import { GROUP, OFF, ON, SEGMENT } from './ui'

type View = 'files' | 'changes'

const VIEWS: { key: View; label: string }[] = [
  { key: 'files', label: 'Files' },
  { key: 'changes', label: 'Changes' },
]

/**
 * The code pane: a switch at its top between Files, the tree and the editor, and Changes, what the
 * newest version changed. A view of the pane rather than a chip of its own: the chip bar was
 * measured full on a phone (the design log, *Chip bar and More › Settings*).
 *
 * Files stays mounted under Changes, only hidden, as the pane itself is under the other chips: its
 * tabs, unsaved buffers and colours are where they were left, and it goes on following the builder
 * out of sight without bringing itself back. Changes is mounted only while it shows, so it is read
 * afresh each time it is picked. The workspace mounts this pane once and hides it, so the view
 * picked stays picked across chips while the project is open, and so does the version Changes
 * shows: the newest, or the one a History row's Changes asked for (`show`) until "newest".
 */
export default function Code({ slug, show }: { slug: string; show: { sha: string | null } | null }) {
  const [view, setView] = useState<View>(show ? 'changes' : 'files')
  /** The version Changes shows, or null for the newest, which follows new versions and a running turn. */
  const [version, setVersion] = useState(show?.sha ?? null)
  /** A file Changes asked Files to open. A new object each time, so asking twice opens it twice. */
  const [reveal, setReveal] = useState<{ path: string } | null>(null)

  // History's Changes, pressed: that version, on Changes.
  useEffect(() => {
    if (!show) return
    setVersion(show.sha)
    setView('changes')
  }, [show])

  return (
    <>
      <div className="shrink-0 border-b border-current/10 px-2 py-1.5 flex items-center">
        <div role="group" aria-label="code view" className={`flex ${GROUP}`}>
          {VIEWS.map(({ key, label }) => (
            <button key={key} type="button" onClick={() => setView(key)} aria-pressed={view === key} className={`${SEGMENT} ${view === key ? ON : OFF}`}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className={view === 'files' ? 'flex-1 min-h-0 flex' : 'hidden'}>
        <Files slug={slug} reveal={reveal} />
      </div>
      {/* Keyed on the version: another one starts at the top, with its own folds. */}
      {view === 'changes' && (
        <Changes
          key={version ?? 'newest'}
          slug={slug}
          version={version}
          onNewest={() => setVersion(null)}
          onOpen={(path) => {
            setReveal({ path })
            setView('files')
          }}
        />
      )}
    </>
  )
}
