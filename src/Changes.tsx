import { useId, useLayoutEffect, useRef, useState } from 'react'
import FileTree, { treeOrder } from './FileTree'
import { DiffLines } from './ToolRow'
import { type Changes as Version, type FileChange, api } from './api'
import { ago } from './format'
import { useChat, useLatest } from './hooks'
import { ChevronIcon } from './icons'
import { size } from '../shared/labels'

/** Up to this many files a version's sections start open, so a turn's few read at once; past it,
 *  a first build's dozens start closed, as a list. */
const OPEN_FILES = 10
/** And past this many changed lines a file's section starts closed, whatever the version. */
const OPEN_LINES = 500

const NONE: ReadonlyMap<string, boolean> = new Map()

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`

/** +N in green, −M in red, each where it is not zero. */
function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="shrink-0 font-mono text-xs tabular-nums">
      {added > 0 && <span className="text-green-700 dark:text-green-400">+{added}</span>}
      {added > 0 && removed > 0 && ' '}
      {removed > 0 && <span className="text-red-600 dark:text-red-400">−{removed}</span>}
    </span>
  )
}

/** A file the version created or deleted, said beside its name. */
function Mark({ status }: { status: FileChange['status'] }) {
  if (status === 'changed') return null
  return (
    <span
      className={`shrink-0 rounded px-1 text-[11px] font-medium ${
        status === 'new' ? 'bg-green-500/15 text-green-700 dark:text-green-300' : 'bg-red-500/15 text-red-700 dark:text-red-300'
      }`}
    >
      {status}
    </span>
  )
}

/**
 * One file's section: a header that stays at the top while its diff scrolls under it — the chevron,
 * the path, the mark and the counts, which fold and unfold it, and "open in Files" — and the diff as
 * a write row in the chat draws it.
 */
function Section({ file, open, onToggle, onOpen }: { file: FileChange; open: boolean; onToggle: () => void; onOpen: () => void }) {
  const id = useId()
  return (
    <section data-path={file.path} aria-labelledby={`${id}b`}>
      <div className="sticky top-0 z-10 flex items-center gap-1 border-b border-current/10 bg-paper pr-1.5">
        <button
          id={`${id}b`}
          type="button"
          aria-expanded={open}
          aria-controls={`${id}r`}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-2 py-2.5 pl-3 text-left hover:[&>svg]:opacity-100"
        >
          <ChevronIcon className={`size-3.5 shrink-0 opacity-50 transition-transform motion-reduce:transition-none ${open ? '' : '-rotate-90'}`} />
          <span className="min-w-0 flex-1 truncate font-mono text-[13px]" title={file.path}>
            {file.path}
          </span>
          <Mark status={file.status} />
          {/* A binary file has no lines to count: its size instead, as copy_file's row says it. */}
          {file.binary && file.size !== undefined ? (
            <span className="shrink-0 text-xs tabular-nums opacity-60">{size(file.size)}</span>
          ) : (
            <Counts added={file.added} removed={file.removed} />
          )}
        </button>
        {/* Nothing to open of a file that is gone. */}
        {file.status !== 'deleted' && (
          <button
            type="button"
            onClick={onOpen}
            title={`open ${file.path} in Files`}
            className="shrink-0 rounded-md px-2 py-1.5 text-sm opacity-60 hover:bg-current/5 hover:opacity-100"
          >
            open in Files
          </button>
        )}
      </div>
      <div id={`${id}r`} role="region" aria-labelledby={`${id}b`} hidden={!open} className="py-1 font-mono text-xs leading-5">
        {open &&
          (file.binary ? (
            <p className="px-3 py-1 font-sans text-sm opacity-60">not a text file{file.size !== undefined && `, ${size(file.size)}`}</p>
          ) : file.large ? (
            <p className="px-3 py-1 font-sans text-sm opacity-60">too large to show</p>
          ) : file.lines.length === 0 ? (
            <p className="px-3 py-1 font-sans text-sm opacity-60">no line changed</p>
          ) : (
            <DiffLines lines={file.lines} />
          ))}
      </div>
    </section>
  )
}

/**
 * The code pane's Changes view: what the newest version changed, one section per file (GET
 * /changes). While a turn runs, what it has written so far. Mounted only while it shows (Code.tsx),
 * so it is read afresh each time it is picked — after a save in Files, too — and follows the same
 * signals as the tree while it is on screen: the two ends of a turn and each batch of its writes,
 * which a restore bumps as well.
 *
 * Or an older version, which a History row's Changes asked for (`version`): what it changed, read
 * once, whatever turns run meanwhile. The header says it is not the newest, and "newest" goes back.
 *
 * On the left, from md, the files the version changed, folded into their folders as the tree folds
 * them; a click brings that file's section into view, opened. Below md, the sections alone.
 */
export default function Changes({
  slug,
  version: asked,
  onNewest,
  onOpen,
}: {
  slug: string
  /** An older version to show, or null for the newest. */
  version: string | null
  onNewest: () => void
  onOpen: (path: string) => void
}) {
  const [version, setVersion] = useState<Version | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Picked, not the whole state: that is new with every `thought`, four times a second.
  const busy = useChat(slug, (s) => s.busy) && asked === null
  const writes = useChat(slug, (s) => s.writes)
  useLatest(
    () => api<Version>(`/api/projects/${slug}/changes${asked === null ? '' : `?sha=${encodeURIComponent(asked)}`}`),
    // An older version is what it was: the turn's signals move the newest only.
    [slug, asked, busy, asked === null && writes],
    (d) => {
      setError(null)
      setVersion(d)
    },
    (e) => setError(e.message),
  )

  /**
   * A turn is running. `busy` turns as the message is sent, and the server claims the project for
   * the turn only once it has loaded the model catalog, so a read in between answers that none runs
   * (measured: the header named the last version for four minutes, until the turn's first write).
   * Until a read finds it running, it has written nothing.
   */
  const running = !!version && (version.running || busy)
  /**
   * The sections folded or unfolded by hand, by path, for the version they were folded in: another
   * version, the finished turn the running one becomes included, starts from the defaults again.
   */
  const key = version ? `${running ? 'running on ' : ''}${version.sha}` : ''
  const [hand, setHand] = useState({ key, by: NONE })
  const by = hand.key === key ? hand.by : NONE
  const fold = (path: string, open: boolean) => setHand({ key, by: new Map(by).set(path, open) })

  /** The file last picked in the list. A new object each pick, so picking it again scrolls again. */
  const [picked, setPicked] = useState<{ path: string } | null>(null)
  const sections = useRef<HTMLDivElement>(null)
  // Its section to the top, opened in the same render. Not scrollIntoView: that scrolls every
  // scroller above too, the pane deck included (the design log, The pane strip scrolls sideways only).
  // The sections' scroller is `relative`, so offsetTop is into it.
  useLayoutEffect(() => {
    const s = sections.current
    const at = picked && s ? [...s.children].find((c) => c instanceof HTMLElement && c.dataset.path === picked.path) : null
    if (s && at instanceof HTMLElement) s.scrollTop = at.offsetTop
  }, [picked])

  if (!version) {
    return <p className={`flex-1 grid place-items-center text-sm ${error ? 'text-red-500' : 'opacity-50'}`}>{error ?? '…'}</p>
  }

  // In the list's order: directories first, as the tree shows them.
  const of = new Map(running && !version.running ? [] : version.files.map((f) => [f.path, f]))
  const paths = treeOrder([...of.keys()])
  const files = paths.map((p) => of.get(p)!)
  const opened = (f: FileChange) => by.get(f.path) ?? (files.length <= OPEN_FILES && f.added + f.removed <= OPEN_LINES)

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      <header className="shrink-0 border-b border-current/10 px-3 py-2 flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium" title={running ? undefined : version.subject}>
            {running ? (
              'A turn is in progress'
            ) : (
              <>
                {/* As History draws it. */}
                {version.kind === 'restore' && <span className="opacity-50">⟲ </span>}
                {version.subject || 'No version yet'}
              </>
            )}
          </p>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-[13px]">
            <span className="opacity-50">
              {running ? 'written so far' : <span className="font-mono">{`${version.sha} · ${ago(version.at)}`}</span>}
              {` · ${plural(files.length, 'file')}`}
            </span>
            <Counts added={files.reduce((n, f) => n + f.added, 0)} removed={files.reduce((n, f) => n + f.removed, 0)} />
            {asked !== null && <span className="opacity-50">· not the newest</span>}
          </p>
        </div>
        {asked !== null && (
          <button
            type="button"
            onClick={onNewest}
            title="what the newest version changed"
            className="shrink-0 rounded-lg border border-current/20 px-3 py-1.5 text-sm hover:bg-current/5"
          >
            newest
          </button>
        )}
      </header>

      {files.length === 0 ? (
        <p className="flex-1 grid place-items-center text-sm opacity-50">
          {running ? 'Nothing written yet.' : 'This version changed no file.'}
        </p>
      ) : (
        <div className="flex-1 min-h-0 flex">
          {/* Where the tree is in Files, and as wide; from md only (the design log, the Changes view). */}
          <div className="hidden md:flex md:w-[clamp(10rem,40%,16rem)] shrink-0 flex-col min-h-0 overflow-y-auto border-r border-current/10">
            <FileTree
              files={paths}
              selected={picked?.path ?? null}
              onSelect={(path) => {
                fold(path, true)
                setPicked({ path })
              }}
              aside={(path) => {
                const f = of.get(path)!
                return (
                  <>
                    <Mark status={f.status} />
                    <Counts added={f.added} removed={f.removed} />
                  </>
                )
              }}
            />
          </div>
          <div ref={sections} className="relative flex-1 min-w-0 min-h-0 overflow-y-auto overscroll-contain">
            {files.map((f) => (
              <Section
                key={f.path}
                file={f}
                open={opened(f)}
                onToggle={() => fold(f.path, !opened(f))}
                onOpen={() => onOpen(f.path)}
              />
            ))}
          </div>
        </div>
      )}

      {error && (
        <p className="absolute bottom-0 inset-x-0 px-3 py-2 text-sm text-red-500 bg-paper border-t border-current/10">{error}</p>
      )}
    </div>
  )
}
