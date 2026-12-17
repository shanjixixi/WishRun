// Resizable desktop panes: sidebar width, composer height and card drawer width (no JSX, so node --test can
// import it). Every function is pure except the localStorage helpers, which never throw, and swallowNextClick.
//
// A stored value is the user's preference. What gets rendered is always re-clamped against the live viewport (or
// the chat pane's height budget), so shrinking the window never leaves an out-of-bounds size behind and growing
// it back restores the choice. Touch layouts (<= 860px) show no handles and ignore stored sizes.
import { SIDEBAR_WIDTH } from './sidebar.js'

/** Handles exist only above the phone / tablet breakpoint used across the app (max-width: 860px). */
export const PANE_RESIZE_QUERY = '(min-width: 861px)'
export const PANE_KEY_STEP = 16
export const PANE_KEY_STEP_LARGE = 64
/** Pointer travel (px) before a press becomes a drag; a shorter press is a click and commits nothing. */
export const PANE_DRAG_THRESHOLD = 2

// Sidebar: the expanded desktop column only. The 68px rail and the phone drawer keep their own widths.
export const SIDEBAR_WIDTH_STORAGE_KEY = 'infinite-code:sidebar-width'
export const SIDEBAR_WIDTH_DEFAULT = SIDEBAR_WIDTH
export const SIDEBAR_WIDTH_MIN = 196
export const SIDEBAR_WIDTH_MAX = 420
/**
 * Growing the sidebar past its default stops where the main canvas would get narrower than this. Shrinking is
 * always possible, and the default stays reachable on any desktop window (as it is today at 861px).
 */
export const SIDEBAR_MAIN_RESERVE = 640

// Composer textarea height. No stored value = the auto-grow behaviour.
export const COMPOSER_HEIGHT_STORAGE_KEY = 'infinite-code:composer-height'
export const COMPOSER_HEIGHT_MIN = 44
export const COMPOSER_HEIGHT_CAP = 460
export const COMPOSER_HEIGHT_VIEWPORT_RATIO = 0.55
/** The message list above the composer always keeps at least this much height. */
export const COMPOSER_CHAT_FLOOR = 160

// Card detail drawer width. No stored value = the stylesheet width, min(720px, 100vw).
export const DRAWER_WIDTH_STORAGE_KEY = 'infinite-code:drawer-width'
export const DRAWER_WIDTH_DEFAULT = 720
export const DRAWER_WIDTH_MIN = 420
export const DRAWER_WIDTH_CAP = 1280
/** A strip of the page stays visible (and clickable to close) left of the widest drawer. */
export const DRAWER_VIEWPORT_GUTTER = 64
/** Below this width the drawer head stacks its actions under the title (the same layout phones use). */
export const DRAWER_NARROW_BELOW = 600

const num = v => (v === null || v === undefined || v === '' ? NaN : Number(v))
const clampInt = (v, lo, hi) => Math.round(Math.max(lo, Math.min(hi, v)))

function store(s) {
  if (s) return s
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

/** Positive integer from storage, or null (missing, garbage or storage blocked). */
export function readPaneNumber(key, s) {
  try {
    const n = num(store(s)?.getItem(key))
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null
  } catch {
    return null
  }
}

/** Persist a size; null or a non-positive / non-finite value removes the key (back to default). Returns the kept value. */
export function writePaneNumber(key, value, s) {
  const n = num(value)
  if (!Number.isFinite(n) || n <= 0) {
    try {
      store(s)?.removeItem(key)
    } catch {
      // Storage blocked: the reset still applies for this page view.
    }
    return null
  }
  const v = Math.round(n)
  try {
    store(s)?.setItem(key, String(v))
  } catch {
    // Private mode / quota: the size still applies for this page view.
  }
  return v
}

// Sidebar
export function sidebarWidthBounds(viewportWidth = 0) {
  const vw = Number(viewportWidth) || 0
  const room = Math.max(SIDEBAR_WIDTH_DEFAULT, vw - SIDEBAR_MAIN_RESERVE)
  const max = vw > 0 ? Math.min(SIDEBAR_WIDTH_MAX, room) : SIDEBAR_WIDTH_MAX
  return { min: SIDEBAR_WIDTH_MIN, max, default: SIDEBAR_WIDTH_DEFAULT }
}

export function clampSidebarWidth(width, viewportWidth = 0) {
  const { min, max } = sidebarWidthBounds(viewportWidth)
  const n = num(width)
  return clampInt(Number.isFinite(n) ? n : SIDEBAR_WIDTH_DEFAULT, min, max)
}

/**
 * CSS value for a stored width. The browser re-clamps it to the window (same bounds as sidebarWidthBounds), so a
 * window resize needs no React render. Never dragged = no value: the 252px token stays in charge.
 */
export const sidebarWidthCss = width =>
  `min(${clampSidebarWidth(width)}px, max(${SIDEBAR_WIDTH_DEFAULT}px, 100vw - ${SIDEBAR_MAIN_RESERVE}px))`

export const readSidebarWidth = s => readPaneNumber(SIDEBAR_WIDTH_STORAGE_KEY, s)
export const writeSidebarWidth = (width, s) => writePaneNumber(SIDEBAR_WIDTH_STORAGE_KEY, width, s)

// Composer
/**
 * The textarea is capped at min(460px, 55% of the viewport). `availableHeight` is the height the message list and
 * the textarea share inside the chat pane (see measureComposerAvailableHeight); it does not depend on the textarea
 * height, so render, window resize and drag all use the same cap without a feedback loop, and the message list
 * keeps COMPOSER_CHAT_FLOOR px.
 */
export function composerHeightBounds({ viewportHeight = 0, availableHeight = null } = {}) {
  const vh = Number(viewportHeight) || 0
  let max = vh > 0 ? Math.min(COMPOSER_HEIGHT_CAP, Math.round(vh * COMPOSER_HEIGHT_VIEWPORT_RATIO)) : COMPOSER_HEIGHT_CAP
  const avail = num(availableHeight)
  if (Number.isFinite(avail) && avail > 0) max = Math.min(max, Math.floor(avail - COMPOSER_CHAT_FLOOR))
  return { min: COMPOSER_HEIGHT_MIN, max: Math.max(COMPOSER_HEIGHT_MIN, max) }
}

export function clampComposerHeight(height, opts = {}) {
  const n = num(height)
  if (!Number.isFinite(n)) return null
  const { min, max } = composerHeightBounds(opts)
  return Math.max(min, Math.min(max, Math.floor(n)))
}

/** Rendered height: the stored preference (kept as-is in storage) re-clamped to the viewport and the chat budget. */
export function resolveComposerHeight(stored, viewportHeight = 0, opts = {}) {
  if (stored === null || stored === undefined) return null
  return clampComposerHeight(stored, { ...opts, viewportHeight })
}

/**
 * Height (integer px) the message list and the textarea share inside the chat pane. Subtracted: the pane's other
 * in-flow children (header, brief, decision card, queue…), the wrap's chrome around the scrolling list and the
 * composer's chrome around the textarea. Growing the textarea moves both, so the result does not depend on it.
 */
export function measureComposerAvailableHeight({ pane, messagesWrap, messages, composer, textarea } = {}) {
  if (!pane || !messagesWrap || !messages || !composer || !textarea) return null
  const view = pane.ownerDocument?.defaultView
  const style = el => view?.getComputedStyle(el)
  const margins = cs => (parseFloat(cs?.marginTop) || 0) + (parseFloat(cs?.marginBottom) || 0)
  const height = el => el.getBoundingClientRect().height
  let overhead = 0
  for (const child of pane.children) {
    if (child === messagesWrap || child === composer) continue
    const cs = style(child)
    if (!cs || cs.display === 'none' || cs.position === 'absolute' || cs.position === 'fixed') continue
    overhead += height(child) + margins(cs)
  }
  overhead += margins(style(messagesWrap)) + margins(style(composer))
  overhead += height(messagesWrap) - messages.clientHeight
  overhead += height(composer) - height(textarea)
  const pcs = style(pane)
  const inner = pane.clientHeight - (parseFloat(pcs?.paddingTop) || 0) - (parseFloat(pcs?.paddingBottom) || 0)
  const avail = Math.floor(inner - overhead)
  return Number.isFinite(avail) && avail > 0 ? avail : null
}

export const readComposerHeight = s => readPaneNumber(COMPOSER_HEIGHT_STORAGE_KEY, s)
export const writeComposerHeight = (height, s) => writePaneNumber(COMPOSER_HEIGHT_STORAGE_KEY, height, s)

// Drawer
export function drawerWidthBounds(viewportWidth = 0) {
  const vw = Number(viewportWidth) || 0
  const max = vw > 0 ? Math.min(DRAWER_WIDTH_CAP, Math.max(DRAWER_WIDTH_MIN, vw - DRAWER_VIEWPORT_GUTTER)) : DRAWER_WIDTH_CAP
  return { min: DRAWER_WIDTH_MIN, max, default: DRAWER_WIDTH_DEFAULT }
}

export function clampDrawerWidth(width, viewportWidth = 0) {
  const { min, max } = drawerWidthBounds(viewportWidth)
  const n = num(width)
  return clampInt(Number.isFinite(n) ? n : DRAWER_WIDTH_DEFAULT, min, max)
}

/** CSS value for a stored width, re-clamped to the window by the browser (same bounds as drawerWidthBounds). */
export const drawerWidthCss = width =>
  `max(${DRAWER_WIDTH_MIN}px, min(${clampDrawerWidth(width)}px, 100vw - ${DRAWER_VIEWPORT_GUTTER}px))`

/**
 * Narrow drawers stack the head like phones do. Decided on the stored width: above 860px the window clamp
 * (100vw - 64px >= 797px) never pulls a width across DRAWER_NARROW_BELOW.
 */
export const isNarrowDrawer = width => Number.isFinite(num(width)) && clampDrawerWidth(width) < DRAWER_NARROW_BELOW

export const readDrawerWidth = s => readPaneNumber(DRAWER_WIDTH_STORAGE_KEY, s)
export const writeDrawerWidth = (width, s) => writePaneNumber(DRAWER_WIDTH_STORAGE_KEY, width, s)

// Pointer
/**
 * After a real drag the browser still fires one `click` on the nearest common ancestor of the pointerdown and
 * pointerup targets; for the drawer that is the backdrop, whose click closes it. Swallow exactly that click in the
 * capture phase. The guard removes itself on the next task when no click comes, so later clicks are never eaten.
 * Call it only when the pointer actually moved: a plain click or a double-click reset must still go through.
 */
export function swallowNextClick(win = typeof window !== 'undefined' ? window : null) {
  if (!win?.addEventListener) return () => {}
  let timer = 0
  const done = () => {
    win.removeEventListener('click', swallow, true)
    if (timer) win.clearTimeout(timer)
    timer = 0
  }
  function swallow(e) {
    e.stopPropagation()
    e.preventDefault()
    done()
  }
  win.addEventListener('click', swallow, { capture: true, once: true })
  timer = win.setTimeout(done, 0)
  return done
}

// Keyboard
/**
 * Arrow keys move the separator by 16px (Shift: 64px) in screen direction; Home resets, and so does Escape unless
 * `escapeResets` is false (inside a dialog Escape keeps closing the dialog). A vertical separator listens to ←/→,
 * a horizontal one to ↑/↓. Returns { type: 'step', delta } (screen px, negative = left / up), { type: 'reset' }
 * or null.
 */
export function paneKeyAction(key, shiftKey = false, orientation = 'vertical', { escapeResets = true } = {}) {
  if (key === 'Home' || (key === 'Escape' && escapeResets)) return { type: 'reset' }
  const step = shiftKey ? PANE_KEY_STEP_LARGE : PANE_KEY_STEP
  const [back, forward] = orientation === 'horizontal' ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight']
  if (key === back) return { type: 'step', delta: -step }
  if (key === forward) return { type: 'step', delta: step }
  return null
}

/** Pointer or key delta (screen px) → new size. sign = +1 when moving right / down grows the pane, -1 otherwise. */
export const paneSizeFromDelta = (start, screenDelta, sign = 1) => Number(start) + sign * Number(screenDelta)
