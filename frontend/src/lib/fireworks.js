// Lightweight full-viewport Canvas fireworks engine for daily completion achievements.
// Zero dependencies, palette-token colors, offscreen/hidden tab pause, reduced-motion guard, auto-cleanup.

const COLOR_TOKENS = ['--accent-block', '--text-accent', '--brand-core', '--lane-done', '--lane-active', '--lane-review', '--status-warn']
const MAX_PARTICLES = 320

const TIER_WAVES = Object.freeze({
  first: [
    { delay: 0, x: 0.28, y: 0.30, count: 44 },
    { delay: 260, x: 0.72, y: 0.26, count: 48 },
    { delay: 560, x: 0.50, y: 0.22, count: 52 },
  ],
  ten: [
    { delay: 0, x: 0.22, y: 0.32, count: 48 },
    { delay: 200, x: 0.78, y: 0.28, count: 48 },
    { delay: 440, x: 0.50, y: 0.20, count: 58 },
    { delay: 740, x: 0.34, y: 0.25, count: 46 },
    { delay: 1020, x: 0.66, y: 0.24, count: 50 },
  ],
  century: [
    { delay: 0, x: 0.20, y: 0.30, count: 52 },
    { delay: 180, x: 0.80, y: 0.30, count: 52 },
    { delay: 380, x: 0.50, y: 0.18, count: 66 },
    { delay: 640, x: 0.32, y: 0.24, count: 52 },
    { delay: 880, x: 0.68, y: 0.24, count: 52 },
    { delay: 1180, x: 0.44, y: 0.22, count: 56 },
    { delay: 1440, x: 0.58, y: 0.20, count: 60 },
  ],
})

const stats = {
  launches: 0,
  reducedSkips: 0,
  active: false,
  frames: 0,
  peak: 0,
  canvasMounts: 0,
  lastTier: '',
  liveParticles: 0,
  pendingWaves: 0,
  runningTimers: 0,
  pausedWaveCount: 0,
}

if (typeof window !== 'undefined') window.__icFireworks = stats

let canvas = null
let ctx = null
let particles = []
let raf = 0
let lastT = 0
// Each queued wave tracks remaining delay so background tabs freeze timers & resume smoothly.
let pendingWaves = []
let listenersAttached = false

function syncTelemetry() {
  stats.liveParticles = particles.length
  stats.pendingWaves = pendingWaves.length
  let running = 0
  for (const w of pendingWaves) {
    if (w.timerId) running += 1
  }
  stats.runningTimers = running
  stats.pausedWaveCount = pendingWaves.length - running
}

function isTabHidden() {
  return typeof document !== 'undefined' && Boolean(document.hidden)
}

function readPaletteColors() {
  try {
    const cs = getComputedStyle(document.documentElement)
    const list = COLOR_TOKENS.map(tok => cs.getPropertyValue(tok).trim()).filter(Boolean)
    return list.length ? list : ['currentColor']
  } catch {
    return ['currentColor']
  }
}

function prefersReducedMotion() {
  try {
    return Boolean(typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

function resize() {
  if (!canvas || !ctx) return
  const dpr = Math.min(2, window.devicePixelRatio || 1)
  canvas.width = Math.round(window.innerWidth * dpr)
  canvas.height = Math.round(window.innerHeight * dpr)
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
}

function scheduleWaveEntry(entry) {
  if (!entry || entry.timerId || isTabHidden()) return
  const wait = Math.max(0, Math.round(entry.remainingMs))
  entry.fireAt = Date.now() + wait
  entry.timerId = setTimeout(() => {
    entry.timerId = 0
    pendingWaves = pendingWaves.filter(w => w !== entry)
    if (isTabHidden()) {
      entry.remainingMs = 0
      entry.fireAt = 0
      pendingWaves.push(entry)
      syncTelemetry()
      return
    }
    spawnWave(entry.wave)
    syncTelemetry()
  }, wait)
  syncTelemetry()
}

function pausePendingWaves() {
  const now = Date.now()
  for (const entry of pendingWaves) {
    if (entry.timerId) {
      clearTimeout(entry.timerId)
      entry.timerId = 0
      entry.remainingMs = Math.max(0, entry.fireAt - now)
      entry.fireAt = 0
    }
  }
  syncTelemetry()
}

function resumePendingWaves() {
  if (isTabHidden()) return
  for (const entry of [...pendingWaves]) {
    if (!entry.timerId) scheduleWaveEntry(entry)
  }
  syncTelemetry()
}

function onVisibilityChange() {
  if (typeof document === 'undefined') return
  if (document.hidden) {
    if (raf) {
      cancelAnimationFrame(raf)
      raf = 0
    }
    lastT = 0
    pausePendingWaves()
  } else {
    resumePendingWaves()
    if (particles.length && !raf) {
      raf = requestAnimationFrame(step)
    }
  }
}

function attachListeners() {
  if (listenersAttached || typeof window === 'undefined') return
  window.addEventListener('resize', resize)
  document.addEventListener('visibilitychange', onVisibilityChange)
  listenersAttached = true
}

function detachListeners() {
  if (!listenersAttached || typeof window === 'undefined') return
  window.removeEventListener('resize', resize)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  listenersAttached = false
}

function mount() {
  if (canvas || typeof document === 'undefined' || !document.body) return
  canvas = document.createElement('canvas')
  canvas.className = 'ic-fireworks-canvas'
  canvas.setAttribute('aria-hidden', 'true')
  canvas.dataset.testid = 'achievement-fireworks-canvas'
  document.body.appendChild(canvas)
  ctx = canvas.getContext('2d')
  stats.canvasMounts += 1
  stats.active = true
  attachListeners()
  resize()
  syncTelemetry()
}

export function stopFireworks() {
  for (const entry of pendingWaves) {
    if (entry.timerId) clearTimeout(entry.timerId)
  }
  pendingWaves = []
  if (raf) cancelAnimationFrame(raf)
  raf = 0
  lastT = 0
  particles = []
  canvas?.remove()
  canvas = null
  ctx = null
  stats.active = false
  detachListeners()
  syncTelemetry()
}

function spawnWave(wave) {
  if (!canvas || !ctx) return
  if (isTabHidden()) {
    pendingWaves.push({ wave, timerId: 0, fireAt: 0, remainingMs: 0 })
    syncTelemetry()
    return
  }
  const colors = readPaletteColors()
  const cx = window.innerWidth * wave.x + (Math.random() - 0.5) * 36
  const cy = window.innerHeight * wave.y + (Math.random() - 0.5) * 28
  const room = MAX_PARTICLES - particles.length
  const n = Math.max(0, Math.min(wave.count, room))
  for (let i = 0; i < n; i += 1) {
    const ring = i < n * 0.72 ? 1 : 0.52
    const angle = (Math.PI * 2 * i) / Math.max(1, n) + (Math.random() - 0.5) * 0.18
    const speed = (2.6 + Math.random() * 4.4) * ring
    particles.push({
      x: cx,
      y: cy,
      px: cx,
      py: cy,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed - 0.8,
      r: ring > 0.7 ? 2.1 + Math.random() * 1.4 : 1.4 + Math.random() * 1.0,
      color: colors[i % colors.length],
      age: 0,
      life: 900 + Math.random() * 550,
      twinkle: Math.random() * Math.PI * 2,
    })
  }
  stats.peak = Math.max(stats.peak, particles.length)
  syncTelemetry()
  if (!raf && !isTabHidden()) raf = requestAnimationFrame(step)
}

function step(t) {
  raf = 0
  if (!ctx || !canvas) return
  if (isTabHidden()) return
  const dt = lastT ? Math.min(48, t - lastT) : 16.67
  lastT = t
  stats.frames += 1

  ctx.clearRect(0, 0, window.innerWidth, window.innerHeight)
  const k = dt / 16.67
  const alive = []
  for (const p of particles) {
    p.age += dt
    if (p.age >= p.life) continue
    p.px = p.x
    p.py = p.y
    p.vx *= 0.968 ** k
    p.vy = p.vy * (0.968 ** k) + 0.085 * k
    p.x += p.vx * k
    p.y += p.vy * k
    const progress = p.age / p.life
    const fade = progress > 0.62 ? 1 - (progress - 0.62) / 0.38 : 1
    const shimmer = 0.78 + 0.22 * Math.sin(p.age * 0.025 + p.twinkle)
    const alpha = Math.max(0, Math.min(1, fade * shimmer))

    ctx.strokeStyle = p.color
    ctx.globalAlpha = alpha * 0.55
    ctx.lineWidth = Math.max(1, p.r * 0.75)
    ctx.lineCap = 'round'
    ctx.beginPath()
    ctx.moveTo(p.px, p.py)
    ctx.lineTo(p.x, p.y)
    ctx.stroke()

    ctx.fillStyle = p.color
    ctx.globalAlpha = alpha
    ctx.beginPath()
    ctx.arc(p.x, p.y, p.r * (1 - progress * 0.35), 0, Math.PI * 2)
    ctx.fill()
    alive.push(p)
  }
  ctx.globalAlpha = 1
  particles = alive
  syncTelemetry()

  if (particles.length || pendingWaves.length) {
    if (particles.length && !isTabHidden()) raf = requestAnimationFrame(step)
  } else {
    stopFireworks()
  }
}

export function launchFireworks({ tier = 'first', reduced = prefersReducedMotion() } = {}) {
  stats.lastTier = tier
  if (reduced || typeof window === 'undefined') {
    stats.reducedSkips += 1
    return { started: false, reduced: true }
  }
  stopFireworks()
  mount()
  if (!canvas) return { started: false, reduced: false }
  stats.launches += 1
  const hidden = isTabHidden()
  const waves = TIER_WAVES[tier] || TIER_WAVES.first
  for (const wave of waves) {
    if (hidden) {
      pendingWaves.push({ wave, timerId: 0, fireAt: 0, remainingMs: Math.max(0, wave.delay) })
    } else if (wave.delay <= 0) {
      spawnWave(wave)
    } else {
      const entry = { wave, timerId: 0, fireAt: 0, remainingMs: wave.delay }
      pendingWaves.push(entry)
      scheduleWaveEntry(entry)
    }
  }
  syncTelemetry()
  return { started: true, reduced: false }
}

export function fireworksStats() {
  return { ...stats }
}
