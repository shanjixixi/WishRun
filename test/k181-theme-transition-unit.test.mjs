// @tier unit @area shell
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  THEME_FALLBACK_MS,
  THEME_FEATHER_MAX_PX,
  THEME_FEATHER_MIN_PX,
  THEME_FEATHER_RATIO,
  THEME_TRANSITION_EASING,
  THEME_TRANSITION_MS,
  computeFeatherWidth,
  maxRevealRadius,
  runThemeTransition,
  supportsFeatheredViewTransition,
} from '../frontend/src/lib/theme-transition.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = rel => readFileSync(join(ROOT, rel), 'utf8')

function createMockEnv({ startViewTransition = null, reducedMotion = false, registerProperty = true, maskSupport = true } = {}) {
  const listeners = new Map()
  const props = new Map()
  const bodyChildren = []
  const root = {
    dataset: { theme: 'light' },
    style: {
      setProperty(k, v) { props.set(k, v) },
      getPropertyValue(k) { return props.get(k) || '' },
    },
  }
  const win = {
    innerWidth: 1440,
    innerHeight: 900,
    matchMedia: q => ({
      matches: q.includes('prefers-reduced-motion') ? reducedMotion : false,
    }),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn)
    },
    dispatch(type) {
      for (const fn of [...(listeners.get(type) || [])]) fn()
    },
    listenerCount(type) {
      return listeners.get(type)?.size || 0
    },
  }
  const doc = {
    documentElement: root,
    body: {
      appendChild(el) { bodyChildren.push(el); return el },
      children: bodyChildren,
    },
    querySelector() { return null },
    createElement(tag) {
      const el = {
        tagName: tag.toUpperCase(),
        className: '',
        dataset: {},
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = v },
        remove() {
          const i = bodyChildren.indexOf(el)
          if (i >= 0) bodyChildren.splice(i, 1)
        },
      }
      return el
    },
  }
  if (startViewTransition) doc.startViewTransition = startViewTransition
  const cssObj = {
    registerProperty: registerProperty ? () => {} : undefined,
    supports: (p, v) => maskSupport && (p === 'mask-image' || p === '-webkit-mask-image') && v.includes('radial-gradient'),
  }
  return { win, doc, cssObj, root, props, bodyChildren }
}

async function withMockGlobals(env, fn) {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    CSS: globalThis.CSS,
  }
  globalThis.window = env.win
  globalThis.document = env.doc
  globalThis.CSS = env.cssObj
  try {
    return await fn()
  } finally {
    if (saved.window === undefined) delete globalThis.window
    else globalThis.window = saved.window
    if (saved.document === undefined) delete globalThis.document
    else globalThis.document = saved.document
    if (saved.CSS === undefined) delete globalThis.CSS
    else globalThis.CSS = saved.CSS
  }
}

test('k181 constants, feather math & CSS / web/dist/app.css feathered boundary contract', () => {
  assert.ok(THEME_TRANSITION_MS >= 700 && THEME_TRANSITION_MS <= 900, `expected 700..900ms, got ${THEME_TRANSITION_MS}`)
  assert.ok(THEME_FALLBACK_MS >= 700 && THEME_FALLBACK_MS <= 900, `expected fallback 700..900ms, got ${THEME_FALLBACK_MS}`)
  assert.equal(THEME_TRANSITION_MS, 850)
  assert.equal(THEME_FALLBACK_MS, 800)
  assert.equal(THEME_TRANSITION_EASING, 'cubic-bezier(0.37, 0, 0.63, 1)')

  // Feather width scales proportionally with reveal radius and clamps cleanly to [180, 420].
  assert.equal(computeFeatherWidth(0), THEME_FEATHER_MIN_PX)
  assert.equal(computeFeatherWidth(-10), THEME_FEATHER_MIN_PX)
  assert.equal(computeFeatherWidth(400), THEME_FEATHER_MIN_PX)
  assert.equal(computeFeatherWidth(1000), Math.round(1000 * THEME_FEATHER_RATIO))
  assert.equal(computeFeatherWidth(maxRevealRadius({ x: 1415, y: 26 }, 1440, 900)), THEME_FEATHER_MAX_PX)
  assert.equal(computeFeatherWidth(maxRevealRadius({ x: 354, y: 26 }, 390, 844)), 232)

  // Source JS no longer uses hard-edge circular clipPath animation.
  const js = read('frontend/src/lib/theme-transition.js')
  assert.doesNotMatch(js, /\bclipPath\b/, 'hard-edge clipPath must be replaced with feathered radial mask')
  assert.match(js, /--ic-vt-feather/, 'theme-transition.js must publish --ic-vt-feather')

  // Source tokens.css & app.css + compiled web/dist/app.css carry all softened transition rules.
  const tokens = read('frontend/src/styles/tokens.css')
  assert.match(tokens, /--motion-theme:\s*850ms;/)
  assert.match(tokens, /--motion-theme-fallback:\s*800ms;/)
  assert.match(tokens, /--ease-theme:\s*cubic-bezier\(0\.37,\s*0,\s*0\.63,\s*1\);/)
  assert.match(tokens, /--ic-vt-feather:\s*\d+px;/)
  assert.match(tokens, /--ic-vt-progress:\s*1;/)
  assert.match(tokens, /--ic-vt-anim:\s*none;/)

  const appCss = read('frontend/src/styles/app.css')
  assert.match(appCss, /@property --ic-vt-progress\s*\{/)
  assert.match(appCss, /@keyframes ic-theme-reveal\s*\{/)
  assert.match(appCss, /::view-transition-new\(root\)\s*\{[\s\S]*?mask-image:\s*radial-gradient\(/)
  assert.match(appCss, /::view-transition-new\(root\)\s*\{[\s\S]*?-webkit-mask-image:\s*radial-gradient\(/)
  assert.match(appCss, /\.ic-theme-veil\s*\{[\s\S]*?filter:\s*blur\(28px\)/)
  assert.match(appCss, /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?--ic-vt-anim:\s*none;/)
  assert.doesNotMatch(appCss, /#[0-9a-fA-F]{3,8}\b/, 'app.css remains zero raw hex literals')
  assert.doesNotMatch(appCss, /\b(?:rgba?|hsla?)\s*\(/, 'app.css remains zero raw rgb/hsl literals')

  const distCss = read('web/dist/app.css')
  assert.match(distCss, /@property --ic-vt-progress\{/)
  assert.match(distCss, /@keyframes ic-theme-reveal\{/)
  assert.match(distCss, /::view-transition-new\(root\)\{[^}]*mask-image:radial-gradient\(/)
  assert.match(distCss, /\.ic-theme-veil\{[^}]*filter:blur\(28px\)/)
})

test('k181 View Transitions: pointerdown skip and re-entrancy', async () => {
  // 1. View Transitions path: sets CSS vars, telemetry, pointerdown skip & re-entrancy cancellation
  const vts = []
  const env = createMockEnv({
    startViewTransition(cb) {
      let resolveFinished
      const vt = {
        skipped: 0,
        ready: Promise.resolve(),
        finished: new Promise(r => { resolveFinished = r }),
        skipTransition() {
          vt.skipped += 1
          resolveFinished()
        },
        finish() {
          resolveFinished()
        },
      }
      cb()
      vts.push(vt)
      return vt
    },
  })

  await withMockGlobals(env, async () => {
    assert.equal(supportsFeatheredViewTransition(), true)
    runThemeTransition({
      prevResolved: 'light',
      nextResolved: 'dark',
      origin: { x: 1400, y: 26 },
      applyAndCommit: () => { env.root.dataset.theme = 'dark'; return { pref: 'dark', resolved: 'dark' } },
    })
    assert.equal(vts.length, 1)
    assert.equal(env.root.dataset.themeTransition, 'to-dark')
    assert.equal(env.props.get('--ic-vt-x'), '1400px')
    assert.equal(env.props.get('--ic-vt-y'), '26px')
    assert.equal(env.props.get('--ic-vt-feather'), '420px')
    assert.equal(env.win.listenerCount('pointerdown'), 1)

    // Re-enter mid-transition (dark -> light): previous VT is skipped cleanly and cannot wipe new state.
    runThemeTransition({
      prevResolved: 'dark',
      nextResolved: 'light',
      origin: { x: 1400, y: 26 },
      applyAndCommit: () => { env.root.dataset.theme = 'light'; return { pref: 'light', resolved: 'light' } },
    })
    assert.equal(vts.length, 2)
    assert.equal(vts[0].skipped, 1, 'previous in-flight VT must be skipped on re-entry')
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(env.root.dataset.themeTransition, 'to-light', 'stale VT cleanup must not clear active transition')
    assert.equal(env.win.listenerCount('pointerdown'), 1, 'skip listener must not leak across re-entries')

    // pointerdown immediately skips the active VT and cleans up.
    env.win.dispatch('pointerdown')
    assert.equal(vts[1].skipped, 1, 'pointerdown must skip active VT')
    await vts[1].finished
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(env.root.dataset.themeTransition, undefined)
    assert.equal(env.win.listenerCount('pointerdown'), 0)
  })
})

test('k181 fallback without registerProperty: veil, pointerdown skip and re-entrancy', async () => {
  const fbEnv = createMockEnv({ startViewTransition: () => {}, registerProperty: false })
  await withMockGlobals(fbEnv, async () => {
    assert.equal(supportsFeatheredViewTransition(), false, 'missing CSS.registerProperty degrades safely to fallback')
    runThemeTransition({
      prevResolved: 'light',
      nextResolved: 'dark',
      origin: { x: 100, y: 20 },
      applyAndCommit: () => { fbEnv.root.dataset.theme = 'dark'; return { pref: 'dark', resolved: 'dark' } },
    })
    assert.equal(fbEnv.root.dataset.themeTransition, 'fallback')
    assert.equal(fbEnv.bodyChildren.length, 1)
    assert.equal(fbEnv.bodyChildren[0].dataset.testid, 'theme-transition-veil')
    assert.equal(fbEnv.win.listenerCount('pointerdown'), 1)

    // Re-entry in fallback replaces old veil without leaving duplicates.
    runThemeTransition({
      prevResolved: 'dark',
      nextResolved: 'light',
      origin: { x: 100, y: 20 },
      applyAndCommit: () => { fbEnv.root.dataset.theme = 'light'; return { pref: 'light', resolved: 'light' } },
    })
    assert.equal(fbEnv.bodyChildren.length, 1, 'fallback re-entry removes previous veil before appending new one')
    assert.match(fbEnv.bodyChildren[0].className, /\bis-to-light\b/)

    // pointerdown skips fallback immediately.
    fbEnv.win.dispatch('pointerdown')
    assert.equal(fbEnv.bodyChildren.length, 0)
    assert.equal(fbEnv.root.dataset.themeTransition, undefined)
    assert.equal(fbEnv.win.listenerCount('pointerdown'), 0)
  })
})

test('k181 prefers-reduced-motion: instant commit, zero veil', async () => {
  const rmEnv = createMockEnv({ reducedMotion: true, startViewTransition: () => { throw new Error('must not call VT') } })
  await withMockGlobals(rmEnv, async () => {
    const res = runThemeTransition({
      prevResolved: 'light',
      nextResolved: 'dark',
      applyAndCommit: () => { rmEnv.root.dataset.theme = 'dark'; return { pref: 'dark', resolved: 'dark' } },
    })
    assert.equal(res.resolved, 'dark')
    assert.equal(rmEnv.bodyChildren.length, 0)
    assert.equal(rmEnv.root.dataset.themeTransition, undefined)
  })
})

test('k181 no transition object: commit once and release the skip listener', async () => {
  const env = createMockEnv({ startViewTransition(commit) { commit() } })
  await withMockGlobals(env, async () => {
    let calls = 0
    const result = runThemeTransition({
      prevResolved: 'light', nextResolved: 'dark',
      applyAndCommit() { calls++; return { resolved: 'dark' } },
    })
    assert.equal(calls, 1)
    assert.equal(result.resolved, 'dark')
    assert.equal(env.root.dataset.themeTransition, 'to-dark')
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(env.root.dataset.themeTransition, undefined)
    assert.equal(env.win.listenerCount('pointerdown'), 0)
    assert.equal(env.bodyChildren.length, 0)
  })
})
