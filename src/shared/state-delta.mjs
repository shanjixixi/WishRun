// #188 Board state sync: the digests the kernel and the web client must compute identically.
//
// get-state { delta: { known } } answers with only what differs from what the client holds:
//   known.todos     [[id, cardDigest]]    every card of the client's snapshot, in list order
//   known.topics    [[id, stateDigest]]   every topic row of the client's snapshot, in list order
//   known.sections  { key: stateDigest }  every other top-level section of its snapshot
// The kernel builds the answer it would send without `delta` (same view, same queries, same budget cut) and leaves
// out the rows and sections whose digest the client named. `delta.todoOrder` / `delta.topicOrder` are the ids of the
// full lists, or null when the client holds exactly those rows in that order; `delta.gone` names sections the client
// holds that the answer does not carry. The delta merged into the client's snapshot is therefore the snapshot a full
// get-state would have returned at that moment, whichever event was lost, repeated or reordered on the way: events
// only tell the client when to ask.
//
// A digest is a hash of the JSON text. JSON.stringify(JSON.parse(text)) === text for anything JSON.stringify
// produced (property order, number and string forms are all specified), so the client hashing the row it parsed and
// the kernel hashing the row it is about to send agree without a version column.

export const STATE_DELTA_VERSION = 1

/** Top-level snapshot keys that are never digest-synced as a section (rows, the page descriptor, the stamp). */
export const STATE_DELTA_ROW_KEYS = Object.freeze(['todos', 'topics', 'page', 'updatedAt', 'delta'])

/** Longest list of known rows (or sections) a delta request may carry; a client holding more asks for the full snapshot. */
export const STATE_DELTA_MAX_IDS = 5000

/** 64-bit non-cryptographic hash (two interleaved 32-bit multiply-xor lanes over UTF-16 code units). */
function hash64(str) {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507)
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507)
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return `${(h2 >>> 0).toString(36)}.${(h1 >>> 0).toString(36)}`
}

/** Digest of any JSON value as it travels: length + hash of its JSON text ('' for undefined). */
export function stateDigest(value) {
  const text = JSON.stringify(value) ?? ''
  return `${text.length.toString(36)}.${hash64(text)}`
}

/**
 * Digest of a board card without its clocks: liveActivity.updatedAt (bumped by every engine delta) and the stall
 * watch's timers (silentMs is computed from the clock on every read, since moves with every sign of life). Everything
 * the board shows stays in: the activity line (stage, tool, command, thinking, tool count, start), the suspicious
 * flag and the open tools. No activity is one digest, whether the card has no liveActivity key (the kernel's card)
 * or a null one (the frame that ended it).
 */
export function cardDigest(card) {
  if (!card || typeof card !== 'object') return stateDigest(card)
  const { liveActivity, stall, ...rest } = card
  if (liveActivity && typeof liveActivity === 'object') {
    const { updatedAt, ...shown } = liveActivity
    rest.liveActivity = shown
  }
  if (stall) rest.stall = { suspicious: Boolean(stall.suspicious), openTools: stall.openTools, activeTools: stall.activeTools }
  return stateDigest(rest)
}

// [[id, digest]] as a Map in list order; null when it is not such a list (an id twice included: no list order).
const pairMap = (list, max) => {
  if (list === undefined || list === null) return new Map()
  if (!Array.isArray(list) || list.length > max) return null
  const out = new Map()
  for (const pair of list) {
    if (!Array.isArray(pair) || typeof pair[0] !== 'string' || !pair[0] || out.has(pair[0])) return null
    out.set(pair[0], typeof pair[1] === 'string' ? pair[1] : '')
  }
  return out
}

/**
 * Kernel side: a get-state `delta` input as { todos: Map, topics: Map, sections }, or null when there is none or
 * it is not well formed (the caller then answers with the full snapshot, which every client understands).
 */
export function readStateDeltaRequest(raw, { maxIds = STATE_DELTA_MAX_IDS } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const known = raw.known && typeof raw.known === 'object' && !Array.isArray(raw.known) ? raw.known : {}
  const sections = known.sections && typeof known.sections === 'object' && !Array.isArray(known.sections) ? known.sections : {}
  const todos = pairMap(known.todos, maxIds)
  const topics = pairMap(known.topics, maxIds)
  return todos && topics && Object.keys(sections).length <= maxIds ? { todos, topics, sections } : null
}

const LISTS = Object.freeze([['todos', 'todoOrder', cardDigest], ['topics', 'topicOrder', stateDigest]])

/**
 * Kernel side: the delta that turns what the client holds (`known`, from readStateDeltaRequest) into `snapshot`
 * (the full answer, after its budget cut). Returns null when a list of the snapshot cannot be told as an order of
 * ids (a row without an id, an id twice): the caller then answers with the snapshot itself.
 */
export function buildStateDelta(snapshot, known) {
  const delta = { v: STATE_DELTA_VERSION }
  const sent = {}
  for (const [key, orderKey, digest] of LISTS) {
    const rows = snapshot[key]
    if (!Array.isArray(rows)) return null
    const ids = rows.map(row => row?.id)
    if (ids.some(id => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length) return null
    const held = [...known[key].keys()]
    delta[orderKey] = held.length === ids.length && ids.every((id, i) => id === held[i]) ? null : ids
    sent[key] = rows.filter(row => known[key].get(row.id) !== digest(row))
  }
  delta.gone = Object.keys(known.sections).filter(key => !Object.hasOwn(snapshot, key) || snapshot[key] === undefined)
  const answer = { delta }
  for (const [key, value] of Object.entries(snapshot)) {
    if (key in sent) answer[key] = sent[key]
    else if (value === undefined) continue
    else if (STATE_DELTA_ROW_KEYS.includes(key) || known.sections[key] !== stateDigest(value)) answer[key] = value
  }
  return answer
}
