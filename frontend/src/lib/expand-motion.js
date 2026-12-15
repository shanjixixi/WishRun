// #68 Height transition state machine for one-shot expand / collapse (long reply clamp, live run block).
// Pure, no DOM, so `node --test` covers the double-click guard directly; the React hook in ChatStream.jsx drives it.
//
// Phases: 'collapsed' | 'expanding' | 'expanded' | 'collapsing'. Every toggle bumps `token`; an end event
// (transitionend or the safety timer) only settles the phase when it carries the current token, so a second click
// in the middle of an animation re-targets from the current height and the stale end of the first animation is
// ignored instead of snapping the box to the wrong final height.

export const MOTION_IDLE = 'idle'

export function initialMotion(open) {
  return { phase: open ? 'expanded' : 'collapsed', token: 0 }
}

export function isMotionRunning(state) {
  return state?.phase === 'expanding' || state?.phase === 'collapsing'
}

/**
 * @param {{phase:string, token:number}} state
 * @param {{type:'toggle'|'instant'|'end', open?:boolean, token?:number}} event
 */
export function nextMotion(state, event) {
  const cur = state || initialMotion(false)
  if (!event || typeof event !== 'object') return cur
  if (event.type === 'instant') {
    return { phase: event.open ? 'expanded' : 'collapsed', token: cur.token + 1 }
  }
  if (event.type === 'toggle') {
    const open = Boolean(event.open)
    const target = open ? 'expanded' : 'collapsed'
    if (cur.phase === target) return cur
    return { phase: open ? 'expanding' : 'collapsing', token: cur.token + 1 }
  }
  if (event.type === 'end') {
    if (event.token !== cur.token) return cur // stale end of an interrupted animation
    if (cur.phase === 'expanding') return { phase: 'expanded', token: cur.token }
    if (cur.phase === 'collapsing') return { phase: 'collapsed', token: cur.token }
    return cur
  }
  return cur
}

/**
 * Start and end of the max-height animation in px. `fromPx` is the box's current rendered height (mid-animation
 * included), the end is the measured natural height (`scrollHeight`) when opening, the clamp when closing.
 */
export function motionBounds({ open, currentPx, naturalPx, collapsedPx }) {
  const from = Math.max(0, Number(currentPx) || 0)
  const to = open ? Math.max(0, Number(naturalPx) || 0) : Math.max(0, Number(collapsedPx) || 0)
  return { from, to }
}

/** CSS time (`200ms`, `0.2s`, `0.01ms`, comma lists) → the longest value in ms; unknown → fallback. */
export function parseCssDurationMs(value, fallback = 200) {
  const parts = String(value || '').split(',').map(s => s.trim()).filter(Boolean)
  let best = -1
  for (const p of parts) {
    const m = /^(-?[\d.]+)(ms|s)$/.exec(p)
    if (!m) continue
    const n = Number(m[1]) * (m[2] === 's' ? 1000 : 1)
    if (Number.isFinite(n) && n > best) best = n
  }
  return best >= 0 ? best : fallback
}
