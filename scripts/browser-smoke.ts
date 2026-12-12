/**
 * Loads the UI in real Chromium and clicks a project, asserting no console error.
 *
 * This exists because a white-page crash shipped once: a concise-body useEffect
 * returned scrollIntoView()'s Promise, React called it as cleanup, and the tree
 * unmounted. tsc was clean, every API check was green, and nothing else could see it.
 *
 * Skips only when this box has no chromium at all. A chromium that exists and then fails to
 * launch is a FAILURE — that is the shape that skipped silently for a fortnight while the one
 * guard against a white page never ran (see the libcups trap in the private design log). Leave a
 * sentence saying otherwise and the next reader re-authorises the skip.
 */
import { mkdir, rm, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import { type Browser, chromium } from 'playwright-core'
import { chromePath } from '../server/shots'
import { GO_ON } from '../shared/build'
import { planCard } from '../server/build'

/** A dozen earlier exchanges, as GET /chat returns them: a history taller than the chat. */
const EARLIER = `Array.from({ length: 12 }, (_, i) => [
  { role: 'user', content: 'earlier ' + i },
  { role: 'assistant', content: 'an earlier reply,\\nover\\nfour lines\\nof it' },
]).flat()`

/**
 * Installed before the project opens, because that is when the chat reads GET /chat. The
 * check server runs without a key, so GET /chat is told one is set, or the composer stays
 * disabled, and answers the real history under EARLIER, so the chat has room to scroll;
 * POST /chat answers from a stream that the smoke feeds through `window.__say`, one SSE
 * frame per event, and ends with `window.__end`; what it was sent is `window.__sent`. POST /restore is answered here, as if it
 * worked, and GET /chat adds `window.__later` to the history, so the smoke can play a
 * code+chat restore without moving the project. OpenRouter's catalog is answered here too,
 * with the house model and every model a project is set to — the settings checks set one —
 * so More › Settings draws its knobs without the network, and
 * without the origin header, which setExtraHTTPHeaders would otherwise send there, where the
 * preflight it causes is refused. Everything else goes to the server.
 */
const STUB = `(() => {
  const real = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    if (url.endsWith('/restore')) return new Response('{}', { headers: { 'content-type': 'application/json' } })
    if (url.startsWith('https://openrouter.ai/')) {
      const set = (await (await real('/api/projects')).json()).map((p) => p.model)
      const data = [...new Set([window.__house, ...set])].filter(Boolean).map((id) => ({ id, context_length: 131072, pricing: { prompt: '0', completion: '0' }, architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['tools', 'temperature'], default_parameters: { temperature: 1 } }))
      return new Response(JSON.stringify({ data }), { headers: { 'content-type': 'application/json' } })
    }
    if (!url.endsWith('/chat')) return real(input, init)
    if ((init?.method ?? 'GET') === 'POST') {
      window.__sent = JSON.parse(init.body)
      const encoder = new TextEncoder()
      const stream = new ReadableStream({
        start: (c) => {
          window.__say = (e) => c.enqueue(encoder.encode('data: ' + JSON.stringify(e) + '\\n\\n'))
          window.__end = () => c.close()
        },
      })
      return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
    }
    const r = await real(input, init)
    const d = await r.json()
    window.__house = d.defaultModel
    const messages = [...${EARLIER}, ...d.messages, ...(window.__later ?? [])]
    return new Response(JSON.stringify({ ...d, configured: true, messages }), { status: r.status, headers: { 'content-type': 'application/json' } })
  }
})()`

/**
 * What the restored history has where the stubbed turn was, which chat.json never got. A ✎
 * note first, as the stubbed turn had, so each of its rows lands where one of that turn's
 * was: without it, this reply took the place of the stubbed message, which has no panel to
 * hand on, and rows keyed by index passed.
 */
const LATER = [
  { role: 'user', content: '✎ These files were changed outside the chat:\nM\tsrc/Home.tsx' },
  { role: 'user', content: 'a later turn' },
  { role: 'assistant', content: [{ type: 'reasoning', text: 'Later reasoning.' }, { type: 'text', text: 'Later.' }] },
]

/**
 * For after a reload, in place of STUB: a turn is running that this tab did not start. GET
 * /chat answers the real history under EARLIER, and says the turn is running, until
 * `window.__finish()`. The watcher's next poll then finds it done, one exchange longer.
 */
const WATCH = `(() => {
  const real = window.fetch.bind(window)
  let done = false
  window.__finish = () => { done = true }
  window.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.endsWith('/chat') || (init?.method ?? 'GET') !== 'GET') return real(input, init)
    const d = await (await real(input, init)).json()
    const earlier = ${EARLIER}
    const turn = done ? [{ role: 'user', content: 'the watched turn' }, { role: 'assistant', content: 'Watched reply.' }] : []
    const messages = [...earlier, ...d.messages, ...turn]
    return new Response(JSON.stringify({ ...d, configured: true, running: !done, messages }), { headers: { 'content-type': 'application/json' } })
  }
})()`

/**
 * For the describer's checks, after a reload, in place of STUB: OpenRouter's catalog with the house model
 * as it is, text only (GLM-5.3), the house describer, which can see, a model that can see and is cheaper
 * than the describer — the one Settings proposed when it proposed by price (2026-09-26) — and a model
 * that cannot see. The house's two come from /api/house, so a new house default needs no edit here.
 */
const SIGHTED = `(() => {
  const real = window.fetch.bind(window)
  const entry = (id, prompt, image) => ({ id, context_length: 131072, pricing: { prompt, completion: prompt }, architecture: { input_modalities: image ? ['text', 'image'] : ['text'] }, supported_parameters: ['tools', 'temperature'], default_parameters: { temperature: 1 } })
  window.fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    if (!url.startsWith('https://openrouter.ai/')) return real(input, init)
    const h = await (await real('/api/house')).json()
    const data = [entry(h.defaultModel, '0.0000006', false), entry(h.defaultLookModel, '0.0000001', true), entry('check/cheapest-that-sees', '0.00000001', true), entry('check/text-only', '0.0000002', false)]
    return new Response(JSON.stringify({ data }), { headers: { 'content-type': 'application/json' } })
  }
})()`

/** A button's accessible name, near enough: its text without the parts hidden from it. */
const NAMED = `((b) => { const c = b.cloneNode(true); c.querySelectorAll('[aria-hidden]').forEach((n) => n.remove()); return c.textContent.trim() })`
/** What a button shows: its text without the screen-reader-only parts. */
const SEEN = `((b) => { const c = b.cloneNode(true); c.querySelectorAll('.sr-only').forEach((n) => n.remove()); return c.textContent.trim() })`

/** check-preview's: prints the sentence, and counts it when it fails. */
type Check = (ok: boolean, what: string) => void

/**
 * The smoke, asserting as it goes: each check is made where what it checks is read. At its
 * end, that no page error, console error or failed read happened anywhere in it. `projects` is
 * the server's projects directory: the first build's checks write a project's files there, as
 * a turn would.
 */
export async function smoke(url: string, check: Check, headers: Record<string, string>, projects: string): Promise<void> {
  const chrome = chromePath()
  if (!chrome || !(await Bun.file(chrome).exists())) {
    console.log('  skip  browser smoke — no chromium in ~/.cache/ms-playwright')
    return
  }
  // --disable-dev-shm-usage, as Playwright's own launches pass it: the container's /dev/shm
  // is 62.5 MiB, the watched-turn reload below takes this Chrome to about 55 MB of it, and
  // with any other Chrome running beside it the renderer ran out and died (3 runs in 3).
  let browser: Browser
  try {
    browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] })
  } catch (e) {
    // A failure, not a skip: the binary exists, so this box is meant to have browser
    // coverage and does not. Returning ok here is how the libcups-broken build printed
    // `skip` every run for a fortnight while nothing was ever checked.
    check(false, `browser: chromium launches (${(e as Error).message.split('\n')[0]})`)
    return
  }
  const errors: string[] = []
  try {
    await run(browser, url, check, headers, projects, errors)
  } catch (e) {
    errors.push((e as Error).message.split('\n')[0]!)
  } finally {
    await browser.close()
  }
  check(errors.length === 0, `browser: load + click a project, no console error${errors.length ? ` (${errors[0]})` : ''}`)
}

async function run(browser: Browser, url: string, check: Check, headers: Record<string, string>, projects: string, errors: string[]): Promise<void> {
  // 800x600: what headless Chrome gave the page when this was written against CDP, and what
  // every measurement below was taken at. Playwright's own default is 1280x720.
  const ctx = await browser.newContext({ viewport: { width: 800, height: 600 } })
  // The origin header on this origin only, never browser-wide (the design log, *extraHTTPHeaders*).
  await ctx.route(`${new URL(url).origin}/**`, (r) => r.continue({ headers: { ...r.request().headers(), ...headers } }))
  // GET /api/credit, answered with `credit`, as STUB answers /chat. Here rather than in STUB: App reads
  // it as the page loads, before STUB is in, and the check server, which has no key, would say unknown.
  // Registered after the route above, so it is the one that answers. Each screen that opens reads it again.
  let credit: unknown = { left: 12.34, of: 'account', at: new Date().toISOString() }
  await ctx.route(`${new URL(url).origin}/api/credit`, (r) => r.fulfill({ json: credit }))
  /** The credit in the projects header, beside the version, and in the workspace bar, after the spend. */
  const headerCredit = `document.querySelector('header button[title^="version"] + span[title^="OpenRouter"]')`
  const barCredit = `document.querySelector('header span[title$="turns"] + span[title^="OpenRouter"]')`
  const page = await ctx.newPage()
  page.on('pageerror', (e) => errors.push(e.message.split('\n')[0]!))
  // console.error calls, as the page makes them. Not Chrome's own lines about a resource that
  // failed to load, which the CDP version of this never listened for.
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) errors.push(m.text().split('\n')[0]!)
  })

  /**
   * An expression's value in the page, as a string, the way the checks compare it. One that
   * throws is an error of the smoke's: that is how a selector that stopped matching fails it,
   * rather than passing it and failing one line later under another check's name.
   */
  const read = (expression: string) =>
    page.evaluate(expression).then(
      (v) => (v === undefined || v === null ? '' : String(v)),
      (e: Error) => {
        errors.push(e.message.split('\n')[0]!)
        return ''
      },
    )
  /** Up to `ms` for an expression to come true, so a busy machine is waited for, not failed. */
  const until = async (expression: string, ms = 2000) => {
    for (const end = Date.now() + ms; Date.now() < end && (await read(expression)) !== 'true'; ) await Bun.sleep(50)
  }
  /**
   * Two frames: what is measured after a render has to wait for the browser's own work on it —
   * ResizeObservers, which mask the tail box and keep a panel pinned, run once per frame.
   */
  const frames = () => read('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))')
  /** A tap at the middle of an element, through the browser's input rather than click(). */
  const tap = async (element: string) => {
    const [x, y] = JSON.parse((await read(`JSON.stringify(((r) => [r.left + r.width / 2, r.top + r.height / 2])(${element}.getBoundingClientRect()))`)) || '[0, 0]') as [number, number]
    await page.mouse.click(x, y)
  }

  // A project of the smoke's own for the trash's checks, made on disk as the first build's checks write
  // theirs: the one the rest of the smoke opens keeps its running preview, which Delete would stop. Edited
  // in 2020, so its card is the last, and the first, which the smoke opens, is still that one. A move keeps
  // a directory's mtime, so the trash and back leave it last.
  const binned = join(projects, 'trash-smoke')
  await mkdir(binned, { recursive: true })
  await Bun.write(join(binned, 'package.json'), '{}')
  Bun.spawnSync(['git', 'init', '-q'], { cwd: binned })
  await utimes(binned, new Date('2020-01-01'), new Date('2020-01-01'))
  // Three more for the drag's checks, named alike so the folder two of them make has a name to find,
  // and dated before trash-smoke, so the checks before theirs see the dashboard's first row as it was.
  for (const [i, day] of [[1, '2019-01-03'], [2, '2019-01-02'], [3, '2019-01-01']] as const) {
    const dir = join(projects, `drag-me-${i}`)
    await mkdir(dir, { recursive: true })
    await Bun.write(join(dir, 'package.json'), '{}')
    Bun.spawnSync(['git', 'init', '-q'], { cwd: dir })
    await utimes(dir, new Date(day), new Date(day))
  }

  await page.goto(url)
  await read(STUB)

  // The projects screen's one field searches and creates, so a name that is taken must not
  // be creatable, and must say why where a screen reader hears it; so must one that makes no
  // slug. Typed through the native setter: React only hears an input event for a value it
  // did not set itself.
  const field = `document.querySelector('input[type="search"]')`
  await until(`!!${field} && !!document.querySelector('li button[aria-label^="open "]')`, 10_000)

  // The credit left on OpenRouter, beside the version, saying what it is when pointed at.
  await until(`!!${headerCredit}`)
  const headed = await read(`JSON.stringify([${headerCredit}?.textContent, ${headerCredit}?.title.startsWith('OpenRouter credit left, as of ')])`)
  check(headed === '["$12.34 left",true]', `browser: the projects header says $12.34 left beside the version (${headed})`)
  const type = (text: string) =>
    read(`((i) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(text)}); i.dispatchEvent(new Event('input', { bubbles: true })) })(${field})`)
  const hint = `((h) => [h.getAttribute('role'), h.textContent])(document.getElementById(${field}.getAttribute('aria-describedby')))`
  /** The hint's text, or '' while there is none. */
  const hinted = `(document.getElementById(${field}.getAttribute('aria-describedby') ?? '')?.textContent ?? '')`
  const refused = `JSON.stringify([${field}.form.querySelector('button').getAttribute('aria-disabled'), ...${hint}])`
  await type(' Renamed App ')
  await until(`${hinted} !== ''`)
  const taken = await read(refused)
  check(
    taken === JSON.stringify(['true', 'status', '“renamed-app” already exists.']),
    `browser: " Renamed App " is taken: Create is off and a status says so (${taken})`,
  )
  await type('!!!')
  await until(`${hinted} !== '' && !${hinted}.includes('already exists')`)
  const nameless = await read(refused)
  check(
    nameless === JSON.stringify(['true', 'status', 'A name needs a letter or a digit (a–z, 0–9).']),
    `browser: and "!!!" makes no name: Create is off and a status says so too (${nameless})`,
  )
  await type('')
  await until(`!${field}.hasAttribute('aria-describedby')`)

  // Every card's commands (Menu.tsx): a ⋯ beside its name, seen with the pointer away from every
  // card — the × it replaced showed at md and up, which 800 px is, only under the pointer — opening
  // on Download, Move to folder… (in no folder, so no Remove) and Delete inside the window, its first
  // item focused. Escape shuts it onto the ⋯.
  await page.mouse.move(1, 1)
  const menuButtons = `[...document.querySelectorAll('li button[aria-haspopup="menu"]')]`
  const seen = `((b) => { const r = b.getBoundingClientRect(), s = getComputedStyle(b); return r.width >= 24 && r.height >= 24 && s.visibility === 'visible' && Number(s.opacity) >= 0.5 })`
  const everyCard = await read(
    `JSON.stringify([document.querySelectorAll('li button[aria-label^="open "]').length, ${menuButtons}.filter(${seen}).length, ${menuButtons}[0]?.getAttribute('aria-label')])`,
  )
  const [cardCount, seenCount] = JSON.parse(everyCard || '[0, -1]') as [number, number]
  check(cardCount > 0 && seenCount === cardCount, `browser: every card has a menu button, visible without the pointer over it (${everyCard})`)
  await tap(`${menuButtons}[0]`)
  await until(`!!document.querySelector('[role="menu"]')`)
  const menuOpened = await read(
    `JSON.stringify(((m) => { const r = m.getBoundingClientRect(); return [[...m.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent.trim()), r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, document.activeElement === m.querySelector('[role="menuitem"]')] })(document.querySelector('[role="menu"]')))`,
  )
  check(
    menuOpened === JSON.stringify([['Download', 'Move to folder…', 'Delete'], true, true]),
    `browser: and it opens on Download, Move to folder… and Delete, inside the window, focus on the first (${menuOpened})`,
  )
  await page.keyboard.press('Escape')
  await until(`!document.querySelector('[role="menu"]')`)
  const menuShut = await read(`JSON.stringify([!!document.querySelector('[role="menu"]'), document.activeElement === ${menuButtons}[0]])`)
  check(menuShut === '[false,true]', `browser: Escape closes the menu onto its button (${menuShut})`)

  // The trash (server/trash.ts, Trash.tsx): Delete in a card's menu asks nothing — a dialog would be
  // counted here, and dismissed — the card goes and a Trash link says 1; the trash lists it, and Put back
  // brings the card back and takes the link away. trash-smoke stays for the folders' checks below.
  const dialogs: string[] = []
  const onDialog = (d: { message: () => string; dismiss: () => Promise<void> }) => {
    dialogs.push(d.message())
    void d.dismiss()
  }
  page.on('dialog', onDialog)
  const binnedMenu = `document.querySelector('button[aria-label="commands for trash-smoke"]')`
  const trashLink = `document.querySelector('button[aria-label^="trash, "]')`
  await tap(binnedMenu)
  await until(`!!document.querySelector('[role="menu"]')`)
  await read(`[...document.querySelectorAll('[role="menuitem"]')].find((i) => i.textContent.trim() === 'Delete').click()`)
  await until(`!${binnedMenu} && !!${trashLink}`, 5000)
  const binnedNow = await read(`JSON.stringify([!!${binnedMenu}, ${trashLink}?.getAttribute('aria-label'), ${trashLink} && ${SEEN}(${trashLink})])`)
  check(
    dialogs.length === 0 && binnedNow === JSON.stringify([false, 'trash, 1 project', 'Trash1']),
    `browser: Delete in a card's menu takes the card off the dashboard without a confirm, and a Trash link says 1 (${binnedNow}${dialogs.length ? `, asked "${dialogs[0]}"` : ''})`,
  )
  await read(`${trashLink}.click()`)
  const putBackButton = `document.querySelector('button[aria-label="put back trash-smoke"]')`
  await until(`!!${putBackButton}`)
  const trashRow = await read(`${putBackButton}.closest('li').querySelector('.text-xs').textContent`)
  await read(`${putBackButton}.click()`)
  await until(`document.querySelector('[role="status"]').textContent !== ''`, 5000)
  const putBackSaid = await read(`document.querySelector('[role="status"]').textContent`)
  await read(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '‹ Projects').click()`)
  await until(`!!${binnedMenu}`)
  const cardBack = await read(`JSON.stringify([!!${binnedMenu}, !!${trashLink}])`)
  check(
    trashRow === 'Deleted just now · 30 days left' && putBackSaid === '“trash-smoke” is back on the dashboard.' && cardBack === '[true,false]',
    `browser: Put back returns the card and the Trash link is gone (${JSON.stringify(trashRow)}, ${JSON.stringify(putBackSaid)}, ${cardBack})`,
  )
  page.off('dialog', onDialog)

  // Folders (folders.ts, FolderTile.tsx): trash-smoke filed by Move to folder › New folder, its card
  // replaced by a tile that opens on it; a project created there is made in it; a search finds a project
  // in a folder as a card saying so; Remove from folder on each card brings them back and the emptied
  // folder goes. Then the two projects are deleted from their cards, and for good from the trash.
  const button = (text: string) => `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(text)})`
  const pick = async (menu: string, item: string) => {
    await tap(menu)
    await until(`!!document.querySelector('[role="menu"]')`)
    await read(`[...document.querySelectorAll('[role="menuitem"]')].find((i) => i.textContent.trim() === ${JSON.stringify(item)}).click()`)
  }
  const tile = `document.querySelector('button[aria-label="open folder Smoke folder"]')`
  const folderHeading = `document.querySelector('h2').textContent`
  await pick(binnedMenu, 'Move to folder…')
  await page.locator('dialog[open] input[aria-label="folder name"]').fill('Smoke folder')
  // The dialog's Create: the page has one too, the field's, which opens the start page.
  await page.locator('dialog[open]').getByRole('button', { name: 'Create', exact: true }).click()
  await until(`!document.querySelector('dialog[open]') && !!${tile}`, 5000)
  const filedAway = await read(`JSON.stringify([!!${binnedMenu}, ${tile}?.closest('li').querySelector('p').textContent, ${tile}?.closest('li').querySelectorAll('img').length])`)
  await read(`${tile}.click()`)
  await until(`${folderHeading} === 'Smoke folder' && !!${binnedMenu}`)
  const inFolder = await read(`JSON.stringify([${folderHeading}, document.querySelectorAll('li button[aria-label^="open "]').length, !!${button('‹ All projects')}])`)
  check(
    filedAway.startsWith('[false,"1 project · Edited') && inFolder === '["Smoke folder",1,true]',
    `browser: Move to folder › New folder replaces the card with a tile of that name, and the tile opens on the card (${filedAway}, ${inFolder})`,
  )

  // Created from the folder: the field's name, the start page, a prompt, and back from the workspace.
  const born = `document.querySelector('button[aria-label="commands for folder-born"]')`
  await type('folder-born')
  await read(`${field}.form.querySelector('button').click()`)
  await page.locator('textarea[aria-label="what to build"]').fill('a smoke app')
  await read(`document.querySelector('button[aria-label="start building"]').click()`)
  await until(`!!${button('‹ Projects')} && !document.querySelector('textarea[aria-label="what to build"]')`, 30_000)
  await read(`${button('‹ Projects')}.click()`)
  await until(`!!${born}`, 10_000)
  const bornIn = await read(`JSON.stringify([${folderHeading}, [...document.querySelectorAll('li button[aria-label^="open "]')].map((b) => b.textContent).sort()])`)
  check(bornIn === '["Smoke folder",["folder-born","trash-smoke"]]', `browser: a project created while a folder is open is a card in that folder (${bornIn})`)

  await type('trash-smoke')
  await until(`document.querySelectorAll('li').length === 1`)
  const found = await read(`JSON.stringify([...document.querySelectorAll('li')].map((li) => [li.querySelector('button').textContent, li.querySelector('p').textContent]))`)
  check(found === '[["trash-smoke","in Smoke folder"]]', `browser: a search finds a project that is in a folder, as a card naming its folder (${found})`)
  await type('')
  await until(`!!${born}`)

  await pick(born, 'Remove from folder')
  await until(`document.querySelectorAll('li').length === 1`, 5000)
  await pick(binnedMenu, 'Remove from folder')
  await until(`${folderHeading} === 'Projects'`, 5000)
  const ungrouped = await read(`JSON.stringify([!!${tile}, !!${born}, !!${binnedMenu}])`)
  check(ungrouped === '[false,true,true]', `browser: Remove from folder puts the card back and the emptied folder's tile is gone (${ungrouped})`)

  await pick(born, 'Delete')
  await until(`!${born}`, 5000)
  await pick(binnedMenu, 'Delete')
  await until(`!${binnedMenu}`, 5000)
  await read(`fetch('/api/trash').then((r) => r.json()).then((ts) => Promise.all(ts.map((t) => fetch('/api/trash/' + t.id, { method: 'DELETE' }))))`)

  // Dragging, with the mouse (drag.ts), at 1280x900, where the four cards and then a tile fit one screen:
  // drag-me-3 onto drag-me-2 makes "drag-me", its name open to be typed over (Escape keeps it); drag-me-1
  // onto its tile joins it; in the open folder, each dragged onto the place that appears at the bottom
  // comes out, and the folder goes with the last. Each target is read while the card is over it.
  await page.setViewportSize({ width: 1280, height: 900 })
  await until('innerWidth === 1280')
  const thumbOf = (slug: string) => `document.querySelector('button[aria-label="open ${slug}"]').closest('li').firstElementChild`
  const dragTile = `document.querySelector('button[aria-label="open folder drag-me"]')`
  const centre = async (el: string) =>
    JSON.parse((await read(`JSON.stringify(((r) => [r.left + r.width / 2, r.top + r.height / 2])(${el}.getBoundingClientRect()))`)) || '[0,0]') as [number, number]
  /** Presses on `from`, moves past the 3 px, then onto `to` (read once the card is lifted), and answers `seen` there scrolledBefore letting go. */
  const dragOnto = async (from: string, to: string, seen: string) => {
    const [x0, y0] = await centre(from)
    await page.mouse.move(x0, y0)
    await page.mouse.down()
    await page.mouse.move(x0 + 6, y0 + 6, { steps: 3 })
    const [x1, y1] = await centre(to)
    await page.mouse.move(x1, y1, { steps: 8 })
    await frames()
    const there = await read(seen)
    await page.mouse.up()
    return there
  }
  const markedNow = (el: string) => `${el}.className.includes('border-blue-500')`
  const overCard = await dragOnto(thumbOf('drag-me-3'), thumbOf('drag-me-2'), `JSON.stringify([${markedNow(thumbOf('drag-me-2'))}, !!document.querySelector('.fixed.z-50')])`)
  await until(`!!document.querySelector('dialog[open] input[aria-label="folder name"]')`, 5000)
  const offered = await read(`((i) => JSON.stringify([i.value, i.selectionStart === 0 && i.selectionEnd === i.value.length]))(document.querySelector('dialog[open] input'))`)
  await page.keyboard.press('Escape')
  await until(`!document.querySelector('dialog[open]') && !!${dragTile}`, 5000)
  const madeTile = await read(`${dragTile}.closest('li').querySelector('p').textContent.split(' · ')[0]`)
  check(
    overCard === '[true,true]' && offered === '["drag-me",true]' && madeTile === '2 projects',
    `browser: a card dragged onto another makes a folder holding both, named for what their names share (${overCard}, ${offered}, ${madeTile})`,
  )

  const overTile = await dragOnto(thumbOf('drag-me-1'), `${dragTile}.closest('li').firstElementChild`, markedNow(`${dragTile}.closest('li').firstElementChild`))
  await until(`${dragTile}?.closest('li').querySelector('p').textContent.startsWith('3 projects')`, 5000)
  const joined = await read(`JSON.stringify([${dragTile}.closest('li').querySelector('p').textContent.split(' · ')[0], !!document.querySelector('button[aria-label="open drag-me-1"]')])`)
  check(overTile === 'true' && joined === '["3 projects",false]', `browser: a card dragged onto a folder's tile joins it (${overTile}, ${joined})`)

  await read(`${dragTile}.click()`)
  await until(`document.querySelector('h2').textContent === 'drag-me'`)
  const outZone = `document.querySelector('[data-drop="out"]')`
  const outs: string[] = []
  for (const slug of ['drag-me-1', 'drag-me-2', 'drag-me-3']) {
    outs.push(await dragOnto(thumbOf(slug), outZone, markedNow(outZone)))
    await until(`!document.querySelector('button[aria-label="open ${slug}"]') || document.querySelector('h2').textContent === 'Projects'`, 5000)
  }
  await until(`document.querySelector('h2').textContent === 'Projects'`, 5000)
  const allOut = await read(
    `JSON.stringify([!!${dragTile}, ['drag-me-1', 'drag-me-2', 'drag-me-3'].every((s) => !!document.querySelector('button[aria-label="open ' + s + '"]')), !!${outZone}])`,
  )
  check(
    outs.join() === 'true,true,true' && allOut === '[false,true,false]',
    `browser: dragged out of an open folder, the card is back on the dashboard, and a folder left empty is gone (${outs.join()}, ${allOut})`,
  )

  // A press with no move is still a click: it opens the project, as before there was a drag.
  const [px, py] = await centre(thumbOf('drag-me-1'))
  await page.mouse.click(px, py)
  await until(`!!${button('‹ Projects')} && !${field}`, 5000)
  const pressOpened = await read(`String(!!${button('‹ Projects')} && !${field})`)
  await read(`${button('‹ Projects')}.click()`)
  await until(`!!${field}`)
  check(pressOpened === 'true', `browser: a press released without moving still opens the project (${pressOpened})`)

  // A finger scrolls: a touch swipe over a card, at the smoke's own 800x600. Touch events of CDP's own, with
  // touch turned on for the swipe only: Chrome's synthesized scroll gesture scrolls nothing in the headless
  // shell, which would leave the check proving nothing.
  await page.setViewportSize({ width: 800, height: 600 })
  await until('innerWidth === 800')
  const scroller = `${field}.closest('.overflow-y-auto')`
  await read(`window.__touched = 0; ${thumbOf('drag-me-1')}.closest('li').addEventListener('pointerdown', (e) => { if (e.pointerType === 'touch') window.__touched++ }); ${scroller}.scrollTop = 0`)
  await read(`${thumbOf('drag-me-1')}.scrollIntoView({ block: 'end' })`)
  const scrolledBefore = Number(await read(`${scroller}.scrollTop`))
  const [tx, ty] = await centre(thumbOf('drag-me-1'))
  const touch = await page.context().newCDPSession(page)
  await touch.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 1 })
  const [fx, fy] = [Math.round(tx), Math.round(ty)]
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: fx, y: fy }] })
  for (let i = 1; i <= 10; i++) await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: fx, y: fy - i * 15 }] })
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  await touch.send('Emulation.setTouchEmulationEnabled', { enabled: false })
  await frames()
  const swiped = await read(
    `JSON.stringify([${scroller}.scrollTop > ${scrolledBefore}, window.__touched > 0, !!document.querySelector('.fixed.z-50'), !!document.querySelector('button[aria-label^="open folder"]'), !!document.querySelector('li.opacity-40')])`,
  )
  await touch.detach()
  check(swiped === '[true,true,false,false,false]', `browser: a touch swipe over the cards scrolls the page and moves no card (${swiped}, from ${scrolledBefore})`)
  await read(`${scroller}.scrollTop = 0`)
  await read(`Promise.all(['drag-me-1', 'drag-me-2', 'drag-me-3'].map((s) => fetch('/api/projects/' + s, { method: 'DELETE' })))`)

  // The start page's More, over the draft a new project is made with: opened from the page,
  // Propose design switched on in its Harness, closed, and read back from the line under the
  // box and from this browser's storage. Then back to the projects, where the rest starts.
  const labelled = (text: string) =>
    `[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === ${JSON.stringify(text)})`
  await read(`${field}.form.querySelector('button').click()`)
  await until(`!!document.querySelector('textarea[aria-label="what to build"]')`)
  await read(`${labelled('More')}.click()`)
  await until(`!!document.querySelector('dialog[open] h2')`)
  const sheet = await read(`document.querySelector('dialog[open] h2').textContent`)
  check(sheet === 'More', `browser: the start page's More opens its sheet (${JSON.stringify(sheet)})`)
  await read(`${labelled('Harness')}.click()`)
  await until(`!!document.querySelector('dialog[open] input[role="switch"]')`)
  await read(`document.querySelector('dialog[open] input[role="switch"]').click()`)
  await until(`document.querySelector('dialog[open] input[role="switch"]').checked`)
  await read(`document.querySelector('dialog[open] button[aria-label="close"]').click()`)
  await until(`!document.querySelector('dialog[open]')`)
  const line = await read(`document.querySelector('button[aria-haspopup="dialog"] .sr-only').parentElement.textContent`)
  check(
    line === 'Starts with: glm-5.3 (house) · stops after each step · proposes a design first',
    `browser: and Propose design, switched on in its Harness, is in the line under the box (${JSON.stringify(line)})`,
  )
  const stored = await read(`localStorage.getItem('ab-start-settings') ?? ''`)
  check(stored === '{"design":true}', `browser: and this browser keeps the draft for the next start page (${JSON.stringify(stored)})`)
  await read(`${labelled('‹ Projects')}.click()`)
  await until(`!!${field}`)

  // Opening a project card is the interaction that mounts the whole workspace — chat pane
  // included, which is where it broke. The project's name is the card's button, and carries the label.
  // No `?.`: if the selector stops matching, the TypeError is reported as a page error and
  // fails the smoke, instead of it quietly passing while clicking nothing.
  await read(`document.querySelector('li button[aria-label^="open "]').click()`)

  // The chat the workspace just mounted was rebuilt from chat.json, and a reloaded turn's
  // reasoning is only there if toTurns kept it and Thinking rendered it. Opened by a real
  // click, because the panel's steps render only once it is open. No `?.` here either.
  const thinking = `document.querySelector('[data-thinking] > button')`
  await until(`!!${thinking}`, 10_000)
  const named = await read(`${NAMED}(${thinking})`)
  check(
    named === 'thinking: Plan the canvas. Then tools., 29 chars',
    `browser: a reloaded turn keeps a bubble a step, the first named by its opening words and size -> ${JSON.stringify(named)}`,
  )
  const before = await read(`${thinking}.getAttribute('aria-expanded')`)
  await read(`${thinking}.click()`)
  const opened = `document.getElementById(${thinking}.getAttribute('aria-controls'))`
  await until(`${opened}.textContent.length > 0`)
  const after = await read(`${thinking}.getAttribute('aria-expanded')`)
  check(before === 'false' && after === 'true', `browser: and a click opens it (aria-expanded ${before} -> ${after})`)
  const region = await read(`${opened}.textContent`)
  check(
    region.includes('Then tools.') && !region.includes('Check it on a phone.'),
    `browser: onto that step's reasoning, and only that step's (${JSON.stringify(region.slice(0, 60))})`,
  )

  // The same figure in the bar, after the project's spend: "$0.17 · $12.34 left". 800 px wide, so md.
  await until(`!!${barCredit}`)
  const barred = await read(
    `JSON.stringify([${barCredit}?.previousElementSibling.textContent.startsWith('$'), ${barCredit}?.textContent, getComputedStyle(${barCredit}).display !== 'none'])`,
  )
  check(barred === '[true,"· $12.34 left",true]', `browser: the workspace bar says $12.34 left after the project's spend (${barred})`)

  // The code tab is a lazily imported chunk. If it never arrives the pane is blank and
  // every other check in this suite stays green — the exact shape of the white-page bugs
  // this file exists for. So click all the way through to a file and read the text back.
  const byLabel = (label: string) => `${labelled(label)}.click()`
  await read(byLabel('Code'))
  await until(`!!${labelled('Home.tsx')}`, 10_000)
  const files = await read(`[...document.querySelectorAll('button')].map((b) => b.textContent.trim()).join(' ')`)
  check(files.includes('Home.tsx'), 'browser: the code tab lists the project files')
  await read(byLabel('Home.tsx'))
  await until(`(document.querySelector('.cm-content')?.textContent ?? '').length > 0`, 10_000)
  const editor = await read(`document.querySelector('.cm-content')?.textContent?.slice(0, 200) ?? ''`)
  check(editor.includes('export default'), `browser: CodeMirror painted the file (${JSON.stringify(editor.slice(0, 40))})`)
  // The PUT assertions in check-preview prove the endpoint; this proves the only thing that
  // can reach it. A regression to the read-only editor leaves every one of them green.
  const editable = await read(`document.querySelector('.cm-content')?.getAttribute('contenteditable') ?? 'absent'`)
  check(editable === 'true', `browser: the editor is editable (contenteditable=${editable})`)

  // Files copy_file brought in (check-preview copied a GLB and a PNG into public/): not text, so in place
  // of the editor, the size and where each came from, as ASSETS.md has it, and the PNG as the image. Then
  // Home.tsx again, the tab the checks after this expect.
  const glbPane = `document.querySelector('[data-binary="public/models/triangle.glb"]')`
  await read(byLabel('triangle.glb'))
  await until(`!!${glbPane}`, 10_000)
  const glbShown = await read(`${glbPane}?.textContent ?? ''`)
  check(
    /Not a text file, \d+ bytes/.test(glbShown) && glbShown.includes('/triangle.glb') && glbShown.includes('https://example.com/triangle') && glbShown.includes('CC0'),
    `browser: the Code pane shows a binary file's size and source (${glbShown.slice(0, 160)})`,
  )
  const pngImg = `document.querySelector('[data-binary="public/images/swatch.png"] img')`
  await read(byLabel('swatch.png'))
  await until(`${pngImg}?.complete && ${pngImg}.naturalWidth > 0`, 10_000)
  const pngShown = await read(`JSON.stringify([${pngImg}?.naturalWidth, ${pngImg}?.naturalHeight, ${pngImg}?.closest('[data-binary]').textContent.includes('CC0')])`)
  check(pngShown === '[4,4,true]', `browser: and an image file as the image (${pngShown})`)
  await read(byLabel('Home.tsx'))
  await until(`(document.querySelector('.cm-content')?.textContent ?? '').includes('export default')`, 10_000)

  // The code pane's Changes view, on the project's newest version: check-preview's last commit, an
  // edit that made src/theirs/Theirs.tsx, one line. One file, so its section starts open. Then back
  // on Files, where nothing moved; then "open in Files", which takes Files to that file. Files stays
  // in the page under Changes, hidden, so what is read of the list is what is visible.
  const sections = `[...document.querySelectorAll('#ab-preview section[data-path]')]`
  const activeTab = `(document.querySelector('#ab-preview button[aria-current="true"][title]')?.title ?? '')`
  const editorText = `(document.querySelector('.cm-content')?.textContent ?? '')`
  await read(byLabel('Changes'))
  await until(`${sections}.length > 0`, 10_000)
  const changes = JSON.parse(
    (await read(`JSON.stringify({
      header: [...document.querySelectorAll('#ab-preview header p')].map((p) => p.textContent),
      sections: ${sections}.map((s) => s.dataset.path),
      listed: [...document.querySelectorAll('#ab-preview button')].filter((b) => b.offsetParent && b.textContent.startsWith('Theirs.tsx')).map((b) => b.textContent),
      open: ${sections}[0].querySelector('button[aria-expanded]').getAttribute('aria-expanded'),
      lines: [...${sections}[0].querySelector('[role=region]').children].map((r) => r.textContent),
    })`)) || '{}',
  ) as { header?: string[]; sections?: string[]; listed?: string[]; open?: string; lines?: string[] }
  check(
    changes.header?.[0] === 'edit: outside the chat (during turn 2)' && /^\w+ · (just now|\d+[mhd] ago) · 1 file\+1$/.test(changes.header[1] ?? '') &&
      JSON.stringify([changes.sections, changes.listed, changes.open, changes.lines]) ===
        JSON.stringify([['src/theirs/Theirs.tsx'], ['Theirs.tsxnew+1'], 'true', ['1+export const theirs = 1']]),
    `browser: Changes lists the newest version's files, one section each, and a one-file version's section is already open on its added lines (${JSON.stringify(changes)})`,
  )
  await read(byLabel('Files'))
  await until(`${editorText}.includes('export default')`)
  const filesKept = await read(`JSON.stringify([${activeTab}, ${editorText}.includes('export default')])`)
  check(filesKept === '["src/Home.tsx",true]', `browser: back on Files, the file that was open is still open in the editor (${filesKept})`)
  await read(byLabel('Changes'))
  await until(`!!${labelled('open in Files')}`, 10_000)
  await read(byLabel('open in Files'))
  await until(`${activeTab} === 'src/theirs/Theirs.tsx' && ${editorText}.includes('theirs')`, 10_000)
  const inFiles = await read(`JSON.stringify([${labelled('Files')}.getAttribute('aria-pressed'), ${activeTab}, ${editorText}])`)
  check(
    inFiles === '["true","src/theirs/Theirs.tsx","export const theirs = 1"]',
    `browser: a section's 'open in Files' switches to Files with that file open in the editor (${inFiles})`,
  )

  // After the code tab, so the turns it plays cannot disturb the checks above; the watched
  // turn after them starts from a reload. The reloaded turn renders the collapsed line only:
  // the tail box, the rule that keeps it out while a step has sent only whitespace, the
  // observer that masks it, and an open panel's pin render only while a turn streams, and
  // a throw in any of them white-pages the chat.
  //
  // The chat and the panel are scrolled by real wheels, through the browser's input where a
  // reader's would land, so each move takes the browser's own path, scroll event and the
  // panel's overscroll-contain included. The chat is wheeled in its left padding, beside
  // every bubble, where no open panel can take the wheel instead. Each check of a scroll
  // first asserts the move it starts from, so none of them can pass by nothing having moved.
  const chat = `document.querySelector('[data-thinking]').closest('.overflow-y-auto')`
  const chatAt = `((s) => { const r = s.getBoundingClientRect(); return [r.left + 4, (r.top + r.bottom) / 2] })(${chat})`
  /** How far the chat's bottom is below its fold, in whole px. */
  const under = `((s) => Math.round(s.scrollHeight - s.scrollTop - s.clientHeight))(${chat})`
  const bottom = `((s) => s.scrollHeight - s.scrollTop - s.clientHeight <= 2)(${chat})`
  /** A wheel over `el` at the point `at` gives, and the wait for it to move. */
  const wheel = async (el: string, at: string, deltaY: number) => {
    const [x, y, top] = JSON.parse((await read(`JSON.stringify([...${at}, ${el}.scrollTop])`)) || '[0, 0, 0]') as number[]
    await page.mouse.move(x!, y!)
    await page.mouse.wheel(0, deltaY)
    await until(`${el}.scrollTop !== ${top}`)
  }
  // A reader who has scrolled up and then sends. The history, with the reloaded turn's
  // panel still open from above, is taller than the chat, or the wheel would move nothing.
  const spare = await read(`${chat}.scrollHeight - ${chat}.clientHeight`)
  await wheel(chat, chatAt, -200)
  const away = await read(under)
  const composer = `document.querySelector('textarea[placeholder^="make the heading"]')`
  /**
   * Types a message and sends it, the way the composer's own input and submit would, then
   * waits for the turn to reach the stub: __say is the new stream's. Send is there once no
   * turn runs, a watched one included, whose watcher polls every 2 s.
   */
  const compose = async (text: string) => {
    await read(
      `window.__say = undefined; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(${composer}, ${JSON.stringify(text)}); ${composer}.dispatchEvent(new Event('input', { bubbles: true }))`,
    )
    await until(`${composer}.form.querySelector('button[aria-label="send"]')?.disabled === false`, 5000)
    await read(`${composer}.form.requestSubmit()`)
    await until(`typeof window.__say === 'function'`)
  }
  // Changes on screen as the turn starts: the stub runs no turn on the server, which answers that none
  // runs, as it does for real until it has claimed the project (Changes.tsx). Back to Files after.
  await read(byLabel('Changes'))
  await until(`${sections}.length > 0`, 10_000)
  await compose('a paint app')
  await until(`document.querySelector('#ab-preview header p')?.textContent === 'A turn is in progress'`)
  const started = await read(
    `JSON.stringify([...[...document.querySelectorAll('#ab-preview header p')].map((p) => p.textContent), document.querySelector('#ab-preview header + p')?.textContent, ${sections}.length])`,
  )
  check(
    started === '["A turn is in progress","written so far · 0 files","Nothing written yet.",0]',
    `browser: as a turn starts, before it has written anything, Changes says it is in progress with nothing written yet (${started})`,
  )
  await read(byLabel('Files'))
  // No `?.` on __say: if the turn never reached the stub, the TypeError fails the smoke.
  const say = (...events: object[]) => read(events.map((e) => `window.__say(${JSON.stringify(e)})`).join('; '))
  const liveBtn = `[...document.querySelectorAll('[data-thinking] > button')].at(-1)`
  // The turn opens with a ✎ note, as one does after an edit in the code pane: the server
  // sends it before anything else, and it lands just above the turn.
  const note = `[...${chat}.querySelectorAll('summary')].at(-1)`
  const diff = Array.from({ length: 24 }, (_, i) => `+  <p>line ${i}</p>`)
  // Step 2 opens on a whitespace-only delta, as 6 of 1,566 measured GLM deltas were, and
  // the server labels it thinking. Its tail is nothing, so the button stays the line. The
  // events land in one task, so the note's being drawn means every one of them is.
  await say(
    { type: 'note', text: ['✎ These files were changed outside the chat:', 'M\tsrc/Home.tsx', '', ...diff].join('\n') },
    { type: 'thought', text: 'Step one reasons.', fresh: true },
    { type: 'activity', doing: 'thinking' },
    { type: 'activity', doing: 'waiting' },
    { type: 'thought', text: ' ', fresh: true },
    { type: 'activity', doing: 'thinking' },
  )
  await until(`!!${note}`)
  await frames()
  const blank = await read(`${SEEN}(${liveBtn})`)
  const sent = await read(under)
  check(
    Number(spare) >= 200 && Number(away) >= 100 && Number(sent) <= 2,
    `browser: a reader scrolled up a history taller than the chat is taken to its bottom by pressing send (${away} px above it, then ${sent}; ${spare} px to scroll)`,
  )
  check(
    blank === 'thinkingStep one reasons.17 chars',
    `browser: live, a step that has sent only whitespace has no bubble yet, and the one before shows its line -> ${JSON.stringify(blank)}`,
  )
  // Then a few words, which fit the box: it shows them and is not masked.
  await say({ type: 'thought', text: 'Short.' })
  await until(`!!${liveBtn}.querySelector('span[data-tail]')`)
  await frames()
  const short = await read(
    `((b) => { const t = b.querySelector('span[data-tail]'); return JSON.stringify([${SEEN}(b), t.hasAttribute('data-clipped'), getComputedStyle(t).maskImage]) })(${liveBtn})`,
  )
  // The reader, at the bottom of the turn, opens the note. That grows the chat with no
  // scroll, and the next send used to take them to the bottom, away from the diff. A tap,
  // not click(): the page's click handler runs before the browser opens a <details>, and
  // click() hides that, because it returns only once the browser has. A fix that re-read
  // the pin in a microtask passed with click() and failed every tap. The tap itself posts
  // the next send, so it runs straight after the tap, as a chunk that lands with the tap
  // does, and before the browser's own `toggle` a frame later: a fix on `onToggle` was
  // pulled down by it every time.
  const noteWas = await read(bottom)
  await read(
    `addEventListener('click', () => { const c = new MessageChannel(); c.port1.onmessage = () => window.__say({ type: 'thought', text: 'Then the brush.' }); c.port2.postMessage(0) }, { capture: true, once: true })`,
  )
  await tap(note)
  await until(`${note}.parentElement.open && ${liveBtn}.textContent.includes('Then the brush.')`)
  await frames()
  const noteStayed = await read(
    `${note}.parentElement.open && !${bottom} && ((r, v) => r.top >= v.top && r.bottom <= v.bottom)(${note}.getBoundingClientRect(), ${chat}.getBoundingClientRect())`,
  )
  check(
    noteWas === 'true' && noteStayed === 'true',
    `browser: a ✎ note tapped open mid-turn, at the bottom, is still in view after the next send (at bottom ${noteWas}, stayed ${noteStayed})`,
  )
  check(short === JSON.stringify(['thinking… Short.', false, 'none']), `browser: a few words that fit the tail box show unmasked (${short})`)
  // Shut again, with the chat back at its bottom, so the checks below start where they were
  // measured.
  await tap(note)
  await until(`!${note}.parentElement.open`)
  const left = Number(await read(under))
  if (left > 0) await wheel(chat, chatAt, left)
  // Then the step says far more than three lines.
  await say({ type: 'thought', text: 'word '.repeat(400) })
  await until(`${liveBtn}.textContent.includes('word word')`)
  await frames()
  const name = await read(`${NAMED}(${liveBtn})`)
  const clipped = await read(`${liveBtn}.querySelector('[data-clipped]') !== null`)
  check(
    name === 'thinking' && clipped === 'true',
    `browser: and once it says more than three lines, the tail box is masked, named "thinking" (${JSON.stringify(name)}, clipped ${clipped})`,
  )
  // The strip the panes sit in is a vertical scroller too, and the live "thinking" is an
  // sr-only box that escapes the chat's scroller to the unscrolled foot of the history. Unless
  // the chat pane clips it, that is the strip's to scroll, and a wheel over the composer —
  // outside the chat's scroller — slid the whole column up over nothing; so did script. First
  // that the box is under the fold, or a range of 0 would prove nothing.
  const strip = `document.getElementById('ab-chat').parentElement`
  /** The strip's vertical range, and where it and the page are scrolled to. */
  const stripAt = `JSON.stringify([${strip}.scrollHeight - ${strip}.clientHeight, ${strip}.scrollTop, document.scrollingElement.scrollTop])`
  const under200 = await read(
    `[...document.querySelectorAll('#ab-chat .sr-only')].some((n) => n.textContent === 'thinking' && n.getBoundingClientRect().top > ${strip}.getBoundingClientRect().bottom + 200)`,
  )
  // Not wheel(): nothing is meant to move, so there is no move to wait for. Two frames are
  // what a wheel that did scroll would take to show.
  const [cx, cy] = JSON.parse((await read(`JSON.stringify(((r) => [(r.left + r.right) / 2, (r.top + r.bottom) / 2])(${composer}.form.getBoundingClientRect()))`)) || '[0, 0]') as number[]
  await page.mouse.move(cx!, cy!)
  await page.mouse.wheel(0, 400)
  await frames()
  const stripWheeled = await read(stripAt)
  // [vertical range, strip scrollTop, page scrollTop]: the escaped box is clipped at its
  // pane, so the strip has nothing to scroll by wheel or by script.
  check(
    under200 === 'true' && stripWheeled === '[0,0,0]',
    `browser: mid-turn, the live "thinking" 200+ px under the fold gives the pane strip nothing to scroll, and a wheel over the composer moves neither it nor the page (${under200}, ${stripWheeled})`,
  )
  // Wheeled up while the model reasons, the chat stays put through the next thought. Back
  // at its bottom it follows again, here a tool row that grows the turn. Each read waits
  // for what was said to be on screen, and the layout effect that scrolls has run by then.
  const upFrom = await read(under)
  await wheel(chat, chatAt, -120)
  const up = await read(`${chat}.scrollTop`)
  const upUnder = await read(under)
  await say({ type: 'thought', text: ' still reasoning' })
  await until(`${liveBtn}.textContent.includes('still reasoning')`)
  const stayed = await read(`${chat}.scrollTop`)
  check(
    Number(upFrom) <= 2 && Number(upUnder) >= 100 && stayed === up,
    `browser: wheeled up mid-turn, the chat stays put through the next thought (${upFrom} then ${upUnder} px above its bottom, scrollTop ${up} -> ${stayed})`,
  )
  await wheel(chat, chatAt, Number(await read(under)))
  const height = await read(`${chat}.scrollHeight`)
  await say({ type: 'tool', id: 'w', name: 'write_file' })
  await until(`[...${chat}.querySelectorAll('li')].some((l) => l.textContent === 'write file')`)
  const grew = await read(`${chat}.scrollHeight - ${height}`)
  const follows = await read(under)
  check(
    Number(grew) > 0 && Number(follows) <= 2,
    `browser: and wheeled back to its bottom it follows again (a row grew it ${grew} px; ${follows} px from the bottom after)`,
  )
  // The row ended that step: its thinking is no longer the newest thing in the turn, so the
  // next step opens a bubble of its own under the row, and the checks below are on that one.
  // Long enough that its panel, opened, has something to scroll.
  await say({ type: 'thought', text: 'Then the palette. ' + 'word '.repeat(400), fresh: true })
  await until(`!!${liveBtn}.querySelector('[data-tail]')`)
  // A move up that the browser has made and not yet reported: a script's write, in the same
  // task as the next thought, whose commit then runs before the scroll event. hold() looks
  // before it writes, so the chat still lets go. Then back to the bottom.
  const nudged = await read(
    `(() => { const s = ${chat}; s.scrollTop -= 60; window.__say(${JSON.stringify({ type: 'thought', text: ' nudged' })}); return s.scrollTop })()`,
  )
  await until(`${liveBtn}.textContent.includes('nudged')`)
  const unmoved = await read(`${chat}.scrollTop`)
  const nudgeUnder = await read(under)
  check(
    Number(nudgeUnder) >= 50 && unmoved === nudged,
    `browser: and a move up it has not been told of yet, in the same task as a thought, still lets it go (scrollTop ${nudged} -> ${unmoved}, ${nudgeUnder} px above its bottom)`,
  )
  await wheel(chat, chatAt, Number(nudgeUnder))
  await read(`${liveBtn}.click()`)
  await until(`${liveBtn}.getAttribute('aria-expanded') === 'true'`)
  await frames()
  const expanded = await read(`${liveBtn}.getAttribute('aria-expanded')`)
  const openName = await read(`${NAMED}(${liveBtn})`)
  check(
    expanded === 'true' && openName === 'thinking',
    `browser: opened mid-turn, its name still holds still while the count moves (${JSON.stringify(openName)})`,
  )
  // Opening it scrolls it into view, which moves every scroller above it that has the room.
  const stripOpened = await read(stripAt)
  check(stripOpened === '[0,0,0]', `browser: and its scrollIntoView moves neither the pane strip nor the page (${stripOpened})`)
  const panel = `document.getElementById(${liveBtn}.getAttribute('aria-controls'))`
  const atEnd = `((r) => r.scrollHeight > r.clientHeight && r.scrollHeight - r.scrollTop - r.clientHeight <= 2)(${panel})`
  const length = `${panel}.textContent.length`
  const pinned = await read(atEnd)
  let was = await read(length)
  await say({ type: 'thought', text: 'more '.repeat(100) })
  await until(`${length} > ${was}`)
  await frames()
  const held = await read(atEnd)
  check(
    pinned === 'true' && held === 'true',
    `browser: and the live panel opens at its newest line and stays there on a send (${pinned}, ${held})`,
  )
  // The same for the panel: wheeled up it stays put while its text grows under it, and
  // wheeled back to its bottom it follows again. At the middle of what shows of it.
  const panelAt = `((p, s) => { const r = p.getBoundingClientRect(), v = s.getBoundingClientRect(); return [(r.left + r.right) / 2, (Math.max(r.top, v.top) + Math.min(r.bottom, v.bottom)) / 2] })(${panel}, ${chat})`
  await wheel(panel, panelAt, -120)
  const panelUnder = `((r) => Math.round(r.scrollHeight - r.scrollTop - r.clientHeight))(${panel})`
  const panelUp = await read(`${panel}.scrollTop`)
  const panelAway = await read(panelUnder)
  was = await read(length)
  await say({ type: 'thought', text: 'more '.repeat(100) })
  await until(`${length} > ${was}`)
  const panelStayed = await read(`${panel}.scrollTop`)
  check(
    Number(panelAway) >= 100 && panelStayed === panelUp,
    `browser: wheeled up, the panel stays put while its text grows (${panelAway} px above its bottom, scrollTop ${panelUp} -> ${panelStayed})`,
  )
  await wheel(panel, panelAt, Number(await read(panelUnder)))
  was = await read(length)
  await say({ type: 'thought', text: 'more '.repeat(100) })
  await until(`${length} > ${was}`)
  await frames()
  const panelFollows = await read(atEnd)
  check(panelFollows === 'true', `browser: and wheeled back to its bottom it follows again (${panelFollows})`)
  // The turn ends with the panel open, and it stays where the reader had it. Escape from
  // inside it closes it and gives its button the focus. Opened again it is a past turn's
  // panel, which opens at step 1: Chrome would otherwise restore the offset the hidden
  // region had when it closed, the newest line. A stream that ends without `done` is this tab
  // losing the turn (chatStore): it goes on watching, under the banner that says so, and the
  // reply stays drawn until the watcher's first poll, 2 s on — so the banner is what to wait for.
  const stop = `!!document.querySelector('button[aria-label="stop"]')`
  await read('window.__end()')
  await until(`[...document.querySelectorAll('p')].some((p) => p.textContent.includes("this tab isn't following"))`)
  await frames()
  const kept = await read(atEnd)
  const inside = await read(`${panel}.focus(), document.activeElement === ${panel}`)
  await page.keyboard.press('Escape')
  await until(`${liveBtn}.getAttribute('aria-expanded') === 'false'`)
  const escaped = await read(`${inside} + ' ' + ${liveBtn}.getAttribute('aria-expanded') + ' ' + (document.activeElement === ${liveBtn})`)
  await read(`${liveBtn}.click()`)
  await until(`${liveBtn}.getAttribute('aria-expanded') === 'true'`)
  await frames()
  const reopened = await read(`${panel}.scrollTop`)
  check(
    kept === 'true' && escaped === 'true false true' && reopened === '0',
    `browser: the turn's end leaves it there; Escape inside it closes it onto its button, and opened again it starts at step 1 (${kept}; focus inside, expanded, button focused: ${escaped}; scrollTop ${reopened})`,
  )

  // A code+chat restore reloads the chat from chat.json, which never got the turn above, and
  // the restored history has another turn in its place. Rows were keyed by index, so that
  // turn took over the live one's open panel and opened by itself. The panel opened at the
  // start is a stored turn's, and has to stay open.
  const live = await read(`${liveBtn}.getAttribute('aria-expanded')`)
  await read(`window.__later = ${JSON.stringify(LATER)}`)
  await read(byLabel('History'))
  const panels = `[...document.querySelectorAll('[data-thinking]')]`
  await until(`!!${labelled('Restore')}`)
  await read(byLabel('Restore'))
  await until(`${panels}.some((w) => w.parentElement.textContent.includes('Later.'))`)
  const restoredKept = await read(`${panels}[0].querySelector(':scope > button').getAttribute('aria-expanded')`)
  const later = await read(
    `${panels}.find((w) => w.parentElement.textContent.includes('Later.')).querySelector(':scope > button').getAttribute('aria-expanded')`,
  )
  check(
    live === 'true' && restoredKept === 'true' && later === 'false',
    `browser: after a code+chat restore an open panel stays with its turn, and none opens by itself (live ${live}, kept ${restoredKept}, later ${later})`,
  )

  // More › Settings mounts only while More shows, so nothing above has rendered it, and a
  // throw there would pass every other check. Its knobs come from STUB's catalog. Back to
  // History after, which is where the rest of this was written to run from.
  await read(byLabel('More'))
  const knob = `document.querySelector('#ab-preview input[placeholder="default 1"]')`
  await until(`!!${knob}`)
  const heading = await read(`document.querySelector('#ab-preview h2')?.textContent ?? ''`)
  check(heading === 'Settings', `browser: the More chip opens Settings (${JSON.stringify(heading)})`)
  const knobLabel = await read(`${knob}?.parentElement.querySelector('label').textContent.trim() ?? ''`)
  check(knobLabel.startsWith('Temperature'), `browser: and Settings draws the model's knobs from the catalog (${JSON.stringify(knobLabel)})`)
  // Artefacts mounts only while it shows, too, and draws the spec check-preview left there.
  await read(byLabel('Artefacts'))
  await until(`!!document.querySelector('#ab-preview article h2')`)
  const artefacts = {
    headings: await read(`[...document.querySelectorAll('#ab-preview article h2')].map((h) => h.textContent).join(' | ')`),
    persona: await read(`document.querySelector('#ab-preview article ul li p')?.textContent ?? ''`),
    step: await read(`document.querySelector('#ab-preview [aria-current=step] p')?.textContent ?? ''`),
    overflow: '',
  }
  // On a phone's width, where a wrapped step title once left its hidden status text 275 px
  // past the page's edge: Chrome's own phone emulation, as the CDP version set it, since a
  // context's isMobile cannot change after it is made. Then back to the smoke's own size.
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await until('innerWidth === 390')
  await frames()
  artefacts.overflow = await read(`String(document.documentElement.scrollWidth - document.documentElement.clientWidth)`)
  // The bar is full on a phone: the spend only, the credit is the projects screen's there.
  const phoneBar = await read(`JSON.stringify([!!${barCredit}, ${barCredit} && getComputedStyle(${barCredit}).display])`)
  await cdp.send('Emulation.clearDeviceMetricsOverride')
  await page.setViewportSize({ width: 800, height: 600 })
  await until('innerWidth === 800')
  check(
    artefacts.headings === 'Plan · 1 of 2 done | Design brief | Spec' && artefacts.persona === 'Busy parent' &&
      artefacts.step === 'in progress: 2. History grid' && artefacts.overflow === '0',
    `browser: the Artefacts chip opens the plan, the design brief, then the spec, the step in progress marked (${JSON.stringify(artefacts)})`,
  )
  check(
    phoneBar === '[true,"none"]' && artefacts.overflow === '0',
    `browser: at 390 px the bar shows no credit, and the page does not scroll sideways (${phoneBar}, ${artefacts.overflow} px over)`,
  )
  await read(byLabel('History'))
  await until(`!!${labelled('Restore')}`)

  // A row's Changes: the code pane, on Changes, on that version, said not to be the newest; then
  // "newest" brings the newest back. The second row is check-preview's "turn 2: y", which wrote
  // src/Own.tsx; the first, the newest, made src/theirs/Theirs.tsx. Then back to History.
  const rows = `[...document.querySelectorAll('#ab-preview ul[aria-label=versions] > li')]`
  const shownVersion = `JSON.stringify([
    [...document.querySelectorAll('#ab-preview header p')].map((p) => p.textContent.replace(/^[0-9a-f]+ · [^·]+ · /, '')),
    ${sections}.map((s) => s.dataset.path),
    !!${labelled('newest')},
  ])`
  const [newest, older] = JSON.parse((await read(`JSON.stringify(${rows}.slice(0, 2).map((r) => r.querySelector('p').textContent))`)) || '[]') as string[]
  await read(`[...${rows}[1].querySelectorAll('button')].find((b) => b.textContent.trim() === 'Changes').click()`)
  await until(`document.querySelector('#ab-preview header p')?.textContent === ${JSON.stringify(older)}`, 10_000)
  const picked = await read(shownVersion)
  await read(byLabel('newest'))
  await until(`document.querySelector('#ab-preview header p')?.textContent === ${JSON.stringify(newest)}`, 10_000)
  const back = await read(shownVersion)
  check(
    older === 'turn 2: y' &&
      picked === JSON.stringify([['turn 2: y', '1 file+1· not the newest'], ['src/Own.tsx'], true]) &&
      back === JSON.stringify([[newest, '1 file+1'], ['src/theirs/Theirs.tsx'], false]),
    `browser: a History row's Changes opens the Code pane on that version, named in its header, and 'newest' brings the newest back (${picked} -> ${back})`,
  )
  await read(byLabel('History'))
  await until(`!!${labelled('Restore')}`)

  // Then on a landscape phone's screen, the shortest the md layout gets: the chat was 215 px
  // tall there, and the open panel 236, so opening it showed its top and left the chat
  // unpinned, with the panel's newest lines under the fold. The width is the same md column
  // as the smoke's own 800x600. Turns of their own, so the checks above run at the size
  // they were measured at.
  await page.setViewportSize({ width: 844, height: 390 })
  await until('innerHeight === 390')
  await compose('the same, sideways')
  await say({ type: 'thought', text: 'word '.repeat(400), fresh: true }, { type: 'activity', doing: 'thinking' })
  await until(`!!${liveBtn}.querySelector('[data-tail]')`)
  await read(`${liveBtn}.click()`)
  await until(`${liveBtn}.getAttribute('aria-expanded') === 'true'`)
  await frames()
  // The reader was following, and still is: the chat at its bottom, and the panel at its
  // newest line with its foot inside the chat. That shows something only where the block
  // at the old cap would not have fit: its header, half the screen and its scroll margin,
  // against the chat.
  const inView = `${atEnd} && ${bottom} && ${panel}.getBoundingClientRect().bottom <= ${chat}.getBoundingClientRect().bottom + 1`
  const tight = await read(
    `((w) => ${chat}.clientHeight < w.firstElementChild.offsetHeight + Math.min(innerHeight / 2, 512) + parseFloat(getComputedStyle(w).scrollMarginBottom))(${panel}.parentElement)`,
  )
  const fitsOpen = await read(inView)
  was = await read(length)
  await say({ type: 'thought', text: 'more '.repeat(100) })
  await until(`${length} > ${was}`)
  await frames()
  const fitsSend = await read(inView)
  check(
    tight === 'true' && fitsOpen === 'true' && fitsSend === 'true',
    `browser: on an 844x390 screen the open panel fits the chat, which stays at its bottom with the panel's newest line in view (shorter than the old block ${tight}; ${fitsOpen}, ${fitsSend})`,
  )
  // `done` brings the usage line in under the chat, which makes it 33 px shorter, and the
  // panel's cap shrinks with it, without a send. The panel the reader kept open stays at its
  // newest line.
  const usageLine = `[...document.querySelectorAll('p')].some((p) => p.textContent.trim().startsWith('in 1 · cache'))`
  const high = await read(`${panel}.clientHeight`)
  await say({ type: 'done', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } })
  await read('window.__end()')
  await until(`${usageLine} && !${stop}`)
  await frames()
  const shrank = await read(`${high} - ${panel}.clientHeight`)
  const keptShort = await read(atEnd)
  check(
    Number(shrank) > 0 && keptShort === 'true',
    `browser: and when done brings the usage line in, the panel shrinks with the chat and stays at its newest line (${shrank} px, ${keptShort})`,
  )
  // One more turn, every panel shut, that writes a few lines and ends: `done` brings the
  // usage line in under the chat, 33 px of it, and the chat follows that too. Shut, because
  // an open panel's cap shrinks with the chat and hides a miss; lines of text, because after
  // a thought alone Chrome's scroll anchoring made up some or all of the 33 px by itself (a
  // chat that did not follow ended 0 to 14 px short, measured when the line was 29 px).
  // Read before the stream ends, because the activity line going then can clamp a chat
  // left short back down.
  await read(`document.querySelectorAll('[data-thinking] > button[aria-expanded="true"]').forEach((b) => b.click())`)
  await until(`!document.querySelector('[data-thinking] > button[aria-expanded="true"]')`)
  await compose('again')
  await say(
    { type: 'thought', text: 'Again.', fresh: true },
    { type: 'activity', doing: 'writing' },
    { type: 'text', text: 'Line one.\nLine two.\nLine three.' },
  )
  await until(`${chat}.textContent.includes('Line three.')`)
  await frames()
  const room = await read(`${chat}.clientHeight`)
  await say({ type: 'done', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } })
  await until(usageLine)
  await frames()
  const landed = await read(bottom)
  const dropped = await read(`${room} - ${chat}.clientHeight`)
  check(
    Number(dropped) > 0 && landed === 'true',
    `browser: a turn's done, which brings the usage line in under the chat, leaves the chat at its bottom (${dropped} px, ${landed})`,
  )
  await read('window.__end()')
  await until(`!${stop}`)
  await page.setViewportSize({ width: 800, height: 600 })
  await until('innerWidth === 800')

  // A reload mid-turn: the store starts over, load() finds the turn running, and the chat
  // only watches it, under the "a turn is running" banner. When it ends, one commit drops
  // that banner and adds the turn. With the banner inside the chat's scroller, Chrome's
  // scroll anchoring moved it up by the banner's height, the chat read that as the reader
  // scrolling up and let go, and the finished reply sat below the fold.
  await page.reload()
  await until(`!!document.querySelector('li button[aria-label^="open "]')`, 10_000)
  await read(WATCH)
  await read(`document.querySelector('li button[aria-label^="open "]').click()`)
  await until(`!!document.querySelector('[data-thinking]')`, 10_000)
  await frames()
  const tall = await read(`((s) => s.scrollHeight > s.clientHeight)(${chat})`)
  const openedAtBottom = await read(bottom)
  check(
    tall === 'true' && openedAtBottom === 'true',
    `browser: a watched turn's history, taller than the chat, opens at its bottom (${tall}, ${openedAtBottom})`,
  )
  // The watcher polls every 2 s.
  await read('window.__finish()')
  await until(`[...${chat}.querySelectorAll('div')].some((d) => d.textContent === 'Watched reply.')`, 10_000)
  await frames()
  const ended = await read(
    `${bottom} && ((s) => { const r = [...s.querySelectorAll('div')].find((d) => d.textContent === 'Watched reply.').getBoundingClientRect(), v = s.getBoundingClientRect(); return r.top >= v.top && r.bottom <= v.bottom })(${chat})`,
  )
  check(ended === 'true', `browser: and when the turn ends the chat is still there, with the reply in view (${ended})`)

  // ── the first build, landing while the project is open ─────────────────
  // A project of its own, made only now: the screens above open the newest one. Its turns are
  // STUB's, so their writes are made here — on disk first, then the settled row the server sends
  // for each, which is what has the workspace ask for the listing again.
  const api = (path: string, init: RequestInit = {}) =>
    fetch(new URL(path, url), { ...init, headers: { ...headers, 'content-type': 'application/json' } })
  const { slug } = (await (await api('/api/projects', { method: 'POST', body: JSON.stringify({ name: 'First Build' }) })).json()) as { slug: string }
  const dir = join(projects, slug)
  const home = join(dir, 'src/Home.tsx')
  const template = await Bun.file(home).text()
  const message = `document.querySelector('textarea[aria-label="message"]')`
  const chip = (label: string) => `document.querySelector('[role="group"][aria-label="pane"] button[title="${label}"]')`
  /** The preview's frame, in view: neither off the right edge nor hidden behind another pane. */
  const framed = `((f) => !!f && ((r) => r.width > 0 && r.left < innerWidth - 50)(f.getBoundingClientRect()))(document.querySelector('#ab-preview iframe'))`
  /** A turn runs, sent or watched: the composer waits for it. */
  const running = `${message}.disabled`
  /** The project afresh, from a reload, its turns played by `stub`: STUB's sent ones, or WATCH's. */
  const open = async (stub: string) => {
    await page.reload()
    await until(`!!document.querySelector('li button[aria-label="open ${slug}"]')`, 10_000)
    await read(stub)
    await read(`document.querySelector('li button[aria-label="open ${slug}"]').click()`)
    await until(`!!${message}`, 10_000)
    // And its history in, EARLIER under both stubs: load() lays it over the chat once no turn runs, so a
    // stubbed turn sent and ended before it landed, in a tenth of a second, was wiped (seen once, #87).
    await until(`[...document.querySelectorAll('#ab-chat .space-y-5 > *')].some((e) => e.textContent.startsWith('earlier'))`, 10_000)
  }
  const send = async (text: string) => {
    await read(
      `window.__say = undefined; Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(${message}, ${JSON.stringify(text)}); ${message}.dispatchEvent(new Event('input', { bubbles: true }))`,
    )
    await until(`${message}.form.querySelector('button[aria-label="send"]')?.disabled === false`, 5000)
    await read(`${message}.form.requestSubmit()`)
    await until(`typeof window.__say === 'function'`)
  }
  let calls = 0
  const writes = async (path: string, text: string) => {
    await Bun.write(join(dir, path), text)
    const id = `first-${++calls}`
    await say({ type: 'tool', id, name: 'write_file' }, { type: 'tool', id, name: 'write_file', path, done: true })
  }
  const end = async () => {
    await say({ type: 'done', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } })
    await read('window.__end()')
    await until(`!${running}`, 5000)
  }

  // The chat alone, and the page lands before the part it imports: the preview cannot serve it
  // yet, so the chat stays alone — given the listing's answer, and the time a slide would take.
  await open(STUB)
  await send('a tip splitter')
  const asked = page.waitForResponse((r) => r.url().endsWith('/api/projects'))
  await writes('src/Home.tsx', "import { Total } from './Total'\n\nexport default function Home() {\n  return <Total />\n}\n")
  await asked
  await until(framed, 3000)
  const early = await read(framed)
  check(early === 'false', `browser: a first build's page written before the part it imports does not slide in: the preview cannot serve it yet (${early})`)
  // A listing asked after one more write, the part still missing, is held — answered, built:
  // false, only once a newer one has said built and the preview has slid in. Late as it is, it
  // must not land: the frame, once in, stays in whatever the listing says, so it is the
  // composer, which reads `built` as it stands, that tells.
  let stale: unknown
  let release = () => {}
  await page.route(
    '**/api/projects',
    async (r) => {
      const answer = await r.fetch({ headers: { ...r.request().headers(), ...headers } })
      stale = r.request()
      await new Promise<void>((go) => (release = go))
      await r.fulfill({ response: answer })
    },
    { times: 1 },
  )
  await writes('src/notes.md', 'what each pays\n')
  for (const by = Date.now() + 5000; !stale && Date.now() < by; ) await Bun.sleep(50)
  await writes('src/Total.tsx', 'export function Total() {\n  return <p>Each pays 25.00</p>\n}\n')
  await until(framed, 5000)
  const slid = JSON.stringify([await read(framed), await read(running)])
  check(slid === '["true","true"]', `browser: once the part is on disk the preview slides in, the turn still running (${slid})`)
  const answered = page.waitForResponse((r) => r.request() === stale, { timeout: 5000 }).catch(() => null)
  release()
  await answered
  await frames()
  const keptIn = JSON.stringify([!!stale, await read(framed), await read(`${message}.placeholder`)])
  check(
    keptIn === '[true,"true","make the heading say…"]',
    `browser: and a listing asked before that and answered after it, built: false, does not land: the workspace stays built (${keptIn})`,
  )
  // A later listing that does say unbuilt — the page put back as the template's, which a stubbed
  // turn's end reports, having no commit to make — leaves the frame in: once in, it stays.
  await Bun.write(home, template)
  const listedAtEnd = page.waitForResponse((r) => r.url().endsWith('/api/projects'))
  await end()
  await listedAtEnd
  await frames()
  const stays = JSON.stringify([await read(`${message}.placeholder`), await read(framed)])
  check(stays === '["send a follow-up…","true"]', `browser: and a later listing that says unbuilt leaves the frame in, once it is in (${stays})`)

  // Reading Artefacts as the first build lands: the pane stays, and the Preview chip blinks, said
  // in a status for a screen reader, until it is opened.
  await Bun.write(home, template)
  await rm(join(dir, 'src/Total.tsx'), { force: true })
  await rm(join(dir, 'src/notes.md'), { force: true })
  await open(STUB)
  await read(`${chip('Artefacts')}.click()`)
  await until(`${chip('Artefacts')}.getAttribute('aria-pressed') === 'true'`)
  await send('the same, read beside the plan')
  await writes('src/Home.tsx', 'export default function Home() {\n  return <h1>Tip splitter</h1>\n}\n')
  await until(`!!${chip('Preview')}`, 5000)
  await frames()
  const blinking = `getComputedStyle(${chip('Preview')}.querySelector('svg')).animationName`
  const told = `[...document.querySelectorAll('[role="status"]')].some((s) => s.textContent.includes('ready in Preview'))`
  const beside = await read(`JSON.stringify([${chip('Artefacts')}.getAttribute('aria-pressed'), ${blinking}, ${told}])`)
  check(beside === '["true","blink",true]', `browser: reading Artefacts as the first build lands, the pane stays and the Preview chip blinks, said in a status (${beside})`)
  await read(`${chip('Preview')}.click()`)
  await until(framed, 5000)
  const shown = await read(`JSON.stringify([${chip('Preview')}.getAttribute('aria-pressed'), ${blinking}, ${told}, ${framed}])`)
  check(shown === '["true","none",false,true]', `browser: and the chip opens the preview, which ends the blink (${shown})`)
  await end()

  // A first build only watched — the page reloaded mid-turn — sends no writes down a stream: the
  // workspace asks for the listing itself while the turn runs, and the preview slides in as
  // Home.tsx lands, not at the turn's end.
  await Bun.write(home, template)
  await open(WATCH)
  await until(running, 5000)
  await Bun.write(home, 'export default function Home() {\n  return <h1>Watched build</h1>\n}\n')
  await until(framed, 8000)
  const watched = JSON.stringify([await read(framed), await read(running)])
  check(watched === '["true","true"]', `browser: a first build only watched slides in as Home.tsx lands, the turn still running (${watched})`)
  await read('window.__finish()')
  await until(`!${running}`, 5000)

  // ── a preview check_app started (#87) ───────────────────────────────────
  // A built project whose preview is stopped — a dev restart stops them all — and a turn whose check_app
  // starts it. The server's part, the start, is made here with the route's own function (startPreview, as
  // the tool calls it) between the row's announce and its settling, as the server's would be; the pane's
  // part is what is checked: the app in the frame as the row settles, the turn still running, no Start.
  await Bun.spawn(['git', '-c', 'user.name=check', '-c', 'user.email=check@localhost', 'commit', '-qam', 'turn 1: the first build'], { cwd: dir }).exited
  await api(`/api/projects/${slug}/stop`, { method: 'POST' })
  const startButton = `[...document.querySelectorAll('#ab-preview button')].some((b) => b.textContent === 'start preview')`
  await open(STUB)
  await until(startButton, 5000)
  const stoppedPane = await read(`JSON.stringify([${startButton}, ${framed}])`)
  await send('check the page')
  await say({ type: 'tool', id: 'check-87', name: 'check_app' })
  const startedThere = (await api(`/api/projects/${slug}/start`, { method: 'POST' })).status
  await say({ type: 'tool', id: 'check-87', name: 'check_app', path: '/', done: true })
  await until(`${framed} && !${startButton}`, 5000)
  const checkedPane = await read(`JSON.stringify([${framed}, ${startButton}, ${running}])`)
  await end()
  check(
    stoppedPane === '[true,false]' && startedThere === 200 && checkedPane === '[true,false,true]',
    `browser: a stopped preview that check_app starts is in the frame as its row settles, the turn still running, and Start is gone (stopped ${stoppedPane}, start ${startedThere}, settled ${checkedPane})`,
  )
  // The same turn only watched — the page reloaded mid-turn — has no rows: the listing is asked for while
  // the preview is stopped, and the app comes in within a poll of the start, not at the turn's end.
  await api(`/api/projects/${slug}/stop`, { method: 'POST' })
  await open(WATCH)
  await until(`${running} && ${startButton}`, 5000)
  const watchedStopped = await read(`JSON.stringify([${startButton}, ${framed}])`)
  const startedWatched = (await api(`/api/projects/${slug}/start`, { method: 'POST' })).status
  await until(`${framed} && !${startButton}`, 8000)
  const watchedPane = await read(`JSON.stringify([${framed}, ${startButton}, ${running}])`)
  await read('window.__finish()')
  await until(`!${running}`, 5000)
  check(
    watchedStopped === '[true,false]' && startedWatched === 200 && watchedPane === '[true,false,true]',
    `browser: and in a turn only watched, the started preview is in the frame while the turn still runs (stopped ${watchedStopped}, start ${startedWatched}, then ${watchedPane})`,
  )

  // ── a build its money stopped mid-plan (#112) ───────────────────────────
  // The turn ends on the builder's own words and the note that says where the plan got to, as
  // chat() ends one (closer): Go on under the note, the same line above the preview, and both go
  // once Go on has started the next turn.
  const stopNote = '⚠ Step 1 of 5 built, 4 left, step 2 in progress. The builder spent $0.62 of the $0.50 one message may spend.'
  const goOn = `[...document.querySelectorAll('#ab-chat button')].find((b) => b.textContent === 'Go on')`
  const stopLine = `[...document.querySelectorAll('#ab-preview p')].find((p) => p.textContent === ${JSON.stringify(stopNote)})`
  await open(STUB)
  await send('Build it')
  await say({ type: 'text', text: 'The stage is built. Faces, outfits, the card and saving are left.' }, { type: 'note', text: stopNote, after: true })
  await end()
  await until(`!!${goOn} && !!${stopLine}`, 5000)
  const stoppedAt = await read(`JSON.stringify([${goOn}?.previousElementSibling?.textContent, !!${stopLine}, ${framed}])`)
  const lastTurns = stoppedAt === JSON.stringify([stopNote, true, true]) ? '' : await read(`JSON.stringify([${running}, [...document.querySelectorAll('#ab-chat .space-y-5 > *')].slice(-3).map((e) => e.textContent.slice(0, 60))])`)
  check(
    stoppedAt === JSON.stringify([stopNote, true, true]),
    `browser: a turn its budget ended mid-plan shows 'Step 1 of 5 built' with Go on under it, and the same line above the preview (${stoppedAt}${lastTurns && `; ${lastTurns}`})`,
  )
  // On a phone: the note wraps whole, Go on is on the screen, nothing scrolls sideways.
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await until('innerWidth === 390')
  await frames()
  const phoneStop = await read(
    `JSON.stringify([((r) => r.left >= 0 && r.right <= innerWidth && r.height >= 44)(${goOn}.getBoundingClientRect()), ((p) => p.scrollWidth <= p.clientWidth)(${goOn}.previousElementSibling), document.documentElement.scrollWidth - document.documentElement.clientWidth])`,
  )
  await cdp.send('Emulation.clearDeviceMetricsOverride')
  await page.setViewportSize({ width: 800, height: 600 })
  await until('innerWidth === 800')
  check(phoneStop === '[true,true,0]', `browser: at 390 px the line and its button fit without sideways scroll (${phoneStop})`)
  await read(`window.__say = undefined; ${goOn}.click()`)
  await until(`typeof window.__say === 'function'`)
  const wentOn = await read(`JSON.stringify([window.__sent?.message, !!${goOn}, !!${stopLine}])`)
  await end()
  check(
    wentOn === JSON.stringify([GO_ON, false, false]),
    `browser: Go on sends the message that continues the build, and the next turn takes the button and the preview's line away (${wentOn})`,
  )

  // ── a build's own ceiling (#112, contract 2) ────────────────────────────
  // The plan's card as the server words it (planCard), one approval per ceiling; the answer goes with
  // its card's id; and once the server has kept the ceiling, Artefacts shows it beside the plan's
  // count, following the `spent` events' build figure as the turn books it.
  const plan3 = { steps: ['Stage', 'Face', 'Outfits'].map((title) => ({ title, contract: `builds the ${title.toLowerCase()}`, status: 'pending' })) }
  const planAsked = { question: 'Build the plan as it stands?', header: 'Plan', options: [{ label: 'Build it (recommended)' }, { label: 'Change the plan' }], multiSelect: false }
  const ceilings = `[...document.querySelectorAll('#ab-chat form fieldset label')]`
  await send('a character creator')
  await say({ type: 'ask', id: 'plan-card', questions: planCard([planAsked], 'plan', null), plan: plan3 })
  await end()
  await until(`${ceilings}.length === 5`, 5000)
  const ceilingsOffered = await read(`JSON.stringify(${ceilings}.map((l) => l.querySelector('span span').textContent))`)
  check(
    ceilingsOffered === JSON.stringify(['Build it, up to $5', 'Build it, up to $10 (recommended)', 'Build it, up to $20', 'Build it, up to $50', 'Change the plan']),
    `browser: the plan card lists Build it up to $5, $10, $20, $50 and Change the plan (${ceilingsOffered})`,
  )
  // Typed in the composer below the card and not sent: the card's Send answers the card only, and the
  // composer keeps it. It used to be erased unsent (review of the harness stack, 2026-09-26).
  const unsent = 'and a dark mode, later'
  await read(
    `Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(${message}, ${JSON.stringify(unsent)}); ${message}.dispatchEvent(new Event('input', { bubbles: true }))`,
  )
  await until(`${message}.form.querySelector('button[aria-label="send"]')?.disabled === false`)
  await read(`window.__say = undefined; ${ceilings}[1].querySelector('input').click()`)
  await read(`${ceilings}[1].closest('form').querySelector('button[type="submit"]').click()`)
  await until(`typeof window.__say === 'function'`)
  const answeredWith = await read('JSON.stringify(window.__sent)')
  const keptWhileRunning = await read(`${message}.value`)
  // What the server keeps on that answer, before its first request (server/build.ts).
  await Bun.write(join(dir, '.apps-builder/plan.json'), JSON.stringify(plan3))
  await Bun.write(join(dir, '.apps-builder/build.json'), JSON.stringify({ ceiling: 10, spent: 0, titles: plan3.steps.map((s) => s.title) }))
  const planHead = `[...document.querySelectorAll('#ab-preview h2')].find((h) => h.textContent.startsWith('Plan'))?.textContent`
  await read(`${chip('Artefacts')}.click()`)
  await until(`(${planHead} ?? '').includes('of $10')`, 5000)
  const chosen = await read(planHead)
  await say({ type: 'spent', usd: 1.5, build: 1.25 })
  await until(`(${planHead} ?? '').includes('$1.25 of $10')`, 3000)
  const followed = await read(planHead)
  await end()
  check(
    answeredWith === JSON.stringify({ message: 'Build the plan as it stands? → Build it, up to $10 (recommended)', ask: 'plan-card' }) &&
      chosen === 'Plan · 0 of 3 done · $0.00 of $10' && followed === 'Plan · 0 of 3 done · $1.25 of $10',
    `browser: Artefacts shows $0.00 of $10 after the choice, and the figure follows the spend counter (${answeredWith}, ${chosen} -> ${followed})`,
  )
  const draftKept = JSON.stringify([keptWhileRunning, await read(`${message}.value`), answeredWith.includes(unsent)])
  check(
    draftKept === JSON.stringify([unsent, unsent, false]),
    `browser: what was typed below the card stays in the composer, unsent, while the answer's turn runs and after it (${draftKept})`,
  )
  await read(`${chip('Preview')}.click()`)
  await rm(join(dir, '.apps-builder/plan.json'), { force: true })
  await rm(join(dir, '.apps-builder/build.json'), { force: true })

  // With a likely cost (contract 3), the ceiling above it comes first, recommended, saying the cost.
  await send('a character creator, priced')
  await say({ type: 'ask', id: 'priced-card', questions: planCard([planAsked], 'plan', null, { usd: 7, from: 34, steps: 5, model: 'anthropic/claude-opus-5.5', effort: 'medium' }), plan: plan3 })
  await end()
  await until(`${ceilings}.length === 5`, 5000)
  const priced = await read(`JSON.stringify([${ceilings}[0].querySelector('span span').textContent, ${ceilings}[0].querySelector('span span.text-sm')?.textContent])`)
  check(
    priced === JSON.stringify(['Build it, up to $10 (recommended)', 'Likely cost: about $7 (5 steps, claude-opus-5.5 building at medium; from 34 steps built here).']),
    `browser: the card shows Likely cost, with the recommended ceiling first (${priced})`,
  )

  // ── a look's screenshot, in its row (#114) ─────────────────────────────
  // A check_app row that looked opens on the picture the server kept for its call: what the builder saw.
  // One whose picture is not there (gone, or a look from before pictures were kept) says so. Opened while
  // the turn runs: a row is drawn from its event, and its picture asked for by the call's id.
  await mkdir(join(dir, '.apps-builder/looks'), { recursive: true })
  await Bun.write(join(dir, '.apps-builder/looks/look-kept.jpg'), await page.screenshot({ type: 'jpeg', quality: 70 }))
  await send('make the Greet button pill-shaped')
  await say(
    { type: 'tool', id: 'look-kept', name: 'check_app', path: '/ · look', done: true },
    { type: 'tool', id: 'look-gone', name: 'check_app', path: '/ · mobile · look', done: true },
  )
  const lookRow = (label: string) => `[...document.querySelectorAll('#ab-chat li')].find((l) => l.textContent.startsWith(${JSON.stringify(label)}))`
  const keptRow = lookRow('check app / · look')
  const goneRow = lookRow('check app / · mobile · look')
  await until(`!!${keptRow} && !!${goneRow}`, 5000)
  await read(`${keptRow}.querySelector('button').click()`)
  const keptShot = `${keptRow}.querySelector('[role="region"] img')`
  await until(`!!${keptShot} && ${keptShot}.complete && ${keptShot}.naturalWidth > 0`, 5000)
  const shownShot = await read(
    `JSON.stringify([${keptRow}.querySelector('button').getAttribute('aria-expanded'), ${keptShot}.naturalWidth > 0, ${keptShot}.getAttribute('src'), ${keptShot}.getBoundingClientRect().width <= ${keptRow}.getBoundingClientRect().width])`,
  )
  check(
    shownShot === JSON.stringify(['true', true, `/api/projects/${slug}/looks/look-kept`, true]),
    `browser: an expanded check_app row with a look shows its screenshot (${shownShot})`,
  )
  await read(`${goneRow}.querySelector('button').click()`)
  await until(`${goneRow}.textContent.includes('screenshot no longer kept')`, 5000)
  const goneShot = await read(
    `JSON.stringify([${goneRow}.querySelector('button').getAttribute('aria-expanded'), ${goneRow}.querySelector('[role="region"]').textContent, !!${goneRow}.querySelector('img')])`,
  )
  check(
    goneShot === '["true","screenshot no longer kept",false]',
    `browser: a row whose picture is no longer there says screenshot no longer kept (${goneShot})`,
  )
  await end()

  // ── the credit left on OpenRouter, less than a message may spend (#109) ─
  // $1.37 left, and the project at the house's $2 a message: a line above the composer names both,
  // links to OpenRouter's credits page, and stops nothing.
  credit = { left: 1.37, of: 'account', at: new Date().toISOString() }
  const lowCredit = `[...document.querySelectorAll('form p')].find((p) => p.textContent.includes('left on OpenRouter'))`
  await open(STUB)
  await until(`!!${lowCredit}`, 5000)
  const warned = await read(
    `JSON.stringify([${lowCredit}?.textContent, ${lowCredit}?.querySelector('a')?.href, ${lowCredit}?.querySelector('a')?.target, ${lowCredit}?.nextElementSibling.contains(${message})])`,
  )
  await send('sent past the warning')
  const sentPast = await read(`typeof window.__say === 'function'`)
  await end()
  check(
    warned ===
      JSON.stringify([
        '$1.37 left on OpenRouter, less than the $2 one message may spend here. The builder may stop mid-turn when it runs out. Add credit',
        'https://openrouter.ai/settings/credits',
        '_blank',
        true,
      ]) && sentPast === 'true',
    `browser: with $1.37 left and $2 a message, a line above the composer names both, and a message still sends (${warned}, sent ${sentPast})`,
  )

  // It follows the spend per message without a reload: $1 a message is less than $1.37, and $2 is not.
  await read(byLabel('More'))
  await read(`${labelled('Harness')}.click()`)
  /** A Spend per message button, by the figure it starts with: the default's says "$2 (default)". */
  const spend = (d: string) =>
    `[...document.querySelectorAll('[role="group"][aria-label="spend per message"] button')].find((b) => b.textContent.startsWith(${JSON.stringify(d)}))`
  await until(`!!${spend('$1')}`)
  await read(`${spend('$1')}.click()`)
  await until(`!${lowCredit}`, 5000)
  const atOne = await read(`!${lowCredit}`)
  await read(`${spend('$2')}.click()`)
  await until(`!!${lowCredit}`, 5000)
  const atTwo = await read(`!!${lowCredit}`)
  check(atOne === 'true' && atTwo === 'true', `browser: set to $1 a message in More › Harness, the line goes; set back to $2, it comes back (gone ${atOne}, back ${atTwo})`)

  // Build at the planned effort (#112, contract 4), in the same pane: off at first; switched on, it is
  // saved in project.json and still on after a reload. Then off again, for what follows.
  const plannedSwitch = `[...document.querySelectorAll('label')].find((l) => l.textContent.includes('Build at the planned effort'))?.querySelector('input[role="switch"]')`
  const patched = () => page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().endsWith(`/api/projects/${slug}`))
  const plannedAtFirst = await read(`JSON.stringify([!!${plannedSwitch}, ${plannedSwitch}?.checked])`)
  let saving = patched()
  await read(`${plannedSwitch}.click()`)
  await saving
  const plannedStored = JSON.parse(await Bun.file(join(dir, '.apps-builder/project.json')).text()).plannedEffort
  await open(STUB)
  await read(byLabel('More'))
  await read(`${labelled('Harness')}.click()`)
  await until(`!!${plannedSwitch}`)
  const plannedAfter = await read(`${plannedSwitch}.checked`)
  saving = patched()
  await read(`${plannedSwitch}.click()`)
  await saving
  check(
    plannedAtFirst === '[true,false]' && plannedStored === true && plannedAfter === 'true',
    `browser: More › Harness shows Build at the planned effort, off; turned on, it stays on after a reload (${plannedAtFirst}, stored ${plannedStored}, after ${plannedAfter})`,
  )

  // On a phone: the line wraps, nothing in it is cut off, and the composer still fits.
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true })
  await until('innerWidth === 390')
  await frames()
  const phoneLine = await read(
    `JSON.stringify([${lowCredit}.scrollWidth <= ${lowCredit}.clientWidth, ${lowCredit}.getBoundingClientRect().width <= innerWidth, ${message}.form.scrollWidth <= ${message}.form.clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth])`,
  )
  await cdp.send('Emulation.clearDeviceMetricsOverride')
  await page.setViewportSize({ width: 800, height: 600 })
  await until('innerWidth === 800')
  check(phoneLine === '[true,true,true,0]', `browser: at 390 px the line reads whole, and the composer still fits without sideways scroll (${phoneLine})`)

  // The start page's first message starts a build too: the same line, against the draft's $2.
  await read(`${labelled('‹ Projects')}.click()`)
  await until(`!!${field}`)
  await read(`${field}.form.querySelector('button').click()`)
  await until(`!!document.querySelector('textarea[aria-label="what to build"]')`)
  await until(`!!${lowCredit}`, 5000)
  const startWarned = await read(`JSON.stringify([${lowCredit}?.textContent.startsWith('$1.37 left on OpenRouter, less than the $2 one message'), ${lowCredit}?.nextElementSibling.contains(document.querySelector('textarea[aria-label="what to build"]'))])`)
  check(startWarned === '[true,true]', `browser: the start page shows the line against its draft's $2 (${startWarned})`)
  await read(`${labelled('‹ Projects')}.click()`)
  await until(`!!${field}`)

  // ── the credit left on OpenRouter, unknown (#109) ───────────────────────
  // No key, or OpenRouter did not answer: neither the projects header nor the bar shows a figure,
  // and nothing else changes. Each read is waited for, so a figure that is absent is absent for it.
  credit = { left: null }
  const creditRead = () => page.waitForResponse((r) => r.url().endsWith('/api/credit'))
  let credited = creditRead()
  await page.reload()
  await credited
  await until(`!!document.querySelector('li button[aria-label="open ${slug}"]')`, 10_000)
  await frames()
  const unknownHeader = await read(`JSON.stringify([!!document.querySelector('header button[title^="version"]'), !!${headerCredit}])`)
  credited = creditRead()
  await read(`document.querySelector('li button[aria-label="open ${slug}"]').click()`)
  await credited
  await until(`!!${message}`, 10_000)
  await frames()
  const unknownBar = await read(`JSON.stringify([!!document.querySelector('header span[title$="turns"]'), !!${barCredit}])`)
  check(
    unknownHeader === '[true,false]' && unknownBar === '[true,false]' && errors.length === 0,
    `browser: with the credit unknown, neither place shows it, and no console error (header ${unknownHeader}, bar ${unknownBar}${errors.length ? `, ${errors[0]}` : ''})`,
  )
  const unknownLine = await read(`JSON.stringify([!!${message}, !!${lowCredit}])`)
  check(unknownLine === '[true,false]', `browser: with the credit unknown, no line above the composer (${unknownLine})`)
  await api(`/api/projects/${slug}`, { method: 'DELETE' })

  // ── the describer the start page proposes (review of the harness stack, 2026-09-26) ──
  // More › Settings over the start page's draft, the catalog SIGHTED's, loaded first after a reload: the
  // client keeps the first one it gets. On the house default, which cannot see, the describer is the
  // house's. A model that can see needs none. One that cannot, picked next, is proposed the house's
  // describer, not the cheapest model that can see, and the draft keeps it for the create. Back to the
  // house default, the describer is the house's again and the draft holds none.
  const looker = ((await (await api('/api/house')).json()) as { defaultLookModel: string }).defaultLookModel
  await page.reload()
  await until(`!!${field}`, 10_000)
  await read(SIGHTED)
  await read(`${field}.form.querySelector('button').click()`)
  await until(`!!document.querySelector('textarea[aria-label="what to build"]')`)
  await read(`${labelled('More')}.click()`)
  await until(`!!document.querySelector('dialog[open] h2')`)
  await read(`${labelled('Settings')}.click()`)
  const changeModel = `[...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent === 'Change model')`
  await until(`!!${changeModel}`, 10_000)
  /** [the describer's line: its id and its note, [] for none set, null with no such section; the draft's model and describer]. */
  const described = `JSON.stringify([
    ((s) => !s ? null : [...(s.querySelector('.font-mono')?.parentElement.children ?? [])].slice(0, 2).map((n) => n.textContent))(
      [...document.querySelectorAll('dialog[open] section')].find((s) => s.querySelector('h3')?.textContent === 'Screenshot describer')),
    ((d) => [d.model ?? null, d.lookModel ?? null])(JSON.parse(localStorage.getItem('ab-start-settings') ?? '{}')),
  ])`
  const row = (id: string) => `[...document.querySelectorAll('dialog[open] li button')].find((b) => b.querySelector('.font-mono')?.textContent === ${JSON.stringify(id)})`
  const pickModel = async (id: string) => {
    await read(`${changeModel}.click()`)
    await until(`!!${row(id)}`)
    await read(`${row(id)}.click()`)
  }
  const atHouse = JSON.stringify([[looker, '(house default)'], [null, null]])
  await until(`${described} === ${JSON.stringify(atHouse)}`, 5000)
  const startedAt = await read(described)
  await pickModel('check/cheapest-that-sees')
  await until(`JSON.parse(${described})[1][0] === 'check/cheapest-that-sees'`)
  const sees = await read(described)
  await pickModel('check/text-only')
  await until(`JSON.parse(${described})[1][0] === 'check/text-only'`)
  const proposed = await read(described)
  await read(`[...document.querySelectorAll('dialog[open] button')].find((b) => b.textContent.startsWith('Back to the house default')).click()`)
  await until(`JSON.parse(${described})[1][0] === null`)
  const backAtHouse = await read(described)
  check(
    startedAt === atHouse && sees === JSON.stringify([null, ['check/cheapest-that-sees', null]]) &&
      proposed === JSON.stringify([[looker, '(proposed)'], ['check/text-only', looker]]) && backAtHouse === atHouse,
    `browser: on the start page, a model that cannot see is proposed the house describer, ${looker}, not the cheapest that sees, and back to the house default the draft holds none (${startedAt} -> ${sees} -> ${proposed} -> ${backAtHouse})`,
  )
  await read(`document.querySelector('dialog[open] button[aria-label="close"]').click()`)
}
