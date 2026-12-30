// @tier render @area topics shell
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createDeferredGate, waitCssSettled } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { withLiveRun } from './helpers/live-run-page.mjs'
import { decodePng } from './helpers/png.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const options = { skip: !findChromium() && 'Chromium unavailable' }

// Opt in only for a visual review. Ordinary test runs never write into the checkout.
function capture(send, group) {
  const phase = process.env.IC_K549_EVIDENCE
  if (!['before', 'after'].includes(phase)) return () => {}
  const dir = evidenceOut('k543-p2-i')
  mkdirSync(dir, { recursive: true })
  const prefix = join(dir, phase + '-' + group)
  const samples = []
  return async (step, data, screenshot = true) => {
    samples.push('  ' + JSON.stringify(step) + ': ' + JSON.stringify(data))
    writeFileSync(prefix + '.json', '{\n' + samples.join(',\n') + '\n}\n')
    if (screenshot) {
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(prefix + '-' + step + '.png', Buffer.from(data, 'base64'))
    }
  }
}

async function openTopic({ core, send, evaluate, wait }, narrow = false) {
  const { db } = core
  const [{ id }] = db.listTopics()
  db.updateTopic(id, { title: '月相日历小组件 · 核对各地日出和月出时间并补充全年观测计划', isUserNamed: true })
  db.setTopicPinned(id, true)
  db.createCard({ topicId: id, kind: 'decision', title: '显示观测地点？' })
  if (narrow) await evaluate(`localStorage.setItem('infinite-code:sidebar-width','196')
    localStorage.setItem('infinite-code:workbench-split','360')`)
  await send('Page.reload')
  await wait(`!!window.live?.q('.ic-topic-row.active.is-running.is-pinned .ic-badge.warn') &&
    !!live.q('[data-testid=btn-stop-chat]') && live.sessionReady()`)
  await evaluate('document.fonts.ready.then(() => true)')
}

function desktop() {
  const row = live.q('.ic-topic-row.active')
  const rect = el => {
    const { x, y, width, height } = el.getBoundingClientRect()
    return { x, y, w: width, h: height }
  }
  const label = row.querySelector('.ic-nav-item-label')
  const controls = [...live.q('.ic-composer-bar').querySelectorAll('button')].map(el => {
    const r = rect(el)
    return {
      id: el.dataset.testid, ...r, hit: el.contains(document.elementFromPoint(r.x + r.w / 2, r.y + r.h / 2)),
      clipped: el.scrollWidth > el.clientWidth,
    }
  })
  return {
    sidebar: rect(live.q('.ic-sidebar')), chat: rect(live.q('.ic-chat-pane')), row: rect(row), available: rect(label.parentElement),
    label: rect(label), ellipsis: label.scrollWidth > label.clientWidth, badge: rect(row.querySelector('.ic-badge.warn')),
    pin: rect(row.querySelector('.ic-topic-pin')), actions: rect(row.querySelector('.ic-topic-acts')),
    dot: row.querySelector('.ic-pulse-dot') ? rect(row.querySelector('.ic-pulse-dot')) : null,
    bar: rect(live.q('.ic-composer-bar')), ring: rect(live.q('.ic-composer-ctx')), controls,
  }
}

for (const theme of ['light', 'dark']) {
  for (const narrow of [false, true]) {
    const name = (narrow ? 'narrow' : 'desktop') + '-' + theme
    renderTest('#549 ' + name + ' · 运行、排队、停止和空闲共用标题、操作区与上下文环坐标', options, signal =>
      withLiveRun(signal, { width: 1440, height: 900, theme }, async page => {
        await openTopic(page, narrow)
        const { core, send, evaluate, wait, frames } = page
        assert.equal(await evaluate('document.documentElement.dataset.theme'), theme)
        const take = capture(send, name)
        const sample = async state => {
          await frames(3)
          const m = await evaluate('(' + desktop + ')()')
          await take(state, m)
          return m
        }
        const running = await sample('running')
        await evaluate("live.q('.ic-composer-textarea').focus()")
        await send('Input.insertText', { text: '补充观测地点' })
        await wait("!!live.q('[data-testid=btn-queue-send-chat]')")
        const queue = await sample('queue')
        // Hold the actual stop RPC until the longer, disabled stop button has been measured.
        const gate = createDeferredGate()
        const dispatch = core.dispatchRpc
        core.dispatchRpc = async (method, ...args) => {
          if (method === 'stop-topic-run') await gate.enter()
          return dispatch(method, ...args)
        }
        let stopping
        try {
          await evaluate("live.q('[data-testid=btn-stop-chat]').click()")
          await gate.waitEntered()
          await wait("live.q('[data-testid=btn-stop-chat]').disabled")
          stopping = await sample('stopping')
        } finally {
          gate.release()
        }
        await wait("!!live.q('.ic-topic-row.active:not(.is-running)') && !!live.q('.ic-send-btn.is-ready')")
        const idle = await sample('idle')
        assert.equal(running.sidebar.w, narrow ? 196 : 252)
        if (narrow) assert.equal(running.chat.w, 360)
        assert.equal(idle.dot, null)
        const positions = m => [m.label.x, m.label.w, m.actions.x, m.badge.x, m.pin.x, m.ring.x, m.ring.y]
        for (const [step, m] of Object.entries({ running, queue, stopping, idle })) {
          assert.deepEqual(positions(m), positions(idle), step)
          assert.ok(m.ellipsis && m.label.w > 0 && m.label.x + m.label.w <= m.badge.x && m.badge.w > 0)
          assert.deepEqual([m.label.x, m.label.w], [m.available.x, m.available.w], '长标题占满徽标前的可用区')
          if (m !== idle) assert.ok(m.dot?.w > 0 && m.dot.x >= 0 && m.dot.x + m.dot.w <= m.label.x)
          const actions = m.controls.filter(b => b.id === 'btn-queue-send-chat' || b.id === 'btn-stop-chat')
          assert.equal(actions.length, m === idle ? 0 : m === running ? 1 : 2)
          assert.ok(m.controls.every(b => b.hit && !b.clipped && b.w >= 24 && b.x + b.w <= m.bar.x + m.bar.w), JSON.stringify(m))
        }
      }))
  }
}

// The visible viewport moves with the keyboard. Measure the first line inside the editor,
// independently of the intentional upward growth of the bottom-anchored textarea.
async function firstLine(send) {
  const { root } = await send('DOM.getDocument')
  const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: '.ic-composer-textarea' })
  const { node } = await send('DOM.describeNode', { nodeId, depth: -1, pierce: true })
  // Chromium exposes both the internal editing box and the actual text run via CDP.
  const editor = node.shadowRoots[0].children.find(el => el.children?.[0]?.nodeValue === '月相')
  assert.ok(editor, '首行正文存在于原生输入框中')
  const top = async el => (await send('DOM.getContentQuads', { backendNodeId: el.backendNodeId })).quads[0][1]
  return { lineTop: await top(editor), textTop: await top(editor.children[0]) }
}

function keyboard(open) {
  for (const [key, value] of Object.entries({ height: 340, offsetTop: 24 })) {
    if (open) Object.defineProperty(visualViewport, key, { configurable: true, value })
    else delete visualViewport[key]
  }
  visualViewport.dispatchEvent(new Event('resize'))
}

for (const theme of ['light', 'dark']) {
  for (const [width, height] of [[320, 640], [360, 780], [390, 844]]) {
    const name = 'phone-' + width + '-' + theme
    renderTest('#549 ' + name + ' · 单行、多行、聚焦、收起与模拟键盘保持首行位置', options, signal =>
      withLiveRun(signal, { width, height, theme }, async page => {
        const { send, evaluate, wait } = page
        await openTopic(page)
        const take = capture(send, name)
        await send('Emulation.setTouchEmulationEnabled', { enabled: true })
        await evaluate("window.ta = live.q('.ic-composer-textarea'); ta.focus()")
        await send('Input.insertText', { text: '月相' })
        await wait("!!live.q('[data-testid=btn-queue-send-chat]')")
        assert.deepEqual(await evaluate('[innerWidth, document.documentElement.dataset.theme]'), [width, theme])
        const states = []
        let single, compact
        const sample = async (name, focus, lines, keyboardOpen = false) => {
          await evaluate(focus ? 'ta.focus()' : 'ta.blur()')
          await waitCssSettled(evaluate, '.ic-composer-textarea', {
            signal, extraExpr: `ta.matches(':focus') === ${focus} && !!live.q('.ic-shell[data-keyboard]') === ${keyboardOpen}`,
          })
          const m = await evaluate(`({
            field: live.rect('.ic-composer-textarea'), shell: live.rect('.ic-shell'),
            lineHeight: getComputedStyle(ta).lineHeight, scroll: ta.scrollTop, value: ta.value,
            actions: [...document.querySelectorAll('.ic-composer-bar button')].filter(b => b.offsetWidth).map(b => {
              const { x, y, width, height } = b.getBoundingClientRect()
              return { id: b.dataset.testid, x, y, width, height, hit: b.contains(document.elementFromPoint(x + width / 2, y + height / 2)) }
            })
          })`)
          const { lineTop, textTop } = await firstLine(send)
          m.line = lineTop - m.field.y
          m.text = textTop - m.field.y
          await take(name, m, !['refocus', 'restored'].includes(name))
          if (!focus) {
            const { x, y, w, h } = m.field
            const { data } = await send('Page.captureScreenshot', {
              format: 'png', clip: { x, y, width: w, height: h, scale: 1 },
            })
            const pixels = Buffer.from(decodePng(Buffer.from(data, 'base64')).pixels)
            if (lines === 1) single = pixels
            else assert.ok(single.equals(pixels), '收起的草稿只显示首行')
          }
          assert.equal(m.value, lines === 1 ? '月相' : '月相\n日期')
          assert.equal(m.scroll, 0)
          assert.ok(focus && lines === 2 ? m.field.h > 44 : m.field.h === 44)
          assert.deepEqual(m.actions.map(a => a.id), ['btn-chat-upload', 'btn-queue-send-chat', 'btn-stop-chat'])
          assert.ok(m.actions.every(a => a.hit && a.width >= 40 && a.height >= 40 && a.x + a.width <= width), JSON.stringify(m))
          if (keyboardOpen) assert.deepEqual([m.shell.y, m.shell.h], [24, 340])
          else if (!focus || lines === 1) {
            compact ??= m.field
            assert.deepEqual(m.field, compact, '单行聚焦或收起预览时输入框不移动')
          }
          states.push([m.line, m.text, m.lineHeight])
        }
        await sample('single', false, 1)
        await sample('focus', true, 1)
        await evaluate('(' + keyboard + ')(true)')
        await sample('keyboard', true, 1, true)
        await send('Input.insertText', { text: '\n日期' })
        await sample('typing', true, 2, true)
        await evaluate('(' + keyboard + ')(false)')
        await sample('multi', true, 2)
        await sample('preview', false, 2)
        await sample('refocus', true, 2)
        await sample('restored', false, 2)
        // On a phone the title and its badge live in the drawer. Keep the queued draft underneath.
        await evaluate("live.q('.ic-mobile-menu-btn').click()")
        await waitCssSettled(evaluate, '.ic-sidebar.open', { signal, extraExpr: 'el.getBoundingClientRect().left === 0' })
        const row = await evaluate(`({
          label: live.rect('.ic-topic-row.active .ic-nav-item-label'),
          badge: live.rect('.ic-topic-row.active .ic-badge.warn'),
          pin: live.rect('.ic-topic-row.active .ic-topic-pin'),
          more: live.rect('.ic-topic-row.active .ic-topic-more-btn')
        })`)
        await take('drawer', row)
        assert.ok(row.label.w > 0 && row.label.x + row.label.w <= row.badge.x && row.badge.w > 0)
        assert.ok(row.badge.x + row.badge.w <= row.pin.x && row.pin.w >= 40 && row.more.w >= 40 && row.more.x + row.more.w <= width)
        for (const state of states) assert.deepEqual(state, states[1])
      }))
  }
}
