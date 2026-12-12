/**
 * check_app's looks, once the screenshot is taken (pilot.ts): kept beside the project for the chat's row,
 * and, on a model that reads images, handed to the builder itself inside the look's tool result. See
 * the private design log, *The builder sees its own screenshots*.
 *
 * chat.json stays text: a look's result holds a line naming its picture (shotLine), and each request puts
 * the newest pictures where their lines are (withLooks). OpenRouter carries an image inside a tool result
 * to Claude and to GLM-5.3-flash alike, measured 2026-12-05 on all five of Sonnet 5.5's providers.
 */
import { mkdir, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ModelMessage } from 'ai'
import type { Seer } from './pilot'
import { META_DIR } from './project'

/**
 * One JPEG per check_app call that looked, named by the call's id. Beside the project and outside its
 * versions (git.ts, UNCOMMITTED), as the diffs and the trace are: a look adds nothing to the project's
 * history, and a restore leaves the pictures where they are.
 */
export const LOOKS = join(META_DIR, 'looks')

/** Where a call's picture is kept, or null for an id that cannot be a file name (as diffPath). */
export const lookPath = (dir: string, id: string) => (/^[\w-]{1,128}$/.test(id) ? join(dir, LOOKS, `${id}.jpg`) : null)

/** Whole or not at all: GET /looks/:id serves the file as it is. */
export async function keepLook(dir: string, id: string, jpeg: Uint8Array): Promise<void> {
  const at = lookPath(dir, id)
  if (!at) throw new Error(`no file name for the call ${id}`)
  await mkdir(dirname(at), { recursive: true })
  await Bun.write(`${at}.tmp`, jpeg)
  await rename(`${at}.tmp`, at)
}

/** Where a look's picture goes in its report: chat.json keeps this line, and each request resolves it. */
export const shotLine = (id: string) => `[screenshot ${id}]`
/** shotLine, or one of the lines withLooks puts in its place. */
const SHOT = /\[screenshot ([\w-]{1,128})(?::[^\]\n]*)?\]/

/**
 * How many pictures each request carries. A check loop is about the latest change, and each picture is
 * about 1,400 input tokens on Claude (1,368 measured for a 1280×800 shot), paid again on every request
 * that carries it, as cached prefix once sent. Dropping one changes the prefix from that point, once.
 */
export const NEWEST = 3

/** What a picture's line says when the picture does not go out. */
const said = {
  older: (id: string) => `[screenshot ${id}: not sent any more, only the newest ${NEWEST} are; check_app with look takes a new one]`,
  gone: (id: string) => `[screenshot ${id}: no longer kept; check_app with look takes a new one]`,
  blind: (id: string) => `[screenshot ${id}: not sent, this model cannot read images]`,
}

type ToolPart = Extract<Extract<ModelMessage, { role: 'tool' }>['content'][number], { type: 'tool-result' }>
type Output = ToolPart['output']

/** A result's words, from the text it is stored as or the content a request sent it as. */
function wordsOf(output: Output): string | null {
  if (output.type === 'text') return output.value
  if (output.type === 'content') return output.value.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n')
  return null
}

/**
 * `messages` as one request sends them: on a model that `sees`, the newest NEWEST pictures inside their
 * looks' results, after the report, and each older one's line saying it is not sent; on one that cannot,
 * every line saying so. A picture no longer on disk is said to be gone and takes no place among the newest.
 *
 * Of every request, built on the one before: the SDK sends a step's messages as the last step's prepareStep
 * returned them plus what that step added (ai 7.0.183, stepMessagesForNextStep). So a result already sent
 * with its picture is read back from its words, and the lines are rewritten from where they stand. Nothing
 * is changed in place: `messages` holds what chat.json is written from.
 */
export async function withLooks(
  messages: readonly ModelMessage[],
  dir: string,
  sees: boolean,
  read: (id: string) => Promise<Uint8Array | null> = async (id) => {
    const at = lookPath(dir, id)
    return at ? Bun.file(at).bytes().catch(() => null) : null
  },
): Promise<ModelMessage[]> {
  let left = sees ? NEWEST : 0
  const out = [...messages]
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i]!
    if (m.role !== 'tool') continue
    const content = [...m.content]
    let changed = false
    for (let j = content.length - 1; j >= 0; j--) {
      const p = content[j]!
      if (p.type !== 'tool-result' || p.toolName !== 'check_app') continue
      const words = wordsOf(p.output)
      const id = words === null ? undefined : SHOT.exec(words)?.[1]
      if (!words || !id) continue
      const text = words.replace(SHOT, shotLine(id))
      const jpeg = left > 0 ? await read(id) : null
      let output: Output
      if (jpeg) {
        left--
        output = { type: 'content', value: [{ type: 'text', text }, { type: 'file', data: { type: 'data', data: jpeg }, mediaType: 'image/jpeg' }] }
      } else {
        output = { type: 'text', value: text.replace(shotLine(id), !sees ? said.blind(id) : left > 0 ? said.gone(id) : said.older(id)) }
      }
      content[j] = { ...p, output }
      changed = true
    }
    if (changed) out[i] = { ...m, content }
  }
  return out
}

/** A describer: answers a question about a screenshot in words (agent.ts, for a model that cannot read images). */
export type Describer = (jpeg: Uint8Array, question: string) => Promise<string>

/** What a describer is asked when the builder looked without a question, which only a model that sees may. */
const ASKED = 'How does the page look?'

/**
 * The answer to the look of check_app's call `id`: its picture kept for the row in the chat, which shows the
 * person what was judged, then, on a model that `sees`, the line its picture goes at, and on one that cannot,
 * the describer's sentences, as before. A picture that cannot be kept fails a look the builder would have
 * seen, and not a describer's: the row only loses its picture.
 */
export function lookFor(dir: string, id: string, sees: boolean, describe: Describer): Seer {
  return async (jpeg, question) => {
    const kept = await keepLook(dir, id, jpeg).then(
      () => true,
      (e: Error) => (console.error(`[look ${id}]`, e.message), false),
    )
    if (!sees) return describe(jpeg, question ?? ASKED)
    if (!kept) throw new Error('the screenshot could not be kept')
    return shotLine(id)
  }
}
