/**
 * check_app's looks once the screenshot is taken (server/looks.ts, #114), checked where they can go wrong: in
 * the request body OpenRouter receives, read off a stub `fetch` as test/settings.test.ts reads it — here through
 * chat() itself (routed), whose every request goes through withLooks — and in what chat.json keeps. No browser:
 * the picture a look took is put on disk as the look leaves it (lookFor), and its result in chat.json as the
 * look's result is stored. scripts/check-preview.ts takes a real one on a live preview.
 */
import { test } from 'bun:test'
import { keepLook, lookFor, lookPath, shotLine } from '../server/looks'
import { app } from '../server/routes'
import { tools } from '../server/tools'
import { type StoredMessage, type Tool, looked, toTurns } from '../src/turns'
import { type Sent, check, routed, scratch } from './fixtures'

/**
 * The catalog the turns here read: a model that reads images and one that cannot, neither of them a model
 * another suite runs a turn on (routed: the first catalog read is kept for the whole run).
 */
const SEES = 'anthropic/claude-opus-5.5'
const BLIND = 'look-test/text-only'
const MODELS = [SEES, BLIND].map((id) => ({
  id,
  context_length: 200_000,
  pricing: { prompt: '0.000004', completion: '0.00002' },
  architecture: { input_modalities: id === SEES ? ['text', 'image'] : ['text'] },
  supported_parameters: ['tools'],
}))

/** A JPEG as far as anything here reads one: its start and end markers, and a line of its own between. */
const jpegOf = (n: number) => new Uint8Array([0xff, 0xd8, ...new TextEncoder().encode(`look ${n}`), 0xff, 0xd9])
const dataUrl = (b: Uint8Array) => `data:image/jpeg;base64,${Buffer.from(b).toString('base64')}`

const REPORT = 'typecheck: clean\npreview: http://127.0.0.1:5173/ at desktop 1280×800 → HTTP 200\npage:\n- button "Greet"\nno errors\nlook:'

/** A look in chat.json: the call, and its result as check_app left it — on a model that sees, naming its picture. */
const lookAt = (id: string, words = `${REPORT}\n${shotLine(id)}`): StoredMessage[] => [
  { role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName: 'check_app', input: { path: '/', look: {} } }] },
  { role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: 'check_app', output: { type: 'text', value: words } }] },
]
/** A past turn that looked once per id, as chat.json keeps it. */
const lookedAt = (...looks: StoredMessage[][]): StoredMessage[] => [
  { role: 'user', content: 'make the Greet button pill-shaped' },
  ...looks.flat(),
  { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
]

/** What a request carried as the result of the call `id`, as OpenRouter receives it. */
const resultIn = (body: Sent | undefined, id: string) => body?.messages.find((m) => m.role === 'tool' && m.tool_call_id === id)?.content
/** That result as a picture inside it would be: the report, then the JPEG, in the shape the pull request measured. */
const withPicture = (words: string, jpeg: Uint8Array) => [
  { type: 'text', text: words },
  { type: 'image_url', image_url: { url: dataUrl(jpeg) } },
]
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

test("a look on a model that reads images puts the JPEG in the next request's body, in the shape the pull request measured, and calls no describer", async () => {
  const dir = await scratch('look-sees', { '.apps-builder/project.json': { model: SEES }, '.apps-builder/chat.json': lookedAt(lookAt('toolu_look1')) })
  const jpeg = jpegOf(1)
  const asked: string[] = []
  const answer = await lookFor(dir, 'toolu_look1', true, async (_, q) => (asked.push(q), 'a describer answered'))(jpeg)
  const kept = await Bun.file(lookPath(dir, 'toolu_look1')!).bytes()
  check(
    answer === '[screenshot toolu_look1]' && asked.length === 0 && Buffer.from(kept).equals(Buffer.from(jpeg)),
    `sees: the look answers with the line its picture goes at, kept under the call's id, and no describer is asked -> ${answer}, ${asked.length}`,
  )
  // The next requests: a step that lists the files, then the end. The picture goes out in both, where it was
  // in the first: the second is built on the first as prepareStep returned it (withLooks).
  const turn = await routed('look-sees', 'and round its corners', (_, n) => (n === 0 ? { calls: [{ name: 'list_files', args: {} }] } : { text: 'Done.' }), { models: MODELS })
  const sent = turn.bodies.map((b) => resultIn(b, 'toolu_look1'))
  check(
    turn.bodies.length === 2 && sent.every((c) => same(c, withPicture(`${REPORT}\n[screenshot toolu_look1]`, jpeg))),
    `sees: the JPEG goes out inside the look's result, after the report, as an image_url data URL, in every request -> ${JSON.stringify(sent[0]).slice(0, 200)}`,
  )
  check(
    turn.bodies.every((b) => JSON.stringify(b).split('"type":"image_url"').length - 1 === 1) && !turn.lines.some((l) => l.kind === 'look'),
    'sees: once each, and no describer call: the two requests are the turn\'s own, and the trace has no look line',
  )
})

test('on a model without image input, the describer answers and the body carries text only', async () => {
  // A describer's look, and a look from before the project switched away from a model that sees.
  const described = `${REPORT} Is the Greet button readable?\nNo: the button is white on white.`
  const dir = await scratch('look-blind', {
    '.apps-builder/project.json': { model: BLIND, lookModel: 'z-ai/glm-5.3-flash' },
    '.apps-builder/chat.json': lookedAt(lookAt('d1', described), lookAt('s1')),
  })
  const asked: { jpeg: Uint8Array; question: string }[] = []
  const answer = await lookFor(dir, 'd2', false, async (jpeg, question) => (asked.push({ jpeg, question }), 'No: the button is white on white.'))(
    jpegOf(2),
    'Is the Greet button readable?',
  )
  check(
    answer === 'No: the button is white on white.' && asked.length === 1 && asked[0]?.question === 'Is the Greet button readable?' &&
      asked[0].jpeg[0] === 0xff && (await Bun.file(lookPath(dir, 'd2')!).exists()),
    `blind: the describer gets the picture and the question, its words are the answer, and the picture is kept for the row -> ${answer}`,
  )
  await keepLook(dir, 's1', jpegOf(3))
  const turn = await routed('look-blind', 'make the heading larger', () => ({ text: 'Done.' }), { models: MODELS })
  const body = JSON.stringify(turn.bodies[0])
  check(
    !body.includes('image_url') && !body.includes('data:image') && resultIn(turn.bodies[0], 'd1') === described &&
      resultIn(turn.bodies[0], 's1') === `${REPORT}\n[screenshot s1: not sent, this model cannot read images]`,
    `blind: no picture goes out, the describer's words do, and an earlier picture's line says this model cannot read it -> ${JSON.stringify(resultIn(turn.bodies[0], 's1'))}`,
  )
})

test('with five looks in the history, the body carries the newest three images and two placeholder lines', async () => {
  const ids = ['l1', 'l2', 'l3', 'l4', 'l5']
  const dir = await scratch('look-five', { '.apps-builder/project.json': { model: SEES }, '.apps-builder/chat.json': lookedAt(...ids.map((id) => lookAt(id))) })
  for (const [i, id] of ids.entries()) await keepLook(dir, id, jpegOf(i + 1))
  const older = (id: string) => `${REPORT}\n[screenshot ${id}: not sent any more, only the newest 3 are; check_app with look takes a new one]`
  const turn = await routed('look-five', 'and the footer', () => ({ text: 'Done.' }), { models: MODELS })
  const sent = ids.map((id) => resultIn(turn.bodies[0], id))
  check(
    same(sent, [older('l1'), older('l2'), ...['l3', 'l4', 'l5'].map((id, i) => withPicture(`${REPORT}\n[screenshot ${id}]`, jpegOf(i + 3)))]) &&
      JSON.stringify(turn.bodies[0]).split('"type":"image_url"').length - 1 === 3,
    `five: l3, l4 and l5 go out with their pictures, l1 and l2 as a line saying a new one can be taken -> ${JSON.stringify(sent.map((c) => (typeof c === 'string' ? c.slice(-60) : 'picture')))}`,
  )
  // A picture no longer on disk says so, and takes no place among the three: the next older one goes out.
  await Bun.file(lookPath(dir, 'l5')!).delete()
  const after = await routed('look-five', 'and the header', () => ({ text: 'Done.' }), { models: MODELS })
  const now = ids.map((id) => resultIn(after.bodies[0], id))
  check(
    same(now.slice(1, 4), ['l2', 'l3', 'l4'].map((id, i) => withPicture(`${REPORT}\n[screenshot ${id}]`, jpegOf(i + 2)))) &&
      now[4] === `${REPORT}\n[screenshot l5: no longer kept; check_app with look takes a new one]`,
    `five: with l5's picture gone, l2 to l4 go out and l5 says it is no longer kept -> ${JSON.stringify(now[4])}`,
  )
})

test('chat.json holds no image bytes, only a name a reload resolves', async () => {
  const dir = await scratch('look-kept', { '.apps-builder/project.json': { model: SEES }, '.apps-builder/chat.json': lookedAt(lookAt('k1'), lookAt('k2')) })
  await keepLook(dir, 'k1', jpegOf(1))
  await keepLook(dir, 'k2', jpegOf(2))
  const turn = await routed('look-kept', 'and the footer', (_, n) => (n === 0 ? { calls: [{ name: 'list_files', args: {} }] } : { text: 'Done.' }), { models: MODELS })
  const stored = JSON.stringify(turn.stored)
  check(
    JSON.stringify(turn.bodies[0]).includes(dataUrl(jpegOf(2))) && !stored.includes('image_url') && !stored.includes('"type":"file"') &&
      !stored.includes(Buffer.from(jpegOf(2)).toString('base64')) && stored.includes(`"value":${JSON.stringify(`${REPORT}\n[screenshot k2]`)}`),
    'kept: the request carried the picture, and chat.json holds the look\'s result as text, naming it',
  )
  // A reload rebuilds each look's row with the call's id, which is what the row asks the server for.
  const rows = toTurns(turn.stored as StoredMessage[]).flatMap((t) => (t.role === 'assistant' ? t.flow : [])).flatMap((s) => (s.kind === 'tools' ? s.tools : []))
  const looks = rows.filter((r: Tool) => looked(r)).map((r) => r.id)
  const served = await Promise.all(looks.map((id) => app.request(`/api/projects/look-kept/looks/${id}`)))
  const bytes = await Promise.all(served.map((r) => r.arrayBuffer()))
  const gone = await app.request('/api/projects/look-kept/looks/k3')
  check(
    same(looks, ['k1', 'k2']) && served.every((r) => r.status === 200 && r.headers.get('content-type') === 'image/jpeg') &&
      bytes.every((b, i) => Buffer.from(b).equals(Buffer.from(jpegOf(i + 1)))) && gone.status === 404 && (await gone.json()).error === 'screenshot no longer kept',
    `kept: a reload's rows name k1 and k2, GET /looks/:id serves each picture, and one not there is "screenshot no longer kept" -> ${JSON.stringify(looks)}, ${served.map((r) => r.status)}, ${gone.status}`,
  )
  // Outside the project's versions: the turn committed chat.json, and none of the pictures.
  const tracked = await new Response(Bun.spawn(['git', 'ls-files', '.apps-builder'], { cwd: dir, stdout: 'pipe' }).stdout).text()
  check(tracked.includes('.apps-builder/chat.json') && !tracked.includes('looks/'), `kept: the pictures are in no commit -> ${tracked.trim().split('\n').join(', ')}`)
})

test("check_app's look is one object on either kind of model, and a look in an older history's shape still parses", () => {
  // #114's second contract: the house model's look was a question string, and a model reading one in its history
  // may copy it, an object's JSON included (GLM sent "{}" after a switch from a model that sees).
  for (const sees of [true, false]) {
    const schema = tools('x', '/tmp/none', { sees }).check_app.inputSchema as unknown as { safeParse: (v: unknown) => { success: boolean; data?: { look?: unknown } } }
    const looks = ['Is it readable?', '{}', '{"target":"canvas","zoom":2}', '', { viewports: ['mobile', 'desktop'] }].map((look) => schema.safeParse({ path: '/', look }).data?.look)
    check(
      same(looks, [{ question: 'Is it readable?' }, {}, { target: 'canvas', zoom: 2 }, undefined, { viewports: ['mobile', 'desktop'] }]) &&
        !schema.safeParse({ path: '/', look: { zoom: 4 } }).success && !schema.safeParse({ path: '/', look: { viewports: ['watch'] } }).success,
      `look (sees ${sees}): a question, an object's JSON and an object parse, an empty string is no look, a zoom of 4 or an unknown size is refused -> ${JSON.stringify(looks)}`,
    )
  }
})
