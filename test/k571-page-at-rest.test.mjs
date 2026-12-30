// @tier render
// #571 page-at-rest: under load two frames can carry the same time. Whatever moves then stands at the same place twice,
// and after a resize still() took the page's former width for its new one.
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { atRest } from './helpers/page-at-rest.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop } from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const skip = !findChromium() && '未找到 Chromium 或 Chrome'
// Every element has a transition, as in the app with reduced motion.
const PAGE = '<!doctype html><style>* { transition: all 0.01ms } body { margin: 0 }</style><main style="width: 100vw; height: 9px"></main>'

/** Four of five frames come within the real one before them, and carry its time. */
function crowdedFrames() {
  const real = window.requestAnimationFrame
  let n = 0
  window.requestAnimationFrame = fn => (++n % 5 ? setTimeout(() => fn(performance.now())) : real(fn))
}

renderTest('#571 still()：同一时刻的两帧不算页面静止，改宽度后读到的是新宽度', { skip, timeout: 60_000 }, async signal => {
  const root = makeTempRoot('ic-k571-rest-')
  let browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    browser = await launchChromium({ binary: findChromium(), userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    await page.send('Page.enable')
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${crowdedFrames})()` })
    const { send, still } = await atRest(page)
    await send('Page.navigate', { url: 'data:text/html,' + encodeURIComponent(PAGE) })
    const widths = Array.from({ length: 16 }, (_, i) => [900, 1300][i % 2])
    const seen = []
    for (const width of widths) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false })
      seen.push(await still("document.querySelector('main').getBoundingClientRect().width", `innerWidth === ${width}`))
    }
    assert.deepEqual(seen, widths)
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
