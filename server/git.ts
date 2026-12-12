/**
 * A project's git: a checkpoint per turn, hand edit and restore, and the first build; the
 * timeline those commits are, what one of them changed, and putting the files back to one of them;
 * the archive that hands it out; and the note that tells the model what changed outside the chat.
 */
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Edit, Line } from '../shared/diff'
import { POD_YAML } from './pod'
import {
  CHAT,
  DIFFS,
  HttpError,
  META,
  META_DIR,
  PLAN_FILE,
  SKIP,
  SPEC_FILE,
  TURN,
  framesDir,
  isMeta,
  readJson,
  requireProject,
  safeSha,
  writeJson,
} from './project'
import { TRACE } from './trace'
import { LOOKS } from './looks'

/** Enough history to scroll, few enough that the listing is one cheap git call. */
const HISTORY_LIMIT = 100

export async function headSha(dir: string): Promise<string | undefined> {
  return capture(['git', 'rev-parse', '--short', 'HEAD'], dir)
    .then((s) => s.trim())
    .catch(() => undefined)
}

/**
 * Last edit = last checkpoint. Every turn and every hand edit ends in a commit, so the
 * reflog's mtime is that moment — and reading it is a stat, not a git process spawned per
 * project on a listing the UI refetches after every action. Falls back to the directory
 * for a project whose commit is still running, and to undefined if it vanished mid-listing.
 */
export async function editedAt(dir: string): Promise<string | undefined> {
  const at = await stat(join(dir, '.git/logs/HEAD')).catch(() => stat(dir).catch(() => null))
  return at?.mtime.toISOString()
}

// ── the first build ─────────────────────────────────────────────────────────
// Read from git, like the timeline, so there is no flag in project.json to fall out of step
// with it — and none for a restore to have to decide whether to put back.

/** A project's source: everything but apps-builder's own metadata. */
const SOURCE = ['--', '.', `:(exclude)${META_DIR}`]

/**
 * The subjects of the commits apps-builder makes, which are its records: kindOf, isBuilt,
 * firstBuild and noteOutsideEdits read them back, so a subject written any other way is one
 * they miss. Each is the subject's start; what follows is the turn's number and message, the
 * edited path, the restored snapshot or the design.
 */
export const COMMIT = {
  scaffold: 'scaffold',
  turn: 'turn ',
  edit: 'edit: ',
  restore: 'restore: ',
  /**
   * The commit that puts an approved design into the template (design.ts, approve): src/app.css's
   * tokens, the fonts, the app's name. It changes the app's files and is still not a build — the
   * template in new colours is not the person's app, and the workspace waits for step 1 to show
   * one (the design log › *Starting a project*). So neither isBuilt nor History counts it, and the next
   * turn's outside-edits note starts after it: the model is told what it did in a ◆ note instead.
   */
  design: 'design: ',
  /**
   * The commit that moves a project to the template's dependencies (previews.ts, followTemplate):
   * package.json and bun.lock, nothing else. Nothing reads it back: History lists it as what it is, and
   * the next turn's outside-edits note carries package.json's new versions (never the lock's).
   */
  template: 'template: ',
} as const

/** The template's "/" page, and the router that puts it there. */
const HOME = 'src/Home.tsx'
const MAIN = 'src/main.tsx'

/**
 * Whether a main.tsx may still show the template's page at "/": it names it — an import, a lazy()
 * — or cannot be read, as one caught mid-write cannot. One that names it no more has routed "/"
 * to a page of its own.
 */
const namesHome = (main: string) => main === '' || /['"]\.\/Home(\.tsx)?['"]/.test(main)

/** The commits that touched `path`, oldest first, as [short sha, subject], design commits aside. */
async function touching(dir: string, path: string): Promise<string[][]> {
  const log = await capture(['git', 'log', '--reverse', '--format=%h%x1f%s', '--', path], dir).catch(() => '')
  return log
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\x1f'))
    .filter(([, subject]) => !subject?.startsWith(COMMIT.design))
}

/**
 * Whether the template's "/" page has left "/": the newest commit to touch src/Home.tsx, a design
 * commit aside, is not the scaffold — a turn rewrote or deleted it, or a hand edit or a restore
 * changed it — or main.tsx, as committed, no longer names it. Whatever else a turn wrote — the
 * plan, a lib file, the theme, the shell's name — leaves the template at "/" under new colours,
 * which is not the person's app. Of 66 projects (2026-10-09), 48 rewrote Home.tsx and 6 deleted it
 * for a page named for its job; none left it in place with "/" routed elsewhere, and main.tsx is
 * read so that one would not stay unbuilt for good: no preview, no History.
 *
 * A repo with no scaffold commit — made before there was one — or with no commits at all is
 * built: it opens as it always did. And once a commit has touched the page, nothing makes the
 * project unbuilt again: a restore that puts the page back is itself such a commit.
 */
export async function isBuilt(dir: string): Promise<boolean> {
  const newest = await capture(['git', 'log', '-1', '--format=%s', '--invert-grep', `--grep=^${COMMIT.design}`, '--', HOME], dir).catch(() => '')
  if (newest.trim() !== COMMIT.scaffold) return true
  return !namesHome(await capture(['git', 'show', `HEAD:${MAIN}`], dir).catch(() => ''))
}

/**
 * Whether the template's "/" page has left "/" on disk since the last commit: Home.tsx rewritten
 * or deleted, or main.tsx naming it no more. That is the first build seen while its turn is still
 * running, before the turn's commit makes isBuilt true — or left so by a turn whose process died
 * before that commit, until the next turn commits it. The listing asks as well that the running
 * preview serve what "/" now shows (pageServes in previews.ts).
 */
export async function pageReplaced(dir: string): Promise<boolean> {
  const diff = await capture(['git', 'diff', '--name-only', 'HEAD', '--', HOME], dir).catch(() => '')
  return diff.trim() !== '' || !namesHome(await Bun.file(join(dir, MAIN)).text().catch(() => ''))
}

/**
 * The commit of the first build — the oldest after the scaffold to touch src/Home.tsx, a design
 * commit aside, or, where main.tsx routed "/" elsewhere and left the page as it was, the oldest
 * after the scaffold to touch main.tsx — which is where History starts. null while isBuilt is
 * false, and undefined when the repo has no scaffold commit to count from, where nothing is cut.
 */
async function firstBuild(dir: string): Promise<string | null | undefined> {
  const [scaffold, first] = await touching(dir, HOME)
  if (scaffold?.[1] !== COMMIT.scaffold) return undefined
  if (first) return first[0]
  return (await isBuilt(dir)) ? ((await touching(dir, MAIN))[1]?.[0] ?? null) : null
}

// ── snapshots ───────────────────────────────────────────────────────────────
// Every turn, every hand edit and every restore is one commit, so git already holds the
// timeline. Nothing here keeps a second copy of it.

export type Snapshot = {
  sha: string
  at: string
  subject: string
  kind: 'scaffold' | 'turn' | 'edit' | 'restore' | 'other'
  /** Whether a picture of this commit survives. Old ones are pruned; the commit is not. */
  shot: boolean
}

/** Parsed from our own commit messages. Deliberately stringly-typed: a `kind` column kept
 *  anywhere else would be a second record to fall out of step with the first. */
function kindOf(subject: string): Snapshot['kind'] {
  if (subject === COMMIT.scaffold) return 'scaffold'
  return (['turn', 'edit', 'restore'] as const).find((k) => subject.startsWith(COMMIT[k])) ?? 'other'
}

/** GET /history: the snapshots, newest first, and the commit the files are at. */
export type Timeline = { head: string; snapshots: Snapshot[] }

export async function listSnapshots(slug: string): Promise<Timeline> {
  const dir = await requireProject(slug)
  // %x1f, the unit separator: a commit subject can contain anything except that.
  // The catch is for a project made before commit-per-turn existed — `git log` on a repo
  // with no commits exits non-zero, and an empty timeline is the honest answer.
  const log = await capture(
    ['git', 'log', `-n${HISTORY_LIMIT}`, '--format=%h%x1f%cI%x1f%s'],
    dir,
  ).catch(() => '')
  const frames = new Set(await readdir(framesDir(slug)).catch(() => []))

  const snapshots = log
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha = '', at = '', subject = ''] = line.split('\x1f')
      return { sha, at, subject, kind: kindOf(subject), shot: frames.has(`${sha}.png`) }
    })
  // Nothing from before the first build: the scaffold, and the turns that only asked or wrote
  // the spec and the plan, are all pictures of the template. `head` stays the real HEAD, so
  // an unbuilt project has an empty timeline and still knows where it is.
  const cut = await firstBuild(dir)
  const at = cut ? snapshots.findIndex((s) => s.sha === cut) : -1
  const shown = cut === null ? [] : at >= 0 ? snapshots.slice(0, at + 1) : snapshots
  return { head: snapshots[0]?.sha ?? '', snapshots: shown }
}

// ── what a version changed ──────────────────────────────────────────────────
// Read from git like the timeline: each version is a commit, so what it changed is its diff
// against the one before. Nothing keeps a second record of it.

/**
 * One file a version changed, drawn as a write row in the chat draws one (shared/diff.ts): the
 * changed lines and three around each run of them, `null` between two runs. A binary file has no
 * lines and no counts, and its size in bytes (the size it had, for one deleted); a file past
 * DRAW_MAX has its counts and no lines.
 */
export type FileChange = Edit & { status: 'new' | 'deleted' | 'changed'; binary?: true; size?: number; large?: true }

/**
 * GET /changes: what the newest version changed, file by file, in git's order; or what the version
 * History's Changes asked for did (`?sha=`). While a turn runs, the newest is what it has written so
 * far instead, against the version it started from (`running`).
 */
export type Changes = {
  /** The version shown, as History lists it; while a turn runs, the one it started from. */
  sha: string
  at: string
  subject: string
  /** As History has it, which marks a restore. */
  kind: Snapshot['kind']
  running: boolean
  files: FileChange[]
  /** The files' counts, summed. */
  added: number
  removed: number
}

/** Past this many changed lines a file is counted and not drawn: bun.lock after a `template:` version. */
export const DRAW_MAX = 5000

/** What a version's changes never show: what the file tree never lists (SKIP), at any depth. */
const CHANGED = ['--', '.', ...[...SKIP].map((d) => `:(exclude,glob)**/${d}/**`)]

/** git, for a diff whose output is parsed: no colour, no rename detection, paths as they are. */
const DIFF = ['git', '-c', 'core.quotepath=off', 'diff-tree', '-r', '--no-renames', '--no-color']

/**
 * What a version changed: `sha`, one this project has had, or the newest. `running` says a turn is
 * running, which changes the newest only: an older version is what it was.
 */
export async function versionChanges(dir: string, running: boolean, sha?: string): Promise<Changes> {
  if (sha !== undefined && !(await hadVersion(dir, safeSha(sha)))) throw new HttpError(404, `no version "${sha}" in this project`)
  running &&= sha === undefined
  const log = await capture(['git', 'log', '-1', '--format=%h%x1f%cI%x1f%s%x1f%P', sha ?? 'HEAD'], dir).catch(() => '')
  const [short = '', at = '', subject = '', parents = ''] = log.replace(/\n$/, '').split('\x1f')
  // A repo with no commits: nothing to compare, and nothing running can be compared with it.
  if (!short) return { sha: short, at, subject, kind: 'other', running, files: [], added: 0, removed: 0 }
  // The first commit has no parent: against the empty tree, every file it holds is new.
  const before = running ? short : parents.split(' ')[0] || (await capture(['git', 'hash-object', '-t', 'tree', '/dev/null'], dir)).trim()
  const files = await changesBetween(dir, before, running ? await workTree(dir) : short)
  return {
    sha: short,
    at,
    subject,
    kind: kindOf(subject),
    running,
    files,
    added: files.reduce((n, f) => n + f.added, 0),
    removed: files.reduce((n, f) => n + f.removed, 0),
  }
}

/**
 * The files on disk now, untracked ones included, as a tree: what the running turn's commit will
 * hold, before it is made. Through an index of its own, so the project's is never touched — a
 * checkpoint relies on nothing being staged between two of them.
 */
async function workTree(dir: string): Promise<string> {
  const env = { ...process.env, GIT_INDEX_FILE: join(tmpdir(), `ab-changes-${crypto.randomUUID()}`) }
  try {
    await capture(['git', 'add', '-A', ...CHANGED], dir, env)
    return (await capture(['git', 'write-tree'], dir, env)).trim()
  } finally {
    await rm(env.GIT_INDEX_FILE, { force: true })
  }
}

/**
 * What changed from one tree to another, file by file. Two diffs of the same pair, read side by
 * side: `--raw --numstat -z` says how each file changed and by how many lines, and names it
 * without quoting; the patch holds the lines, one `diff --git` section per file in the same order.
 * So no path is ever parsed out of a patch's headers, where a space or a quote makes it ambiguous.
 */
async function changesBetween(dir: string, from: string, to: string): Promise<FileChange[]> {
  const [stat, patch] = await Promise.all([
    capture([...DIFF, '-z', '--raw', '--numstat', from, to, ...CHANGED], dir),
    capture([...DIFF, '-p', '-U3', from, to, ...CHANGED], dir),
  ])
  // The raw entries first, a header then a path each, then the counts, one entry a file.
  const fields = stat.split('\0')
  // ":<mode> <mode> <sha before> <sha after> <status>": the blob a binary file's size is read from.
  const raw: { status: string; path: string; blob: string }[] = []
  let i = 0
  for (; fields[i]?.startsWith(':'); i += 2) {
    const [, , before = '', after = '', status = ''] = fields[i]!.split(' ')
    raw.push({ status, path: fields[i + 1]!, blob: status === 'D' ? before : after })
  }
  const counts = fields.slice(i, i + raw.length).map((f) => f.split('\t'))
  const sections = patch.split(/^diff --git /m).slice(1)
  return Promise.all(raw.map(async ({ status, path, blob }, k) => {
    const [plus = '-', minus = '-'] = counts[k] ?? []
    const change = { path, status: status === 'A' ? 'new' : status === 'D' ? 'deleted' : 'changed' } as const
    // numstat's "-" for both: git's own binary test, a NUL in the first 8 KB, as GET /file's. Its
    // size instead of a diff: a model brought in by copy_file is listed as added, 2.4 MB.
    if (plus === '-') {
      const size = Number((await capture(['git', 'cat-file', '-s', blob], dir).catch(() => '')).trim())
      return { ...change, added: 0, removed: 0, lines: [], binary: true as const, ...(size > 0 && { size }) }
    }
    const added = Number(plus)
    const removed = Number(minus)
    if (added + removed > DRAW_MAX) return { ...change, added, removed, lines: [], large: true as const }
    return { ...change, added, removed, lines: hunks(sections[k] ?? '') }
  }))
}

/**
 * A file's section of a unified diff as Line[]: each line numbered in the file it is from — the
 * new one for a kept or an added line, the old one for a removed line — and `null` between two
 * hunks, as edit() in shared/diff.ts lays out a write's.
 */
function hunks(section: string): (Line | null)[] {
  const lines: (Line | null)[] = []
  let old = 0
  let now = 0
  let inside = false
  for (const l of section.split('\n')) {
    const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l)
    if (at) {
      if (inside) lines.push(null)
      inside = true
      old = Number(at[1])
      now = Number(at[2])
    } else if (!inside) continue
    else if (l[0] === '+') lines.push({ t: '+', n: now++, s: l.slice(1) })
    else if (l[0] === '-') lines.push({ t: '-', n: old++, s: l.slice(1) })
    else if (l[0] === ' ') {
      old++
      lines.push({ t: ' ', n: now++, s: l.slice(1) })
    }
    // Else "\ No newline at end of file", or the empty string after the last newline.
  }
  return lines
}

/**
 * Whether `sha` is a version this project has had: HEAD or one before it. A commit id from another
 * repo, or a dangling one, is not. capture() rather than run() for the one reason: a sha that is not
 * in the log is an ordinary 404, and run() inherits stderr, so every one of them would print a git
 * `fatal:` into the journal.
 */
async function hadVersion(dir: string, sha: string): Promise<boolean> {
  return capture(['git', 'merge-base', '--is-ancestor', sha, 'HEAD'], dir).then(
    () => true,
    () => false,
  )
}

export type RestoreMode = 'code' | 'code+chat'

/**
 * Put the project back to how it was at `sha`, as a new commit on top. True when that changed
 * anything: then the app on disk is not the app last photographed (the route takes the picture).
 *
 * Never `git reset --hard`: the snapshot you left is still in the log, still has its
 * picture, and is still one click away. Going back has to be as undoable as going
 * forward, or nobody can afford to use it.
 */
export async function restoreSnapshot(
  slug: string,
  sha: string,
  mode: RestoreMode,
): Promise<boolean> {
  const dir = await requireProject(slug)
  // Only somewhere this project has actually been: not something to check out.
  if (!(await hadVersion(dir, safeSha(sha)))) throw new HttpError(404, `no snapshot "${sha}" in "${slug}"`)

  const subject = await capture(['git', 'log', '-1', '--format=%s', sha], dir)
    .then((s) => s.trim())
    .catch(() => sha)

  /*
    Read aside, restore the whole tree, write back.

    Not `git checkout <sha> -- .`: that writes the paths present in <sha> and leaves
    behind everything added after it, so restoring past a turn that created a file keeps
    the file. read-tree --reset makes the work tree *equal* the tree, deletions included,
    without moving HEAD.

    project.json is held in both modes on purpose: it carries usd and turns, and the money
    really was spent. The tally is a fact about the world, not about the code.
  */
  const keep = mode === 'code' ? [META, CHAT] : [META]
  const held = await Promise.all(
    keep.map(async (p) => ({
      p,
      bytes: await Bun.file(join(dir, p))
        .arrayBuffer()
        .catch(() => null),
    })),
  )

  await run(['git', 'read-tree', '-u', '--reset', sha], dir)
  // Bun.write creates parents, which matters: restoring to the scaffold removes
  // .apps-builder/ entirely before these go back.
  for (const { p, bytes } of held) if (bytes) await Bun.write(join(dir, p), bytes)
  // The files are no longer what the last turn left, so the code pane stops colouring its changes.
  await rm(join(dir, TURN), { force: true })

  // Restoring to where you already are is not an event. checkpoint() would decline to
  // commit anyway; this also stops a code-only restore leaving a note about nothing.
  if (!(await capture(['git', 'status', '--porcelain', ...UNCOMMITTED], dir)).trim()) return false

  if (mode === 'code') await noteRestore(dir, sha, subject)

  await checkpoint(
    dir,
    `${COMMIT.restore}${subject} (${sha}, ${mode === 'code' ? 'code only' : 'code + chat'})`,
  )
  return true
}

/**
 * A code-only restore moves the files out from under the model: its context still claims
 * it wrote what is no longer on disk, and nothing makes it go and look. So it is told.
 *
 * As a user turn, not a system one — the client renders user and assistant messages only,
 * so a system note would steer the model while being invisible to the person who caused
 * it. It is also honestly what it is: an instruction the next turn has to obey.
 */
async function noteRestore(dir: string, sha: string, subject: string): Promise<void> {
  const path = join(dir, CHAT)
  const messages = await readJson<unknown[] | null>(path, null)
  // No conversation, nothing to fall out of step with it.
  if (!messages) return
  messages.push({
    role: 'user',
    content:
      `⟲ The project files were restored to "${subject}" (${sha}). Anything written after ` +
      `that point is no longer on disk — read the files before assuming what they contain.` +
      (await wentBack(dir)),
  })
  await writeJson(path, messages)
}

/**
 * The plan and the spec are files a restore rolls back too, and the model cannot read them
 * (sourcePath refuses .apps-builder/): it knows them from its own update_plan and save_spec calls,
 * the newest of which the restore may just have undone. Unsaid, the gate judged the next
 * update_plan against a plan the model did not remember, and could answer "a step just finished"
 * to a step it had finished before the restore (the harness review, 2026-09-26). So the note says
 * which went back, in one sentence, and nothing when neither did. Read once read-tree has run:
 * the work tree is the snapshot's, HEAD still the version left. Never throws: the files are
 * already rewritten, and the restore must still reach its commit.
 */
async function wentBack(dir: string): Promise<string> {
  const changed = await capture(['git', 'diff', '--name-only', 'HEAD', '--', PLAN_FILE, SPEC_FILE], dir)
    .then((s) => s.split('\n'))
    .catch((): string[] => [])
  const plan = changed.includes(PLAN_FILE)
  const spec = changed.includes(SPEC_FILE)
  // "(none, if you had not yet)": a restore to before the first update_plan leaves no plan at all.
  if (plan && spec)
    return ' The plan and the spec went back with them: both are as you had saved them by that point (none, if you had not yet), not as you saved them since.'
  if (plan || spec)
    return ` The ${plan ? 'plan' : 'spec'} went back with them: it is as you had saved it by that point (none, if you had not yet), not as you saved it since.`
  return ''
}

// ── the archive ─────────────────────────────────────────────────────────────

/**
 * The project to take elsewhere, as the bytes of `<slug>.tar.gz`: one folder named for it, holding
 * its files as of the newest commit and its .git with every commit — History, version by version.
 *
 * A clone, not the directory: HEAD is the last finished version, so what a running turn has
 * half-written is not in it, nor anything git leaves out — node_modules, dist, what the project's
 * .gitignore names (.env, *.db), the trace, the diffs, the looks' screenshots, the pod's spec (UNCOMMITTED). The pictures
 * live outside the project (project.ts, SHOTS). The conversation, the spec and the plan are
 * committed with each version, so they come along. A clone's checkout is clean by construction, and
 * its origin, a path on this machine, is dropped. 409 for a project with no commit to hand out.
 */
export async function archive(slug: string): Promise<ArrayBuffer> {
  const dir = await requireProject(slug)
  if (!(await headSha(dir))) throw new HttpError(409, `"${slug}" has no version to download yet`)
  // /tmp: an emptyDir on the cluster, whose root filesystem is read-only. An archive is a few MB.
  const tmp = await mkdtemp(join(tmpdir(), 'ab-archive-'))
  try {
    await capture(['git', 'clone', '-q', dir, slug], tmp)
    await capture(['git', 'remote', 'remove', 'origin'], join(tmp, slug))
    const tar = Bun.spawn(['tar', 'czf', '-', slug], { cwd: tmp, stdout: 'pipe', stderr: 'ignore' })
    const bytes = await new Response(tar.stdout).arrayBuffer()
    if ((await tar.exited) !== 0) throw new Error(`tar of "${slug}" exited non-zero`)
    return bytes
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

// ── edits outside the chat ──────────────────────────────────────────────────

/**
 * What changed in the project since the model last saw it, as a note for the start of a
 * turn — or null when nothing did. Never throws: a turn is worth more than its note.
 *
 * The model's context holds every file as it last wrote or read it, and it trusts that:
 * measured 2026-09-22, a turn rewrote Home.tsx from memory without reading it and silently
 * dropped a component added by hand in between. noteRestore() covers the code-only restore;
 * this covers everything else — a save from the code pane, an edit in code-server, a script.
 *
 * "Last saw" is the newest turn, scaffold, restore or design commit: after any of those the files
 * and the conversation agree (a code-only restore has already left its own note, and a design
 * commit's is the ◆ note after the approval). Anything since —
 * `edit:` commits, and uncommitted changes, which are committed here first so they are both
 * diffable and undoable like any other edit — is what the model does not know about.
 *
 * An edit made on disk *while* a turn runs is split out of that turn's commit into one of
 * its own, after it (see chat() in agent.ts), so it is noted here at the next turn.
 */
export async function noteOutsideEdits(dir: string): Promise<string | null> {
  try {
    // Not .apps-builder, in the check or the commit: a settings change is not an edit the
    // model needs telling about. Committing it here put one `edit: outside the chat` in
    // History per settings change, or folded it into a hand edit's. The next turn's own
    // commit takes it (see chat() in agent.ts) — unless a save from the code pane or a
    // restore, both of which commit everything, comes first.
    if ((await capture(['git', 'status', '--porcelain', ...SOURCE], dir)).trim()) {
      await checkpoint(dir, `${COMMIT.edit}outside the chat`, (p) => !isMeta(p))
    }
    // A design commit too: code applied the design the person approved, and the next turn's ◆
    // note says so (design.ts) — "changed outside this chat" would send the model to read it.
    const anchor = (
      await capture(
        ['git', 'log', '-1', '--format=%H', '-E', `--grep=^(${COMMIT.turn}[0-9]|${COMMIT.restore}|${COMMIT.scaffold}$|${COMMIT.design})`],
        dir,
      )
    ).trim()
    if (!anchor) return null
    // Not the lockfile: the model can install nothing, and a move to the template's dependencies
    // (followTemplate in previews.ts) would make every such note "too long, read the files".
    const noted = [...SOURCE, ':(exclude)bun.lock']
    const names = (await capture(['git', 'diff', '--name-status', anchor, 'HEAD', ...noted], dir)).trim()
    if (!names) return null
    const diff = await capture(['git', 'diff', '--no-color', '-U2', anchor, 'HEAD', ...noted], dir)
    return (
      `✎ These files were changed outside this chat since your last turn — by hand in the code ` +
      `pane or by another editor. Your memory of them is out of date; read a file before ` +
      `rewriting it, and keep these changes unless asked to undo them.\n${names}\n\n` +
      (diff.length <= NOTE_DIFF_MAX ? diff.trim() : '(the diff is too long to include — read the files)')
    )
  } catch (e) {
    console.error(`[outside edits ${dir}]`, e)
    return null
  }
}

/** ~1k tokens. A bigger diff is a rewrite, and the files say it better than a patch. */
const NOTE_DIFF_MAX = 4000

/**
 * Everything but writeJson's temporaries, which live between a write and its rename — a
 * status that listed one handed `git add` a path gone by then: exit 128, and a turn's whole
 * commit lost (43 of 200 checkpoints racing a loop of settings saves); a plain `add -A`
 * committed it — and the trace, which a restore must not rewind (trace.ts), and the pod's
 * spec, rewritten at every start (pod.ts). Nor the diffs, for the trace's reason: a code-only
 * restore keeps the chat, and its rows would lose what they changed. Nor the looks' screenshots
 * (looks.ts), for the same reason, and because a look adds nothing to the project's history.
 * Nor TURN, the newest turn's alone, which a restore empties.
 */
const UNCOMMITTED = [
  '--',
  '.',
  `:(exclude)${META_DIR}/*.tmp`,
  `:(exclude)${TRACE}`,
  `:(exclude)${POD_YAML}`,
  `:(exclude)${DIFFS}`,
  `:(exclude)${LOOKS}`,
  `:(exclude)${TURN}`,
]

/**
 * Author checkpoints as the tool. The host user's gitconfig may say anything or nothing,
 * and a missing user.email is a hard failure in git, not a warning.
 */
const GIT_ID = ['-c', 'user.name=apps-builder', '-c', 'user.email=apps-builder@localhost']

/**
 * Commit everything in a project, or do nothing if nothing changed. Returns the short
 * SHA, or null when there was nothing to commit or git failed.
 *
 * `only` narrows it to the changed paths it accepts — how a turn commits just the files
 * it wrote, leaving anything else that changed meanwhile for a commit of its own.
 *
 * Never throws. A checkpoint is worth less than the work it is checkpointing, so a git
 * problem must not take down the turn that produced the files.
 */
export async function checkpoint(
  dir: string,
  message: string,
  only?: (path: string) => boolean,
): Promise<string | null> {
  try {
    // -z and every untracked file by name: the paths are matched one by one against
    // `only`, so a new directory must not arrive as the single entry "src/pages/".
    const status = await capture(['git', 'status', '--porcelain', '-z', '--untracked-files=all', ...UNCOMMITTED], dir)
    if (!status) return null
    if (only) {
      // "XY path" per entry. Nothing is ever staged between checkpoints, so there are no
      // rename entries and their trailing old-path field to trip over.
      const paths = status.split('\0').filter(Boolean).map((e) => e.slice(3)).filter(only)
      if (!paths.length) return null
      // Literal: a model-chosen name like src/[id].tsx is a filename here, not a glob.
      await run(['git', '--literal-pathspecs', 'add', '-A', '--', ...paths], dir)
    } else await run(['git', 'add', '-A', ...UNCOMMITTED], dir)
    await run(['git', ...GIT_ID, 'commit', '-q', '-m', message], dir)
    return (await capture(['git', 'rev-parse', '--short', 'HEAD'], dir)).trim()
  } catch (e) {
    console.error(`[checkpoint ${dir}]`, e)
    return null
  }
}

async function capture(cmd: string[], cwd: string, env?: Record<string, string | undefined>): Promise<string> {
  const proc = Bun.spawn(cmd, { cwd, env, stdout: 'pipe', stderr: 'ignore' })
  const out = await new Response(proc.stdout).text()
  if ((await proc.exited) !== 0) throw new Error(`${cmd.join(' ')} exited non-zero`)
  return out
}

export async function run(cmd: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'inherit', stderr: 'inherit' })
  const code = await proc.exited
  if (code !== 0) throw new Error(`${cmd.join(' ')} exited ${code}`)
}
