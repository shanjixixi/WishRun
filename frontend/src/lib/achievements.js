// Daily completion achievement tracker: counts genuine non-done -> done card transitions per local calendar day,
// persists atomically across tabs via IndexedDB readwrite transactions (linearizable in Chromium's browser process,
// avoiding per-renderer localStorage cache races) mirrored to localStorage, guarded by Web Locks API (or lease-lock
// fallback when IndexedDB/Web Locks are unavailable), and triggers on 1st, 10th, and every 100th card.
import { t as translate } from './i18n/index.js'

export const ACHIEVEMENT_STORAGE_KEY = 'infinite-code:daily-achievements'
export const ACHIEVEMENT_CHANNEL = 'infinite-code:achievements'
export const ACHIEVEMENT_LOCK_NAME = 'infinite-code:achievements:v1'
export const ACHIEVEMENT_LOCK_KEY = 'infinite-code:achievements:lock:v1'
export const ACHIEVEMENT_IDB_NAME = 'infinite-code-achievements'
export const ACHIEVEMENT_IDB_STORE = 'daily'
const MAX_SEEN_KEYS = 500
const LEASE_TTL_MS = 1500
const LEASE_MAX_WAIT_MS = 800
const IDB_OPEN_TIMEOUT_MS = 2000

// #578 Everyone counts their own cards: the days of an account other than the administrator's carry its id.
let account = ''
export const setAchievementAccount = id => { account = id }

export function localDayKey(now = Date.now()) {
  const d = new Date(now)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}${account && `@${account}`}`
}

export function isAchievementMilestone(count) {
  const n = Number(count)
  if (!Number.isInteger(n) || n <= 0) return false
  return n === 1 || n === 10 || (n >= 100 && n % 100 === 0)
}

export function crossedMilestones(prevCount, nextCount) {
  const start = Math.max(0, Math.floor(Number(prevCount) || 0))
  const end = Math.max(start, Math.floor(Number(nextCount) || 0))
  if (end <= start) return []
  const hit = []
  if (start < 1 && end >= 1) hit.push(1)
  if (start < 10 && end >= 10) hit.push(10)
  const firstCentury = Math.max(100, Math.floor(start / 100) * 100 + 100)
  for (let m = firstCentury; m <= end; m += 100) {
    hit.push(m)
  }
  return hit
}

export function milestoneTier(milestone) {
  const n = Number(milestone)
  if (n >= 100) return 'century'
  if (n >= 10) return 'ten'
  return 'first'
}

export function achievementCompletionKey(card) {
  if (!card?.id) return ''
  const ts = Number(card.laneEnteredAt || card.updatedAt || 0)
  return `done:${card.id}:${ts}`
}

const MIN_WALL_CLOCK_EPOCH_MS = 946684800000 // 2000-01-01T00:00:00Z

/**
 * Attribute a completed card to the local calendar day it actually entered `done` (`laneEnteredAt` / `updatedAt`),
 * preventing a reconnect across midnight from counting yesterday's card into today's streak.
 * Small synthetic timestamps (< year 2000, e.g. unit-test counters) fall back to `now`.
 */
export function cardCompletionDay(card, now = Date.now()) {
  const ts = Number(card?.laneEnteredAt || card?.updatedAt || 0)
  return localDayKey(Number.isFinite(ts) && ts >= MIN_WALL_CLOCK_EPOCH_MS ? ts : now)
}

function emptyDayRecord(day) {
  return { day, count: 0, seenKeys: [], milestones: [] }
}

function normalizeRecord(parsed, day) {
  if (!parsed || parsed.day !== day) return emptyDayRecord(day)
  return {
    day,
    count: Math.max(0, Math.floor(Number(parsed.count) || 0)),
    seenKeys: Array.isArray(parsed.seenKeys) ? parsed.seenKeys.filter(k => typeof k === 'string').slice(-MAX_SEEN_KEYS) : [],
    milestones: Array.isArray(parsed.milestones)
      ? [...new Set(parsed.milestones.map(Number).filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
      : [],
  }
}

export function readDailyAchievementRecord(storage, now = Date.now()) {
  const day = localDayKey(now)
  try {
    const store = storage || (typeof window !== 'undefined' ? window.localStorage : null)
    const raw = store?.getItem(ACHIEVEMENT_STORAGE_KEY)
    if (!raw) return emptyDayRecord(day)
    return normalizeRecord(JSON.parse(raw), day)
  } catch {
    return emptyDayRecord(day)
  }
}

export function writeDailyAchievementRecord(record, storage) {
  try {
    const store = storage || (typeof window !== 'undefined' ? window.localStorage : null)
    store?.setItem(ACHIEVEMENT_STORAGE_KEY, JSON.stringify({
      day: record.day,
      count: record.count,
      seenKeys: record.seenKeys.slice(-MAX_SEEN_KEYS),
      milestones: [...new Set(record.milestones)].sort((a, b) => a - b),
    }))
    return true
  } catch {
    return false
  }
}

function applyCompletionsToRecord(rec, list) {
  if (!list.length) {
    return { day: rec.day, prevCount: rec.count, count: rec.count, added: 0, milestone: null, tier: null, card: null, keys: [], nextRecord: rec }
  }
  const seen = new Set(rec.seenKeys)
  const fresh = []
  for (const card of list) {
    const key = achievementCompletionKey(card)
    if (!key || seen.has(key)) continue
    seen.add(key)
    fresh.push({ card, key })
  }
  if (!fresh.length) {
    return { day: rec.day, prevCount: rec.count, count: rec.count, added: 0, milestone: null, tier: null, card: null, keys: [], nextRecord: rec }
  }
  const prevCount = rec.count
  const nextCount = prevCount + fresh.length
  const existingMilestones = new Set(rec.milestones)
  const newlyCrossed = crossedMilestones(prevCount, nextCount).filter(m => !existingMilestones.has(m))
  const nextRecord = {
    day: rec.day,
    count: nextCount,
    seenKeys: [...rec.seenKeys, ...fresh.map(f => f.key)].slice(-MAX_SEEN_KEYS),
    milestones: [...new Set([...rec.milestones, ...newlyCrossed])].sort((a, b) => a - b),
  }
  const milestone = newlyCrossed.length ? newlyCrossed[newlyCrossed.length - 1] : null
  const lastCard = fresh[fresh.length - 1].card
  return {
    day: rec.day,
    prevCount,
    count: nextCount,
    added: fresh.length,
    milestone,
    tier: milestone ? milestoneTier(milestone) : null,
    card: lastCard,
    keys: fresh.map(f => f.key),
    nextRecord,
  }
}

/**
 * Record newly transitioned done cards for today, deduplicating by completion key and milestone.
 * Cards whose wall-clock completion day (`laneEnteredAt`) belongs to a prior day are excluded from today's
 * localStorage ledger so reconnects across midnight never pollute today's count.
 * Synchronous core used directly by unit tests and inside cross-tab fallback locks.
 */
export function recordDailyCompletions(cards, { storage, now = Date.now() } = {}) {
  const list = Array.isArray(cards) ? cards : []
  const today = localDayKey(now)
  const todayCards = list.filter(card => cardCompletionDay(card, now) === today)
  const rec = readDailyAchievementRecord(storage, now)
  const outcome = applyCompletionsToRecord(rec, todayCards)
  if (outcome.added > 0) writeDailyAchievementRecord(outcome.nextRecord, storage)
  const { nextRecord: _ignored, ...publicOutcome } = outcome
  return publicOutcome
}

let cachedIdbPromise = null

function openAchievementIdb() {
  if (typeof indexedDB === 'undefined' || !indexedDB || typeof indexedDB.open !== 'function') {
    return Promise.resolve(null)
  }
  if (cachedIdbPromise) return cachedIdbPromise
  cachedIdbPromise = new Promise(resolve => {
    let settled = false
    const finish = db => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (!db) cachedIdbPromise = null
      resolve(db)
    }
    const timer = setTimeout(() => finish(null), IDB_OPEN_TIMEOUT_MS)
    try {
      const req = indexedDB.open(ACHIEVEMENT_IDB_NAME, 1)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(ACHIEVEMENT_IDB_STORE)) {
          db.createObjectStore(ACHIEVEMENT_IDB_STORE, { keyPath: 'day' })
        }
      }
      req.onsuccess = () => {
        const db = req.result
        db.onversionchange = () => {
          try { db.close() } catch {}
          cachedIdbPromise = null
        }
        db.onclose = () => { cachedIdbPromise = null }
        finish(db)
      }
      req.onerror = () => finish(null)
      req.onblocked = () => finish(null)
    } catch {
      finish(null)
    }
  })
  return cachedIdbPromise
}

export async function readDailyAchievementRecordAsync({ storage, now = Date.now(), useIdb } = {}) {
  const day = localDayKey(now)
  const allowIdb = useIdb !== undefined ? Boolean(useIdb) : !storage
  if (allowIdb) {
    const db = await openAchievementIdb()
    if (db) {
      try {
        const row = await new Promise((resolve, reject) => {
          const tx = db.transaction(ACHIEVEMENT_IDB_STORE, 'readonly')
          const req = tx.objectStore(ACHIEVEMENT_IDB_STORE).get(day)
          req.onsuccess = () => resolve(req.result || null)
          req.onerror = () => reject(req.error || new Error('idb get failed'))
        })
        if (row) {
          const norm = normalizeRecord(row, day)
          writeDailyAchievementRecord(norm, storage)
          return norm
        }
      } catch {}
    }
  }
  return readDailyAchievementRecord(storage, now)
}

export async function resetDailyAchievementRecord({ storage } = {}) {
  try {
    const store = storage || (typeof window !== 'undefined' ? window.localStorage : null)
    store?.removeItem(ACHIEVEMENT_STORAGE_KEY)
    store?.removeItem(ACHIEVEMENT_LOCK_KEY)
  } catch {}
  if (!storage) {
    const db = await openAchievementIdb()
    if (db) {
      try {
        await new Promise((resolve, reject) => {
          const tx = db.transaction(ACHIEVEMENT_IDB_STORE, 'readwrite')
          tx.objectStore(ACHIEVEMENT_IDB_STORE).clear()
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error || new Error('idb clear failed'))
          tx.onabort = () => reject(tx.error || new Error('idb clear aborted'))
        })
      } catch {}
    }
  }
}

/**
 * View-independent global completion observer for daily achievements.
 * Decoupled from `boardScope`, `activeProjectId`, and `todoLimit` pagination:
 * - Primary channel: consumes live kernel `core.todo.completed` / `core.todo.merged` SSE events directly.
 * - Secondary channel: reconciles against unscoped `list-todos-page (projectId='', phase='done')` snapshots
 *   for reconnect catch-up and direct state changes, without ever forgetting cards when switching views.
 */
export function createGlobalCompletionObserver() {
  const knownDoneKeys = new Set()
  let initialized = false
  let baselineFloorTs = 0

  const addBaseline = (doneCards, { hasMore = false } = {}) => {
    let minTs = Infinity
    for (const card of Array.isArray(doneCards) ? doneCards : []) {
      if (card?.phase !== 'done') continue
      const key = achievementCompletionKey(card)
      if (key) knownDoneKeys.add(key)
      const ts = Number(card.laneEnteredAt || card.updatedAt || 0)
      if (ts > 0 && ts < minTs) minTs = ts
    }
    if (hasMore && Number.isFinite(minTs)) {
      baselineFloorTs = Math.max(baselineFloorTs, minTs)
    }
    initialized = true
  }

  return {
    isInitialized() {
      return initialized
    },
    seedBaseline(doneCards, opts) {
      addBaseline(doneCards, opts)
    },
    observeLiveEvent(evt) {
      const type = String(evt?.type || '')
      if (type !== 'core.todo.completed' && type !== 'core.todo.merged') return []
      const todo = evt?.data?.todo
      if (!todo?.id || todo.phase !== 'done') return []
      const key = achievementCompletionKey(todo)
      if (!key || knownDoneKeys.has(key)) return []
      knownDoneKeys.add(key)
      return [todo]
    },
    reconcileGlobalDone(doneCards, opts) {
      if (!initialized) {
        addBaseline(doneCards, opts)
        return []
      }
      const newlyDone = []
      for (const card of Array.isArray(doneCards) ? doneCards : []) {
        if (card?.phase !== 'done') continue
        const key = achievementCompletionKey(card)
        if (!key || knownDoneKeys.has(key)) continue
        const ts = Number(card.laneEnteredAt || card.updatedAt || 0)
        knownDoneKeys.add(key)
        if (baselineFloorTs > 0 && ts > 0 && ts < baselineFloorTs) continue
        newlyDone.push(card)
      }
      return newlyDone
    },
    reset() {
      knownDoneKeys.clear()
      initialized = false
      baselineFloorTs = 0
    },
  }
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Acquire a cross-tab exclusive mutex: prefers Web Locks API (`navigator.locks.request`),
 * falling back to a bounded localStorage lease lock when Web Locks is unavailable.
 * Note: browsers (including non-HTTPS LAN) use IndexedDB `readwrite` transactions in
 * `recordDailyCompletionsAtomic` for true browser-process ACID serialization; the pure
 * localStorage lease-lock path below is only reached when BOTH IndexedDB and Web Locks are
 * unavailable, and is documented as best-effort because localStorage lacks cross-process CAS.
 */
export async function withCrossTabAchievementLock(fn, { locks, storage, leaseTtlMs = LEASE_TTL_MS, maxWaitMs = LEASE_MAX_WAIT_MS } = {}) {
  const webLocks = locks !== undefined ? locks : (typeof navigator !== 'undefined' ? navigator.locks : null)
  if (webLocks && typeof webLocks.request === 'function') {
    return await webLocks.request(ACHIEVEMENT_LOCK_NAME, { mode: 'exclusive' }, async () => await fn({ acquired: true, mode: 'web-locks' }))
  }
  const store = storage || (typeof window !== 'undefined' ? window.localStorage : null)
  if (!store) return await fn({ acquired: false, mode: 'none' })
  const owner = `lk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const deadline = Date.now() + maxWaitMs
  let acquired = false
  while (Date.now() < deadline) {
    try {
      const raw = store.getItem(ACHIEVEMENT_LOCK_KEY)
      const cur = raw ? JSON.parse(raw) : null
      if (!cur || !cur.expiresAt || Number(cur.expiresAt) <= Date.now()) {
        store.setItem(ACHIEVEMENT_LOCK_KEY, JSON.stringify({ owner, expiresAt: Date.now() + leaseTtlMs }))
        const verify = JSON.parse(store.getItem(ACHIEVEMENT_LOCK_KEY) || '{}')
        if (verify.owner === owner) {
          acquired = true
          break
        }
      }
    } catch {
      break
    }
    await delay(10 + Math.floor(Math.random() * 16))
  }
  try {
    return await fn({ acquired, mode: acquired ? 'lease' : 'lease-timeout' })
  } finally {
    if (acquired) {
      try {
        const cur = JSON.parse(store.getItem(ACHIEVEMENT_LOCK_KEY) || '{}')
        if (cur.owner === owner) store.removeItem(ACHIEVEMENT_LOCK_KEY)
      } catch {}
    }
  }
}

/**
 * Cross-tab atomic completion recorder:
 * - In browsers with IndexedDB (works on both localhost/HTTPS and non-secure LAN HTTP), executes the entire
 *   read -> dedup -> count -> milestone-claim -> put inside a browser-process serialized IndexedDB `readwrite`
 *   transaction (eliminating Chromium's async per-renderer localStorage cache staleness), then mirrors to
 *   localStorage and broadcasts the result.
 * - When IndexedDB is unavailable or explicit mock storage/locks are supplied, serializes via Web Locks API
 *   with bounded localStorage lease-lock fallback (best-effort merge on lease timeout).
 */
export async function recordDailyCompletionsAtomic(cards, { storage, locks, now, sync, useIdb } = {}) {
  const list = Array.isArray(cards) ? cards : []
  const allowIdb = useIdb !== undefined ? Boolean(useIdb) : (!storage && locks === undefined)
  if (allowIdb) {
    const db = await openAchievementIdb()
    if (db) {
      const runIdbTx = async () => {
        const ts = now ?? Date.now()
        const today = localDayKey(ts)
        const byDay = new Map()
        for (const card of list) {
          const d = cardCompletionDay(card, ts)
          if (!byDay.has(d)) byDay.set(d, [])
          byDay.get(d).push(card)
        }
        const outcome = await new Promise((resolve, reject) => {
          const tx = db.transaction(ACHIEVEMENT_IDB_STORE, 'readwrite')
          const store = tx.objectStore(ACHIEVEMENT_IDB_STORE)
          let todayOutcome = null
          const processDay = (day, group) => {
            const req = store.get(day)
            req.onerror = () => reject(req.error || new Error('idb get failed'))
            req.onsuccess = () => {
              const base = req.result
                ? normalizeRecord(req.result, day)
                : (day === today ? readDailyAchievementRecord(storage, ts) : emptyDayRecord(day))
              const computed = applyCompletionsToRecord(base, group)
              if (computed.added > 0) store.put(computed.nextRecord)
              if (day === today) todayOutcome = computed
            }
          }
          for (const [day, group] of byDay.entries()) {
            processDay(day, group)
          }
          if (!byDay.has(today)) {
            processDay(today, [])
          }
          tx.oncomplete = () => resolve(todayOutcome)
          tx.onerror = () => reject(tx.error || new Error('idb tx failed'))
          tx.onabort = () => reject(tx.error || new Error('idb tx aborted'))
        })
        if (outcome.added > 0) {
          writeDailyAchievementRecord(outcome.nextRecord, storage)
          if (outcome.milestone && sync) {
            sync.announce(outcome.day, outcome.milestone, { count: outcome.count, keys: outcome.keys })
          }
        }
        const { nextRecord: _ignored, ...publicOutcome } = outcome
        return publicOutcome
      }
      const webLocks = typeof navigator !== 'undefined' ? navigator.locks : null
      try {
        if (webLocks && typeof webLocks.request === 'function') {
          return await webLocks.request(ACHIEVEMENT_LOCK_NAME, { mode: 'exclusive' }, runIdbTx)
        }
        return await runIdbTx()
      } catch {
        // Fall through to locked localStorage path if IndexedDB transaction failed unexpectedly.
      }
    }
  }
  return await withCrossTabAchievementLock(({ acquired, mode } = {}) => {
    const ts = now ?? Date.now()
    const res = recordDailyCompletions(list, { storage, now: ts })
    // When lease acquisition timed out, re-read once to preserve any concurrent peer keys/milestones
    // and mark bestEffort so callers know strict cross-tab exclusivity was unavailable.
    if (!acquired && mode === 'lease-timeout' && res.added > 0) {
      const latest = readDailyAchievementRecord(storage, ts)
      const mergedKeys = [...new Set([...latest.seenKeys, ...res.keys])].slice(-MAX_SEEN_KEYS)
      const mergedMilestones = [...new Set([...latest.milestones, ...(res.milestone ? [res.milestone] : [])])].sort((a, b) => a - b)
      const mergedCount = Math.max(latest.count, res.count, mergedKeys.length)
      if (mergedCount > latest.count || mergedKeys.length > latest.seenKeys.length || mergedMilestones.length > latest.milestones.length) {
        writeDailyAchievementRecord({ day: res.day, count: mergedCount, seenKeys: mergedKeys, milestones: mergedMilestones }, storage)
      }
    }
    if (res.milestone && sync) {
      sync.announce(res.day, res.milestone, { count: res.count, keys: res.keys })
    }
    return acquired === false && mode === 'lease-timeout' ? { ...res, bestEffort: true } : res
  }, { locks, storage })
}

function quoteIndex(day, milestone, poolSize = 3) {
  let h = Number(milestone) || 1
  for (const ch of String(day || '')) h = (h * 31 + ch.charCodeAt(0)) % 997
  return Math.abs(h) % poolSize
}

export function selectAchievementCopy(milestone, { day = localDayKey(), cardTitle = '' } = {}) {
  const tier = milestoneTier(milestone)
  const idx = quoteIndex(day, milestone, 3)
  if (tier === 'century') {
    return {
      tier,
      badge: translate('achievement.centuryBadge'),
      title: translate('achievement.centuryTitle', { count: milestone }),
      quote: translate(`achievement.centuryQuote${idx}`, { count: milestone }),
      cardMeta: cardTitle ? translate('achievement.cardMeta', { title: cardTitle }) : '',
    }
  }
  if (tier === 'ten') {
    return {
      tier,
      badge: translate('achievement.tenBadge'),
      title: translate('achievement.tenTitle'),
      quote: translate(`achievement.tenQuote${idx}`),
      cardMeta: cardTitle ? translate('achievement.cardMeta', { title: cardTitle }) : '',
    }
  }
  return {
    tier: 'first',
    badge: translate('achievement.firstBadge'),
    title: translate('achievement.firstTitle'),
    quote: translate(`achievement.firstQuote${idx}`),
    cardMeta: cardTitle ? translate('achievement.cardMeta', { title: cardTitle }) : '',
  }
}

/**
 * Broadcast an achievement claim across open tabs so peer tabs synchronize state and dismiss any duplicate banner.
 * Broadcasts are result notifications only; mutual exclusion is enforced by `withCrossTabAchievementLock`.
 */
export function createAchievementCrossTabSync({ onPeerClaim } = {}) {
  const tabId = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  const peerClaimed = new Set()
  const localClaimed = new Set()
  let channel = null
  if (typeof BroadcastChannel === 'function') {
    try {
      channel = new BroadcastChannel(ACHIEVEMENT_CHANNEL)
      channel.onmessage = ev => {
        const msg = ev?.data
        if (!msg || msg.tabId === tabId || msg.type !== 'claimed') return
        const id = `${msg.day}:${msg.milestone}`
        peerClaimed.add(id)
        onPeerClaim?.(msg)
      }
    } catch {
      channel = null
    }
  }
  const onStorage = ev => {
    if (ev.key !== ACHIEVEMENT_STORAGE_KEY || !ev.newValue) return
    try {
      const parsed = JSON.parse(ev.newValue)
      if (!parsed?.day || !Array.isArray(parsed.milestones)) return
      for (const m of parsed.milestones) {
        const id = `${parsed.day}:${m}`
        if (!localClaimed.has(id) && !peerClaimed.has(id)) {
          peerClaimed.add(id)
          onPeerClaim?.({ type: 'storage', day: parsed.day, milestone: m, tabId: '' })
        }
      }
    } catch {}
  }
  if (typeof window !== 'undefined') window.addEventListener?.('storage', onStorage)

  return {
    tabId,
    hasPeerClaimed(day, milestone) {
      return peerClaimed.has(`${day}:${milestone}`)
    },
    announce(day, milestone, meta = {}) {
      const id = `${day}:${milestone}`
      localClaimed.add(id)
      try {
        channel?.postMessage({ type: 'claimed', tabId, day, milestone, ...meta })
      } catch {}
    },
    dispose() {
      if (typeof window !== 'undefined') window.removeEventListener?.('storage', onStorage)
      try { channel?.close() } catch {}
      channel = null
    },
  }
}
