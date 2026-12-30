// @tier render @area topics
// The session can already be idle while the workbench is still fetching the saved reply.
import assert from 'node:assert/strict'
import { createDeferredGate, waitCssSettled } from './helpers/deterministic.mjs'
import { withLiveRun } from './helpers/live-run-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

function trackReply() {
  const row = live.block()
  const body = row.querySelector('.ic-msg-bubble')
  const paragraph = body.querySelector('.ic-md-p')
  const box = row.closest('.ic-chat-messages')
  const selector = '[data-chat-id="' + CSS.escape(row.dataset.chatId) + '"]'
  const input = live.q('[data-testid=chat-composer-input]')
  input.focus({ preventScroll: true })
  const range = new Range()
  range.selectNodeContents(body.querySelector('strong'))
  const selection = getSelection()
  selection.removeAllRanges()
  selection.addRange(range)
  const top = body.getBoundingClientRect().top
  const scroll = box.scrollTop
  const changes = new Set()
  const sample = () => {
    const rect = body.getBoundingClientRect()
    const view = box.getBoundingClientRect()
    if (document.querySelectorAll(selector).length !== 1 || !row.isConnected || !paragraph.isConnected) changes.add('replaced')
    if (!body.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) || !body.innerText.includes('观测地点')
      || rect.bottom <= view.top || rect.top >= view.bottom) changes.add('missing')
    if (Math.abs(rect.top - top) > 1 || Math.abs(scroll - box.scrollTop) > 1) changes.add('moved')
    if (document.activeElement !== input) changes.add('focus')
    if (selection.toString() !== '观测地点') changes.add('selection')
  }
  // A commit can be replaced by another one before the browser gets to paint it.
  const observer = new MutationObserver(records => {
    if (records.some(r => [...r.removedNodes].some(n => n === row || n.contains(paragraph)))) changes.add('unmounted')
  })
  observer.observe(box, { childList: true, subtree: true })
  const shifts = new PerformanceObserver(list => {
    for (const entry of list.getEntries()) {
      for (const { node } of entry.sources) {
        if (node && box.contains(node)) changes.add('chat layout shift')
        if (node?.classList?.contains('ic-toasts')) changes.add('notification layout shift')
      }
    }
  })
  shifts.observe({ type: 'layout-shift' })
  let frame
  function tick() {
    sample()
    frame = requestAnimationFrame(tick)
  }
  tick()
  window.checkReply = done => {
    sample()
    if (done) {
      observer.disconnect()
      shifts.disconnect()
      cancelAnimationFrame(frame)
    }
    return [...changes]
  }
}

const binary = findChromium()
for (const [width, height] of [[1440, 900], [390, 844]]) {
  for (const theme of ['light', 'dark']) for (const long of [false, true]) {
    renderTest(`#543 ${width}×${height} ${theme} · 终态先到，${long ? '长文吸底' : '首屏短文'}原位交接`,
      { skip: !binary && 'Chromium unavailable' }, signal =>
        withLiveRun(signal, { width, height, theme, history: long ? 12 : 0 }, async ({ core, evaluate, wait, emit, finish, frames }) => {
          if (!long) {
            emit({ type: 'reasoning.delta', text: '检查观测设置' },
              { type: 'tool.started', callId: 'atlas', name: 'read_file' },
              { type: 'tool.completed', callId: 'atlas', result: '已读取' })
            await wait("!!live.block()?.querySelector('.ic-tool-pill-btn.is-done')")
          }
          emit({ type: 'text.delta', text: '## 月相日历\n\n' + '日期与月出时间\n'.repeat(long ? 55 : 1) + '**观测地点**' })
          await wait("live.block()?.querySelector('strong')?.textContent === '观测地点'")
          // Measure hand-off after the new reply row has entered, not during its growth.
          await waitCssSettled(evaluate, '[data-testid=live-reply-task] .ic-task-action')
          await frames(3)
          assert.deepEqual(await evaluate('[innerWidth, innerHeight, document.documentElement.dataset.theme]'), [width, height, theme])
          await evaluate('(' + trackReply + ')()')
          const gate = createDeferredGate()
          const rpc = core.dispatchRpc
          core.dispatchRpc = async (name, ...args) => {
            const result = await rpc(name, ...args)
            if (name === 'get-state') await gate.enter()
            return result
          }
          let waiting
          try {
            finish()
            await gate.waitEntered()
            await wait('!live.block()')
            await frames(3)
            waiting = await evaluate('checkReply(false)')
          } finally {
            gate.release()
          }
          const last = ".ic-chat-history [data-testid=assistant-msg]:last-child"
          await wait(`live.q('${last}')?.innerText.includes('观测地点')`)
          await frames(4)
          assert.deepEqual([waiting, await evaluate('checkReply(true)')], [[], []])
          assert.ok(await evaluate(`!!live.q('${last} .ic-msg-act-btn') && !live.q('${last} .is-clamped')`))
          if (long) {
            await evaluate(`live.q('${last} .ic-msg-expand-link').click()`)
            await wait(`!!live.q('${last} .is-clamped[data-motion=idle]')`)
          } else {
            await evaluate(`live.q('${last} .ic-tool-pill-btn').click()`)
            await wait("live.q('.ic-tool-detail-pre.is-output')?.innerText === '已读取'")
            const topicId = await evaluate("new URLSearchParams(location.search).get('topic')")
            await core.dispatchRpc('send-topic-message', { topicId, content: '下一轮' })
            await wait('!!live.block()?.dataset.chatId')
            assert.equal(await evaluate("!!live.q('.ic-tool-pill-btn, .ic-thinking-box')"), false)
          }
        }))
  }
}
