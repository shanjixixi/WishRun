// @tier render @area topics cards files
// The image viewer uses the window it has, and zooming changes the layout size of the picture, so every edge of it can be
// scrolled to. It used to be at most 980px wide, and a centred transform left the top left corner out of reach.
import assert from 'node:assert/strict'
import { settleFrames } from './helpers/deterministic.mjs'
import { PICTURES, seedPictures, viewerPage } from './helpers/lightbox-page.mjs'
import { withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const options = { skip: !findChromium() && 'no Chromium/Chrome binary found', timeout: 100_000 }
const THUMB = '[data-testid=attachment-thumb]'
const [WIDE, TALL, SMALL] = [0, 1, 2]
const FIT = "document.querySelector('[data-testid=lightbox-fit]')"

const viewerTest = (name, body) => renderTest(name, options, signal => withPhonePage(signal, seedPictures, async page => {
  const { evaluate } = page
  const box = sel => evaluate(`(r => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }))(document.querySelector('${sel}').getBoundingClientRect())`)
  const tools = {
    ...page,
    ...viewerPage(page),
    box,
    picture: () => box('.ic-lightbox-img'),
    stage: () => box('.ic-lightbox-stage'),
    view: () => evaluate("(v => ({ left: v.scrollLeft, top: v.scrollTop, width: v.clientWidth, height: v.clientHeight, fullWidth: v.scrollWidth, fullHeight: v.scrollHeight }))(document.querySelector('.ic-lightbox-scroll'))"),
    scrollTo: async (x, y) => {
      await evaluate(`document.querySelector('.ic-lightbox-scroll').scrollTo({ left: ${x}, top: ${y}, behavior: 'instant' })`)
      await settleFrames(evaluate)
    },
    /** Presses a button by a real click on its centre. */
    clickOn: async sel => {
      const r = await box(sel)
      await tools.clickAt(r.left + r.width / 2, r.top + r.height / 2)
    },
  }
  await body(tools)
}))

/** Scrolls to both ends. Each time that corner of the picture has to be inside the stage and be what a click there hits. */
async function reachesEveryCorner({ evaluate, picture, stage, view, scrollTo }, at) {
  const v = await view()
  assert.ok(v.fullWidth > v.width && v.fullHeight > v.height, `${at}: both axes scroll ${JSON.stringify(v)}`)
  const hit = (x, y) => evaluate(`document.elementFromPoint(${x}, ${y})?.className || ''`)
  await scrollTo(0, 0)
  const [first, s] = [await picture(), await stage()]
  assert.ok(first.left >= s.left && first.top >= s.top, `${at}: top left ${JSON.stringify([first, s])}`)
  assert.match(await hit(first.left + 6, first.top + 6), /ic-lightbox-img/, `${at}: top left is on screen`)
  await scrollTo(1e6, 1e6)
  const last = await picture()
  assert.ok(last.right <= s.right && last.bottom <= s.bottom, `${at}: bottom right ${JSON.stringify([last, s])}`)
  assert.match(await hit(last.right - 6, last.bottom - 6), /ic-lightbox-img/, `${at}: bottom right is on screen`)
}

viewerTest('image viewer: a large picture gets the whole window, a small one keeps its size', async page => {
  const { size, load, open, press, closed, picture, stage, box, view } = page
  for (const [width, height] of [[2560, 1440], [1440, 900]]) {
    await size(width, height)
    await load()
    for (const [index, name] of [[WIDE, 'wide'], [TALL, 'tall']]) {
      const at = `${name} at ${width}×${height}`
      await open(THUMB, index)
      const [p, s, frame, v] = [await picture(), await stage(), await box('.ic-lightbox-frame'), await view()]
      assert.ok(frame.width >= width - 40 && frame.height >= height - 40 && frame.bottom <= height, `${at}: frame ${JSON.stringify(frame)}`)
      assert.ok(p.left >= s.left && p.right <= s.right && p.top >= s.top && p.bottom <= s.bottom, `${at}: inside the stage`)
      assert.ok(v.fullWidth <= v.width && v.fullHeight <= v.height, `${at}: nothing to scroll ${JSON.stringify(v)}`)
      assert.ok(s.width - p.width <= 26 || s.height - p.height <= 26, `${at}: no larger size fits ${JSON.stringify([p, s])}`)
      const [w, h] = PICTURES[name]
      assert.ok(Math.abs(p.width / p.height - w / h) < 0.01, `${at}: proportions`)
      // The old limits: a 980px frame with 24px of padding, and 66vh.
      const old = Math.min(930 / w, 0.66 * height / h)
      const gain = p.width * p.height / (w * old * h * old)
      assert.ok(gain > (width === 2560 ? 1.8 : 1.5), `${at}: ${gain.toFixed(2)} times the area`)
      await press('Escape')
      await closed()
    }
    await open(THUMB, SMALL)
    const p = await picture()
    assert.deepEqual([p.width, p.height], PICTURES.small, 'a small picture is not blown up')
    await press('Escape')
    await closed()
  }
})

viewerTest('image viewer: every corner can be reached at 200%, 300% and 1:1, and the arrows stay where they are', async page => {
  const { evaluate, size, load, open, press, picture, stage, zoomLabel, box, clickOn } = page
  await size(1440, 900)
  await load()
  await open(THUMB, WIDE)
  const fitted = await picture()
  const arrows = async () => [await box('[data-testid=lightbox-prev]'), await box('[data-testid=lightbox-next]')]
  const before = await arrows()

  for (const zoom of [2, 3]) {
    while (await zoomLabel() !== `${zoom * 100}%`) await press('+')
    const p = await picture()
    assert.ok(Math.abs(p.width - fitted.width * zoom) <= 2 && Math.abs(p.height - fitted.height * zoom) <= 2, `laid out at ${zoom}×: ${JSON.stringify(p)}`)
    await reachesEveryCorner(page, `${zoom * 100}%`)
    assert.deepEqual(await arrows(), before, 'the arrows do not scroll away')
  }

  // At the limit + does nothing, also not later: a window of another size leaves the view where it was scrolled to.
  await press('+')
  assert.equal(await zoomLabel(), '300%')
  await page.scrollTo(0, 0)
  await size(1500, 920)
  await settleFrames(evaluate, 3)
  const { left, top } = await page.view()
  assert.deepEqual([left, top], [0, 0])
  await size(1440, 900)
  await settleFrames(evaluate, 3)

  await clickOn('[data-testid=lightbox-fit]')
  let p = await picture()
  const inner = await evaluate("(img => [img.clientWidth, img.clientHeight])(document.querySelector('.ic-lightbox-img'))")
  assert.deepEqual([[p.width, p.height], inner], [PICTURES.wide, PICTURES.wide], 'one image pixel per CSS pixel, no border inside')
  await reachesEveryCorner(page, '1:1')
  assert.equal(await evaluate(`${FIT}.getAttribute('aria-label')`), '适应窗口')
  // 1:1 is a state, not a percentage: it survives a window of another size.
  await size(1700, 1000)
  await settleFrames(evaluate, 3)
  p = await picture()
  assert.deepEqual([p.width, p.height], PICTURES.wide)

  await clickOn('[data-testid=lightbox-fit]')
  assert.equal(await zoomLabel(), '100%')
  assert.equal(await evaluate(`${FIT}.getAttribute('aria-label')`), '1:1 原始像素')
  const s = await stage()
  p = await picture()
  assert.ok(p.width <= s.width && p.height <= s.height && p.width > fitted.width, 'fits the larger window')

  await press('1')
  assert.equal((await picture()).width, PICTURES.wide[0], 'key 1')
  await press('0')
  assert.equal(await zoomLabel(), '100%', 'key 0')
  await press('-')
  assert.equal(await zoomLabel(), '75%', 'key -')
  await press('1', 4)
  assert.equal(await zoomLabel(), '75%', '⌘1 belongs to the browser')

  // The next picture starts fitted, also from 1:1, and never shows up in the size of the last one while it loads.
  await press('1')
  const [src, look] = await evaluate(`(async () => {
    ${FIT}.focus()
    document.querySelector('[data-testid=lightbox-next]').click()
    await null
    const img = document.querySelector('.ic-lightbox-img')
    return [img.getAttribute('src'), img.className]
  })()`)
  assert.match(src, /att-tall/)
  assert.doesNotMatch(look, /is-sized/)
  await page.settle()
  assert.equal(await evaluate(`document.activeElement === ${FIT}`), true, 'paging leaves the focus on the button')
  assert.equal(await evaluate("document.querySelector('[data-testid=lightbox-counter]').textContent"), '2 / 3')
  assert.equal(await zoomLabel(), '100%')
  assert.ok(Math.abs((await picture()).width / (await picture()).height - PICTURES.tall[0] / PICTURES.tall[1]) < 0.01)
  await press('ArrowLeft')
  await page.settle()
  assert.equal(await evaluate("document.querySelector('[data-testid=lightbox-counter]').textContent"), '1 / 3')
})

viewerTest('image viewer: Ctrl + wheel zooms at the pointer, a drag moves the picture and never closes the viewer', async page => {
  const { evaluate, size, load, open, press, picture, stage, view, zoomLabel, mouse, move, clickAt, closed, settle } = page
  await size(1440, 900)
  await load()
  await open(THUMB, WIDE)
  const shown = () => evaluate("!!document.querySelector('[data-testid=image-lightbox][data-presence=open]')")

  // The spot under the pointer, as a share of the picture, is the same before and after.
  const s = await stage()
  const [x, y] = [Math.round(s.left + s.width * 0.3), Math.round(s.top + s.height * 0.35)]
  const under = async () => { const p = await picture(); return [(x - p.left) / p.width, (y - p.top) / p.height] }
  await press('+')
  await press('+')
  await press('+')
  const spot = await under()
  await mouse('mouseWheel', x, y, { deltaX: 0, deltaY: -120, modifiers: 2 })
  await page.wait("parseInt(document.querySelector('.ic-lightbox-zoom').textContent) > 175", 'the wheel zooms')
  await settleFrames(evaluate, 3)
  const now = await under()
  assert.ok(Math.abs(now[0] - spot[0]) < 0.003 && Math.abs(now[1] - spot[1]) < 0.003, JSON.stringify([spot, now]))
  assert.equal(await evaluate('visualViewport.scale'), 1, 'the page itself does not zoom')

  // Without Ctrl it scrolls. All of the way, because where scrolling is animated the rest would add to what comes next.
  const [label, top] = [await zoomLabel(), (await view()).top]
  await mouse('mouseWheel', x, y, { deltaX: 0, deltaY: 90 })
  await page.wait(`document.querySelector('.ic-lightbox-scroll').scrollTop >= ${top} + 89`, 'the wheel scrolls')
  assert.equal(await zoomLabel(), label)

  // A drag that ends outside the frame.
  await page.scrollTo(400, 300)
  await mouse('mousePressed', 700, 500, { button: 'left', buttons: 1, clickCount: 1 })
  for (const at of [[640, 460], [300, 300], [5, 300]]) await move(...at, { button: 'left', buttons: 1 })
  await mouse('mouseReleased', 5, 300, { button: 'left', clickCount: 1 })
  await settleFrames(evaluate, 3)
  const v = await view()
  assert.deepEqual([v.left, v.top], [1095, 500], 'the picture follows the pointer')
  assert.equal(await shown(), true, 'the end of a drag is not a click on the backdrop')
  // Chromium sends that click to the picture. A browser that sends it to what lies under the pointer gets the same answer.
  await evaluate("document.querySelector('[data-testid=image-lightbox]').click()")
  assert.equal(await shown(), true)
  // And a mere move afterwards drags nothing.
  await move(600, 400)
  assert.equal((await view()).left, 1095)
  await clickAt(700, 500)
  assert.equal(await shown(), true, 'a click on the picture does nothing')

  // The backdrop closes the viewer, and so does the empty part of the stage.
  await clickAt(5, 300)
  await closed()
  await open(THUMB, SMALL)
  const { left, top: upper } = await picture()
  await clickAt(left - 60, upper + 40)
  await closed()

  // A picture that fails to load leaves the message and its button.
  await open(THUMB, WIDE)
  await evaluate("document.querySelector('.ic-lightbox-img').dispatchEvent(new Event('error'))")
  await page.wait("!!document.querySelector('.ic-lightbox-scroll .ic-media-broken')")
  assert.equal(await evaluate(`${FIT}.disabled`), true)
  await evaluate("document.querySelector('.ic-lightbox-scroll .ic-media-broken button').click()")
  await page.wait("!!document.querySelector('.ic-lightbox-img.is-sized')", 'the retry shows the picture')
  await settle()
  await press('Escape')
  await closed()
})

viewerTest('image viewer: pictures in an answer and on a Wish Desk card open the same viewer', async page => {
  const { evaluate, size, load, open, press, picture, zoomLabel, closed, clickOn } = page
  await size(1440, 900)
  await load('', 'en')
  await open('.ic-msg .ic-media-img')
  assert.match(await evaluate("document.querySelector('.ic-lightbox-bar').innerText"), /2880×1800/, 'the size of the original')
  assert.equal(await evaluate(`${FIT}.getAttribute('aria-label')`), 'Actual pixels, 1:1')
  await clickOn('[data-testid=lightbox-fit]')
  assert.equal((await picture()).width, 2880)
  assert.equal(await evaluate(`${FIT}.innerText.trim()`), 'Fit to window')
  await press('Escape')
  await closed()

  // A small SVG is raised to a readable height, and has no pixels to speak of.
  await open('.ic-msg .ic-media-img', 1)
  const legend = await picture()
  assert.ok(Math.abs(legend.height - 220) <= 1 && Math.abs(legend.width - 440) <= 2, JSON.stringify(legend))
  assert.doesNotMatch(await evaluate("document.querySelector('.ic-lightbox-bar').innerText"), /\d×\d/)
  await press('+')
  assert.ok(Math.abs((await picture()).height - 275) <= 1)
  await press('Escape')
  await closed()

  await load('&card=card-chart')
  await open('.ic-deck-shot-img')
  assert.equal(await evaluate("document.querySelector('[data-testid=lightbox-counter]').textContent"), '1 / 2')
  await press('ArrowRight')
  await page.settle()
  assert.equal(await evaluate("document.querySelector('[data-testid=lightbox-counter]').textContent"), '2 / 2')
  await press('1')
  const p = await picture()
  assert.deepEqual([p.width, p.height], PICTURES.tall)
  await reachesEveryCorner(page, 'evidence at 1:1')
  await press('0')
  assert.equal(await zoomLabel(), '100%')
  await press('Escape')
  await closed()
  assert.equal(await evaluate("!!document.querySelector('[data-testid=card-deck-stage]')"), true, 'the desk stays open')
})

viewerTest('image viewer on a phone: the frame stays around the picture and zooming reaches every corner', async page => {
  const { evaluate, size, load, open, press, picture, box, zoomLabel, clickAt } = page
  await size(390, 844)
  await load()
  await open(THUMB, WIDE)
  const [p, frame, bar] = [await picture(), await box('.ic-lightbox-frame'), await box('.ic-lightbox-bar')]
  assert.deepEqual([p.width, p.height], [300, 188], 'the width decides, as before')
  assert.ok(Math.abs(frame.height - bar.height - p.height - 50) <= 1, `the frame ends below the picture ${JSON.stringify([frame, bar])}`)
  assert.ok(await evaluate("[...document.querySelectorAll('.ic-lightbox-bar .ic-btn')].every(b => b.offsetWidth >= 40 && b.offsetHeight >= 40)"), 'touch targets')
  while (await zoomLabel() !== '300%') await press('+')
  const large = await box('.ic-lightbox-frame')
  assert.ok(large.top >= 0 && large.bottom <= 844, 'the frame stays on screen')
  assert.equal((await picture()).width, 900)
  await press('1')
  await reachesEveryCorner(page, 'phone at 1:1')
  await press('0')
  // Next to the picture is a miss of an arrow here, not a wish to leave.
  await clickAt(p.left - 8, p.top + 10)
  assert.equal(await evaluate("!!document.querySelector('[data-testid=image-lightbox][data-presence=open]')"), true)
})
