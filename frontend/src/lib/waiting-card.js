// Pure helpers for folding the "decision needed" summary above the chat. Folding is a view preference only: it makes no
// request and never touches topic.waiting or its card, so the pending count and the waiting markers stay as they are.
// The choice is remembered per topic + decision version (askedAt / offerId / title / why / options hash) in
// sessionStorage; a new or revised decision has a new key and therefore always arrives expanded. No React here so
// `node --test` can exercise it directly.

export const WAITING_FOLD_KEY = 'infinite-code:waiting-folded'
const MAX_REMEMBERED = 50

function fnv1a(text) {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(36)
}

/** Stable key of one pending decision of one topic ('' when there is nothing to fold). */
export function waitingInstanceKey(topicId, waiting) {
  if (!topicId || !waiting || typeof waiting !== 'object') return ''
  const options = Array.isArray(waiting.options)
    ? waiting.options.map(o => (typeof o === 'string' ? o : `${o?.id || ''}=${o?.label || ''}`))
    : []
  const parts = [
    waiting.askedAt || '',
    waiting.offerId || '',
    waiting.title || waiting.waitingTitle || '',
    waiting.summary || waiting.why || waiting.waitingOnYou || '',
    options.join('\u0002'),
  ]
  return `${topicId}:${fnv1a(parts.join('\u0001'))}`
}

function defaultStorage() {
  try {
    return globalThis.sessionStorage
  } catch {
    return undefined
  }
}

// In-memory mirror: keeps folding usable when sessionStorage is blocked (private mode, sandboxed frames) or
// readable but not writable (QuotaExceededError): once a setItem has failed, that storage is never read again,
// otherwise its stale list would silently undo every fold.
let memoryList = []
const brokenStorages = new WeakSet()

function readList(storage) {
  try {
    if (!storage || brokenStorages.has(storage)) return memoryList
    const list = JSON.parse(storage.getItem(WAITING_FOLD_KEY) || '[]')
    return Array.isArray(list) ? list.filter(k => typeof k === 'string') : []
  } catch {
    return memoryList
  }
}

export function isWaitingFolded(key, storage = defaultStorage()) {
  return Boolean(key) && readList(storage).includes(key)
}

/** Remember (folded=true) or forget (false) the fold of one decision; returns the new folded state. */
export function writeWaitingFolded(key, folded, storage = defaultStorage()) {
  if (!key) return false
  const list = readList(storage).filter(k => k !== key)
  if (folded) list.push(key)
  memoryList = list.slice(-MAX_REMEMBERED)
  try {
    storage?.setItem(WAITING_FOLD_KEY, JSON.stringify(memoryList))
  } catch {
    if (storage && typeof storage === 'object') brokenStorages.add(storage)
  }
  return Boolean(folded)
}
