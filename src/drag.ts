import { useRef, useState } from 'react'

/**
 * Filing a card by dragging it, with a mouse (the design log, *A project is managed from its card*, contract
 * 4). Pointer events, not HTML drag and drop: the press must become a drag only past 3 px (*The dragged
 * edge*), a finger must never lift a card — touch scrolls the page as it always has, and the menu files
 * it there — and the click a drag ends on must not open the project. Each of those is a line here, and
 * would be a fight with the browser there.
 *
 * What a card can land on carries `data-drop`: `card:<slug>`, `folder:<id>`, or `out`, the place an open
 * folder shows while a card is dragged. The pointer's element is asked at each move, so whatever is
 * under it — an iframe is `pointer-events: none` under its card's overlay — is a target or nothing.
 */
export type Target = { kind: 'card'; slug: string } | { kind: 'folder'; id: string } | { kind: 'out' }
/** A card being dragged: where the pointer is, and the `data-drop` it is over, if any. */
export type Drag = { slug: string; x: number; y: number; over: string | null }

/** The 3 px a press must move to be a drag. */
const SLOP = 3

function targetOf(key: string): Target {
  const at = key.indexOf(':')
  const rest = key.slice(at + 1)
  if (key.startsWith('card:')) return { kind: 'card', slug: rest }
  if (key.startsWith('folder:')) return { kind: 'folder', id: rest }
  return { kind: 'out' }
}

/**
 * `start(slug)` is a card's onPointerDown. `drop` runs once a dragged card is let go over a target;
 * let go elsewhere, or after Escape, nothing happens. Off (`enabled` false) while the field has text:
 * a search's cards are from everywhere, and no drop there would mean one thing.
 */
export function useCardDrag(enabled: boolean, drop: (slug: string, target: Target) => void) {
  const [drag, setDrag] = useState<Drag | null>(null)
  // The latest `drop`, for a gesture that began a render ago.
  const onDrop = useRef(drop)
  onDrop.current = drop

  const start = (slug: string) => (e: React.PointerEvent) => {
    if (!enabled || e.pointerType !== 'mouse' || e.button !== 0) return
    // Its ⋯ is a button of its own, not a handle.
    if ((e.target as Element).closest('[aria-haspopup="menu"], [role="menu"]')) return
    const x0 = e.clientX
    const y0 = e.clientY
    let lifted = false
    let over: string | null = null
    const select = document.body.style.userSelect

    const move = (ev: PointerEvent) => {
      if (!lifted && Math.hypot(ev.clientX - x0, ev.clientY - y0) < SLOP) return
      if (!lifted) {
        lifted = true
        // The press began a text selection on the card's name; a drag is not one.
        document.getSelection()?.removeAllRanges()
        document.body.style.userSelect = 'none'
      }
      const key = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('[data-drop]')?.dataset.drop ?? null
      over = key === `card:${slug}` ? null : key
      setDrag({ slug, x: ev.clientX, y: ev.clientY, over })
    }
    const end = (land: boolean) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('keydown', key, true)
      setDrag(null)
      if (!lifted) return
      document.body.style.userSelect = select
      // The click a drag ends on is not a press on what is under it: it must not open a project. It is
      // dispatched in this same task, right after pointerup; a drag let go with no click under it leaves
      // the listener, which the timeout takes away.
      const swallow = (ev: MouseEvent) => {
        ev.stopPropagation()
        ev.preventDefault()
      }
      window.addEventListener('click', swallow, { capture: true, once: true })
      setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0)
      if (land && over) onDrop.current(slug, targetOf(over))
    }
    const up = () => end(true)
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return
      ev.stopPropagation()
      end(false)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('keydown', key, true)
  }

  return { drag, start }
}

/**
 * The name of the folder two dropped cards make: what their names share at the start, cut at a word
 * (`running-fox-2` and `running-fox-glm` give "running-fox", `tetris` and `tetris-2` "tetris"), or
 * "New folder" when they share no word. Then the first of it, "<it> 2", "<it> 3"… no folder has yet,
 * compared without case as the server compares them (folders.ts).
 */
export function sharedName(a: string, b: string, taken: string[] = []): string {
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  const atWord = (s: string) => i === s.length || s[i] === '-'
  const shared = a.slice(0, i)
  const cut = atWord(a) && atWord(b) ? shared : shared.slice(0, shared.lastIndexOf('-') + 1)
  const base = cut.replace(/-+$/, '') || 'New folder'
  const used = new Set(taken.map((t) => t.toLowerCase()))
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base} ${n}`
    if (!used.has(name.toLowerCase())) return name
  }
}
