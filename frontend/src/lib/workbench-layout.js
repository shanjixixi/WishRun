// #39 Workbench layout & right-panel visibility helpers (no JSX, so node --test can import them).
// Single canonical mode (`split` | `board` | `chat`) prevents contradictions between the three-way
// layout switcher and explicit panel hide/restore controls.

export const WORKBENCH_LAYOUT_STORAGE_KEY = 'infinite-code:workbench-layout'
export const WORKBENCH_LAYOUT_MODES = Object.freeze(['split', 'board', 'chat'])

function storage(store) {
  if (store) return store
  try {
    return typeof window !== 'undefined' ? window.localStorage : null
  } catch {
    return null
  }
}

export function normalizeWorkbenchLayout(raw) {
  const value = String(raw || '').trim()
  return WORKBENCH_LAYOUT_MODES.includes(value) ? value : 'split'
}

export function readWorkbenchLayout(store) {
  try {
    return normalizeWorkbenchLayout(storage(store)?.getItem(WORKBENCH_LAYOUT_STORAGE_KEY))
  } catch {
    return 'split'
  }
}

export function writeWorkbenchLayout(mode, store) {
  const safe = normalizeWorkbenchLayout(mode)
  try {
    storage(store)?.setItem(WORKBENCH_LAYOUT_STORAGE_KEY, safe)
  } catch {
    // Private mode / quota: toggle still works for the current page session.
  }
  return safe
}

export function isRightPanelHidden(mode) {
  return normalizeWorkbenchLayout(mode) === 'chat'
}

export function isChatPanelHidden(mode) {
  return normalizeWorkbenchLayout(mode) === 'board'
}

/** Hide the right panel (board/archive/repo) so chat widens, or restore split view. */
export function toggleRightPanel(mode) {
  return isRightPanelHidden(mode) ? 'split' : 'chat'
}

/** Hide the chat panel for full-width board, or restore split view. */
export function toggleChatPanel(mode) {
  return isChatPanelHidden(mode) ? 'split' : 'board'
}

function isKeyB(e) {
  if (!e) return false
  if (e.code === 'KeyB') return true
  return typeof e.key === 'string' && e.key.toLowerCase() === 'b'
}

/** Cmd+B / Ctrl+B without Alt/Shift toggles the left sidebar rail. */
export function matchesSidebarToggleKey(e) {
  return Boolean(e && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && isKeyB(e))
}

/** Cmd+Alt+B / Ctrl+Alt+B toggles the right workbench panel (never conflicts with Cmd+B). */
export function matchesRightPanelToggleKey(e) {
  return Boolean(e && (e.metaKey || e.ctrlKey) && e.altKey && !e.shiftKey && isKeyB(e))
}
