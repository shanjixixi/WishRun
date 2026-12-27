// @tier render @area board todos
// #476 Number and phase of a running card went blank on a phone while the ring next to them kept turning. Text painted
// over an endless animation gets a compositor layer of its own, and Chromium leaves whole layers out once its tile memory
// is used up. So 1: in no state of a running card does text have a layer of its own. 2: with little tile memory, under
// scrolling and live updates, every number, kind, phase and title is painted, and nothing lies over them.
import assert from 'node:assert/strict'
import { settleFrames } from './helpers/deterministic.mjs'
import { openBoard, STATES } from './helpers/k476-board.mjs'
import { decodePng } from './helpers/png.mjs'
import { findChromium, renderTest, waitFor } from './helpers/real-render.mjs'

const skip = !findChromium() && '未找到 Chromium 或 Chrome'
const q = JSON.stringify
const LOOPS = ['ic-card-orb-ring', 'ic-card-orb-core', 'live icon']

/** The painted compositor layers that begin inside a card, by the class of the element they begin with, as soon as
 *  `loops` of them are the parts that move: until then the list is one from before the last change. */
async function layersOfCards(browser, send, loops) {
  // The list of layers only comes as an event, so this session has a socket of its own.
  const { targetInfo } = await send('Target.getTargetInfo')
  const socket = new WebSocket(`ws://127.0.0.1:${browser.debugPort}/devtools/page/${targetInfo.targetId}`)
  try {
    const answers = new Map()
    let id = 0, layers
    socket.onmessage = event => {
      const message = JSON.parse(event.data)
      if (message.method === 'LayerTree.layerTreeDidChange') layers = message.params.layers || layers
      answers.get(message.id)?.(message.result || {})
    }
    await waitFor(() => socket.readyState === WebSocket.OPEN, 5_000, 'second CDP session')
    const call = (method, params = {}) => new Promise(resolve => {
      answers.set(++id, resolve)
      socket.send(JSON.stringify({ id, method, params }))
    })
    await call('DOM.enable')
    await call('DOM.getDocument', { depth: 0 })
    await call('LayerTree.enable')
    const read = async () => {
      const owners = []
      for (const { backendNodeId, drawsContent } of layers || []) {
        if (!backendNodeId || !drawsContent) continue
        const { node } = await call('DOM.describeNode', { backendNodeId })
        if (!node || node.nodeName.startsWith('::')) continue // the light that turns inside the beam
        const { object } = await call('DOM.resolveNode', { backendNodeId })
        if (!object) continue
        const { result } = await call('Runtime.callFunctionOn', { objectId: object.objectId, returnByValue: true, functionDeclaration: `function () {
          const el = this.closest ? this : this.parentElement
          return el?.closest('.ic-todo-card') ? (el.closest('.ic-card-live-icon') ? 'live icon' : el.getAttribute('class')) : null
        }` })
        if (result?.value) owners.push(result.value)
      }
      return owners
    }
    let owners = []
    await waitFor(async () => {
      owners = await read()
      return owners.filter(owner => LOOPS.includes(owner)).length === loops
    }, 10_000, 'layers of the moving parts').catch(error => { throw new Error(`${error.message}: ${q(owners)}`) })
    return owners
  } finally {
    socket.close()
  }
}

for (const [width, height, scale] of [[390, 844, 3], [1280, 900, 1]]) {
  renderTest(`#476 运行卡的文字不单独成合成层 ${width}px：调用工具、思考中、等待三种状态都一样，动的部件照常合成`, { skip, timeout: 90_000 }, async (signal, t) => {
    const mobile = width <= 860
    const { browser, send, evaluate, showAll } = await openBoard(signal, t, { count: 3, width, height, scale, mobile })
    for (const state of Object.keys(STATES)) {
      await showAll(state)
      await settleFrames(evaluate, 3)
      const owners = await layersOfCards(browser, send, state === 'tool' ? 6 : 9)
      assert.deepEqual(owners.filter(owner => owner !== 'ic-card-beam' && !LOOPS.includes(owner)), [], `${state}: only decoration has a layer of its own`)
    }
    // The light is the heaviest layer of a card: large enough to cover the card at every angle, and hardly larger.
    const { w, h, light } = await evaluate(`(() => {
      const beam = document.querySelector('.ic-card-beam'), { width, height } = getComputedStyle(beam, '::before')
      return { w: beam.offsetWidth, h: beam.offsetHeight, light: [parseFloat(width), parseFloat(height)] }
    })()`)
    // On a phone nothing turns: a glint runs along the top edge and keeps to that strip (#475).
    if (mobile) assert.ok(h === 2 && light[0] <= w && light[1] <= h, `light ${light} stays in the strip ${w}x${h}`)
    else {
      assert.ok(light[0] >= Math.hypot(w, h) / 2 && light[1] >= Math.hypot(w, h), `light ${light} covers ${w}x${h}`)
      assert.ok(light[0] * light[1] <= 1.1 * Math.max(w, h) ** 2, `light ${light} is no larger than ${w}x${h} needs`)
    }
    // The beam lies over the card now. A click on the number still opens the card.
    const at = await evaluate(`(() => { const r = document.querySelector('.has-fx .ic-todo-card-num').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
    assert.equal(await evaluate(`document.elementFromPoint(${at.x}, ${at.y})?.className`), 'ic-todo-card-num')
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 })
    await waitFor(() => evaluate("!!document.querySelector('.ic-drawer')?.offsetHeight"), 10_000, 'the drawer of the card')
  })
}

renderTest('#476 手机上瓦片内存不够时先丢装饰：滚动、离屏暂停和实时更新中，每张运行卡的序号、类型、阶段、标题都画得出来，也没有东西盖住', {
  skip, timeout: 120_000,
}, async (signal, t) => {
  const [width, height, scale] = [390, 844, 3]
  // Chrome on Android has 256MB (96MB on small phones) and GPU tiles. The software tiles of this browser are smaller.
  const { browser, send, evaluate, wait, cards, show } = await openBoard(signal, t, {
    count: 6, width, height, scale, mobile: true, extraArgs: ['--force-gpu-mem-available-mb=80', '--enable-logging=stderr'],
  })
  let shortages = 0
  browser.proc.stderr.on('data', d => { shortages += String(d).split('tile memory limits exceeded').length - 1 })
  await evaluate(`
    window.pane = document.querySelector('.ic-board-pane')
    window.pauses = 0
    new MutationObserver(list => { pauses += list.filter(m => m.target.dataset.offscreen).length }).observe(pane, { subtree: true, attributeFilter: ['data-offscreen'] })
    true
  `)
  const strip = await evaluate(`(() => {
    const { position, backgroundColor, opacity } = getComputedStyle(pane.querySelector('.ic-lane-switch'))
    return { position, backgroundColor, opacity }
  })()`)
  assert.equal(strip.position, 'sticky')
  assert.equal(strip.opacity, '1')
  assert.match(strip.backgroundColor, /^rgb\(/, 'Chromium reports the opaque canvas as rgb, not rgba')
  const look = `(() => {
    const switcher = pane.querySelector('.ic-lane-switch')
    const top = switcher.getBoundingClientRect().bottom, bottom = document.querySelector('.ic-tabbar').getBoundingClientRect().top
    return [...document.querySelectorAll('.ic-todo-card.has-fx')].flatMap((card, i) => ['num', 'kind', 'phase', 'title'].flatMap(part => {
      const el = card.querySelector('.ic-todo-card-' + part), r = el.getBoundingClientRect()
      if (r.top < top || r.bottom > bottom) return []
      const stack = document.elementsFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      return [{ name: i + ' ' + part, box: [r.x, r.y, r.width, r.height], over: el.contains(stack[0]) ? null : stack.slice(0, 4).map(e => e.className) }]
    }))
  })()`
  // Each activity update can change the height of a preceding card. Align against the current sticky row.
  const alignAndRead = async index => {
    await evaluate(`(() => {
      const card = pane.querySelectorAll('.ic-todo-card.has-fx')[${index}]
      const top = pane.querySelector('.ic-lane-switch').getBoundingClientRect().bottom
      pane.scrollTo({ top: pane.scrollTop + card.getBoundingClientRect().top - top - 16, behavior: 'instant' })
    })()`)
    await wait('new Promise(done => { const at = pane.scrollTop; requestAnimationFrame(() => requestAnimationFrame(() => done(pane.scrollTop === at))) })')
    return evaluate(look)
  }
  // Pixels in the box that are not the white of the card.
  const ink = (img, [x, y, w, h]) => {
    let n = 0
    for (let row = Math.ceil(y * scale); row < Math.floor((y + h) * scale); row++) {
      for (let col = Math.ceil(x * scale); col < Math.floor((x + w) * scale); col++) {
        const at = (row * img.width + col) * img.bpp
        if (Math.min(img.pixels[at], img.pixels[at + 1], img.pixels[at + 2]) < 235) n++
      }
    }
    return n
  }
  const states = Object.keys(STATES)
  const icons = { tool: '.lucide-wrench', thinking: '.is-thinking', waiting: '.ic-spin' }
  const blank = [], covered = []
  let looked = 0
  for (let round = 0; round < 8; round++) {
    const swipe = [-900, -500, 1400][round % 3]
    await send('Input.synthesizeScrollGesture', { x: width / 2, y: height / 2, yDistance: swipe, speed: 3000, gestureSourceType: 'touch' }, 20_000)
    const target = round % 5
    const isTitle = part => part.name === target + ' title'
    for (let shot = 0; shot < 3; shot++) {
      const next = cards.map((_, i) => states[(round + shot + i) % states.length])
      cards.forEach((id, i) => show(id, next[i]))
      await wait(`${q(cards)}.every((id, i) => byId('todo-card-live-' + id)?.querySelector(${q(next.map(state => icons[state]))}[i]))`)
      await settleFrames(evaluate, 12)
      let before = await alignAndRead(target)
      if (!before.some(isTitle)) before = await alignAndRead(target)
      assert.ok(before.some(isTitle), `round ${round} shot ${shot}: title ${target} must be fully visible below the sticky row`)
      const img = decodePng(Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
      const after = new Map((await evaluate(look)).map(part => [part.name, part]))
      for (const { name, box, over } of before) {
        if (q(after.get(name)?.box) !== q(box)) continue // moved while the picture was taken
        looked++
        if (over) covered.push({ round, shot, name, over })
        if (ink(img, box) < 40) blank.push(`${round}.${shot} ${name}`)
      }
    }
  }
  t.diagnostic(`${looked} looks, ${await evaluate('pauses')} pauses, Chromium ran out of tile memory ${shortages} times`)
  assert.ok(looked >= 100, `enough to look at: ${looked}`)
  assert.ok(await evaluate('pauses') > 0, 'cards were paused off screen and came back')
  assert.deepEqual(covered, [], 'nothing lies over the text')
  assert.deepEqual(blank, [], 'text that was not painted')
})
