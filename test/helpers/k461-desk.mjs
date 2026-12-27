// #461 One kernel and one page for the two beats in which a handled card leaves the Wish Desk. The test decides when the
// answer of the kernel arrives and when a beat ends, so no assertion waits for a moment to come by. Fixture data is
// fictional.
import { join } from 'node:path'
import { createCoreEngine } from '../../src/core/index.mjs'
import { createStandaloneServer } from '../../src/server.mjs'
import { createDeferredGate, settleFrames, waitCssSettled } from './deterministic.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, stop, waitFor } from './real-render.mjs'
import { makeTempRoot, removeTempRoot } from './temp-dir.mjs'

const q = JSON.stringify
const MINUTE = 60_000

/** The timers of the two beats, by their length: a tick on a phone, a row without a tick, a row with one. */
export const BEATS = Object.freeze({ tick: 140, plain: 220, own: 360 })

// `beats.hold` parks these timers instead of starting them. `beats.end(ms)` runs the oldest parked one of that length.
function pageHooks(lengths) {
  localStorage.setItem('infinite-code:locale', new URLSearchParams(location.search).get('locale') || 'zh')
  window.pageErrors = []
  addEventListener('error', e => window.pageErrors.push(String(e.message)))
  addEventListener('unhandledrejection', e => window.pageErrors.push(String(e.reason?.message || e.reason)))
  window.byId = id => document.querySelector('[data-testid="' + id + '"]')
  window.shown = () => window.byId('deck-active-card')?.dataset.cardId || ''
  window.rows = () => [...document.querySelectorAll('[data-row-id]')].map(el => el.dataset.rowId)
  window.leaving = () => [...document.querySelectorAll('[data-leaving-id]')]
    .map(el => [el.dataset.leavingId, el.classList.contains('is-own') ? 'own' : 'plain', el.querySelector('.ic-deck-row-tick') ? 'tick' : ''].filter(Boolean).join(' '))
  window.toasts = () => [...document.querySelectorAll('.ic-toast-text')].map(el => el.innerText)

  const live = new Map()
  const [start, stopTimer] = [window.setTimeout, window.clearTimeout]
  window.beats = {
    hold: false,
    holdGuard: false,
    started: [], // the length of every beat so far
    live: () => [...live.values()].map(t => t.ms).sort((a, b) => a - b),
    end(ms) {
      const [id, timer] = [...live].find(([, t]) => t.ms === ms && t.parked) || []
      if (!timer) return false
      live.delete(id)
      timer.fn()
      return true
    },
  }
  let parked = 0
  window.setTimeout = (fn, ms, ...args) => {
    if (!lengths.includes(ms) && !(window.beats.holdGuard && ms === 400)) return start(fn, ms, ...args)
    window.beats.started.push(ms)
    const run = () => fn(...args)
    const hold = window.beats.hold
    const id = hold ? -(++parked) : start(() => { live.delete(id); run() }, ms)
    live.set(id, { ms, fn: run, parked: hold })
    return id
  }
  window.clearTimeout = id => {
    live.delete(id)
    stopTimer(id)
  }

  // Everything that ever carried a tick, however short.
  window.ticks = []
  new MutationObserver(() => {
    for (const el of document.querySelectorAll('.ic-deck-row-tick, [data-phase="done"]')) {
      const id = el.closest('[data-leaving-id]')?.dataset.leavingId || el.dataset.testid
      if (!window.ticks.includes(id)) window.ticks.push(id)
    }
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-phase', 'class'] })
}

/**
 * `body` gets the page helpers, the kernel and:
 * - `cards(n, options)`: open cards a minute apart, the longest wait first;
 * - `answers`: what the kernel does with the next requests of `name`: `hold(name)` keeps the answer back after the work is
 *   done and the event is out, `park(name)` keeps the request itself back, `refuse(name, message)` fails it;
 * - `silent(on)`: card events do not reach the page.
 */
export async function withDesk(signal, body, { webDistDir, deviceScaleFactor = 1 } = {}) {
  const root = makeTempRoot('ic-k461-')
  let web, browser, page
  let mute = false
  const core = createCoreEngine({
    dataDir: root, workspaceDir: root, adapters: new Map(), log: {},
    emitEvent(type, data) { if (!mute || !type.startsWith('core.card.')) web?.broadcast({ type, data }) },
  })
  const unwatch = signal ? killOnAbort(signal, () => [browser?.proc]) : () => {}
  try {
    await core.orchestrator.startupRecovery
    const { db } = core
    db.updateSettings({ onboardingCompleted: true })
    const calls = []
    const plans = []
    const { dispatchRpc } = core
    core.dispatchRpc = async (name, input, ...rest) => {
      calls.push({ name, input })
      const at = plans.findIndex(plan => plan.name === name)
      const [plan] = at < 0 ? [] : plans.splice(at, 1)
      if (plan?.how === 'refuse') throw Object.assign(new Error(plan.message), { statusCode: 503 })
      if (plan?.how === 'park') await plan.gate.enter()
      const res = await dispatchRpc(name, input, ...rest)
      if (plan?.how === 'hold') await plan.gate.enter()
      return res
    }
    const plan = (how, name, extra = {}) => {
      const gate = createDeferredGate()
      plans.push({ how, name, gate, ...extra })
      return gate
    }
    web = createStandaloneServer({ core, ...(webDistDir ? { webDistDir } : {}) })
    const { port } = await web.listen(0)
    browser = await launchChromium({ binary: findChromium(), userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { evaluate, send } = page
    const wait = (expr, what = expr) => waitFor(() => evaluate(expr), what)
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageHooks})(${q(Object.values(BEATS))})` })
    const project = db.createProject({ name: '星图', displayName: '星图手册', autoDispatch: false })
    const topic = db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
    const settle = async () => {
      await waitCssSettled(evaluate, '[data-testid="card-deck-stage"]')
      await settleFrames(evaluate)
    }
    await body({
      core, db, project, topic, page, evaluate, send, wait, settle,
      calls: name => calls.filter(c => c.name === name),
      answers: {
        hold: name => plan('hold', name),
        park: name => plan('park', name),
        refuse: (name, message) => plan('refuse', name, { message }),
      },
      silent: on => { mute = on },
      cards: (titles, { kind = 'decision', status = 'open', age = 60 } = {}) => titles.map((title, i) => {
        const { id } = db.createCard({
          kind, projectId: project.id, topicId: topic.id, title,
          ...(kind === 'decision' ? { questions: [{ id: 'q', prompt: `${title}？`, options: [{ id: 'a', label: '方案一' }, { id: 'b', label: '方案二' }] }] } : {}),
        })
        const at = Date.now() - (age - i) * MINUTE
        db.db.prepare('UPDATE cards SET status = ?, created_at = ?, updated_at = ? WHERE id = ?').run(status, at, at, id)
        return id
      }),
      size: (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, mobile: width < 700, deviceScaleFactor }),
      motion: value => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] }),
      /** Loads the page and opens the desk the way a user does, or with `card` the way a link or a notification does. */
      open: async ({ theme = 'light', locale = 'zh', card = '' } = {}) => {
        await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=${theme}&locale=${locale}&welcome=0&topic=${topic.id}${card && `&card=${card}`}` })
        await wait("document.readyState === 'complete' && !!document.querySelector('.ic-shell[data-ic-ready=\"true\"]')")
        await wait(card ? "!!byId('card-deck-stage')" : "!!byId('card-deck-stage') || (byId('approval-inbox-btn')?.click(), false)")
        await wait("!!byId('deck-list')")
        await settle()
      },
      click: async id => {
        await wait(`(el => !!el && !el.disabled && el.getAttribute('aria-disabled') !== 'true')(byId(${q(id)}))`, `${id} can be pressed`)
        await evaluate(`byId(${q(id)}).focus(); byId(${q(id)}).click()`)
      },
      /** ⌘ with a key. Not typed into the browser: after a typed ⌘↩ headless Chromium holds back the tasks of the page. */
      shortcut: key => evaluate(`!(document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: ${q(key)}, metaKey: true, bubbles: true, cancelable: true }))`),
      press: async (key, { code = key, vk = 0, text = '' } = {}) => {
        const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }
        await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text } : {}) })
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
      },
    })
    return await evaluate('pageErrors')
  } catch (err) {
    if (page) err.message += `\n${await page.evaluate("document.body.innerText.slice(0, 700) + '\\n' + JSON.stringify([rows(), leaving(), beats.live(), toasts()])").catch(() => '')}`
    throw err
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await web?.close()
    await core.dispose()
    removeTempRoot(root)
  }
}
