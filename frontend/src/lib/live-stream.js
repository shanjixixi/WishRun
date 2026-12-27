// #481 One EventSource connection that notices when it is dead and replaces itself.
//
// A phone that sleeps, a closed laptop lid or a change of network can drop the TCP connection without telling the
// browser: readyState stays OPEN, onerror never comes and neither does any other frame. The kernel sends a heartbeat the
// page can see (src/shared/stream-heartbeat.mjs), so silence means something. The connection is replaced
//   - when nothing has arrived for SILENT_MS;
//   - when the page comes back (`wake`, from lib/page-wake.js) and it is down, stuck, or missed a heartbeat.
//
// Silence is wall-clock time (Date.now()). performance.now() may stand still while the device sleeps, and the time asleep
// is what counts. A frozen page runs no timer, which is why `wake` looks by itself; a page that is merely hidden still
// receives frames, so its silence is as good a sign as that of a visible one. A clock that is set, forwards or back,
// looks like silence: at worst that costs one reconnect.
//
// Every connection answers only for itself. What a replaced one still delivers (an onerror that was already queued, a
// late frame) is dropped, so it can neither close its successor nor report it as down.
import { SSE_HEARTBEAT_MS, WB_HEARTBEAT_TYPE, withHeartbeatFrames } from '../../../src/shared/stream-heartbeat.mjs'

export const SILENT_MS = 2.5 * SSE_HEARTBEAT_MS
/** After the page came back one missed heartbeat is enough. The tenth is for a heartbeat that is on its way. */
export const WAKE_SILENT_MS = Math.round(1.1 * SSE_HEARTBEAT_MS)
/**
 * An attempt that neither opens nor fails is given up after this. When the page comes back, sooner: the browser may have
 * sent it over an idle connection from before, which is just as dead.
 */
export const CONNECT_TIMEOUT_MS = 10_000
export const WAKE_CONNECT_MS = 3_000
/** A connection that lasted this long was a good one: the next failure starts with the shortest delay again. */
const STABLE_MS = 5_000

/** In front of the user: a kernel that answers again is found within a second. */
export const VISIBLE_RETRY_MS = Object.freeze([400, 800, 1000])
/** Hidden: the stream still carries desktop notifications, so it is retried, but seldom. */
export const HIDDEN_RETRY_MS = Object.freeze([2500, 5000, 10_000, 15_000])
/** A kernel that is gone this long is not in the middle of a restart. */
export const LONG_OUTAGE_MS = 5 * 60_000
export const LONG_OUTAGE_RETRY_MS = 2500

const at = (delays, attempt) => delays[Math.min(attempt, delays.length - 1)]

export function workbenchRetryDelay(attempt, { hidden = false, downMs = 0 } = {}) {
  if (hidden) return at(HIDDEN_RETRY_MS, attempt)
  return downMs > LONG_OUTAGE_MS ? LONG_OUTAGE_RETRY_MS : at(VISIBLE_RETRY_MS, attempt)
}

const CLOSED = 2 // EventSource.CLOSED

/**
 *   begin()                 called for every connection; what it returns comes with each frame of that connection
 *   onFrame(frame, begun)   a frame of the kernel, parsed. Never a heartbeat
 *   onHeartbeat(frame)      { at, instanceId, webBuild }: the first one comes right after the connection opens
 *   onOpen()                the connection is up
 *   onDown({ error, woken })  it is not, and frames may have been lost. `error` false: it was replaced, without an
 *                           onerror; `woken`: because the page came back
 *   retryDelay(attempt, { hidden, downMs })  how long to wait after a failure
 */
export function createLiveStream({
  url, EventSourceImpl, retryDelay = workbenchRetryDelay,
  begin, onFrame, onHeartbeat, onOpen, onDown,
}) {
  const Source = EventSourceImpl || globalThis.EventSource
  let source = null
  let closed = false
  let opened = false
  let openedAt = 0
  let heardAt = 0
  let beats = false // this connection has sent a heartbeat. A kernel from before them says nothing when nothing happens
  let doubted = false // the page was away: this connection still has to prove that it is alive
  let hasty = false // this connection was opened because the page came back
  let attempt = 0
  let downSince = 0
  let retryTimer = null
  let watchTimer = null

  const silence = () => Math.abs(Date.now() - heardAt)
  const alive = () => Boolean(source) && source.readyState !== CLOSED

  function drop() {
    clearTimeout(watchTimer)
    if (opened && Date.now() - openedAt >= STABLE_MS) attempt = 0
    downSince ||= Date.now()
    const old = source
    source = null
    try { old?.close() } catch {}
  }

  function replace(woken = false) {
    drop()
    onDown?.({ error: false, woken })
    connect(woken)
  }

  function watch() {
    clearTimeout(watchTimer)
    if (closed || !source || (opened && !beats)) return
    const limit = !opened ? (hasty ? WAKE_CONNECT_MS : CONNECT_TIMEOUT_MS) : doubted ? WAKE_SILENT_MS : SILENT_MS
    const left = limit - silence()
    if (left <= 0) replace()
    else watchTimer = setTimeout(watch, left)
  }

  function connect(woken = false) {
    if (closed || alive()) return
    clearTimeout(retryTimer)
    const begun = begin?.()
    const connection = new Source(withHeartbeatFrames(url))
    source = connection
    opened = beats = doubted = false
    hasty = woken
    heardAt = Date.now()
    const isCurrent = () => !closed && source === connection
    const heard = () => {
      heardAt = Date.now()
      doubted = false
      if (opened) return
      opened = true
      openedAt = heardAt
      downSince = 0
    }
    connection.onopen = () => {
      if (!isCurrent()) return
      heard()
      onOpen?.()
    }
    connection.onmessage = evt => {
      if (!isCurrent()) return
      heard()
      let frame
      try { frame = JSON.parse(evt.data) } catch { return }
      if (frame?.type !== WB_HEARTBEAT_TYPE) {
        onFrame?.(frame, begun)
        return
      }
      if (!beats) {
        beats = true
        watch()
      }
      onHeartbeat?.(frame)
    }
    connection.onerror = () => {
      if (!isCurrent()) return
      drop()
      onDown?.({ error: true, woken: false })
      if (closed) return
      const hidden = globalThis.document?.visibilityState === 'hidden'
      clearTimeout(retryTimer)
      retryTimer = setTimeout(() => connect(), retryDelay(attempt, { hidden, downMs: Date.now() - downSince }))
      attempt += 1
    }
    watch()
  }

  /** The page came back: no waiting for a retry, and no trust in a connection that has been silent. */
  function wake({ networkBack = false } = {}) {
    if (closed) return
    attempt = 0
    if (!source) connect(true)
    else if (!alive()) replace(true)
    else if (opened ? networkBack || silence() > WAKE_SILENT_MS : silence() > WAKE_CONNECT_MS) replace(true)
    else if (opened) {
      doubted = true
      watch()
    }
  }

  connect()
  return {
    connect: () => connect(),
    wake,
    /** Whether there is a connection that is open or opening. */
    alive,
    close() {
      closed = true
      clearTimeout(retryTimer)
      clearTimeout(watchTimer)
      try { source?.close() } catch {}
      source = null
    },
  }
}
