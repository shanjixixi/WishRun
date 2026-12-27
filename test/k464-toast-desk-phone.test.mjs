// @tier render @area shell cards
// #464 A toast over the Wish Desk covers neither 「back to list」 nor the buttons that decide, on a phone and on a desktop,
// for a short message and a long one, with and without a bar above the card. Fixture data is fictional.
import assert from 'node:assert/strict'
import { withDesk } from './helpers/k461-desk.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const skip = !findChromium() && '未找到 Chromium 或 Chrome'
const LONG = '数据库忙：数据目录所在的磁盘只剩 12 MB，先清理空间再重试。已经写好的答案还在卡片里，不会丢失，稍后可以再提交一次。'
const BUTTONS = ['deck-back-to-list', 'deck-btn-submit', 'deck-btn-put-aside', 'deck-btn-decline', 'deck-close-btn', 'deck-refresh-btn', 'deck-tab-open', 'deck-tab-put-aside', 'deck-tab-closed', 'deck-arrival-jump', 'deck-arrival-dismiss']

// Toasts stay for as long as the test looks at them.
const keepToasts = `(() => {
  const set = window.setTimeout
  window.setTimeout = (fn, ms, ...args) => ms === 4200 ? 0 : set(fn, ms, ...args)
})()`
const FACTS = `(() => {
  const box = el => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom } }
  const meet = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
  const toast = [...document.querySelectorAll('.ic-toast')].filter(el => el.offsetHeight).map(box)
  const shown = ${JSON.stringify(BUTTONS)}.filter(id => byId(id)?.offsetHeight)
  const mid = el => { const r = box(el); return document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2) }
  return {
    toast, shown,
    covered: shown.filter(id => toast.some(t => meet(t, box(byId(id))))),
    blocked: shown.filter(id => mid(byId(id))?.closest('.ic-toasts')),
    back: byId('deck-back-to-list')?.offsetHeight ? box(byId('deck-back-to-list')) : null, body: box(byId('deck-body')),
    // The box around them scrolls and cuts off what is outside of it: 28px of shadow beside a toast, 38px below, a little less to the edge of a phone.
    room: (b => toast.every(t => t.left - b.left >= 24 && b.right - t.right >= Math.min(24, innerWidth - t.right) && b.bottom - t.bottom >= 38))(box(document.querySelector('.ic-toasts'))),
    inside: toast.every(t => t.left >= 0 && t.right <= innerWidth && t.bottom <= innerHeight), wide: document.documentElement.scrollWidth > innerWidth,
  }
})()`

const ARRIVED = "toasts().length > 0 && document.getAnimations().every(a => !a.effect.target.closest('.ic-toasts') || a.playState === 'finished')"

const deskTest = (name, body) => renderTest(name, { skip, timeout: 110_000 }, async signal => {
  assert.deepEqual(await withDesk(signal, async desk => {
    await desk.send('Page.addScriptToEvaluateOnNewDocument', { source: keepToasts })
    await body(desk)
  }), [], '页面没有报错')
})

for (const [width, height, locale] of [[390, 844, 'zh'], [320, 568, 'zh'], [320, 568, 'en'], [844, 390, 'zh']]) {
  deskTest(`#464 手机 ${width}×${height} ${locale}：提交后的提示不遮「返回列表」和拍板按钮，长提示、多出一条横幅、回到列表时也一样`, async ({ core, project, topic, cards, answers, evaluate, wait, size, motion, open, click, settle }) => {
    cards(['离线包按什么切分', '观测点图标用哪一套', '数据源换不换'])
    await motion('no-preference')
    await size(width, height)
    await open({ locale })
    await evaluate("document.querySelector('.ic-deck-row-main').click()")
    await wait("!!byId('deck-back-to-list')?.offsetHeight")
    const look = async what => {
      await wait(ARRIVED, what)
      await settle()
      const facts = await evaluate(FACTS)
      assert.deepEqual([facts.covered, facts.blocked, facts.inside, facts.room, facts.wide], [[], [], true, true, false], `${what}: ${JSON.stringify(facts)}`)
      return facts
    }

    // ── A short one, after the first answer.
    await click('deck-opt-q-a')
    await click('deck-btn-submit')
    const short = await look('已拍板')
    assert.deepEqual(short.shown.slice(0, 2), ['deck-back-to-list', 'deck-btn-submit'])
    assert.ok(Math.abs(short.toast[0].top - short.back.bottom - 8) < 0.6, JSON.stringify(short))

    // ── A long one: the kernel refuses the next answer.
    answers.refuse('resolve-card', LONG)
    await click('deck-opt-q-a')
    await click('deck-btn-submit')
    await wait(`toasts().some(text => text.includes('数据库忙'))`)
    await look('被拒绝')

    // ── A new card arrives: its bar pushes the card down, the toasts go with it.
    await core.orchestrator.createCard({ kind: 'note', caller: 'chief', projectId: project.id, topicId: topic.id, title: '星表已经更新' })
    await wait("!!byId('deck-new-arrival-pill')")
    await evaluate("document.querySelector('.ic-deck-card').scrollTop = 0") // a very low window scrolls the whole card
    const pushed = await look('新到达')
    assert.ok(pushed.back.top > short.back.top + 20, '横幅把返回按钮推下去了')
    assert.ok(pushed.shown.includes('deck-arrival-dismiss'))
    await click('deck-arrival-dismiss')
    await wait("!byId('deck-new-arrival-pill')")
    await look('横幅收起')

    // ── Back on the list there is no such button: the toasts take the room again.
    await click('deck-back-to-list')
    await wait("!byId('deck-back-to-list').offsetHeight")
    const list = await look('列表')
    assert.ok(Math.abs(Math.min(...list.toast.map(t => t.top)) - list.body.top - 8) < 0.6, JSON.stringify(list))
    await click('deck-close-btn')
    await wait("!byId('card-deck-stage')")
    assert.equal(await evaluate("document.querySelector('.ic-shell').style.getPropertyValue('--deck-head-end')"), '', '关掉许愿台后不留变量')
  })
}

deskTest('#464 桌面许愿台：提示不遮拍板按钮、页签、刷新和关闭；离场中的提示被下一条顶掉时不会再闪出来', async ({ cards, evaluate, wait, size, motion, open, click, settle }) => {
  cards(['离线包按什么切分', '观测点图标用哪一套', '数据源换不换'])
  await motion('no-preference')
  await size(1280, 800)
  await open()
  for (let n = 0; n < 2; n++) {
    await click('deck-opt-q-a')
    await click('deck-btn-submit')
    await wait(`toasts().length === ${n + 1}`)
  }
  await wait(ARRIVED)
  await settle()
  const facts = await evaluate(FACTS)
  assert.equal(facts.toast.length, 1, '普通提示只显示最后一条')
  assert.deepEqual([facts.covered, facts.blocked, facts.inside, facts.room, facts.wide], [[], [], true, true, false], JSON.stringify(facts))

  // The older one is hidden. Told to leave, it has nothing to show and goes at once; the newer one leaves for all to see.
  const [older, newer] = await evaluate('toasts()')
  await evaluate(`window.flashes = []; new MutationObserver(() => {
    for (const el of document.querySelectorAll('.ic-toast.is-leaving')) if (el.offsetHeight && el.innerText.includes(${JSON.stringify(older)})) flashes.push(el.innerText)
  }).observe(document.querySelector('.ic-toasts'), { subtree: true, childList: true, attributes: true })
    for (const b of document.querySelectorAll('.ic-toast button')) b.click()`)
  assert.deepEqual(await evaluate("[...document.querySelectorAll('.ic-toast')].map(el => [el.querySelector('.ic-toast-text').textContent, el.classList.contains('is-leaving')])"), [[newer, true]])
  await wait("!document.querySelector('.ic-toast')")
  assert.deepEqual(await evaluate('flashes'), [])
})
