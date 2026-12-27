// #481 A page that stays open for days outlives the kernel it was loaded from. When the kernel comes back with another
// frontend build, the page loads that one by itself, but only while nothing the user typed would be lost.
//
// Page and kernel name their builds the same way: the <meta> that frontend/build.mjs writes into index.html. The kernel
// sends its name with every heartbeat (src/server.mjs). A restart without a frontend change names the same build, and
// the page stays as it is.
import { WEB_BUILD_META } from '../../../src/shared/stream-heartbeat.mjs'
import { currentKernel, hasWritesInFlight, subscribeKernel } from './api.js'

const RELOADED_FOR_KEY = 'infinite-code:reloaded-for-build'
const RESUME_KEY = 'infinite-code:resume'
/** The page may be gone for a moment only: what it showed an hour ago is not where the user left off. */
const RESUME_MS = 60_000
const RECHECK_MS = 1000

const session = () => { try { return window.sessionStorage } catch { return null } }

/** The build this page was loaded from, '' for one without a name (`npm run build:web -- --watch`). */
export function pageBuild(doc = globalThis.document) {
  return doc?.querySelector?.(`meta[name="${WEB_BUILD_META}"]`)?.getAttribute('content') || ''
}

/** Whether the page has already loaded the frontend the kernel serves by itself: nobody has to be asked to reload it. */
export function pageLoadedItself(storage = session()) {
  const build = pageBuild()
  try {
    return Boolean(build) && currentKernel()?.webBuild === build && storage.getItem(RELOADED_FOR_KEY) === build
  } catch {
    return false
  }
}

// ---- What a reload would lose ------------------------------------------------------------------------------------

const TEXT_FIELD = 'textarea, input:not([type]), input:is([type="text"], [type="search"], [type="url"], [type="number"], [type="password"], [type="email"], [type="date"], [type="time"], [type="datetime-local"]), [contenteditable="true"]'
const DIALOG = '[role="dialog"], [role="alertdialog"]'
const edited = new Set() // fields the user changed on this page
const holds = new Set() // what else is unsaved, by name

/** Notes every field the user changes. Returns the function that stops it. */
export function watchEdits(doc = document) {
  const note = e => { if (e.target instanceof Element) edited.add(e.target) }
  doc.addEventListener('input', note, true)
  return () => doc.removeEventListener('input', note, true)
}

/**
 * For input the fields on screen do not show: `on` holds the page until it is false again. A view that tells when it is
 * saved also settles the fields it still shows.
 */
export function holdPage(name, on, { settles = '' } = {}) {
  if (on) holds.add(name)
  else holds.delete(name)
  if (on || !settles) return
  for (const el of edited) if (el.closest(settles)) edited.delete(el)
}

function isUnsaved(el, doc) {
  const text = el.matches(TEXT_FIELD)
  // A tick or a choice counts in a form. Outside of one it was saved when it was made.
  if (!text) return Boolean(el.closest(DIALOG))
  // The words of a filter are worth nothing once the list was read, except while they are being typed.
  if (el.type === 'search' && el !== doc.activeElement) return false
  return Boolean(String(el.value ?? el.textContent).trim())
}

export function hasUnsavedInput(doc = document) {
  if (holds.size || hasWritesInFlight()) return true
  // Drafts are stored and would survive, but a sentence does not disappear from under the caret either.
  if (doc.querySelector('[data-testid="chat-composer-input"]')?.value.trim()) return true
  if (doc.querySelector('[data-testid="composer-ref-cards"], .ic-composer .ic-attach-chip')) return true
  for (const el of edited) {
    if (!el.isConnected) edited.delete(el) // the form was sent or closed
    else if (isUnsaved(el, doc)) return true
  }
  return false
}

// ---- Where the user is ---------------------------------------------------------------------------------------------

const places = new Map() // name -> what tells where the user is in that view
let left = {} // what the page before this one kept, by name

/** `read` tells where the user is in a view, for the page that comes next. Returns the function that ends it. */
export function keepPlace(name, read) {
  places.set(name, read)
  return () => { if (places.get(name) === read) places.delete(name) }
}

/** What `keepPlace` kept under this name before the page reloaded itself, once; null when there is nothing. */
export function takePlace(name) {
  const place = Date.now() - left.at < RESUME_MS ? left.places?.[name] : null
  if (left.places) delete left.places[name]
  return place ?? null
}

// ---- The reload --------------------------------------------------------------------------------------------------

/**
 * Follows the kernel's frontend build for as long as the page is open.
 *   onWait()    a new build is there, but the page holds unsaved input. Called once per build; the page loads the build
 *               as soon as the input was sent, saved or cleared
 *   resume()    where the user is, for the page that comes next (takeResume). What single views keep goes along (keepPlace)
 * One reload per build: should the page still be another one afterwards, it stays, instead of loading for ever.
 */
export function followWebBuild({
  resume = () => null, onWait = () => {}, unsaved = hasUnsavedInput, reload = () => window.location.reload(),
  build = pageBuild(), storage = session(),
}) {
  let wanted = ''
  let timer = null

  const settle = () => {
    clearTimeout(timer)
    timer = null
    if (!wanted) return
    if (unsaved()) {
      timer = setTimeout(settle, RECHECK_MS)
      return
    }
    try {
      storage.setItem(RELOADED_FOR_KEY, wanted)
      const kept = Object.fromEntries([...places].map(([name, read]) => [name, read()]))
      storage.setItem(RESUME_KEY, JSON.stringify({ ...resume(), places: kept, at: Date.now() }))
    } catch {
      return // without the note nothing would stop a second reload
    }
    wanted = ''
    reload()
  }

  const unsubscribe = subscribeKernel(({ webBuild }) => {
    if (!build || !webBuild) return
    let next = webBuild === build ? '' : webBuild
    try { if (next && storage.getItem(RELOADED_FOR_KEY) === next) next = '' } catch { next = '' }
    if (next === wanted) return
    wanted = next
    if (wanted && unsaved()) onWait()
    settle()
  })
  return () => {
    wanted = ''
    clearTimeout(timer)
    unsubscribe()
  }
}

/** Where the user was when the page reloaded itself, once; {} after any other load. The views get theirs by takePlace. */
export function takeResume(storage = session()) {
  left = {}
  try {
    const saved = JSON.parse(storage.getItem(RESUME_KEY))
    storage.removeItem(RESUME_KEY)
    if (saved && Date.now() - saved.at < RESUME_MS) left = saved
  } catch {}
  return left
}
