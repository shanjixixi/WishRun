// @tier render @area shell cards topics board quota knowledge schedules
// Real app, local fixture data. Simulate the soft keyboard, GitHub availability and engine events.
import assert from 'node:assert/strict'
import { openCoreDb } from '../src/core/db.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { startRuns } from './helpers/k459-askfirst.mjs'
import { openView, seedFonts } from './helpers/k460-font-scale.mjs'
import { seedMobile } from './helpers/k472-mobile.mjs'
import { withLiveRun } from './helpers/live-run-page.mjs'
import { openPhonePage, shows, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const options = { skip: !findChromium() && '未找到 Chromium 或 Chrome' }
const phones = [[390, 844, 508], [375, 667, 407], [320, 568, 352]]
const id = name => `[data-testid="${name}"]`
const q = JSON.stringify
function seed(dataDir) {
  seedFonts(dataDir)
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ quotaAutoRefreshMin: 0 })
    db.saveQuotaProvider({ id: 'demo', provider: 'kimi', label: '观测站', enabled: false })
    db.saveMemory({ scope: 'global', title: '夜间观测默认使用深色背景', content: '保护暗适应。', status: 'approved' })
  } finally {
    db.close()
  }
}
const check = (name, body, fill = seed) => renderTest('#479 ' + name, options,
  signal => withPhonePage(signal, fill, body))

function geometry() {
  window.one = s => document.querySelector(s)
  window.box = el => {
    const { top, left, right, bottom, width, height } = el.getBoundingClientRect()
    const hit = dy => el.contains(document.elementFromPoint(left + width / 2, top + height / 2 + dy))
    return { top, left, right, bottom, width, height, hit: hit(0) }
  }
  window.keyboard = (height, offsetTop = 0) => {
    for (const [key, value] of Object.entries({ height, offsetTop })) {
      if (height) Object.defineProperty(visualViewport, key, { configurable: true, value })
      else delete visualViewport[key]
    }
    for (const type of ['resize', 'scroll']) visualViewport.dispatchEvent(new Event(type))
  }
}
const observe = async ({ evaluate }) => {
  await evaluate(`(${geometry})()`)
  await evaluate('document.fonts.ready.then(() => true)')
  await settleFrames(evaluate)
}

const forms = [
  ['task', 'new-todo', '', '#ic-card-spec'],
  ['project', 'projects', 'sidebar-new-btn', id('project-name-input')],
  ['schedule', 'schedules', 'btn-new-schedule', id('schedule-modal') + ' input[placeholder]:not(.ic-mono)'],
  ['memory', 'knowledge', 'kb-btn-add-memory', id('kb-memory-modal') + ' textarea'],
  ['quota', 'quota', 'quota-provider-edit-demo', id('quota-form-label')],
  ['desk', '', 'deck-opt-size-s', id('deck-note-input')],
]

// Deliver the GitHub failure only after the user has moved on to the project name.
// Never query the machine's own gh account or race its response against a tap.
function holdRepoList() {
  const request = window.fetch
  window.fetch = (url, options) => {
    if (url !== '/api/rpc/list-github-repos') return request(url, options)
    return new Promise(resolve => {
      window.failRepoList = () => resolve(Response.json({ ok: true, result: { ok: false, code: 'GH_NOT_LOGGED_IN' } }))
    })
  }
}

check('六处键盘避让、上下边界命中、焦点与收键盘还原', async page => {
  const { size, go, wait, tap, evaluate } = page
  const failures = []
  for (const [width, height, left] of [...phones, [390, 664, 328]]) {
    await size(width, height)
    for (const [name, view, trigger, field] of forms) {
      await go('&welcome=0' + (view ? '' : '&topic=tp-atlas&card=card-tiles'))
      if (view) await openPhonePage(page, view)
      if (name === 'project') await evaluate(`(${holdRepoList})()`)
      if (trigger) await tap(id(trigger))
      if (name === 'project') await tap(id('new-menu-project'))
      await observe(page)
      await wait(`!!one(${q(field)})`)
      const button = view ? '.ic-modal-foot .primary' : id('deck-btn-submit')
      const read = `(() => {
        const input = one(${q(field)}), save = one('${button}'), panel = input.closest('.ic-modal, .ic-deck-stage')
        const area = input.closest('.ic-modal-body, .ic-deck-card')
        const r = box(input), x = r.left + r.width / 2
        return { field: r, button: box(save), panel: box(panel), area: box(area), focused: document.activeElement === input,
          edges: [r.top + 2, r.bottom - 2].every(y => input.contains(document.elementFromPoint(x, y))),
          scroll: [scrollY, one('.ic-main')?.scrollTop, one('.ic-page-scroll')?.scrollTop] }
      })()`
      await tap(field)
      await wait(`one(${q(field)}) === document.activeElement`)
      await waitCssSettled(evaluate, button)
      const rest = await evaluate(read)
      for (const [h, y] of [[left, 0], [left - 36, 24]]) {
        await evaluate(`keyboard(${h}, ${y})`)
        if (name === 'project' && y === 0) {
          await wait('!!window.failRepoList')
          await evaluate('failRepoList()')
          await wait(shows('gh-fallback'))
        }
        await waitCssSettled(evaluate, button)
        const state = await evaluate(read)
        const inside = b => b.hit && b.width > 0 && b.height > 0 && b.top >= y - 1 && b.bottom <= h + y + 1 && b.left >= 0 && b.right <= width
        if (!(inside(state.button) && inside(state.field) && state.focused && state.edges && state.panel.top >= y - 1
          && state.panel.bottom <= h + y + 1)) failures.push({ name, width, h, y, state })
        assert.deepEqual(state.scroll, rest.scroll, '底层页面不滚动')
        assert.equal(await evaluate(`(() => {
          const observer = new MutationObserver(() => {})
          observer.observe(one(${q(field)}).closest('.ic-backdrop'), { attributes: true })
          keyboard(${h}, ${y})
          const n = observer.takeRecords().length
          observer.disconnect()
          return n
        })()`), 0, '视口不变时不重写遮罩位置')
      }
      await evaluate('keyboard(0)')
      await waitCssSettled(evaluate, button)
      const restored = await evaluate(read)
      for (const edge of ['top', 'bottom']) assert.equal(restored.panel[edge], rest.panel[edge], name + ' ' + edge)
      assert.deepEqual(await evaluate('pageErrors'), [])
    }
  }
  await size(1280, 900)
  await openView(page, 'form')
  await observe(page)
  await waitCssSettled(evaluate, '.ic-modal')
  const desktop = "box(one('.ic-modal'))"
  const centered = await evaluate(desktop)
  await evaluate('keyboard(508, 24)')
  await waitCssSettled(evaluate, '.ic-modal')
  assert.deepEqual(await evaluate(desktop), centered, '桌面弹窗位置和尺寸不变')
  assert.equal(failures.length, 0, q(failures))
})

check('手机消息始终在页头及暂停条下面，连发只留最新一条，查看进入最新话题', async page => {
  const { dataDir, size, send, evaluate, tap, wait } = page
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `{
    const set = window.setTimeout
    window.setTimeout = (f, ms, ...args) => ms === 4200 ? 0 : set(f, ms, ...args)
  }` })
  const db = openCoreDb({ dataDir })
  const failures = []
  try {
    let n = 0
    for (const [width, height] of [phones[0], phones[2]]) {
      await size(width, height)
      for (const view of ['topics', 'chat', 'board']) {
        await openView(page, view)
        await observe(page)
        await wait(shows('approval-inbox-btn'))
        const header = view === 'chat' ? '.ic-chat-header' : '.ic-topbar'
        const heads = `[...document.querySelectorAll('${header}, .ic-quota-pause, .ic-quota-strip, .ic-board-pane > .ic-subtabs, .ic-lane-switch')].filter(el => el.offsetHeight)`
        const end = `Math.max(...${heads}.map(el => box(el).bottom))`
        const before = await evaluate(end)
        const live = '.ic-toast:not([inert])'
        for (const topicId of ['tp-old-0', 'tp-old-1', 'tp-old-2']) {
          const error = '未能连接观测站 ' + ++n
          const msg = db.appendTopicMessage(topicId, { role: 'system', content: error, meta: { kind: 'run_failed', error } })
          db.setTopicLastError(topicId, { error, messageId: msg.id, runId: 'run-' + n, at: msg.createdAt })
          await evaluate("window.dispatchEvent(new Event('online'))")
          await wait(`[...document.querySelectorAll('${live}')].some(el => el.textContent.includes('${error}'))`, error)
        }
        await waitCssSettled(evaluate, live)
        const seen = await evaluate(`(() => {
          const buttons = [...one('${header}').querySelectorAll('button')].filter(el => el.offsetHeight)
          return { end: ${end}, count: document.querySelectorAll('${live}').length, toast: box(one('${live}')),
            total: buttons.length, blocked: buttons.filter(el => !box(el).hit).map(el => el.dataset.testid) }
        })()`)
        if (seen.count !== 1 || seen.end !== before || seen.toast.top < seen.end || seen.total < 2 || seen.blocked.length) {
          failures.push({ width, view, seen })
          continue
        }
        await tap(live + ' .ic-toast-open')
        await wait(`${shows('chat-back')} && new URL(location.href).searchParams.get('topic') === 'tp-old-2'`)
      }
    }
  } finally { db.close() }
  assert.deepEqual(failures, [])
}, dir => seedMobile(dir, { paused: true }))

check('看板工具行与泳道切换各一行，切执行中能直接看第一张卡', async page => {
  const { size, tap, evaluate, dataDir, wait } = page
  startRuns(dataDir)
  for (const [width, height] of [...phones, [1280, 900]]) {
    await size(width, height)
    await openView(page, 'board')
    await observe(page)
    const layout = await evaluate(`(() => {
      const buttons = [...document.querySelectorAll('.ic-lane-switch-btn')]
      const bar = one('.ic-board-pane > .ic-subtabs')
      return { lanes: document.querySelectorAll('.ic-kanban-col').length, rows: new Set(buttons.map(b => box(b).top)).size,
        chips: buttons.map(b => [b.dataset.testid, +b.querySelector('.ic-count-pill').textContent]),
        overflow: document.documentElement.scrollWidth - innerWidth, tools: new Set([...bar.querySelectorAll('button')]
          .filter(b => b.offsetHeight).map(b => Math.round(box(b).top + box(b).height / 2))).size }
    })()`)
    if (width > 860) {
      assert.equal(layout.chips.length, 0)
      assert.equal(layout.lanes, 4)
      continue
    }
    assert.deepEqual([layout.lanes, layout.rows, layout.overflow, layout.tools], [1, 1, 0, 1])
    assert.deepEqual(layout.chips.map(([key]) => key), ['review', 'todo', 'active', 'done'].map(s => 'lane-switch-' + s))
    assert.deepEqual(layout.chips[2], ['lane-switch-active', 2])
    await tap(id('lane-switch-todo'))
    await wait(shows('lane-todo'))
    await evaluate("one('.ic-board-pane').scrollTop = 1500")
    await settleFrames(evaluate)
    await tap(id('lane-switch-active'))
    await wait(shows('todo-card-td-run-a'))
    await settleFrames(evaluate)
    const active = await evaluate(`({ tab: box(one('.ic-lane-switch-btn.is-active')), card: box(one('.col-active .ic-todo-card')),
      y: one('.ic-board-pane').scrollTop, overflow: document.documentElement.scrollWidth - innerWidth })`)
    assert.ok(active.tab.left >= 0 && active.tab.right <= width && active.tab.hit && active.card.hit
      && active.card.top > active.tab.bottom && active.card.top < height * 0.65 && !active.y && !active.overflow, q(active))
    // Programmatic activation, so the tap helper cannot scroll the chip into view for us.
    for (const lane of ['done', 'review']) {
      await evaluate(`one('[data-testid=lane-switch-${lane}]').click()`)
      await wait(shows('lane-' + lane))
      await settleFrames(evaluate)
      const chip = await evaluate("box(one('.ic-lane-switch-btn.is-active'))")
      assert.ok(chip.left >= 0 && chip.right <= width && chip.hit, q(chip))
    }
  }
})

check('知识库标题首屏可点，筛选有计数并生效，历史标签不截断', async page => {
  const { size, tap, evaluate, wait, key } = page
  for (const [width, height] of [...phones, [1280, 900]]) {
    await size(width, height)
    await openView(page, 'knowledge')
    await observe(page)
    const folded = `['.ic-kb-subtitle', '.ic-kb-overview', '.ic-kb-filters'].map(s => !!one(s)?.offsetHeight)`
    if (width > 860) {
      assert.deepEqual(await evaluate(folded), [true, true, true])
      assert.equal(await evaluate(`!!one('${id('kb-filter-toggle')}')?.offsetHeight`), false)
      continue
    }
    const first = `(() => {
      const title = one('.ic-kb-row-title'), row = title.closest('button'), r = box(title)
      return { title: r, fits: title.scrollWidth <= title.clientWidth && r.width >= row.clientWidth * .7,
        above: r.bottom <= box(one('.ic-tabbar')).top, badges: [...row.querySelectorAll('.ic-badge')].every(b => box(b).top >= r.bottom) }
    })()`
    const state = await evaluate(first)
    assert.ok(state.fits && state.above && state.title.hit && state.badges, q(state))
    assert.deepEqual(await evaluate(folded), [false, false, false])
    await tap('.ic-kb-row-title')
    await wait(shows('kb-detail-drawer'))
    await key('Escape')
    await wait("!one('.ic-kb-drawer')")
    await tap(id('kb-filter-toggle'))
    assert.deepEqual(await evaluate(folded), [true, true, true])
    await evaluate(`((s) => { s.value = 'project'; s.dispatchEvent(new Event('change', { bubbles: true })) })(one('${id('kb-filter-scope')}'))`)
    await wait("document.querySelectorAll('.ic-kb-item').length === 1 && one('.ic-kb-row-title').textContent === '星等保留一位小数'")
    await tap(id('kb-filter-toggle'))
    assert.match(await evaluate(`one('${id('kb-filter-toggle')}').textContent`), /1/)
    await tap(id('btn-memory-history'))
    const badge = '[data-testid=memory-history-panel] .ic-badge'
    await wait(`!!one('${badge}')`)
    assert.ok(await evaluate(`[...document.querySelectorAll('${badge}')].every(el => el.scrollWidth <= el.clientWidth)`))
    await tap(id('kb-tab-documents'))
    await wait("!!one('[data-testid=kb-document-list] .ic-kb-row-title')")
    const doc = await evaluate(first)
    assert.ok(doc.fits && doc.above && doc.title.hit && doc.badges, q(doc))
  }
})

renderTest('#479 运行、思考和相邻工具的热区互不抢点，展开状态随点击更新', options,
  signal => withLiveRun(signal, { width: 390, height: 844, motion: 'reduce' }, async ({ evaluate, wait, emit, frames }) => {
    const controls = '.ic-live-head, .ic-thinking-trigger, .ic-tool-strip button.ic-tool-pill-btn'
    try {
      // The run header can mount while the session is still syncing. Arguments are optional on a resumed run.
      await wait("live.line() === '总管正在思考…' && live.q('.ic-live-summary')?.textContent.includes('0 个工具')", '运行块已同步')
      emit({ type: 'reasoning.delta', text: '先看已有的月相组件。' },
        ...['ls', 'read'].map(name => ({ type: 'tool.started', callId: name, name, input: { path: name } })))
      await wait(`(() => {
        const pills = [...document.querySelectorAll('.ic-tool-pill-btn')]
        return document.querySelectorAll('${controls}').length === 4 && pills.length === 2
          && pills.every(el => el.offsetWidth > 0 && el.offsetHeight > 0)
      })()`, '运行、思考及两个工具按钮完成布局')
      await frames(3)
      const targets = await evaluate(`[...document.querySelectorAll('${controls}')].map(el => {
        const { x, y, width, height } = el.getBoundingClientRect()
        const hit = [-16, 0, 16].every(dy => el.contains(document.elementFromPoint(x + width / 2, y + height / 2 + dy)))
        return { width, height, hit }
      })`)
      assert.equal(targets.length, 4)
      assert.ok(targets.every(b => b.hit && b.width >= 40 && b.height >= 40), q(targets))
      for (const i of [3, 2, 1, 0]) {
        const el = `document.querySelectorAll('${controls}')[${i}]`
        const was = await evaluate(el + '.ariaExpanded')
        assert.match(was, /^(true|false)$/)
        await evaluate(el + '.click()')
        await wait(`${el}.ariaExpanded === '${was === 'true' ? 'false' : 'true'}'`)
      }
    } catch (error) {
      const state = await evaluate(`({
        summary: live.q('.ic-live-summary')?.textContent,
        controls: document.querySelectorAll('${controls}').length,
        pills: document.querySelectorAll('.ic-tool-pill-btn').length,
        args: document.querySelectorAll('.ic-tool-pill-btn .ic-tool-arg').length,
        buttons: [...document.querySelectorAll('${controls}')].map(el => el.outerHTML)
      })`).catch(e => e.message)
      throw new Error(`${error.message}\n${q(state)}`, { cause: error })
    }
  }))
