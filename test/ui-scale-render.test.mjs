// @tier render @area board topics cards shell settings
// The display scale on the page: the interface gets smaller or larger and nothing is cut off, pictures are drawn with the
// pixels they have, what is dragged stays under the pointer, and a phone does not change. Real kernel, Chromium, pointer.
import assert from 'node:assert/strict'
import { openCoreDb } from '../src/core/db.mjs'
import { settleFrames } from './helpers/deterministic.mjs'
import { TEXTS, openView } from './helpers/k460-font-scale.mjs'
import { startRuns } from './helpers/k459-askfirst.mjs'
import { openPhonePage, withPhonePage } from './helpers/phone-page.mjs'
import { decodePng } from './helpers/png.mjs'
import { findChromium, renderTest, rpc } from './helpers/real-render.mjs'
import { useWideFont } from './helpers/render-matrix.mjs'
import { LOOK, PICTURES, scalePage, seedScale } from './helpers/ui-scale-page.mjs'

const options = { skip: !findChromium() && 'no Chromium/Chrome binary found', timeout: 120_000 }
const scaleTest = (name, body) => renderTest(name, options, signal => withPhonePage(signal, seedScale, page => {
  startRuns(page.dataDir)
  return body({ ...page, ...scalePage(page) })
}))
const byId = id => `document.querySelector('[data-testid="${id}"]')`
const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a}, not ${b}`)

scaleTest('80%: bars, buttons, icons and avatars shrink together, and more of the board is in view', async page => {
  const { size, store, settle, evaluate, box } = page
  const LANES = `({
    room: document.querySelector('[data-testid=lane-todo] .ic-kanban-col-body').clientHeight,
    cards: Object.fromEntries([...document.querySelectorAll('.ic-todo-card')].map(card => [card.dataset.testid, card.getBoundingClientRect().height])),
    waiting: [...document.querySelectorAll('[data-testid=lane-todo] .ic-todo-card')].reduce((sum, card) => sum + card.getBoundingClientRect().height, 0),
  })`
  /** How much of the icon the unread count covers. */
  const COVERED = `(() => {
    const [a, b] = ['.ic-topic-attn-toggle svg', '.ic-topic-attn-count'].map(sel => document.querySelector(sel).getBoundingClientRect())
    return Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)) * Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)) / (a.width * a.height)
  })()`
  const PARTS = {
    '.ic-topbar': 0.8, '[data-testid=topbar-search-trigger]': 0.8, '.ic-chat-header .ic-agent-avatar': 0.8, '.ic-todo-card .ic-agent-avatar': 0.8,
    '.ic-topbar-right > .ic-btn.icon > svg': 11 / 12, '.ic-sb-foot .ic-sb-row > svg': 11 / 12, '.ic-todo-card-topic > svg': 11 / 12,
  }
  const look = async scale => {
    const seen = { ...await evaluate(LANES), covered: await evaluate(COVERED), sidebar: (await box('.ic-sidebar')).width, parts: {} }
    for (const sel of Object.keys(PARTS)) seen.parts[sel] = (await box(sel)).height
    return seen
  }
  // Every comparison is with the same thing at 100% on the same machine: how wide its fonts are decides nothing here.
  for (const [width, height, wide] of [[1440, 900, false], [1440, 900, true], [2560, 1440, false]]) {
    const at = `${width}${wide ? ', wide font' : ''}`
    await size(width, height)
    const seen = {}
    for (const scale of [100, 80]) {
      await store(scale)
      await openView(page, 'board')
      if (wide) await useWideFont(evaluate)
      await settle()
      seen[scale] = await look(scale)
    }
    const [full, dense] = [seen[100], seen[80]]
    assert.deepEqual([full.parts['.ic-topbar'], full.sidebar], [52, 252], at)
    near(dense.sidebar, 252 * 0.8, 0.1, `${at}: sidebar`)
    for (const [sel, factor] of Object.entries(PARTS)) near(dense.parts[sel], full.parts[sel] * factor, 0.1, `${at}: ${sel}`)
    // Type shrinks the least, to 11/12, and the room around it to 0.8. So every card gets lower, whatever is in it.
    assert.deepEqual(Object.keys(dense.cards), Object.keys(full.cards), at)
    assert.deepEqual(Object.entries(dense.cards).filter(([id, h]) => h > full.cards[id] * 0.93), [], `${at}: ${JSON.stringify(full.cards)}`)
    assert.ok(dense.room > full.room && dense.room / dense.waiting > 1.1 * full.room / full.waiting, `${at}: the lane shows ${full.room} of ${full.waiting}px, then ${dense.room} of ${dense.waiting}px`)
    assert.ok(full.covered > 0 && dense.covered <= full.covered + 0.01, `${at}: icon under the unread count: ${full.covered} -> ${dense.covered}`)
  }
})

// The densest and the largest scale leave text the least room. Each page is measured with a wide font as well.
for (const [scale, smallest, screens] of [
  [75, 11, { zh: ['board', 'drawer', 'desk', 'agents', 'quota', 'knowledge', 'schedules', 'settings', 'form'], en: ['board'] }],
  [80, 11, { zh: ['board', 'drawer', 'desk'], en: ['board', 'drawer', 'desk'] }],
  [125, 15, { zh: ['board', 'drawer', 'desk', 'agents', 'quota', 'knowledge', 'schedules', 'settings', 'form'], en: ['board'] }],
]) {
  scaleTest(`${scale}%: every text is ${smallest}px or more and whole, and the page fits its window`, async page => {
    const { size, store, settle, evaluate } = page
    await size(1440, 900)
    await store(scale)
    for (const [locale, views] of Object.entries(screens)) {
      for (const view of views) {
        await openView(page, view, { locale })
        for (const wide of [false, true]) {
          const at = `${scale}% ${locale} ${view}${wide ? ', wide font' : ''}`
          if (wide) await useWideFont(evaluate)
          await settle()
          const texts = await evaluate(TEXTS)
          assert.ok(texts.length > 50, `${at}: ${texts.length} texts, the page is filled`)
          if (view === 'board') assert.ok(texts.some(text => text.text === 'footer.js'), `${at}: code in a heading`)
          assert.deepEqual(texts.filter(text => text.size < smallest), [], `${at}: too small`)
          assert.deepEqual(texts.filter(text => /^[xy]$/.test(text.clip)), [], `${at}: cut off`)
          assert.deepEqual(await evaluate('[document.documentElement.scrollWidth, innerWidth]'), [1440, 1440], at)
        }
      }
    }
  })
}

scaleTest('pictures keep their size at every scale, down to the pixel', async page => {
  const { size, store, go, wait, evaluate, settle, pictures, loaded, box, send, key } = page
  await size(1440, 900)
  // Columns of one pixel: any resampling makes them grey.
  const sharp = async (sel, at) => {
    await evaluate(`document.querySelector('${sel}').scrollIntoView({ block: 'center' })`)
    await settle()
    const r = await box(sel)
    const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { x: Math.round(r.x) + 40, y: Math.round(r.y) + 40, width: 80, height: 1, scale: 1 } })
    const { pixels, bpp, width } = decodePng(Buffer.from(data, 'base64'))
    const row = Array.from({ length: width }, (_, x) => pixels[x * bpp])
    assert.ok(row.every((value, x) => value === (x % 2 ? 255 - row[0] : row[0])) && row[0] % 255 === 0, `${at}: ${row.slice(0, 12)}`)
  }
  const seen = {}
  for (const scale of [100, 80, 75, 125]) {
    await store(scale)
    await go('&welcome=0&topic=tp-chart')
    await loaded('.ic-media-img')
    await loaded('[data-testid=attachment-thumb] img')
    await settle()
    const now = seen[scale] = { chat: await pictures('.ic-media-img'), thumbs: await pictures('[data-testid=attachment-thumb] img') }
    // At 125% the column is narrower than the chart and it is fitted, as any picture that is too wide. At 100% the legend
    // is drawn as wide as the buttons below it.
    const [chart, legend] = now.chat
    if (scale <= 100) {
      assert.deepEqual(chart, [...PICTURES.chart, ...PICTURES.chart], `${scale}%: the chart in the answer`)
      await sharp('.ic-media-img[src*=chart]', `${scale}% chart`)
    }
    if (scale !== 100) {
      assert.deepEqual(legend, [...PICTURES.legend, ...PICTURES.legend], `${scale}%: the small legend`)
      await sharp('.ic-media-img[src*=legend]', `${scale}% legend`)
    }

    const view = async opener => {
      await evaluate(`${opener}.click()`)
      await loaded('.ic-lightbox-img')
      await settle()
      return pictures('.ic-lightbox-img')
    }
    const leave = async () => { await key('Escape'); await wait("!document.querySelector('.ic-lightbox-img')") }
    now.viewer = await view("document.querySelector('.ic-media-img')")
    now.stage = await box('.ic-lightbox-stage')
    await sharp('.ic-lightbox-img', `${scale}% viewer`)
    await leave()
    now.sheet = await view("document.querySelectorAll('[data-testid=attachment-thumb]')[1]")
    await leave()

    await go('&welcome=0&card=card-chart')
    await loaded('.ic-deck-shot-img')
    await settle()
    now.desk = await pictures('.ic-deck-shot-img')
    assert.ok(now.desk.length, `${scale}%: a picture as evidence`)
  }
  for (const scale of [80, 75, 125]) {
    const [now, full] = [seen[scale], seen[100]]
    assert.deepEqual(now.viewer, full.viewer, `${scale}%: the viewer`)
    if (scale > 100) continue
    assert.ok(now.stage.width >= full.stage.width && now.stage.height >= full.stage.height, `${scale}%: the viewer has at least as much room`)
    // These fill the room they are given, and there is more of it.
    for (const what of ['thumbs', 'sheet', 'desk']) {
      assert.ok(now[what].every(([w, h], i) => w >= full[what][i][0] && h >= full[what][i][1]), `${scale}%: ${what} ${JSON.stringify([full[what], now[what]])}`)
    }
  }
})

scaleTest('settings and the command palette change the scale at once, and it is there before the first paint', async page => {
  const { size, store, go, wait, evaluate, settle, shown, box, send, key } = page
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    window.scales = []
    const note = () => scales.push(document.documentElement?.dataset.uiScale ?? null)
    new MutationObserver(note).observe(document, { subtree: true, attributes: true, attributeFilter: ['data-ui-scale'] })
    window.sizes = []
    const tick = () => { const bar = document.querySelector('.ic-topbar'); if (bar) sizes.push(bar.getBoundingClientRect().height); requestAnimationFrame(tick) }
    requestAnimationFrame(tick)
  })()` })
  const settings = async () => {
    await openView(page, 'settings')
    await wait(`!!${byId('settings-ui-scale-row')}`)
  }
  const click = async id => { await evaluate(`${byId(id)}.click()`); await settle() }
  const state = () => evaluate(`({
    checked: [...document.querySelectorAll('[data-testid=settings-ui-scale-row] [role=radio]')].filter(el => el.ariaChecked === 'true').map(el => el.dataset.testid),
    value: ${byId('ui-scale-value')}.textContent, reset: !!${byId('ui-scale-reset')}, down: !${byId('ui-scale-down')}.disabled, up: !${byId('ui-scale-up')}.disabled,
  })`)
  await size(1440, 900)
  await settings()
  assert.deepEqual([await shown(), await state()], [['100', null], { checked: ['ui-scale-100'], value: '100%', reset: false, down: true, up: true }])

  await click('ui-scale-80')
  assert.deepEqual([await shown(), await state()], [['80', '80'], { checked: ['ui-scale-80'], value: '80%', reset: true, down: true, up: true }])
  near((await box('.ic-topbar')).height, 41.6, 0.1, 'without a reload')
  await click('ui-scale-down')
  assert.deepEqual([await shown(), await state()], [['75', '75'], { checked: [], value: '75%', reset: true, down: false, up: true }])
  for (let i = 0; i < 10; i++) await click('ui-scale-up')
  assert.deepEqual([await shown(), await state()], [['125', '125'], { checked: [], value: '125%', reset: true, down: true, up: false }])
  await click('ui-scale-reset')
  assert.deepEqual([await shown(), await state()], [['100', null], { checked: ['ui-scale-100'], value: '100%', reset: false, down: true, up: true }])

  // The palette finds the presets by name, in the language of the page.
  await click('topbar-search-trigger')
  await wait(`!!${byId('command-palette-input')}`)
  await evaluate(`${byId('command-palette-input')}.focus()`)
  await send('Input.insertText', { text: '界面比例 80' })
  await wait(`document.querySelector('.ic-cmd-item.is-selected')?.textContent.includes('80%')`)
  await key('Enter', 13)
  await wait("document.documentElement.dataset.uiScale === '80'")
  assert.deepEqual(await shown(), ['80', '80'])

  // A reload starts at 80% and stays there: no frame at another size.
  await go('&welcome=0&topic=tp-atlas')
  await settle()
  assert.deepEqual([...new Set(await evaluate('scales'))], ['80'])
  const sizes = await evaluate('sizes')
  assert.ok(sizes.length > 3 && sizes.every(height => Math.abs(height - 41.6) < 0.1), JSON.stringify([...new Set(sizes)]))
  // 252px is the default width of the sidebar at 100%. At 80% it is a width someone chose, and can be reset.
  for (const [scale, isDefault] of [[80, false], [100, true]]) {
    await store(scale)
    await evaluate("localStorage.setItem('infinite-code:sidebar-width', '252')")
    await settings()
    assert.equal(await evaluate(`${byId('sidebar-width-reset')}.disabled`), isDefault, `${scale}%`)
  }
  await store(80)
  // An address shows another scale and stores nothing.
  await go('&welcome=0&uiScale=110')
  assert.deepEqual([await shown(), [...new Set(await evaluate('scales'))]], [['110', '80'], ['110']])
  await go('&welcome=0&uiScale=111')
  assert.deepEqual(await shown(), ['80', '80'])
})

scaleTest('dividers follow the pointer, the sidebar folds, and a card flies from where it was to where it is, at every scale', async page => {
  const { size, store, go, wait, evaluate, settle, box, drag, send, kernel, dataDir } = page
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  await size(1920, 1300)
  const REST = "!document.documentElement.dataset.paneResizing && !document.querySelector('.is-resizing, [data-sidebar-motion]')"
  const db = openCoreDb({ dataDir })
  try {
    let archived = false
    for (const [scale, phase, lane] of [[80, 'building', 'active'], [110, 'review', 'review'], [75, 'building', 'active']]) {
      await store(scale)
      await go('&welcome=0&topic=tp-atlas')
      await wait(`!!${byId('todo-card-td-export')}`)
      await settle()
      for (const [handle, pane] of [['[data-testid=workbench-split-handle]', '.ic-chat-pane'], ['[data-testid=sidebar-resize-handle]', '.ic-sidebar']]) {
        const before = await box(pane)
        await drag(handle, 48)
        await wait(REST)
        near((await box(pane)).width, before.width + 48, 1, `${scale}% ${pane}`)
      }
      const open = (await box('.ic-sidebar')).width
      for (const width of [68 * scale / 100, open]) {
        await evaluate("document.querySelector('.ic-sb-toggle').click()")
        await wait(REST)
        near((await box('.ic-sidebar')).width, width, 0.1, `${scale}% sidebar folded, then open`)
      }

      const from = await box('[data-flip-id=td-export]')
      await evaluate(`window.flight = null; new MutationObserver((_, o) => {
        const ghost = document.querySelector('[data-ghost-of=td-export]')
        if (!ghost) return
        o.disconnect()
        window.flight = ghost.getAnimations()[0]
        flight.pause()
        flight.currentTime = 0
      }).observe(document.body, { childList: true })`)
      db.updateTodo('td-export', { phase })
      archived = !archived
      await rpc(kernel.base, 'archive-topic', { topicId: 'tp-old-1', archived }) // the page reads the state again
      await wait("window.flight?.playState === 'paused'", `the flight to ${lane}`)
      const start = await box('[data-ghost-of=td-export]')
      await evaluate('flight.currentTime = flight.effect.getTiming().duration - 0.01')
      await settleFrames(evaluate)
      const [end, to] = [await box('[data-ghost-of=td-export]'), await box('[data-flip-id=td-export]')]
      for (const side of ['x', 'y', 'width']) {
        near(start[side], from[side], 1, `${scale}% take-off ${side}`)
        near(end[side], to[side], 1, `${scale}% landing ${side}`)
      }
      assert.ok(Math.abs(to.x - from.x) > 100, 'it did change lanes')
      await evaluate('flight.finish()')
      await wait("!document.querySelector('.ic-flip-ghost')", 'the copy is gone')
      await evaluate("localStorage.removeItem('infinite-code:sidebar-width'); localStorage.removeItem('infinite-code:workbench-split')")
    }
  } finally {
    db.close()
  }
})

scaleTest('a phone looks the same whatever was chosen, and does not offer the choice', async page => {
  const { size, store, go, wait, evaluate, settle, send } = page
  // The clock of the page stands still: "just now" must not turn into "1 minute ago" from one load to the next.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `Date.now = () => ${Date.now()}` })
  await size(390, 844)
  const looks = {}
  for (const scale of [null, 80, 125]) {
    await store(scale)
    looks[scale] = []
    for (const view of ['chat', 'board', 'settings']) {
      await go(view === 'chat' ? '&welcome=0&topic=tp-chart' : '&welcome=0')
      if (view !== 'chat') await openPhonePage(page, view)
      await wait({ chat: "!!document.querySelector('.ic-media-img')?.complete", board: "!!document.querySelector('.ic-todo-card')", settings: "!!document.querySelector('.ic-set-row')" }[view])
      await settle()
      if (view === 'settings') assert.equal(await evaluate(`!!${byId('settings-ui-scale-row')}`), false)
      looks[scale].push(...await evaluate(LOOK))
    }
  }
  assert.ok(looks.null.length > 300, `${looks.null.length} boxes`)
  assert.deepEqual(looks[80], looks.null)
  assert.deepEqual(looks[125], looks.null)
})
