// Hidden models: which models the pickers and the ⌘K palette leave out.
// Pure helpers plus a small store (no JSX / React, so node --test can import them directly).
//
// Client-only, like the other UI preferences: the list lives in this browser's localStorage and is never sent to the
// kernel. Hiding a model only filters lists; it never changes an agent's saved model or a topic's selection.
//
// Stored value: a JSON array of visibility keys, `<engine>::<model id>`. A model discovered later is visible by default.
import { modelKey as modelVisibilityKey } from './model-picker.js'

export { modelVisibilityKey }

export const HIDDEN_MODELS_KEY = 'ic.hiddenModels.v1'

const SEPARATOR = '::'

// Use the spellings the full catalog proved equivalent, even in a filtered or deduplicated list.
function keysOf(item) {
  return (item.spellings || [item.fullModel]).map(id => modelVisibilityKey(item.harness, id))
}

export function isModelHidden(hidden, harness, modelId, spellings = [modelId]) {
  return spellings.some(id => hidden?.has?.(modelVisibilityKey(harness, id)))
}

/** Tolerant read: damaged JSON, another shape or stray entries never throw and never hide anything by accident. */
export function parseHiddenModels(raw) {
  try {
    const list = JSON.parse(raw)
    if (!Array.isArray(list)) return new Set()
    return new Set(list.filter(key => {
      const at = typeof key === 'string' ? key.indexOf(SEPARATOR) : -1
      return at > 0 && at + SEPARATOR.length < key.length
    }))
  } catch {
    return new Set()
  }
}

const browserStorage = () => globalThis.window?.localStorage
const browserEvents = () => globalThis.window

/**
 * Subscribable store (the shape useSyncExternalStore expects). Every write starts from what storage holds now, so two
 * tabs do not undo each other. When storage is blocked or full, the choice still applies until the page reloads.
 */
export function createHiddenModelsStore({ storage = browserStorage, events = browserEvents } = {}) {
  const listeners = new Set()
  let raw // undefined = not read yet
  let keys = new Set()
  let memoryOnly = false

  const sync = () => {
    if (memoryOnly) return false
    let next = null
    try {
      next = storage()?.getItem(HIDDEN_MODELS_KEY) ?? null
    } catch {
      memoryOnly = true
      return false
    }
    if (next === raw) return false
    raw = next
    keys = parseHiddenModels(next)
    return true
  }
  const emit = () => { for (const listener of [...listeners]) listener() }
  const onStorage = e => {
    // key === null: the other tab called localStorage.clear().
    if (e.key !== null && e.key !== HIDDEN_MODELS_KEY) return
    memoryOnly = false
    if (sync()) emit()
  }
  const write = next => {
    keys = next
    try {
      const target = storage()
      const value = next.size ? JSON.stringify([...next].sort()) : null
      if (value) target.setItem(HIDDEN_MODELS_KEY, value)
      else target.removeItem(HIDDEN_MODELS_KEY)
      // Keep the value this tab wrote. A newer write from another tab still needs to trigger sync().
      raw = value
      memoryOnly = false
    } catch {
      memoryOnly = true
    }
    emit()
  }

  return {
    getSnapshot() {
      if (raw === undefined) sync()
      return keys
    },
    subscribe(listener) {
      if (!listeners.size) {
        events()?.addEventListener?.('storage', onStorage)
        sync()
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size) events()?.removeEventListener?.('storage', onStorage)
      }
    },
    /** Hide or show the given visibility keys in one write. */
    setHidden(targets, hidden) {
      const changed = sync()
      const next = new Set(keys)
      for (const key of targets) {
        if (!key) continue
        if (hidden) next.add(key)
        else next.delete(key)
      }
      if (next.size !== keys.size) write(next)
      else if (changed) emit()
    },
    /** Every model of every engine is visible again. */
    clear() {
      const changed = sync()
      if (keys.size) write(new Set())
      else if (changed) emit()
    },
  }
}

export const hiddenModels = createHiddenModelsStore()

function mapItems(groups, fn) {
  return (Array.isArray(groups) ? groups : [])
    .map(group => ({ ...group, items: group.items.map(fn).filter(Boolean) }))
    .filter(group => group.items.length)
}

/**
 * Selection view: filter catalog rows only. Presets, current and queued models stay listed with a badge. `omitted` counts the distinct models left out.
 */
export function selectableModelGroups(groups, hidden) {
  const omitted = new Set()
  const shown = mapItems(groups, item => {
    if (!isModelHidden(hidden, item.harness, item.fullModel, item.spellings)) return item
    if (item.source === 'preset' || item.isCurrent || item.isPending) return { ...item, isHidden: true }
    omitted.add(keysOf(item)[0])
    return null
  })
  return { groups: shown, omitted: omitted.size }
}

/** Management view: every model once (presets that differ only in effort share a key), hidden ones marked. */
export function manageableModelGroups(groups, hidden) {
  const seen = new Set()
  return mapItems(groups, item => {
    const keys = keysOf(item)
    const key = keys[0]
    if (!key || seen.has(key)) return null
    seen.add(key)
    return { ...item, visibilityKey: key, visibilityKeys: keys, isHidden: keys.some(k => hidden.has(k)) }
  })
}
