// #55 Confetti: one shared full-viewport <canvas> (pointer-events: none) created on the first burst and removed
// as soon as the last particle dies (≈1s), one requestAnimationFrame loop for all bursts, a global particle cap.
// Hand-written, no dependency. Colours come from the active palette tokens at burst time.
//
// Dedup: `shouldCelebrate(key)` is the only gate — a key (todoId + completion time) bursts once per page life,
// whatever React re-renders, refreshes or remounts the board.

export const CONFETTI_MAX_PARTICLES = 220
export const CONFETTI_PER_BURST = 70
export const CONFETTI_LIFE_MS = [850, 1150]
const COLOR_TOKENS = ['--accent-block', '--text-accent', '--status-warn', '--status-info', '--status-danger', '--illust-leaf']
const MAX_KEYS = 500

const stats = { bursts: 0, deduped: 0, capped: 0, peak: 0, active: 0, frames: 0, canvasMounts: 0, staticHighlights: 0, lastBurst: null, history: [] }
const celebrated = new Set()
let canvas = null
let ctx = null
let particles = []
let raf = 0
let lastT = 0

if (typeof window !== 'undefined') window.__icConfetti = stats // read-only counters for probes

export function confettiStats() {
  return { ...stats, active: particles.length }
}

export function shouldCelebrate(key) {
  if (!key) return false
  if (celebrated.has(key)) {
    stats.deduped += 1
    return false
  }
  celebrated.add(key)
  if (celebrated.size > MAX_KEYS) celebrated.delete(celebrated.values().next().value)
  return true
}

export function prefersReducedMotion() {
  try {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

function palette() {
  const cs = getComputedStyle(document.documentElement)
  const list = COLOR_TOKENS.map(t => cs.getPropertyValue(t).trim()).filter(Boolean)
  return list.length ? list : ['currentColor']
}

function mount() {
  if (canvas) return
  canvas = document.createElement('canvas')
  canvas.className = 'ic-confetti-canvas'
  canvas.setAttribute('aria-hidden', 'true')
  canvas.dataset.testid = 'confetti-canvas'
  document.body.appendChild(canvas)
  ctx = canvas.getContext('2d')
  stats.canvasMounts += 1
  resize()
}

function resize() {
  if (!canvas) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  canvas.width = Math.round(window.innerWidth * dpr)
  canvas.height = Math.round(window.innerHeight * dpr)
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
}

function unmount() {
  if (raf) cancelAnimationFrame(raf)
  raf = 0
  lastT = 0
  canvas?.remove()
  canvas = null
  ctx = null
}

function frame(t) {
  raf = 0
  if (!ctx) return
  const dt = lastT ? Math.min(48, t - lastT) : 16
  lastT = t
  stats.frames += 1
  ctx.clearRect(0, 0, window.innerWidth, window.innerHeight)
  const alive = []
  for (const p of particles) {
    p.age += dt
    if (p.age >= p.life) continue
    const k = dt / 16.67
    p.vx *= 0.985 ** k
    p.vy = p.vy * 0.985 ** k + 0.32 * k
    p.x += p.vx * k
    p.y += p.vy * k
    p.rot += p.vr * k
    const fade = p.age > p.life * 0.7 ? 1 - (p.age - p.life * 0.7) / (p.life * 0.3) : 1
    ctx.globalAlpha = Math.max(0, fade)
    ctx.fillStyle = p.color
    ctx.save()
    ctx.translate(p.x, p.y)
    ctx.rotate(p.rot)
    if (p.round) {
      ctx.beginPath()
      ctx.arc(0, 0, p.w / 2, 0, Math.PI * 2)
      ctx.fill()
    } else {
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.age / 90)))
    }
    ctx.restore()
    alive.push(p)
  }
  particles = alive
  stats.active = particles.length
  if (particles.length) raf = requestAnimationFrame(frame)
  else unmount() // self-destroy ≈1s after the last burst
}

/**
 * Burst over a card rect (viewport coordinates, measured by the caller at the card's final position).
 * Reduced motion: no particles; the card element gets a one-shot static highlight class instead.
 */
export function burstAt(rect, { el = null, reduced = prefersReducedMotion(), count = CONFETTI_PER_BURST } = {}) {
  if (!rect) return 0
  stats.lastBurst = {
    x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top), at: Date.now(), reduced,
    rect: { left: Math.round(rect.left), top: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) },
    id: el?.dataset?.flipId || '',
  }
  stats.history.push(stats.lastBurst)
  if (stats.history.length > 50) stats.history.shift()
  if (reduced) {
    if (el) {
      el.classList.add('is-celebrated')
      setTimeout(() => el.classList.remove('is-celebrated'), 1200)
    }
    stats.staticHighlights += 1
    stats.bursts += 1
    return 0
  }
  // Global cap: a burst never pushes the live particle count past CONFETTI_MAX_PARTICLES; callers that finish
  // several cards at once pass a smaller `count` (an equal share) so every card still gets its own burst.
  const want = Math.max(1, Math.min(CONFETTI_PER_BURST, Math.round(Number(count) || CONFETTI_PER_BURST)))
  const room = CONFETTI_MAX_PARTICLES - particles.length
  const n = Math.max(0, Math.min(want, room))
  if (n < want) stats.capped += 1
  if (n === 0) { stats.starved = (stats.starved || 0) + 1; return 0 }
  mount()
  const colors = palette()
  const cx = rect.left + rect.width / 2
  const cy = rect.top + Math.min(24, rect.height / 3)
  for (let i = 0; i < n; i += 1) {
    const angle = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 0.95
    const speed = 4 + Math.random() * 6
    const w = 5 + Math.random() * 4
    particles.push({
      x: cx + (Math.random() - 0.5) * rect.width * 0.6,
      y: cy,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 2,
      rot: Math.random() * Math.PI,
      vr: (Math.random() - 0.5) * 0.3,
      w,
      h: w * 0.5,
      round: Math.random() < 0.3,
      color: colors[i % colors.length],
      age: 0,
      life: CONFETTI_LIFE_MS[0] + Math.random() * (CONFETTI_LIFE_MS[1] - CONFETTI_LIFE_MS[0]),
    })
  }
  stats.bursts += 1
  stats.lastBurst.particles = n
  stats.active = particles.length
  stats.peak = Math.max(stats.peak, particles.length)
  if (!raf) raf = requestAnimationFrame(frame)
  return n
}

if (typeof window !== 'undefined') window.addEventListener?.('resize', () => resize())
