// One topic whose agent is at work, on a real kernel and in a real browser (#462). Only the engine is played by the caller:
// `emit()` sends what an engine would report. Motion is looked at frame by frame: `live.hold()` keeps the timers that end a
// motion waiting, `live.seek(ms)` puts every animation of the run block at that time, `live.release()` lets it all finish.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createOrchestrator } from '../../src/core/index.mjs'
import { createSessionRuntime } from '../../src/session-runtime.mjs'
import { createStandaloneServer } from '../../src/server.mjs'
import { PHASE_DWELL_MS, SWAP_REST_MS } from '../../frontend/src/lib/phase-roll.js'
import { settleFrames } from './deterministic.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, stop, waitFor } from './real-render.mjs'
import { closePageServer } from './render-matrix.mjs'
import { makeTempRoot, removeTempRoot } from './temp-dir.mjs'

// --motion-normal + the 80ms after which useHeightMotion settles without a transitionend.
const HEIGHT_SETTLE_MS = 280

function script(ends) {
  window.pageErrors = []
  addEventListener('error', e => pageErrors.push(String(e.message)))
  addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason?.message || e.reason)))
  localStorage.setItem('infinite-code:locale', 'zh')

  const { setTimeout: set, clearTimeout: clear } = window
  let held = null
  let id = 1e9
  window.setTimeout = (fn, ms, ...args) => {
    if (!held || !ends.includes(ms)) return set(fn, ms, ...args)
    held.set(++id, () => fn(...args))
    return id
  }
  window.clearTimeout = key => { if (!held?.delete(key)) clear(key) }

  const q = sel => document.querySelector(sel)
  const block = () => q('[data-testid=live-run-block]')
  const motions = () => document.getAnimations().filter(a => block()?.contains(a.effect.target))
  const finite = a => a.effect.getComputedTiming().iterations !== Infinity
  window.live = {
    q, block,
    status: () => q('[data-testid=live-run-status]'),
    // The line on screen now, without the copy that is leaving.
    line: () => [...live.status()?.querySelectorAll('.ic-live-status-text > :not(.is-out)') || []].map(el => el.textContent).join('|'),
    rect: sel => { const r = q(sel).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } },
    hold: () => { held ??= new Map() },
    // `loop`: the time of the endless ones, when it is not the same.
    seek: (ms, loop = ms) => { for (const a of motions()) { a.pause(); a.currentTime = finite(a) ? Math.min(ms, a.effect.getComputedTiming().endTime) : loop } },
    release: () => {
      const due = [...held?.values() || []]
      held = null
      for (const a of motions()) if (finite(a)) a.finish(); else a.play()
      for (const fn of due) fn()
    },
    // The click, and whatever it set in motion stopped before the first frame.
    clickHeld: async sel => { live.hold(); q(sel).click(); await null; live.seek(0) },
    loops: root => [...root.querySelectorAll('*')].filter(el => getComputedStyle(el).animationIterationCount === 'infinite' && getComputedStyle(el).animationName !== 'none').length,
  }
}

/** `history`: messages above the run. `dist`: another build of the frontend. `body` gets the page and `emit()`. */
export async function withLiveRun(signal, { dist, history = 0, width = 1280, height = 860, scale = 1, motion = 'no-preference' }, body) {
  const root = makeTempRoot('ic-k462-live-')
  let web, browser, page
  const turns = []
  const handlers = new Set()
  const runtime = createSessionRuntime({
    dataDir: root, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
    adapter: {
      onUpdate(fn) { handlers.add(fn); return () => handlers.delete(fn) },
      async createSession({ sessionId }) { return { sessionId } },
      prompt() { const turn = Promise.withResolvers(); turns.push(turn); return turn.promise },
      async cancel() { turns.at(-1)?.resolve({ stopReason: 'cancelled' }) },
    },
  })
  const core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    await core.startupRecovery
    const { db } = core
    db.updateSettings({ onboardingCompleted: true })
    const topic = db.createTopic({ title: '月相日历小组件' })
    for (let i = 0; i < history; i++) db.appendTopicMessage(topic.id, { role: i % 2 ? 'assistant' : 'user', content: `第 ${i + 1} 条历史消息` })
    web = createStandaloneServer({ core, runtime, ...(dist && { webDistDir: dist }) })
    const { port } = await web.listen(0)
    browser = await launchChromium({ binary: findChromium(), userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { evaluate, send } = page
    await send('Page.enable')
    await send('Emulation.setDeviceMetricsOverride', { width, height, mobile: width <= 860, deviceScaleFactor: scale })
    const setMotion = value => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] })
    await setMotion(motion)
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${script})(${JSON.stringify([PHASE_DWELL_MS, SWAP_REST_MS, HEIGHT_SETTLE_MS])})` })
    const wait = (expr, what = expr) => waitFor(() => evaluate(expr), what)
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=light&welcome=0&topic=${topic.id}` })
    await wait("!!document.querySelector('[data-ic-ready=true]') && !!document.querySelector('[data-testid=chat-composer-input]')", 'workbench ready')
    await core.dispatchRpc('send-topic-message', { topicId: topic.id, content: '给月相日历加一个小组件' })
    await waitFor(() => turns.length > 0, 'the engine has the turn')
    await wait('!!live.status()', 'the run block')
    const emit = (...events) => {
      for (const event of events) for (const fn of handlers) fn({ sessionId: db.getTopic(topic.id).sessionId, ...event })
    }
    await body({ evaluate, send, wait, emit, setMotion, frames: n => settleFrames(evaluate, n), finish: () => turns.at(-1).resolve({ stopReason: 'end_turn' }) })
    assert.deepEqual(await evaluate('window.pageErrors'), [])
  } finally {
    unwatch()
    turns.at(-1)?.resolve({ stopReason: 'cancelled' })
    if (web) await closePageServer(web, page ? [page] : [], signal).catch(() => {})
    page?.close()
    await stop(browser?.proc)
    runtime.close()
    core.dispose()
    removeTempRoot(root)
  }
}
