// @tier render @area settings board quota
// #472 A phone's settings tabs, pause history, board toolbar, save bar and page ends, measured in a real browser with
// real taps. The desktop keeps its layout. Fixture data is fictional.
import assert from 'node:assert/strict'
import { openCoreDb } from '../src/core/db.mjs'
import { settleFrames } from './helpers/deterministic.mjs'
import { seedMobile } from './helpers/k472-mobile.mjs'
import { openPhonePage, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const skip = !findChromium() && '未找到 Chromium 或 Chrome'
const PHONES = [[390, 844, 'zh'], [375, 667, 'zh'], [320, 568, 'zh'], [320, 568, 'en']]
const byId = id => `document.querySelector('[data-testid="${id}"]')`
const at = id => `[data-testid="${id}"]`
const SCROLLER = "document.querySelector('.ic-main .ic-page-scroll')"
const TABS = "document.querySelector('.ic-settings-nav-bar')"
const INSTALL = `(() => {
  window.box = el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } }
  // Is the middle of the element its own, and not something on top of it?
  window.hit = el => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }
  window.words = el => { const r = document.createRange(); r.selectNodeContents(el); return box(r) }
})()`

const phoneTest = (name, seed, body) => renderTest('#472 ' + name, { skip, timeout: 110_000 }, signal => withPhonePage(signal, seed, async page => {
  const { evaluate, wait, size, go } = page
  const settle = async () => {
    await wait("document.getAnimations().every(a => a.playState !== 'running' || a.effect.getComputedTiming().iterations === Infinity)", 'settled')
    await settleFrames(evaluate, 4)
  }
  const load = async (width, height, locale = 'zh') => {
    await size(width, height)
    await go('&welcome=0&auth=1', locale)
    await evaluate(INSTALL)
  }
  const open = async id => { await openPhonePage(page, id); await settle() }
  const scrollTo = async top => {
    await evaluate(`${SCROLLER}.scrollTo({ top: ${top}, behavior: 'instant' })`)
    await settle()
    return evaluate(`${SCROLLER}.scrollTop`)
  }
  await body({ ...page, settle, load, open, scrollTo })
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

phoneTest('设置页：七个页签一行吸顶，滚动后仍在顶部，切换不回顶，高级与诊断进出自如，无大片空白', dir => {
  seedMobile(dir)
  const db = openCoreDb({ dataDir: dir })
  for (let i = 0; i < 12; i++) db.saveMemory({ scope: 'global', title: '校对约定 ' + (i + 1), content: '星表坐标统一用十进制度，保留四位小数。第 ' + (i + 1) + ' 条。', status: 'approved' })
  db.close()
}, async ({ evaluate, wait, tap, key, load, open, scrollTo, settle }) => {
  for (const [width, height, locale] of PHONES) {
    const where = `${width}×${height} ${locale}`
    await load(width, height, locale)
    await open('settings')
    const strip = await evaluate(STRIP)
    assert.deepEqual([strip.position, strip.items, strip.rows, strip.onScreen], ['sticky', 7, 1, true], `${where}: ${JSON.stringify(strip)}`)
    assert.ok(strip.low >= 40, `${where}: a tab is ${strip.low}px high`)
    assert.ok(strip.gap >= 8 && strip.gap <= 32, `${where}: ${strip.gap}px between the tabs and the content`)
    assert.doesNotMatch(strip.ground, /, 0\)$|transparent/, where + ': cards would show through the strip')

    // General can be shorter than 600px of travel with a narrow fallback font.
    // The twelve seeded records give us a real long page at every viewport.
    await tap(at('settings-tab-memory'))
    await wait("!!document.querySelector('.ic-memory-record')")
    await settle()
    const down = await scrollTo(600)
    assert.ok(down >= 600 - 1, `${where}: the page is long enough, got ${down}`)
    const stuck = await evaluate(STRIP)
    assert.ok(Math.abs(stuck.top) <= 1 && stuck.onScreen, `${where}: ${JSON.stringify(stuck)}`)
    for (const id of ['general', 'memory', 'security', 'agents', 'projects', 'notifications', 'general']) {
      const before = await evaluate(`${SCROLLER}.scrollTop`)
      await tap(at('settings-tab-' + id))
      await wait(`!!document.querySelector('[data-settings-panel="${id}"]')`)
      await settle()
      const now = await evaluate(`(() => {
        const s = ${SCROLLER}, tab = ${byId('settings-tab-' + id)}
        return { ...${STRIP}, scrollTop: s.scrollTop, max: s.scrollHeight - s.clientHeight, tab: box(tab), hit: hit(tab), selected: tab.getAttribute('aria-selected'), wide: s.scrollWidth - s.clientWidth }
      })()`)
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
    }

    // The focus ring of the first and the last tab is not cut off by the strip.
    await key('Tab', 9)
    for (const id of ['general', 'security', 'diagnostics']) {
      const ring = await evaluate(`(async () => {
        const el = ${byId('settings-tab-' + id)}, bar = ${TABS}
        el.focus()
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
        const css = getComputedStyle(el), out = Math.max(0, parseFloat(css.outlineOffset) + parseFloat(css.outlineWidth)), r = box(el), b = box(bar)
        return { visible: el.matches(':focus-visible') && css.outlineStyle, out, above: r.top - out - b.top, below: b.bottom - r.bottom - out, left: r.left - out, right: innerWidth - r.right - out }
      })()`)
      assert.equal(ring.visible, 'solid', `${where} ${id}`)
      assert.ok(Math.min(ring.above, ring.below, ring.left, ring.right) >= 0, `${where} ${id}: ${JSON.stringify(ring)}`)
    }

    // 高级与诊断 opens at its top, its sections stay at hand, and the way back leads to the same place.
    const from = await scrollTo(300)
    await tap(at('settings-tab-diagnostics'))
    await wait(`!!${byId('settings-adv-nav')}`)
    await settle()
    assert.equal(await evaluate(`${SCROLLER}.scrollTop`), 0, where)
    assert.ok(await evaluate(`hit(${byId('btn-settings-back-from-advanced')})`), where + ': the back button is on the first screen')
    const gap = await evaluate(`box(document.querySelector('[data-settings-panel]')).top - box(${byId('settings-adv-nav')}).bottom`)
    assert.ok(gap >= 0 && gap <= 32, `${where}: ${gap}px under the section links`)
    await scrollTo(600)
    const links = await evaluate(`(nav => ({ top: box(nav).top - box(${SCROLLER}).top, position: getComputedStyle(nav).position }))(${byId('settings-adv-nav')})`)
    assert.ok(links.position === 'sticky' && Math.abs(links.top) <= 1, `${where}: ${JSON.stringify(links)}`)
    await tap(at('adv-nav-overview'))
    await settle()
    await scrollTo(0)
    await tap(at('btn-settings-back-from-advanced'))
    await wait(`!!${TABS}`)
    await settle()
    assert.deepEqual(await evaluate(`[${SCROLLER}.scrollTop, document.querySelector('[data-settings-panel]').dataset.settingsPanel]`), [from, 'general'], where)
  }
})

phoneTest('设置页：项目名完整，徽章在下一行；改数字时保存条不遮输入行，键盘弹出后停在键盘上沿', dir => seedMobile(dir), async ({ send, evaluate, wait, tap, load, open, settle, scrollTo }) => {
  for (const [width, height, locale] of PHONES) {
    const where = `${width}×${height} ${locale}`
    await load(width, height, locale)
    await open('settings')
    await tap(at('settings-tab-projects'))
    await wait("document.querySelectorAll('.ic-project-row-name').length >= 3")
    await settle()
    const names = await evaluate(`[...document.querySelectorAll('.ic-project-row-name')].map(el => {
      const badge = el.parentElement.querySelector('.ic-badge')
      return { text: el.textContent, cut: el.scrollWidth - el.clientWidth, width: words(el).width, inside: words(el).right <= box(el.closest('.ic-page-scroll')).right, below: !badge || box(badge).top >= box(el).bottom - 1 }
    })`)
    for (const name of names) assert.ok(name.cut <= 0 && name.width > 20 && name.inside && name.below, `${where}: ${JSON.stringify(name)}`)

    // S-1 of the audit: no page is wider than the phone.
    for (const id of ['quota', 'settings', 'schedules', 'knowledge', 'agents']) {
      await open(id)
      const wide = await evaluate(`[...document.querySelectorAll('.ic-body *')].filter(el => el.offsetHeight && /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight && el.scrollWidth > el.clientWidth + 1).map(el => [el.className, el.scrollWidth, el.clientWidth])`)
      assert.deepEqual(wide, [], `${where} ${id}`)
    }
  }
  for (const [width, height, keyboard] of [[390, 844, 336], [375, 667, 260], [320, 568, 216]]) {
    await load(width, height)
    await open('settings')
    await tap(at('settings-tab-security'))
    await wait(`!!${byId('input-retention-days')}`)
    // The worst place for the row: the last line above the end of the page.
    await scrollTo(0)
    await evaluate(`(f => { f.scrollIntoView({ block: 'end', behavior: 'instant' }); f.focus({ preventScroll: true }) })(${byId('input-retention-days')})`)
    await send('Input.insertText', { text: '5' })
    await wait(`!!${byId('settings-savebar')}`)
    const facts = async () => {
      await settle()
      return evaluate(`(() => {
        const field = ${byId('input-retention-days')}, bar = ${byId('settings-savebar')}
        return { field: box(field), row: box(field.closest('.ic-set-row') || field), bar: box(bar), hit: hit(field), save: hit(${byId('btn-save-settings')}), strip: box(${TABS}).bottom, tabs: box(document.querySelector('.ic-tabbar')).top, focused: document.activeElement === field }
      })()`)
    }
    const check = (now, floor, what) => {
      const facts = `${width} ${what}: ${JSON.stringify(now)}`
      assert.ok(now.focused && now.hit && now.save, facts)
      assert.ok(now.field.bottom <= now.bar.top && now.field.top >= now.strip, facts)
      assert.ok(now.bar.bottom <= floor && floor - now.bar.bottom <= 32, facts)
    }
    const shut = await facts()
    check(shut, shut.tabs, 'without a keyboard')
    await evaluate(`(vv => {
      window.writes = 0
      new MutationObserver(list => { window.writes += list.length }).observe(${SCROLLER}, { attributes: true, attributeFilter: ['style'] })
      Object.defineProperty(vv, 'height', { configurable: true, get: () => innerHeight - ${keyboard} })
      vv.dispatchEvent(new Event('resize'))
    })(visualViewport)`)
    check(await facts(), height - keyboard, 'with a keyboard')
    // The same height again writes nothing.
    await evaluate("for (let i = 0; i < 5; i++) visualViewport.dispatchEvent(new Event(i % 2 ? 'scroll' : 'resize'))")
    await settle()
    assert.equal(await evaluate('writes'), 1, 'one write for one keyboard')
    await evaluate("delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize'))")
    const back = await facts()
    check(back, back.tabs, 'after the keyboard')
    // Undo takes the bar away, and with it the room it needed.
    await evaluate(`${byId('settings-savebar')}.querySelector('button').click()`)
    await wait(`!${byId('settings-savebar')}`)
    assert.equal(await evaluate(`${SCROLLER}.style.getPropertyValue('--keyboard-lift')`), '')
  }
})

// ── Quota ────────────────────────────────────────────────────────────────────────────────────────────────────────
phoneTest('额度页：暂停历史是整齐的卡片，长原因可展开，复选框与文字同一行，热力图可点', dir => seedMobile(dir), async ({ evaluate, wait, send, tap, load, open, settle }) => {
  for (const [width, height, locale] of PHONES) {
    const where = `${width}×${height} ${locale}`
    await load(width, height, locale)
    await open('quota')
    await wait(`!!${byId('quota-gate-history')}`)
    await evaluate(`${byId('quota-gate-history')}.scrollIntoView({ block: 'center', behavior: 'instant' })`)
    await settle()
    const list = await evaluate(`(list => ({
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
    }))(${byId('quota-gate-history')})`)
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
    await wait(`document.querySelector('${reason}').ariaExpanded === 'true'`)
    const whole = await evaluate(`(el => ({ height: box(el).height, cut: el.firstElementChild.scrollHeight - el.firstElementChild.clientHeight, wide: el.scrollWidth - el.clientWidth, text: el.textContent }))(document.querySelector('${reason}'))`)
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
    await evaluate(`${byId('token-heatmap')}.scrollIntoView({ block: 'center', behavior: 'instant' })`)
    await settle()
    const heat = await evaluate(`(() => {
      const strip = document.querySelector('.ic-usage-heat-scroll'), cells = [...strip.querySelectorAll('.ic-usage-heat-cell')], c = cells[30], r = box(c)
      return { hint: document.querySelector('.ic-usage-heat-readout').textContent, more: strip.scrollWidth > strip.clientWidth, faded: strip.classList.contains('has-more'), x: r.right + 1, y: r.top + r.height / 2, own: document.elementFromPoint(r.right + 1, r.top + r.height / 2)?.className || '' }
    })()`)
    assert.equal(heat.hint, locale === 'zh' ? '点格子查看该小时用量' : 'Tap a cell to see hourly usage', where)
    assert.equal(heat.faded, heat.more, where)
    assert.match(heat.own, /ic-usage-heat-cell/, `${where}: ${JSON.stringify(heat)}`)
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: heat.x, y: heat.y, button: 'left', clickCount: 1 })
    await wait("/\\d\\d:00 · /.test(document.querySelector('.ic-usage-heat-readout').textContent)")
    await evaluate("(s => { s.scrollLeft = s.scrollWidth })(document.querySelector('.ic-usage-heat-scroll'))")
    await wait("!document.querySelector('.ic-usage-heat-scroll').classList.contains('has-more')")
  }
})

phoneTest('额度页：「查看额度」直达暂停卡，用户一动手就不再跟随，暂停行可以直接「继续」', dir => seedMobile(dir, { paused: true }), async ({ evaluate, wait, send, tap, load, open, settle }) => {
  for (const [width, height, locale] of [[390, 844, 'zh'], [320, 568, 'en']]) {
    const where = `${width} ${locale}`
    await load(width, height, locale)
    await open('board')
    await wait(`!!${byId('quota-pause-settings')}`)
    await tap(at('quota-pause-settings'))
    await wait(`!!${byId('quota-gate-history')}`)
    await wait(`(top => top >= 0 && top <= 24)(box(${byId('quota-gate-card')}).top - box(${SCROLLER}).top)`, where + ': the gate is at the top of the page')
    await settle()

    // A wheel or a finger takes over: the page may change its height and stays where the user put it.
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: width / 2, y: height / 2, deltaX: 0, deltaY: -400 })
    await wait(`box(${byId('quota-gate-card')}).top - box(${SCROLLER}).top > 100`, where + ': scrolled by hand')
    await settle()
    const mine = await evaluate(`${SCROLLER}.scrollTop`)
    await evaluate(`${SCROLLER}.firstElementChild.style.paddingBottom = '90px'`)
    await settle()
    assert.equal(await evaluate(`${SCROLLER}.scrollTop`), mine, where)

    // Coming back through the tab bar starts at the top again.
    await open('board')
    await open('quota')
    await wait(`!!${byId('quota-gate-history')}`)
    await settle()
    assert.equal(await evaluate(`${SCROLLER}.scrollTop`), 0, where)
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
  await open('board')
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

phoneTest('看板工具行：一行放得下，短名带全称，筛选、范围、归档、仓库和新建都点得到，额度条可以滑到最后一枚', dir => seedMobile(dir), async ({ evaluate, wait, tap, key, load, open, settle }) => {
  for (const [width, height, locale] of [...PHONES, [360, 740, 'en'], [390, 844, 'en'], [430, 932, 'en']]) {
    const where = `${width}×${height} ${locale}`
    await load(width, height, locale)
    await open('board')
    await wait(`!!${byId('kanban-grid')}`)
    const check = async what => {
      const bar = await evaluate(TOOLBAR), facts = `${where} ${what}: ${JSON.stringify(bar)}`
      assert.ok(bar.off <= 2 && bar.rows <= 2 && bar.height <= 56, facts)
      assert.ok(bar.wide <= 0 && bar.right >= -0.5 && bar.screen >= 0 && bar.clear >= 0, facts)
      assert.deepEqual([bar.blocked, bar.broken], [[], []], facts)
      return bar
    }
    const { names } = await check('board')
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
    await wait(`!${byId('board-filter-pop')}`)
    await settle()
    await check('filtered')
    const badge = await evaluate(`(b => ({ ...box(b), size: parseFloat(getComputedStyle(b).fontSize), whole: box(b).top >= box(b.closest('.ic-subtabs')).top && box(b).right <= box(b.closest('button')).right, hit: ${byId('btn-board-filter')}.contains(document.elementFromPoint(box(b).left + box(b).width / 2, box(b).top + box(b).height / 2)) }))(${byId('board-filter-count')})`)
    assert.ok(badge.size >= 12 && badge.whole && badge.hit && badge.right <= width, `${where}: ${JSON.stringify(badge)}`)

    for (const [i, shown] of [[2, 'archived'], [3, 'repo'], [1, 'board']]) {
      const sel = `.ic-board-pane > .ic-subtabs > .ic-tab-group > .ic-tab-btn:nth-of-type(${i})`
      await tap(sel)
      await wait(`document.querySelector(${JSON.stringify(sel)}).classList.contains('active')`)
      if (shown === 'board') await key('Escape')
      await settle()
      await check(shown)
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
phoneTest('每个页面滚到底，最后一行都完整露在标签栏之上，带全面屏安全区时也一样', dir => {
  seedMobile(dir)
  // Keep a real last row near the tab bar even with the phone's filter panel folded.
  const db = openCoreDb({ dataDir: dir })
  try {
    for (let i = 1; i <= 10; i++) db.saveMemory({ scope: 'global', title: '观测笔记 ' + i, content: '观测计划 ' + i, status: 'approved' })
  } finally { db.close() }
}, async ({ send, evaluate, wait, tap, go, load, open, settle }) => {
  // Scrolls everything under `root` to its end, then names what is not wholly above the tab bar or is covered.
  const ends = root => evaluate(`(root => {
    for (let i = 0; i < 2; i++) for (const el of root.querySelectorAll('*')) if (el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY) && !el.matches('textarea')) el.scrollTop = 1e7
    const bar = document.querySelector('.ic-tabbar'), onTop = bar && bar.contains(document.elementFromPoint(innerWidth / 2, box(bar).top + 10))
    const floor = onTop ? box(bar).top : innerHeight
    const rows = [...root.querySelectorAll('*')].filter(el => ([...el.childNodes].some(n => n.nodeType === 3 && n.data.trim()) || el.matches('button, input, select, textarea, a[href]'))
      && el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && el.getClientRects().length && !el.closest('.ic-sr-only'))
      .map(el => ({ el, r: box(el) })).filter(({ r }) => r.width > 1 && r.height > 1 && r.left >= 0 && r.right <= innerWidth && r.bottom > floor - 160)
    const last = rows.sort((a, b) => b.r.bottom - a.r.bottom)[0]
    return { floor, room: floor - last.r.bottom, rows: rows.length, text: (last.el.textContent || last.el.className).trim().slice(0, 30), hit: hit(last.el) }
  })(${root})`)
  const check = (end, what) => assert.ok(end.rows > 0 && end.room >= 8 && end.hit, `${what}: ${JSON.stringify(end)}`)
  for (const inset of [0, 34]) {
    await send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: inset } })
    for (const [width, height] of inset ? [[390, 844]] : [[390, 844], [375, 667], [320, 568]]) {
      await load(width, height)
      if (inset) assert.equal(await evaluate("parseFloat(getComputedStyle(document.querySelector('.ic-tabbar')).paddingBottom)") >= inset, true, 'the tab bar makes room for the home indicator')
      for (const id of ['topics', 'board', 'agents', 'quota', 'schedules', 'knowledge', 'settings']) {
        await open(id)
        if (id === 'board') await tap(at('lane-switch-done'))
        if (id === 'knowledge') await wait("document.querySelectorAll('.ic-kb-item').length > 10")
        if (id === 'quota') await wait(`!!${byId('quota-gate-history')}`)
        // A short page has nothing near the bar; every other page must end above it.
        const long = await evaluate("[...document.querySelectorAll('.ic-main *')].some(el => el.scrollHeight > el.clientHeight + 160 && /auto|scroll/.test(getComputedStyle(el).overflowY))")
        if (long) check(await ends("document.querySelector('.ic-body')"), `${width} ${inset} ${id}`)
        else assert.ok(!['settings', 'knowledge', 'board'].includes(id), id + ' must be a long page')
      }
      for (const id of ['memory', 'security', 'notifications', 'agents']) {
        await evaluate(`${byId('settings-tab-' + id)}.click()`)
        await settle()
        if (await evaluate(`(s => s.scrollHeight - s.clientHeight > 40)(${SCROLLER})`)) check(await ends("document.querySelector('.ic-body')"), `${width} ${inset} settings ${id}`)
      }
      await tap(at('mobile-tab-more'))
      await wait(`!!${byId('more-sheet')}`)
      await settle()
      check(await ends(byId('more-sheet')), `${width} ${inset} more`)
      await go('&welcome=0&topic=tp-atlas')
      await evaluate(INSTALL)
      await settle()
      check(await ends("document.querySelector('.ic-body')"), `${width} ${inset} chat`)
      await evaluate(`${byId('approval-inbox-btn')}?.click()`)
      await wait(`!!${byId('card-deck-stage')}`)
      await settle()
      const desk = await evaluate(`box(${byId('card-deck-stage')})`)
      assert.ok(desk.bottom <= height && desk.top >= 0, `${width} ${inset} desk: ${JSON.stringify(desk)}`)
    }
  }
})

// ── Desktop ──────────────────────────────────────────────────────────────────────────────────────────────────────
phoneTest('桌面 1280 不变：额度历史仍是表格，设置页签与看板工具行保持全称，没有手机上的新按钮', dir => seedMobile(dir, { paused: true }), async ({ evaluate, wait, load, settle }) => {
  await load(1280, 800)
  await evaluate(`document.querySelector('.ic-sidebar [aria-label="额度与用量"]').click()`)
  await wait(`!!${byId('quota-gate-history')}`)
  await settle()
  assert.deepEqual(await evaluate(`({
    tag: ${byId('quota-gate-history')}.tagName, columns: ${byId('quota-gate-history')}.querySelectorAll('th').length, cards: document.querySelectorAll('[data-testid=quota-pause-item]').length,
    resume: document.querySelectorAll('[data-testid=quota-gate-resume]').length, hint: document.querySelector('.ic-usage-heat-readout').textContent,
    opts: (css => [css.columnGap, css.marginTop, css.marginBottom, css.flexWrap])(getComputedStyle([...${byId('quota-gate-card')}.children].find(el => el.querySelector('input[type=checkbox]')))),
    refresh: ${byId('quota-refresh-all')}.innerText.trim(),
  })`), { tag: 'TABLE', columns: 4, cards: 0, resume: 0, hint: '悬停格子查看该小时用量', opts: ['16px', '8px', '8px', 'wrap'], refresh: '全部刷新' })

  await evaluate(`document.querySelector('.ic-sidebar [aria-label="设置"]').click()`)
  await wait(`!!${TABS}`)
  await settle()
  const nav = await evaluate(`(() => {
    const bar = ${TABS}, tabs = [...bar.querySelectorAll('[data-testid^="settings-tab-"]')]
    return { position: getComputedStyle(bar).position, icons: tabs.every(t => box(t.querySelector('svg')).width > 0), edges: getComputedStyle(bar, '::before').content, wide: bar.scrollWidth - bar.clientWidth }
  })()`)
  assert.deepEqual(nav, { position: 'static', icons: true, edges: 'none', wide: 0 })

  await load(1280, 800)
  await wait(`!!${byId('kanban-grid')}`)
  const names = await evaluate("[...document.querySelectorAll('.ic-board-pane > .ic-subtabs > .ic-tab-group > .ic-tab-btn')].map(el => [el.innerText.trim(), el.getAttribute('aria-label')])")
  assert.deepEqual(names.slice(1), [['已归档', null], ['只读仓库', null]])
})
