// @tier render @area shell cards todos topics knowledge quota schedules
import assert from 'node:assert/strict'
import { id, seedChat, seedMidnight, seedPolish, setup, shown } from './helpers/k480-polish.mjs'
import { withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const screens = [[320, 568], [375, 667], [390, 844]]
const q = JSON.stringify
function check(name, body, seed = seedPolish) {
  renderTest('#480 ' + name, { skip: !findChromium() && '未找到 Chromium 或 Chrome' }, signal =>
    withPhonePage(signal, seed, async page => {
      const tools = await setup(page)
      for (const [width, height] of screens) {
        await page.size(width, height)
        for (const scale of [false, true]) {
          const at = width + (scale ? ' × 130%' : ' × 100%')
          await body(tools, { scale, at, width })
          assert.deepEqual(await page.evaluate('pageErrors'), [], at)
        }
      }
    }))
}

// What is on one screen is read together, see window.targets in k480-polish.mjs.
async function targets({ evaluate }, selector, at) {
  const found = await evaluate(`targets(${q(selector)})`)
  found.forEach((result, index) => assert.ok(result.ok, at + ' ' + selector + ' ' + index + ' ' + q(result)))
}

check('操作名、四个项目来源、颜色、任务类型与返回提示', async (page, opt) => {
  const { open, look, evaluate, wait, tap, send } = page
  const { at } = opt
  await open('palette', opt)
  assert.ok(await look('.ic-cmd-item', `!one('.ic-cmd-foot').offsetHeight && !one('.ic-cmd-body').innerText.includes('⌘') &&
    all('.ic-cmd-item .ic-nav-item-label').some(el => el.textContent === '新建项目' && hit(el)) &&
    all('.ic-cmd-item .ic-nav-item-label').every(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth)`), at)
  await open('projects', opt)
  await targets(page, '#sidebar-projects a.ic-project-gh-badge', at)
  await open('project', opt)
  assert.ok(await look(id('source-local'), `(() => {
    const tabs = all('.ic-project-sources [role=tab]')
    return tabs.length === 4 && new Set(tabs.map(el => box(el).top)).size === 2 &&
      tabs.every(el => hit(el) && box(el).bottom <= innerHeight && el.scrollWidth <= el.clientWidth)
  })()`), at)
  await targets(page, '.ic-swatch-btn', at)
  const locale = opt.scale ? 'en' : 'zh'
  await open('new-todo', { ...opt, locale, dark: opt.scale })
  await look('#ic-card-kind')
  const widths = await evaluate(`(() => {
    const sel = one('#ic-card-kind'), ctx = document.createElement('canvas').getContext('2d'), css = getComputedStyle(sel)
    ctx.font = css.font
    return Array.from(sel.options, option => {
      sel.value = option.value
      sel.dispatchEvent(new Event('change', { bubbles: true }))
      return { name: option.text, fits: ctx.measureText(option.text).width + parseFloat(css.paddingLeft) + parseFloat(css.paddingRight) + 20 <= sel.clientWidth }
    })
  })()`)
  assert.ok(widths.length === 4 && widths.every(w => w.fits), at + q(widths))
  await wait("one('#ic-card-kind-hint')?.textContent.includes(" + q(opt.scale ? 'approval' : '人工') + ")")
  await tap('#ic-card-spec')
  await send('Input.insertText', { text: 'demo' })
  await evaluate('history.back()')
  const message = await look('.ic-toast', `({ text: one('.ic-toast').innerText, clear: box(one('.ic-toast')).top >= box(one('.ic-modal-head')).bottom && hit(one('.ic-modal-head button')) })`)
  assert.ok(message.clear && !message.text.includes('Esc') && message.text.includes(opt.scale ? 'Back' : '再按一次返回'), at + q(message))
})

check('横滑到末端去渐隐，缩放后灯箱关闭键仍在右上角', async (page, opt) => {
  const { open, still, look, wait, evaluate, tap } = page
  await open('chat', { ...opt, dark: opt.scale })
  const wide = ".ic-msg:has(.ic-md-table-wrap) :is(.ic-md-table-wrap, .ic-md-codeblock-pre)"
  const items = 'all(' + q(wide) + ')'
  // The messages come in after the page itself, and put both boxes back to their start.
  const widths = await still(`${items}.map(el => [el.clientWidth, el.scrollWidth])`, `${items}.length === 2`)
  assert.ok(widths.every(([view, content]) => view > 0 && content > view + 1), `${opt.at}: table and code must scroll ${q(widths)}`)
  await wait(`${items}.length === 2 && ${items}.every(el => getComputedStyle(el).maskImage !== 'none')`)
  await evaluate(`${items}.forEach(el => { el.scrollLeft = el.scrollWidth })`)
  await wait(`${items}.every(el => el.scrollLeft > 0 && getComputedStyle(el).maskImage === 'none')`)
  await evaluate(`${items}.forEach(el => { el.scrollLeft = 0 })`)
  await wait(`${items}.every(el => el.hasAttribute('data-more-right'))`)
  await tap('[data-testid=md-file-link][data-file-kind=image]')
  await tap('.ic-lightbox-zoom + button')
  assert.ok(await still(`(() => {
    const close = one('.ic-lightbox-close'), r = box(close), bar = box(one('.ic-lightbox-bar'))
    return hit(close) && r.top >= 0 && r.top - bar.top <= 12 && bar.right - r.right <= 12 &&
      all('.ic-lightbox-bar .ic-btn').every(hit) && box(one('.ic-lightbox-bar .primary')).width >= 90
  })()`, "one('.ic-lightbox-zoom')?.textContent === '125%'"), opt.at)
  await tap('.ic-lightbox-close')
  await wait("!one('.ic-lightbox-frame')")
  await open('brief', opt)
  await look(id('brief-summary-row'))
  if (await evaluate("one('.ic-brief-head').ariaExpanded === 'false'")) await tap(id('brief-summary-row'))
  await targets(page, '.ic-brief-more', opt.at)
}, seedChat)

check('团队只展开基本信息、模型行、依赖卡与差异', async (page, opt) => {
  const { open, look, ready, press, tap, evaluate } = page
  await open('agents', opt)
  await press('agent-list-item-agent-builder')
  assert.ok(await look('#ic-agent-name', `!one('.ic-phone-head-context') && all('.ic-agent-detail-body > details[open]').length === 1 &&
    one('[data-testid=model-line-0]').checkVisibility() && !one('[data-testid=model-line-1]').checkVisibility()`), opt.at)
  await targets(page, '.ic-chain-card.is-primary .ic-chain-clear-cd', opt.at)
  await targets(page, '.ic-chain-card.is-primary .ic-combobox-btn', opt.at)
  // A wider pair of buttons must not cost any of the model text's original width.
  const textWidth = await evaluate(`(() => {
    const input = one('.ic-chain-card.is-primary .ic-combobox-input'), css = getComputedStyle(input)
    return input.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)
  })()`)
  assert.ok(textWidth >= opt.width - 152, opt.at + ' model text width ' + textWidth)
  await press('agent-fallback-toggle')
  await ready(id('model-line-1'))
  await open('drawer', opt)
  await targets(page, 'button.ic-drawer-dependency-chip', opt.at)
  await tap('.ic-drawer .ic-subtabs button:nth-child(3)')
  const diff = await look('.ic-diff-rows', `({ top: box(one('.ic-diff-rows')).top,
    lines: all('.ic-diff-rows .ic-diff-code').filter(el => box(el).top >= 0 && box(el).bottom <= innerHeight && hit(el)).length,
    compact: one('.ic-drawer-flow > button').ariaExpanded })`)
  assert.ok(diff.compact === 'false' && diff.lines >= 3, opt.at + q(diff))
  await tap('.ic-drawer-flow > button')
  await ready(id('btn-drawer-more'))
  await press('drawer-tab-run')
  await ready('.ic-drawer-flow > button[aria-expanded=false]')
  await tap('.ic-drawer .ic-subtabs button:first-child')
  await ready(id('btn-drawer-more'))
})

check('定时摘要和编辑、许愿台的单行操作与安全区', async (page, opt) => {
  const { open, look, still, ready, press, evaluate, tap } = page
  await open('schedules', opt)
  const summary = await look(id('schedule-row-sch-week'), `(() => {
    const row = one('.ic-sched-rules tbody tr'), actions = [...row.querySelectorAll('.ic-sched-actions button')]
    return { text: row.innerText, height: box(row).height, fits: row.scrollWidth <= row.clientWidth,
      actions: actions.length === 3 && actions.every(hit) && new Set(actions.map(el => box(el).top)).size === 1 }
  })()`)
  assert.ok(summary.actions && summary.fits && summary.height < 200 && summary.text.includes('已发送') && !summary.text.includes('sent'), opt.at + q(summary))
  await tap('.ic-sched-rules .ic-sched-target')
  assert.ok(await look('.ic-sched-note', `one('.ic-sched-rules tbody tr').innerText.includes('已发送') &&
    getComputedStyle(one('.ic-sched-target-name')).webkitLineClamp === '2'`), opt.at)
  await press('btn-edit-schedule-sch-week')
  assert.equal(await look('.ic-sched-presets summary', "one('[data-testid=schedule-presets]').checkVisibility()"), false)
  await tap('.ic-sched-presets summary')
  await targets(page, '.ic-preset-row .ic-chip-btn', opt.at)
  await open('plan', { ...opt, locale: opt.scale ? 'en' : 'zh' })
  await ready(id('deck-btn-decline'))
  assert.ok(await still(`(() => {
    const buttons = all('.ic-deck-actions-secondary button')
    return buttons.length === 4 && buttons.every(el => hit(el) && el.scrollHeight <= el.clientHeight &&
      el.scrollWidth <= el.clientWidth) && new Set(buttons.map(el => box(el).top)).size === 1
  })()`, "box(one('.ic-deck-tabs')).top >= 47", "one('.ic-deck-stage').style.setProperty('--deck-safe-top','47px')"), opt.at)
  await press('deck-btn-decline')
  assert.ok(await look(id('deck-decline-reason-input'), `(() => {
    const el = one('[data-testid=deck-decline-reason-input]'), ctx = document.createElement('canvas').getContext('2d')
    ctx.font = getComputedStyle(el).font
    return el.clientWidth >= ctx.measureText(el.placeholder).width + 24
  })()`), opt.at)
  await press('deck-btn-decline-cancel')
  await press('deck-thread-toggle')
  await targets(page, '.ic-deck-thread-head:first-child .ic-deck-tab-btn', opt.at)
  await open('decision', opt)
  assert.ok(await look(id('deck-btn-decline'), `(() => {
    const buttons = all('.ic-deck-actions-secondary button')
    return buttons.length === 3 && buttons.every(hit) && new Set(buttons.map(el => box(el).top)).size === 1
  })()`), opt.at)
  await open('long', opt)
  await targets(page, id('deck-body-toggle'), opt.at)
})

check('全局页页头、GitHub 链接、引擎说明和真实通过数', async (page, opt) => {
  const { open, look, still, press, evaluate } = page
  for (const view of ['agents', 'quota', 'schedules', 'settings']) {
    await open(view, opt)
    assert.ok(await look('[data-view-panel="' + view + '"]', "!one('.ic-phone-head-context') && hit(one('.ic-phone-head button'))"), view + opt.at)
  }
  await press('settings-tab-projects')
  await targets(page, '.ic-project-row-title a.ic-project-gh-badge', opt.at)
  await press('settings-tab-agents')
  assert.ok(await look('.ic-engine-toolbar-actions', `(() => {
    const bar = one('.ic-engine-toolbar-actions'), head = bar.closest('header'), text = head.querySelector('p')
    return box(text).width >= 0.8 * box(head).width && box(bar).top >= box(text).bottom && box(bar).right <= innerWidth
  })()`), opt.at)
  const n = opt.scale ? 1 : screens.findIndex(([width]) => width === opt.width)
  await evaluate('window.warnings = ' + n)
  await press('settings-tab-diagnostics')
  assert.ok(await still("one('.ic-diag-doctor-count').innerText.startsWith('" + (5 - n) + "/5')",
    shown(id('doctor-summary')) + " && one('[data-testid=diag-doctor-card] .ic-badge')?.innerText === " + q(n ? n + ' 项提醒' : '全部通过')), opt.at)
})

renderTest('#480 最窄屏幕也完整显示暂停摘要与恢复时间', {
  skip: !findChromium() && '未找到 Chromium 或 Chrome',
}, signal => withPhonePage(signal, seedMidnight, async page => {
  const { size, go, look } = await setup(page)
  await size(320, 568)
  await go('&welcome=0')
  const summary = await look('.ic-quota-pause-toggle', `(() => {
    const el = one('.ic-quota-pause-toggle')
    return { text: el.innerText, fits: all('.ic-quota-pause-toggle span').every(s => s.scrollWidth <= s.clientWidth),
      numeric: getComputedStyle(el).fontVariantNumeric, height: box(el).height }
  })()`)
  assert.ok(summary.text.includes('00:00') && summary.fits && summary.numeric === 'tabular-nums' &&
    summary.height >= 40 && summary.height <= 44, q(summary))
}))
