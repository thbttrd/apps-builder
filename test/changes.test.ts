/**
 * What a version changed, read from git as the code pane's Changes view reads it: a scratch
 * project, real commits, real git, no server and no model, as restore.test.ts does. Each test
 * makes the next version on top of the last one's and reads it back.
 */
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeAll, test } from 'bun:test'
import { type Changes, type FileChange, DRAW_MAX, checkpoint, versionChanges } from '../server/git'
import { HttpError } from '../server/project'
import { TMP, check } from './fixtures'

const DIR = join(TMP, 'changes-demo')

const write = (p: string, s: string | Uint8Array) => Bun.write(join(DIR, p), s)
const git = async (...args: string[]) => {
  const proc = Bun.spawn(['git', ...args], { cwd: DIR, stdout: 'pipe', stderr: 'ignore' })
  return (await new Response(proc.stdout).text()).trim()
}
/** A version's files as `path status +added -removed`, in the order it lists them. */
const listed = (c: Changes) => c.files.map((f) => `${f.path} ${f.status} +${f.added} -${f.removed}`)
const file = (c: Changes, path: string) => c.files.find((f) => f.path === path) as FileChange
const lines = (n: number, word: string) => Array.from({ length: n }, (_, i) => `${word} ${i + 1}`).join('\n') + '\n'

beforeAll(async () => {
  await mkdir(DIR, { recursive: true })
  await write('package.json', '{"name":"demo"}\n')
  await write('src/Home.tsx', 'a\nb\nc\n')
  await write('src/Old.tsx', 'export const old = 1\nexport const older = 2\n')
  await write('.apps-builder/project.json', JSON.stringify({ usd: 0, turns: 0 }))
  await git('init', '-q')
  await checkpoint(DIR, 'scaffold')
})

test('the first commit, which has no version before it, holds every file as new', async () => {
  const c = await versionChanges(DIR, false)
  check(c.subject === 'scaffold' && c.sha === (await git('rev-parse', '--short', 'HEAD')), `it is the newest version -> ${c.subject} ${c.sha}`)
  check(
    JSON.stringify(listed(c)) === JSON.stringify(['package.json new +1 -0', 'src/Home.tsx new +3 -0', 'src/Old.tsx new +2 -0']),
    `every file the template has, new, and not .apps-builder -> ${listed(c)}`,
  )
})

test("apps-builder's own files are never in a version's changes: a turn that only talked changed no file", async () => {
  await write('.apps-builder/chat.json', JSON.stringify([{ role: 'user', content: 'a habit tracker?' }]))
  await write('.apps-builder/project.json', JSON.stringify({ usd: 0.01, turns: 1 }))
  await checkpoint(DIR, 'turn 1: a question')
  const c = await versionChanges(DIR, false)
  check(c.subject === 'turn 1: a question', `the turn is the newest version -> ${c.subject}`)
  check(c.files.length === 0 && c.added === 0 && c.removed === 0, `and it changed no file -> ${listed(c)}`)
})

test('the first build is compared with the template it started from: every file it wrote is listed, the new ones as new', async () => {
  await write('src/Home.tsx', 'export default function Home() {\n  return <Today />\n}\n')
  await write('src/Today.tsx', 'export function Today() {\n  return <h1>Today</h1>\n}\n')
  await write('src/lib/habits.ts', 'export const habits = []\n')
  await write('.apps-builder/chat.json', JSON.stringify([{ role: 'user', content: 'yes' }]))
  await checkpoint(DIR, 'turn 2: the first build')
  const c = await versionChanges(DIR, false)
  check(
    JSON.stringify(listed(c)) === JSON.stringify(['src/Home.tsx changed +3 -3', 'src/Today.tsx new +3 -0', 'src/lib/habits.ts new +1 -0']),
    `the template's page it rewrote, and the two files it made -> ${listed(c)}`,
  )
  check(
    file(c, 'src/Today.tsx').lines.every((l) => l?.t === '+'),
    'a new file reads all added',
  )
})

test("a version's changes are its files against the version before: one edited, one created, one deleted, each with its counts, and the total is their sum", async () => {
  await write('src/Home.tsx', 'export default function Home() {\n  return <Today title="Habits" />\n}\n// the page\n')
  await write('src/New.tsx', 'export const fresh = 1\n')
  await rm(join(DIR, 'src/Old.tsx'))
  await checkpoint(DIR, 'turn 3: a change')
  const c = await versionChanges(DIR, false)
  check(c.subject === 'turn 3: a change' && !c.running, `the newest version, finished -> ${c.subject}`)
  check(
    JSON.stringify(listed(c)) === JSON.stringify(['src/Home.tsx changed +2 -1', 'src/New.tsx new +1 -0', 'src/Old.tsx deleted +0 -2']),
    `edited, created and deleted, in git's order, each with its counts -> ${listed(c)}`,
  )
  check(c.added === 3 && c.removed === 3, `the total is their sum -> +${c.added} -${c.removed}`)
  // Numbered as a write row numbers its lines: a removed line by the old file, the rest by the new.
  check(
    JSON.stringify(file(c, 'src/Home.tsx').lines) ===
      JSON.stringify([
        { t: ' ', n: 1, s: 'export default function Home() {' },
        { t: '-', n: 2, s: '  return <Today />' },
        { t: '+', n: 2, s: '  return <Today title="Habits" />' },
        { t: ' ', n: 3, s: '}' },
        { t: '+', n: 4, s: '// the page' },
      ]),
    `the edit's lines, numbered as in the file -> ${JSON.stringify(file(c, 'src/Home.tsx').lines)}`,
  )
  check(file(c, 'src/Old.tsx').lines.every((l) => l?.t === '-'), 'a deleted file reads all removed')
})

test('three unchanged lines around each change, and a break between two changes further apart', async () => {
  await write('src/Long.tsx', lines(20, 'line'))
  await checkpoint(DIR, 'turn 4: a long file')
  await write('src/Long.tsx', lines(20, 'line').replace('line 2\n', 'line two\n').replace('line 18\n', 'line eighteen\n'))
  await checkpoint(DIR, 'turn 5: two far changes')
  const shown = file(await versionChanges(DIR, false), 'src/Long.tsx').lines.map((l) => (l ? `${l.t}${l.n}` : '⋯'))
  check(
    shown.join(' ') === ' 1 -2 +2  3  4  5 ⋯  15  16  17 -18 +18  19  20',
    `two hunks, three kept lines around each, numbered in the file -> ${shown.join(' ')}`,
  )
})

test('a binary file is named and not drawn', async () => {
  await write('public/logo.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]))
  await checkpoint(DIR, 'edit: outside the chat')
  const c = await versionChanges(DIR, false)
  const logo = file(c, 'public/logo.png')
  check(c.files.length === 1 && logo?.binary === true && logo.status === 'new', `named, new, and marked binary -> ${JSON.stringify(logo)}`)
  check(logo.lines.length === 0 && logo.added === 0 && logo.removed === 0, 'with no lines and no counts')
})

test('a binary file added shows as added, with its size and no diff', async () => {
  // A model as copy_file brings one in: a NUL in its first bytes, as a GLB's header has.
  const model = Uint8Array.from({ length: 300_000 }, (_, i) => i % 251)
  await write('public/models/chair.glb', model)
  await write('ASSETS.md', '| public/models/chair.glb |\n')
  await checkpoint(DIR, 'turn 3: a chair brought in')
  const c = await versionChanges(DIR, false)
  const chair = file(c, 'public/models/chair.glb')
  check(
    chair?.status === 'new' && chair.binary === true && chair.size === 300_000 && chair.lines.length === 0 && chair.added === 0,
    `added, its size, no lines -> ${JSON.stringify({ ...chair, lines: chair?.lines.length })}`,
  )
  check(file(c, 'ASSETS.md')?.lines.length === 1 && file(c, 'ASSETS.md').size === undefined, 'and a text file beside it is drawn, with no size')
  // A running turn's, from the work tree; then a deleted one's, the size it had.
  await write('public/models/chair.glb', model.subarray(0, 1000))
  check(file(await versionChanges(DIR, true), 'public/models/chair.glb')?.size === 1000, 'a running turn\'s size is the file on disk now')
  await rm(join(DIR, 'public/models/chair.glb'))
  await rm(join(DIR, 'ASSETS.md'))
  await checkpoint(DIR, 'turn 4: the chair deleted')
  const gone = file(await versionChanges(DIR, false), 'public/models/chair.glb')
  check(gone?.status === 'deleted' && gone.size === 300_000, `deleted, with the size it had -> ${JSON.stringify(gone)}`)
})

test(`a file past ${DRAW_MAX} changed lines is counted and not drawn: it says it is too large to show`, async () => {
  await write('bun.lock', lines(DRAW_MAX + 1, 'dep'))
  await write('src/Small.tsx', 'export const small = 1\n')
  await checkpoint(DIR, 'template: dependencies updated')
  const c = await versionChanges(DIR, false)
  const lock = file(c, 'bun.lock')
  check(lock?.large === true && lock.added === DRAW_MAX + 1 && lock.lines.length === 0, `counted, not drawn -> +${lock?.added}, ${lock?.lines.length} lines`)
  check(file(c, 'src/Small.tsx')?.lines.length === 1 && !file(c, 'src/Small.tsx').large, 'and the version\'s other files are drawn as ever')
  check(c.added === DRAW_MAX + 2, `its counts are in the total -> ${c.added}`)
})

test('while a turn runs, its changes are the files it has written since the last version, before they are committed', async () => {
  const head = await git('rev-parse', '--short', 'HEAD')
  await write('src/Home.tsx', 'export default function Home() {\n  return <Today title="Habits" />\n}\n// the page, blue\n')
  await write('src/Draft.tsx', 'export const draft = 1\n')
  await write('.apps-builder/chat.json', JSON.stringify([{ role: 'user', content: 'make it blue' }]))
  const c = await versionChanges(DIR, true)
  check(c.running && c.sha === head, `in progress, from the newest version -> ${c.running} ${c.sha}`)
  check(
    JSON.stringify(listed(c)) === JSON.stringify(['src/Draft.tsx new +1 -0', 'src/Home.tsx changed +1 -1']),
    `the file it changed and the one it made, untracked as it is, and not .apps-builder -> ${listed(c)}`,
  )
  // A checkpoint relies on nothing being staged between two of them (checkpoint, in git.ts).
  check((await git('diff', '--cached', '--name-only')) === '', "the project's own index is untouched")
  check((await git('rev-parse', '--short', 'HEAD')) === head, 'and nothing was committed')
  // Once the turn's commit is made, the same files are that version's.
  await checkpoint(DIR, 'turn 6: make it blue')
  const after = await versionChanges(DIR, false)
  check(
    after.subject === 'turn 6: make it blue' && JSON.stringify(listed(after)) === JSON.stringify(listed(c)),
    `committed, they are the turn's version -> ${after.subject}: ${listed(after)}`,
  )
})

test("an older version's changes are its own, not the newest's", async () => {
  const sha = await git('log', '-1', '--format=%h', '--grep=^turn 3: a change')
  // A turn running now changes the newest only: an older version is what it was.
  await write('src/Draft.tsx', 'export const draft = 2\n')
  const c = await versionChanges(DIR, true, sha)
  check(
    c.sha === sha && c.subject === 'turn 3: a change' && c.kind === 'turn' && !c.running,
    `that version, as History lists it, not the running turn -> ${c.sha} ${c.kind} ${c.subject} ${c.running}`,
  )
  check(
    JSON.stringify(listed(c)) === JSON.stringify(['src/Home.tsx changed +2 -1', 'src/New.tsx new +1 -0', 'src/Old.tsx deleted +0 -2']),
    `its own files, as they were when it was the newest -> ${listed(c)}`,
  )
  await rm(join(DIR, 'src/Draft.tsx'))
})

test('a version this project never had is refused: a malformed id is a 400, an unknown one a 404', async () => {
  const status = (sha: string) =>
    versionChanges(DIR, false, sha).then(
      () => 200,
      (e) => (e instanceof HttpError ? e.status : -1),
    )
  check((await status('../../etc')) === 400, 'an id that is not a sha is a 400')
  check((await status('')) === 400, 'and so is an empty one')
  check((await status('deadbee')) === 404, 'a sha from nowhere is a 404')
  // A real object of this repo that is not one of its versions: the tree of HEAD.
  check((await status(await git('rev-parse', '--short', 'HEAD^{tree}'))) === 404, 'and so is an object of the repo that is no version')
})
