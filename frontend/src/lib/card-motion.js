// #55 Board motion rules, pure (node --test): lane-change FLIP planning, completion detection for the confetti,
// and which running cards get the orb / border beam. Below them, how a handled card leaves the Wish Desk (#461).

/** Running phases that show the run effects (orb + beam). */
export const RUNNING_PHASES = Object.freeze(['building', 'reviewing', 'merging'])
/** At most this many cards animate the run effects at once; the rest keep the static running border. */
export const MAX_FX_CARDS = 6
export const FLIP_MS = 420
export const FADE_MS = 260

/** A folded or windowed card starts at the old lane's visible head, at card size even on a 44px rail. */
export function planLaneMove(prevRect, nextRect, { laneRect, viewport } = {}) {
  if (!nextRect) return { mode: 'none', dx: 0, dy: 0 }
  if (!prevRect && laneRect) {
    const left = laneRect.left + (laneRect.width - nextRect.width) / 2
    const top = laneRect.top
    prevRect = { left, top, right: left + nextRect.width, bottom: top + nextRect.height }
  }
  if (!prevRect) return { mode: 'fade', dx: 0, dy: 0 }
  if (viewport && [prevRect, nextRect].some(r =>
    r.bottom <= 0 || r.top >= viewport.height || r.right <= 0 || r.left >= viewport.width
  )) return { mode: 'fade', dx: 0, dy: 0 }
  const dx = prevRect.left - nextRect.left
  const dy = prevRect.top - nextRect.top
  if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return { mode: 'none', dx: 0, dy: 0 }
  return { mode: 'flip', dx, dy }
}

/** Dedup key of one completion: the card + the updatedAt the done snapshot carries (= completion time). */
export const completionKey = card => `done:${card.id}:${Number(card.updatedAt || 0)}`

/**
 * Cards that really went non-done → done between two observed phase maps (Map id -> { phase, updatedAt }).
 * A card never seen before is not a transition (first paint, filter change); an older snapshot of a card we
 * have seen newer is ignored (same rule as the notification engine, so toast and confetti agree).
 */
export function detectCompletions(prevSeen, cards) {
  const out = []
  if (!prevSeen) return out
  for (const card of cards || []) {
    const old = prevSeen.get(card?.id)
    if (!old) continue
    if (Number(card.updatedAt || 0) < Number(old.updatedAt || 0)) continue
    if (old.phase !== 'done' && card.phase === 'done') out.push(card)
  }
  return out
}

/** Advance the observed map: keep the newer of (seen, snapshot) per id; ids not in the snapshot drop out. */
export function advanceSeen(prevSeen, cards) {
  const next = new Map()
  for (const card of cards || []) {
    const old = prevSeen?.get(card.id)
    next.set(card.id, old && Number(old.updatedAt || 0) > Number(card.updatedAt || 0)
      ? old
      : { phase: card.phase, updatedAt: Number(card.updatedAt || 0) })
  }
  return next
}

/** Ids of the running cards that animate (first MAX_FX_CARDS in board order). */
export function pickFxCards(cards, limit = MAX_FX_CARDS) {
  const ids = new Set()
  for (const c of cards || []) {
    if (ids.size >= limit) break
    if (RUNNING_PHASES.includes(c?.phase)) ids.add(c.id)
  }
  return ids
}

// ── #461 How a handled card leaves the list of the Wish Desk ──
//
// Its row goes in two beats: it stands for CONFIRM_MS with a tick, then it closes for COLLAPSE_MS and the rows below move
// up with it. The second beat starts because the card is no longer listed, never because a request came back: the pushed
// event is usually faster than the answer. The tick needs that answer. Until the kernel has said yes to what this desk
// sent, or when somebody else handled the card, the row closes without one.

/** `--motion-fast` and `--motion-enter`. Together they fit into the 400ms in which the next card does not react yet. */
export const CONFIRM_MS = 140
export const COLLAPSE_MS = 220

/** More rows than this never move at the same time, for instance after 「全部已读」. The others are gone at once. */
export const MAX_LEAVING = 6

// Every section of a tab, top to bottom (groupDeckCards in card-deck.js). A section that has emptied keeps its place.
const SECTIONS = ['', 'redline', 'decision', 'delivery', 'plan', 'note', 'read']

/** How long a leaving row stays. A card this desk did not handle has nothing to confirm. */
export const leavingMs = ({ own }) => (own ? CONFIRM_MS + COLLAPSE_MS : COLLAPSE_MS)

/** The rows of a list as they stand: `{ place, receipts, sections: [{ id, rows: [{ card, leaving }] }] }`. */
const still = (place, groups, receipts) => ({
  place,
  receipts,
  sections: groups.map(({ id, cards }) => ({ id, rows: cards.map(card => ({ card, leaving: null })) })),
})

/** Every row that is on its way out. */
export const leavingRows = list => list.sections.flatMap(section => section.rows.filter(row => row.leaving))

/**
 * The next list to draw. `place` names the tab, the archive filter and the page: anywhere else the rows are simply there.
 * `receipts` holds what this desk has sent, by card: 'sent' while the answer is on its way, 'done' once it was yes.
 * A receipt that is put away in the same moment in which the row goes still counts: without a pushed event both come with
 * the list that was read again. With `moves` off (reduced motion, or a list nobody sees) nothing lingers.
 */
export function nextDeckList(before, { place, groups, receipts = {}, moves = true }) {
  if (!before || before.place !== place || !moves) return still(place, groups, receipts)
  const listed = new Set(groups.flatMap(group => group.cards.map(card => card.id)))
  let room = MAX_LEAVING - leavingRows(before).filter(row => !listed.has(row.card.id)).length
  const leave = ({ card, leaving }) => {
    if (listed.has(card.id)) return null
    const receipt = receipts[card.id] || before.receipts[card.id]
    if (leaving) return leaving.own && !leaving.done && receipt === 'done' ? { own: true, done: true } : leaving
    if (room <= 0) return null
    room -= 1
    return { own: Boolean(receipt), done: receipt === 'done' }
  }
  const next = new Map(still(place, groups, receipts).sections.map(section => [section.id, section]))
  for (const { id, rows } of before.sections) {
    const section = next.get(id) || { id, rows: [] }
    let at = 0 // right below the row that was above it, wherever that one is now
    for (const row of rows) {
      const leaving = leave(row)
      if (leaving) section.rows.splice(at++, 0, { card: row.card, leaving })
      else at = section.rows.findIndex(r => r.card.id === row.card.id) + 1 || at
    }
    if (section.rows.length > 0) next.set(id, section)
  }
  return { place, receipts, sections: [...next.values()].sort((a, b) => SECTIONS.indexOf(a.id) - SECTIONS.indexOf(b.id)) }
}

/** The list after a leaving row has closed. A card that has come back in the meantime is not touched. */
export function dropLeavingRow(list, cardId) {
  const gone = row => row.leaving && row.card.id === cardId
  if (!leavingRows(list).some(gone)) return list
  return {
    ...list,
    sections: list.sections.map(s => ({ ...s, rows: s.rows.filter(row => !gone(row)) })).filter(s => s.rows.length > 0),
  }
}
