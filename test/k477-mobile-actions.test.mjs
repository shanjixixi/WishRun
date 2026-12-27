// @tier render @area cards topics quota
// Phone layout with a real kernel. Only the keyboard's visual viewport is simulated.
import assert from 'node:assert/strict'
import { openCoreDb } from '../src/core/db.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { seedFonts } from './helpers/k460-font-scale.mjs'
import { seedMobile } from './helpers/k472-mobile.mjs'
import { withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest, rpc } from './helpers/real-render.mjs'

const options = { skip: !findChromium() && '未找到 Chromium 或 Chrome' }
const phones = [[375, 667, 407], [320, 568, 352], [390, 844, 508]]
const draft = '离线星图验收\n打开上次的星区\n放大两级\n切换夜间模式\n核对更新时间'
const paused = dir => seedMobile(dir, { paused: true })
const id = name => `[data-testid="${name}"]`
const primary = id('deck-action-confirm_ui')
const change = id('deck-action-request_changes')
const toggle = id('quota-pause-toggle')
const input = '.ic-composer-textarea'

function delivery(dataDir) {
  seedFonts(dataDir)
  const db = openCoreDb({ dataDir })
  try {
    db.createCard({
      id: 'card-atlas', offerId: 'ofr-atlas-review', kind: 'delivery', projectId: 'atlas', topicId: 'tp-atlas', todoId: 'td-review',
      title: '离线星图交付验收：断网浏览、夜间配色与重新联网后的图块更新',
      summary: '请核对离线打开、拖动星图和恢复联网这三处表现，再决定是否送审。',
      actions: [{ id: 'confirm_ui', label: '确认视觉与事实' }, { id: 'request_changes' }],
      body: [
        '## 断网浏览', '上次浏览的星区保存在本机。断开网络，再次打开星图，中心位置和缩放级别都应保持不变。',
        '向东拖动一屏，核对星座连线与名称。未下载的区域显示边界，保留已经加载的星图。',
        '## 夜间配色', '将界面切到夜间模式。查看亮度图例、星等和地平线，确认较暗的星点仍能辨认。',
        '双指放大后再缩小，观测点保持在视野中央。切换回日间模式，图例和标注同步更新。',
        '## 恢复联网', '重新联网后，缺失的图块会自动补齐。检查页脚的更新时间，核对新旧图块的接缝。',
        '## 缓存与清理', '保留最近访问的三个星区。清除离线数据后，观测清单和收藏夹仍可使用。',
        '## 观测记录', '在离线星图上标注观测点，切换星区后再返回。观测日期、经纬度和备注都应保持不变。',
        '## 收藏星区', '在收藏夹中打开另一片星区。拖动星图检查边界，再用收藏的坐标回到原处。',
      ].join('\n\n'),
    })
  } finally {
    db.close()
  }
}

const observe = `(() => {
  window.q = s => document.querySelector(s)
  window.box = el => {
    const { left, right, top, bottom, height, width } = el.getBoundingClientRect()
    const x = (left + right) / 2, y = (top + bottom) / 2
    return { left, right, top, bottom, height, width, x, y, hit: el.contains(document.elementFromPoint(x, y)) }
  }
})()`

async function open(page, width, height, query, scale = 1, locale = 'zh') {
  const { size, go, evaluate, wait, send } = page
  assert.deepEqual(await evaluate('window.pageErrors || []'), [])
  await size(width, height)
  await send('Emulation.setTouchEmulationEnabled', { enabled: width <= 860 })
  await go('&welcome=0' + query, locale)
  await evaluate(observe)
  if (scale !== 1) await evaluate(`for (const step of ['xs','sm','md','lg','xl','2xl']) {
    const name = '--fs-' + step, root = document.documentElement
    root.style.setProperty(name, parseFloat(getComputedStyle(root).getPropertyValue(name)) * ${scale} + 'px')
  }`)
  await wait(`q('.ic-shell').getBoundingClientRect().width === ${width}`)
  await evaluate('document.fonts.ready.then(() => true)')
  await settleFrames(evaluate, 3)
}

async function touch({ send }, { x, y }, swipe = 0) {
  const point = (type, dy, timestamp) => send('Input.dispatchTouchEvent', { type, touchPoints: dy == null ? [] : [{ x, y: y - dy }], timestamp })
  if (!swipe) {
    await point('touchStart', 0)
    return point('touchEnd')
  }
  // A paced drag with a pause before lift-off. Otherwise CDP latency decides how far the card flings.
  const start = Date.now() / 1000 - 0.5
  await point('touchStart', 0, start)
  for (let i = 1; i <= 5; i++) await point('touchMove', swipe * i / 5, start + 0.08 * i)
  await point('touchEnd', null, start + 0.5)
}

async function edit(page, left, text = draft) {
  const { evaluate, send, tap, wait } = page
  await tap(input)
  await wait("q('.ic-composer-textarea') === document.activeElement")
  if (left) {
    await evaluate(`Object.defineProperty(visualViewport, 'height', { configurable: true, value: ${left} })
      visualViewport.dispatchEvent(new Event('resize'))`)
    await wait(`q('.ic-shell[data-keyboard]')?.offsetHeight === ${left}`)
  }
  await send('Input.insertText', { text })
  await wait(`q('.ic-composer-textarea').value === ${JSON.stringify(text)} && !q('.ic-send-btn').disabled`)
  await waitCssSettled(evaluate, input)
  await waitCssSettled(evaluate, '.ic-send-btn')
}

const desk = `(() => {
  const card = q('.ic-deck-card'), footer = box(q('.ic-deck-footer')), body = box(q('.ic-deck-card-sections'))
  return { read: Math.min(footer.top, body.bottom) - Math.max(box(card).top, body.top),
    scroll: card.scrollTop, limit: card.scrollHeight - card.clientHeight,
    overflow: card.scrollWidth - card.clientWidth, bar: box(q('.ic-tabbar')).top,
    actions: [box(q('${primary}')), box(q('${change}'))] }
})()`
const chat = `({ field: box(q('.ic-composer-textarea')), frame: box(q('.ic-composer-box')), send: box(q('.ic-send-btn')),
  messages: box(q('.ic-chat-messages-wrap')), pause: q('.ic-quota-pause')?.offsetHeight || 0 })`

renderTest('#477 交付卡整卡滑动，主操作吸底、命中自己且与手机底栏错开', options,
  signal => withPhonePage(signal, delivery, async page => {
    const { evaluate, wait, tap } = page
    for (const [width, height, scale = 1] of [[320, 568], [375, 667], [390, 844], [320, 568, 1.3], [375, 667, 1.3], [390, 844, 1.3]]) {
      await open(page, width, height, '&card=card-atlas', scale)
      await wait("!!q('.ic-deck-facts-bar') && !!q('.ic-deck-markdown-body')")
      await waitCssSettled(evaluate, primary)
      const first = await evaluate(desk)
      if (scale === 1 || width !== 320) assert.ok(first.read >= (width === 320 ? 280 : 300), JSON.stringify(first))
      if (scale > 1) {
        assert.ok(await evaluate("((el) => el.clientHeight >= 2 * parseFloat(getComputedStyle(el).lineHeight))(q('.ic-deck-note-input'))"))
      }
      assert.equal(await evaluate("q('.ic-deck-card-badges').offsetHeight"), 0)
      await tap(id('deck-meta-toggle'))
      await wait("q('.ic-deck-card-badges').offsetHeight && q('.ic-deck-card-links').offsetHeight")
      assert.equal((await evaluate(desk)).overflow, 0)
      await tap(id('deck-meta-toggle'))
      await wait("!q('.ic-deck-card-badges').offsetHeight")
      // The footer stays put during a fling. A tap before scrollend only stops the fling.
      await evaluate(`q('.ic-deck-card').addEventListener('scrollend', () => { window.cardScrolled = true }, { once: true })`)
      await touch(page, { x: width / 2, y: first.actions[0].top - 70 }, 140)
      await wait("window.cardScrolled && q('.ic-deck-card').scrollTop > 0 && box(q('.ic-deck-card-head')).top < box(q('.ic-deck-card')).top")
      await waitCssSettled(evaluate, primary)
      const next = await evaluate(desk)
      // In the middle of the scroll range the footer is sticky, not resting at the end of the content.
      assert.ok(next.scroll > 0 && next.scroll < next.limit, JSON.stringify(next))
      for (const state of [first, next]) {
        assert.equal(state.overflow, 0)
        for (const b of state.actions) assert.ok(b.hit && b.height >= 40 && b.top >= 0 && b.bottom <= Math.min(height, state.bar)
          && b.left >= 0 && b.right <= width, JSON.stringify(state))
      }
      assert.equal(next.actions[0].top, first.actions[0].top)
      // Observe the original action and offer at the RPC boundary. Never approve the fixture.
      await evaluate(`window.fetch = ((fetch0) => async (url, init) => {
        if (url !== '/api/rpc/resolve-card') return fetch0(url, init)
        window.answer = JSON.parse(init.body).input
        return new Promise(() => {})
      })(window.fetch)`)
      await touch(page, next.actions[0])
      await wait("window.answer && q('.ic-deck-actions-primary .primary').dataset.phase === 'busy'", `resolve-card and busy at ${width} × ${scale}`)
      assert.deepEqual(await evaluate("[answer.cardId, answer.action, answer.offerId === q('.ic-deck-card').dataset.cardOffer]"),
        ['card-atlas', 'confirm_ui', true])
    }
  }))

async function sendOnce(page, text, width, left, sequence = 1) {
  const { evaluate, wait, kernel } = page
  await edit(page, left, text)
  const state = await evaluate(chat)
  const { field, frame, send, messages, pause } = state
  const why = `${text} ${JSON.stringify(state)}`
  assert.ok(field.height > 44 && field.top >= frame.top - 1 && field.bottom <= frame.bottom + 1 && frame.top >= messages.bottom - 1
    && field.left >= frame.left && field.right <= frame.right && frame.bottom <= left, why)
  assert.ok(send.hit && send.top >= 0 && send.bottom <= left && send.left >= 0 && send.right <= width, why)
  assert.equal(pause, 0, why)
  await evaluate(`window.press = []
    for (const type of ['pointerdown', 'touchstart', 'click']) q('.ic-send-btn').addEventListener(type, e => {
      const { x, y } = box(e.currentTarget)
      press.push({ type, x, y })
    }, { once: true })`)
  await touch(page, send)
  await wait("window.press.some(p => p.type === 'click') && !q('.ic-composer-textarea').value", why)
  const press = await evaluate('window.press')
  assert.deepEqual(press.map(p => p.type).sort(), ['click', 'pointerdown', 'touchstart'])
  assert.ok(press.every(p => Math.abs(p.x - send.x) < 1 && Math.abs(p.y - send.y) < 1), JSON.stringify(press))
  await wait(`window.__icRpcLog.filter(r => r.name === 'send-topic-message' && r.ok).length === ${sequence}`)
  const { result } = await rpc(kernel.base, 'list-topic-messages', { topicId: 'tp-atlas' })
  assert.equal(result.messages.filter(m => m.role === 'user' && m.content === text).length, 1, why)
}

renderTest('#477 键盘上写五行，双暂停、单暂停、无暂停时点一次发送只写入一条消息', options,
  signal => withPhonePage(signal, paused, async page => {
    const { evaluate, wait, kernel } = page
    for (const count of [2, 1, 0]) {
      if (count < 2) await rpc(kernel.base, 'resume-quota-pause', { agentId: count ? 'agent-builder' : 'agent-reviewer' })
      for (const [width, height, left] of [...phones, [375, 667, 508]]) {
        await open(page, width, height, '&topic=tp-atlas')
        await wait('!!q(".ic-msg-bubble table")')
        assert.equal(Boolean(await evaluate("q('.ic-quota-pause')?.offsetHeight")), count > 0)
        const text = draft.replace('离线星图验收', '星图 ' + [count, width, left].join('-'))
        await sendOnce(page, text, width, left)
        // Keep the same keyboard and page open for the second message in the reported layout.
        if (count === 2 && width === 375 && left === 407) await sendOnce(page, text + '（再核一次）', width, left, 2)
      }
    }
  }))

renderTest('#477 键盘增高后长草稿在框内滚动，失焦后暂停摘要恢复', options,
  signal => withPhonePage(signal, paused, async page => {
    const { evaluate, wait } = page
    await open(page, 390, 844, '&topic=tp-atlas', 1.3)
    await edit(page, 508, (draft + '\n').repeat(8))
    const first = await evaluate(chat)
    assert.equal(first.field.height, 140)
    await evaluate(`Object.defineProperty(visualViewport, 'height', { configurable: true, value: 310 })
      visualViewport.dispatchEvent(new Event('resize'))`)
    await wait("q('.ic-shell').offsetHeight === 310")
    await waitCssSettled(evaluate, input)
    const { field, frame, send } = await evaluate(chat)
    assert.ok(field.height < first.field.height && field.top >= frame.top && field.bottom <= frame.bottom && send.hit && send.bottom <= 310)
    assert.ok(await evaluate(`(el => {
      el.scrollTop = el.scrollHeight
      return getComputedStyle(el).overflowY === 'auto' && el.scrollTop > 0
    })(q('.ic-composer-textarea'))`))
    await evaluate(`document.activeElement.blur()
      delete visualViewport.height
      visualViewport.dispatchEvent(new Event('resize'))`)
    await wait("q('.ic-quota-pause').offsetHeight > 0 && !q('.ic-shell[data-keyboard]')")
  }))

renderTest('#477 额度暂停单行，详情可退出、定位闸门、逐个继续', options,
  signal => withPhonePage(signal, paused, async page => {
    const { evaluate, wait, tap, key, kernel } = page
    const { result } = await rpc(kernel.base, 'get-state', {})
    const earliest = Math.min(...result.quotaPauses.map(p => p.untilMs))
    const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Shanghai' }).format(earliest)
    for (const [width, height, locale] of [[320, 568, 'en'], [390, 844], [375, 667], [320, 568]]) {
      await open(page, width, height, '', 1, locale)
      await wait("!!q('.ic-quota-pause')")
      const { h, text, wide } = await evaluate(`(el => ({ h: el.offsetHeight, text: el.innerText, wide: el.scrollWidth - el.clientWidth }))(q('.ic-quota-pause'))`)
      assert.ok(h >= 40 && h <= 44 && text.includes('2') && text.includes(time) && wide === 0, JSON.stringify({ h, text, wide }))
      assert.ok(await evaluate("[...document.querySelectorAll('.ic-quota-pause-toggle span')].every(el => el.scrollWidth <= el.clientWidth)"))
      await tap(toggle)
      await wait(`q('${toggle}').ariaExpanded === 'true'`)
      assert.equal(await evaluate("document.querySelectorAll('.ic-quota-pause-row').length"), 2)
      const targets = await evaluate("[...q('.ic-quota-pause').querySelectorAll('button')].map(box)")
      assert.ok(targets.length === 6 && targets.every(b => b.height >= 40 && b.width >= 40 && b.hit), JSON.stringify(targets))
      await key('Escape')
      await wait(`q('${toggle}').ariaExpanded === 'false' && q('${toggle}') === document.activeElement`)
    }
    await tap(toggle)
    await evaluate('history.back()')
    await wait(`q('${toggle}').ariaExpanded === 'false' && q('${toggle}') === document.activeElement`)
    await tap(toggle)
    await touch(page, { x: 4, y: 460 })
    await wait(`q('${toggle}').ariaExpanded === 'false' && q('${toggle}') === document.activeElement`)
    await tap(toggle)
    await tap('.ic-quota-pause-row ' + id('quota-pause-settings'))
    await wait(`!!q('${id('quota-gate-card')}')`)
    await open(page, 375, 667, '')
    await tap(toggle)
    for (const agent of ['agent-builder', 'agent-reviewer']) {
      const row = id('quota-pause-' + agent)
      await tap(row + ' ' + id('quota-pause-resume'))
      await wait(`!q('${row}')`)
    }
    await wait("!q('.ic-quota-pause')")
    assert.deepEqual((await rpc(kernel.base, 'get-state', {})).result.quotaPauses, [])
  }))
