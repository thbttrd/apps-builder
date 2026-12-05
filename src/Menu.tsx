import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { DotsIcon } from './icons'

/** One command: an action, or a link the browser follows — a download, which it handles itself. */
export type Item = { label: string; danger?: boolean; disabled?: boolean } & (
  | { onSelect: () => void }
  | { href: string; download: string }
)

/**
 * A ⋯ button and the menu it opens: a card's commands (the design log, *A project is managed from its
 * card*). Always visible, never on hover: a phone has no hover, and the `×` it replaces was missed at
 * md and up for being shown only under the pointer.
 *
 * The WAI-ARIA menu button: Enter, Space or a click opens it on its first item, the arrows, Home and
 * End move, Escape shuts it onto its button, and Tab, a choice or a press outside shuts it too.
 * Absolute, under the button and flush with its right edge, the card's right; above it when the
 * window has no room below, so it stays inside near the bottom, and it scrolls with the page.
 */
export default function Menu({ label, items }: { label: string; items: Item[] }) {
  const [open, setOpen] = useState(false)
  /** Opens upwards: there is no room below the button. */
  const [up, setUp] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const id = useId()

  const entries = () => [...(list.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])]
  const shut = (focusButton: boolean) => {
    setOpen(false)
    if (focusButton) button.current?.focus()
  }

  // Placed before paint, then the first item focused: a menu that flashes below and jumps up, or a
  // focus that lands while it is still below the fold, would scroll the page for nothing.
  useLayoutEffect(() => {
    if (!open || !button.current || !list.current) return
    const b = button.current.getBoundingClientRect()
    const h = list.current.offsetHeight
    setUp(b.bottom + h + 8 > window.innerHeight && b.top - h - 8 > 0)
    entries()[0]?.focus({ preventScroll: true })
  }, [open])

  // A press anywhere else shuts it, and leaves the focus where that press put it.
  useEffect(() => {
    if (!open) return
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', away)
    return () => document.removeEventListener('pointerdown', away)
  }, [open])

  function onKey(e: React.KeyboardEvent) {
    const all = entries()
    const at = all.indexOf(document.activeElement as HTMLElement)
    const go = (i: number) => all[(i + all.length) % all.length]?.focus()
    if (e.key === 'Escape') shut(true)
    else if (e.key === 'ArrowDown') go(at + 1)
    else if (e.key === 'ArrowUp') go(at - 1)
    else if (e.key === 'Home') go(0)
    else if (e.key === 'End') go(all.length - 1)
    else if (e.key === 'Tab') return setOpen(false)
    else return
    e.preventDefault()
    e.stopPropagation()
  }

  const row = 'block w-full px-3 py-2 text-left outline-none hover:bg-current/5 focus-visible:bg-current/10 aria-disabled:opacity-40 aria-disabled:pointer-events-none'

  return (
    <div ref={box} className="relative shrink-0">
      <button
        ref={button}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        title="commands"
        className="-mt-1 -mr-1 grid size-8 place-items-center rounded-lg opacity-60 hover:opacity-100 hover:bg-current/5 aria-expanded:opacity-100 aria-expanded:bg-current/5"
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault()
            setOpen(true)
          }
        }}
      >
        <DotsIcon className="size-4" />
      </button>
      {open && (
        <div
          ref={list}
          id={id}
          role="menu"
          aria-label={label}
          onKeyDown={onKey}
          className={`absolute right-0 z-20 min-w-40 overflow-hidden rounded-xl border border-current/10 bg-paper py-1 text-sm shadow-lg shadow-black/10 ${up ? 'bottom-full mb-1' : 'top-full mt-1'}`}
        >
          {items.map((item) =>
            'href' in item ? (
              <a
                key={item.label}
                role="menuitem"
                tabIndex={-1}
                href={item.href}
                download={item.download}
                aria-disabled={item.disabled || undefined}
                className={row}
                onClick={() => shut(true)}
              >
                {item.label}
              </a>
            ) : (
              <button
                key={item.label}
                role="menuitem"
                tabIndex={-1}
                aria-disabled={item.disabled || undefined}
                className={`${row} ${item.danger ? 'text-red-500' : ''}`}
                onClick={() => {
                  if (item.disabled) return
                  shut(true)
                  item.onSelect()
                }}
              >
                {item.label}
              </button>
            ),
          )}
        </div>
      )}
    </div>
  )
}
