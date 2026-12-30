// @tier render @area topics
// #462 The run block of a live reply, frame by frame in a real browser: the status line hands over in place, the running
// mark beside it never moves, panels grow out from under a head that stays put, and reduced motion goes straight to the end.
import assert from 'node:assert/strict'
import { PHASE_DWELL_MS, SWAP_REST_MS } from '../frontend/src/lib/phase-roll.js'
import { waitCssSettled } from './helpers/deterministic.mjs'
import { withLiveRun } from './helpers/live-run-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const options = { skip: !findChromium() && 'no Chromium/Chrome binary found', timeout: 90_000 }
const THINKING = '[data-testid=live-thinking-toggle]'
const PILL = '[data-testid=tool-strip] [data-testid=tool-pill]'
const MARK = '[data-testid=live-run-status] .ic-task-dots'
const reasoning = { type: 'reasoning.delta', text: '先看现有的月相组件。\n'.repeat(12) }
const started = (callId, name) => ({ type: 'tool.started', callId, name, input: { path: `src/${callId}.js` } })
const completed = callId => ({ type: 'tool.completed', callId, result: '第一行\n第二行\n第三行' })
const near = (a, b, slack, what) => assert.ok(Math.abs(a - b) <= slack, `${what}: ${a} and ${b}`)

/** Each child of a cell: which side of the hand-over it is on, and how it looks right now. */
const cell = sel => `[...live.q('${sel}').children].map(el => {
  const css = getComputedStyle(el), r = el.getBoundingClientRect()
  return { side: el.className, hidden: el.ariaHidden === 'true', text: el.textContent, opacity: Number(css.opacity), x: r.x,
    dy: css.transform === 'none' ? 0 : new DOMMatrix(css.transform).f, scale: css.transform === 'none' ? 1 : new DOMMatrix(css.transform).a,
    blur: Number(css.filter.match(/blur\\(([\\d.]+)px\\)/)?.[1] || 0), ms: css.animationName === 'none' ? 0 : parseFloat(css.animationDuration) * 1000 }
})`
const TEXT = '.ic-live-status-text'

renderTest('#462 the status line hands over in one cell, both lines at once, and the running mark stays where it is', options,
  signal => withLiveRun(signal, {}, async ({ evaluate, wait, emit }) => {
    await wait("live.line() === '总管正在思考…'")
    // Across from the window, down from its own row: the first tool puts a line of pills above the row.
    const markAt = `[live.rect('${MARK}').x, live.rect('${MARK}').y - live.status().getBoundingClientRect().y]`
    const mark = await evaluate(markAt)
    assert.deepEqual((await evaluate(cell(TEXT))).map(c => [c.side, c.ms]), [['', 0]], 'the first line does not roll in')

    let before = '总管正在思考…'
    for (const [id, name] of [['read', 'read_file'], ['test', 'run_the_whole_test_suite'], ['ls', 'ls']]) {
      const line = `正在调用工具 ${name}…`
      await evaluate('live.hold()')
      emit(started(id, name))
      await wait(`live.line() === '${line}'`)
      const seen = []
      for (const ms of [0, 50, 100, 150, 220]) {
        await evaluate(`live.seek(${ms})`)
        const [out, into, ...more] = await evaluate(cell(TEXT))
        assert.deepEqual([out.side, out.hidden, out.text, out.ms, into.side, into.hidden, into.text, into.ms, more.length],
          ['is-out', true, before, 150, 'is-in', false, line, 220, 0], `${name} at ${ms}`)
        assert.equal(out.x, into.x, 'one cell')
        assert.deepEqual(await evaluate(markAt), mark, `${name} at ${ms}: the mark did not move`)
        assert.equal(await evaluate('live.loops(live.status())'), 9, 'only the nine points of one stationary mark')
        seen.push({ out, into })
      }
      assert.deepEqual([seen[0].out.opacity, seen[0].out.dy, seen[0].into.opacity, seen[0].into.dy, seen[0].into.blur], [1, 0, 0, 6, 2])
      assert.ok(seen[1].out.opacity < 1 && seen[1].out.dy < 0 && seen[1].into.opacity > 0 && seen[1].into.dy < 6, 'they move at the same time')
      assert.deepEqual([seen[3].out.opacity, seen[3].out.dy, seen[3].out.blur], [0, -6, 2])
      assert.deepEqual([seen[4].into.opacity, seen[4].into.dy, seen[4].into.blur], [1, 0, 0])
      await evaluate('live.release()')
      await wait("!live.status().querySelector('.is-out')")
      assert.deepEqual((await evaluate(cell(TEXT))).map(c => [c.side, c.text, c.opacity]), [['', line, 1]], 'only the new line is left')
      before = line
    }

    // A name too long for the row wraps inside it, for both lines.
    const long = 'mcp_calendar_' + 'moon_phase_'.repeat(8)
    await evaluate('live.hold()')
    emit(started('long', long))
    await wait(`live.line().includes('${long}')`)
    const fits = "[live.status().scrollWidth <= live.status().clientWidth, live.rect('.ic-live-status-text').h > 24]"
    assert.deepEqual(await evaluate(fits), [true, true])
    await evaluate('live.release()')
    await wait("!live.status().querySelector('.is-out')")
    assert.deepEqual(await evaluate(fits), [true, true])
    assert.equal((await evaluate(markAt))[0], mark[0])
  }))

renderTest('#462 a burst of phases never flickers: every line stays long enough, the last one always arrives', options,
  signal => withLiveRun(signal, {}, async ({ evaluate, wait, emit }) => {
    await evaluate(`(() => {
      window.lines = [{ text: live.line() }]
      new MutationObserver(() => {
        const text = live.line()
        if (text !== lines.at(-1).text) lines.push({ text })
        window.crowd = Math.max(window.crowd || 0, live.status().querySelectorAll('.ic-live-status-text > *').length)
      }).observe(live.status(), { childList: true, subtree: true, characterData: true })
    })()`)
    const text = name => `正在调用工具 ${name}…`
    const heard = name => wait(`live.q('[data-testid=chief-task-card] > .ic-sr-only').textContent === '${text(name)}'`)
    // #585 The dwell runs on a clock of the test. Two times read in the page are as far apart as a busy machine makes them.
    await wait(`!live.due(${PHASE_DWELL_MS}) && !live.due(${SWAP_REST_MS})`)
    await evaluate('live.hold()')
    const expected = ['总管正在思考…']
    for (let round = 1; round <= 3; round++) {
      const [first, ...rest] = Array.from({ length: 5 }, (_, i) => `step_${round}_${i + 1}`)
      // The line before has had its time, so the first phase is there at once and has a dwell of its own.
      emit(started(first, first))
      await wait(`live.line() === '${text(first)}'`)
      expected.push(text(first))
      // The page hears of every other phase, and the line stays as long as its time is not up.
      for (const name of rest) {
        emit(started(name, name))
        await heard(name)
        assert.deepEqual(await evaluate(`[live.line(), live.due(${PHASE_DWELL_MS})]`), [text(first), 1], `${first} stays when ${name} comes`)
      }
      await evaluate(`live.fire(${PHASE_DWELL_MS})`)
      await wait(`live.line() === '${text(rest.at(-1))}'`)
      expected.push(text(rest.at(-1)))
      // The last one has a full dwell too. When that and the hand-over are over, nothing else is on its way.
      assert.equal(await evaluate(`live.due(${PHASE_DWELL_MS})`), 1, `${rest.at(-1)} has its own dwell`)
      await evaluate(`live.fire(${SWAP_REST_MS})`)
      await wait("!live.status().querySelector('.is-out')")
      await evaluate(`live.fire(${PHASE_DWELL_MS})`)
      assert.deepEqual(await evaluate(`[live.q('.ic-live-status-text').textContent, live.due(${PHASE_DWELL_MS})]`), [text(rest.at(-1)), 0])
    }
    assert.deepEqual((await evaluate('lines')).map(line => line.text), expected, 'one stop on the way to each last phase, no line twice')
    assert.equal(await evaluate('crowd'), 2, 'never more than the old and the new line')
    await evaluate('live.release()')
  }))

renderTest('#462 panels grow out from under a head that stays put, turn round half-way, and are gone once closed', options,
  signal => withLiveRun(signal, {}, async ({ evaluate, wait, emit }) => {
    emit(reasoning, started('read', 'read_file'), completed('read'))
    await wait(`!!live.q('${THINKING}') && !!live.q('${PILL}[data-status=done]') && !live.block().querySelector('.is-out')`)
    await waitCssSettled(evaluate, PILL)
    const heads = `['[data-testid=live-run-toggle]', '${THINKING}', '.ic-thinking-label'].map(sel => live.rect(sel).y)`
    const panels = [
      { head: THINKING, content: '[data-testid=live-thinking-content]', still: heads },
      { head: PILL, content: '[data-testid=tool-detail]', still: `[...${heads}, live.rect('${PILL}').y]` },
    ]
    for (const { head, content, still } of panels) {
      const shape = `({ heads: ${still}, block: live.rect('[data-testid=live-run-block]').h, panel: live.rect('.ic-reveal').h, opacity: Number(getComputedStyle(live.q('.ic-reveal')).opacity) })`
      const top = await evaluate(still)
      const closed = await evaluate("live.rect('[data-testid=live-run-block]').h")

      await evaluate(`live.clickHeld('${head}')`)
      const opening = []
      for (const ms of [0, 30, 60, 100, 150, 200]) {
        await evaluate(`live.seek(${ms})`)
        opening.push(await evaluate(shape))
      }
      for (const frame of opening) assert.deepEqual(frame.heads, top, `${head}: the head stays`)
      near(opening[0].block, closed, 0.5, 'nothing jumps in on the first frame')
      assert.equal(opening[0].opacity, 0)
      for (let i = 1; i < opening.length; i++) assert.ok(opening[i].panel > opening[i - 1].panel, `${head}: grows, ${opening.map(f => f.panel)}`)
      await evaluate('live.release()')
      await wait("live.q('.ic-reveal').dataset.motion === 'idle'")
      const open = await evaluate(shape)
      near(open.panel, opening.at(-1).panel, 1, 'the last frame is the resting height')
      assert.deepEqual([open.heads, open.opacity, await evaluate("live.q('.ic-reveal').style.maxHeight")], [top, 1, ''])

      // Closing, and a second click half-way: back open from the height it had.
      await evaluate(`live.clickHeld('${head}')`)
      await evaluate('live.seek(40)')
      const midway = await evaluate(shape)
      assert.ok(midway.panel > 0 && midway.panel < open.panel, `${midway.panel} of ${open.panel}`)
      assert.equal(await evaluate("live.q('.ic-reveal').inert"), true, 'a closing panel takes no clicks')
      await evaluate(`live.clickHeld('${head}')`)
      near((await evaluate(shape)).panel, midway.panel, 1, 'turns round where it is')
      await evaluate('live.seek(80)')
      const back = await evaluate(shape)
      assert.ok(back.panel > midway.panel && back.panel < open.panel, 'and grows again')
      assert.deepEqual([back.heads, await evaluate("live.q('.ic-reveal').inert")], [top, false])

      // And the other way round, all the way down.
      await evaluate(`live.clickHeld('${head}')`)
      near((await evaluate(shape)).panel, back.panel, 1, 'turns round again')
      assert.equal(await evaluate(`!!live.q('${content}')`), true, 'the content stays while it closes')
      await evaluate('live.release()')
      await wait(`!live.q('${content}') && !live.q('.ic-reveal')`, 'gone')
      assert.deepEqual([await evaluate(still), await evaluate("live.rect('[data-testid=live-run-block]').h"), await evaluate(`live.q('${head}').ariaExpanded`)], [top, closed, 'false'])
    }
  }))

renderTest('#462 a reader who scrolled up keeps the head in place too, one at the bottom keeps the bottom', options,
  signal => withLiveRun(signal, { history: 30 }, async ({ evaluate, wait, emit, frames }) => {
    emit(reasoning, { type: 'text.delta', text: '月相日历的组件已经读完。\n\n'.repeat(12) })
    const chat = "live.q('[data-testid=chat-messages]')"
    const gap = `Math.abs(${chat}.scrollHeight - ${chat}.scrollTop - ${chat}.clientHeight)`
    await wait(`!!live.q('${THINKING}') && live.block().textContent.includes('已经读完') && ${gap} <= 1`)

    await waitCssSettled(evaluate, '[data-testid=live-reply-task] .ic-task-action')
    await evaluate(`live.clickHeld('${THINKING}')`)
    for (const ms of [40, 100, 200]) {
      await evaluate(`live.seek(${ms})`)
      await frames(2)
      assert.ok(await evaluate(gap) <= 1, `follows the bottom at ${ms}`)
    }
    await evaluate(`live.release()`)
    await wait("live.q('.ic-reveal').dataset.motion === 'idle'")
    await evaluate(`live.q('${THINKING}').click()`)
    await wait("!live.q('.ic-reveal')")

    await evaluate(`${chat}.scrollTop -= 200`)
    await wait("!!live.q('[data-testid=jump-to-bottom]')")
    await frames(2)
    const top = await evaluate(`live.rect('${THINKING}').y`)
    await evaluate(`live.clickHeld('${THINKING}')`)
    for (const ms of [40, 100, 200]) {
      await evaluate(`live.seek(${ms})`)
      await frames(2)
      near(await evaluate(`live.rect('${THINKING}').y`), top, 0.5, `at ${ms}`)
    }
    await evaluate('live.release()')
  }))

renderTest('#462 a finished call replaces the stationary dots in place, with nothing left looping', options,
  signal => withLiveRun(signal, {}, async ({ evaluate, wait, emit }) => {
    const ICON = `${PILL} .ic-icon-swap`
    emit(started('read', 'read_file'))
    await wait(`!!live.q('${PILL}[data-status=running]')`)
    await waitCssSettled(evaluate, PILL)
    const at = await evaluate(`live.rect('${ICON}')`)
    const strip = "live.loops(live.q('[data-testid=tool-strip]'))"
    assert.deepEqual([at.w, at.h, await evaluate(`live.loops(live.q('${ICON}'))`)], [18, 18, 9])
    await evaluate('live.hold()')
    emit(completed('read'))
    await wait(`!!live.q('${PILL}[data-status=done]')`)
    for (const ms of [0, 40, 80, 140, 240]) {
      await evaluate(`live.seek(${ms})`)
      const [out, into] = await evaluate(cell(ICON))
      assert.deepEqual([out.side, out.hidden, out.ms, into.side], ['is-out', true, 80, 'is-in'])
      if (ms === 0) assert.equal(out.opacity, 1)
      if (ms === 40) assert.ok(out.opacity > 0 && out.opacity < 1)
      if (ms >= 80) assert.equal(out.opacity, 0)
      assert.deepEqual(await evaluate(`live.rect('${ICON}')`), at)
    }
    await evaluate('live.release()')
    await wait(`!live.q('${ICON} .is-out')`)
    assert.deepEqual([await evaluate(strip), await evaluate(`live.q('${ICON}').children.length`)], [0, 1])
  }))

renderTest('#462 reduced motion: lines, icons and panels are simply there, and simply gone', options,
  signal => withLiveRun(signal, { motion: 'reduce' }, async ({ evaluate, wait, emit }) => {
    await evaluate(`(() => {
      window.leftovers = 0
      new MutationObserver(() => { leftovers += document.querySelectorAll('.is-out, [data-motion=expanding], [data-motion=collapsing]').length })
        .observe(document.body, { childList: true, subtree: true, attributes: true })
    })()`)
    emit(reasoning, started('read', 'read_file'), completed('read'), started('test', 'run_tests'))
    await wait("live.line() === '正在调用工具 run_tests…'")
    const plain = `(sel => { const css = getComputedStyle(live.q(sel)); return [css.opacity, css.transform, css.filter] })`
    const settled = ['1', 'none', 'none']
    assert.deepEqual(await evaluate(`${plain}('${TEXT} > *')`), settled)
    assert.deepEqual(await evaluate(`${plain}('${PILL} .ic-icon-swap > *')`), settled)
    assert.equal(await evaluate('live.loops(live.block())'), 0)

    for (const [head, content] of [[THINKING, '[data-testid=live-thinking-content]'], [PILL, '[data-testid=tool-detail]']]) {
      // Read in the same task as the click: there is no frame in between.
      const opened = await evaluate(`(async () => { live.q('${head}').click(); await null; const el = live.q('.ic-reveal'), css = getComputedStyle(el)
        return [css.opacity, css.maxHeight, el.dataset.motion, el.inert, el.getBoundingClientRect().height === el.scrollHeight || el.getBoundingClientRect().height > 40] })()`)
      assert.deepEqual(opened, ['1', 'none', 'idle', false, true], head)
      assert.equal(await evaluate(`(async () => { live.q('${head}').click(); await null; return !!live.q('${content}') || !!live.q('.ic-reveal') })()`), false, head)
    }
    assert.equal(await evaluate('leftovers'), 0, 'no half-way state was ever in the page')
  }))
