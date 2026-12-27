// @tier render @area topics files settings
// #474 The copy buttons of the image viewer, the file preview and the agent page answer like the others (#464): a tick in
// place of the icon, no change of size, one announcement, and 1600ms from the last press, whatever the first one started.
import assert from 'node:assert/strict'
import { settleFrames } from './helpers/deterministic.mjs'
import { COPY_MS } from './helpers/k464-page.mjs'
import { OLD_MS, TAIL, seedTail, tailPage } from './helpers/k474-copy-tail.mjs'
import { withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const options = { skip: !findChromium() && 'no Chromium/Chrome binary found', timeout: 100_000 }
const NAMES = { viewer: '图片灯箱', file: '文件预览抽屉', agent: 'Agent 页' }

for (const [place, name] of Object.entries(NAMES)) {
  const spots = Object.keys(TAIL).filter(spot => TAIL[spot].place === place)
  renderTest(`#474 ${name}：连点两次以第二次为准，对勾不会提前消失，按钮尺寸不变，只播报一次，离开页面不留计时器`, options, signal => withPhonePage(signal, seedTail, async page => {
    const { evaluate, wait } = page
    const { motion, show, press, look, click } = await tailPage(page)
    const waiting = () => evaluate(`[${[COPY_MS, ...OLD_MS]}].flatMap(clock.ids).length`)
    await motion('no-preference')

    for (const [width, height, locale] of [[390, 844, 'en'], [1280, 800, 'zh']]) {
      await show(place, { width, height, locale })
      for (const spot of spots) {
        const at = `${spot} at ${width}`
        const idle = await look(spot)
        assert.equal(idle.ticked, false, at)

        // ── Pressed at 0 and at 1000. The first press would be over at 1600, the second is at 2600.
        await evaluate('said.length = 0')
        await press(spot, locale)
        const done = await look(spot)
        assert.deepEqual([done.ticked, done.icons.length], [true, 1], at)
        assert.deepEqual(await evaluate('said'), [TAIL[spot].said[locale]], `${at}: said once`)
        await evaluate('clock.pass(1000)')
        await press(spot, locale)
        for (const [ms, now] of [[700, 1700], [899, 2599]]) {
          await evaluate(`clock.pass(${ms})`)
          assert.deepEqual(await look(spot), done, `${at}: still ticked at ${now}`)
        }
        await evaluate('clock.pass(1)')
        assert.deepEqual(await look(spot), idle, `${at}: back at 2600`)
        assert.equal(await waiting(), 0, at)

        // ── The tick takes no more room than the icon and its text did.
        assert.deepEqual([done.size, done.bar], [idle.size, idle.bar], `${at}: the button keeps its size`)
        if (TAIL[spot].label) assert.equal(done.text, locale === 'zh' ? '已复制' : 'Copied', at)
        else assert.equal(done.text, idle.text, at)

        // ── Both icons are there on the way.
        await evaluate('film.on = true')
        await press(spot, locale)
        await evaluate('film.at(70)')
        const layers = await evaluate(`[...${TAIL[spot].button}.querySelectorAll('.ic-icon-swap > *')].map(el => [el.className, Number(getComputedStyle(el).opacity)])`)
        assert.deepEqual(layers.map(([side, opacity]) => [side, opacity > 0 && opacity < 1]), [['is-out', true], ['is-in', true]], at)
        await look(spot)
        await evaluate(`clock.pass(${COPY_MS})`)
        await look(spot)
      }
    }

    // ── The tick is for the agent whose id was copied, not for the one opened next.
    if (place === 'agent') {
      await press('agent')
      await click("document.querySelector('[data-testid=btn-agent-back]')")
      await click("document.querySelector('[data-testid=agent-list-item-agent-reviewer]')")
      await wait(`${TAIL.agent.button}?.innerText.trim() === 'agent-reviewer'`)
      assert.equal((await look('agent')).ticked, false)
      await evaluate(`clock.pass(${COPY_MS})`)
      await show(place)
    }

    // ── Gone from the page with its time still running.
    for (const spot of spots) await press(spot)
    assert.equal(await waiting(), spots.length)
    await click("document.querySelector('[data-testid=topic-row-tp-aurora]')")
    await wait(spots.map(spot => `!${TAIL[spot].button}`).join(' && '))
    await settleFrames(evaluate)
    assert.equal(await waiting(), 0)
  }))
}
