// @tier render @area shell topics
import assert from 'node:assert/strict'
import { openCoreDb } from '../src/core/db.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { drawerOpen, withPhonePage } from './helpers/phone-page.mjs'
import { decodePng } from './helpers/png.mjs'
import { DESKTOP_MOUSE_ARGS, findChromium, renderTest } from './helpers/real-render.mjs'

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    for (let i = 0; i < 24; i++) db.createTopic({ title: `学习进度 gypq ${i}` })
    db.createTopic({ id: 'long', title: 'designdoc 价值调研 · 做一个学术问询的 agent 并整理各学科的参考文献与引文格式' })
    db.setTopicPinned('long', true)
  } finally {
    db.close()
  }
}

// 浏览器里量首行的省略和末行的可点击区。短标题横向放得下，适合比较实际字形。
function measure(selector) {
  const list = document.querySelector(selector)
  const first = list.firstElementChild.querySelector('.ic-nav-item-label')
  const row = list.lastElementChild
  const label = row.querySelector('.ic-nav-item-label')
  list.scrollTop = list.scrollHeight
  const css = getComputedStyle(first)
  const r = row.getBoundingClientRect(), b = label.getBoundingClientRect()
  return {
    size: parseFloat(getComputedStyle(label).fontSize), clientHeight: label.clientHeight, scrollHeight: label.scrollHeight,
    ellipsis: first.scrollWidth > first.clientWidth && css.whiteSpace === 'nowrap' && css.overflowX === 'hidden' && css.textOverflow === 'ellipsis',
    fits: label.clientWidth > 0 && label.scrollWidth <= label.clientWidth,
    height: r.height, center: (b.top + b.bottom - r.top - r.bottom) / 2,
    gap: list.getBoundingClientRect().bottom - r.bottom, scrolled: list.scrollTop > 0,
    hit: [r.top + 1, r.top + r.height / 2, r.bottom - 1].every(y => row.contains(document.elementFromPoint(b.left + 4, y))),
    // 左右各避开一个像素，只对照上下笔画，纵向取整行。
    clip: { x: Math.ceil(b.left) + 1, y: Math.round(r.top), width: Math.floor(b.width) - 3, height: r.height, scale: 1 },
  }
}

renderTest('#536 话题标题保留中文笔画和英文下伸部，长标题省略且末行可点', {
  skip: !findChromium() && '未找到 Chromium 或 Chrome',
}, signal => withPhonePage(signal, seed, async ({ send, evaluate, wait, size, go, tap }) => {
  const pixels = async clip => {
    const { data } = await send('Page.captureScreenshot', { format: 'png', clip })
    return decodePng(Buffer.from(data, 'base64')).pixels
  }
  const check = async (width, height, rail = false) => {
    const list = rail ? '.ic-rail-pop-list' : '[data-testid=topic-list]'
    await wait(`document.querySelector('.ic-sidebar').offsetWidth === ${width} && document.querySelector('${list}')?.children.length === 25`)
    const label = `${list} > :last-child .ic-nav-item-label`
    await evaluate('document.fonts.ready.then(() => true)')
    const base = await evaluate("parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--fs-sm'))")
    for (const scale of [1, 1.25]) {
      if (scale > 1) await evaluate(`document.querySelector('${list}').style.setProperty('--fs-sm', '${base * scale}px')`)
      await waitCssSettled(evaluate, label, { signal })
      const m = await evaluate(`(${measure})('${list}')`)
      const at = `${width}px × ${scale} ${JSON.stringify(m)}`
      assert.equal(m.size, base * scale, at)
      assert.equal(m.height, height, at)
      assert.ok(m.ellipsis && m.fits && Math.abs(m.center) < 0.5, at)
      assert.ok(m.scrolled && m.gap >= (rail ? 0 : 4) && m.hit, at)
      await settleFrames(evaluate)
      const actual = await pixels(m.clip)
      // 同页、同字体、同基线，只解除末行标题的裁切，避免依赖特定系统字体的截图基准。
      const style = `document.querySelector('${label}').style`
      await evaluate(`${style}.overflow = 'visible'`)
      await settleFrames(evaluate)
      const full = await pixels(m.clip)
      await evaluate(`${style}.removeProperty('overflow')`)
      assert.ok(Buffer.from(actual).equals(full), '标题被裁切 ' + at)
      assert.equal(m.scrollHeight, m.clientHeight, at)
    }
  }

  await size(1440, 900)
  await go('&welcome=0')
  await check(252, 32)
  await evaluate("localStorage.setItem('infinite-code:sidebar-width', '196')")
  await go('&welcome=0')
  await check(196, 32)
  await tap('.ic-sb-toggle')
  await tap('[data-rail-menu=topics]')
  await check(68, 32, true)
  await send('Emulation.setTouchEmulationEnabled', { enabled: true })
  await size(390, 844)
  await go('&welcome=0')
  await tap('.ic-mobile-menu-btn')
  await wait(drawerOpen)
  await check(320, 44)
}, { extraArgs: DESKTOP_MOUSE_ARGS }))
