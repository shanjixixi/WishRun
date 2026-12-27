// @tier render @area board topics shell
// #475 A phone's lists move only with the finger. Without a keyboard nothing is written to the page's box, new content
// waits until the list stands still, and a running card's light stays inside the card. Real kernel, Chromium and touches;
// what is counted are writes, positions and sizes, never time.
import assert from 'node:assert/strict'
import test from 'node:test'
import { REST_MS, watchTouchScroll } from '../frontend/src/lib/touch-scroll.js'
import { openCoreDb } from '../src/core/db.mjs'
import { settleFrames } from './helpers/deterministic.mjs'
import { NOTE, seedAskFirst, startRuns } from './helpers/k459-askfirst.mjs'
import { withLiveRun } from './helpers/live-run-page.mjs'
import { openPhonePage, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest, rpc } from './helpers/real-render.mjs'

const options = { skip: !findChromium() && 'no Chromium/Chrome binary found', timeout: 110_000 }
const CHAT = "document.querySelector('[data-testid=chat-messages]')"
const INPUT = "document.querySelector('[data-testid=chat-composer-input]')"
const PANE = "document.querySelector('.ic-workbench[data-phone-panel=board] .ic-board-pane')"
const card = id => `document.querySelector('[data-testid=todo-card-${id}]')`

/** Everything the page writes to the style and the attributes of one element from now on, also when nothing changes by it. */
const watchWrites = el => `(() => {
  const el = ${el}
  delete el.style // a watch from before
  const { style } = el
  window.writes = []
  Object.defineProperty(el, 'style', { configurable: true, value: new Proxy(style, {
    get: (_, key) => typeof style[key] !== 'function' ? style[key]
      : (...args) => { if (key !== 'getPropertyValue') writes.push(args[0]); return style[key](...args) },
    set: (_, key, value) => { writes.push(key); style[key] = value; return true },
  }) })
  for (const name of ['toggleAttribute', 'setAttribute', 'removeAttribute']) {
    el[name] = (...args) => { writes.push(args[0]); return Element.prototype[name].apply(el, args) }
  }
})()`

/** The visual viewport as a phone reports it: its height and how far the page is panned, with both of its events. */
const viewport = (evaluate, height, top = 0) => evaluate(`(() => {
  for (const [key, value] of [['height', ${height}], ['offsetTop', ${top}]]) Object.defineProperty(visualViewport, key, { configurable: true, get: () => value })
  for (const type of ['resize', 'scroll']) visualViewport.dispatchEvent(new Event(type))
})()`)
const takeWrites = 'writes.splice(0)'

/** One finger. `move` waits until the page has drawn what the step did. */
async function finger({ send, evaluate }) {
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 })
  let last
  const touch = async (type, y) => {
    last = y
    await send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: 195, y }] })
    await settleFrames(evaluate, 3)
  }
  return {
    down: y => touch('touchStart', y),
    move: async (by, step = 10) => { for (let left = Math.abs(by); left > 0; left -= step) await touch('touchMove', last + Math.sign(by) * Math.min(step, left)) },
    up: () => touch('touchEnd'),
    at: () => last,
  }
}

/** A list and a node outside it, with a clock that only `tick` moves. Every touch event names its fingers as a browser does. */
function touchStage() {
  let now = 0
  let id = 0
  const jobs = new Map()
  const later = (fn, ms) => { jobs.set(++id, [now + ms, fn]); return id }
  const view = { setTimeout: later, clearTimeout: key => jobs.delete(key), requestAnimationFrame: fn => later(fn, 16), cancelAnimationFrame: key => jobs.delete(key) }
  const node = parent => {
    const own = new Set()
    return {
      parent, own, ownerDocument: { defaultView: view },
      contains(other) { for (let n = other; n; n = n.parent) if (n === this) return true; return false },
      addEventListener(type, fn) { if (![...own].some(([t, f]) => t === type && f === fn)) own.add([type, fn]) },
      removeEventListener(type, fn) { for (const entry of own) if (entry[0] === type && entry[1] === fn) own.delete(entry) },
    }
  }
  const list = node(null), row = node(list), other = node(list), outside = node(null)
  const fire = (target, type, event = {}) => { for (let n = target; n; n = n.parent) for (const [t, fn] of [...n.own]) if (t === type) fn({ type, target, ...event }) }
  const down = new Map()
  const touches = () => [...down].map(([identifier, target]) => ({ identifier, target }))
  return {
    list, row, other, outside,
    press(finger, target) { down.set(finger, target); fire(target, 'touchstart', { touches: touches(), changedTouches: [{ identifier: finger, target }] }) },
    lift(finger, type = 'touchend') { const target = down.get(finger); down.delete(finger); fire(target, type, { touches: touches(), changedTouches: [{ identifier: finger, target }] }) },
    /** A finger the browser forgets without a word. */
    lose: finger => down.delete(finger),
    scroll: () => fire(list, 'scroll'),
    tick(ms) { for (const until = now + ms; ;) { const next = [...jobs].filter(([, [at]]) => at <= until).sort((a, b) => a[1][0] - b[1][0])[0]; if (!next) { now = until; return } jobs.delete(next[0]); now = next[1][0]; next[1][1]() } },
    listeners: () => [list, row, other, outside].reduce((n, { own }) => n + own.size, 0),
  }
}

test('#475 touch: only the fingers that began on the list hold it', () => {
  const REST = REST_MS + 20
  const run = body => {
    const stage = touchStage()
    const touch = watchTouchScroll(stage.list)
    let rests = 0
    touch.onRest(() => { rests += 1 })
    body({ ...stage, touch, rests: () => rests })
  }
  for (const end of ['touchend', 'touchcancel']) {
    run(({ press, lift, scroll, tick, touch, rests, row }) => {
      press(1, row)
      tick(1000)
      assert.ok(touch.busy(), 'one finger holds the list for as long as it is down')
      lift(1, end)
      for (let i = 0; i < 5; i += 1) { tick(REST_MS - 20); scroll() }
      assert.ok(touch.busy(), 'and what it has set in motion')
      assert.equal(rests(), 0)
      tick(REST)
      assert.deepEqual([touch.busy(), rests()], [false, 1])
      scroll()
      assert.equal(touch.busy(), false, 'scrolling without a finger does not count')
    })
    // The finger outside the list stays down after the one on it has left.
    for (const first of ['inside', 'outside']) {
      run(({ press, lift, tick, touch, rests, row, outside }) => {
        for (const finger of first === 'inside' ? [1, 2] : [2, 1]) press(finger, finger === 1 ? row : outside)
        lift(1, end)
        assert.ok(touch.busy(), 'the glide')
        tick(REST)
        assert.deepEqual([touch.busy(), rests()], [false, 1], `the ${first} finger came first: at rest although a finger elsewhere is down`)
        lift(2, end)
        tick(REST)
        assert.deepEqual([touch.busy(), rests()], [false, 1])
      })
    }
    run(({ press, lift, tick, touch, rests, row, other, outside }) => {
      press(1, row)
      press(2, outside)
      lift(2, end)
      tick(1000)
      assert.deepEqual([touch.busy(), rests()], [true, 0], 'a finger that leaves elsewhere releases nothing')
      press(3, other)
      lift(1, end)
      tick(1000)
      assert.deepEqual([touch.busy(), rests()], [true, 0], 'the second finger on the list still holds it')
      lift(3, end)
      tick(REST)
      assert.deepEqual([touch.busy(), rests()], [false, 1])
    })
  }
  run(({ press, lift, lose, tick, touch, row, other }) => {
    press(1, row)
    lose(1)
    press(2, other)
    lift(2)
    tick(REST)
    assert.equal(touch.busy(), false, 'a finger the browser has forgotten does not hold the list for ever')
  })
  run(({ press, lift, tick, touch, rests, row }) => {
    press(1, row)
    touch.release()
    assert.equal(touch.busy(), false, 'the app takes over')
    lift(1)
    tick(REST)
    assert.equal(rests(), 0)
  })
})

test('#475 touch: a node is only listened to while a finger is on it, and stopping leaves nothing behind', () => {
  const stage = touchStage()
  const touch = watchTouchScroll(stage.list)
  const own = stage.listeners()
  stage.press(1, stage.row)
  stage.press(2, stage.row)
  stage.lift(1)
  assert.ok(stage.listeners() > own, 'the second finger is on the same node')
  stage.lift(2)
  assert.equal(stage.listeners(), own)
  stage.press(1, stage.row)
  stage.press(2, stage.other)
  touch.stop()
  assert.equal(stage.listeners(), 0)
})

renderTest('#475 chat: a viewport without a keyboard writes nothing, a keyboard is written once and leaves the composer whole', options,
  signal => withLiveRun(signal, { history: 12, width: 390, height: 844 }, async ({ evaluate, send }) => {
    const box = `(() => {
      const shell = document.querySelector('.ic-shell').getBoundingClientRect(), el = ${INPUT}, r = el.getBoundingClientRect()
      return { top: shell.top, bottom: shell.bottom, input: [r.top, r.bottom], keyboard: document.querySelector('.ic-shell').hasAttribute('data-keyboard'),
        hit: [r.top + 3, r.bottom - 3].every(y => [r.left + 6, r.right - 6].every(x => el === document.elementFromPoint(x, y))) }
    })()`
    for (const [width, height, left] of [[390, 844, 500], [320, 568, 330]]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, mobile: true, deviceScaleFactor: 1 })
      await viewport(evaluate, height)
      await settleFrames(evaluate, 3)
      await evaluate(watchWrites("document.querySelector('.ic-shell')"))

      // A browser bar slides away, a page bounces: fractions of a pixel, frame after frame.
      for (let i = 0; i < 12; i += 1) await viewport(evaluate, height - 56 + i * 4.7, i % 3 * 0.4)
      assert.deepEqual(await evaluate(takeWrites), [], `${width}: no keyboard, nothing written`)
      assert.deepEqual(await evaluate(`(({ top, bottom, keyboard, hit }) => ({ top, bottom, keyboard, hit }))(${box})`), { top: 0, bottom: height, keyboard: false, hit: true })

      await viewport(evaluate, left + 0.3)
      assert.deepEqual((await evaluate(takeWrites)).sort(), ['--chat-viewport-height', '--chat-viewport-top', 'data-keyboard'], `${width}: the keyboard, once`)
      for (const rest of [0.3, 0.1, -0.2, 0.3]) await viewport(evaluate, left + rest)
      assert.deepEqual(await evaluate(takeWrites), [], `${width}: the same keyboard again`)
      const inside = async (top, bottom, what) => {
        await settleFrames(evaluate, 3)
        const seen = await evaluate(box)
        assert.deepEqual([seen.top, seen.bottom, seen.keyboard, seen.hit], [top, bottom, true, true], `${width} ${what}`)
        assert.ok(seen.input[0] >= top && seen.input[1] <= bottom, `${width} ${what}: the whole input is above the keyboard ${JSON.stringify(seen)}`)
      }
      await inside(0, left, 'keyboard up')
      // A taller keyboard (emoji), and iOS panning the page under it.
      await viewport(evaluate, left - 40)
      await inside(0, left - 40, 'taller keyboard')
      await viewport(evaluate, left - 40, 24)
      await inside(24, left - 16, 'panned page')

      await viewport(evaluate, height)
      await settleFrames(evaluate, 3)
      assert.deepEqual(await evaluate(`(s => [s.style.getPropertyValue('--chat-viewport-height'), s.style.getPropertyValue('--chat-viewport-top'), s.hasAttribute('data-keyboard'), s.getBoundingClientRect().height])(document.querySelector('.ic-shell'))`),
        ['', '', false, height], `${width}: the keyboard is gone`)
    }
  }))

renderTest('#475 card drawer: the same keyboard again writes nothing, and the note field stays above it', options,
  signal => withPhonePage(signal, seedAskFirst, async ({ evaluate, wait, size, go }) => {
    for (const [width, height, left] of [[390, 844, 500], [320, 568, 352]]) {
      await size(width, height)
      await go('&welcome=0&todo=td-review')
      await wait("!!document.querySelector('.ic-drawer .ic-drawer-note-actions')")
      await evaluate(`${NOTE}.focus({ preventScroll: true })`)
      await evaluate(watchWrites("document.querySelector('.ic-drawer')"))
      const own = `writes.splice(0).filter(name => /^(height|marginTop)$/.test(name))`
      for (let i = 0; i < 8; i += 1) await viewport(evaluate, height - 56 + i * 7.3, i % 3 * 0.4)
      assert.deepEqual(await evaluate(own), [], `${width}: no keyboard, nothing written`)
      await viewport(evaluate, left + 0.3)
      assert.deepEqual(await evaluate(own), ['height', 'marginTop'], `${width}: the keyboard, once`)
      for (const rest of [0.3, 0.1, -0.2]) await viewport(evaluate, left + rest)
      assert.deepEqual(await evaluate(own), [], `${width}: the same keyboard again`)
      await settleFrames(evaluate, 3)
      const seen = await evaluate(`(r => ({ bottom: document.querySelector('.ic-drawer').getBoundingClientRect().bottom, note: r.bottom, hit: document.elementFromPoint(r.x + r.width / 2, r.bottom - 4) === ${NOTE} }))(${NOTE}.getBoundingClientRect())`)
      assert.ok(seen.bottom === left && seen.note <= left && seen.hit, `${width} ${JSON.stringify(seen)}`)
      await viewport(evaluate, height)
      await wait(`document.querySelector('.ic-drawer').getBoundingClientRect().height === ${height}`, 'full height again')
    }
  }))

const LEFT = `(b => b.scrollHeight - b.clientHeight - b.scrollTop)(${CHAT})`
const JUMP = "!!document.querySelector('[data-testid=jump-to-bottom]')"

/** A long chat that follows an answer being written. `stream(n)` adds n lines and waits until they are drawn. */
const withAnswer = (signal, body) => withLiveRun(signal, { history: 40, width: 390, height: 844 }, async page => {
  const { evaluate, wait, emit } = page
  let line = 0
  const stream = async (n = 1) => {
    for (let i = 0; i < n; i += 1) {
      emit({ type: 'text.delta', text: `正文第${++line}行。\n\n` })
      await wait(`live.block().textContent.includes('正文第${line}行')`)
    }
  }
  await stream(24)
  await wait(`${LEFT} < 1`, 'following the answer')
  await body({ ...page, stream, ...await finger(page) })
})

renderTest('#475 chat: while an answer streams, the finger decides where the list is', options,
  signal => withAnswer(signal, async ({ evaluate, wait, stream, down, move, up }) => {
    // What the app itself does to the position of the list.
    await evaluate(`(() => {
      const box = ${CHAT}, own = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
      window.moved = []
      Object.defineProperty(box, 'scrollTop', { configurable: true, get: () => own.get.call(box), set: v => { moved.push(v); own.set.call(box, v) } })
      box.scrollTo = (...args) => { moved.push(args); Element.prototype.scrollTo.apply(box, args) }
    })()`)
    const top = () => evaluate(`${CHAT}.scrollTop`)
    /** Longer than the list needs to count as still. */
    const rest = async () => { const until = await evaluate('performance.now() + 400'); await wait(`performance.now() > ${until}`, 'the list at rest') }

    // 1. A slow drag back from the end, with a new line before every step.
    await down(300)
    await evaluate('moved.length = 0')
    let last = await top()
    const from = last
    for (let i = 0; i < 9; i += 1) {
      await stream()
      await move(10)
      const now = await top()
      assert.ok(now <= last, `step ${i}: ${last} → ${now}, the list never goes back down`)
      last = now
    }
    assert.ok(from - last >= 40, `the list came along: ${from} → ${last}`)
    await up()
    await stream(3)
    await rest()
    await stream(3)
    assert.equal(await top(), last, 'it stays where the finger has left it')
    assert.deepEqual(await evaluate('moved'), [], 'the app has not touched it')

    // 2. Back towards the end: the last 40px are the finger's as well. At rest the list follows again from where it is.
    for (const streaming of [true, false]) {
      await evaluate(`${CHAT}.scrollTop = ${CHAT}.scrollHeight - ${CHAT}.clientHeight - 110`)
      await wait(JUMP)
      await down(600)
      await evaluate('moved.length = 0')
      for (let i = 0; i < 60 && await evaluate(`${LEFT} > 30`); i += 1) await move(-5)
      const short = await evaluate(LEFT)
      assert.ok(short > 10 && short <= 30, `no jump over the rest of the way: ${short}`)
      if (streaming) await stream()
      assert.ok(await evaluate(JUMP), 'the page is not redrawn for it yet')
      assert.deepEqual(await evaluate('moved'), [], 'nothing written under the finger')
      await up()
      await wait(`!${JUMP}`, 'following again')
      if (streaming) await wait(`${LEFT} < 1`, 'at rest it catches up on the answer')
      else assert.equal(await evaluate(LEFT), short, 'with nothing new it stays where it is')
      await stream(2)
      await wait(`${LEFT} < 1`, 'and follows it')
    }

    // A turn back up on the way is no arrival.
    await evaluate(`${CHAT}.scrollTop = ${CHAT}.scrollHeight - ${CHAT}.clientHeight - 70`)
    await wait(JUMP)
    await down(600)
    for (let i = 0; i < 60 && await evaluate(`${LEFT} > 30`); i += 1) await move(-5)
    await move(5)
    const turned = await top()
    await up()
    await rest()
    await stream(2)
    assert.ok(await evaluate(JUMP))
    assert.equal(await top(), turned, 'the reader stays')

    // 3. "Back to the bottom" does not wait for the finger.
    await down(300)
    await move(120)
    await wait(JUMP)
    await evaluate("document.querySelector('[data-testid=jump-to-bottom]').click()")
    await wait(`${LEFT} < 1`, 'at the end at once')
    await stream(2)
    await wait(`${LEFT} < 1`, 'and following')
    await up()
  }))

renderTest('#475 chat: a finger that rests outside the list does not hold it when the one on it has left', options,
  signal => withAnswer(signal, async ({ send, evaluate, wait, stream, down, move, up, at }) => {
    await evaluate(`${CHAT}.scrollTop = ${CHAT}.scrollHeight - ${CHAT}.clientHeight - 80`)
    await wait(JUMP)
    await evaluate("window.ends = []; for (const type of ['touchstart', 'touchend']) addEventListener(type, e => ends.push([type, e.touches.length, !!e.target.closest('[data-testid=chat-messages]')]), true)")
    await down(600)
    for (let i = 0; i < 30 && await evaluate(`${LEFT} > 30`); i += 1) await move(-10)
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 195, y: at(), id: 0 }, { x: 195, y: 24, id: 1 }] })
    await up()
    assert.deepEqual(await evaluate('ends'), [['touchstart', 1, true], ['touchstart', 2, false], ['touchend', 1, true], ['touchend', 0, false]], 'the finger on the list leaves first')
    await wait(`!${JUMP}`, 'following again')
    await stream(2)
    await wait(`${LEFT} < 1`, 'and at the end')
  }))

const seedBoard = dataDir => {
  seedAskFirst(dataDir)
  const db = openCoreDb({ dataDir })
  try {
    db.createTopic({ id: 'tp-spare', title: '历史记录', autopilot: false })
    // A phone shows just one lane. Start on active, and give each lane we scroll its own full list.
    for (const id of ['td-review', 'td-review-en', 'td-failed']) db.updateTodo(id, { phase: 'done' })
  } finally { db.close() }
}

function fillLane(db, phase) {
  for (let i = 0; i < 8; i++) db.createTodo({ projectId: 'atlas', topicId: 'tp-atlas', title: '星表 ' + i, kind: 'code', phase })
}

/** The phone's board with two running cards and motion on. `change(fn)` alters the data and waits until the page has it. */
const withBoard = (signal, body) => withPhonePage(signal, seedBoard, async page => {
  const { send, evaluate, wait, size, go, kernel, dataDir } = page
  startRuns(dataDir)
  const db = openCoreDb({ dataDir })
  try { fillLane(db, 'building') } finally { db.close() }
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  await size(390, 844)
  await go('&welcome=0')
  await openPhonePage(page, 'board')
  await wait(`${PANE}?.clientHeight > 300 && !!${card('td-run-a')} && !!${card('td-run-b')}`, 'the board')
  await evaluate(`(() => {
    const own = window.fetch
    window.states = 0
    window.fetch = async (...args) => {
      const res = await own(...args)
      if (String(args[0]) === '/api/rpc/get-state') { await res.clone().text(); setTimeout(() => { states += 1 }) }
      return res
    }
  })()`)
  let archived = false
  await body({
    ...page,
    change: async fn => {
      const db = openCoreDb({ dataDir })
      try { fn(db) } finally { db.close() }
      const before = await evaluate('states')
      archived = !archived
      await rpc(kernel.base, 'archive-topic', { topicId: 'tp-spare', archived })
      await wait(`states > ${before}`, 'the new state')
      await settleFrames(evaluate, 4)
    },
    // The first running card `y` px below the top of the pane.
    show: async (y = 20) => {
      await evaluate(`${PANE}.scrollTop += ${card('td-run-a')}.getBoundingClientRect().top - ${PANE}.getBoundingClientRect().top - ${y}`)
      await settleFrames(evaluate, 4)
    },
  })
})

renderTest('#475 board: what arrives while a finger moves the list is drawn when it stands still', options,
  signal => withBoard(signal, async ({ send, evaluate, wait, change, show }) => {
    const { down, move, up } = await finger({ send, evaluate })
    const title = `${card('td-run-b')}.querySelector('.ic-todo-card-title').textContent`
    const off = id => `${card(id)}.dataset.offscreen === 'true'`
    await show()
    await wait(`!(${off('td-run-a')})`)
    const was = await evaluate(title)
    await evaluate(`window.flips = 0; new MutationObserver(list => { flips += list.length }).observe(${PANE}, { subtree: true, attributes: true, attributeFilter: ['data-offscreen'] })`)

    await down(700)
    await move(-480, 20)
    assert.ok(await evaluate(`${card('td-run-a')}.getBoundingClientRect().bottom < ${PANE}.getBoundingClientRect().top`), 'the first card is out of sight')
    assert.equal(await evaluate('flips'), 0, 'no effect is switched under the finger')
    await up()
    await wait(off('td-run-a'), 'at rest the card out of sight pauses its light')

    await down(220)
    await move(480, 20)
    await change(db => db.updateTodo('td-run-b', { title: '夜间模式下的星等颜色（第二版）' }))
    assert.equal(await evaluate(title), was, 'the card is not redrawn under the finger')
    assert.ok(await evaluate(off('td-run-a')), 'nor is its light switched on')
    await up()
    await wait(`${title}.includes('第二版')`, 'drawn at rest')
    await wait(`!(${off('td-run-a')})`, 'the light goes on when the card is back')
    // Nothing is held back afterwards, and a new list leaves the lights that stay as they are alone.
    await down(700)
    await move(-480, 20)
    await up()
    await wait(off('td-run-a'))
    await evaluate('flips = 0')
    await change(db => db.updateTodo('td-run-b', { title: '夜间模式下的星等颜色（第三版）' }))
    await wait(`${title}.includes('第三版')`)
    await settleFrames(evaluate, 6)
    assert.equal(await evaluate('flips'), 0)
    // A card that is done has no light and no mark of one.
    await change(db => db.updateTodo('td-run-a', { phase: 'review' }))
    await wait(`${card('td-run-a')} && !${card('td-run-a')}.classList.contains('has-fx') && !${card('td-run-a')}.dataset.offscreen`)
  }))

renderTest('#475 board: a card on its way to another lane lands at once when the list is scrolled', options,
  signal => withBoard(signal, async ({ evaluate, wait, change, show }) => {
    await show()
    await evaluate(`window.ghosts = 0; new MutationObserver(() => {
      const ghost = document.querySelector('[data-ghost-of=td-run-b]')
      if (!ghost || ghost.held) return
      ghost.held = true
      ghosts += 1
      for (const a of ghost.getAnimations()) a.pause()
    }).observe(document.body, { childList: true })`)
    await change(db => {
      db.updateTodo('td-run-b', { phase: 'review' })
      fillLane(db, 'review')
    })
    await wait('ghosts === 1', 'the card flies')
    assert.equal(await evaluate(`getComputedStyle(${card('td-run-b')}).visibility`), 'hidden')
    await evaluate(`${PANE}.scrollTop += 12`)
    await wait("!document.querySelector('.ic-flip-ghost')", 'the ghost is gone')
    assert.equal(await evaluate(`getComputedStyle(${card('td-run-b')}).visibility`), 'visible')
  }))

renderTest('#475 board: the light of a running card stays in the card and covers nothing', options,
  signal => withBoard(signal, async ({ send, evaluate, show }) => {
    await show()
    const facts = id => `(() => {
      const el = ${card(id)}, at = sel => { const r = el.querySelector(sel).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2] }
      const beam = el.querySelector('.ic-card-beam'), glint = getComputedStyle(beam, '::before'), r = beam.getBoundingClientRect()
      return {
        fx: el.classList.contains('has-fx'),
        whole: ['.ic-todo-card-num', '.ic-todo-card-phase'].map(sel => { const n = el.querySelector(sel); return n.contains(document.elementFromPoint(...at(sel))) && n.checkVisibility({ opacityProperty: true, visibilityProperty: true }) }),
        gap: Math.min(...['.ic-todo-card-num', '.ic-todo-card-phase', '.ic-card-orb'].map(sel => el.querySelector(sel).getBoundingClientRect().top)) - r.bottom,
        beam: [r.height, glint.animationName, parseFloat(glint.width) <= r.width, parseFloat(glint.height)],
      }
    })()`
    for (const id of ['td-run-a', 'td-run-b']) {
      await evaluate(`${card(id)}.scrollIntoView({ block: 'center' })`)
      await settleFrames(evaluate, 4)
      const seen = await evaluate(facts(id))
      assert.deepEqual([seen.fx, seen.whole, seen.beam], [true, [true, true], [2, 'ic-beam-glint', true, 2]], `${id} ${JSON.stringify(seen)}`)
      assert.ok(seen.gap >= 4, `${id}: the light keeps away from the head, ${seen.gap}`)
    }

    // The cause of text that comes into view undrawn: a turning layer many times the size of its card, one per card.
    const widest = await evaluate(`Math.max(...document.getAnimations().map(a => {
      const { target, pseudoElement } = a.effect
      if (!target?.closest('.ic-todo-card')) return 0
      const css = getComputedStyle(target, pseudoElement)
      return Math.max(parseFloat(css.width) || 0, parseFloat(css.height) || 0)
    }))`)
    assert.ok(widest > 0 && widest <= 390, `nothing that moves in a card is larger than the screen: ${widest}`)
    assert.ok(await evaluate("[...document.querySelectorAll('.ic-card-orb')].every(el => getComputedStyle(el).contain === 'paint')"), 'the turning ring lifts nothing else into a layer of its own')

    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await settleFrames(evaluate, 3)
    assert.deepEqual(await evaluate(`(b => [getComputedStyle(b, '::before').animationName, b.getBoundingClientRect().height > 100])(${card('td-run-a')}.querySelector('.ic-card-beam'))`), ['none', true], 'reduced motion keeps its still outline')
  }))
