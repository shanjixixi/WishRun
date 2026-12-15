// #55 Board motion rules, pure (node --test): lane-change FLIP planning, completion detection for the confetti,
// and which running cards get the orb / border beam.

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
