// @tier render @area board topics cards quota shell
// #460 What the type scale looks like on the page: no text is drawn smaller than 12px, none is cut off by its box, and
// text enlarged to 130% does not make a page wider than its window. Real kernel and Chromium.
import assert from 'node:assert/strict'
import { PALETTES } from '../frontend/src/lib/theme.js'
import { settleFrames } from './helpers/deterministic.mjs'
import { TEXTS, openView, seedFonts } from './helpers/k460-font-scale.mjs'
import { startRuns } from './helpers/k459-askfirst.mjs'
import { withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const skip = !findChromium() && 'no Chromium/Chrome binary found'
const onPage = body => signal => withPhonePage(signal, seedFonts, page => { startRuns(page.dataDir); return body(page) })
const WIDTHS = '[document.documentElement.scrollWidth, innerWidth]'
const ENLARGE = `(() => {
  const { style } = document.documentElement, css = getComputedStyle(document.documentElement)
  for (const step of ['xs', 'sm', 'md', 'lg', 'xl', '2xl']) style.setProperty('--fs-' + step, parseFloat(css.getPropertyValue('--fs-' + step)) * 1.3 + 'px')
})()`

for (const [name, screens] of [
  ['desktop', [[1280, 800, 'zh', ['board', 'drawer', 'desk', 'quota']]]],
  ['phone', [[390, 844, 'zh', ['topics', 'chat', 'board', 'drawer', 'desk', 'quota']]]],
  ['small phone', [[320, 568, 'zh', ['chat', 'board', 'drawer', 'desk']], [320, 568, 'en', ['topics', 'board']]]],
]) {
  renderTest(`#460 ${name}: every text is 12px or more and whole, and at 130% the page still fits`, { skip, timeout: 110_000 }, onPage(async page => {
    for (const [width, height, locale, views] of screens) {
      await page.size(width, height)
      for (const view of views) {
        const at = `${width} ${locale} ${view}`
        await openView(page, view, { locale })
        await settleFrames(page.evaluate, 6)
        const texts = await page.evaluate(TEXTS)
        assert.ok(texts.length > 50, `${at}: ${texts.length} texts, the page is filled`)
        assert.deepEqual(texts.filter(text => text.size < 12), [], `${at}: smaller than 12px`)
        // The closed sidebar of a phone waits beside the screen, folded.
        assert.deepEqual(texts.filter(text => /^[xy]$/.test(text.clip) && text.right > 0 && text.left < width), [], `${at}: cut off`)
        assert.deepEqual(texts.filter(text => text.clip === 'out' && /\bic-(badge|btn|tab-btn|tabbar)/.test(text.cls)), [], `${at}: squeezed`)
        // The six steps and the glyph of a large project tile.
        assert.ok(new Set(texts.map(text => text.size)).size <= 7, `${at}: ${[...new Set(texts.map(text => text.size))]}`)
        assert.deepEqual(await page.evaluate(WIDTHS), [width, width], at)
        await page.evaluate(ENLARGE)
        await settleFrames(page.evaluate, 6)
        assert.deepEqual((await page.evaluate(TEXTS)).filter(text => text.size < 15.6), [], `${at}: a size that is not a step does not grow`)
        assert.deepEqual(await page.evaluate(WIDTHS), [width, width], `${at} at 130%`)
      }
    }
  }))
}

renderTest('#460 the tabs of the desk never run under its buttons on a phone, and a tapped one is whole', { skip, timeout: 110_000 }, onPage(async page => {
  const row = () => page.evaluate(`(() => {
    const at = sel => document.querySelector('.ic-deck-topbar ' + sel).getBoundingClientRect(), tabs = document.querySelector('.ic-deck-topbar .ic-deck-tabs')
    const hit = id => { const box = at('[data-testid="' + id + '"]'); return [box.left + 2, box.right - 2].every(x => document.elementFromPoint(x, box.top + box.height / 2)?.closest('button')?.dataset.testid === id) }
    return {
      overlap: Math.max(...[tabs, ...tabs.children].map(el => Math.min(el.getBoundingClientRect().right, getComputedStyle(tabs).overflowX === 'visible' ? Infinity : at('.ic-deck-tabs').right))) > at('[data-testid="deck-refresh-btn"]').left,
      whole: tabs.scrollWidth <= tabs.clientWidth, open: hit('deck-tab-open'), closed: hit('deck-tab-closed'), refresh: hit('deck-refresh-btn'), close: hit('deck-close-btn'),
    }
  })()`)
  for (const [width, height, locale] of [[320, 568, 'zh'], [320, 568, 'en'], [360, 640, 'en'], [390, 844, 'en']]) {
    await page.size(width, height)
    await openView(page, 'desk', { locale })
    await settleFrames(page.evaluate, 6)
    assert.deepEqual(await row(), { overlap: false, whole: true, open: true, closed: true, refresh: true, close: true }, `${width} ${locale}`)
    await page.evaluate(ENLARGE)
    // With reduced motion a new size is a transition of one frame: tap once it has arrived.
    await settleFrames(page.evaluate, 6)
    await page.evaluate(`document.querySelector('[data-testid="deck-tab-closed"]').click()`)
    await settleFrames(page.evaluate, 6)
    const { overlap, closed, refresh, close } = await row()
    assert.deepEqual({ overlap, closed, refresh, close }, { overlap: false, closed: true, refresh: true, close: true }, `${width} ${locale} at 130%`)
  }
}))

renderTest('#460 the small labels keep their size in every palette, light and dark', { skip, timeout: 110_000 }, onPage(async page => {
  for (const [width, height, view, samples] of [
    [1280, 800, 'form', { '.ic-todo-card-title': 13, '.ic-todo-card-phase': 12, '.ic-kanban-col-title-text': 12, '.ic-tab-btn': 12, '.ic-btn.primary': 12, '.ic-modal .ic-label': 13 }],
    [1280, 800, 'desk', { '.ic-deck-card-summary': 14, '.ic-deck-option-label': 14, '.ic-deck-row-meta': 12, '.ic-deck-tab-count': 12 }],
    [390, 844, 'board', { '.ic-todo-card-title': 14, '.ic-todo-card-phase': 12, '.ic-tabbar-label': 12, '.ic-tabbar-badge': 12 }],
  ]) {
    await page.size(width, height)
    await openView(page, view)
    for (const { id } of PALETTES) {
      for (const theme of ['light', 'dark']) {
        const got = await page.evaluate(`(() => {
          const { classList, dataset } = document.documentElement
          dataset.palette = '${id}'; dataset.theme = dataset.scheme = '${theme}'; classList.toggle('dark', ${theme === 'dark'})
          return ${JSON.stringify(Object.keys(samples))}.map(sel => [sel, parseFloat(getComputedStyle(document.querySelector(sel)).fontSize)])
        })()`)
        assert.deepEqual(Object.fromEntries(got), samples, `${width} ${view} ${id} ${theme}`)
      }
    }
  }
}))
