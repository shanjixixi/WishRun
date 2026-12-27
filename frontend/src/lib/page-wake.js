// #481 「The page is in front of the user again」, whichever way the browser says it.
//
//   visibilitychange  another tab or app was in front, the screen was locked
//   pageshow          restored from the back/forward cache, which freezes the page as it was
//   focus             the window was visible all along, or a browser that sends nothing better
//   online            the network is back; connections from before it went are usually dead
//
// Several of them come for one return. The first gets the time spent away, the others count as 0 ms away: a listener
// may be told twice, but it can tell the long absence only once.
// Plain ES module without React; without a document (`node --test`, server rendering) nothing is ever announced.

const listeners = new Set()
let awaySince = 0
let offlineSince = 0
let unlisten = null

const hidden = () => document.visibilityState === 'hidden'

function announce(networkBack) {
  // Wall clock on purpose: performance.now() may stand still while the device sleeps.
  const now = Date.now()
  const since = networkBack ? offlineSince : awaySince
  if (networkBack) offlineSince = 0
  else awaySince = 0
  // Math.abs: a clock that was set back meanwhile must not turn a night into a negative blink.
  const wake = { awayMs: since ? Math.abs(now - since) : 0, networkBack }
  for (const fn of [...listeners]) {
    try { fn(wake) } catch {}
  }
}

const leave = () => { awaySince ||= Date.now() }
const back = () => { if (!hidden()) announce(false) }

function listen() {
  const events = [
    [document, 'visibilitychange', () => (hidden() ? leave() : back())],
    [window, 'pagehide', leave],
    [window, 'pageshow', back],
    [window, 'focus', back],
    [window, 'offline', () => { offlineSince ||= Date.now() }],
    [window, 'online', () => announce(true)],
  ]
  awaySince = hidden() ? Date.now() : 0
  offlineSince = 0
  for (const [target, type, fn] of events) target.addEventListener(type, fn)
  return () => { for (const [target, type, fn] of events) target.removeEventListener(type, fn) }
}

/** Calls `fn({ awayMs, networkBack })` whenever the page may have missed something. Returns the unsubscribe function. */
export function onPageWake(fn) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return () => {}
  listeners.add(fn)
  unlisten ??= listen()
  return () => {
    listeners.delete(fn)
    if (listeners.size) return
    unlisten?.()
    unlisten = null
  }
}
