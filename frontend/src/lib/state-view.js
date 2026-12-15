// #59 Paged get-state on the client side.
// The kernel sends one page of topics (the active one with its 40-message window, the others with only their newest
// message) and the live cards + a page of done/closed cards. This module builds the view the client sends with every
// RPC (the `view` field of the HTTP envelope) and keeps chat windows stable across snapshots built for another view.

export const TOPIC_PAGE_STEP = 100
export const TODO_PAGE_STEP = 200
export const SHOW_ARCHIVED_KEY = 'infinite-code:show-archived-topics'
const WINDOW_CACHE_LIMIT = 30

export function buildStateView({ activeTopicId = '', activeProjectId = '', topicLimit = TOPIC_PAGE_STEP, todoLimit = TODO_PAGE_STEP, showArchivedTopics = false } = {}) {
  return {
    activeTopicId: String(activeTopicId || ''),
    projectId: String(activeProjectId || ''),
    topicLimit: Math.max(1, Math.floor(Number(topicLimit)) || TOPIC_PAGE_STEP),
    todoLimit: Math.max(1, Math.floor(Number(todoLimit)) || TODO_PAGE_STEP),
    includeArchivedTopics: Boolean(showArchivedTopics),
  }
}

export function readShowArchived(storage = globalThis.localStorage) {
  try {
    return storage?.getItem(SHOW_ARCHIVED_KEY) === '1'
  } catch {
    return false
  }
}

export function writeShowArchived(on, storage = globalThis.localStorage) {
  try {
    storage?.setItem(SHOW_ARCHIVED_KEY, on ? '1' : '0')
  } catch {
    // private mode: the choice still applies for this page
  }
  return Boolean(on)
}

/**
 * Remember every full window (messagesWindow 'full' or legacy snapshots without the field) and, for a topic that
 * arrives with only its newest message ('tail'), show the remembered window plus anything newer. Returns a new
 * snapshot; the cache Map is updated in place (most recent last, capped).
 */
export function mergeTopicWindows(snap, cache) {
  if (!snap || !Array.isArray(snap.topics) || !(cache instanceof Map)) return snap
  let changed = false
  const topics = snap.topics.map(tp => {
    if (!tp || !Array.isArray(tp.messages)) return tp
    const kind = tp.messagesWindow || 'full'
    if (kind === 'full') {
      cache.delete(tp.id)
      cache.set(tp.id, { messages: tp.messages, messagesOmitted: Number(tp.messagesOmitted || 0) })
      while (cache.size > WINDOW_CACHE_LIMIT) cache.delete(cache.keys().next().value)
      return tp
    }
    if (kind !== 'tail') return tp
    const hit = cache.get(tp.id)
    if (!hit || !hit.messages.length) return tp
    const known = new Set(hit.messages.map(m => m?.id))
    const newer = tp.messages.filter(m => m && !known.has(m.id))
    changed = true
    return {
      ...tp,
      messages: [...hit.messages, ...newer],
      messagesOmitted: Math.max(0, Number(tp.messagesOmitted || 0) + tp.messages.length - hit.messages.length - newer.length),
      messagesWindow: 'cached',
    }
  })
  return changed ? { ...snap, topics } : snap
}

/**
 * Which topic stays selected after a snapshot. A snapshot built for another view (an RPC that raced the
 * selection) may not contain the selected topic; only a snapshot built for this very topic that still lacks it
 * (deleted) moves the selection to the first row.
 */
export function nextActiveTopicId(prev, snap) {
  const topics = snap?.topics || []
  if (prev && topics.some(t => t.id === prev)) return prev
  const builtFor = snap?.page?.topics?.activeTopicId
  if (prev && builtFor !== undefined && builtFor !== prev) return prev
  return topics.find(t => !t.outOfPage)?.id || topics[0]?.id || ''
}

/** Topic rows the sidebar lists: page rows only (referenced-only rows exist for lookups, not for the list). */
export function listedTopics(topics) {
  return (topics || []).filter(t => t && !t.outOfPage)
}

/** Sidebar counts from the page totals when the kernel sent them, else from the loaded rows. */
export function topicTotals(state) {
  const p = state?.page?.topics
  const rows = listedTopics(state?.topics)
  if (!p) return { live: rows.filter(t => !t.archived).length, archived: rows.filter(t => t.archived).length, hasMore: false }
  return { live: Number(p.live || 0), archived: Number(p.archived || 0), hasMore: Boolean(p.hasMore) || Boolean(p.archivedHasMore) }
}

const isTerminal = t => t?.phase === 'done' || t?.phase === 'closed'

/** Board progress from the kernel's full counts (done/closed cards may be paged out); falls back to loaded cards. */
export function serverProgress(state, projectId, loadedTodos) {
  const by = state?.todoCounts?.byProject
  const list = loadedTodos || []
  if (!by) {
    const done = list.filter(isTerminal).length
    return { done, total: list.length, percent: list.length ? Math.round((done / list.length) * 100) : 0 }
  }
  const rows = projectId ? [by[projectId]].filter(Boolean) : Object.values(by)
  const total = rows.reduce((n, r) => n + Number(r.total || 0), 0)
  const done = rows.reduce((n, r) => n + Number(r.done || 0) + Number(r.closed || 0), 0)
  return { done, total, percent: total > 0 ? Math.round((done / total) * 100) : 0 }
}

/** Done-lane 「加载更多」: count terminal cards within the current board scope. */
export function doneLaneMore(state, projectId, loadedTodos) {
  const page = state?.page?.todos
  if (!page) return { hasMore: false, remaining: 0 }
  const by = state?.todoCounts?.byProject || {}
  const rows = projectId ? [by[projectId]].filter(Boolean) : Object.values(by)
  const loaded = (loadedTodos || []).filter(t => isTerminal(t) && (!projectId || t.projectId === projectId)).length
  const serverTerminal = rows.reduce((n, r) => n + Number(r.done || 0) + Number(r.closed || 0), 0)
  const remaining = Math.max(0, serverTerminal - loaded)
  // During a scope switch the previous page may still be on screen.
  const sameScope = page.projectId === undefined || page.projectId === projectId
  return { hasMore: remaining > 0 || (sameScope && Boolean(page.hasMore)), remaining }
}
