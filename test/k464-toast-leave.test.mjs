// @tier render @area shell
// #464 A toast leaves the way it came: it slides out before it is taken away, the others close the gap without a jump, and
// from the first moment of leaving it can neither be pressed nor heard. Fixture data is fictional.
import assert from 'node:assert/strict'
import { settleFrames } from './helpers/deterministic.mjs'
import { EXIT_END_MS, SPOTS, TOAST_MS, copyPage, seedCopy } from './helpers/k464-page.mjs'
import { withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const skip = !findChromium() && 'no Chromium/Chrome binary found'
const q = JSON.stringify
const [MESSAGE, CODE, IMAGE] = ['message', 'code', 'image'].map(id => SPOTS[id].said.zh)
const apart = list => [...list].sort((a, b) => a.top - b.top).every((t, i, all) => !i || t.top >= all[i - 1].bottom)
const byText = list => Object.fromEntries(list.map(t => [t.text, t]))

const toastTest = (name, size, body) => renderTest(name, { skip, timeout: 90_000 }, signal => withPhonePage(signal, seedCopy, async page => {
  await page.size(...size)
  const tools = await copyPage(page, [TOAST_MS, EXIT_END_MS])
  await tools.motion('no-preference')
  await tools.open('message')
  const three = async () => {
    for (const spot of ['message', 'code', 'image']) await tools.copy(spot)
    await page.wait('film.moving() === 0')
    return byText(await page.evaluate('toasts()'))
  }
  await body({ ...page, ...tools, three })
}))

toastTest(`#464 桌面：点关闭后先滑出再移除，离场中点不到也不朗读；其余提示平滑补位，途中不重叠`, [1280, 800], async ({ evaluate, wait, three }) => {
  const still = await three()
  assert.ok(apart(Object.values(still)))
  assert.equal((await evaluate(`clock.ids(${TOAST_MS})`)).length, 3)

  // ── The one in the middle goes. Its press is answered in the same frame, and it is still there.
  const seen = []
  await evaluate(`closeOf(${q(CODE)}).click(); film.at(0)`)
  for (const ms of [0, 50, 100, 150]) {
    await evaluate(`film.at(${ms})`)
    const now = byText(await evaluate('toasts()'))
    const gone = now[CODE]
    assert.deepEqual([gone.leaving, gone.inert, gone.hidden, gone.events], [true, true, true, 'none'], `at ${ms}`)
    for (const text of [MESSAGE, IMAGE]) assert.deepEqual(now[text], still[text], `${text} waits at ${ms}`)
    seen.push({ x: gone.left - still[CODE].left, opacity: gone.opacity, y: gone.top - still[CODE].top })
  }
  assert.deepEqual([seen[0], seen[3]], [{ x: 0, opacity: 1, y: 0 }, { x: 24, opacity: 0, y: 0 }], q(seen))
  assert.ok(seen.every((s, i) => !i || (s.x > seen[i - 1].x && s.opacity < seen[i - 1].opacity)), `it never turns back: ${q(seen)}`)
  assert.equal(await evaluate("Math.max(document.documentElement.scrollWidth - innerWidth, document.querySelector('.ic-toasts').scrollLeft)"), 0, 'nothing to scroll sideways')

  // ── Neither a pointer nor the keyboard nor another click reaches it. Its clock is gone, one exit is under way.
  assert.equal(await evaluate(`(() => { const b = closeOf(${q(CODE)}), r = b.getBoundingClientRect(); b.focus(); return b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) || document.activeElement === b })()`), false)
  const [end] = await evaluate(`clock.ids(${EXIT_END_MS})`)
  await evaluate(`closeOf(${q(CODE)}).click()`)
  await settleFrames(evaluate)
  assert.deepEqual(await evaluate(`[clock.ids(${EXIT_END_MS}), clock.ids(${TOAST_MS}).length, toasts().length]`), [[end], 2, 3])

  // ── The gap: whoever has to move starts where it stood and arrives, without crossing the other one.
  await evaluate("for (const a of document.getAnimations()) if (a.animationName === 'ic-toast-exit') a.finish()")
  await wait('toasts().length === 2')
  const path = []
  for (const ms of [0, 40, 80, 120, 160, 200]) {
    await evaluate(`film.at(${ms})`)
    const now = await evaluate('toasts()')
    assert.ok(apart(now), `at ${ms}: ${q(now)}`)
    path.push(byText(now))
  }
  // The older one above comes down.
  const [mover, anchor] = [MESSAGE, IMAGE]
  assert.ok(Math.abs(path[0][mover].top - still[mover].top) < 1, `it starts where it stood: ${path[0][mover].top} and ${still[mover].top}`)
  const steps = path.slice(1).map((p, i) => (p[mover].top - path[i][mover].top))
  assert.ok(steps.every(d => d >= 0) && steps.reduce((a, b) => a + b) > 40 && steps[0] < 40, `it glides: ${q(steps)}`)
  assert.ok(path.every(p => p[anchor].top === still[anchor].top), `the other one does not move: ${q(path.map(p => p[anchor].top))}`)
  await evaluate('film.end()')
  await settleFrames(evaluate)
  assert.ok(Math.abs(byText(await evaluate('toasts()'))[mover].top - path.at(-1)[mover].top) < 0.1, 'the end of the way is where it stays')

  // ── The clock takes the same way out as the button. Without `animationend` the timer clears up.
  await evaluate(`film.at(0); clock.run(${TOAST_MS})`)
  await wait(`toasts().find(t => t.text === ${q(MESSAGE)}).leaving`)
  await evaluate(`film.at(0); clock.run(${EXIT_END_MS})`)
  await wait('toasts().length === 1')
  await evaluate(`film.end(); closeOf(${q(IMAGE)}).click()`)
  await wait('toasts().length === 0')
  assert.deepEqual(await evaluate(`[clock.ids(${TOAST_MS}), clock.ids(${EXIT_END_MS})]`), [[], []], 'no timer is left')
  assert.deepEqual(await evaluate("(el => [el.getAttribute('role'), el.getAttribute('aria-live'), el.children.length])(document.querySelector('.ic-toasts'))"), ['status', 'polite', 0], 'the live region stays')
})

toastTest('#464 手机原位替换，旧提示离场即 inert，最新一条保留自己的时钟', [390, 844], async ({ evaluate, wait, copy, click }) => {
  await copy('message')
  await wait('film.moving() === 0')
  const [first] = await evaluate('toasts()')
  await evaluate('film.at(0)')
  await click(SPOTS.code.button)
  await wait(`toasts().at(-1)?.text === ${q(CODE)}`)
  for (const ms of [0, 70, 140]) {
    await evaluate(`film.at(${ms})`)
    const [gone, latest] = await evaluate('toasts()')
    assert.deepEqual([gone.text, gone.leaving, gone.inert, gone.hidden, gone.events], [MESSAGE, true, true, true, 'none'])
    assert.equal(gone.top, first.top)
    assert.deepEqual([latest.text, latest.inert, latest.leaving], [CODE, false, false])
    assert.equal(await evaluate("document.querySelectorAll('.ic-toast:not([inert])').length"), 1)
  }
  await evaluate('film.end()')
  await wait('toasts().length === 1 && !film.moving()')
  assert.equal((await evaluate('toasts()'))[0].top, first.top)
  assert.equal((await evaluate(`clock.ids(${TOAST_MS})`)).length, 1)
  await evaluate(`clock.run(${TOAST_MS})`)
  await wait('toasts().length === 0')
  assert.deepEqual(await evaluate(`[clock.ids(${TOAST_MS}), clock.ids(${EXIT_END_MS})]`), [[], []])
})

toastTest('#464 快速连发：手动关、自动到期、新来一条互相不影响，每条只离场一次，最后不留计时器', [1280, 800], async ({ evaluate, wait, copy, click, three }) => {
  await evaluate(`window.exits = []; new MutationObserver(list => {
    for (const m of list) if (m.target.classList.contains('is-leaving') && !m.oldValue.includes('is-leaving')) exits.push(m.target.querySelector('.ic-toast-text').textContent)
  }).observe(document.querySelector('.ic-toasts'), { subtree: true, attributes: true, attributeFilter: ['class'], attributeOldValue: true })`)
  await three()
  const [first, second, third] = await evaluate(`clock.ids(${TOAST_MS})`)

  // The first is closed by hand. While it leaves, the time of the second is up and a fourth arrives.
  await evaluate(`film.at(0); closeOf(${q(MESSAGE)}).click(); film.at(60)`)
  await evaluate(`clock.run(${TOAST_MS}, ${second}); film.at(60)`)
  await copy('code')
  const clocks = await evaluate(`clock.ids(${TOAST_MS})`)
  assert.deepEqual([clocks.includes(first), clocks.includes(second), clocks[0], clocks.length], [false, false, third, 2], 'the third keeps its own clock')
  assert.deepEqual((await evaluate('toasts()')).map(t => [t.text, t.leaving]), [[MESSAGE, true], [CODE, true], [IMAGE, false], [CODE, false]])
  await evaluate('film.end()')
  await wait('toasts().length === 2 && film.moving() === 0')
  assert.deepEqual((await evaluate('toasts()')).map(t => [t.text, t.leaving, t.opacity]), [[IMAGE, false, 1], [CODE, false, 1]])

  // Never more than five that count. The one too many leaves like any other.
  for (let i = 0; i < 4; i++) {
    const last = await evaluate(`clock.ids(${TOAST_MS}).at(-1)`)
    await click(SPOTS.message.button)
    await wait(`clock.ids(${TOAST_MS}).at(-1) > ${last}`)
  }
  await wait('toasts().length === 5')
  assert.deepEqual((await evaluate('toasts()')).map(t => t.text), [CODE, MESSAGE, MESSAGE, MESSAGE, MESSAGE])
  assert.equal((await evaluate(`clock.ids(${TOAST_MS})`)).length, 5)

  // All of them at once, by hand and by the clock, twice each.
  await evaluate(`for (const b of document.querySelectorAll('.ic-toast button')) { b.click(); b.click() } while (clock.run(${TOAST_MS})) {}`)
  await wait('toasts().length === 0')
  assert.deepEqual(await evaluate(`[clock.ids(${TOAST_MS}), clock.ids(${EXIT_END_MS}), exits.length]`), [[], [], 8], '八条提示，八次离场')

  // Eight in one go: the three that are too many were never on screen, so there is nothing to see leaving.
  await evaluate(`window.most = 0; new MutationObserver(() => { most = Math.max(most, toasts().length) }).observe(document.querySelector('.ic-toasts'), { childList: true })
    for (let i = 0; i < 8; i++) (${SPOTS.code.button}).click()`)
  await wait('toasts().length === 5')
  await settleFrames(evaluate)
  assert.deepEqual(await evaluate(`[most, exits.length, clock.ids(${TOAST_MS}).length, clock.ids(${EXIT_END_MS}).length]`), [5, 8, 5, 0])
})

toastTest('#464 减弱动态效果：关闭就立刻移除，剩下的直接到位，没有任何动画', [1280, 800], async ({ evaluate, motion, open, copy, wait }) => {
  await motion('reduce')
  await open('message')
  for (const spot of ['message', 'code', 'image']) await copy(spot)
  const before = await evaluate('toasts()')
  assert.ok(before.every(t => t.opacity === 1))
  // Read right after the click, before anything is drawn.
  const after = await evaluate(`(async () => { closeOf(${q(CODE)}).click(); await null; return { list: toasts(), moving: film.moving() } })()`)
  assert.deepEqual([after.list.map(t => [t.text, t.leaving, t.opacity]), after.moving], [[[MESSAGE, false, 1], [IMAGE, false, 1]], 0])
  assert.equal(after.list[1].top, before[2].top)
  assert.ok(after.list[0].top > before[0].top && apart(after.list))
  await evaluate(`while (clock.run(${TOAST_MS})) {}`)
  await wait('toasts().length === 0')
})
