// @tier render @area topics cards
// #464 The four places with a copy button answer in the same way: the icon fades into a tick where it is, the button keeps
// its size, it is said once, and 1600ms after the last press everything is back. Fixture data is fictional.
import assert from 'node:assert/strict'
import { settleFrames } from './helpers/deterministic.mjs'
import { COPY_MS, SPOTS, copyPage, seedCopy } from './helpers/k464-page.mjs'
import { withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const options = { skip: !findChromium() && 'no Chromium/Chrome binary found', timeout: 100_000 }

// The button, its icon cell and what is in it: `icon` is the lucide name of each layer.
const LOOK = button => `(() => {
  const b = ${button}, slot = b.querySelector('.ic-icon-swap')
  // Within its row: the conversation may still be scrolling to its end, which has nothing to do with the button.
  const row = b.parentElement.getBoundingClientRect()
  const size = el => { const r = el.getBoundingClientRect(); return [r.x - row.x, r.y - row.y, r.width, r.height].map(n => Math.round(n * 100) / 100) }
  return {
    button: size(b), slot: size(slot), text: b.innerText.trim(),
    layers: [...slot.children].map(el => {
      const css = getComputedStyle(el)
      return { side: el.className, hidden: el.ariaHidden === 'true', icon: el.firstChild.classList[1], opacity: Number(css.opacity), scale: css.transform === 'none' ? 1 : new DOMMatrix(css.transform).a }
    }),
  }
})()`
const rest = icon => [{ side: '', hidden: false, icon, opacity: 1, scale: 1 }]

const copyTest = (name, body) => renderTest(name, options, signal => withPhonePage(signal, seedCopy, async page => {
  await page.size(1280, 800)
  await body({ ...page, ...await copyPage(page) })
}))

for (const [spot, { file, button, said }] of Object.entries(SPOTS)) {
  const locale = spot === 'code' ? 'en' : 'zh'
  copyTest(`#464 ${file}（${spot}）：图标同格淡入淡出，按钮不变尺寸，只播报一次，连点两次以最后一次为准`, async ({ evaluate, wait, motion, open, copy, click }) => {
    await motion('no-preference')
    await open(spot, locale)
    const look = () => evaluate(LOOK(button))
    const idle = await look()
    const [{ icon }] = idle.layers
    const tick = spot === 'message' ? 'lucide-circle-check' : 'lucide-check'
    assert.deepEqual(idle.layers, rest(icon))
    assert.equal(await evaluate("document.querySelectorAll('.ic-toasts[role=status][aria-live=polite]').length"), 1, 'the live region is there before it has anything to say')

    // ── The cross-fade, moment by moment: 140ms, both in one cell, no overshoot.
    await evaluate('said.length = 0; film.on = true')
    await copy(spot, locale)
    const seen = []
    for (const ms of [0, 35, 70, 105, 140]) {
      await evaluate(`film.at(${ms})`)
      const now = await look()
      assert.deepEqual([now.button, now.slot], [idle.button, idle.slot], `the button keeps its size at ${ms}`)
      const [out, into, ...more] = now.layers
      assert.deepEqual([out.side, out.hidden, out.icon, into.side, into.hidden, into.icon, more.length], ['is-out', true, icon, 'is-in', false, tick, 0], `at ${ms}`)
      seen.push([out.opacity, into.opacity, out.scale, into.scale])
    }
    const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 0.01)
    assert.ok(near(seen[0], [1, 0, 1, 0.97]) && near(seen[4], [0, 1, 0.97, 1]), JSON.stringify(seen))
    assert.ok(seen.every(([o, i, so, si], n) => so <= 1 && si <= 1 && (!n || (o <= seen[n - 1][0] && i >= seen[n - 1][1] && si >= seen[n - 1][3]))), `straight there: ${JSON.stringify(seen)}`)
    await wait(`(film.end(), (${button}).querySelectorAll('.ic-icon-swap > *').length === 1)`)
    const done = await look()
    assert.deepEqual([done.layers, done.button], [rest(tick), idle.button])
    if (idle.text) assert.equal(done.text, locale === 'zh' ? '已复制' : 'Copied')

    // ── Said once, by the toast.
    await settleFrames(evaluate)
    assert.deepEqual(await evaluate('said'), [said[locale]])

    // ── The second press starts the time again: the first one cannot take the tick away early.
    const [first, ...others] = await evaluate(`clock.ids(${COPY_MS})`)
    assert.deepEqual(others, [])
    await click(button)
    await wait(`clock.ids(${COPY_MS})[0] > ${first}`)
    assert.equal((await evaluate(`clock.ids(${COPY_MS})`)).length, 1)
    assert.equal(await evaluate(`clock.run(${COPY_MS}, ${first})`), false, 'the first time is off')
    assert.deepEqual((await look()).layers, rest(tick))

    // ── And back.
    assert.equal(await evaluate(`clock.run(${COPY_MS})`), true)
    await wait(`(film.end(), (${button}).querySelectorAll('.ic-icon-swap > *').length === 1 && !(${button}).querySelector('.${tick}'))`)
    assert.deepEqual(await look(), idle)
    assert.deepEqual(await evaluate(`clock.ids(${COPY_MS})`), [])
  })
}

copyTest('#464 减弱动态效果：四处都立刻换成对勾，任何一刻都看得见，1600ms 后立刻换回', async ({ evaluate, wait, motion, open, copy }) => {
  await motion('reduce')
  for (const [spot, { button }] of Object.entries(SPOTS)) {
    await open(spot)
    const idle = await evaluate(LOOK(button))
    await copy(spot)
    const done = await evaluate(LOOK(button))
    assert.deepEqual([done.layers, done.button], [rest(spot === 'message' ? 'lucide-circle-check' : 'lucide-check'), idle.button], spot)
    assert.equal(await evaluate(`clock.run(${COPY_MS})`), true)
    await wait(`(${button}).querySelector('.ic-icon-swap > *').firstChild.classList[1] === '${idle.layers[0].icon}'`)
    assert.deepEqual(await evaluate(LOOK(button)), idle, spot)
  }
})
