// Motion of the drop behind the current icon on the phone tab bar (#452). Pure maths, no DOM, so node --test can
// import it.
//
// The drop has two ends, each on a damped spring towards the new tab. The head is stiff and leaves first, the tail is
// softer and follows: the gap between them is the stretch. It closes as the tail arrives, and the tail runs a pixel or
// two past its place before it rests. A tap in mid-flight starts from the place and speed both ends have right then, so
// nothing jumps and nothing adds up.
//
// A drop pulled out between a leading and a trailing edge is the idea of 「墨滴相连」 in xiaxia-motion-library #37
// (MIT, Copyright (c) 2026 夏夏的AI灵感). The springs and all code below are our own.

const FRAME_MS = 1000 / 60
const FAR = 290 // px, about first tab to last on a 390px phone
const HEAD = { omega: 22, zeta: 0.86 }
const TAIL_OMEGA = 14
const STRETCH = { most: 0.66, half: 14 } // extra width at a wide gap; the gap in px that gives half of it
const THINNING = 0.125 // height lost per extra width
const CALM_FROM = 0.7 // the last part of a move, in which what is left of the swing fades out

/** Place and speed of a damped spring `t` seconds after `{ x, v }`, pulled towards `to`. */
function spring({ x, v }, to, { omega, zeta }, t) {
  const decay = zeta * omega
  const wd = omega * Math.sqrt(1 - zeta * zeta)
  const a = x - to
  const b = (v + decay * a) / wd
  const [e, cos, sin] = [Math.exp(-decay * t), Math.cos(wd * t), Math.sin(wd * t)]
  return { x: to + e * (a * cos + b * sin), v: e * ((b * wd - decay * a) * cos - (a * wd + decay * b) * sin) }
}

/** A drop lying round and still at `x`. */
export function restingInk(x) {
  return { head: { x, v: 0 }, tail: { x, v: 0 }, to: x, ms: 0 }
}

/** The move from a pose (`inkAt`) to `to`. A short hop bounces relatively more, so that its bounce shows at all. */
export function inkTo(pose, to) {
  const way = Math.min(1, Math.abs(to - pose.x) / FAR)
  return { head: pose.head, tail: pose.tail, to, tailSpring: { omega: TAIL_OMEGA, zeta: 0.68 + 0.12 * way }, ms: Math.round(400 + 60 * way) }
}

/** The drop `ms` into a move: its middle `x`, its scale, and both ends (what the next move starts from). */
export function inkAt(move, ms) {
  const calm = move.ms > ms ? Math.max(0, (ms / move.ms - CALM_FROM) / (1 - CALM_FROM)) : 1
  const left = 1 - calm * calm * (3 - 2 * calm)
  const end = (from, stiffness) => {
    if (!left) return { x: move.to, v: 0 }
    const { x, v } = spring(from, move.to, stiffness, ms / 1000)
    return { x: move.to + (x - move.to) * left, v: v * left }
  }
  const head = end(move.head, HEAD)
  const tail = end(move.tail, move.tailSpring)
  const gap2 = (head.x - tail.x) ** 2
  const stretch = STRETCH.most * gap2 / (gap2 + STRETCH.half ** 2)
  return { x: (head.x + tail.x) / 2, scaleX: 1 + stretch, scaleY: 1 - THINNING * stretch, head, tail }
}

/** One pose per 60 Hz frame, first and last included. */
export function inkFrames(move) {
  const n = Math.max(1, Math.round(move.ms / FRAME_MS))
  return Array.from({ length: n + 1 }, (_, i) => inkAt(move, move.ms * i / n))
}

/** How much of an icon (middle `x`, width `w`) the drop of radius `r` covers in a pose: 0 to 1, by its nearer edge. */
export function inkCover(pose, r, { x, w }) {
  return Math.min(1, Math.max(0, 0.5 + (r * pose.scaleX - Math.abs(pose.x - x)) / w))
}
