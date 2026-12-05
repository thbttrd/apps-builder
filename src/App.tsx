import { useCallback, useEffect, useRef, useState } from 'react'
import About from './About'
import Projects from './Projects'
import Start from './Start'
import Trash from './Trash'
import Workspace from './Workspace'
import { api, json, type Credit, type Folder, type Project, type Trashed, type VersionInfo } from './api'
import { forget, onSettled, send } from './chatStore'

/**
 * Screens, not panes. The project list is where you land; opening a project
 * replaces it, so the workspace gets the whole window — a permanent sidebar listing the
 * projects you are not working on costs the preview its width on every viewport.
 *
 * Create goes by way of the start page, which asks what to build: the project is made from
 * that prompt, and the workspace opens on it already sent.
 *
 * The trash is one more, opened from the projects screen's link while it holds something.
 *
 * About is one more on the same terms rather than the app's first modal. Its data is
 * fetched here because the header's version chip needs the number anyway, so opening the
 * screen costs nothing and a failed fetch is still reportable on the screen itself.
 *
 * The credit left on OpenRouter is read here too, for every screen that shows it.
 */
export default function App() {
  const [projects, setProjects] = useState<Project[]>([])
  /** What the trash holds, asked for with the listing: the dashboard's link counts it. */
  const [trashed, setTrashed] = useState<Trashed[]>([])
  /** The trash screen, and what its last Put back did ('' for nothing yet); null when shut. */
  const [trash, setTrash] = useState<{ note: string } | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  /** The start page, with the name typed on the projects screen ('' for none) and the folder open there; null when shut. */
  const [start, setStart] = useState<{ name: string; folder: string | null } | null>(null)
  /** The folder open on the projects screen, kept here so a project opened from it comes back to it. */
  const [folder, setFolder] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [about, setAbout] = useState(false)
  const [version, setVersion] = useState<VersionInfo | null>(null)
  const [versionError, setVersionError] = useState<string | null>(null)
  /** The credit left on OpenRouter; null until it is read, and when the read fails. */
  const [credit, setCredit] = useState<Credit | null>(null)

  /**
   * The listing is asked for after every action, at every turn's end, and after each write of a
   * first build, so two can be in flight: only the newest asked may land. An older one answered
   * after it put back what was no longer so — built: false while the first build slid in.
   */
  const asked = useRef(0)
  const refresh = useCallback(() => {
    const n = ++asked.current
    // The trash's failure is not the listing's: a link that keeps its last count beats a blank dashboard.
    return Promise.all([api<Project[]>('/api/projects'), api<Trashed[]>('/api/trash').catch(() => null)])
      .then(([ps, ts]) => {
        if (n === asked.current) {
          setProjects(ps)
          if (ts) setTrashed(ts)
        }
      })
      .catch((e: Error) => {
        if (n === asked.current) setError(e.message)
      })
  }, [])
  /**
   * Read when a screen opens, when a turn ends, and every minute while the tab is visible. The
   * server asks OpenRouter at most once a minute, whose ledger books a turn 80 to 125 s late
   * anyway: the figure trails the spend counter, on purpose (#109). The newest ask lands, as above.
   */
  const creditAsked = useRef(0)
  const readCredit = useCallback(() => {
    const n = ++creditAsked.current
    const land = (c: Credit | null) => {
      if (n === creditAsked.current) setCredit(c)
    }
    api<Credit>('/api/credit').then(land, () => land(null))
  }, [])
  useEffect(() => {
    const visible = () => {
      if (document.visibilityState === 'visible') readCredit()
    }
    const every = setInterval(visible, 60_000)
    document.addEventListener('visibilitychange', visible)
    return () => {
      clearInterval(every)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [readCredit])

  // Every turn's end, sent from here or only watched: the workspace learns of the first build
  // from the listing (see onSettled), and the credit is read again.
  useEffect(
    () =>
      onSettled(() => {
        void refresh()
        readCredit()
      }),
    [refresh, readCredit],
  )

  useEffect(() => {
    // The preview cookie must exist before any iframe loads, or every one of them 401s
    // at Traefik. This origin is behind SSO, so reaching it is the authorisation.
    api('/api/session', { method: 'POST' })
      .catch((e: Error) => setError(e.message))
      .then(refresh)
  }, [refresh])

  // Separate from the session bootstrap above: nothing else waits on it, and a version
  // this cannot read must not take the project listing down with it.
  useEffect(() => {
    api<VersionInfo>('/api/version')
      .then(setVersion)
      .catch((e: Error) => setVersionError(e.message))
  }, [])

  async function act<T>(fn: () => Promise<T>): Promise<T | undefined> {
    setBusy(true)
    setError(null)
    try {
      return await fn()
    } catch (e) {
      setError((e as Error).message)
      return undefined
    } finally {
      setBusy(false)
      void refresh()
    }
  }

  // A selected slug the listing does not have means the project is gone — deleted in
  // another tab, or the listing has not arrived yet. Either way, the list is what to show.
  const current = projects.find((p) => p.slug === selected)

  // The screen on show: opening one reads the credit again.
  const screen = about ? 'about' : start ? 'start' : trash ? 'trash' : current ? `project ${current.slug}` : 'projects'
  useEffect(readCredit, [readCredit, screen])

  if (about) {
    return <About info={version} error={versionError} onBack={() => setAbout(false)} />
  }

  if (start) {
    return (
      <Start
        name={start.name}
        credit={credit}
        busy={busy}
        error={error}
        onBack={() => {
          setStart(null)
          setError(null)
        }}
        onStart={(prompt, settings) =>
          void act(() =>
            // Both, and the server lets a typed name win: the prompt names the project only when
            // nobody did. The settings are More's on the start page, which the project is made
            // with, so its first turn already runs on them.
            json<Project>('/api/projects', 'POST', {
              ...(start.name ? { name: start.name, prompt } : { prompt }),
              ...(Object.keys(settings).length ? { settings } : {}),
              // Made in the folder that was open, so the next iteration of an idea lands beside the others.
              ...(start.folder ? { folder: start.folder } : {}),
            }).then((p) => {
              // Seed the listing in the same tick as the selection: refresh() lands a
              // render later, and a slug the listing has never heard of bounces straight
              // back to the projects screen.
              setProjects((ps) => (ps.some((x) => x.slug === p.slug) ? ps : [p, ...ps]))
              setSelected(p.slug)
              setStart(null)
              // From here, not from the chat: the store is per slug and outlives the
              // component, and a send before the chat's load() is safe — load() sees the
              // turn busy and leaves it alone. Its end refreshes the listing (onSettled above).
              void send(p.slug, prompt)
              return p
            }),
          )
        }
      />
    )
  }

  if (trash) {
    return (
      <Trash
        items={trashed}
        busy={busy}
        error={error}
        note={trash.note}
        onBack={() => {
          setTrash(null)
          setError(null)
        }}
        onPutBack={(t) =>
          void act(async () => {
            const p = await api<Project>(`/api/trash/${t.id}/put-back`, { method: 'POST' })
            // Said, as the spec asks, when the name had been taken meanwhile: the card is not where the
            // person will look for it.
            setTrash({
              note: p.slug === t.slug ? `“${t.slug}” is back on the dashboard.` : `“${t.slug}” is back on the dashboard as “${p.slug}”: its name had been taken meanwhile.`,
            })
          })
        }
        onDeleteNow={(t) => {
          if (!confirm(`Delete “${t.slug}” for good? Its files, its history and its app's data go, and nothing brings them back.`)) return
          void act(() => api(`/api/trash/${t.id}`, { method: 'DELETE' }))
        }}
      />
    )
  }

  if (!current) {
    return (
      <Projects
        projects={projects}
        busy={busy}
        error={error}
        version={version?.version ?? null}
        credit={credit}
        onAbout={() => setAbout(true)}
        onOpen={setSelected}
        onNew={(name) => {
          setError(null)
          setStart({ name, folder })
        }}
        onDelete={(slug) => {
          // No confirm: it goes to the trash, from which it can be put back for 30 days. Only the
          // trash's Delete now, which cannot be undone, asks.
          forget(slug)
          // api(), not fetch(): fetch resolves for a 404 or a 500, so act()'s catch never
          // ran and a failed delete cleared the error banner and reported success — while
          // forget() had already thrown that project's chat state away.
          void act(() => api(`/api/projects/${slug}/trash`, { method: 'POST' }))
        }}
        trashed={trashed.length}
        onTrash={() => {
          setError(null)
          setTrash({ note: '' })
        }}
        folder={folder}
        onFolder={setFolder}
        onMove={(slug, id) => void act(() => json(`/api/projects/${slug}/folder`, 'PUT', { folder: id }))}
        // Not act(): a refusal is the dialog's to say, in place, and the dialog stays open on it.
        onNewFolder={(slug, name) => json('/api/folders', 'POST', { project: slug, name }).finally(refresh)}
        onRenameFolder={(id, name) => json(`/api/folders/${id}`, 'PATCH', { name }).finally(refresh)}
        onUngroup={(id) => void act(() => api(`/api/folders/${id}`, { method: 'DELETE' }))}
        // What New folder… then Move to folder do, in one gesture: the routes and rules of the menu's.
        onGroup={(dragged, target, name) =>
          act(async () => {
            const made = await json<Folder>('/api/folders', 'POST', { project: target, name })
            await json(`/api/projects/${dragged}/folder`, 'PUT', { folder: made.id })
            return made
          })
        }
      />
    )
  }

  return (
    <Workspace
      project={current}
      credit={credit}
      busy={busy}
      error={error}
      onBack={() => setSelected(null)}
      onChange={(nextSlug) => {
        // Only when it really moved. A rename whose name re-slugifies to the same slug
        // returns that slug, and <Chat key={slug}> does not remount — so forgetting it
        // would blank a live conversation that nothing can bring back.
        if (nextSlug && nextSlug !== current.slug) {
          // The directory moved, so the history now lives under the new slug — and the
          // listing is patched alongside the selection for the same reason as create.
          forget(current.slug)
          setProjects((ps) =>
            ps.map((p) => (p.slug === current.slug ? { ...p, slug: nextSlug } : p)),
          )
          setSelected(nextSlug)
        }
        void refresh()
      }}
      onStart={() => void act(() => api(`/api/projects/${current.slug}/start`, { method: 'POST' }))}
      onStop={() => void act(() => api(`/api/projects/${current.slug}/stop`, { method: 'POST' }))}
    />
  )
}
