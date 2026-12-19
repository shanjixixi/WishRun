// Narrow desktop board: one whole lane + a lane switch.
// With the default 252px sidebar and the 360px chat minimum, an 861-1024px window leaves the board 243-406px wide,
// i.e. one lane plus a 24-147px sliver of the next and 215-378px of sideways scroll. Below the board's own minimum
// (SPLIT_BOARD_MIN; the splitter never drags it narrower) the board shows one whole lane at a time instead.
import { SPLIT_BOARD_MIN } from './board-view.js'

/** Desktop board narrower than SPLIT_BOARD_MIN (phones keep their own board; 0 = not measured yet). */
export function boardSingleLane(boardWidth, phone = false) {
  const w = Number(boardWidth) || 0
  return !phone && w > 0 && w < SPLIT_BOARD_MIN
}

/** The lane to show: the one picked (while it exists), else the running lane when it has cards, else the first lane with cards. */
export function resolveSingleLane(picked, counts = {}, laneIds = []) {
  const ids = Array.isArray(laneIds) ? laneIds : []
  if (picked && ids.includes(picked)) return picked
  if (ids.includes('active') && Number(counts?.active) > 0) return 'active'
  return ids.find(id => Number(counts?.[id]) > 0) || ids[0] || ''
}
