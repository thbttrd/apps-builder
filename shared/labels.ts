/**
 * What a chat row prints after the tool's name, and whether it says refused (refusedWrite,
 * below). Shared by the server, which sends it live, and the client, which rebuilds the rows
 * from stored history on reload — one definition, so a reloaded row cannot read differently
 * from the live one. No imports: the client bundle pulls this file in whole.
 *
 * A check_app row carries its viewport, step count and whether it asked for a look —
 * `/ · mobile · 3 steps · look` — which is the difference between "it loaded" and "it used
 * the page on a phone and looked at it". An update_plan row carries how far the plan has got,
 * and a write_design row its example and name: `B · Soft paper`; an add_service row, the service.
 * A copy_file row, `public/models/chair.glb · 2.4 MB · CC0 · polyhaven.com`: the size once its
 * result says it (`output`: the tool's answer live, or the stored result's on a reload).
 */
export function toolDetail(name: string, input: unknown, output?: unknown): string | undefined {
  const i = (input ?? {}) as {
    path?: unknown
    viewport?: unknown
    steps?: unknown
    look?: unknown
    id?: unknown
    name?: unknown
    service?: unknown
    licence?: unknown
    source?: unknown
    url?: unknown
  }
  switch (name) {
    case 'copy_file': {
      if (typeof i.path !== 'string') return undefined
      const said = typeof output === 'string' ? output : (output as { value?: unknown } | undefined)?.value
      const copied = typeof said === 'string' ? /^copied \S+: ([\d.]+ (?:bytes|KB|MB)),/.exec(said)?.[1] : undefined
      return [i.path, copied, typeof i.licence === 'string' ? i.licence.trim() : '', siteOf(i.source) || siteOf(i.url)].filter(Boolean).join(' · ')
    }
    case 'add_service':
      return typeof i.service === 'string' ? i.service : undefined
    case 'write_design':
      return typeof i.id !== 'string' ? undefined : typeof i.name === 'string' && i.name ? `${i.id} · ${i.name}` : i.id
    case 'update_plan':
      return Array.isArray(i.steps) ? `${i.steps.filter((s: { status?: unknown } | null) => s?.status === 'done').length}/${i.steps.length} done` : undefined
    case 'check_app': {
      if (typeof i.path !== 'string') return undefined
      const n = Array.isArray(i.steps) ? i.steps.length : 0
      return [
        i.path,
        typeof i.viewport === 'string' && i.viewport !== 'desktop' ? i.viewport : '',
        n ? `${n} step${n > 1 ? 's' : ''}` : '',
        // A question (a model that cannot read images, and every look before #114), or {question?}.
        (typeof i.look === 'string' && i.look) || (typeof i.look === 'object' && i.look !== null) ? 'look' : '',
      ]
        .filter(Boolean)
        .join(' · ')
    }
    default:
      return typeof i.path === 'string' ? i.path : undefined
  }
}

/**
 * A tool's answer that said no, read off the words the tools answer with — "Not written…",
 * "Plan not saved…", "no such file…", "path must start with…". ponytail: a refusal worded
 * otherwise (a design example's check) counts as done; add its words here when that matters.
 * The trace counts a step's refusals by it (server/trace.ts), and the chat marks a write's row.
 */
export const refused = (out: unknown) => typeof out === 'string' && /^(Not |Plan not saved|no such file|path must start with)/.test(out)

/**
 * Whether a write_file, edit_file, delete_file or copy_file call changed nothing, from how it ended: it
 * said no (`out`, what it answered — the gate's "Not written" while the design comes first, the plan is
 * held for the person or the message's money is spent; a file that is apps-builder's; an edit that
 * could not be placed; a copy's "Not copied"), or it `failed`: it threw on its path, or its arguments
 * would not parse.
 * Its row says refused and has no diff to open, so it does not read as a file that changed.
 */
export const refusedWrite = (name: string, out: unknown, failed = false) =>
  (name === 'write_file' || name === 'edit_file' || name === 'delete_file' || name === 'copy_file') && (failed || refused(out))

/** An address's host as a person names the site: polyhaven.com for https://www.polyhaven.com/a/chair. */
function siteOf(url: unknown): string {
  if (typeof url !== 'string') return ''
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** A file's size as the rows and copy_file's answers say it: 812 bytes, 293 KB, 2.4 MB, 16 MB. */
export function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`
  const kb = bytes / 1024
  if (kb < 1024) return `${Math.round(kb)} KB`
  const mb = kb / 1024
  return `${mb < 10 ? Number(mb.toFixed(1)) : Math.round(mb)} MB`
}
