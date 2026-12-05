/**
 * A project's archive (git.ts, archive), as restore.test.ts checks a restore: a scratch project,
 * real commits, real git, no server. Each case unpacks the bytes the route would send with tar, as
 * the person does, and asks git in the folder what it holds.
 */
import { mkdir, mkdtemp } from 'node:fs/promises'
import { join } from 'node:path'
import { beforeAll, test } from 'bun:test'
import { archive, checkpoint } from '../server/git'
import { shotPath } from '../server/project'
import { TRACE } from '../server/trace'
import { TMP, check } from './fixtures'

const SLUG = 'archive-demo'
const DIR = join(TMP, SLUG)

const write = (p: string, s: string) => Bun.write(join(DIR, p), s)
const out = (cmd: string[], cwd: string) => {
  const r = Bun.spawnSync(cmd, { cwd, stderr: 'ignore' })
  if (r.exitCode !== 0) throw new Error(`${cmd.join(' ')} exited ${r.exitCode}`)
  return r.stdout.toString().trim()
}

/** The archive, unpacked into a scratch directory of its own: the path of the folder it holds, and what it holds. */
async function unpacked(): Promise<{ root: string; entries: string[] }> {
  const into = await mkdtemp(join(TMP, '.unpacked-'))
  await Bun.write(join(into, 'a.tar.gz'), await archive(SLUG))
  out(['tar', 'xzf', 'a.tar.gz'], into)
  const entries = out(['tar', 'tzf', 'a.tar.gz'], into).split('\n')
  return { root: join(into, SLUG), entries }
}

beforeAll(async () => {
  // As restore.test.ts asks: a scratch directory, never the real projects.
  if (!shotPath(SLUG).startsWith(TMP)) throw new Error('project.ts is not on the scratch directory — refusing to run')
  await mkdir(DIR, { recursive: true })
  await write('package.json', '{"name":"demo"}')
  await write('.gitignore', 'node_modules/\ndist/\n.env\n*.db\n')
  await write('src/Home.tsx', 'v1')
  await write('.apps-builder/chat.json', JSON.stringify([{ role: 'user', content: 'hello' }]))
  out(['git', 'init', '-q'], DIR)
  await checkpoint(DIR, 'scaffold')
  await write('src/Home.tsx', 'v2')
  await write('.apps-builder/chat.json', JSON.stringify([{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'v2' }]))
  // What is on disk and must not leave with the code: dependencies, a build, a secret, the trace.
  await write('node_modules/react/index.js', 'module.exports = {}')
  await write('dist/index.html', '<html></html>')
  await write('.env', 'SECRET=1')
  await write(TRACE, '{"step":1}\n')
  await checkpoint(DIR, 'turn 1: make it v2')
})

test("a project's archive unpacks to a git repository: its log is the project's history, its files are the newest version's, and git status is clean", async () => {
  const { root, entries } = await unpacked()
  check(entries.every((e) => e === `${SLUG}/` || e.startsWith(`${SLUG}/`)), `one folder named for the project (${entries[0]})`)
  const log = (cwd: string) => out(['git', 'log', '--format=%H %s'], cwd)
  check(log(root) === log(DIR), `the same commits as the project's, newest first (${log(root).split('\n').length})`)
  check((await Bun.file(join(root, 'src/Home.tsx')).text()) === 'v2', 'the files are the newest version')
  check(out(['git', 'status', '--porcelain'], root) === '', 'git status there is clean')
  check(out(['git', 'remote'], root) === '', 'and no remote names a path on the server')
})

test('node_modules, dist, an ignored .env and the trace are not in it; the conversation is', async () => {
  const { root, entries } = await unpacked()
  const absent = ['node_modules/', 'dist/', '.env', TRACE].filter((p) => entries.some((e) => e.startsWith(`${SLUG}/${p}`)))
  check(absent.length === 0, `none of node_modules, dist, .env, the trace (${absent.join(', ')})`)
  const chat = JSON.parse(await Bun.file(join(root, '.apps-builder/chat.json')).text()) as unknown[]
  check(chat.length === 2, 'the conversation, as the newest version holds it')
})

test('an archive taken while a file is half-written holds the last version, not the file', async () => {
  await write('src/Home.tsx', 'v3, half wr')
  await write('src/Half.tsx', 'a new file, half')
  const { root } = await unpacked()
  check((await Bun.file(join(root, 'src/Home.tsx')).text()) === 'v2', 'the changed file is as the last version left it')
  check(!(await Bun.file(join(root, 'src/Half.tsx')).exists()), 'the file the turn is writing is not there')
  check(out(['git', 'status', '--porcelain'], root) === '', 'and git status there is clean')
})
