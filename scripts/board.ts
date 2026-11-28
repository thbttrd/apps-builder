/**
 * The board from a terminal: apps-builder's issues, and the the git server project they are cards on.
 * the private to-do list says what each column means and who moves a card; this is how it is done.
 *
 *   bun scripts/board.ts                              every column and its cards
 *   bun scripts/board.ts show 84                      an issue: column, labels, description, comments
 *   bun scripts/board.ts search duplicate copy        issues, open and closed, that hold any of the words
 *   bun scripts/board.ts new "Idea box" Kind/Feature,Priority/Low "The title" < body.md
 *   bun scripts/board.ts body 84 < body.md            replace the description (the git server keeps the old ones)
 *   bun scripts/board.ts comment 84 < text.md
 *   bun scripts/board.ts labels 84 Kind/Feature,Priority/High      replace the labels
 *   bun scripts/board.ts move 84 "Spec review"
 *   bun scripts/board.ts close 84                     built: closed, its card in Done
 *   bun scripts/board.ts close 84 "Reviewed/Won't Fix"             not built: closed, labelled, card removed
 *   bun scripts/board.ts tidy                         open issues without a card → Idea box; closed cards → Done
 *   bun scripts/board.ts api GET /repos/thbttrd/apps-builder/milestones          anything else
 *
 * Two things make this worth a script. The board's routes want an issue's global id where every
 * other route wants its number, and a number sent there moves another repo's issue or nothing. And
 * the token: dc0's cannot write issues, so each call goes over ssh to the the git server host, where
 * `~/.gitea-projects-token` is, and never leaves it. A machine that has that file calls the git server itself.
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const REPO = '/repos/thbttrd/apps-builder'
const BOARD = `${REPO}/projects/${Bun.env.AB_BOARD_ID ?? 3}`
/** What a person opens: the API answers with the LAN address in html_url. */
const PUBLIC = 'https://gitea.example.net/thbttrd/apps-builder'
const GITEA_HOST = '192.168.100.76'
const API = Bun.env.AB_GITEA_API ?? `http://${GITEA_HOST}:3000/api/v1`
const TOKEN_FILE = Bun.env.AB_GITEA_TOKEN_FILE ?? join(homedir(), '.gitea-projects-token')
/** The first column takes what nobody has sorted; the last holds what is built. */
const INBOX = 'Idea box'
const DONE = 'Done'
/** Closed with one of these, an issue was not built: its card leaves the board instead of reaching Done. */
const NOT_BUILT = /^(Reviewed\/(Duplicate|Invalid|Won't Fix)|Status\/Abandoned)$/

type Label = { id: number; name: string }
type Issue = { id: number; number: number; title: string; state: string; body: string; labels: Label[]; projects?: { id: number }[] }
type Column = { id: number; title: string }
type Comment = { user: { login: string }; created_at: string; body: string }

function die(message: string): never {
  console.error(`board: ${message}`)
  process.exit(1)
}

const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

/**
 * The call as the the git server host makes it. One brace group, so bash has read all of it before curl
 * starts: what follows it on stdin is the request's body, and curl takes it from there.
 */
const remote = (method: string, path: string) => `{
set -euo pipefail
M=${sh(method)} P=${sh(path)}
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
(umask 077; printf 'Authorization: token %s\\n' "$(tr -d '[:space:]' < ~/.gitea-projects-token)" > "$T/auth")
set -- -sS -H @"$T/auth" -H 'Content-Type: application/json' -X "$M" -w '\\n%{http_code}'
[ "$M" = GET ] || set -- "$@" --data-binary @-
curl "$@" "http://localhost:3000/api/v1$P"
}
`

async function overSsh(method: string, path: string, body: string): Promise<[number, string]> {
  const proc = Bun.spawn(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', GITEA_HOST, 'bash -s'], {
    stdin: new Blob([remote(method, path), body]),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  if ((await proc.exited) !== 0) die(`no answer from the git server over ssh to ${GITEA_HOST}: ${err.trim() || out.trim()}`)
  const cut = out.lastIndexOf('\n')
  return [Number(out.slice(cut + 1)), out.slice(0, cut)]
}

async function direct(method: string, path: string, body: string): Promise<[number, string]> {
  const token = (await Bun.file(TOKEN_FILE).text()).trim()
  const res = await fetch(API + path, {
    method,
    headers: { authorization: `token ${token}`, 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : body,
  })
  return [res.status, await res.text()]
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const text = body === undefined ? '' : JSON.stringify(body)
  const [status, out] = await (existsSync(TOKEN_FILE) ? direct : overSsh)(method, path, text)
  if (status >= 400) die(`gitea ${status} on ${method} ${path}: ${out.slice(0, 400)}`)
  return (out ? JSON.parse(out) : null) as T
}

/** Every page of a list: the git server gives 30 by default and stops at 50. */
async function all<T>(path: string): Promise<T[]> {
  const rows: T[] = []
  for (let page = 1; ; page++) {
    const batch = await call<T[]>('GET', `${path}${path.includes('?') ? '&' : '?'}limit=50&page=${page}`)
    rows.push(...batch)
    if (batch.length < 50) return rows
  }
}

const url = (n: number) => `${PUBLIC}/issues/${n}`
const cite = (n: number) => `apps-builder-is-${n}`
const stdin = async () => (await Bun.stdin.text()).trim() || die('nothing on stdin: the text is read from there')

function numberOf(arg: string | undefined): number {
  const n = Number((arg ?? '').replace(/^#/, ''))
  return Number.isInteger(n) && n > 0 ? n : die(`not an issue number: ${arg ?? '(none)'}`)
}

const columns = () => call<Column[]>('GET', `${BOARD}/columns`)

/** A column by its title, or by the start of it when only one starts so: "ready" is Ready to dev. */
function columnOf(cols: Column[], name: string | undefined): Column {
  const want = (name ?? '').toLowerCase()
  const exact = cols.find((c) => c.title.toLowerCase() === want)
  const starts = want ? cols.filter((c) => c.title.toLowerCase().startsWith(want)) : []
  return exact ?? (starts.length === 1 ? starts[0] : undefined) ?? die(`no single column "${name ?? ''}": ${cols.map((c) => c.title).join(' · ')}`)
}

async function labelIds(names: string): Promise<number[]> {
  const known = await all<Label>(`${REPO}/labels`)
  return names.split(',').map((s) => s.trim()).filter(Boolean).map((name) =>
    known.find((l) => l.name.toLowerCase() === name.toLowerCase())?.id ?? die(`no label "${name}": ${known.map((l) => l.name).join(', ')}`))
}

/** Each column with its cards, in the board's order. */
async function cards(): Promise<{ column: Column; issues: Issue[] }[]> {
  const cols = await columns()
  return Promise.all(cols.map(async (column) => ({ column, issues: await all<Issue>(`${BOARD}/columns/${column.id}/issues`) })))
}

const onBoard = (issue: Issue) => (issue.projects ?? []).some((p) => BOARD.endsWith(`/${p.id}`))

/** Put the card in a column: moved when the issue has one, added when it has none. */
async function place(issue: Issue, column: Column): Promise<void> {
  if (onBoard(issue)) await call('POST', `${BOARD}/issues/${issue.id}/move`, { column_id: column.id })
  else await call('POST', `${BOARD}/columns/${column.id}/issues/${issue.id}`)
}

const line = (i: Issue) => `  #${i.number}  ${i.title}${i.labels.length ? `  [${i.labels.map((l) => l.name).join(', ')}]` : ''}`

const commands: Record<string, (args: string[]) => Promise<void>> = {
  async list() {
    for (const { column, issues } of await cards()) {
      console.log(`${column.title} (${issues.length})`)
      for (const i of issues) console.log(line(i) + (i.state === 'closed' && column.title !== DONE ? '  (closed)' : ''))
    }
    console.log(`\n${PUBLIC}/projects/${BOARD.split('/').pop()}`)
  },

  async show([n]) {
    const issue = await call<Issue>('GET', `${REPO}/issues/${numberOf(n)}`)
    const column = onBoard(issue) ? (await cards()).find((c) => c.issues.some((i) => i.id === issue.id))?.column.title : undefined
    const comments = await all<Comment>(`${REPO}/issues/${issue.number}/comments`)
    console.log(`# ${issue.title}\n${cite(issue.number)}  ${url(issue.number)}`)
    console.log(`${issue.state} · ${column ?? 'no card'} · ${issue.labels.map((l) => l.name).join(', ') || 'no label'}\n`)
    console.log(issue.body)
    for (const c of comments) console.log(`\n--- ${c.user.login}, ${c.created_at.slice(0, 16).replace('T', ' ')}\n${c.body}`)
  },

  async search(words) {
    if (!words.length) die('usage: search <word>...')
    const found = new Map<number, Issue>()
    for (const word of words) {
      for (const i of await all<Issue>(`${REPO}/issues?state=all&type=issues&q=${encodeURIComponent(word)}`)) found.set(i.number, i)
    }
    for (const i of [...found.values()].sort((a, b) => a.number - b.number)) console.log(`${line(i)}  (${i.state})`)
    if (!found.size) console.log('no issue holds any of these words')
  },

  async new([column, labels, ...title]) {
    const cols = await columns()
    const col = columnOf(cols, column)
    if (!title.length) die('usage: new <column> <labels> <title> < body.md')
    const issue = await call<Issue>('POST', `${REPO}/issues`, { title: title.join(' '), body: await stdin(), labels: await labelIds(labels ?? '') })
    await place(issue, col)
    console.log(`${cite(issue.number)}  ${col.title}  ${url(issue.number)}`)
  },

  async body([n]) {
    const issue = await call<Issue>('PATCH', `${REPO}/issues/${numberOf(n)}`, { body: await stdin() })
    console.log(`${cite(issue.number)}  description replaced  ${url(issue.number)}`)
  },

  async comment([n]) {
    await call('POST', `${REPO}/issues/${numberOf(n)}/comments`, { body: await stdin() })
    console.log(`${cite(numberOf(n))}  commented  ${url(numberOf(n))}`)
  },

  async labels([n, names]) {
    await call('PUT', `${REPO}/issues/${numberOf(n)}/labels`, { labels: await labelIds(names ?? '') })
    console.log(`${cite(numberOf(n))}  labels: ${names ?? '(none)'}`)
  },

  async move([n, column]) {
    const col = columnOf(await columns(), column)
    const issue = await call<Issue>('GET', `${REPO}/issues/${numberOf(n)}`)
    await place(issue, col)
    console.log(`${cite(issue.number)}  → ${col.title}  ${url(issue.number)}`)
  },

  async close([n, label]) {
    if (label && !NOT_BUILT.test(label)) die(`close takes no label for what was built, or the reason it was not: Reviewed/Duplicate, Reviewed/Invalid, Reviewed/Won't Fix, Status/Abandoned`)
    const number = numberOf(n)
    if (label) await call('POST', `${REPO}/issues/${number}/labels`, { labels: await labelIds(label) })
    const issue = await call<Issue>('PATCH', `${REPO}/issues/${number}`, { state: 'closed' })
    if (!label) await place(issue, columnOf(await columns(), DONE))
    else await unplace(issue, await cards())
    console.log(`${cite(number)}  closed${label ? ` as ${label}, off the board` : `, in ${DONE}`}  ${url(number)}`)
  },

  async tidy() {
    const board = await cards()
    const inbox = columnOf(board.map((b) => b.column), INBOX)
    const done = columnOf(board.map((b) => b.column), DONE)
    const carded = new Set(board.flatMap((b) => b.issues.map((i) => i.number)))
    let moved = 0
    for (const issue of await all<Issue>(`${REPO}/issues?state=open&type=issues`)) {
      if (carded.has(issue.number)) continue
      await place(issue, inbox)
      console.log(`${cite(issue.number)}  had no card → ${inbox.title}  ${issue.title}`)
      moved++
    }
    for (const { column, issues } of board) {
      for (const issue of issues) {
        if (column.id === done.id) {
          if (issue.state === 'open') console.log(`${cite(issue.number)}  is open in ${DONE}: close it, or move it back  ${issue.title}`)
          continue
        }
        if (issue.state !== 'closed') continue
        const notBuilt = issue.labels.some((l) => NOT_BUILT.test(l.name))
        if (notBuilt) await unplace(issue, board)
        else await place(issue, done)
        console.log(`${cite(issue.number)}  closed in ${column.title} → ${notBuilt ? 'off the board' : done.title}  ${issue.title}`)
        moved++
      }
    }
    if (!moved) console.log('nothing to tidy')
  },

  async api([method, path]) {
    if (!method || !path?.startsWith('/')) die('usage: api <METHOD> </path under /api/v1> [< body.json]')
    const body = method === 'GET' ? undefined : JSON.parse((await Bun.stdin.text()).trim() || 'null') ?? undefined
    console.log(JSON.stringify(await call(method, path, body), null, 2))
  },
}

/** Take the card off the board, from whichever column holds it. */
async function unplace(issue: Issue, board: { column: Column; issues: Issue[] }[]): Promise<void> {
  const column = board.find((b) => b.issues.some((i) => i.id === issue.id))?.column
  if (column) await call('DELETE', `${BOARD}/columns/${column.id}/issues/${issue.id}`)
}

const [name = 'list', ...args] = Bun.argv.slice(2)
await (commands[name] ?? (() => die(`no command "${name}": ${Object.keys(commands).join(', ')}`)))(args)
