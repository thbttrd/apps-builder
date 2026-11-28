/**
 * scripts/board.ts against a the git server that is not one: the routes it calls, kept in memory, and strict
 * where the real one is. The board's routes know an issue by its global id only, so a number sent
 * there is a 404 here as it is a wrong card there. No ssh: the token file exists, so the script
 * calls the address it is given.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeEach, test } from 'bun:test'
import { TMP, check } from './fixtures'

type Fake = { id: number; number: number; title: string; body: string; state: string; labels: string[]; column?: number }

const R = '/api/v1/repos/thbttrd/apps-builder'
const COLUMNS = ['Idea box', 'To design', 'Spec review', 'Ready to dev', 'In development', 'Done'].map((title, i) => ({ id: 6 + i, title }))
const LABELS = ['Kind/Feature', 'Kind/Bug', 'Priority/Low', "Reviewed/Won't Fix"].map((name, i) => ({ id: 50 + i, name }))
let issues: Fake[] = []
let tokens: (string | null)[] = []
let comments: string[] = []

const json = (i: Fake) => ({ ...i, labels: i.labels.map((name) => LABELS.find((l) => l.name === name)), projects: i.column ? [{ id: 3 }] : [] })
const names = (ids: number[]) => ids.map((id) => LABELS.find((l) => l.id === id)!.name)

const gitea = Bun.serve({
  port: 0,
  async fetch(req) {
    const { pathname, searchParams } = new URL(req.url)
    tokens.push(req.headers.get('authorization'))
    const body = req.method === 'GET' ? {} : await req.json().catch(() => ({}))
    const path = pathname.slice(R.length)
    const page = <T>(rows: T[]) => Response.json(searchParams.get('page') === '1' ? rows : [])
    const missing = () => Response.json({ message: 'not found' }, { status: 404 })
    let m: RegExpMatchArray | null
    if (path === '/labels') return page(LABELS)
    if (path === '/projects/3/columns') return Response.json(COLUMNS)
    if ((m = path.match(/^\/projects\/3\/columns\/(\d+)\/issues$/))) return page(issues.filter((i) => i.column === Number(m![1])).map(json))
    if ((m = path.match(/^\/projects\/3\/columns\/(\d+)\/issues\/(\d+)$/))) {
      const issue = issues.find((i) => i.id === Number(m![2]))
      if (!issue) return missing()
      issue.column = req.method === 'DELETE' ? undefined : Number(m[1])
      return new Response(null, { status: req.method === 'DELETE' ? 204 : 201 })
    }
    if ((m = path.match(/^\/projects\/3\/issues\/(\d+)\/move$/))) {
      const issue = issues.find((i) => i.id === Number(m![1]) && i.column)
      if (!issue) return missing()
      issue.column = body.column_id
      return new Response(null, { status: 204 })
    }
    if (path === '/issues' && req.method === 'POST') {
      const number = issues.length + 1
      const issue: Fake = { id: 1000 + number, number, title: body.title, body: body.body, state: 'open', labels: names(body.labels) }
      issues.push(issue)
      return Response.json(json(issue), { status: 201 })
    }
    if (path === '/issues') {
      const state = searchParams.get('state'), q = searchParams.get('q') ?? ''
      return page(issues.filter((i) => (state === 'all' || i.state === state) && (i.title + i.body).includes(q)).map(json))
    }
    if ((m = path.match(/^\/issues\/(\d+)(\/labels|\/comments)?$/))) {
      const issue = issues.find((i) => i.number === Number(m![1]))
      if (!issue) return missing()
      if (m[2] === '/comments') {
        if (req.method === 'POST') comments.push(body.body)
        return page([])
      }
      if (m[2] === '/labels') issue.labels = req.method === 'PUT' ? names(body.labels) : [...issue.labels, ...names(body.labels)]
      else if (req.method === 'PATCH') Object.assign(issue, body)
      return Response.json(json(issue))
    }
    return missing()
  },
})
afterAll(() => gitea.stop(true))

mkdirSync(TMP, { recursive: true })
const tokenFile = join(TMP, 'board-token')
writeFileSync(tokenFile, 'not-a-token\n')

async function board(args: string[], stdin = ''): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(['bun', join(import.meta.dir, '..', 'scripts', 'board.ts'), ...args], {
    env: { ...process.env, AB_GITEA_API: `http://127.0.0.1:${gitea.port}/api/v1`, AB_GITEA_TOKEN_FILE: tokenFile },
    stdin: new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, out, err }
}

const seed = (number: number, more: Partial<Fake> = {}) => issues.push({ id: 1000 + number, number, title: `Issue ${number}`, body: '', state: 'open', labels: [], ...more })
const column = (title: string) => COLUMNS.find((c) => c.title === title)!.id

beforeEach(() => {
  issues = []
  tokens = []
  comments = []
})

test('new files the issue with its labels and puts its card in the column', async () => {
  const { code, out } = await board(['new', 'Idea box', 'Kind/Feature,priority/low', 'Share', 'an', 'app'], '## Why\n\nNobody else can open it.\n')
  check(code === 0, 'new ends well')
  check(issues[0]?.title === 'Share an app' && issues[0].body.startsWith('## Why'), 'the title is the words after the labels, the description is stdin')
  check(issues[0]?.labels.join() === 'Kind/Feature,Priority/Low', 'labels are found by name, whatever their case')
  check(issues[0]?.column === column('Idea box'), 'the card is in the column named: the board was given the global id, a number is a 404 there')
  check(out.includes('apps-builder-is-1') && out.includes('https://gitea.example.net/thbttrd/apps-builder/issues/1'), 'it answers with the name and the public address')
  check(tokens.every((t) => t === 'token not-a-token'), 'every call carries the token, without the file\'s newline')
})

test('move adds a card to an issue that has none, and moves one that has', async () => {
  seed(4)
  check((await board(['move', '4', 'spec'])).code === 0 && issues[0]?.column === column('Spec review'), 'no card yet: added, and "spec" is Spec review')
  check((await board(['move', '#4', 'Ready to dev'])).code === 0 && issues[0]?.column === column('Ready to dev'), 'a card: moved')
  const two = await board(['move', '4', 'i'])
  check(two.code === 1 && two.err.includes('Idea box · To design') && issues[0]?.column === column('Ready to dev'), '"i" starts two columns: refused with their names, the card stays')
})

test('close puts what was built in Done, and takes what was not off the board', async () => {
  seed(1, { column: column('In development') })
  seed(2, { column: column('Idea box') })
  check((await board(['close', '1'])).code === 0 && issues[0]?.state === 'closed' && issues[0].column === column('Done'), 'built: closed, in Done')
  check((await board(['close', '2', "Reviewed/Won't Fix"])).code === 0, 'not built: closes')
  check(issues[1]?.state === 'closed' && issues[1].column === undefined && issues[1].labels.includes("Reviewed/Won't Fix"), 'closed, labelled with the reason, no card left')
  seed(3, { column: column('Idea box') })
  check((await board(['close', '3', 'Kind/Bug'])).code === 1 && issues[2]?.state === 'open', 'a label that is no reason is refused before anything is written')
})

test('tidy gives every open issue a card and clears the closed ones out of the working columns', async () => {
  seed(1)
  seed(2, { state: 'closed', column: column('In development') })
  seed(3, { state: 'closed', column: column('To design'), labels: ["Reviewed/Won't Fix"] })
  seed(4, { column: column('Spec review') })
  const { out } = await board(['tidy'])
  check(issues[0]?.column === column('Idea box'), 'an open issue without a card goes to Idea box')
  check(issues[1]?.column === column('Done'), 'a closed card in a working column goes to Done')
  check(issues[2]?.column === undefined, 'closed as not built: off the board')
  check(issues[3]?.column === column('Spec review'), 'an open card stays where it is')
  check(out.split('\n').filter(Boolean).length === 3 && (await board(['tidy'])).out.trim() === 'nothing to tidy', 'three lines for three moves, and a second run finds nothing')
})

test('body, comment and labels write what stdin and the arguments say; an error is the git server\'s own words', async () => {
  seed(7, { labels: ['Kind/Bug'] })
  await board(['body', '7'], '## Why\n\nRewritten.\n')
  await board(['comment', '7'], 'Question 2 is answered in the spec.')
  await board(['labels', '7', 'Kind/Feature,Priority/Low'])
  check(issues[0]?.body === '## Why\n\nRewritten.', 'the description is replaced')
  check(comments.join() === 'Question 2 is answered in the spec.', 'the comment is posted')
  check(issues[0]?.labels.join() === 'Kind/Feature,Priority/Low', 'the labels are replaced, not added to')
  seed(8, { title: 'Copy a project', state: 'closed' })
  const hits = (await board(['search', 'Rewritten', 'Copy', 'nothing-says-this'])).out.trim().split('\n')
  check(hits.length === 2 && hits[0]!.includes('#7') && hits[1]!.includes('#8') && hits[1]!.includes('(closed)'), 'search lists once each issue that holds any of the words, closed ones too')
  const gone = await board(['show', '99'])
  check(gone.code === 1 && gone.err.includes('gitea 404') && gone.err.includes('not found'), 'a 404 ends the command with the status and the message')
  check((await board(['body', '7'], '  \n')).code === 1 && issues[0]?.body === '## Why\n\nRewritten.', 'an empty stdin never blanks a description')
})
