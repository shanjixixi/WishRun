// #464 The four places where something can be copied, and the toasts that say so. Shared by the render tests and the
// screenshot script. Nothing here waits for a clock: `clock.run(ms)` ends a wait, `film.at(ms)` shows one moment of what
// is moving. Fixture data is fictional.
import { SWAP_REST_MS } from '../../frontend/src/lib/phase-roll.js'
import { openCoreDb } from '../../src/core/db.mjs'
import { settleFrames, waitCssSettled } from './deterministic.mjs'
import { seedFocus } from './k457-focus-ring.mjs'

export const TOAST_MS = 4200
export const COPY_MS = 1600
export const EXIT_END_MS = 200

const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkaGj4DwAFhAKAjM1mJgAAAABJRU5ErkJggg=='
const ANSWER = ['图层开关这样接：', '', '```js', 'export const depth = { visible: true, unit: "m" }', '```', '', `![水深色带](${PIXEL})`].join('\n')

/** The data of #457 plus an answer with a code block and an image, and a card with a session behind it. */
export function seedCopy(dataDir) {
  seedFocus(dataDir)
  const db = openCoreDb({ dataDir })
  try {
    db.appendTopicMessage('tp-harbor', { id: 'msg-code', role: 'assistant', content: ANSWER })
    db.updateTodo('td-layer', { sessionId: 'session-layer' })
  } finally {
    db.close()
  }
}

function hooks(parks, swapRest) {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => {}, write: async () => {} } })
  const fetch0 = window.fetch
  window.fetch = async (...args) => String(args[0]) === '/api/rpc/get-todo-conversation'
    ? Response.json({ ok: true, result: { ok: true, messages: [{ id: 'm1', role: 'assistant', content: '开关已经接好，默认打开。', timestamp: 1_798_000_000_000 }], reviewMessages: [] } })
    : fetch0(...args)

  const parked = new Map()
  const { setTimeout: set, clearTimeout: clear } = window
  let id = 1e9, now = 0
  window.setTimeout = (fn, ms, ...args) => {
    if (!parks.includes(ms)) return set(fn, ms, ...args)
    parked.set(++id, { ms, due: now + ms, fn: () => fn(...args) })
    return id
  }
  window.clearTimeout = key => { if (!parked.delete(key)) clear(key) }
  window.clock = {
    ids: ms => [...parked].filter(([, t]) => t.ms === ms).map(([key]) => key),
    /** Ends the oldest wait of this length, or the one with this id. */
    run(ms, key = clock.ids(ms)[0]) {
      const timer = parked.get(key)
      if (!timer) return false
      parked.delete(key)
      timer.fn()
      return true
    },
    /** #474 This much time goes by for all of them: whatever is due by then ends, in its order. */
    pass(ms) {
      now += ms
      const due = [...parked].filter(([, t]) => t.due <= now).sort(([, a], [, b]) => a.due - b.due)
      for (const [key] of due) clock.run(0, key)
    },
  }

  // While `film.on`, whatever starts to move stands still at its beginning. `at` moves all of it to one moment, `end`
  // lets it finish and takes the old icon away. The last moment is a hair before the end: an animation that is put at its end reports that it is over.
  const animate = Element.prototype.animate
  Element.prototype.animate = function (...args) {
    const a = animate.apply(this, args)
    if (film.on) a.pause()
    return a
  }
  // What has arrived is left alone, and so are the 0.01ms that reduced motion gives to everything.
  const moving = () => document.getAnimations().filter(a => a.playState !== 'finished' && a.effect.target.closest('.ic-toasts, .ic-icon-swap') && a.effect.getComputedTiming().endTime > 1)
  document.addEventListener('animationstart', () => { if (film.on) for (const a of moving()) a.pause() }, true)
  window.film = {
    on: false,
    at(ms) { film.on = true; for (const a of moving()) { a.pause(); a.currentTime = Math.min(ms, a.effect.getComputedTiming().endTime - 0.01) } },
    end() { film.on = false; for (const a of moving()) a.finish(); while (clock.run(swapRest)); },
    moving: () => moving().length,
  }

  const round = n => Math.round(n * 100) / 100
  window.toasts = () => [...document.querySelectorAll('.ic-toast')].map(el => {
    const css = getComputedStyle(el), r = el.getBoundingClientRect()
    return {
      text: el.querySelector('.ic-toast-text').textContent, leaving: el.classList.contains('is-leaving'), inert: el.inert, hidden: el.ariaHidden === 'true',
      events: css.pointerEvents, opacity: round(css.opacity), left: round(r.left), top: round(r.top), bottom: round(r.bottom), right: round(r.right),
    }
  })
  window.toastEl = text => [...document.querySelectorAll('.ic-toast')].find(el => el.querySelector('.ic-toast-text').textContent.startsWith(text))
  window.closeOf = text => toastEl(text).querySelector('button:last-of-type')

  // Everything a live region was given to say, once per text that was added.
  window.said = []
  const region = node => node.parentElement?.closest('[aria-live], [role=status], [role=alert], [role=log]')
  new MutationObserver(list => {
    for (const m of list) for (const node of m.type === 'characterData' ? [m.target] : m.addedNodes) {
      const text = node.textContent?.trim()
      if (text && region(node) && !(node.parentElement.closest('[aria-hidden=true]'))) said.push(text)
    }
  }).observe(document, { subtree: true, childList: true, characterData: true })
}

const withText = (sel, text) => `[...document.querySelectorAll('${sel}')].find(el => el.textContent.includes(${JSON.stringify(text)}))`
const LAST = "[...document.querySelectorAll('[data-testid=assistant-msg]')].at(-1)"

/** Where each button is, and the words it is announced with. */
export const SPOTS = {
  message: { file: 'ChatStream.jsx', button: `${LAST}?.querySelector('.ic-msg-act-btn')`, said: { zh: '已复制消息文本', en: 'Message copied' } },
  code: { file: 'RichContent.jsx', button: `${LAST}?.querySelector('.ic-md-codeblock-head button')`, said: { zh: '已复制代码块', en: 'Code block copied' } },
  image: { file: 'RichContent.jsx', button: `${LAST}?.querySelectorAll('.ic-media-actions button')[1]`, said: { zh: '已复制图片到剪贴板', en: 'Image copied to clipboard' } },
  log: { file: 'RunLogPanel.jsx', button: "document.querySelector('[data-testid=runlog-transcript-msg] .ic-runlog-msg-head button')", said: { zh: '已复制完整消息', en: 'Full message copied' } },
  diff: { file: 'TodoDetailDrawer.jsx', button: "document.querySelector('.ic-diff-file-stats button')", said: { zh: '已复制 src/layers/depth.js 差异', en: 'Copied diff for src/layers/depth.js' } },
}

/** Adds the hooks above to a page of `withPhonePage`. `parks`: the lengths of the timers that wait for `clock.run`; the end of a cross-fade waits for `film.end`. */
export async function copyPage({ send, evaluate, wait, go }, parks = [TOAST_MS, COPY_MS]) {
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${hooks})(${JSON.stringify([...parks, SWAP_REST_MS])}, ${SWAP_REST_MS})` })
  const click = async expr => { await wait(`!!(${expr})`, expr); await evaluate(`(${expr}).click()`) }
  return {
    motion: value => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] }),
    click,
    /** Goes to where the button is. */
    async open(spot, locale = 'zh') {
      const card = spot === 'log' || spot === 'diff'
      await go(`&welcome=0&topic=tp-harbor${card ? '&todo=td-layer' : ''}`, locale)
      if (spot === 'log') {
        await click("document.querySelector('[data-testid=drawer-tab-run]')")
        await click("document.querySelector('[data-testid=btn-runlog-transcript]')")
      }
      if (spot === 'diff') await click(withText('.ic-drawer .ic-tab-btn', locale === 'zh' ? '差异' : 'Diff'))
      const { button } = SPOTS[spot]
      await wait(`!!(${button})`, `the button of ${spot}`)
      await evaluate(`(${button}).scrollIntoView({ block: 'center' })`)
      // The drawer slides in, and then the view in it does.
      if (card) await waitCssSettled(evaluate, '.ic-drawer', { extraExpr: "el.getAnimations({ subtree: true }).every(a => a.playState === 'finished' || a.effect.getComputedTiming().endTime === Infinity)" })
      await settleFrames(evaluate)
    },
    /** Presses a copy button and waits for its toast to be there and to stand still. */
    async copy(spot, locale = 'zh') {
      const had = await evaluate('toasts().length')
      await click(SPOTS[spot].button)
      await wait(`toasts().length === ${had + 1} && toasts().at(-1).text === ${JSON.stringify(SPOTS[spot].said[locale])}`, `the toast of ${spot}`)
    },
  }
}
