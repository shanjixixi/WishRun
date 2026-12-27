// @tier render @area runtime
// #459 waitCssSettled in a real browser. What carries an element along counts too: a menu that still scales gave its
// item a height of 39.98px instead of 40, and a card whose padding was still to change moved a button between the press
// and the release of a tap. The motions here take an hour, so two frames in a row are equal and only the check for
// running animations can tell.
import assert from 'node:assert/strict'
import { settledDomExpr } from './helpers/deterministic.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const PAGE = `<style>
  @keyframes grow { from { transform: scale(0.985) } to { transform: scale(1) } }
  @keyframes pulse { from { opacity: 0.4 } to { opacity: 1 } }
  #item { height: 40px }
</style><main><div id="card"><button id="item">item</button></div></main>`

renderTest('#459 waitCssSettled: an ancestor on the move keeps the element unsettled, one that only pulses does not', { skip: !findChromium() && 'no Chromium/Chrome binary found', timeout: 60_000 }, async signal => {
  const dir = makeTempRoot('ic-settled-')
  let browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    browser = await launchChromium({ binary: findChromium(), userDataDir: dir })
    page = await openPage(browser.debugPort)
    const { evaluate } = page
    const settled = () => evaluate(settledDomExpr('#item'))
    /** A fresh page, then `change` to it as a script of its own would make it. */
    const after = async change => {
      await evaluate(`document.body.innerHTML = ${JSON.stringify(PAGE)}; document.body.offsetHeight`)
      await evaluate(`(() => { ${change} })()`)
      return settled()
    }
    const arrive = () => evaluate('document.getAnimations().forEach(a => a.finish())')

    assert.equal(await after(''), true, 'nothing moves')

    // The menu of #459: its parent scales, the item itself has no animation.
    assert.equal(await after("document.querySelector('#card').style.animation = 'grow 3600s both'"), false, 'the parent still scales')
    assert.ok(await evaluate("document.querySelector('#item').getBoundingClientRect().height < 40 && document.querySelector('#item').offsetHeight === 40"))
    await arrive()
    assert.equal(await settled(), true, 'the parent has arrived')
    assert.equal(await evaluate("document.querySelector('#item').getBoundingClientRect().height"), 40)

    // The empty list of #423: the padding of the card above the button is still to come. Any ancestor counts, not only the parent.
    for (const where of ['#card', 'main']) {
      assert.equal(await after(`const el = document.querySelector('${where}'); el.style.transition = 'padding 3600s'; el.offsetHeight; el.style.padding = '24px'`), false, where)
      const top = await evaluate("document.querySelector('#item').getBoundingClientRect().top")
      await arrive()
      assert.equal(await settled(), true, where)
      assert.ok(await evaluate("document.querySelector('#item').getBoundingClientRect().top") - top > 23, where)
    }

    // A pulse never ends: on an ancestor it is no reason to wait, on the element itself it still is.
    assert.equal(await after("document.querySelector('main').style.animation = 'pulse 1s infinite'"), true)
    assert.equal(await evaluate("document.getAnimations().map(a => a.playState).join()"), 'running')
    assert.equal(await after("document.querySelector('#item').style.animation = 'pulse 1s infinite'"), false)
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    removeTempRoot(dir)
  }
})
