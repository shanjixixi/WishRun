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
  const { browser, send, evaluate, cards, show } = await openBoard(signal, t, {
    count: 6, width, height, scale, mobile: true, extraArgs: ['--force-gpu-mem-available-mb=80', '--enable-logging=stderr'],
  })
  let shortages = 0
  browser.proc.stderr.on('data', d => { shortages += String(d).split('tile memory limits exceeded').length - 1 })
  await evaluate(`(() => {
    window.pane = document.querySelector('.ic-board-pane')
    window.pauses = 0
    new MutationObserver(list => { pauses += list.filter(m => m.target.dataset.offscreen).length }).observe(pane, { subtree: true, attributeFilter: ['data-offscreen'] })
    const running = () => [...document.querySelectorAll('.ic-todo-card.has-fx')]
    const top = () => pane.querySelector('.ic-lane-switch').getBoundingClientRect().bottom
    /** The box of every number, kind, phase and title that is fully on screen, and what lies over it. */
    window.look = () => {
      const from = top(), to = document.querySelector('.ic-tabbar').getBoundingClientRect().top
      return running().flatMap((card, i) => ['num', 'kind', 'phase', 'title'].flatMap(part => {
        const el = card.querySelector('.ic-todo-card-' + part), r = el.getBoundingClientRect()
        if (r.top < from || r.bottom > to) return []
        const stack = document.elementsFromPoint(r.x + r.width / 2, r.y + r.height / 2)
        return [{ name: i + ' ' + part, box: [r.x, r.y, r.width, r.height], over: el.contains(stack[0]) ? null : stack.slice(0, 4).map(e => e.className) }]
      }))
    }
    /**
     * look() with card 'index' right below the sticky row, once every card shows its icon, nothing that ends moves in a
     * card any more and four frames in a row have found all boxes in the same place. An update can change the height of
     * a card further up, so each frame measures again where the card has got to.
     */
    window.steady = async (index, icons) => {
      const limit = performance.now() + 10_000
      for (let last, same = 0, why; ;) {
        await new Promise(requestAnimationFrame)
        pane.scrollTo({ top: pane.scrollTop + running()[index].getBoundingClientRect().top - top() - 16, behavior: 'instant' })
        const late = icons.filter(([id, icon]) => !byId('todo-card-live-' + id)?.querySelector(icon))
        const moving = pane.getAnimations({ subtree: true }).filter(a => a.playState === 'running' && a.effect.getComputedTiming().iterations !== Infinity)
        const seen = look(), now = JSON.stringify([pane.scrollTop, seen])
        why = late.length ? 'without its icon: ' + late : moving.length ? 'still moving: ' + moving.map(a => a.effect.target.className) : now === last ? '' : 'moved: ' + now
        last = now
        same = why ? 0 : same + 1
        if (same === 4) return seen
        if (performance.now() > limit) throw Error('card ' + index + ' never stands still, ' + why)
      }
    }
  })()`)
  const strip = await evaluate(`(() => {
    const { position, backgroundColor, opacity } = getComputedStyle(pane.querySelector('.ic-lane-switch'))
    return { position, backgroundColor, opacity }
  })()`)
  assert.equal(strip.position, 'sticky')
  assert.equal(strip.opacity, '1')
  assert.match(strip.backgroundColor, /^rgb\(/, 'Chromium reports the opaque canvas as rgb, not rgba')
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
  /** One picture of a screen that stands still, cut into the boxes read right before it: what is not painted, what is covered. */
  const inspect = async before => {
    const { data } = await send('Page.captureScreenshot', { format: 'png', optimizeForSpeed: true })
    const after = new Map((await evaluate('look()')).map(part => [part.name, part]))
    const img = decodePng(Buffer.from(data, 'base64'))
    const parts = before.filter(({ name, box }) => q(after.get(name)?.box) === q(box)) // the others moved while the picture was taken
    return { looked: parts.length, blank: parts.filter(({ box }) => ink(img, box) < 40).map(({ name }) => name), covered: parts.filter(({ over }) => over).map(({ name, over }) => ({ name, over })) }
  }
  const states = Object.keys(STATES)
  const icons = { tool: '.lucide-wrench', thinking: '.is-thinking', waiting: '.ic-spin' }
  const blank = [], covered = []
  let looked = 0, expected
  for (let round = 0; round < 8; round++) {
    const swipe = [-900, -500, 1400][round % 3]
    await send('Input.synthesizeScrollGesture', { x: width / 2, y: height / 2, yDistance: swipe, speed: 3000, gestureSourceType: 'touch' }, 20_000)
    const target = round % 5
    for (let shot = 0; shot < 3; shot++) {
      const next = cards.map((_, i) => states[(round + shot + i) % states.length])
      cards.forEach((id, i) => show(id, next[i]))
      expected = cards.map((id, i) => [id, icons[next[i]]])
      const before = await evaluate(`steady(${target}, ${q(expected)})`)
      assert.ok(before.some(part => part.name === target + ' title'), `round ${round} shot ${shot}: title ${target} must be fully visible below the sticky row`)
      const seen = await inspect(before)
      looked += seen.looked
      blank.push(...seen.blank.map(name => `${round}.${shot} ${name}`))
      covered.push(...seen.covered.map(part => ({ round, shot, ...part })))
    }
  }
  t.diagnostic(`${looked} looks, ${await evaluate('pauses')} pauses, Chromium ran out of tile memory ${shortages} times`)
  assert.ok(looked >= 100, `enough to look at: ${looked}`)
  assert.ok(await evaluate('pauses') > 0, 'cards were paused off screen and came back')
  assert.deepEqual(covered, [], 'nothing lies over the text')
  assert.deepEqual(blank, [], 'text that was not painted')

  // The counter-example: a number that is laid out but not painted, and a title under something else.
  await evaluate(`(() => {
    const [card] = document.querySelectorAll('.ic-todo-card.has-fx')
    card.querySelector('.ic-todo-card-num').style.opacity = 0
    const { parentElement } = card.querySelector('.ic-todo-card-title'), lid = document.createElement('i')
    lid.className = 'lid'
    lid.style.cssText = 'position: absolute; inset: 0; background: #fff'
    parentElement.style.position = 'relative'
    parentElement.append(lid)
  })()`)
  const caught = await inspect(await evaluate(`steady(0, ${q(expected)})`))
  assert.ok(caught.blank.includes('0 num'), `a number that is not painted is found: ${q(caught)}`)
  assert.ok(caught.covered.some(({ name, over }) => name === '0 title' && over[0] === 'lid'), `a title that is covered is found: ${q(caught)}`)
})
