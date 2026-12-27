// @tier render @area cards
// #461 A handled card leaves the Wish Desk in two beats, in a real browser: the tick comes with the yes of the kernel, the
// row closes because the card is no longer listed, whichever of the two is first. A phone shows the tick on the button.
// When a beat ends is up to the test (helpers/k461-desk.mjs); the frames in between are read by setting the clock of the
// animations. Fixture data is fictional.
import assert from 'node:assert/strict'
import { settleFrames } from './helpers/deterministic.mjs'
import { BEATS, withDesk } from './helpers/k461-desk.mjs'
import { findChromium, renderTest, waitFor } from './helpers/real-render.mjs'

const skip = !findChromium() && '未找到 Chromium 或 Chrome'
const q = JSON.stringify
const deskTest = (name, body, options) => renderTest(name, { skip, timeout: 90_000 }, async signal => {
  assert.deepEqual(await withDesk(signal, body, options), [], '页面没有报错')
})

const SUBMIT = "byId('deck-btn-submit')"
const TITLE_FOCUSED = "document.activeElement === byId('deck-card-title')"
// The rows as they are drawn, with their distance from the top of the list, after `ms` of the animation.
const FRAME = ms => `(() => {
  for (const a of document.getAnimations()) {
    if (!a.effect.target.closest?.('.ic-deck-list')) continue
    a.pause()
    a.currentTime = ${ms}
  }
  const top = byId('deck-list').getBoundingClientRect().top
  return [...document.querySelectorAll('.ic-deck-row')].map(el => {
    const r = el.getBoundingClientRect()
    return { top: Math.round((r.top - top) * 10) / 10, height: Math.round(r.height * 10) / 10, opacity: Number(getComputedStyle(el).opacity) }
  })
})()`

deskTest('#461 桌面：请求在途按钮不丢焦点也不重复提交；推送先于回执时行先留住，回执到了才出对勾，再收拢补位', async ({ cards, answers, calls, evaluate, wait, size, motion, open, click, press, shortcut, core }) => {
  const [first, second, third] = cards(['离线包按什么切分', '观测点图标用哪一套', '数据源换不换'])
  await motion('no-preference')
  await size(1280, 800)
  await open()
  await evaluate('beats.hold = true')
  await click('deck-opt-q-a')
  const width = `${SUBMIT}.getBoundingClientRect().width`
  const idle = await evaluate(width)
  const still = await evaluate(FRAME(0))
  assert.deepEqual(still.map(r => r.height), [44, 44, 44])

  // ── On its way: busy, focused, as wide as before, and it cannot be sent again by click, Enter, Space or shortcut.
  const request = answers.park('resolve-card')
  await click('deck-btn-submit')
  await request.waitEntered()
  await wait(`${SUBMIT}.getAttribute('aria-busy') === 'true'`)
  assert.deepEqual(await evaluate(`[${SUBMIT}.getAttribute('aria-disabled'), ${SUBMIT}.disabled, document.activeElement === ${SUBMIT}, !!${SUBMIT}.querySelector('.is-on .ic-spin'), ${width}]`), ['true', false, true, true, idle])
  await evaluate(`${SUBMIT}.click(); byId('deck-opt-q-b').click(); byId('deck-btn-put-aside').click()`)
  await press('Enter', { vk: 13, text: '\r' })
  await press(' ', { code: 'Space', vk: 32, text: ' ' })
  await shortcut('Enter')
  await shortcut('2')
  await settleFrames(evaluate)
  assert.deepEqual([calls('resolve-card').length, calls('put-aside-card').length], [1, 0])
  assert.equal(await evaluate("byId('deck-opt-q-a').dataset.selected"), 'true')
  assert.deepEqual(await evaluate('[leaving(), ticks]'), [[], []], '回执之前没有任何确认')

  // ── The kernel has said yes: the next card is up at once, the row stands with its tick.
  request.release()
  await wait(`shown() === ${q(second)}`)
  assert.equal(await evaluate(TITLE_FOCUSED), true, '焦点在新卡标题上')
  await wait(`leaving().join() === ${q(`${first} own tick`)}`)
  assert.deepEqual(await evaluate('[rows(), beats.live()]'), [[second, third], [BEATS.own]])
  assert.equal(await evaluate(`(el => el.inert && el.getAttribute('aria-hidden') === 'true' && !el.querySelector('button, [tabindex], [data-testid]'))(document.querySelector('[data-leaving-id]'))`), true)

  // ── The two beats: nothing moves for 140ms, then the row closes and the others follow, without a jump, within 360ms.
  const timing = await evaluate(`(t => [t.delay, t.duration, t.endTime, t.fill])(document.querySelector('[data-leaving-id]').getAnimations().find(a => a.transitionProperty === 'height').effect.getComputedTiming())`)
  assert.deepEqual(timing, [140, 220, 360, 'backwards'])
  assert.deepEqual((await evaluate(FRAME(0))).map(r => r.top), still.map(r => r.top))
  assert.deepEqual((await evaluate(FRAME(140))).map(r => [r.top, r.height, r.opacity]), still.map(r => [r.top, r.height, 1]))
  const path = []
  for (let ms = 150; ms <= 360; ms += 10) path.push(await evaluate(FRAME(ms)))
  assert.ok(path.every(([gone, next, last], i) => {
    const before = i ? path[i - 1] : still
    const step = before[1].top - next.top
    return gone.height <= before[0].height && step >= 0 && step < 12 && Math.abs(last.top - next.top - 44) < 0.2 && Math.abs(next.top - gone.top - gone.height) < 0.2
  }), `逐帧靠拢：${q(path)}`)
  assert.ok(path[3][1].top > still[0].top && path[3][1].top < still[1].top, '途中有中间位置')
  assert.deepEqual([path.at(-1)[0].height, path.at(-1)[0].opacity, path.at(-1)[1].top], [0, 0, still[0].top], '360ms 时已经到位')
  assert.equal(await evaluate('beats.end(360)'), true)
  await wait('leaving().length === 0')
  assert.deepEqual((await evaluate(FRAME(0))).map(r => r.top), still.slice(0, 2).map(r => r.top), '收走时没有第二次移动')

  // ── The event before the answer: the next card is up at once, the row waits and gets its tick later, in its place.
  const answer = answers.hold('resolve-card')
  await wait(`!${SUBMIT}.disabled`)
  await click('deck-opt-q-a')
  await click('deck-btn-submit')
  await answer.waitEntered()
  await wait(`shown() === ${q(third)} && leaving().join() === ${q(`${second} own`)}`)
  assert.equal(await evaluate(`ticks.includes(${q(second)})`), false, '列表先少了一行，也不提前打勾')
  answer.release()
  await wait(`leaving().join() === ${q(`${second} own tick`)}`)
  await wait("toasts().includes('已拍板：观测点图标用哪一套')")
  assert.deepEqual(await evaluate(`[beats.live(), beats.started, toasts().length, shown(), ${TITLE_FOCUSED}]`), [[360], [360, 360], 2, third, true], '两张两个计时器、两条提示')
  assert.equal(calls('resolve-card').length, 2)
  assert.equal(core.db.getCard(second).status, 'resolved')
  await evaluate('beats.end(360)')
  await wait('leaving().length === 0 && beats.live().length === 0')
  await wait("byId('deck-announcement').innerText === '还剩 1 张待拍板。'")
})

deskTest('#461 桌面：连续处理两张各走各的；只靠重新读列表也一样；最后一张收完后焦点在空态标题，空态不跳位', async ({ cards, answers, evaluate, wait, size, motion, open, click, silent }) => {
  const [a, b, c] = cards(['离线包按什么切分', '观测点图标用哪一套', '数据源换不换'])
  await motion('no-preference')
  await size(1280, 800)
  await open()
  await evaluate('beats.hold = true')
  const submit = async id => {
    await click(`deck-row-${id}`)
    await wait(`shown() === ${q(id)}`)
    await click('deck-opt-q-a')
    await click('deck-btn-submit')
  }
  // The first answer is still on its way when the second card is sent.
  const slow = answers.park('resolve-card')
  await submit(a)
  await slow.waitEntered()
  await submit(b)
  await wait(`leaving().join() === ${q(`${b} own tick`)}`)
  assert.deepEqual(await evaluate('rows()'), [a, c], '还没回执的那张仍在列表里')
  slow.release()
  await wait(`leaving().join() === ${q([`${a} own tick`, `${b} own tick`].join())}`, '两行各在原位')
  assert.deepEqual(await evaluate('[rows(), beats.live()]'), [[c], [360, 360]])
  await evaluate('beats.end(360)')
  await wait(`leaving().join() === ${q(`${a} own tick`)}`, '先处理的先收走，另一行不受影响')
  await evaluate('beats.end(360)')
  await wait('leaving().length === 0')

  // No event at all: the list is read again after the answer, and the row leaves just the same. It is the last card.
  silent(true)
  await submit(c)
  await wait(`!!byId('deck-empty-state') && leaving().join() === ${q(`${c} own tick`)}`)
  const title = "(r => [r.left, r.top, r.width])(document.querySelector('.ic-deck-empty-title').getBoundingClientRect())"
  assert.equal(await evaluate("document.activeElement === document.querySelector('.ic-deck-empty-title')"), true)
  const at = await evaluate(title)
  await evaluate('beats.end(360)')
  await wait("!byId('deck-side')")
  assert.deepEqual(await evaluate(title), at, '左栏收走时空态原地不动')
  assert.equal(await evaluate("document.activeElement === document.querySelector('.ic-deck-empty-title')"), true)
  assert.deepEqual(await evaluate("[byId('deck-announcement').innerText, beats.live()]"), ['', []])
})

deskTest('#461 桌面：提交失败不打勾不收行，按钮和焦点都在；别处处理的只收拢；抢先被别处处理时也不打勾', async ({ core, cards, answers, calls, evaluate, wait, size, motion, open, click, press }) => {
  const [a, b, c, d] = cards(['离线包按什么切分', '观测点图标用哪一套', '数据源换不换', '要不要动效'])
  const elsewhere = id => core.orchestrator.resolveCard({ cardId: id, offerId: core.db.getCard(id).offerId, answers: [{ questionId: 'q', optionIds: ['a'] }], caller: 'user' })
  await motion('no-preference')
  await size(1280, 800)
  await open()
  await evaluate('beats.hold = true')
  await click('deck-opt-q-a')
  answers.refuse('resolve-card', '数据库忙，请稍后再试')
  await click('deck-btn-submit')
  await wait("toasts().some(text => text.includes('数据库忙')) && !byId('deck-btn-submit').hasAttribute('aria-busy')")
  assert.deepEqual(await evaluate(`[rows(), shown(), leaving(), ticks, beats.started, ${SUBMIT}.disabled, ${SUBMIT}.hasAttribute('aria-disabled'), document.activeElement === ${SUBMIT}, byId('deck-opt-q-a').dataset.selected]`),
    [[a, b, c, d], a, [], [], [], false, false, true, 'true'])
  // The same key press sends it again.
  await press('Enter', { vk: 13, text: '\r' })
  await wait(`leaving().join() === ${q(`${a} own tick`)}`)
  assert.equal(calls('resolve-card').length, 2)
  await evaluate('beats.end(360)')
  await wait('leaving().length === 0')

  // Handled elsewhere: the card being read, and one that is only listed. No tick, no first beat.
  await evaluate('ticks.length = 0')
  await wait(`shown() === ${q(b)}`)
  await elsewhere(b)
  await wait(`leaving().join() === ${q(`${b} plain`)} && shown() === ${q(c)} && ${TITLE_FOCUSED}`)
  await elsewhere(d)
  await wait(`leaving().join() === ${q([`${b} plain`, `${d} plain`].join())}`)
  assert.deepEqual(await evaluate(`[beats.live(), document.querySelector('[data-leaving-id]').getAnimations().filter(a => a.transitionProperty === 'height').map(a => [a.effect.getComputedTiming().delay, a.effect.getComputedTiming().endTime])]`), [[220, 220], [[0, 220]]])
  await evaluate('beats.end(220), beats.end(220)')
  await wait('leaving().length === 0')

  // Sent from here, but somebody else was faster. The row goes; the answer is no.
  await wait(`!${SUBMIT}.disabled`)
  const request = answers.park('resolve-card')
  await click('deck-opt-q-b')
  await click('deck-btn-submit')
  await request.waitEntered()
  await elsewhere(c)
  await wait(`leaving().join() === ${q(`${c} own`)}`)
  request.release()
  await waitFor(() => core.db.getCard(c).resolution.optionId === 'a', '先到的那次算数')
  await wait('toasts().length > 1')
  assert.deepEqual(await evaluate('[leaving(), ticks]'), [[`${c} own`], []])
  await evaluate('beats.end(360)')
  await wait("!byId('deck-side') && beats.live().length === 0")
})

deskTest('#461 桌面：收到一半时翻页、切页签、关掉许愿台都直接到位，不留计时器', async ({ cards, evaluate, wait, size, motion, open, click, press }) => {
  const ids = cards(Array.from({ length: 53 }, (_, i) => `观测点 ${i + 1} 归到哪一组`), { age: 100 })
  await motion('no-preference')
  await size(1280, 800)
  await open()
  await evaluate('beats.hold = true')
  const handle = async () => {
    await wait(`!!shown() && !${SUBMIT}.disabled && !${SUBMIT}.hasAttribute('aria-disabled')`)
    const id = await evaluate('shown()')
    await click('deck-opt-q-a')
    await click('deck-btn-submit')
    await wait(`leaving().join() === ${q(`${id} own tick`)} && beats.live().join() === '360'`)
    // The page has been read again: what follows is the only change there is.
    await wait("!byId('deck-active-card').querySelector('[aria-busy]')")
  }
  const clean = async (where, expr) => {
    await wait(expr, where)
    assert.deepEqual(await evaluate('[leaving(), beats.live()]'), [[], []], where)
  }
  await handle()
  await wait('rows().length === 50')
  await click('deck-page-next')
  await clean('翻页', `rows().length === 2 && rows()[1] === ${q(ids.at(-1))}`)
  await handle()
  await click('deck-tab-closed')
  await clean('切页签', "byId('card-deck-stage').dataset.deckTab === 'closed' && rows().length === 2")
  await click('deck-tab-open')
  await wait('rows().length === 50')
  await handle()
  await evaluate("byId('deck-close-btn').focus()")
  await press('Escape', { vk: 27 })
  await clean('关闭', "!byId('card-deck-stage')")
  assert.equal(await evaluate('beats.started.length'), 3)
})

deskTest('#461 手机：按钮里先出 140ms 对勾再换卡，宽度不变，防误点仍是 400ms；失败不打勾；回执太慢不久等', async ({ cards, answers, calls, evaluate, wait, size, motion, open, click }) => {
  const [a, b, c, d] = cards(['离线包按什么切分', '观测点图标用哪一套', '数据源换不换', '要不要动效'])
  const [note] = cards(['第 1 批观测点已合入主干'], { kind: 'note' })
  await motion('no-preference')
  await size(390, 844)
  await open()
  await evaluate('beats.hold = true')
  await click(`deck-row-${a}`)
  await wait(`shown() === ${q(a)} && byId('deck-detail').getClientRects().length === 1`)
  const box = id => evaluate(`(r => [r.left, r.width, r.height])(byId(${q(id)}).getBoundingClientRect())`)

  // ── Refused: no tick, the same card, and it can be sent again.
  await click('deck-opt-q-a')
  const idle = await box('deck-btn-submit')
  answers.refuse('resolve-card', '数据库忙，请稍后再试')
  await click('deck-btn-submit')
  await wait("toasts().some(text => text.includes('数据库忙')) && !byId('deck-btn-submit').hasAttribute('aria-busy')")
  assert.deepEqual(await evaluate(`[shown(), ticks, beats.started, document.activeElement === ${SUBMIT}]`), [a, [], [], true])

  // ── The event is first: the card stays, although the list has let it go. The tick waits for the answer.
  const answer = answers.hold('resolve-card')
  await click('deck-btn-submit')
  await answer.waitEntered()
  await wait(`rows().join() === ${q([b, c, d, note].join())} && beats.live().join() === '140'`)
  assert.deepEqual(await evaluate(`[shown(), ${SUBMIT}.dataset.phase, ${SUBMIT}.getAttribute('aria-busy'), ticks]`), [a, 'busy', 'true', []])
  assert.deepEqual(await box('deck-btn-submit'), idle)
  answer.release()
  await wait(`${SUBMIT}.dataset.phase === 'done'`)
  assert.deepEqual(await evaluate(`[shown(), beats.live(), !!${SUBMIT}.querySelector('.ic-deck-mark-tick.is-on'), document.activeElement === ${SUBMIT}, byId('deck-opt-q-a').dataset.selected]`), [a, [140], true, true, 'true'])
  assert.deepEqual(await box('deck-btn-submit'), idle, '转圈和对勾都不改按钮的位置和大小')
  // The guard starts in a layout effect, before a MutationObserver can see the disabled button.
  // Hold the actual 400ms timer, check the next card while it is locked, then let that timer unlock it.
  assert.equal(await evaluate('beats.holdGuard = true; beats.end(140)'), true)
  await wait(`shown() === ${q(b)}`)
  assert.deepEqual(await evaluate(`[beats.live(), ${SUBMIT}.disabled]`), [[400], true])
  await evaluate(`${SUBMIT}.click()`)
  assert.equal(await evaluate('beats.holdGuard = false; beats.end(400)'), true)
  await wait(`!${SUBMIT}.disabled`)
  assert.equal(await evaluate(TITLE_FOCUSED), true)
  assert.deepEqual(await evaluate('[leaving(), beats.live()]'), [[], []], '看不见的列表不播动画')
  assert.equal(calls('resolve-card').length, 2)

  // ── The answer takes longer than the tick would: go on without one, as before.
  const late = answers.hold('resolve-card')
  await click('deck-opt-q-a')
  await evaluate('ticks.length = 0')
  await click('deck-btn-submit')
  await late.waitEntered()
  await wait("beats.live().join() === '140'")
  await evaluate('beats.end(140)')
  await wait(`shown() === ${q(c)}`)
  late.release()
  await wait("toasts().includes('已拍板：观测点图标用哪一套')")
  assert.deepEqual(await evaluate('[shown(), ticks]'), [c, []])

  // ── Back to the list while the tick is there: the list is there at once.
  await wait(`!${SUBMIT}.disabled`)
  await click('deck-opt-q-a')
  await click('deck-btn-submit')
  await wait(`${SUBMIT}.dataset.phase === 'done'`)
  await evaluate("byId('deck-back-to-list').click()")
  await wait(`byId('deck-list').getClientRects().length === 1 && rows().join() === ${q([d, note].join())}`)
  assert.deepEqual(await evaluate('beats.live().filter(ms => ms === 140)'), [])

  // ── A button without an icon, and a note that is read on its row: there the list is in sight and the row has the tick.
  await wait("!document.querySelector('[aria-disabled=\"true\"].ic-deck-row-read')")
  await click(`deck-row-read-${note}`)
  await wait(`leaving().join() === ${q(`${note} own tick`)}`)
  assert.equal(await evaluate('document.activeElement.dataset.rowId'), d, '焦点到了剩下的那一行')
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.ic-deck-group.is-leaving')].map(el => [el.inert, el.getAttribute('aria-hidden')])"), [[true, 'true']])
  assert.deepEqual((await evaluate(FRAME(140))).map(r => r.height), [54, 40])
  assert.deepEqual((await evaluate(FRAME(360))).map(r => r.height), [54, 0])
  assert.equal(await evaluate("document.querySelector('.ic-deck-group.is-leaving').getBoundingClientRect().height"), 0, '标题和间隔也收完，拿走时不再跳')
  await evaluate('beats.end(360)')
  await wait("leaving().length === 0 && !document.querySelector('.ic-deck-group.is-notes')")
})

deskTest('#461 手机：没有图标的按钮也不变宽，字还在；按钮对勾不依赖推送', async ({ cards, answers, evaluate, wait, size, motion, open, click, silent }) => {
  const [waiting] = cards(['离线包按什么切分'])
  const [first, second] = cards(['第 1 批观测点已合入主干', '第 2 批观测点已合入主干'], { kind: 'note' })
  await motion('no-preference')
  await size(390, 844)
  await open()
  await evaluate('beats.hold = true')
  await click(`deck-row-${first}`)
  await wait("byId('deck-detail').getClientRects().length === 1")
  const look = "(b => [b.getBoundingClientRect().width, b.innerText.trim(), b.dataset.phase || '', b.querySelectorAll('.is-on').length])(byId('deck-action-acknowledge'))"
  const [width, label] = await evaluate(look)
  assert.ok(label.length > 0)
  silent(true)
  const request = answers.park('resolve-card')
  await click('deck-action-acknowledge')
  await request.waitEntered()
  await wait("byId('deck-action-acknowledge').dataset.phase === 'busy'")
  assert.deepEqual(await evaluate(look), [width, label, 'busy', 1])
  request.release()
  await wait("byId('deck-action-acknowledge').dataset.phase === 'done'")
  assert.deepEqual(await evaluate(look), [width, label, 'done', 1])
  assert.deepEqual(await evaluate('[shown(), rows(), beats.live()]'), [first, [waiting, first, second], [140]])
  await evaluate('beats.end(140)')
  await wait(`shown() === ${q(second)}`)
})

deskTest('#461 减弱动态效果：没有停留，没有离场行，直接是处理后的样子', async ({ cards, evaluate, wait, size, motion, open, click }) => {
  const [a, b, c, d] = cards(['离线包按什么切分', '观测点图标用哪一套', '数据源换不换', '要不要动效'])
  await motion('reduce')
  await size(1280, 800)
  await open()
  await evaluate(`(() => {
    window.lingered = []
    new MutationObserver(() => lingered.push(...leaving())).observe(document, { subtree: true, childList: true })
  })()`)
  await click('deck-opt-q-a')
  await click('deck-btn-submit')
  await wait(`shown() === ${q(b)} && rows().join() === ${q([b, c, d].join())} && !${SUBMIT}.disabled`)
  assert.equal(await evaluate(TITLE_FOCUSED), true)
  await size(390, 844)
  await wait("byId('deck-list').getClientRects().length === 1")
  await click(`deck-row-${b}`)
  await wait(`shown() === ${q(b)} && byId('deck-detail').getClientRects().length === 1`)
  await click('deck-opt-q-a')
  await click('deck-btn-submit')
  await wait(`shown() === ${q(c)} && !${SUBMIT}.disabled`)
  assert.deepEqual(await evaluate('[lingered, beats.started]'), [[], []])
})
