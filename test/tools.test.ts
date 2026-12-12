/**
 * The model's file tools on disk: edit_file's patch and the diff each write keeps, the host's
 * files nothing the model writes may reach, copy_file's rules, and the labels its rows carry.
 */
import { mkdir, readdir, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'bun:test'
import { stepCountIs, streamText } from 'ai'
import { MockLanguageModelV3, convertArrayToReadableStream } from 'ai/test'
import { artefacts } from '../server/agent'
import type { CopyOptions } from '../server/assets'
import { isPrivate } from '../server/fetch-relay.mjs'
import { applyEdit, tools } from '../server/tools'
import { type Edit, lineDiff } from '../shared/diff'
import { refusedWrite, toolDetail } from '../shared/labels'
import { toTurns } from '../src/turns'
import { TMP, check, usage } from './fixtures'

test('edit_file: the patch tool', async () => {
  const e1 = applyEdit('a b a-b c', 'a-', '$&')
  check('text' in e1 && e1.text === 'a b $&b c', `edit: $& in new_string is text, not a pattern -> ${JSON.stringify(e1)}`)
  const e2 = applyEdit('one two', 'three', '3')
  check('error' in e2 && e2.error.startsWith('old_string is not in the file'), `edit: a miss is an error -> ${JSON.stringify(e2)}`)
  const e3 = applyEdit('x = 1\nx = 1', 'x = 1', 'x = 2')
  check('error' in e3 && e3.error.includes('2 times'), `edit: text found twice is refused, not guessed -> ${JSON.stringify(e3)}`)
  const e5 = applyEdit('abc', '', 'x')
  check('error' in e5, `edit: an empty old_string is refused, not looked for forever -> ${JSON.stringify(e5)}`)
  const e4 = applyEdit('aaa', 'aa', 'b')
  check('error' in e4 && e4.error.includes('2 times'), `edit: so is text found twice overlapping — 'aa' in 'aaa' -> ${JSON.stringify(e4)}`)
  // Through the SDK, on the real tools(): edits to one file in one message all land, in the
  // order they came — one across two lines with quotes in it, the shape GLM's provider cut
  // short when the strings sat in an array; a file that is not there, and one outside the
  // source, are refused.
  const editDir = join(TMP, 'edit-check')
  await Bun.write(join(editDir, 'src', 'Home.tsx'), 'const colour = "blue"\nconst size = 1\n')
  await Bun.write(join(editDir, '.apps-builder', 'project.json'), '{"usd":1}')
  const editOwn = new Set<string>()
  const editRun = streamText({
    model: new MockLanguageModelV3({
      doStream: [
        {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'tool-call', toolCallId: 'a', toolName: 'edit_file', input: JSON.stringify({ path: 'src/Home.tsx', old_string: '"blue"', new_string: '"green"' }) },
            { type: 'tool-call', toolCallId: 'b', toolName: 'edit_file', input: JSON.stringify({ path: 'src/Home.tsx', old_string: 'size = 1', new_string: 'size = 2' }) },
            { type: 'tool-call', toolCallId: 'r', toolName: 'read_file', input: JSON.stringify({ path: 'src/Home.tsx' }) },
            { type: 'tool-call', toolCallId: 'm', toolName: 'edit_file', input: JSON.stringify({ path: 'src/Home.tsx', old_string: 'const colour = "green"\nconst size = 2', new_string: 'const colour = "red"\nconst size = 3' }) },
            { type: 'tool-call', toolCallId: 'c', toolName: 'edit_file', input: JSON.stringify({ path: 'src/Gone.tsx', old_string: 'x', new_string: 'y' }) },
            { type: 'tool-call', toolCallId: 'd', toolName: 'edit_file', input: JSON.stringify({ path: '.apps-builder/project.json', old_string: '1', new_string: '0' }) },
            { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
          ]),
        },
        {
          stream: convertArrayToReadableStream([
            { type: 'stream-start', warnings: [] },
            { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage },
          ]),
        },
      ],
    }),
    prompt: 'make it green and bigger',
    tools: tools('edit-check', editDir, { own: editOwn }),
    stopWhen: stepCountIs(3),
  })
  await editRun.consumeStream()
  const editParts = (await editRun.steps)[0]?.content ?? []
  const resultOf = (id: string) => {
    const p = editParts.find((x) => (x.type === 'tool-result' || x.type === 'tool-error') && x.toolCallId === id)
    return p?.type === 'tool-result' ? String(p.output) : p?.type === 'tool-error' ? `error: ${String(p.error)}` : 'none'
  }
  check(
    (await Bun.file(join(editDir, 'src', 'Home.tsx')).text()) === 'const colour = "red"\nconst size = 3\n' &&
      resultOf('a') === 'edited src/Home.tsx' && resultOf('m') === 'edited src/Home.tsx' && [...editOwn].join() === 'src/Home.tsx',
    `edit: three edits to one file in one message all land, the two-line one too, and the file is the turn's own -> ${JSON.stringify(await Bun.file(join(editDir, 'src', 'Home.tsx')).text())}`,
  )
  check(resultOf('r') === 'const colour = "green"\nconst size = 2\n', `edit: a read after the edits in their message sees them -> ${JSON.stringify(resultOf('r'))}`)
  check(resultOf('c').startsWith('Not written: there is no src/Gone.tsx'), `edit: a file that is not there -> ${resultOf('c')}`)
  check(
    resultOf('d').includes('not a source file') && (await Bun.file(join(editDir, '.apps-builder', 'project.json')).text()) === '{"usd":1}',
    `edit: .apps-builder/project.json is not the model's to edit -> ${resultOf('d')}`,
  )
  // What each landed edit changed, for its row, and the file as the turn found it, for the code
  // pane: the first edit's before, not a later one's. A refused edit keeps nothing.
  const keptA = (await Bun.file(join(editDir, '.apps-builder', 'diffs', 'a.json')).json().catch(() => null)) as Edit | null
  const shape = (e: Edit | null) => e && `${e.path} +${e.added} -${e.removed} ${e.lines.map((l) => (l ? `${l.t}${l.n}` : '…')).join(' ')}`
  check(
    shape(keptA) === 'src/Home.tsx +1 -1 -1 +1  2' &&
      JSON.stringify(await Bun.file(join(editDir, '.apps-builder', 'turn.json')).json()) ===
        JSON.stringify({ 'src/Home.tsx': 'const colour = "blue"\nconst size = 1\n' }) &&
      !(await Bun.file(join(editDir, '.apps-builder', 'diffs', 'c.json')).exists()),
    `edit: each landed edit keeps its diff, the turn keeps the file as it found it, a refused edit nothing -> ${shape(keptA)}`,
  )
  // A directory with a project.json is listed as a project, and the smoke opens the first one.
  await rm(editDir, { recursive: true, force: true })
  // The diff itself: a line changed and one appended, numbered in their own files; a file's last
  // newline is not a line of its own; past the cap, the middle is all removed then all added.
  const signs = (a: string, b: string) => lineDiff(a, b).map((l) => `${l.t}${l.n}`).join(' ')
  // 2,002 lines a side between the first and the last, which differ: over the cap, though an LCS
  // would keep the 2,000 the two share.
  const shared = Array.from({ length: 2000 }, (_, i) => `${i}`).join('\n')
  const run = (t: string, n: number) => Array.from({ length: n }, (_, i) => `${t}${i + 1}`)
  check(
    signs('a\nb\nc\n', 'a\nB\nc\nd\n') === ' 1 -2 +2  3 +4' && signs('', 'x\n') === '+1' && signs('x\n', 'x') === ' 1' &&
      signs(`A\n${shared}\nZ`, `B\n${shared}\nY`) === [...run('-', 2002), ...run('+', 2002)].join(' '),
    `diff: numbered in their own files, no phantom last line, the cap falls back -> ${signs('a\nb\nc\n', 'a\nB\nc\nd\n')}`,
  )
})

test("the host's files: nothing the model writes is run by the preview's Node", async () => {
  // vite.config.* by any path to it, and an @plugin or @config by a write or by an edit, are
  // refused and leave the disk as it was; the app's own files still write.
  const hostDir = join(TMP, 'host-check')
  await Bun.write(join(hostDir, 'vite.config.ts'), 'export default {}\n')
  await Bun.write(join(hostDir, 'src', 'app.css'), "@import 'tailwindcss';\n")
  const hostTools = tools('host-check', hostDir)
  const hostRun = (name: 'write_file' | 'edit_file' | 'delete_file', input: object) =>
    Promise.resolve(hostTools[name].execute!(input as never, { toolCallId: 'h', messages: [] } as never)).then(String)
  const hostOut = [
    await hostRun('write_file', { path: 'vite.config.ts', content: 'export default { base: "/" }\n' }),
    await hostRun('edit_file', { path: 'src/../vite.config.ts', old_string: '{}', new_string: '{ base: "/" }' }),
    await hostRun('delete_file', { path: 'vite.config.ts' }),
    await hostRun('write_file', { path: 'vite.config.mjs', content: 'export default {}\n' }),
    await hostRun('write_file', { path: 'src/extra.css', content: '@plugin "./extra.js";\n' }),
    await hostRun('edit_file', { path: 'src/app.css', old_string: "@import 'tailwindcss';", new_string: "@import 'tailwindcss';\n@CONFIG './t.js';" }),
  ]
  const hostDisk = [
    await Bun.file(join(hostDir, 'vite.config.ts')).text(),
    await Bun.file(join(hostDir, 'src', 'app.css')).text(),
    String(await Bun.file(join(hostDir, 'vite.config.mjs')).exists()),
    String(await Bun.file(join(hostDir, 'src', 'extra.css')).exists()),
  ]
  check(
    hostOut.every((o) => o.startsWith('Not written')) && hostDisk.join('|') === "export default {}\n|@import 'tailwindcss';\n|false|false",
    `host: vite.config.* and an @plugin / @config are refused, and the disk is as it was -> ${JSON.stringify(hostOut.filter((o) => !o.startsWith('Not written')))} ${JSON.stringify(hostDisk)}`,
  )
  const hostFine = await hostRun('write_file', { path: 'src/Home.tsx', content: 'export default () => null\n' })
  check(hostFine.startsWith('wrote src/Home.tsx'), `host: the app's own files still write -> ${hostFine}`)
  // The first build keeps each write's diff for its row, and nothing for the code pane to colour:
  // every file it writes is new to the person, and the pane was the whole app in green.
  await rm(join(hostDir, '.apps-builder', 'turn.json'), { force: true }) // the built turn's, above
  const firstTools = tools('host-check', hostDir, { built: false })
  await firstTools.write_file.execute!({ path: 'src/Home.tsx', content: 'export default () => <h1>Invoices</h1>\n' }, { toolCallId: 'f1', messages: [] } as never)
  check(
    (await Bun.file(join(hostDir, '.apps-builder', 'diffs', 'f1.json')).exists()) && !(await Bun.file(join(hostDir, '.apps-builder', 'turn.json')).exists()),
    'first build: its rows keep their diffs, and the code pane has nothing to colour',
  )
  await rm(hostDir, { recursive: true, force: true })
})

test('labels', async () => {
  check(
    toolDetail('update_plan', { steps: [{ status: 'done' }, { status: 'doing' }] }) === '1/2 done' &&
      toolDetail('check_app', { path: '/', steps: [] }) === '/',
    'labels: an update_plan row says how far the plan has got; a check_app row with no steps is still its route',
  )
})


test("check_app says why the preview could not be started: the person may have to act (the quota's 503)", async () => {
  const dir = join(TMP, 'unstartable')
  // Neither the template's lock nor a package.json that can be moved to it (followTemplate in previews.ts).
  await Bun.write(join(dir, 'package.json'), '{ not json')
  await Bun.write(join(dir, 'bun.lock'), 'not the template lock')
  const report = await tools('unstartable', dir).check_app.execute!({ path: '/', viewport: 'desktop', steps: [] }, { toolCallId: 'c', messages: [] } as never)
  check(String(report).includes("could not be moved to the template's dependencies"), `check_app's report names the refusal -> ${report}`)
})

test('save_spec: the spec the Artefacts tab reads, each save the whole of it', async () => {
  // A first turn's project: nothing has made .apps-builder/ yet when the spec comes.
  const dir = join(TMP, 'spec-check')
  await rm(dir, { recursive: true, force: true })
  await Bun.write(join(dir, 'package.json'), '{}')
  const first = {
    summary: 'A tip calculator.',
    personas: [{ name: 'Diner', goal: 'Split the bill.' }],
    design: 'Plain.',
    layouts: { phone: 'one column', tablet: 'two panes', desktop: 'three panes' },
    screens: [
      { name: 'Split', purpose: 'split the bill' },
      { name: 'History', purpose: 'see past bills' },
    ],
    edgeCases: ['a bill of 0'],
  }
  // The next save drops a screen and every edge case: what is on disk is it, not the two merged.
  const second = { ...first, summary: 'A tip calculator for groups.', screens: first.screens.slice(0, 1), edgeCases: [] }
  // A spec of the shape before `layouts` (2026-09-26): the schema refuses it, and the saved one stays.
  const { layouts: _, ...unshaped } = second
  const stepOf = (id: string, input: object) => ({
    stream: convertArrayToReadableStream([
      { type: 'stream-start', warnings: [] },
      { type: 'tool-call', toolCallId: id, toolName: 'save_spec', input: JSON.stringify(input) },
      { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
    ] as never[]),
  })
  const file = join(dir, '.apps-builder', 'spec.json')
  const onDisk: unknown[] = []
  const run = streamText({
    model: new MockLanguageModelV3({ doStream: [stepOf('a', first), stepOf('b', second), stepOf('c', unshaped)] }),
    prompt: 'a tip calculator',
    tools: tools('spec-check', dir),
    stopWhen: stepCountIs(3),
    onStepEnd: async () => void onDisk.push(await Bun.file(file).json().catch(() => null)),
  })
  await run.consumeStream()
  const parts = (await run.steps).flatMap((s) => s.content)
  const outcome = (id: string) => {
    const p = parts.find((x) => (x.type === 'tool-result' || x.type === 'tool-error') && x.toolCallId === id)
    return p?.type === 'tool-result' ? String(p.output) : p?.type === 'tool-error' ? `error: ${String(p.error).split('\n')[0]}` : 'none'
  }
  const saved = 'Saved; the person can read it in the Artefacts tab.'
  check(
    outcome('a') === saved && Bun.deepEquals(onDisk[0], first),
    `save_spec: the first save makes .apps-builder/ and writes the spec as sent, and says where the person reads it -> ${outcome('a')} ${JSON.stringify(onDisk[0])}`,
  )
  check(
    outcome('b') === saved && Bun.deepEquals(onDisk[1], second),
    `save_spec: the next save replaces it whole: one screen and no edge case left -> ${JSON.stringify(onDisk[1])}`,
  )
  check(
    outcome('c').startsWith('error: ') && Bun.deepEquals(onDisk[2], second),
    `save_spec: a spec without layouts is refused, and the saved one stays -> ${outcome('c')}`,
  )
  const pane = (await artefacts('spec-check')).spec
  check(Bun.deepEquals(pane, second), `save_spec: the Artefacts tab reads the spec last saved -> ${JSON.stringify(pane)}`)
})

// ── copy_file: a file from a public address, into public/ (#115) ─────────────
// A local upstream, and the private-address rule stubbed as the relay's checks do it: 127.0.0.1 is let
// through, every other address is judged by the real rule. Plain http, which the tool refuses otherwise.
const HUGE = 40 * 1024 * 1024
let streamed = 0
let hits = 0
const glb = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) % 251)
const upstream = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req) {
    hits++
    const path = new URL(req.url).pathname
    if (path === '/model.glb') return new Response(glb(300_000, 1), { headers: { 'content-type': 'model/gltf-binary' } })
    if (path === '/other.glb') return new Response(glb(120_000, 7), { headers: { 'content-type': 'application/octet-stream' } })
    if (path === '/six.bin') return new Response(new Uint8Array(6 * 1024 * 1024))
    if (path === '/said-big.bin') return new Response(new Uint8Array(17 * 1024 * 1024))
    // No content-length: the size is known only as the bytes arrive.
    if (path === '/huge.bin') {
      streamed = 0
      return new Response(
        new ReadableStream({
          pull(c) {
            if (streamed >= HUGE) return c.close()
            streamed += 64 * 1024
            c.enqueue(new Uint8Array(64 * 1024))
          },
        }),
        { headers: { 'content-type': 'application/octet-stream' } },
      )
    }
    if (path === '/page') return new Response('<!doctype html><script>alert(1)</script>', { headers: { 'content-type': 'text/html; charset=utf-8' } })
    if (path === '/away') return Response.redirect('http://192.168.100.76/model.glb', 302)
    return new Response('not here', { status: 404 })
  },
})
const at = (path: string) => `http://127.0.0.1:${upstream.port}${path}`
const local = { isPrivate: (ip: string) => (ip.replace(/^\[|\]$/g, '') === '127.0.0.1' ? false : isPrivate(ip)), plainHttp: true }
const page = 'https://example.com/models/chair'

/** A fresh project directory: src/ only, as far as the tools care. */
async function copyProject(name: string): Promise<string> {
  const dir = join(TMP, name)
  await rm(dir, { recursive: true, force: true })
  await mkdir(join(dir, 'src'), { recursive: true })
  return dir
}
type Call = 'copy_file' | 'read_file' | 'delete_file' | 'edit_file'
/** One tool call, answered as the model reads it. */
const call = (dir: string, name: Call, input: object, own = new Set<string>(), copy: CopyOptions = local) =>
  Promise.resolve(tools('copy', dir, { own, copy })[name].execute!(input as never, { toolCallId: 'k', messages: [] } as never)).then(String)
const copyIn = (dir: string, url: string, path: string, licence = 'CC0', own?: Set<string>, copy?: CopyOptions) =>
  call(dir, 'copy_file', { url, path, licence, source: page }, own, copy)
const exists = (dir: string, path: string) => Bun.file(join(dir, path)).exists()
const assetsOf = (dir: string) => Bun.file(join(dir, 'ASSETS.md')).text().catch(() => '')
/** Nothing of a refused copy anywhere: not the file, not ASSETS.md, not a part left under .apps-builder/. */
const untouched = async (dir: string, path: string) =>
  !(await exists(dir, path)) && !(await exists(dir, 'ASSETS.md')) && (await readdir(join(dir, '.apps-builder')).catch(() => [])).length === 0

test('copy_file: a file copied from the upstream lands at its path, byte for byte, and ASSETS.md gets its line', async () => {
  const dir = await copyProject('copy-lands')
  const own = new Set<string>()
  const out = await copyIn(dir, at('/model.glb'), 'public/models/model.glb', 'CC0', own)
  check(out.startsWith('copied public/models/model.glb: 293 KB, CC0, from example.com.'), `the answer says what landed -> ${out}`)
  check(out.includes('/models/model.glb'), `and where the app loads it -> ${out}`)
  const bytes = new Uint8Array(await Bun.file(join(dir, 'public/models/model.glb')).arrayBuffer())
  check(Buffer.from(bytes).equals(Buffer.from(glb(300_000, 1))), `byte for byte -> ${bytes.length} bytes`)
  const sha = new Bun.CryptoHasher('sha256').update(bytes).digest('hex')
  const rows = (await assetsOf(dir)).split('\n').filter((l) => l.startsWith('| public/'))
  check(
    rows.length === 1 && rows[0] === `| public/models/model.glb | ${at('/model.glb')} | ${page} | CC0 | 293 KB | ${sha} | ${new Date().toISOString().slice(0, 10)} |`,
    `ASSETS.md: path, address, page, licence, size, sha256, date -> ${rows.join(' / ')}`,
  )
  check([...own].sort().join() === 'ASSETS.md,public/models/model.glb', `both are the turn's, for its commit -> ${[...own]}`)
  // Brought in again to the same path: the new file, and its line in place of the old one.
  const again = await copyIn(dir, at('/other.glb'), 'public/models/model.glb', 'CC-BY 4.0')
  const after = (await assetsOf(dir)).split('\n').filter((l) => l.startsWith('| public/'))
  check(
    again.startsWith('copied') && (await Bun.file(join(dir, 'public/models/model.glb')).arrayBuffer()).byteLength === 120_000 &&
      after.length === 1 && after[0]!.includes('| CC-BY 4.0 | 117 KB |'),
    `again to the same path replaces the file and its line -> ${after.join(' / ')}`,
  )
})

test('copy_file: a path outside public/, or through a symlink, is refused', async () => {
  const dir = await copyProject('copy-paths')
  for (const path of ['src/model.glb', 'model.glb', 'public/../src/model.glb', '../model.glb', 'public/', 'public/node_modules/x.glb']) {
    const out = await copyIn(dir, at('/model.glb'), path)
    check(out.startsWith('Not copied') && (await readdir(dir)).join() === 'src', `${path} is refused, nothing written -> ${out}`)
  }
  await mkdir(join(dir, 'public'), { recursive: true })
  await symlink(join(dir, 'src'), join(dir, 'public', 'linked'))
  const viaDir = await copyIn(dir, at('/model.glb'), 'public/linked/model.glb')
  check(viaDir.startsWith('Not copied') && viaDir.includes('public/linked is a symlink') && !(await exists(dir, 'src/model.glb')), `through a linked directory -> ${viaDir}`)
  await symlink(join(TMP, 'outside.glb'), join(dir, 'public', 'model.glb'))
  const onLink = await copyIn(dir, at('/model.glb'), 'public/model.glb')
  check(onLink.includes('public/model.glb is a symlink') && !(await exists(TMP, 'outside.glb')), `onto a link -> ${onLink}`)
})

test('copy_file: a file over 16 MB is refused mid-download, and nothing is written', async () => {
  const dir = await copyProject('copy-huge')
  const out = await copyIn(dir, at('/huge.bin'), 'public/huge.bin')
  check(out.startsWith('Not copied') && out.includes('a file may be 16 MB at most'), `the file's rule, said -> ${out}`)
  check(streamed < HUGE, `stopped mid-download: ${streamed} of ${HUGE} bytes sent`)
  check(await untouched(dir, 'public/huge.bin'), 'nothing written')
  // A size said up front refuses it before its body, with the size.
  const said = await copyIn(dir, at('/said-big.bin'), 'public/big.bin')
  check(said.includes('the file is 17 MB, and a file may be 16 MB at most') && (await untouched(dir, 'public/big.bin')), `said up front -> ${said}`)
})

test('copy_file: a file that would take the project over 100 MB is refused', async () => {
  const dir = await copyProject('copy-full')
  await mkdir(join(dir, 'public', 'big'), { recursive: true })
  // 95 MB on paper, nothing on disk.
  await writeFile(join(dir, 'public', 'big', 'a.bin'), '')
  await truncate(join(dir, 'public', 'big', 'a.bin'), 95 * 1024 * 1024)
  const out = await copyIn(dir, at('/six.bin'), 'public/six.bin')
  check(out.includes("over 100 MB: 95 MB are there already") && !(await exists(dir, 'public/six.bin')) && !(await exists(dir, 'ASSETS.md')), `the project's rule, said -> ${out}`)
  // The file a copy replaces is not counted.
  const replacing = await copyIn(dir, at('/six.bin'), 'public/big/a.bin')
  check(replacing.startsWith('copied public/big/a.bin: 6 MB'), `replacing the big file fits -> ${replacing}`)
})

test('copy_file: an .html, an .svg, or a text/html answer is refused', async () => {
  const dir = await copyProject('copy-pages')
  const before = hits
  for (const path of ['public/page.html', 'public/icon.svg', 'public/ICON.SVG', 'public/data.xml', 'public/run.js', 'public/run.mjs']) {
    const out = await copyIn(dir, at('/model.glb'), path)
    check(out.startsWith('Not copied') && out.includes('as a page or a script'), `${path}, by its extension -> ${out}`)
  }
  check(hits === before, 'refused before anything is fetched')
  const typed = await copyIn(dir, at('/page'), 'public/picture.png')
  check(typed.includes('sent it as text/html') && (await untouched(dir, 'public/picture.png')), `by the type the source sent -> ${typed}`)
})

test('copy_file: a copy that names no licence is refused, and nothing is written', async () => {
  const dir = await copyProject('copy-licence')
  const before = hits
  for (const licence of ['', '   ', 'unknown', 'N/A']) {
    const out = await copyIn(dir, at('/model.glb'), 'public/model.glb', licence)
    check(out.startsWith('Not copied') && out.includes('no licence named'), `${JSON.stringify(licence)} -> ${out}`)
  }
  check(hits === before && (await untouched(dir, 'public/model.glb')), 'nothing fetched, nothing written')
})

test('copy_file: with the real rule, a redirect to a private address is refused at that hop', async () => {
  const dir = await copyProject('copy-private')
  const away = await copyIn(dir, at('/away'), 'public/model.glb')
  check(away.startsWith('Not copied') && away.includes('192.168.100.76 is not on the public internet'), `the redirect's hop -> ${away}`)
  // No stub at all: the upstream's own 127.0.0.1 is refused at the first hop.
  const real = await copyIn(dir, at('/model.glb'), 'public/model.glb', 'CC0', undefined, { plainHttp: true })
  check(real.includes('127.0.0.1 is not on the public internet'), `127.0.0.1 itself -> ${real}`)
  const plain = await copyIn(dir, at('/model.glb'), 'public/model.glb', 'CC0', undefined, { isPrivate: local.isPrivate })
  check(plain.includes('only an https address is fetched'), `and plain http -> ${plain}`)
  check(await untouched(dir, 'public/model.glb'), 'nothing written')
})

test('copy_file: an answer that is not a 200 is refused', async () => {
  const dir = await copyProject('copy-404')
  const out = await copyIn(dir, at('/gone.glb'), 'public/gone.glb')
  check(out.startsWith('Not copied') && out.includes('answered 404, not 200') && (await untouched(dir, 'public/gone.glb')), `a 404 -> ${out}`)
})

test('copy_file: read_file on a binary file answers its size and source', async () => {
  const dir = await copyProject('copy-read')
  await copyIn(dir, at('/model.glb'), 'public/models/model.glb')
  const read = await call(dir, 'read_file', { path: 'public/models/model.glb' })
  check(
    read.startsWith('public/models/model.glb is a binary file (model/gltf-binary, 293 KB)') && read.includes(at('/model.glb')) && read.includes('CC0') && read.length < 1000,
    `its type, size and line, not its bytes -> ${read}`,
  )
  await Bun.write(join(dir, 'public', 'logo.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]))
  const loose = await call(dir, 'read_file', { path: 'public/logo.png' })
  check(loose.includes('binary file (image/png, 8 bytes)') && loose.includes('no line in ASSETS.md'), `one not brought in -> ${loose}`)
  const edit = await call(dir, 'edit_file', { path: 'public/logo.png', old_string: 'PNG', new_string: 'JPG' })
  check(edit.startsWith('Not written') && edit.includes('binary'), `and edit_file leaves a binary file alone -> ${edit}`)
})

test("copy_file: delete_file removes the file's ASSETS.md line", async () => {
  const dir = await copyProject('copy-delete')
  await copyIn(dir, at('/model.glb'), 'public/a.glb')
  await copyIn(dir, at('/other.glb'), 'public/b.glb')
  const own = new Set<string>()
  const out = await call(dir, 'delete_file', { path: 'public/a.glb' }, own)
  const rows = (await assetsOf(dir)).split('\n').filter((l) => l.startsWith('| public/'))
  check(out === 'deleted public/a.glb, and its line in ASSETS.md', `said -> ${out}`)
  check(!(await exists(dir, 'public/a.glb')) && rows.length === 1 && rows[0]!.startsWith('| public/b.glb |'), `the file and its line gone, the other's kept -> ${rows}`)
  check([...own].sort().join() === 'ASSETS.md,public/a.glb', `both in the turn's commit -> ${[...own]}`)
})

test('copy_file: its row says the path, the size, the licence and the site', () => {
  const input = { url: 'https://dl.polyhaven.org/file/chair.glb', path: 'public/models/chair.glb', licence: 'CC0', source: 'https://polyhaven.com/a/chair' }
  const done = toolDetail('copy_file', input, 'copied public/models/chair.glb: 2.4 MB, CC0, from polyhaven.com. Its line is in ASSETS.md.')
  check(done === 'public/models/chair.glb · 2.4 MB · CC0 · polyhaven.com', `done -> ${done}`)
  check(toolDetail('copy_file', input) === 'public/models/chair.glb · CC0 · polyhaven.com', 'before its result, the size is not known yet')
  check(toolDetail('copy_file', input, { type: 'text', value: 'Not copied: …' }) === 'public/models/chair.glb · CC0 · polyhaven.com', 'refused: no size')
  check(refusedWrite('copy_file', 'Not copied (…): no licence named.') && !refusedWrite('copy_file', 'copied public/a.glb: 2 KB, CC0, from x.'), 'and its row says refused, as a refused write\'s does')
  // Rebuilt from chat.json on a reload, the row reads as it did live: the size from the stored result.
  const [, reply] = toTurns([
    { role: 'user', content: 'a chair' },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'copy_file', input }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'copy_file', output: { type: 'text', value: 'copied public/models/chair.glb: 2.4 MB, CC0, from polyhaven.com.' } }] },
  ])
  const row = reply?.role === 'assistant' ? reply.flow.flatMap((f) => (f.kind === 'tools' ? f.tools : []))[0]?.detail : undefined
  check(row === done, `reloaded -> ${row}`)
})
