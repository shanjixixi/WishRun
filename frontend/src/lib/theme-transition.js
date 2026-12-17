// Smooth lamp-switch light/dark theme transition: View Transitions API circular illumination reveal
// with a safe CSS + translucent veil fallback and zero-motion respect for prefers-reduced-motion.
import { flushSync } from 'react-dom'

export const THEME_TRANSITION_MS = 400
export const THEME_FALLBACK_MS = 360

const telemetry = {
  count: 0,
  active: false,
  lastMode: 'none',
  lastFrom: '',
  lastTo: '',
  lastOrigin: null,
  lastDurationMs: 0,
}

if (typeof window !== 'undefined') window.__icThemeTransition = telemetry

let generation = 0
let fallbackTimer = 0
let activeVeil = null

export function prefersReducedMotion() {
  try {
    return Boolean(typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

export function resolveTransitionOrigin(eventOrOrigin) {
  if (typeof window === 'undefined') return { x: 0, y: 0 }
  const w = window.innerWidth || 1440
  const h = window.innerHeight || 900
  if (eventOrOrigin && typeof eventOrOrigin.x === 'number' && typeof eventOrOrigin.y === 'number') {
    return { x: Math.round(eventOrOrigin.x), y: Math.round(eventOrOrigin.y) }
  }
  const ev = eventOrOrigin
  if (ev && typeof ev.clientX === 'number' && typeof ev.clientY === 'number' && (ev.clientX !== 0 || ev.clientY !== 0)) {
    return { x: Math.round(ev.clientX), y: Math.round(ev.clientY) }
  }
  const el = ev?.currentTarget || ev?.target?.closest?.('button') || document.querySelector?.('[data-testid="topbar-theme"]')
  if (el && typeof el.getBoundingClientRect === 'function') {
    const r = el.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) {
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    }
  }
  return { x: Math.max(24, w - 36), y: 26 }
}

export function maxRevealRadius(origin, width, height) {
  const dx = Math.max(origin.x, Math.max(0, width - origin.x))
  const dy = Math.max(origin.y, Math.max(0, height - origin.y))
  return Math.ceil(Math.hypot(dx, dy))
}

function cleanupFallback(root) {
  if (fallbackTimer) {
    clearTimeout(fallbackTimer)
    fallbackTimer = 0
  }
  if (activeVeil) {
    activeVeil.remove()
    activeVeil = null
  }
  if (root) delete root.dataset.themeTransition
  telemetry.active = false
}

/**
 * Execute a light/dark switch with a lamp-like reveal transition.
 * `applyAndCommit` must apply the DOM theme attributes and commit React state, returning `{ pref, resolved }`.
 */
export function runThemeTransition({ prevResolved, nextResolved, origin: rawOrigin, applyAndCommit }) {
  const root = typeof document !== 'undefined' ? document.documentElement : null
  const changed = Boolean(prevResolved && nextResolved && prevResolved !== nextResolved)
  const reduced = prefersReducedMotion()

  if (!root || !changed || reduced) {
    const res = applyAndCommit()
    telemetry.count += 1
    telemetry.active = false
    telemetry.lastMode = reduced && changed ? 'reduced' : 'instant'
    telemetry.lastFrom = prevResolved || ''
    telemetry.lastTo = res?.resolved || nextResolved || ''
    telemetry.lastOrigin = null
    telemetry.lastDurationMs = 0
    return res
  }

  const seq = ++generation
  cleanupFallback(root)
  const origin = resolveTransitionOrigin(rawOrigin)
  const radius = maxRevealRadius(origin, window.innerWidth || 1440, window.innerHeight || 900)
  const dir = nextResolved === 'dark' ? 'to-dark' : 'to-light'
  root.style.setProperty('--ic-vt-x', `${origin.x}px`)
  root.style.setProperty('--ic-vt-y', `${origin.y}px`)
  root.style.setProperty('--ic-vt-r', `${radius}px`)

  let result = null
  if (typeof document.startViewTransition === 'function') {
    try {
      root.dataset.themeTransition = dir
      telemetry.count += 1
      telemetry.active = true
      telemetry.lastMode = 'view-transition'
      telemetry.lastFrom = prevResolved
      telemetry.lastTo = nextResolved
      telemetry.lastOrigin = origin
      telemetry.lastDurationMs = THEME_TRANSITION_MS

      const vt = document.startViewTransition(() => {
        flushSync(() => {
          result = applyAndCommit()
        })
      })

      const skipOnInput = () => {
        try { vt.skipTransition?.() } catch {}
      }
      window.addEventListener('pointerdown', skipOnInput, { capture: true, once: true, passive: true })

      vt.ready.then(() => {
        if (seq !== generation) return
        try {
          root.animate(
            {
              clipPath: [
                `circle(0px at ${origin.x}px ${origin.y}px)`,
                `circle(${radius}px at ${origin.x}px ${origin.y}px)`,
              ],
            },
            {
              duration: THEME_TRANSITION_MS,
              easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
              pseudoElement: '::view-transition-new(root)',
            },
          )
        } catch {}
      }).catch(() => {})

      vt.finished.finally(() => {
        window.removeEventListener('pointerdown', skipOnInput, { capture: true })
        if (seq !== generation) return
        delete root.dataset.themeTransition
        telemetry.active = false
      })
      return result || { pref: nextResolved, resolved: nextResolved }
    } catch {
      delete root.dataset.themeTransition
    }
  }

  // Fallback path (browsers without View Transitions API): smooth token fade + soft non-blocking lamp veil.
  root.dataset.themeTransition = 'fallback'
  result = applyAndCommit()
  telemetry.count += 1
  telemetry.active = true
  telemetry.lastMode = 'fallback'
  telemetry.lastFrom = prevResolved
  telemetry.lastTo = result?.resolved || nextResolved
  telemetry.lastOrigin = origin
  telemetry.lastDurationMs = THEME_FALLBACK_MS

  if (typeof document.createElement === 'function' && document.body) {
    const veil = document.createElement('div')
    veil.className = `ic-theme-veil is-${dir}`
    veil.setAttribute('aria-hidden', 'true')
    veil.dataset.testid = 'theme-transition-veil'
    document.body.appendChild(veil)
    activeVeil = veil
  }

  fallbackTimer = setTimeout(() => {
    if (seq !== generation) return
    cleanupFallback(root)
  }, THEME_FALLBACK_MS + 30)

  return result
}
