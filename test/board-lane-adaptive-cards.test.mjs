// @tier render @area board
// Cards of the desktop board follow the width of their lane, and the divider beside them says where it really is. Real
// kernel, Chromium and pointer. How many lines a text takes depends on the fonts of the machine, so that is measured on the
// page and never written down here. The range of the divider itself is covered by k576-split-narrow-board.
import assert from 'node:assert/strict'
import { BOARD_WIDTH_MIN, SPLIT_BOARD_MIN, SPLIT_CHAT_MIN, SPLIT_HANDLE_WIDTH } from '../frontend/src/lib/board-view.js'
import { openCoreDb } from '../src/core/db.mjs'
import { cardFacts, seedBoard, splitPage, startWork } from './helpers/board-split-page.mjs'
import { settleFrames } from './helpers/deterministic.mjs'
import { openPhonePage, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest, rpc } from './helpers/real-render.mjs'
import { useWideFont } from './helpers/render-matrix.mjs'

const options = { skip: !findChromium() && 'no Chromium/Chrome binary found', timeout: 110_000 }
const SIDEBAR = 252
const SHIFT = 8

const boardTest = (name, body) => renderTest(name, options, signal => withPhonePage(signal, seedBoard, async page => {
  startWork(page.dataDir)
  const facts = async id => {
    const got = await page.evaluate(cardFacts(id))
    const at = `${id} in a lane of ${got.lane}px`
    assert.deepEqual([got.outside, got.sideways], [[], []], `${at}: nothing sticks out of the card or its lane`)
    assert.ok(got.phase && !got.phaseCut, `${at}: the phase is there, in full`)
    assert.ok(got.small.every(size => size === undefined || size === null || size === 12), `${at}: small print stays at 12px ${got.small}`)
    for (const text of [got.title, got.progress]) {
      if (text) assert.equal(text.shown, Math.min(text.limit, text.whole), `${at}: as many lines as the lane allows and the text needs ${JSON.stringify(text)}`)
    }
    assert.ok(got.progressTexts <= 1, `${at}: the summary or the full text, not both`)
    return got
  }
  await body({ ...page, ...splitPage(page), facts })
}))

boardTest('divider: says how far it can go and where it is, also while it moves', async ({ size, load, drag, sizes, handle, stored, press, click }) => {
  await size(2560, 1440)
  await load()
  const room = 2560 - SIDEBAR
  const max = room - BOARD_WIDTH_MIN - SPLIT_HANDLE_WIDTH
  assert.deepEqual(await handle(), [SPLIT_CHAT_MIN, max, 410], 'the default split')

  const seen = []
  const watch = async () => {
    const { chat } = await sizes()
    assert.deepEqual(await handle(), [SPLIT_CHAT_MIN, max, chat], 'the width on the page')
    seen.push(chat)
  }
  await drag([300, 300, 500, 471, 1, 1, 100, 400], watch)
  assert.deepEqual(seen, [710, 1010, 1510, 1981, 1982, 1983, 2083, max].map(width => Math.min(width, max)))
  assert.equal(await stored(), String(max))
  await drag([-1000, -1000], watch)
  assert.equal((await sizes()).chat, SPLIT_CHAT_MIN)

  await press('ArrowRight')
  await press('ArrowRight', SHIFT)
  assert.deepEqual([await handle(), await stored()], [[SPLIT_CHAT_MIN, max, SPLIT_CHAT_MIN + 16 + 64], '440'])
  await press('Home')
  assert.deepEqual([await handle(), await stored()], [[SPLIT_CHAT_MIN, max, 410], null])
  await drag([700], watch)
  await click(2)
  assert.deepEqual([await handle(), await stored()], [[SPLIT_CHAT_MIN, max, 410], null], 'a double click brings the default back')
})

boardTest('divider: a smaller window narrows the chat, and a press without a drag leaves the stored width alone', async ({ size, load, sizes, handle, stored, click, settle, evaluate }) => {
  await size(2560, 1440)
  await load(1900)
  assert.deepEqual([await sizes(), await handle()], [{ chat: 1900, board: 402 }, [360, 2022, 1900]])
  for (const [width, chat, max] of [[1440, 902, 902], [1280, 742, 742], [861, 360, 360]]) {
    await size(width, 900)
    await settle()
    assert.deepEqual([(await sizes()).chat, await handle()], [chat, [360, max, chat]], `${width}px`)
    assert.equal(await evaluate('document.documentElement.scrollWidth - innerWidth'), 0)
    await click()
    assert.equal(await stored(), '1900', `${width}px`)
  }
  await size(2560, 1440)
  await settle()
  assert.deepEqual([(await sizes()).chat, await handle()], [1900, [360, 2022, 1900]], 'and it is back in the large window')
})

boardTest('cards: type, lines and spacing follow the lane, whole at every width', async ({ size, load, board, pick, facts, evaluate, settle }) => {
  await size(2560, 1440)
  await load()
  const look = async width => {
    await board(width)
    if (width < SPLIT_BOARD_MIN) await pick('active')
    return facts('td-run')
  }
  const brief = ({ size: title, title: { limit }, padding, gap, phasePadding }) => ({ title, limit, padding, gap, phasePadding })
  // Four lanes: narrow, as wide as in a 1440px window, and in a large one.
  const small = await look(640)
  assert.deepEqual(brief(small), { title: 13, limit: 3, padding: '8px', gap: '8px', phasePadding: '4px 6px' })
  const middle = await look(900)
  assert.deepEqual(brief(middle), { title: 14, limit: 3, padding: '12px', gap: '8px', phasePadding: '4px 8px' })
  assert.match(middle.progress.text, /^.{9}…$/)
  const wide = await look(1892)
  assert.deepEqual(brief(wide), { title: 16, limit: 5, padding: '14px 16px', gap: '10px', phasePadding: '4px 9px' })
  assert.match(wide.progress.text, /^已补齐.*回归测试$/)
  assert.ok(wide.title.shown > middle.title.shown, `a wide lane shows more of a long title ${JSON.stringify([middle.title, wide.title])}`)
  // One lane in a narrow board is as wide as a roomy one of four, and still compact.
  const narrow = await look(300)
  assert.deepEqual([narrow.lane, narrow.title.limit, narrow.progress.limit], [284, 3, 1])
  assert.ok(narrow.size >= 13 && narrow.size < 13.5 && parseFloat(narrow.gap) <= 8, JSON.stringify(narrow))

  // No jump in between: a lane that grows by a few pixels never makes the type smaller, or larger by more than a trace.
  // The narrowest lanes gain 1px of type over 8px of width, the others need 80px for it.
  for (const [from, to, step] of [[300, 419, 17], [640, 1942, 62]]) {
    let last = await look(from)
    for (let width = from + step; width <= to; width += step) {
      const next = await look(width)
      const grown = next.size - last.size
      assert.ok(grown >= 0 && grown <= (next.lane - last.lane) / (last.lane > 200 ? 60 : 7), `${width}px: ${last.size} -> ${next.size}`)
      assert.ok(parseFloat(next.padding) >= parseFloat(last.padding) && next.title.limit >= last.title.limit, `${width}px`)
      last = next
    }
  }

  // Two folded lanes leave the room to the others, and the cards take it.
  const before = await look(900)
  for (const lane of ['todo', 'done']) await evaluate(`document.querySelector('[data-testid=lane-fold-${lane}]').click()`)
  await settle()
  const two = await facts('td-run')
  assert.ok(two.lane > before.lane + 150 && two.size > 15.5 && two.title.limit === 4 && two.progress.limit === 2, JSON.stringify(two))
  for (const id of ['td-review', 'td-failed']) await facts(id)
})

boardTest('cards: the narrowest lanes leave out the kind of a running card, never a phase', async ({ size, load, board, pick, facts, evaluate }) => {
  await size(2560, 1440)
  for (const locale of ['zh', 'en']) {
    await load(null, { locale })
    if (locale === 'en') await useWideFont(evaluate) // the longest labels, as wide as on Linux
    const kinds = async width => {
      await board(width)
      const seen = {}
      for (const id of ['td-run', 'td-check', 'td-export', 'td-plan', 'td-review', 'td-failed']) seen[id] = Boolean((await facts(id)).kind)
      return seen
    }
    // A code card never names its kind.
    const always = { 'td-export': true, 'td-plan': false, 'td-review': false, 'td-failed': false }
    assert.deepEqual(await kinds(500), { 'td-run': false, 'td-check': false, ...always }, `${locale}: narrowest`)
    assert.deepEqual(await kinds(900), { 'td-run': true, 'td-check': true, ...always }, `${locale}: default`)
    // Nothing sticks out on the way from one to the other either.
    for (const width of [620, 680, 720, 740, 750, 760, 774]) {
      await board(width)
      for (const id of ['td-run', 'td-check']) await facts(id)
    }
    // One lane is wide enough for all of it.
    await board(BOARD_WIDTH_MIN)
    await pick('active')
    for (const id of ['td-run', 'td-check']) assert.ok((await facts(id)).kind, `${locale}: ${id} in one lane`)
  }
})

boardTest('cards: the copy that flies to another lane looks like the card at every width', async ({ size, load, board, settle, evaluate, wait, kernel, dataDir, send }) => {
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  await size(2560, 1440)
  await load()
  const db = openCoreDb({ dataDir })
  // Everything that shows in a card: type, spacing, and where each part of it is. Animations of the running card aside.
  const compare = `(() => {
    const card = document.querySelector('[data-flip-id=td-flight]'), ghost = document.querySelector('[data-ghost-of=td-flight]')
    const PROPS = ['fontSize', 'lineHeight', 'fontWeight', 'padding', 'gap', 'display', 'whiteSpace', 'webkitLineClamp', 'borderWidth', 'letterSpacing']
    const read = root => [root, ...root.querySelectorAll('*')].filter(el => !el.closest('.ic-card-beam, .ic-card-orb, .ic-card-live-icon')).map(el => {
      const css = getComputedStyle(el), r = el.getBoundingClientRect()
      const name = [...el.classList].filter(name => name !== 'ic-flip-ghost').join(' ') || el.tagName
      return { look: [name, ...PROPS.map(prop => css[prop])].join(' | '), at: [r.x, r.y, r.width, r.height] }
    })
    const [a, b] = [read(card), read(ghost)]
    return { parts: a.length === b.length ? a.length : 0, title: getComputedStyle(ghost.querySelector('.ic-todo-card-title')).fontSize, different: a.map((part, i) => [part, b[i]]).filter(([x, y]) => x.look !== y?.look || x.at.some((n, i) => Math.abs(n - y.at[i]) > 0.5)) }
  })()`
  try {
    let archived = false
    const move = async (phase, lane) => {
      await evaluate(`window.flight = null; new MutationObserver((_, o) => {
        const ghost = document.querySelector('[data-ghost-of=td-flight]')
        if (!ghost) return
        o.disconnect()
        window.flight = ghost.getAnimations()[0]
        flight.pause()
      }).observe(document.body, { childList: true })`)
      db.updateTodo('td-flight', { phase })
      archived = !archived
      await rpc(kernel.base, 'archive-topic', { topicId: 'spare', archived }) // the page reads the state again
      await wait("window.flight?.playState === 'paused'", `the flight to ${lane}`)
      await evaluate('flight.currentTime = flight.effect.getTiming().duration - 0.01')
      await settleFrames(evaluate)
      const got = await evaluate(compare)
      await evaluate('flight.finish()')
      await wait("!document.querySelector('.ic-flip-ghost')", 'the copy is gone')
      return got
    }
    const lanes = [['building', 'active'], ['review', 'review']]
    for (const [width, title] of [[640, '13px'], [900, '14px'], [1300, null], [1942, '16px']]) {
      await board(width)
      for (const [phase, lane] of lanes) {
        const { parts, different, title: size } = await move(phase, lane)
        assert.ok(parts > 15, `${parts} parts`)
        assert.deepEqual(different, [], `${width}px to ${lane}`)
        if (title) assert.equal(size, title)
      }
      await settle()
    }
  } finally {
    db.close()
  }
})

boardTest('phone: no divider, and the cards keep the sizes they have', async page => {
  const { size, evaluate, go, wait } = page
  await size(390, 844)
  await go('&welcome=0')
  await openPhonePage(page, 'board')
  await wait("!!document.querySelector('[data-testid=lane-switch-active]')")
  await evaluate("document.querySelector('[data-testid=lane-switch-active]').click()")
  await wait("!!document.querySelector('[data-testid=todo-card-td-run]')")
  await settleFrames(evaluate, 4)
  assert.equal(await evaluate("!!document.querySelector('.ic-split-handle')?.getClientRects().length"), false)
  assert.equal(await evaluate("getComputedStyle(document.querySelector('.ic-kanban-col')).containerType"), 'normal')
  const { size: title, title: { limit }, padding, gap, phasePadding, small, progress } = await page.facts('td-run')
  assert.deepEqual({ title, limit, padding, gap, phasePadding, small }, { title: 14, limit: 3, padding: '12px', gap: '8px', phasePadding: '4px 8px', small: [12, 12, 12] })
  assert.match(progress.text, /^.{9}…$/)
})
