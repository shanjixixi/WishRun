// @tier render @area settings board quota
// #472 A phone's settings tabs, pause history, board toolbar, save bar and page ends, measured in a real browser with
// real taps. The desktop keeps its layout. Fixture data is fictional.
import assert from 'node:assert/strict'
import { openCoreDb } from '../src/core/db.mjs'
import { seedMobile } from './helpers/k472-mobile.mjs'
import { atRest } from './helpers/page-at-rest.mjs'
import { openPhonePage, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const skip = !findChromium() && '未找到 Chromium 或 Chrome'
const PHONES = [[390, 844, 'zh'], [375, 667, 'zh'], [320, 568, 'zh'], [320, 568, 'en']]
const byId = id => `document.querySelector('[data-testid="${id}"]')`
const at = id => `[data-testid="${id}"]`
const SCROLLER = "document.querySelector('.ic-main .ic-page-scroll')"
const TABS = "document.querySelector('.ic-settings-nav-bar')"
const scroll = top => `${SCROLLER}.scrollTo({ top: ${top}, behavior: 'instant' })`
// What only that page has, so that a reading never comes from the page before it.
const PAGES = { topics: "document.querySelector('.ic-phone-row')", board: byId('kanban-grid') }
const pageOf = id => PAGES[id] || `document.querySelector('[data-view-panel="${id}"]')`

function measure() {
  window.box = el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } }
  // Is the middle of the element its own, and not something on top of it?
  window.hit = el => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }
  window.words = el => { const r = document.createRange(); r.selectNodeContents(el); return box(r) }
  // Scrolls everything under `root` to its end, then names what is not wholly above the tab bar or is covered.
  window.ends = root => {
    for (let i = 0; i < 2; i++) for (const el of root.querySelectorAll('*')) if (el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY) && !el.matches('textarea')) el.scrollTop = 1e7
    const bar = document.querySelector('.ic-tabbar'), onTop = bar && bar.contains(document.elementFromPoint(innerWidth / 2, box(bar).top + 10))
    const floor = onTop ? box(bar).top : innerHeight
    const rows = [...root.querySelectorAll('*')].filter(el => ([...el.childNodes].some(n => n.nodeType === 3 && n.data.trim()) || el.matches('button, input, select, textarea, a[href]'))
      && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getClientRects().length && !el.closest('.ic-sr-only'))
      .map(el => ({ el, r: box(el) })).filter(({ r }) => r.width > 1 && r.height > 1 && r.left >= 0 && r.right <= innerWidth && r.bottom > floor - 160)
    const last = rows.sort((a, b) => b.r.bottom - a.r.bottom)[0]
    return { floor, room: floor - last.r.bottom, rows: rows.length, text: (last.el.textContent || last.el.className).trim().slice(0, 30), hit: hit(last.el) }
  }
}

const phoneTest = (name, seed, body) => renderTest('#472 ' + name, { skip, timeout: 110_000 }, signal => withPhonePage(signal, seed, async phone => {
  const page = await atRest(phone, measure)
  const load = async (width, height, locale = 'zh') => {
    await page.size(width, height)
    await page.go('&welcome=0&auth=1', locale)
  }
  const visit = id => openPhonePage(page, id)
  // Opens a page and reads it once it is at rest.
  const open = async (id, read, ready = 'true') => {
    await visit(id)
    return page.still(read, `${pageOf(id)} && ${ready}`)
  }
  await body({ ...page, load, visit, open })
}))

// ── Settings ─────────────────────────────────────────────────────────────────────────────────────────────────────
const STRIP = `(() => {
  const bar = ${TABS}, r = box(bar), items = [...bar.querySelectorAll('[data-testid^="settings-tab-"]')].map(box)
  const css = getComputedStyle(bar)
  return {
    position: css.position, top: r.top - box(${SCROLLER}).top, onScreen: r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
    items: items.length, rows: new Set(items.map(i => Math.round(i.top))).size, low: Math.min(...items.map(i => i.height)),
    ground: css.backgroundColor, gap: box(document.querySelector('[data-settings-panel]')).top - r.bottom, height: r.height,
  }
})()`

phoneTest('设置页：八个页签一行吸顶，滚动后仍在顶部，切换不回顶，焦点环不裁切，无大片空白', dir => {
  seedMobile(dir)
  const db = openCoreDb({ dataDir: dir })
  for (let i = 0; i < 12; i++) db.saveMemory({ scope: 'global', title: '校对约定 ' + (i + 1), content: '星表坐标统一用十进制度，保留四位小数。第 ' + (i + 1) + ' 条。', status: 'approved' })
  db.close()
}, async ({ evaluate, wait, still, tap, key, load, open }) => {
  for (const [width, height, locale] of PHONES) {
    const where = `${width}×${height} ${locale}`
    await load(width, height, locale)
    const strip = await open('settings', STRIP, TABS)
    assert.deepEqual([strip.position, strip.items, strip.rows, strip.onScreen], ['sticky', 8, 1, true], `${where}: ${JSON.stringify(strip)}`)
    assert.ok(strip.low >= 40, `${where}: a tab is ${strip.low}px high`)
    assert.ok(strip.gap >= 8 && strip.gap <= 32, `${where}: ${strip.gap}px between the tabs and the content`)
    assert.doesNotMatch(strip.ground, /, 0\)$|transparent/, where + ': cards would show through the strip')

    // General can be shorter than 600px of travel with a narrow fallback font.
    // The twelve seeded records give us a real long page at every viewport.
    await tap(at('settings-tab-memory'))
    await wait("document.querySelector('.ic-memory-record')")
    const stuck = await still(`({ ...${STRIP}, scrollTop: ${SCROLLER}.scrollTop })`, 'true', scroll(600))
    assert.ok(stuck.scrollTop >= 600 - 1, `${where}: the page is long enough, got ${stuck.scrollTop}`)
    assert.ok(Math.abs(stuck.top) <= 1 && stuck.onScreen, `${where}: ${JSON.stringify(stuck)}`)
    let before = stuck.scrollTop
    for (const id of ['general', 'memory', 'security', 'agents', 'projects', 'notifications', 'remote', 'general']) {
      await tap(at('settings-tab-' + id))
      const now = await still(`(() => {
        const s = ${SCROLLER}, tab = ${byId('settings-tab-' + id)}
        return { ...${STRIP}, scrollTop: s.scrollTop, max: s.scrollHeight - s.clientHeight, tab: box(tab), hit: hit(tab), selected: tab.getAttribute('aria-selected'), wide: s.scrollWidth - s.clientWidth }
      })()`, `document.querySelector('[data-settings-panel="${id}"]')`)
      const what = `${where} ${id}: ${JSON.stringify(now)}`
      assert.equal(now.selected, 'true', what)
      // A shorter section ends earlier, and one that is still loading starts at its top; nothing else may move the page.
      if (id !== 'memory') assert.ok(Math.abs(now.scrollTop - Math.min(before, now.max)) <= 1, what)
      assert.ok(now.scrollTop >= strip.top - 1, what)
      // However short or slow the section, the tabs do not move under the finger. One that fits the screen is seen whole.
      assert.ok(Math.abs(now.top) <= 1 && now.onScreen, what)
      if (width === 390 && id === 'projects') assert.ok(now.gap >= 8 && now.gap <= 32 && Math.abs(now.max - strip.top) <= 1, what)
      assert.ok(now.tab.left >= 0 && now.tab.right <= width && now.hit, what)
      assert.equal(now.wide, 0, what)
      before = now.scrollTop
    }

    // The focus ring of the first and the last tab is not cut off by the strip.
    await key('Tab', 9)
    for (const id of ['general', 'security', 'diagnostics']) {
      const ring = await still(`(() => {
        const el = ${byId('settings-tab-' + id)}, bar = ${TABS}
        const css = getComputedStyle(el), out = Math.max(0, parseFloat(css.outlineOffset) + parseFloat(css.outlineWidth)), r = box(el), b = box(bar)
        return { visible: el.matches(':focus-visible') && css.outlineStyle, out, above: r.top - out - b.top, below: b.bottom - r.bottom - out, left: r.left - out, right: innerWidth - r.right - out }
      })()`, 'true', `${byId('settings-tab-' + id)}.focus()`)
      assert.equal(ring.visible, 'solid', `${where} ${id}`)
      assert.ok(Math.min(ring.above, ring.below, ring.left, ring.right) >= 0, `${where} ${id}: ${JSON.stringify(ring)}`)
    }
  }
})

phoneTest('设置页：高级与诊断从顶部打开，分区链接吸顶，返回后停在原来的位置', dir => seedMobile(dir), async ({ evaluate, still, tap, load, open }) => {
  for (const [width, height, locale] of PHONES) {
    const where = `${width}×${height} ${locale}`
    await load(width, height, locale)
    await open('settings')
    const from = await still(`${SCROLLER}.scrollTop`, 'true', scroll(300))
    assert.ok(from > 0, where + ': there is a place to come back to')
    await tap(at('settings-tab-diagnostics'))
    const top = await still(`({
      scrollTop: ${SCROLLER}.scrollTop, back: hit(${byId('btn-settings-back-from-advanced')}),
      gap: box(document.querySelector('[data-settings-panel]')).top - box(${byId('settings-adv-nav')}).bottom,
    })`, byId('settings-adv-nav'))
    assert.equal(top.scrollTop, 0, where)
    assert.ok(top.back, where + ': the back button is on the first screen')
    assert.ok(top.gap >= 0 && top.gap <= 32, `${where}: ${top.gap}px under the section links`)
    const links = await still(`(nav => ({ top: box(nav).top - box(${SCROLLER}).top, position: getComputedStyle(nav).position }))(${byId('settings-adv-nav')})`, 'true', scroll(600))
    assert.ok(links.position === 'sticky' && Math.abs(links.top) <= 1, `${where}: ${JSON.stringify(links)}`)
    await tap(at('adv-nav-overview'))
    await still()
    await evaluate(scroll(0))
    await tap(at('btn-settings-back-from-advanced'))
    assert.deepEqual(await still(`[${SCROLLER}.scrollTop, document.querySelector('[data-settings-panel]').dataset.settingsPanel]`, TABS), [from, 'general'], where)
  }
})

phoneTest('设置页：项目名完整，徽章在下一行；改数字时保存条不遮输入行，键盘弹出后停在键盘上沿', dir => seedMobile(dir), async ({ send, evaluate, still, tap, load, open }) => {
  for (const [width, height, locale] of PHONES) {
    const where = `${width}×${height} ${locale}`
    await load(width, height, locale)
    await open('settings')
    await tap(at('settings-tab-projects'))
    const names = await still(`[...document.querySelectorAll('.ic-project-row-name')].map(el => {
      const badge = el.parentElement.querySelector('.ic-badge')
      return { text: el.textContent, cut: el.scrollWidth - el.clientWidth, width: words(el).width, inside: words(el).right <= box(el.closest('.ic-page-scroll')).right, below: !badge || box(badge).top >= box(el).bottom - 1 }
    })`, "document.querySelectorAll('.ic-project-row-name').length >= 3")
    for (const name of names) assert.ok(name.cut <= 0 && name.width > 20 && name.inside && name.below, `${where}: ${JSON.stringify(name)}`)

    // S-1 of the audit: no page is wider than the phone.
    for (const id of ['quota', 'settings', 'schedules', 'knowledge', 'agents']) {
      const wide = await open(id, `[...document.querySelectorAll('.ic-body *')].filter(el => el.offsetHeight && /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight && el.scrollWidth > el.clientWidth + 1).map(el => [el.className, el.scrollWidth, el.clientWidth])`)
      assert.deepEqual(wide, [], `${where} ${id}`)
    }
  }
  for (const [width, height, keyboard] of [[390, 844, 336], [375, 667, 260], [320, 568, 216]]) {
    await load(width, height)
    await open('settings')
    await tap(at('settings-tab-security'))
    await still('true', byId('input-retention-days'))
    // The worst place for the row: the last line above the end of the page.
    await evaluate(`(f => { ${scroll(0)}; f.scrollIntoView({ block: 'end', behavior: 'instant' }); f.focus({ preventScroll: true }) })(${byId('input-retention-days')})`)
    await send('Input.insertText', { text: '5' })
    const facts = act => still(`(() => {
      const field = ${byId('input-retention-days')}, bar = ${byId('settings-savebar')}
      return { field: box(field), row: box(field.closest('.ic-set-row') || field), bar: box(bar), hit: hit(field), save: hit(${byId('btn-save-settings')}), strip: box(${TABS}).bottom, tabs: box(document.querySelector('.ic-tabbar')).top, focused: document.activeElement === field }
    })()`, byId('settings-savebar'), act)
    const check = (now, floor, what) => {
      const facts = `${width} ${what}: ${JSON.stringify(now)}`
      assert.ok(now.focused && now.hit && now.save, facts)
      assert.ok(now.field.bottom <= now.bar.top && now.field.top >= now.strip, facts)
      assert.ok(now.bar.bottom <= floor && floor - now.bar.bottom <= 32, facts)
    }
    const shut = await facts()
    check(shut, shut.tabs, 'without a keyboard')
    const up = await facts(`(vv => {
      window.writes = 0
      new MutationObserver(list => { window.writes += list.length }).observe(${SCROLLER}, { attributes: true, attributeFilter: ['style'] })
      Object.defineProperty(vv, 'height', { configurable: true, get: () => innerHeight - ${keyboard} })
      vv.dispatchEvent(new Event('resize'))
    })(visualViewport)`)
    check(up, height - keyboard, 'with a keyboard')
    // The same height again writes nothing.
    assert.equal(await still('writes', 'true', "for (let i = 0; i < 5; i++) visualViewport.dispatchEvent(new Event(i % 2 ? 'scroll' : 'resize'))"), 1, 'one write for one keyboard')
    const back = await facts("delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize'))")
    check(back, back.tabs, 'after the keyboard')
    // Undo takes the bar away, and with it the room it needed.
    const lift = await still(`${SCROLLER}.style.getPropertyValue('--keyboard-lift')`, `!${byId('settings-savebar')}`, `${byId('settings-savebar')}.querySelector('button').click()`)
    assert.equal(lift, '')
  }
})

// ── Quota ────────────────────────────────────────────────────────────────────────────────────────────────────────
phoneTest('额度页：暂停历史是整齐的卡片，长原因可展开，复选框与文字同一行，热力图可点', dir => seedMobile(dir), async ({ evaluate, wait, still, send, tap, load, visit }) => {
  for (const [width, height, locale] of PHONES) {
    const where = `${width}×${height} ${locale}`
    await load(width, height, locale)
    await visit('quota')
    await wait(byId('quota-gate-history'))
    const list = await still(`(list => ({
      tag: list.tagName, tables: ${byId('quota-gate-card')}.querySelectorAll('table').length,
      items: [...list.querySelectorAll('[data-testid=quota-pause-item]')].map(el => {
        const css = getComputedStyle(el), inner = box(el).right - parseFloat(css.paddingRight) - parseFloat(css.borderRightWidth)
        const head = el.querySelector('.ic-pause-item-head'), lift = el.querySelector('[data-testid=quota-pause-lift]'), agent = el.querySelector('strong')
        return {
          wide: el.scrollWidth - el.clientWidth, oneHead: Math.abs(box(head.children[0]).top + box(head.children[0]).height / 2 - box(head.children[1]).top - box(head.children[1]).height / 2),
          badgeRight: inner - box(head.children[1]).right, lift: lift.textContent, liftRoom: inner - words(lift).right, agent: agent.textContent, agentRoom: inner - words(agent).right,
          reasonLines: Math.round(box(el.querySelector('.ic-pause-reason')).height / parseFloat(getComputedStyle(el.querySelector('.ic-pause-reason')).lineHeight)),
          tabular: getComputedStyle(head.children[0]).fontVariantNumeric,
        }
      }),
    }))(${byId('quota-gate-history')})`, 'true', `${byId('quota-gate-history')}.scrollIntoView({ block: 'center', behavior: 'instant' })`)
    assert.deepEqual([list.tag, list.tables, list.items.length], ['UL', 0, 3], where)
    for (const item of list.items) {
      const what = `${where}: ${JSON.stringify(item)}`
      assert.ok(item.wide <= 0 && item.oneHead <= 2 && Math.abs(item.badgeRight) <= 1, what)
      assert.match(item.lift, /\S+ · \d\d\/\d\d,? \d\d:\d\d:\d\d$/, what)
      assert.ok(item.liftRoom >= -0.5 && item.agentRoom >= -0.5 && item.agent.length >= 2, what)
      assert.ok(item.reasonLines >= 1 && item.reasonLines <= 3, what)
      assert.equal(item.tabular, 'tabular-nums', what)
    }

    // Only the reason that does not fit can be opened, and shut again.
    const reason = at('quota-pause-reason')
    assert.equal(await evaluate(`document.querySelectorAll('${reason}').length`), 1, where)
    const shut = await evaluate(`box(document.querySelector('${reason}')).height`)
    await tap(reason)
    const whole = await wait(`(el => el.ariaExpanded === 'true' && ({ height: box(el).height, cut: el.firstElementChild.scrollHeight - el.firstElementChild.clientHeight, wide: el.scrollWidth - el.clientWidth, text: el.textContent }))(document.querySelector('${reason}'))`)
    assert.ok(whole.height > shut && whole.cut <= 0 && whole.wide <= 0, `${where}: ${JSON.stringify(whole)}`)
    assert.match(whole.text, /retry after 2026-12-18T00:30:00Z/)
    await tap(reason)
    await wait(`document.querySelector('${reason}').ariaExpanded === 'false'`)

    // The option: box and words on one line, the whole row takes the tap.
    const option = await evaluate(`(label => {
      const input = label.querySelector('input'), text = words(label.querySelector('span') || label)
      return { height: box(label).height, off: Math.abs(box(input).top + box(input).height / 2 - text.top - text.height / 2), gap: text.left - box(input).right, inside: text.right <= box(label.closest('.ic-card')).right, checked: input.checked }
    })(document.querySelector('.ic-quota-gate-auto'))`)
    assert.ok(option.height >= 40 && option.off <= 3 && option.inside, `${where}: ${JSON.stringify(option)}`)
    await tap('.ic-quota-gate-auto')
    await wait(`document.querySelector('.ic-quota-gate-auto input').checked === ${!option.checked} && !document.querySelector('.ic-quota-gate-auto input').disabled`)

    // The page head keeps the refresh button on the page, with its full name.
    const page = await evaluate(`(s => ({ wide: s.scrollWidth - s.clientWidth, right: box(${byId('quota-refresh-all')}).right, name: ${byId('quota-refresh-all')}.getAttribute('aria-label') }))(${SCROLLER})`)
    assert.ok(page.wide <= 0 && page.right <= width - 8, `${where}: ${JSON.stringify(page)}`)
    assert.equal(page.name, locale === 'zh' ? '全部刷新' : 'Refresh all')

    // The heat map says what a finger can do, and a tap between two cells still counts.
    const heat = await still(`(() => {
      const strip = document.querySelector('.ic-usage-heat-scroll'), cells = [...strip.querySelectorAll('.ic-usage-heat-cell')], c = cells[30], r = box(c)
      return { hint: document.querySelector('.ic-usage-heat-readout').textContent, more: strip.scrollWidth > strip.clientWidth, faded: strip.classList.contains('has-more'), x: r.right + 1, y: r.top + r.height / 2, own: document.elementFromPoint(r.right + 1, r.top + r.height / 2)?.className || '' }
    })()`, 'true', `${byId('token-heatmap')}.scrollIntoView({ block: 'center', behavior: 'instant' })`)
    assert.equal(heat.hint, locale === 'zh' ? '点格子查看该小时用量' : 'Tap a cell to see hourly usage', where)
    assert.equal(heat.faded, heat.more, where)
    assert.match(heat.own, /ic-usage-heat-cell/, `${where}: ${JSON.stringify(heat)}`)
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: heat.x, y: heat.y, button: 'left', clickCount: 1 })
    await wait("/\\d\\d:00 · /.test(document.querySelector('.ic-usage-heat-readout').textContent)")
    await evaluate("(s => { s.scrollLeft = s.scrollWidth })(document.querySelector('.ic-usage-heat-scroll'))")
    await wait("!document.querySelector('.ic-usage-heat-scroll').classList.contains('has-more')")
  }
})

phoneTest('额度页：「查看额度」直达暂停卡，用户一动手就不再跟随，暂停行可以直接「继续」', dir => seedMobile(dir, { paused: true }), async ({ evaluate, wait, still, send, tap, load, visit, open }) => {
  for (const [width, height, locale] of [[390, 844, 'zh'], [320, 568, 'en']]) {
    const where = `${width} ${locale}`
    await load(width, height, locale)
    await open('board')
    await tap(at('quota-pause-settings'))
    // The gate is at the top of the page.
    await still('true', `${byId('quota-gate-history')} && (top => top >= 0 && top <= 24)(box(${byId('quota-gate-card')}).top - box(${SCROLLER}).top)`)

    // A wheel or a finger takes over: the page may change its height and stays where the user put it.
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: width / 2, y: height / 2, deltaX: 0, deltaY: -400 })
    const mine = await still(`${SCROLLER}.scrollTop`, `box(${byId('quota-gate-card')}).top - box(${SCROLLER}).top > 100`)
    assert.equal(await still(`${SCROLLER}.scrollTop`, 'true', `${SCROLLER}.firstElementChild.style.paddingBottom = '90px'`), mine, where)

    // Coming back through the tab bar starts at the top again.
    await open('board')
    assert.equal(await open('quota', `${SCROLLER}.scrollTop`, byId('quota-gate-history')), 0, where)
  }

  const row = id => at('quota-gate-active-' + id)
  await evaluate(`${byId('quota-gate-card')}.scrollIntoView({ block: 'start', behavior: 'instant' })`)
  for (const id of ['agent-builder', 'agent-reviewer']) {
    const button = await evaluate(`(r => { const b = r.querySelector('[data-testid=quota-gate-resume]'); return { ...box(b), text: b.textContent, inside: box(b).right <= box(r).right } })(document.querySelector('${row(id)}'))`)
    assert.ok(button.height >= 40 && button.inside && button.text === 'Resume', JSON.stringify(button))
    await tap(`${row(id)} [data-testid=quota-gate-resume]`)
    await wait(`!document.querySelector('${row(id)}')`)
  }
  await wait(`${byId('quota-gate-history')}.querySelectorAll('[data-testid=quota-pause-lift]').length === 5`)
  await visit('board')
  await wait(`!${byId('quota-pause-banner')}`)
})

// ── Board ────────────────────────────────────────────────────────────────────────────────────────────────────────
const TOOLBAR = `(() => {
  const bar = document.querySelector('.ic-board-pane > .ic-subtabs'), b = box(bar), css = getComputedStyle(bar)
  const [tabs, acts] = [bar.querySelector('.ic-tab-group'), bar.querySelector('.ic-subtabs-actions')]
  const parts = [...bar.querySelectorAll('button')].filter(el => el.offsetHeight)
  const middle = el => box(el).top + box(el).height / 2
  return {
    height: b.height, off: Math.abs(middle(tabs) - middle(acts)), rows: Math.max(...parts.map(middle)) - Math.min(...parts.map(middle)),
    wide: bar.scrollWidth - bar.clientWidth, right: b.right - parseFloat(css.paddingRight) - box(parts.at(-1)).right, screen: innerWidth - Math.max(...parts.map(el => box(el).right)),
    clear: box(acts).left - box(tabs).right, blocked: parts.filter(el => !hit(el)).map(el => el.ariaLabel || el.textContent),
    broken: parts.filter(el => box(el).height > 48 || (el.scrollWidth > el.clientWidth + 1 && !el.contains(${byId('board-filter-count')}))).map(el => el.ariaLabel || el.textContent),
    names: [...tabs.querySelectorAll('.ic-tab-btn')].map(el => [el.innerText.trim(), el.getAttribute('aria-label'), el.title]),
  }
})()`

phoneTest('看板工具行：一行放得下，短名带全称，筛选、范围、归档、仓库和新建都点得到，额度条可以滑到最后一枚', dir => seedMobile(dir), async ({ evaluate, wait, still, tap, key, load, visit }) => {
  for (const [width, height, locale] of [...PHONES, [360, 740, 'en'], [390, 844, 'en'], [430, 932, 'en']]) {
    const where = `${width}×${height} ${locale}`
    await load(width, height, locale)
    await visit('board')
    const check = async (what, ready) => {
      const bar = await still(TOOLBAR, ready), facts = `${where} ${what}: ${JSON.stringify(bar)}`
      assert.ok(bar.off <= 2 && bar.rows <= 2 && bar.height <= 56, facts)
      assert.ok(bar.wide <= 0 && bar.right >= -0.5 && bar.screen >= 0 && bar.clear >= 0, facts)
      assert.deepEqual([bar.blocked, bar.broken], [[], []], facts)
      return bar
    }
    const { names } = await check('board', byId('kanban-grid'))
    if (locale === 'zh') {
      assert.deepEqual(names.map(n => n[0]), ['看板', '归档', '仓库'], where)
      assert.deepEqual(names.slice(1).map(n => n.slice(1)), [['已归档', '已归档'], ['只读仓库', '只读仓库']], where)
    } else {
      assert.ok(names.slice(1).every(([, label, title]) => label.length > 4 && label === title), where + JSON.stringify(names))
    }
    assert.ok(await evaluate(`${byId('board-progress-ring')}.getBoundingClientRect().width > 0`), where)
    const create = await evaluate(`(b => ({ ...box(b), solid: getComputedStyle(b).backgroundColor }))(${byId('btn-board-new')})`)
    assert.ok(create.width >= 40 && create.height >= 40, `${where}: ${JSON.stringify(create)}`)
    assert.doesNotMatch(create.solid, /, 0\)$/, where)

    // The count lies behind the tab.
    await tap(at('board-tab'))
    await wait(`/^\\d+\\/\\d+$/.test(${byId('board-summary-progress')}?.textContent)`)
    await key('Escape')
    await wait(`!${byId('board-summary')}`)

    for (const scope of ['all', 'project']) {
      await tap(at('board-scope-' + scope))
      await wait(`${byId('board-scope-' + scope)}.ariaPressed === 'true'`)
    }
    await tap(at('btn-board-filter'))
    await wait(`!!${byId('board-filter-pop')}`)
    await evaluate(`(el => { el.value = 'code'; el.dispatchEvent(new Event('change', { bubbles: true })) })(${byId('select-filter-kind')})`)
    await wait(`${byId('board-filter-count')}?.textContent === '1'`)
    await key('Escape')
    await check('filtered', `!${byId('board-filter-pop')}`)
    const badge = await evaluate(`(b => ({ ...box(b), size: parseFloat(getComputedStyle(b).fontSize), whole: box(b).top >= box(b.closest('.ic-subtabs')).top && box(b).right <= box(b.closest('button')).right, hit: ${byId('btn-board-filter')}.contains(document.elementFromPoint(box(b).left + box(b).width / 2, box(b).top + box(b).height / 2)) }))(${byId('board-filter-count')})`)
    assert.ok(badge.size >= 12 && badge.whole && badge.hit && badge.right <= width, `${where}: ${JSON.stringify(badge)}`)

    for (const [i, shown] of [[2, 'archived'], [3, 'repo'], [1, 'board']]) {
      const sel = `.ic-board-pane > .ic-subtabs > .ic-tab-group > .ic-tab-btn:nth-of-type(${i})`
      await tap(sel)
      const active = `document.querySelector(${JSON.stringify(sel)}).classList.contains('active')`
      await wait(active)
      if (shown === 'board') await key('Escape')
      await check(shown, active)
    }
    await tap(at('btn-board-new'))
    await wait("!!document.querySelector('[role=dialog]')")
    await key('Escape')
    await wait("!document.querySelector('[role=dialog]')")

    // The quota strip above the board: a fade says there is more, and the last chip can be reached and tapped.
    const chips = await evaluate(`(strip => ({ more: strip.scrollWidth > strip.clientWidth + 1, faded: strip.classList.contains('has-fade-right'), count: strip.querySelectorAll('.ic-quota-chip').length }))(document.querySelector('.ic-quota-chips'))`)
    assert.ok(chips.count >= 3 && chips.faded === chips.more, `${where}: ${JSON.stringify(chips)}`)
    if (width <= 390) assert.ok(chips.more, `${where}: ${JSON.stringify(chips)}`)
    await evaluate("document.querySelectorAll('.ic-quota-chip')[document.querySelectorAll('.ic-quota-chip').length - 1].setAttribute('data-last-chip', '')")
    await tap('[data-last-chip]')
    await wait(`!!${byId('quota-view')}`)
  }
})

// ── The end of every page ────────────────────────────────────────────────────────────────────────────────────────
const everyPageEnds = (name, inset, phones) => phoneTest(name, dir => {
  seedMobile(dir)
  // Keep a real last row near the tab bar even with the phone's filter panel folded.
  const db = openCoreDb({ dataDir: dir })
  try {
    for (let i = 1; i <= 10; i++) db.saveMemory({ scope: 'global', title: '观测笔记 ' + i, content: '观测计划 ' + i, status: 'approved' })
  } finally { db.close() }
}, async ({ send, evaluate, still, tap, go, load, visit, open }) => {
  const BODY = "document.querySelector('.ic-body')"
  const check = (end, what) => assert.ok(end.rows > 0 && end.room >= 8 && end.hit, `${what}: ${JSON.stringify(end)}`)
  await send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: inset } })
  for (const [width, height] of phones) {
    await load(width, height)
    if (inset) assert.equal(await evaluate("parseFloat(getComputedStyle(document.querySelector('.ic-tabbar')).paddingBottom)") >= inset, true, 'the tab bar makes room for the home indicator')
    for (const id of ['topics', 'board', 'agents', 'quota', 'schedules', 'knowledge', 'settings']) {
      if (id === 'board') {
        await open(id)
        await tap(at('lane-switch-done'))
      } else await visit(id)
      const ready = { board: byId('lane-done'), knowledge: "document.querySelectorAll('.ic-kb-item').length > 10", quota: byId('quota-gate-history') }[id] || 'true'
      // A short page has nothing near the bar; every other page must end above it.
      const long = "[...document.querySelectorAll('.ic-main *')].some(el => el.scrollHeight > el.clientHeight + 160 && /auto|scroll/.test(getComputedStyle(el).overflowY))"
      const end = await still(`${long} && ends(${BODY})`, `${pageOf(id)} && ${ready}`)
      if (end) check(end, `${width} ${inset} ${id}`)
      else assert.ok(!['settings', 'knowledge', 'board'].includes(id), id + ' must be a long page')
    }
    for (const id of ['memory', 'security', 'notifications', 'agents']) {
      const end = await still(`(s => s.scrollHeight - s.clientHeight > 40)(${SCROLLER}) && ends(${BODY})`, `document.querySelector('[data-settings-panel="${id}"]')`, `${byId('settings-tab-' + id)}.click()`)
      if (end) check(end, `${width} ${inset} settings ${id}`)
    }
    await tap(at('mobile-tab-more'))
    check(await still(`ends(${byId('more-sheet')})`, byId('more-sheet')), `${width} ${inset} more`)
    await go('&welcome=0&topic=tp-atlas')
    check(await still(`ends(${BODY})`, "document.querySelector('.ic-msg-bubble')"), `${width} ${inset} chat`)
    const desk = await still(`box(${byId('card-deck-stage')})`, byId('card-deck-stage'), `${byId('approval-inbox-btn')}?.click()`)
    assert.ok(desk.bottom <= height && desk.top >= 0, `${width} ${inset} desk: ${JSON.stringify(desk)}`)
  }
})
everyPageEnds('每个页面滚到底，最后一行都完整露在标签栏之上', 0, [[390, 844], [375, 667], [320, 568]])
everyPageEnds('带全面屏安全区时，每个页面的最后一行仍完整露在标签栏之上', 34, [[390, 844]])

// ── Desktop ──────────────────────────────────────────────────────────────────────────────────────────────────────
phoneTest('桌面 1280 不变：额度历史仍是表格，设置页签与看板工具行保持全称，没有手机上的新按钮', dir => seedMobile(dir, { paused: true }), async ({ still, load }) => {
  await load(1280, 800)
  assert.deepEqual(await still(`({
    tag: ${byId('quota-gate-history')}.tagName, columns: ${byId('quota-gate-history')}.querySelectorAll('th').length, cards: document.querySelectorAll('[data-testid=quota-pause-item]').length,
    resume: document.querySelectorAll('[data-testid=quota-gate-resume]').length, hint: document.querySelector('.ic-usage-heat-readout').textContent,
    opts: (css => [css.columnGap, css.marginTop, css.marginBottom, css.flexWrap])(getComputedStyle([...${byId('quota-gate-card')}.children].find(el => el.querySelector('input[type=checkbox]')))),
    refresh: ${byId('quota-refresh-all')}.innerText.trim(),
  })`, byId('quota-gate-history'), `document.querySelector('.ic-sidebar [aria-label="额度与用量"]').click()`), { tag: 'TABLE', columns: 4, cards: 0, resume: 0, hint: '悬停格子查看该小时用量', opts: ['16px', '8px', '8px', 'wrap'], refresh: '全部刷新' })

  const nav = await still(`(() => {
    const bar = ${TABS}, tabs = [...bar.querySelectorAll('[data-testid^="settings-tab-"]')]
    return { position: getComputedStyle(bar).position, icons: tabs.every(t => box(t.querySelector('svg')).width > 0), edges: getComputedStyle(bar, '::before').content, wide: bar.scrollWidth - bar.clientWidth }
  })()`, TABS, `document.querySelector('.ic-sidebar [aria-label="设置"]').click()`)
  assert.deepEqual(nav, { position: 'static', icons: true, edges: 'none', wide: 0 })

  await load(1280, 800)
  const names = await still("[...document.querySelectorAll('.ic-board-pane > .ic-subtabs > .ic-tab-group > .ic-tab-btn')].map(el => [el.innerText.trim(), el.getAttribute('aria-label')])", byId('kanban-grid'))
  assert.deepEqual(names.slice(1), [['已归档', null], ['只读仓库', null]])
})
