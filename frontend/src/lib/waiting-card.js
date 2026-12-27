// A per-tab view preference. Only opaque decision keys go into sessionStorage.
export const WAITING_FOLD_KEY = 'infinite-code:waiting-folded'
const MAX_REMEMBERED = 50

function fnv1a(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0
  }
  return hash.toString(36)
}

function optionParts(options) {
  if (!Array.isArray(options)) return []
  return options.map(o => typeof o === 'string' ? ['', o] : [o?.id ?? '', o?.label ?? ''])
}

export function waitingInstanceKey(topicId, waiting) {
  if (!topicId || !waiting || typeof waiting !== 'object') return ''
  // Fixed-order tuples keep object field order and separators in user text out of the identity.
  const questions = Array.isArray(waiting.questions)
    ? waiting.questions.map(q => [q?.prompt ?? '', optionParts(q?.options)])
    : []
  const parts = [
    waiting.askedAt ?? '',
    waiting.offerId ?? '',
    waiting.revision ?? '',
    waiting.title || waiting.waitingTitle || '',
    waiting.why || waiting.waitingOnYou || '',
    waiting.summary ?? '',
    optionParts(waiting.options),
    questions,
  ]
  return `${topicId}:${fnv1a(JSON.stringify(parts))}`
}

function defaultStorage() {
  try {
    return globalThis.sessionStorage
  } catch {
    return null
  }
}

// A quota failure can leave a readable but stale list. Never read it back over subsequent clicks.
let memoryList = []
const brokenStorages = new WeakSet()

function readList(storage) {
  if (!storage || brokenStorages.has(storage)) return memoryList
  try {
    const list = JSON.parse(storage.getItem(WAITING_FOLD_KEY) ?? '[]')
    return Array.isArray(list) ? list.filter(key => typeof key === 'string').slice(-MAX_REMEMBERED) : memoryList
  } catch {
    return memoryList
  }
}

export function isWaitingFolded(key, storage = defaultStorage()) {
  return Boolean(key) && readList(storage).includes(key)
}

export function writeWaitingFolded(key, folded, storage = defaultStorage()) {
  if (!key) return false
  const list = readList(storage)
  if (folded && !list.includes(key)) list.push(key)
  memoryList = folded ? list.slice(-MAX_REMEMBERED) : list.filter(k => k !== key)
  try {
    storage?.setItem(WAITING_FOLD_KEY, JSON.stringify(memoryList))
  } catch {
    if (storage && typeof storage === 'object') brokenStorages.add(storage)
  }
  return Boolean(folded)
}
