// #462 Which status line of a live run is on screen, and for how long. Pure (timers only), so `node --test` covers it with
// a mock clock; ChatStream.jsx draws what `onShow` names.
//
// A line stays for PHASE_DWELL_MS once it is shown. Phases that arrive meanwhile are not queued: only the newest one
// counts, and it is shown the moment the time is up. So a burst never flickers and the last phase is never lost.

export const PHASE_DWELL_MS = 400
// How long the old content stays mounted beside the new: --motion-enter (220ms) plus slack, less than the dwell.
export const SWAP_REST_MS = 300

export function createPhaseRoll({ onShow, dwellMs = PHASE_DWELL_MS }) {
  let shown = null
  let latest = null
  let timer = null
  const show = () => {
    clearTimeout(timer)
    shown = latest
    timer = setTimeout(() => {
      timer = null
      if (latest !== shown) show()
    }, dwellMs)
    onShow(shown)
  }
  return {
    /** `now` skips the wait (reduced motion: the text is simply replaced). */
    push(text, { now = false } = {}) {
      latest = text
      if (latest !== shown && (now || timer === null)) show()
    },
    dispose() {
      clearTimeout(timer)
      timer = null
    },
  }
}
