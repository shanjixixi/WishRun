// Smooth lamp-switch light/dark theme transition: View Transitions API feathered radial illumination
// reveal with a soft CSS + blurred veil fallback and zero-motion respect for prefers-reduced-motion.
import { flushSync } from 'react-dom'

export const THEME_TRANSITION_MS = 850
export const THEME_FALLBACK_MS = 800
export const THEME_TRANSITION_EASING = 'cubic-bezier(0.37, 0, 0.63, 1)'
export const THEME_FEATHER_MIN_PX = 180
export const THEME_FEATHER_MAX_PX = 420
export const THEME_FEATHER_RATIO = 0.26

const telemetry = {
  count: 0,
  active: false,
  lastMode: 'none',
  lastFrom: '',
  lastTo: '',
  lastOrigin: null,
  lastDurationMs: 0,
  lastFeatherPx: 0,
}

if (typeof window !== 'undefined') window.__icThemeTransition = telemetry

let generation = 0
let fallbackTimer = 0
let activeVeil = null
let activeTransition = null
let activeSkipCleanup = null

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

export function computeFeatherWidth(radius) {
  const r = Number.isFinite(radius) && radius > 0 ? radius : 0
  if (r <= 0) return THEME_FEATHER_MIN_PX
  return Math.round(Math.max(THEME_FEATHER_MIN_PX, Math.min(THEME_FEATHER_MAX_PX, r * THEME_FEATHER_RATIO)))
}

export function supportsFeatheredViewTransition() {
  if (typeof document === 'undefined' || typeof document.startViewTransition !== 'function') return false
  if (typeof CSS !== 'undefined') {
    if (typeof CSS.registerProperty !== 'function') return false
    if (typeof CSS.supports === 'function') {
      const ok = CSS.supports('mask-image', 'radial-gradient(circle, currentColor, transparent)')
        || CSS.supports('-webkit-mask-image', 'radial-gradient(circle, currentColor, transparent)')
      if (!ok) return false
    }
  }
  return true
}

function clearSkipListener() {
  if (activeSkipCleanup) {
    activeSkipCleanup()
    activeSkipCleanup = null
  }
}

function attachSkipListener(onSkip) {
  clearSkipListener()
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  const handler = () => {
    clearSkipListener()
    onSkip()
  }
  window.addEventListener('pointerdown', handler, { capture: true, once: true, passive: true })
  activeSkipCleanup = () => {
    window.removeEventListener('pointerdown', handler, { capture: true })
  }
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

function cancelActiveTransition(root) {
  clearSkipListener()
  if (activeTransition) {
    const prev = activeTransition
    activeTransition = null
    try { prev.skipTransition?.() } catch {}
  }
  cleanupFallback(root)
}

/**
 * Execute a light/dark switch with a slowed, feathered lamp-like reveal transition.
 * `applyAndCommit` must apply the DOM theme attributes and commit React state, returning `{ pref, resolved }`.
 */
export function runThemeTransition({ prevResolved, nextResolved, origin: rawOrigin, applyAndCommit }) {
  const root = typeof document !== 'undefined' ? document.documentElement : null
  const changed = Boolean(prevResolved && nextResolved && prevResolved !== nextResolved)
  const reduced = prefersReducedMotion()

  if (!root || !changed || reduced) {
    if (root && (activeTransition || activeVeil || root.dataset.themeTransition)) {
      generation += 1
      cancelActiveTransition(root)
    }
    const res = applyAndCommit()
    telemetry.count += 1
    telemetry.active = false
    telemetry.lastMode = reduced && changed ? 'reduced' : 'instant'
    telemetry.lastFrom = prevResolved || ''
    telemetry.lastTo = res?.resolved || nextResolved || ''
    telemetry.lastOrigin = null
    telemetry.lastDurationMs = 0
    telemetry.lastFeatherPx = 0
    return res
  }

  const seq = ++generation
  cancelActiveTransition(root)
  const origin = resolveTransitionOrigin(rawOrigin)
  const radius = maxRevealRadius(origin, window.innerWidth || 1440, window.innerHeight || 900)
  const feather = computeFeatherWidth(radius)
  const dir = nextResolved === 'dark' ? 'to-dark' : 'to-light'
  root.style.setProperty('--ic-vt-x', `${origin.x}px`)
  root.style.setProperty('--ic-vt-y', `${origin.y}px`)
  root.style.setProperty('--ic-vt-r', `${radius}px`)
  root.style.setProperty('--ic-vt-feather', `${feather}px`)

  let result = null
  if (supportsFeatheredViewTransition()) {
    try {
      root.dataset.themeTransition = dir
      const vt = document.startViewTransition(() => {
        flushSync(() => {
          result = applyAndCommit()
        })
      })
      activeTransition = vt
      telemetry.count += 1
      telemetry.active = true
      telemetry.lastMode = 'view-transition'
      telemetry.lastFrom = prevResolved
      telemetry.lastTo = nextResolved
      telemetry.lastOrigin = origin
      telemetry.lastDurationMs = THEME_TRANSITION_MS
      telemetry.lastFeatherPx = feather

      attachSkipListener(() => {
        if (seq !== generation) return
        try { vt.skipTransition?.() } catch {}
      })

      Promise.resolve(vt?.ready).catch(() => {})
      Promise.resolve(vt?.finished).catch(() => {}).finally(() => {
        if (activeTransition === vt) activeTransition = null
        if (seq !== generation) return
        clearSkipListener()
        delete root.dataset.themeTransition
        telemetry.active = false
      })
      return result || { pref: nextResolved, resolved: nextResolved }
    } catch {
      activeTransition = null
      clearSkipListener()
      delete root.dataset.themeTransition
    }
  }

  // Fallback path (browsers without feathered View Transitions): smooth color fade + soft blurred veil.
  root.dataset.themeTransition = 'fallback'
  result = applyAndCommit()
  telemetry.count += 1
  telemetry.active = true
  telemetry.lastMode = 'fallback'
  telemetry.lastFrom = prevResolved
  telemetry.lastTo = result?.resolved || nextResolved
  telemetry.lastOrigin = origin
  telemetry.lastDurationMs = THEME_FALLBACK_MS
  telemetry.lastFeatherPx = feather

  if (typeof document.createElement === 'function' && document.body) {
    const veil = document.createElement('div')
    veil.className = `ic-theme-veil is-${dir}`
    veil.setAttribute('aria-hidden', 'true')
    veil.dataset.testid = 'theme-transition-veil'
    document.body.appendChild(veil)
    activeVeil = veil
  }

  attachSkipListener(() => {
    if (seq !== generation) return
    cleanupFallback(root)
  })

  fallbackTimer = setTimeout(() => {
    if (seq !== generation) return
    clearSkipListener()
    cleanupFallback(root)
  }, THEME_FALLBACK_MS + 40)

  return result
}
