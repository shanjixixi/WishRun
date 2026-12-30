// Geometry uses CSS pixels. The engine owns the order, including the empty default at index 0.
export const RADIUS = 13
// Keep as much clearance at the two stops as above and below the ball.
export const INSET = RADIUS + 6
export const THREADS = 16
export const TRAVEL_MS = 72
export const BURST_MS = 1350
const clamp = x => Math.max(0, Math.min(1, x))

export const levelPosition = (index, last) => last ? clamp(index / last) : 0
export const pointerPosition = (x, width) => clamp((x - INSET) / Math.max(1, width - 2 * INSET))
export const levelAt = (position, last) => Math.round(clamp(position) * last)
export const rollAngle = (distance, reduced) => reduced ? 0 : distance / RADIUS

export function keyLevel(key, index, last) {
  switch (key) {
    case 'Home': return 0
    case 'End': return last
    case 'ArrowLeft': case 'ArrowDown': return Math.max(0, index - 1)
    case 'ArrowRight': case 'ArrowUp': return Math.min(last, index + 1)
    default: return null
  }
}

// A single trajectory per route. An interrupted cloud fades over the next roll, never queues.
export function restAt(to) {
  return { from: to, to, start: null, burst: null, tail: null, opacity: 1 }
}

export function sampleMotion(state, now) {
  const progress = state.start === null ? 1 : clamp((now - state.start) / TRAVEL_MS)
  const remaining = (1 - progress) ** 3
  const position = state.to + (state.from - state.to) * remaining
  const age = state.burst === null ? -1 : now - state.burst
  if (age >= 0 && age < BURST_MS) {
    const opacity = age < 1030 ? 0.5 * clamp((age - 945) / 85) : 0.5 + 0.5 * clamp((age - 1030) / 100)
    return { position, opacity, age, dust: 1, active: true }
  }
  const tail = state.tail
  const fade = tail && now - tail.start < BURST_MS ? clamp((tail.end - now) / TRAVEL_MS) : 0
  return {
    position, opacity: 1 - (1 - state.opacity) * remaining,
    age: fade ? now - tail.start : -1, dust: fade,
    active: progress < 1,
  }
}

export function retarget(state, to, now, reduced) {
  if (reduced) return restAt(to)
  if (state.to === to) return state
  const frame = sampleMotion(state, now)
  // Repeated retargets cannot extend the lifetime of the old dust.
  const tail = frame.dust === 1 && state.burst !== null && now >= state.burst
    ? { start: state.burst, end: now + TRAVEL_MS }
    : state.tail
  return {
    from: frame.position, to, start: now, opacity: frame.opacity,
    burst: to === 1 ? now + TRAVEL_MS : null,
    tail: frame.dust ? tail : null,
  }
}

// Slow thread drift comes from a shorter reach, without changing the exponential front.
// Compress the latest returns slightly so even a 150 ms straggler lands at 1350 ms.
export function burstDistance(age, reach, delay = 0) {
  const start = 800 + delay
  const back = clamp((age - start) / Math.min(500, BURST_MS - start))
  return reach * (1 - Math.exp(-Math.max(0, age) / 110)) * (1 - back ** 2.5)
}

export function threadPhase(x, strand) {
  return x / 16 + strand * 2 * Math.PI / THREADS
}

export function threadY(phase, fraction) {
  return RADIUS * (0.18 + 0.42 * fraction) * Math.sin(phase)
}

export function makeParticles(length, random = Math.random) {
  return Array.from({ length: 1000 }, (_, i) => {
    const ball = i < 500
    const angle = random() * Math.PI * 2
    const dx = Math.cos(angle), dy = Math.sin(angle)
    const offset = RADIUS * Math.sqrt(random())
    const fraction = random()
    const x = length * fraction
    return {
      x: ball ? length + dx * offset : x,
      y: ball ? dy * offset : threadY(threadPhase(x, i % THREADS), fraction),
      dx, dy, reach: ball ? 150 + random() * 180 : 60 + random() * 190,
      delay: random() * 150, size: 1 + 2 * random() ** 1.5, alpha: 0.8 + 0.2 * random(),
    }
  })
}
