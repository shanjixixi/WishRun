// @tier render @area cards topics quota
// Phone layout with a real kernel. Only the keyboard's visual viewport is simulated.
import assert from 'node:assert/strict'
import { openCoreDb } from '../src/core/db.mjs'
import { seedFonts } from './helpers/k460-font-scale.mjs'
import { seedMobile } from './helpers/k472-mobile.mjs'
import { atRest } from './helpers/page-at-rest.mjs'
import { atOnce } from './helpers/palette-looks.mjs'
import { withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest, rpc } from './helpers/real-render.mjs'

const options = { skip: !findChromium() && '未找到 Chromium 或 Chrome' }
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

/** Runs in every document before the app. */
function onPage() {
  window.q = s => document.querySelector(s)
  window.box = el => {
    const { left, right, top, bottom, height, width } = el.getBoundingClientRect()
    const x = (left + right) / 2, y = (top + bottom) / 2
    return { left, right, top, bottom, height, width, x, y, hit: el.contains(document.elementFromPoint(x, y)) }
  }
  // The height the keyboard leaves of the page. Without one the keyboard is put away.
  window.keyboard = height => {
    if (height) Object.defineProperty(visualViewport, 'height', { configurable: true, value: height })
    else delete visualViewport.height
    visualViewport.dispatchEvent(new Event('resize'))
  }
  // Observe the original action and offer at the RPC boundary. Never approve the fixture.
  const { fetch } = window
  window.answers = []
  window.fetch = (url, init) => {
    if (url !== '/api/rpc/resolve-card') return fetch(url, init)
    window.answers.push(JSON.parse(init.body).input)
    return new Promise(() => {})
  }
}

const check = (name, seed, body) => renderTest('#477 ' + name, options,
  signal => withPhonePage(signal, seed, async phone => {
    await phone.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await body(await atRest(phone, onPage))
  }))

/** In the page: every step of the type scale, larger by this factor. */
function enlarge(scale) {
  const root = document.documentElement
  for (const step of ['xs', 'sm', 'md', 'lg', 'xl', '2xl']) {
    const name = '--fs-' + step
    root.style.setProperty(name, parseFloat(getComputedStyle(root).getPropertyValue(name)) * scale + 'px')
  }
}

async function open({ size, go, evaluate, wait }, [width, height], query, { scale = 1, locale = 'zh' } = {}) {
  assert.deepEqual(await evaluate('window.pageErrors || []'), [])
  await size(width, height)
  await go('&welcome=0' + query, locale)
  if (scale !== 1) await evaluate(atOnce(enlarge, scale))
  await wait(`q('.ic-shell').getBoundingClientRect().width === ${width} && document.fonts.status === 'loaded'`)
}

/** The events of one gesture are sent together and handled in this order: their timestamps pace it, not the way here. */
async function touch({ send }, { x, y }, swipe = 0) {
  const point = (type, dy, timestamp) => send('Input.dispatchTouchEvent', { type, touchPoints: dy == null ? [] : [{ x, y: y - dy }], timestamp })
  if (!swipe) return Promise.all([point('touchStart', 0), point('touchEnd')])
  // A paced drag with a pause before lift-off. Otherwise CDP latency decides how far the card flings.
  const start = Date.now() / 1000 - 0.5
  return Promise.all([
    point('touchStart', 0, start),
    ...[1, 2, 3, 4, 5].map(i => point('touchMove', swipe * i / 5, start + 0.08 * i)),
    point('touchEnd', null, start + 0.5),
  ])
}

const desk = `(() => {
  const card = q('.ic-deck-card'), footer = box(q('.ic-deck-footer')), body = box(q('.ic-deck-card-sections')), note = q('.ic-deck-note-input')
  return { read: Math.min(footer.top, body.bottom) - Math.max(box(card).top, body.top),
    scroll: card.scrollTop, limit: card.scrollHeight - card.clientHeight,
    overflow: card.scrollWidth - card.clientWidth, bar: box(q('.ic-tabbar')).top,
    badges: q('.ic-deck-card-badges').offsetHeight, links: q('.ic-deck-card-links').offsetHeight,
    noteLines: note.clientHeight / parseFloat(getComputedStyle(note).lineHeight),
    actions: [box(q('${primary}')), box(q('${change}'))] }
})()`

// Width, height, text size, and how much of the text has to be in sight at first. Large text on the smallest phone has no minimum.
const DESKS = [
  [320, 568, 1, 280], [375, 667, 1, 300], [390, 844, 1, 300],
  [320, 568, 1.3, -Infinity], [375, 667, 1.3, 300], [390, 844, 1.3, 300],
]

check('交付卡整卡滑动，主操作吸底、命中自己且与手机底栏错开', delivery, async page => {
  const { evaluate, wait, look, tap } = page
  for (const [width, height, scale, read] of DESKS) {
    const where = `${width}×${height} ×${scale}`
    await open(page, [width, height], '&card=card-atlas', { scale })
    await wait("!!q('.ic-deck-facts-bar') && !!q('.ic-deck-markdown-body')", where)
    const first = await look(primary, desk)
    assert.ok(first.read >= read, `${where} ${JSON.stringify(first)}`)
    if (scale > 1) assert.ok(first.noteLines >= 2, `${where} ${first.noteLines} lines for the note`)
    assert.equal(first.badges, 0, where)

    await tap(id('deck-meta-toggle'))
    const facts = await wait(`(facts => facts.badges && facts.links && facts)(${desk})`, where + ' facts open')
    assert.equal(facts.overflow, 0, where)
    await tap(id('deck-meta-toggle'))
    // The footer stays put during a fling. A tap before scrollend only stops the fling.
    await wait("!q('.ic-deck-card-badges').offsetHeight", where + ' facts shut')
    await evaluate(`q('.ic-deck-card').addEventListener('scrollend', () => { window.cardScrolled = true }, { once: true })`)
    await touch(page, { x: width / 2, y: first.actions[0].top - 70 }, 140)
    await wait("window.cardScrolled && q('.ic-deck-card').scrollTop > 0 && box(q('.ic-deck-card-head')).top < box(q('.ic-deck-card')).top", where + ' scrolled')
    const next = await look(primary, desk)
    // In the middle of the scroll range the footer is sticky, not resting at the end of the content.
    assert.ok(next.scroll > 0 && next.scroll < next.limit, `${where} ${JSON.stringify(next)}`)
    for (const state of [first, next]) {
      assert.equal(state.overflow, 0, where)
      for (const b of state.actions) assert.ok(b.hit && b.height >= 40 && b.top >= 0 && b.bottom <= Math.min(height, state.bar)
        && b.left >= 0 && b.right <= width, `${where} ${JSON.stringify(state)}`)
    }
    assert.equal(next.actions[0].top, first.actions[0].top, where)
    await touch(page, next.actions[0])
    await wait("window.answers.length && q('.ic-deck-actions-primary .primary').dataset.phase === 'busy'", where + ' resolve-card and busy')
    assert.deepEqual(await evaluate("answers.map(a => [a.cardId, a.action, a.offerId === q('.ic-deck-card').dataset.cardOffer])"),
      [['card-atlas', 'confirm_ui', true]], where)
  }
})

const chat = `({ field: box(q('.ic-composer-textarea')), frame: box(q('.ic-composer-box')), send: box(q('.ic-send-btn')),
  messages: box(q('.ic-chat-messages-wrap')), pause: q('.ic-quota-pause')?.offsetHeight || 0 })`

/** Types into the composer above a keyboard that leaves `left`. Gives the composer as it comes to rest. */
async function edit({ evaluate, send, tap, wait, look }, left, text) {
  await tap(input)
  await wait("q('.ic-composer-textarea') === document.activeElement")
  await evaluate(`keyboard(${left})`)
  await wait(`q('.ic-shell[data-keyboard]')?.offsetHeight === ${left}`)
  await send('Input.insertText', { text })
  await wait(`q('.ic-composer-textarea').value === ${JSON.stringify(text)} && !q('.ic-send-btn').disabled`)
  // The box grows with the text and takes the button along.
  return look(input, chat)
}

async function sendOnce(page, text, width, left, sequence) {
  const { evaluate, wait, kernel } = page
  const state = await edit(page, left, text)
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
  const press = await wait("window.press.some(p => p.type === 'click') && !q('.ic-composer-textarea').value && window.press", why)
  assert.deepEqual(press.map(p => p.type).sort(), ['click', 'pointerdown', 'touchstart'])
  assert.ok(press.every(p => Math.abs(p.x - send.x) < 1 && Math.abs(p.y - send.y) < 1), JSON.stringify(press))
  // Two for one tap would be past the number expected before anybody asks: wait for the first of them, then count.
  const sent = "window.__icRpcLog.filter(r => r.name === 'send-topic-message' && r.ok).length"
  await wait(`${sent} >= ${sequence}`, why)
  assert.equal(await evaluate(sent), sequence, why)
  const { result } = await rpc(kernel.base, 'list-topic-messages', { topicId: 'tp-atlas' })
  assert.equal(result.messages.filter(m => m.role === 'user' && m.content === text).length, 1, why)
}

// How many agents are paused, and the one that goes on just before.
const PAUSES = [[2, null], [1, 'agent-builder'], [0, 'agent-reviewer']]
// Width, height, what the keyboard leaves, and the pauses with which a second message follows on the same page and keyboard.
const KEYBOARDS = [[375, 667, 407, 2], [320, 568, 352], [390, 844, 508], [375, 667, 508]]

check('键盘上写五行，双暂停、单暂停、无暂停时点一次发送只写入一条消息', paused, async page => {
  const { evaluate, wait, kernel } = page
  for (const [count, resumed] of PAUSES) {
    if (resumed) await rpc(kernel.base, 'resume-quota-pause', { agentId: resumed })
    for (const [width, height, left, again] of KEYBOARDS) {
      await open(page, [width, height], '&topic=tp-atlas')
      await wait('!!q(".ic-msg-bubble table")')
      assert.equal(Boolean(await evaluate("q('.ic-quota-pause')?.offsetHeight")), count > 0, `${count} paused at ${width}×${height}`)
      const text = draft.replace('离线星图验收', '星图 ' + [count, width, left].join('-'))
      await sendOnce(page, text, width, left, 1)
      if (again === count) await sendOnce(page, text + '（再核一次）', width, left, 2)
    }
  }
})

check('键盘增高后长草稿在框内滚动，失焦后暂停摘要恢复', paused, async page => {
  const { evaluate, wait, look } = page
  await open(page, [390, 844], '&topic=tp-atlas', { scale: 1.3 })
  const first = await edit(page, 508, (draft + '\n').repeat(8))
  assert.equal(first.field.height, 140)
  await evaluate('keyboard(310)')
  await wait("q('.ic-shell').offsetHeight === 310")
  const { field, frame, send } = await look(input, chat)
  assert.ok(field.height < first.field.height && field.top >= frame.top && field.bottom <= frame.bottom && send.hit && send.bottom <= 310)
  assert.ok(await evaluate(`(el => {
    el.scrollTop = el.scrollHeight
    return getComputedStyle(el).overflowY === 'auto' && el.scrollTop > 0
  })(q('.ic-composer-textarea'))`))
  await evaluate('document.activeElement.blur(); keyboard()')
  await wait("q('.ic-quota-pause').offsetHeight > 0 && !q('.ic-shell[data-keyboard]')")
})

check('额度暂停单行，详情可退出、定位闸门、逐个继续', paused, async page => {
  const { evaluate, wait, look, tap, key, kernel } = page
  const { result } = await rpc(kernel.base, 'get-state', {})
  const earliest = Math.min(...result.quotaPauses.map(p => p.untilMs))
  const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Shanghai' }).format(earliest)
  const Escape = () => key('Escape')
  const back = () => evaluate('history.back()')
  const outside = () => touch(page, { x: 4, y: 460 })
  // Each way out leaves the strip shut with the focus on its button. Every screen has the first, one of them has all three.
  for (const [screen, locale, exits] of [
    [[320, 568], 'en', [Escape]], [[390, 844], 'zh', [Escape]], [[375, 667], 'zh', [Escape]], [[320, 568], 'zh', [Escape, back, outside]],
  ]) {
    const where = screen.join('×') + ' ' + locale
    await open(page, screen, '', { locale })
    await wait("!!q('.ic-quota-pause')")
    const { h, text, wide, cut } = await look('.ic-quota-pause', `(el => ({ h: el.offsetHeight, text: el.innerText, wide: el.scrollWidth - el.clientWidth,
      cut: [...document.querySelectorAll('.ic-quota-pause-toggle span')].filter(el => el.scrollWidth > el.clientWidth).map(el => el.innerText) }))(q('.ic-quota-pause'))`)
    assert.ok(h >= 40 && h <= 44 && text.includes('2') && text.includes(time) && wide === 0, `${where} ${JSON.stringify({ h, text, wide })}`)
    assert.deepEqual(cut, [], where)
    for (const [nth, leave] of exits.entries()) {
      const how = `${where} ${leave.name}`
      await tap(toggle)
      await wait(`q('${toggle}').ariaExpanded === 'true'`, how)
      if (!nth) {
        const { rows, targets } = await look('.ic-quota-pause-row', "({ rows: document.querySelectorAll('.ic-quota-pause-row').length, targets: [...q('.ic-quota-pause').querySelectorAll('button')].map(box) })")
        assert.equal(rows, 2, how)
        assert.ok(targets.length === 6 && targets.every(b => b.height >= 40 && b.width >= 40 && b.hit), `${how} ${JSON.stringify(targets)}`)
      }
      await leave()
      await wait(`q('${toggle}').ariaExpanded === 'false' && q('${toggle}') === document.activeElement`, how)
    }
  }
  await tap(toggle)
  await tap('.ic-quota-pause-row ' + id('quota-pause-settings'))
  await wait(`!!q('${id('quota-gate-card')}')`)
  await open(page, [375, 667], '')
  await tap(toggle)
  for (const agent of ['agent-builder', 'agent-reviewer']) {
    const row = id('quota-pause-' + agent)
    await tap(row + ' ' + id('quota-pause-resume'))
    await wait(`!q('${row}')`)
  }
  await wait("!q('.ic-quota-pause')")
  assert.deepEqual((await rpc(kernel.base, 'get-state', {})).result.quotaPauses, [])
})
