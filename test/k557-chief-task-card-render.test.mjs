// @tier render @area topics
// Real kernel + session SSE + built workbench. The engine events enter at the adapter.
import assert from 'node:assert/strict'
import { PALETTES } from '../frontend/src/lib/theme.js'
import { waitCssSettled } from './helpers/deterministic.mjs'
import { withLiveRun } from './helpers/live-run-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const opts = { skip: !findChromium() && '未找到 Chromium 或 Chrome' }
const start = (callId, name = 'read_file') => ({ type: 'tool.started', callId, name, input: { path: 'src/calendar.js' } })
const done = callId => ({ type: 'tool.completed', callId, result: '已读取日历' })
const reply = { type: 'text.delta', text: '可以查看今天的月相了。' }
const head = '[data-testid=live-run-toggle]'
const pill = '[data-testid=tool-pill]'
const body = '[data-testid=live-run-body]'
const card = '.ic-task-card'
const unstruck = `(() => {
  const labels = document.querySelectorAll('.ic-task-row[data-status=done] :is(.ic-tool-name, .ic-tool-arg, .ic-thinking-label)')
  return labels.length > 0 && [...labels].every(el => {
    const after = getComputedStyle(el, '::after')
    return after.content === 'none' && after.animationName === 'none'
      && !getComputedStyle(el).textDecorationLine.includes('line-through')
  })
})()`
const readable = `(() => {
  const row = live.q('[data-testid=assistant-msg]'), bubble = row?.querySelector('.ic-msg-bubble')
  return bubble?.checkVisibility({ checkOpacity: true }) && bubble.innerText.includes('今天的月相')
    && !bubble.closest('[inert]') && !!row.querySelector('.ic-msg-act-btn') && !!row.querySelector('[data-testid=msg-length]')
})()`

async function checkHeader(evaluate, completed, announcement) {
  const state = await evaluate(`(() => {
    const btn = live.q('${head}'), region = live.q('${card} [aria-live=polite][aria-atomic=true]')
    return { counter: !!btn.querySelector('.ic-task-count'), badge: btn.querySelector('.ic-task-completed')?.innerText,
      text: btn.textContent, label: btn.ariaLabel, title: btn.title, spoken: region.textContent }
  })()`)
  assert.equal(state.counter, false)
  assert.equal(state.badge, completed ? '已完成' : undefined)
  assert.equal(state.label.includes('已完成'), completed)
  for (const text of [state.text, state.label, state.title, state.spoken]) {
    assert.doesNotMatch(text, /\d+\s*\/\s*\d+|已完成\s*\d+\s*项|\d+ of \d+/i)
  }
  if (announcement) assert.match(state.spoken, announcement)
}

function check(name, options, run) {
  renderTest('#557 ' + name, opts, signal => withLiveRun(signal, options, async page => {
    await page.evaluate(`(() => {
      const log = console.error
      console.error = (...args) => { pageErrors.push(args.join(' ')); log(...args) }
    })()`)
    await run(page)
  }))
}

check('保留光带、左缘、蓝盘和勾，无划线或分数，收起与重新打开后正文不变', {},
  async ({ evaluate, wait, emit, finish, send }) => {
    assert.equal(await evaluate(`live.q('${head}').ariaExpanded`), 'false')
    await checkHeader(evaluate, false)
    emit(start('moon'))
    await wait(`live.q('${pill}')?.dataset.status === 'running'`)
    await waitCssSettled(evaluate, pill)
    await checkHeader(evaluate, false, /正在调用工具 read_file/)
    assert.deepEqual(await evaluate(`(() => {
      const el = live.q('${pill}'), edge = getComputedStyle(el.querySelector('.ic-task-tool'), '::before')
      const beam = getComputedStyle(el.querySelector('.ic-task-beam'))
      return [live.q('${head}').tagName, live.q('${head}').ariaExpanded, el.title.includes('src/calendar.js'),
        el.querySelectorAll('.ic-task-dots i').length, edge.opacity, edge.maskImage !== 'none', beam.animationDuration]
    })()`), ['BUTTON', 'true', true, 9, '1', true, '1.7s'])
    const sweep = await evaluate(`[0, 650, 1300, 1550].map(ms => {
      live.seek(0, ms)
      const el = live.q('.ic-task-beam')
      return [new DOMMatrix(getComputedStyle(el).transform).e, el.firstChild.getBoundingClientRect().left]
    })`)
    assert.ok(sweep[0][0] < 0 && Math.abs(sweep[1][0]) < 1 && sweep[2][0] > 0 && Math.abs(sweep[2][0] - sweep[3][0]) < 1)
    assert.ok(sweep.every(([, x]) => Math.abs(x - sweep[0][1]) < 1), '光带移动，工具名和参数不动')
    await evaluate(`(() => {
      live.release()
      live.hold()
      const observer = new MutationObserver(() => {
        if (!live.q('.ic-task-disc')) return
        observer.disconnect()
        live.seek(0)
      })
      observer.observe(live.block(), { childList: true, subtree: true })
    })()`)
    emit(done('moon'))
    await wait("!!live.q('.ic-task-disc')")
    const marks = await evaluate(`[80, 160, 240, 400].map(ms => {
      live.seek(ms)
      const disc = live.q('.ic-task-disc')
      return [disc.getBoundingClientRect().width, getComputedStyle(live.q('.ic-task-tool'), '::before').opacity,
        ${unstruck},
        new DOMMatrix(getComputedStyle(disc.querySelector('svg')).transform).e]
    })`)
    assert.ok(Math.abs(marks[0][0] - 8) < .1 && marks[2][0] > 19 && marks[2][0] < 20.1 && marks[3][0] === 18, JSON.stringify(marks))
    assert.ok(marks.every(mark => mark[2]), '工具名和参数在勾选过程中也没有划线')
    assert.deepEqual([marks[3][1], marks[3][3]], ['0', 0])
    assert.ok(marks[1][3] > 0)
    await evaluate('live.release()')
    await checkHeader(evaluate, false, /\S/)
    emit(reply)
    await wait("!!live.q('[data-testid=live-reply-task]')")
    await checkHeader(evaluate, false, /正在输出/)
    await evaluate("void (window.bubble = live.block().querySelector('.ic-msg-bubble'))")
    finish()
    // The fallback timer can report idle before Chromium paints the last pixels of the fold.
    await waitCssSettled(evaluate, body, {
      extraExpr: `live.q('${card}')?.dataset.completed === 'true' && live.q('${body}').dataset.motion === 'idle'`,
    })
    await checkHeader(evaluate, true, /已完成/)
    assert.deepEqual(await evaluate(`[live.q('${head}').ariaExpanded,live.rect('${body}').h,live.q('.ic-task-completed').innerText,
      bubble.isConnected, ${readable}]`), ['false', 0, '已完成', true, true])
    await evaluate(`live.q('${head}').click()`)
    await waitCssSettled(evaluate, pill)
    assert.ok(await evaluate(unstruck))
    await evaluate(`live.q('${pill}').click()`)
    await wait("live.q('[data-testid=tool-detail-output]')?.innerText === '已读取日历'")
    assert.ok(await evaluate(readable))
    await send('Page.reload')
    await wait(`!!document.querySelector('[data-ic-ready=true]') && ${readable}`)
    assert.equal(await evaluate(`!!live.q('${card}')`), false, '重新打开话题不回放临时任务')
  })

check('快速连续开收从中途反向，用户展开优先于自动收起', { theme: 'dark' },
  async ({ evaluate, wait, emit, finish }) => {
    emit({ type: 'reasoning.delta', text: '检查月出时间' }, start('a'), done('a'))
    await wait(`!!live.q('${pill}')`)
    await waitCssSettled(evaluate, pill)
    const heights = await evaluate(`(async () => {
      const size = () => live.rect('${body}').h
      const open = size()
      await live.clickHeld('${head}')
      live.seek(55)
      const midway = size()
      await live.clickHeld('${head}')
      const reverse = size()
      live.seek(100)
      const growing = size()
      live.release()
      return [open, midway, reverse, growing]
    })()`)
    const [open, midway, reverse, growing] = heights
    assert.ok(open > midway && midway > 0 && Math.abs(midway - reverse) <= 1 && growing > reverse, JSON.stringify(heights))
    emit(reply)
    await wait("!!live.q('[data-testid=live-reply-task]')")
    finish()
    await wait(`live.q('${card}')?.dataset.completed === 'true'`)
    await checkHeader(evaluate, true, /已完成/)
    assert.deepEqual(await evaluate(`[live.q('.ic-thinking-box').dataset.status, ${unstruck}]`), ['done', true])
    assert.deepEqual(await evaluate(`[live.q('${head}').ariaExpanded, live.q('${body}').inert, ${readable}]`), ['true', false, true])
    await evaluate("live.q('[data-testid=live-thinking-toggle]').click()")
    await wait("live.q('[data-testid=live-thinking-content]')?.innerText === '检查月出时间'")
  })

for (const theme of ['light', 'dark']) {
  check(theme + ' · 手机连续调用、失败原因、所有调色板、展开全部和减少动态效果',
    { width: 390, height: 844, motion: 'reduce', theme },
    async ({ evaluate, wait, emit, finish }) => {
      emit({ type: 'reasoning.delta', text: '检查月出时间' },
        ...Array.from({ length: 8 }, (_, i) => start('a' + i, 'read_calendar_component_details_' + i)))
      await wait(`document.querySelectorAll('${pill}').length === 8`)
      const styles = await evaluate(`(() => {
        const list = live.q('.ic-task-list'), row = live.q('${pill}')
        return [list.scrollHeight > list.clientHeight, list.clientHeight / row.offsetHeight,
          getComputedStyle(row.querySelector('.ic-task-beam')).display, getComputedStyle(row.querySelector('.ic-task-ink')).animationName,
          getComputedStyle(row.querySelector('.ic-task-ink')).animationDuration, list.scrollTop + list.clientHeight >= list.scrollHeight - 1]
      })()`)
      assert.deepEqual(styles, [true, 6, 'none', 'ic-task-pulse', '2s', true])
      for (const { id } of PALETTES) {
        const view = await evaluate(`(() => {
          document.documentElement.dataset.palette = '${id}'
          const list = live.q('.ic-task-list'), btn = live.q('${head}')
          btn.focus()
          return [document.documentElement.dataset.theme, list.scrollWidth <= list.clientWidth, btn.scrollWidth <= btn.clientWidth,
            getComputedStyle(btn).outlineStyle, parseFloat(getComputedStyle(live.q('.ic-tool-name')).fontSize) >= 12]
        })()`)
        assert.deepEqual(view, [theme, true, true, 'solid', true], id)
      }
      emit(...Array.from({ length: 6 }, (_, i) => done('a' + i)),
        { type: 'tool.failed', callId: 'a6', error: '日历配置不存在' }, reply)
      await wait("!!live.q('.ic-task-reason') && !!live.q('[data-testid=live-reply-task]')")
      await checkHeader(evaluate, false)
      assert.deepEqual(await evaluate(`[live.q('.ic-thinking-box').dataset.status, ${unstruck}]`), ['done', true])
      await evaluate("live.q('[data-testid=tool-strip-all]').click()")
      await wait("document.querySelectorAll('[data-testid=tool-detail]').length === 8")
      await evaluate("live.q('[data-testid=tool-strip-all]').click()")
      await wait("!live.q('[data-testid=tool-detail]')")
      finish()
      await wait("!live.block() && !!live.q('[data-status=unknown]') && !!live.q('.ic-msg-act-btn')")
      await checkHeader(evaluate, false, /失败/)
      assert.deepEqual(await evaluate(`(() => {
        const failed = live.q('.ic-task-row[data-status=failed]')
        return [failed.querySelector('b').textContent, failed.querySelector('.ic-task-reason').innerText,
          getComputedStyle(failed.querySelector('.ic-tool-name'), '::after').content,
          ${unstruck}, live.q('${head}').ariaExpanded, ${readable}]
      })()`), ['!', '日历配置不存在', 'none', true, 'true', true])
      assert.deepEqual(await evaluate(`(async () => {
        live.q('${head}').click()
        await null
        return [live.rect('${body}').h, live.q('${body}').dataset.motion, ${readable}]
      })()`), [0, 'idle', true])
    })
}

check('无工具时只出现真实回复，减少动态效果下立即收起', { motion: 'reduce' },
  async ({ evaluate, wait, emit, finish }) => {
    emit(reply)
    await wait("!!live.q('[data-testid=live-reply-task]')")
    await checkHeader(evaluate, false, /正在输出/)
    assert.deepEqual(await evaluate(`[document.querySelectorAll('.ic-task-row').length, !!live.q('${pill}')]`), [1, false])
    finish()
    await wait(`!!live.q('.ic-task-completed') && ${readable}`)
    await checkHeader(evaluate, true, /已完成/)
    assert.deepEqual(await evaluate(`[live.rect('${body}').h, live.q('${head}').ariaExpanded, live.q('${body}').dataset.motion]`),
      [0, 'false', 'idle'])
  })
