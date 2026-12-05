import { type ReactNode, useEffect, useId, useRef, useState } from 'react'
import type { Folder } from './api'
import { FolderIcon } from './icons'

/**
 * The folders' two questions: where to move a project (Move to folder…, with New folder… in it), and a
 * folder's new name (Rename). Native modal dialogs, as the start page's More is: the page behind is
 * inert, Escape and a press on the backdrop shut them, and the browser puts the focus back where it was.
 * A name the server refuses — taken, empty, too long — is said in the dialog, in the server's words,
 * and the dialog stays open on it (folders.ts).
 */
function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: (close: () => void) => ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  const heading = useId()
  useEffect(() => ref.current?.showModal(), [])
  const close = () => ref.current?.close()
  return (
    <dialog
      ref={ref}
      aria-labelledby={heading}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
      className="m-auto w-[min(24rem,calc(100vw-2rem))] rounded-2xl border border-current/10 bg-paper p-0 text-ink shadow-2xl backdrop:bg-black/40"
    >
      <div className="p-4">
        <h2 id={heading} className="truncate text-base font-semibold">
          {title}
        </h2>
        {children(close)}
      </div>
    </dialog>
  )
}

/** A folder's name to type, sent with `submit`; its refusal is said under the field. */
function NameForm({ initial = '', action, submit, onDone, onCancel }: {
  initial?: string
  action: string
  submit: (name: string) => Promise<unknown>
  onDone: () => void
  onCancel?: () => void
}) {
  const [name, setName] = useState(initial)
  const [refusal, setRefusal] = useState('')
  const [pending, setPending] = useState(false)
  const said = useId()
  return (
    <form
      className="mt-3"
      onSubmit={async (e) => {
        e.preventDefault()
        if (pending) return
        setPending(true)
        try {
          await submit(name)
          onDone()
        } catch (err) {
          setRefusal((err as Error).message)
        } finally {
          setPending(false)
        }
      }}
    >
      <input
        autoFocus
        aria-label="folder name"
        aria-describedby={refusal ? said : undefined}
        aria-invalid={refusal ? true : undefined}
        placeholder="Folder name"
        // A name already there — a rename, or the one two dropped cards were given — is chosen whole,
        // so typing replaces it at once.
        onFocus={(e) => e.currentTarget.select()}
        value={name}
        onChange={(e) => {
          setName(e.target.value)
          setRefusal('')
        }}
        className="w-full rounded-xl border border-current/15 bg-transparent px-3 py-2 text-base md:text-sm outline-none focus:border-current/40"
      />
      <p id={said} role="alert" className={refusal ? 'mt-2 text-sm text-red-500' : undefined}>
        {refusal}
      </p>
      <div className="mt-3 flex justify-end gap-2">
        {onCancel && (
          <button type="button" onClick={onCancel} className="rounded-lg px-3 py-1.5 text-sm opacity-70 hover:opacity-100 hover:bg-current/5">
            Cancel
          </button>
        )}
        <button aria-disabled={pending} className="rounded-lg bg-ink px-3 py-1.5 text-sm text-paper aria-disabled:opacity-40">
          {action}
        </button>
      </div>
    </form>
  )
}

/**
 * Move to folder…: the folders that exist, by name, each a press away, and New folder…, which asks
 * for a name and makes the folder with this project in it. The folder it is already in is not offered.
 */
export function MoveToFolder({ slug, folders, current, onPick, onCreate, onClose }: {
  slug: string
  folders: Folder[]
  /** The folder it is in, if any. */
  current?: string
  onPick: (id: string) => void
  onCreate: (name: string) => Promise<unknown>
  onClose: () => void
}) {
  const offered = folders.filter((f) => f.id !== current)
  return (
    <Sheet title={`Move ${slug} to a folder`} onClose={onClose}>
      {(close) => (
        <>
          {offered.length > 0 && (
            <h3 className="mt-3 text-sm font-medium">Folders</h3>
          )}
          {offered.length > 0 && (
            <ul aria-label="folders" className="mt-2 max-h-60 overflow-y-auto divide-y divide-current/10 rounded-xl border border-current/10">
              {offered.map((f) => (
                <li key={f.id}>
                  <button
                    onClick={() => {
                      onPick(f.id)
                      close()
                    }}
                    className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-current/5 focus-visible:bg-current/10 outline-none"
                  >
                    <FolderIcon className="size-3.5 shrink-0 opacity-50" />
                    <span className="truncate">{f.name}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          <h3 className="mt-4 text-sm font-medium">New folder…</h3>
          <NameForm action="Create" submit={onCreate} onDone={close} onCancel={close} />
        </>
      )}
    </Sheet>
  )
}

/** A folder tile's Rename. */
export function RenameFolder({ folder, onRename, onClose }: {
  folder: Folder
  onRename: (name: string) => Promise<unknown>
  onClose: () => void
}) {
  return (
    <Sheet title={`Rename ${folder.name}`} onClose={onClose}>
      {(close) => <NameForm initial={folder.name} action="Rename" submit={onRename} onDone={close} onCancel={close} />}
    </Sheet>
  )
}
