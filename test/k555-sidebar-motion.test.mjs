// @tier render @area shell settings
import assert from 'node:assert/strict'
import { openCoreDb } from '../src/core/db.mjs'
import { settleFrames } from './helpers/deterministic.mjs'
import { withPhonePage } from './helpers/phone-page.mjs'
import { DESKTOP_MOUSE_ARGS, findChromium, renderTest } from './helpers/real-render.mjs'

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    const p = db.createProject({ name: '星图', autoDispatch: false })
    db.createTopic({ title: '导航布局', projectId: p.id })
  } finally {
    db.close()
  }
}

function layout() {
  // Counter-scaled rows are off by a rounding error, never by a visible fraction.
  const rect = sel => {
    const r = document.querySelector(sel).getBoundingClientRect()
    return Object.fromEntries(['x', 'y', 'width', 'height'].map(k => [k, Math.round(r[k] * 1000) / 1000]))
  }
  const main = rect('.ic-main')
  const rows = ['.ic-sb-head', '.ic-sb-head-title', '.ic-sb-top .ic-sb-row', '.ic-sb-section',
    '#sidebar-projects .ic-nav-item', '.ic-topic-row', '.ic-sb-foot .ic-sb-row']
  return {
    side: rect('.ic-sidebar').width,
    scroll: rect('.ic-sb-scroll').width,
    rows: rows.map(sel => rect(sel).width),
    main: [main.x, main.y, main.width, main.height],
    transform: getComputedStyle(document.querySelector('.ic-main')).transform,
  }
}

// Step the actual component's rAF callbacks at exact times. No assumptions about the
// renderer getting a particular frame under load. Restore other pending callbacks.
function interrupt() {
  const raf = window.requestAnimationFrame
  const cancel = window.cancelAnimationFrame
  const now = performance.now.bind(performance)
  const pending = new Map()
  let id = 0, time = now()
  const step = delta => {
    time += delta
    const jobs = [...pending.values()]
    pending.clear()
    for (const fn of jobs) fn(time)
  }
  const toggle = document.querySelector('.ic-sb-toggle')
  const measure = () => [
    document.querySelector('.ic-sidebar').getBoundingClientRect().right,
    ...[...document.querySelectorAll('.ic-sb-label')].map(el => Number(getComputedStyle(el).opacity)),
  ]
  try {
    window.requestAnimationFrame = fn => { pending.set(++id, fn); return id }
    window.cancelAnimationFrame = key => pending.delete(key)
    performance.now = () => time
    toggle.click()
    step(280)
    const mid = measure()
    toggle.click()
    const back = measure()
    step(80)
    const wider = measure()
    for (let i = 0; i < 6; i++) toggle.click()
    step(500)
    return { mid, back, wider, complete: !document.querySelector('[data-sidebar-motion]') }
  } finally {
    window.requestAnimationFrame = raf
    window.cancelAnimationFrame = cancel
    performance.now = now
    for (const fn of pending.values()) raf(fn)
  }
}

// Real input on a stopped clock: a press lands in the middle of a fold however slow the machine is.
function stopClock() {
  const { requestAnimationFrame: raf, cancelAnimationFrame: cancel } = window
  const now = performance.now.bind(performance)
  const jobs = new Map()
  let id = 1e6, time = now()
  window.requestAnimationFrame = fn => { jobs.set(++id, fn); return id }
  window.cancelAnimationFrame = key => { jobs.delete(key); cancel.call(window, key) }
  performance.now = () => time
  window.clock = {
    step(ms) {
      time += ms
      const due = [...jobs.values()]
      jobs.clear()
      for (const fn of due) fn(time)
    },
    start() {
      Object.assign(window, { requestAnimationFrame: raf, cancelAnimationFrame: cancel })
      performance.now = now
      for (const fn of jobs.values()) raf(fn)
    },
  }
}

const edge = '.ic-sidebar-resize'
const q = s => `document.querySelector('${s}')`
const width = `${q('.ic-sidebar')}.getBoundingClientRect().right`

function desk({ evaluate, wait, send }) {
  // Below 160 the panel is narrower than its frozen contents and the main area waits at `main`.
  const checkLayout = async (w, main = w) => {
    const state = await evaluate(`(${layout})()`)
    assert.equal(state.side, w)
    assert.equal(state.scroll, main)
    assert.equal(state.main[0], main)
    assert.equal(state.main[2], await evaluate('innerWidth') - main)
    assert.equal(state.transform, 'none')
    return state
  }
  const settled = async w => {
    await wait(`!${q('[data-sidebar-motion]')} && ${width} === ${w}`)
    assert.deepEqual(await evaluate(`[...document.querySelectorAll('.ic-sidebar, .ic-sidebar *, .ic-sidebar-resize, .ic-main')]
      .filter(({ style }) => style.transform || style.opacity || style.getPropertyValue('--label-shift') || style.getPropertyValue('--sidebar-w'))
      .map(el => [el.className, el.style.cssText])`), [])
    return checkLayout(w)
  }
  const motion = value => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] })
  const mouse = (type, x, buttons = 0) => send('Input.dispatchMouseEvent', {
    type, x, y: 320, button: buttons || type !== 'mouseMoved' ? 'left' : 'none', buttons, clickCount: 1,
  })
  const grab = async x => {
    await mouse('mouseMoved', x)
    await wait(`Number(getComputedStyle(${q('.ic-sidebar-hint')}).opacity) === 1`)
    await mouse('mousePressed', x, 1)
  }
  const move = async (x, main = x) => {
    await mouse('mouseMoved', x, 1)
    await settleFrames(evaluate)
    return checkLayout(x, main)
  }
  return { settled, motion, mouse, grab, move }
}

const options = { skip: !findChromium() && 'Chromium unavailable' }
const run = body => signal => withPhonePage(signal, seed, page => body({ ...page, ...desk(page) }), { extraArgs: DESKTOP_MOUSE_ARGS })

renderTest('sidebar drag, handoff, style persistence, keyboard, reduced motion and rail flyouts', options, run(async ({
  evaluate, wait, go, size, tap, key, settled, motion, mouse, grab, move,
}) => {
  const sample = () => evaluate(`[...document.querySelectorAll('.ic-sb-label')].map(el => Number(getComputedStyle(el).opacity))`)
  const select = async style => {
    await tap('.ic-sb-foot button:last-child')
    const button = `[data-testid=sidebar-motion] .ic-tab-btn:nth-child(${style})`
    await tap(button)
    await wait(`${q(button)}.getAttribute("aria-pressed") === "true"`)
  }
  await size(1440, 900)
  await motion('no-preference')
  await go('&welcome=0')
  const initial = await settled(252)
  await evaluate(`${q(edge)}.addEventListener('gotpointercapture', e => window.captured = e.target.hasPointerCapture(e.pointerId))`)
  await grab(252)
  const wide = await move(420)
  assert.deepEqual(wide.rows, initial.rows.map(w => w + wide.side - initial.side))
  assert.deepEqual(await move(252), initial)
  const minimum = await move(160)
  assert.ok((await sample()).every(a => a === 1))
  assert.ok(await evaluate('window.captured && getComputedStyle(document.body).userSelect === "none"'))
  assert.deepEqual(await move(125, 160), { ...minimum, side: 125 }, 'the panel follows, the main area and the rows stay')
  const fading = await sample()
  assert.equal(fading[0], 0)
  assert.equal(fading.at(-1), 1)
  assert.ok(fading.some(a => a > 0 && a < 1))
  assert.equal(await evaluate(`${q('.ic-sb-toggle svg')}.getBoundingClientRect().left.toFixed(1)`), '27.0')
  assert.deepEqual(await move(90, 160), { ...minimum, side: 90 })
  assert.deepEqual(await move(68, 160), { ...minimum, side: 68 })
  assert.deepEqual(await move(160), minimum)
  assert.deepEqual(await move(420), wide)
  assert.deepEqual(await move(252), initial)
  await mouse('mouseReleased', 252)
  assert.deepEqual(await settled(252), initial)

  await grab(252)
  await move(160)
  await mouse('mouseReleased', 160)
  assert.deepEqual(await settled(160), minimum)
  await grab(160)
  assert.deepEqual(await move(125, 160), { ...minimum, side: 125 })
  assert.deepEqual(await move(420), wide)
  await mouse('mouseReleased', 420)
  assert.deepEqual(await settled(420), wide)
  await evaluate(`${q(edge)}.focus()`)
  await key('Home', 36)
  assert.deepEqual(await settled(252), initial)

  await grab(252)
  await move(160)
  await move(125, 160)
  await mouse('mouseReleased', 125)
  await settled(68)
  assert.ok(await evaluate(`!document.documentElement.dataset.paneResizing && [...document.querySelectorAll('.ic-sb-row')].every(b => b.ariaLabel)`))
  await tap('[data-rail-menu=topics]')
  await wait(`${q('.ic-rail-pop-list')}?.textContent.includes('导航布局')`)
  await key('Escape')
  await wait(`!${q('.ic-rail-pop-list')}`)
  await evaluate(`${q(edge)}.focus()`)
  await key('ArrowRight', 39)
  await settled(252)
  const frames = await evaluate(`(${interrupt})()`)
  assert.ok(frames.mid[0] < 240 && frames.mid[0] > 80)
  assert.deepEqual(frames.back, frames.mid)
  assert.ok(frames.wider[0] > frames.back[0] && frames.complete)
  await settled(252)

  await select(3)
  await go('&welcome=0', 'en')
  await grab(252)
  for (const x of [125, 90, 125]) {
    await move(x, 160)
    assert.ok((await sample()).every(a => a === (x === 90 ? 0 : 0.5)))
  }
  await move(160)
  await mouse('mouseReleased', 160)
  await settled(160)
  assert.ok(await evaluate(`[...document.querySelectorAll('.ic-topic-scope-btn')].every(b => {
    const r = b.getBoundingClientRect()
    return r.right <= 160 && b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
  })`))
  await evaluate(`${q(edge)}.focus()`)
  await key('ArrowLeft', 37)
  await settled(68)
  await grab(68)
  await move(125)
  assert.ok((await sample()).every(a => a === 0.5), 'the folded edge can be dragged back out')
  await move(160)
  await move(125, 160)
  await move(160)
  await mouse('mouseReleased', 160)
  await settled(160)
  await tap('.ic-sb-toggle')
  await settled(68)
  await motion('reduce')
  await evaluate(`${q('.ic-sb-toggle')}.click()`)
  assert.equal(await evaluate(width), 160)
  await settled(160)
  assert.ok((await sample()).every(a => a === 1))
  await motion('no-preference')
  await select(1)
  await tap('[data-testid=sidebar-width-reset]')
  await settled(252)
  await grab(252)
  const floor = await move(160)
  assert.deepEqual(await move(159, 160), { ...floor, side: 159 })
  assert.deepEqual(await move(90, 160), { ...floor, side: 90 })
  assert.ok((await sample()).every(a => a === 1), 'Ease out delays the fade until release')
  await move(195)
  await move(125, 160)
  await mouse('mouseReleased', 125)
  await settled(68)
  await size(390, 844)
  await wait(`!${q(edge)} && !${q('[data-testid=sidebar-motion]')}`)
}))

renderTest('sidebar drags settle when they reverse, are interrupted or lose their release (#575)', options, run(async ({
  evaluate, go, size, key, settled, motion, mouse, grab, move,
}) => {
  const stored = () => evaluate(`['sidebar-rail', 'sidebar-width'].map(k => localStorage['infinite-code:' + k])`)
  const expand = async () => {
    await evaluate(`${q(edge)}.focus()`)
    await key('ArrowRight', 39)
  }
  await size(1440, 900)
  await motion('no-preference')
  await go('&welcome=0')
  await settled(252)

  // The reported picture: out of the rail, past the minimum, back in. Only icons were left in a 160px panel.
  await grab(252)
  await move(90, 160)
  await mouse('mouseReleased', 90)
  await settled(68)
  const pullOut = async () => {
    await grab(68)
    await move(200)
    await move(100, 160)
  }
  await pullOut()
  await mouse('mouseReleased', 100)
  await settled(68)

  // The release never arrives: the first move without a button ends the drag, and later moves are ignored.
  await pullOut()
  await mouse('mouseMoved', 700)
  await settled(68)
  await mouse('mouseMoved', 300)
  await settleFrames(evaluate)
  await settled(68)
  assert.ok(await evaluate(`!${q('.ic-sidebar-resize.is-dragging')} && !document.documentElement.dataset.paneResizing`))
  await grab(68)
  await move(300)
  await mouse('mouseMoved', 700)
  await settled(300)
  assert.deepEqual(await stored(), ['0', '300'], 'a lost release keeps the width last held')

  for (const lose of [
    `window.dispatchEvent(new Event('blur'))`,
    `${q(edge)}.releasePointerCapture(1)`,
    `${q(edge)}.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true }))`,
  ]) {
    await grab(300)
    await move(100, 160)
    await evaluate(lose)
    // Chromium reports a lost capture with the next pointer event. The button is still down here.
    await mouse('mouseMoved', 240, 1)
    await settled(68)
    await mouse('mouseReleased', 240)
    await settled(68)
    await expand()
    await settled(300)
  }

  // A resize gives the gesture up. What is still held no longer moves the edge.
  await grab(300)
  await move(100, 160)
  await size(1300, 860)
  await settled(300)
  await mouse('mouseMoved', 110, 1)
  await settleFrames(evaluate)
  await settled(300)
  await mouse('mouseReleased', 110)
  await settled(300)
  await size(1440, 900)

  // A second press in the middle of a fold, by drag or by button, holds it. Every way out of that press is final.
  await evaluate(`(${stopClock})()`)
  const step = ms => evaluate(`clock.step(${ms})`)
  const shown = async () => {
    const { side, scroll, rows, main } = await evaluate(`(${layout})()`)
    return { side, scroll, rows, main }
  }
  let from = 300
  for (const start of ['drag', 'button']) {
    for (const end of ['release', 'lose', 'resize', 'pull']) {
      if (start === 'drag') {
        await mouse('mouseMoved', from)
        await mouse('mousePressed', from, 1)
        await mouse('mouseMoved', 100, 1)
        await step(16)
        const held = await shown()
        await mouse('mouseReleased', 100)
        assert.deepEqual(await shown(), held, 'the fold starts from what is on screen')
      } else await evaluate(`${q('.ic-sb-toggle')}.click()`)
      await step(start === 'drag' ? 40 : 300)
      const x = await evaluate(width)
      assert.ok(x > 70 && x < from - 20, `${start}: the fold is on its way at ${x}`)
      await mouse('mouseMoved', x)
      await mouse('mousePressed', x, 1)
      await step(500)
      assert.equal(await evaluate(width), x, `${start}: the press holds the fold`)
      if (end === 'lose') await mouse('mouseMoved', x + 40)
      if (end === 'resize') await evaluate(`window.dispatchEvent(new Event('resize'))`)
      if (end === 'pull') {
        const { main } = await shown()
        await mouse('mouseMoved', x + 4, 1)
        await step(0)
        const moved = await shown()
        // The real flex width is rounded to 1/64px.
        const off = Math.max(Math.abs(moved.side - x - 4), Math.abs(moved.main[0] - main[0]))
        assert.ok(off < 0.05, `${start}: the panel follows and the main area does not jump, off by ${off}`)
        await mouse('mouseMoved', from = 240, 1)
      }
      if (end !== 'lose') await mouse('mouseReleased', end === 'pull' ? from : x)
      await step(600)
      await settled(end === 'pull' ? from : 68)
      if (end === 'pull') continue
      await expand()
      await step(600)
      await settled(from)
    }
  }
  await evaluate('clock.start()')
}))
