/**
 * Files brought into a project from a public address (copy_file, #115): fetched by apps-builder with the
 * relay's guard (fetch-relay.mjs: public addresses only, judged at the socket and at each redirect), written
 * under public/, where vite serves them as they are, and listed in ASSETS.md at the project's root with where
 * each came from and the licence the builder stated for it. The licence is recorded, never checked.
 *
 * A file goes into the turn's commit like any write, and sync pushes it to the pod before the next check.
 */
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { dirname, extname, join, relative, sep } from 'node:path'
import { size } from '../shared/labels'
import { RelayError, TooLarge, relayFetch } from './fetch-relay.mjs'
import { META_DIR, sourcePath } from './project'

/** The list, at the project's root: a person reads it in the Code pane, and Download carries it. */
export const ASSETS = 'ASSETS.md'
/** One file. sync leaves out a file over about 18 MB (MAX_FILE in sync.ts): a copy stays under it. */
export const MAX_COPY = 16 * 1024 * 1024
/** Everything under public/. The pod's /app is a 256 MiB emptyDir, and Download clones the history. */
export const MAX_PUBLIC = 100 * 1024 * 1024
/** A copy's whole fetch, redirects and body: the relay's 15 s is for a page of JSON, not 16 MB. */
const COPY_TIMEOUT_MS = 120_000
/**
 * What a browser would run as a page or a script on the preview's origin, as the relay's answers are kept
 * from being one (*A relayed answer is never a page*). A list of what is refused, not of what is allowed:
 * MakeHuman's data comes in text formats of its own, which an allowlist of asset types would refuse.
 */
const PAGE_OR_SCRIPT = ['html', 'htm', 'xhtml', 'xml', 'svg', 'js', 'mjs', 'cjs']
/** The same, as the source labels it: text/html, any XML (svg+xml, xhtml+xml…), any JavaScript. */
const PAGE_OR_SCRIPT_TYPE = /^\s*(text\/html|[\w.+-]+\/([\w.-]+\+)?xml|[\w.+-]+\/(x-)?(java|ecma)script)\s*(;|$)/i
/** What a licence is not: the builder states one, or the file stays out. */
const NO_LICENCE = /^(|unknown|none|n\/?a|-+|\?+|not stated|unspecified)$/i

export type CopyInput = { url: string; path: string; licence: string; source: string }
/** For the tests only, as relayFetch's own `isPrivate`: their upstream is local, and plain http. */
export type CopyOptions = { isPrivate?: (ip: string) => boolean; plainHttp?: boolean }
/** What copy_file answers: done, with the project-relative path, or a sentence saying which rule refused it. */
export type Copied = { copied: string; path: string } | { refused: string }

/** The day as ASSETS.md writes it. */
const today = () => new Date().toISOString().slice(0, 10)
const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/**
 * Bring `input.url` into the project at `input.path`, or say why not. Nothing is written until the whole file
 * has arrived and passed every rule: a refusal mid-download leaves the project as it was. `land` writes it,
 * in the caller's change queue: the download runs outside it, so a slow site holds no other write.
 */
export async function copyFile(dir: string, input: CopyInput, options: CopyOptions = {}, land: <T>(fn: () => Promise<T>) => Promise<T> = (fn) => fn()): Promise<Copied> {
  const { url } = input
  const licence = clean(input.licence)
  const asked = `${url} to ${input.path}`
  if (NO_LICENCE.test(licence)) {
    return { refused: `Not copied (${asked}): no licence named. Give the licence the source states for this file (CC0, CC-BY 4.0…); a file whose licence you do not know stays out.` }
  }
  let target: URL
  try {
    target = new URL(url)
  } catch {
    return { refused: `Not copied: ${JSON.stringify(url.slice(0, 200))} is not an address. Give the file's https address.` }
  }
  if (target.protocol !== 'https:' && !(options.plainHttp && target.protocol === 'http:')) {
    return { refused: `Not copied (${asked}): only an https address is fetched, not ${target.protocol}.` }
  }
  const where = await placeOf(dir, input.path)
  if ('refused' in where) return { refused: `Not copied (${asked}): ${where.refused}` }
  const { rel, full } = where
  const ext = extname(rel).slice(1).toLowerCase()
  if (PAGE_OR_SCRIPT.includes(ext)) {
    return { refused: `Not copied (${asked}): a .${ext} file is run by a browser as a page or a script on the app's origin. Bring in models, textures, HDRIs, images, fonts and sounds.` }
  }
  const room = MAX_PUBLIC - (await publicBytes(dir, rel))
  const cap = Math.min(MAX_COPY, room)
  /** Which size rule a file of `n` bytes breaks; null when it is only known to be over `cap`. */
  const over = (n: number | null) =>
    (n === null ? cap === MAX_COPY : n > MAX_COPY)
      ? `the file is ${n === null ? `over ${size(MAX_COPY)}` : size(n)}, and a file may be ${size(MAX_COPY)} at most. Pick a smaller version of it (a lower resolution, a compressed one).`
      : `it would put the project's files under public/ over ${size(MAX_PUBLIC)}: ${size(MAX_PUBLIC - room)} are there already. Pick a smaller file, or delete one no longer used.`
  if (room <= 0) return { refused: `Not copied (${asked}): ${over(MAX_COPY)}` }

  let body: Buffer
  try {
    const got = await relayFetch(url, {
      isPrivate: options.isPrivate,
      maxBytes: cap,
      timeoutMs: COPY_TIMEOUT_MS,
      headers: { 'user-agent': 'apps-builder copy_file' },
      // Judged as the answer's headers arrive, before its body is read.
      onResponse(status, headers) {
        if (status !== 200) throw new RelayError(502, `${hostOf(url) || url} answered ${status}, not 200: check the address`)
        const type = String(headers['content-type'] ?? '')
        if (PAGE_OR_SCRIPT_TYPE.test(type)) {
          throw new RelayError(502, `the source sent it as ${type.split(';')[0]?.trim()}, which a browser runs as a page or a script on the app's origin. Give the address of the file itself, not of a page about it`)
        }
        // Said up front, the size refuses it before a byte of the body; compressed, only what arrives counts.
        const length = Number(headers['content-length'])
        if (!headers['content-encoding'] && Number.isFinite(length) && length > cap) throw new TooLarge('too large', length)
      },
    })
    body = got.body
  } catch (e) {
    if (e instanceof TooLarge) return { refused: `Not copied (${asked}): ${over(e.bytes)}` }
    if (e instanceof RelayError) return { refused: `Not copied (${asked}): ${e.message}.` }
    throw e
  }
  const sha256 = createHash('sha256').update(body).digest('hex')
  return land(async () => {
    // Again, in the queue: another copy may have landed while this one downloaded.
    if (body.length > MAX_PUBLIC - (await publicBytes(dir, rel))) return { refused: `Not copied (${asked}): ${over(null)}` }
    const again = await placeOf(dir, input.path)
    if ('refused' in again) return { refused: `Not copied (${asked}): ${again.refused}` }
    // Whole or not at all: under .apps-builder/, which sync never pushes, then renamed into place.
    const part = join(dir, META_DIR, `copy-${randomUUID()}.part`)
    await mkdir(dirname(part), { recursive: true })
    try {
      await Bun.write(part, body)
      await mkdir(dirname(full), { recursive: true })
      await rename(part, full)
    } finally {
      await rm(part, { force: true })
    }
    await setAsset(dir, { path: rel, url, page: clean(input.source) || '(not given)', licence, size: size(body.length), sha256, date: today() })
    const site = hostOf(input.source) || hostOf(url)
    return {
      copied: `copied ${rel}: ${size(body.length)}, ${licence}, from ${site}. Its line is in ${ASSETS}. The app loads it at /${rel.slice('public/'.length)}.`,
      path: rel,
    }
  })
}

/** Where a copy goes, or why not there: under public/, inside the project, through no symlink. */
async function placeOf(dir: string, path: string): Promise<{ rel: string; full: string } | { refused: string }> {
  let full: string
  try {
    full = sourcePath(dir, path)
  } catch (e) {
    return { refused: `${(e as Error).message}.` }
  }
  const rel = relative(dir, full).split(sep).join('/')
  if (!rel.startsWith('public/') || rel === 'public/') {
    return { refused: `${path} is not under public/. A file brought in goes there, and the app loads public/models/chair.glb as /models/chair.glb.` }
  }
  // Every directory on the way, and the file itself: lstat, so a link is seen as one and not followed.
  let at = dir
  for (const part of rel.split('/')) {
    at = join(at, part)
    const st = await lstat(at).catch(() => null)
    if (!st) break
    if (st.isSymbolicLink()) return { refused: `${relative(dir, at)} is a symlink, and a file is never written through one.` }
    if (at === full && st.isDirectory()) return { refused: `${rel} is a directory. Give the file's own path in it.` }
  }
  return { rel, full }
}

/** The bytes of every file under public/ but `except`, the one a copy would replace. */
async function publicBytes(dir: string, except: string): Promise<number> {
  let total = 0
  const walk = async (rel: string) => {
    for (const e of await readdir(join(dir, rel), { withFileTypes: true }).catch(() => [])) {
      const path = `${rel}/${e.name}`
      if (e.isDirectory()) await walk(path)
      else if (e.isFile() && path !== except) total += (await lstat(join(dir, path))).size
    }
  }
  await walk('public')
  return total
}

// ── ASSETS.md ──────────────────────────────────────────────────────────────

export type Asset = { path: string; url: string; page: string; licence: string; size: string; sha256: string; date: string }
const COLUMNS = ['Path', 'Address', 'Page', 'Licence', 'Size', 'sha256', 'Date'] as const
const HEAD =
  '# Assets\n\n' +
  'Files brought into this project from public addresses with copy_file: where each came from, and the\n' +
  'licence stated for it when it was brought in. apps-builder writes this file; the licence is as stated, not checked.\n\n' +
  `| ${COLUMNS.join(' | ')} |\n| ${COLUMNS.map(() => '---').join(' | ')} |\n`

/** A cell: one line, its pipes escaped, at most 500 characters. */
function clean(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 500)
}
const cell = (text: string) => clean(text).replace(/\|/g, '\\|')
/** A row's cells, `\|` read back as the pipe it was. */
const cellsOf = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, '|'))

/** The row for `path`, or null: what read_file and the Code pane say of a binary file. */
export async function assetOf(dir: string, path: string): Promise<Asset | null> {
  const text = await Bun.file(join(dir, ASSETS)).text().catch(() => '')
  for (const line of text.split('\n')) {
    if (!line.trim().startsWith('|')) continue
    const cells = cellsOf(line)
    if (cells[0] !== path || cells.length < COLUMNS.length) continue
    const [, url = '', page = '', licence = '', sizeText = '', sha256 = '', date = ''] = cells
    return { path, url, page, licence, size: sizeText, sha256, date }
  }
  return null
}

/** `path`'s row, put in place of the one it had or added at the end; ASSETS.md made when there is none. */
async function setAsset(dir: string, a: Asset): Promise<void> {
  const file = join(dir, ASSETS)
  const text = await Bun.file(file).text().catch(() => HEAD)
  const row = `| ${[a.path, a.url, a.page, a.licence, a.size, a.sha256, a.date].map(cell).join(' | ')} |`
  const kept = without(text, a.path)
  await Bun.write(file, `${kept.replace(/\n*$/, '\n')}${row}\n`)
}

/** ASSETS.md without `path`'s row; whether there was one. delete_file's, beside the file it deletes. */
export async function dropAsset(dir: string, path: string): Promise<boolean> {
  const file = join(dir, ASSETS)
  const text = await Bun.file(file).text().catch(() => null)
  if (text === null) return false
  const kept = without(text, path)
  if (kept === text) return false
  await Bun.write(file, kept)
  return true
}

const without = (text: string, path: string) =>
  text
    .split('\n')
    .filter((line) => !(line.trim().startsWith('|') && cellsOf(line)[0] === path))
    .join('\n')

/** A NUL in the first 8 KB: git's own binary test, and GET /file's. */
export async function isBinary(full: string): Promise<boolean> {
  const head = new Uint8Array(await Bun.file(full).slice(0, 8192).arrayBuffer())
  return head.includes(0)
}
