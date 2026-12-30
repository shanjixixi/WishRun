// #566 One wait and one read per screen, for the phone render tests (k472, k479, k480).
// The page itself says when it is at rest, and what a test reads comes from that same moment. A headless browser under
// the gate paints about 15 frames a second, so four frames after every step and a poll from Node cost more than the page.

/** Runs in every document before the app: knows what is on its way from the kernel, what moves and what has changed. */
function watch() {
  const LIMIT = 25_000
  const SHORT = 1 // ms, more than the transitions of reduced motion last
  const requests = new Set()
  const hold = async (what, work) => {
    const request = { what }
    requests.add(request)
    try { return await work } finally { requests.delete(request) }
  }
  const { fetch } = window
  window.fetch = (...args) => hold(String(args[0]?.url || args[0]), fetch(...args))
  for (const kind of ['json', 'text']) {
    const read = Response.prototype[kind]
    Response.prototype[kind] = function () { return hold(this.url, read.call(this)) }
  }

  let changes = 0
  let next = Promise.withResolvers()
  const changed = () => {
    changes++
    next.resolve()
    next = Promise.withResolvers()
  }
  new MutationObserver(changed).observe(document, { subtree: true, childList: true, characterData: true, attributes: true })
  for (const type of ['scroll', 'resize']) addEventListener(type, changed, true)

  // Behind whatever is queued already, such as the commit React has scheduled for a state that was just set.
  const turn = () => new Promise(resolve => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = resolve
    port2.postMessage(0)
  })
  // A whole frame: its callbacks, its observers, and the commits they have led to.
  const frame = () => new Promise(requestAnimationFrame).then(turn).then(turn)
  // Asks again after every `pause` until `look` returns { value }. Anything else is the reason it gives when time is up.
  const until = async (look, pause) => {
    for (const limit = performance.now() + LIMIT; ; await pause()) {
      let why
      try { why = look() } catch (err) { why = err.message }
      if (why?.value) return why.value
      if (performance.now() > limit) throw new Error(`${innerWidth}×${innerHeight} ${document.documentElement.lang}: gave up after ${LIMIT / 1000} s, ${why}`)
    }
  }
  // What `read` returns once `unrest` has no objection and a whole frame has changed neither `state` nor the reading.
  // Under load two frames can carry the same time, and nothing that moves gets any further between them: after a resize
  // the page then has its former width twice (#571). So the clock of the animations has to have moved on as well.
  const rest = async (unrest, state, read) => {
    let last, since
    const { now } = await until(() => {
      const before = last
      last = undefined // an objection or a reading that fails starts it over
      const why = unrest()
      if (why) return why
      const now = read(), { currentTime } = document.timeline
      last = JSON.stringify([state(), now])
      if (last !== before) since = currentTime
      return currentTime - since > SHORT ? { value: { now } } : 'keeps changing: ' + last
    }, frame)
    return now
  }

  const name = el => el?.dataset?.testid || el?.getAttribute?.('class') || el?.tagName
  // Reduced motion leaves transitions of 0.01 ms. Once started, one is over by the next frame, and no reading counts
  // before it has outlasted a frame. One that has yet to start could show its first position twice.
  const moving = motions => {
    const motion = motions.find(a => {
      const { iterations, endTime } = a.effect.getComputedTiming()
      return a.playState === 'running' && iterations !== Infinity && (a.pending || endTime > SHORT)
    })
    return motion && 'still moving: ' + name(motion.effect.target)
  }
  // An element is off when it is not on the page, or when something it sits in is moving.
  const off = el => {
    if (!el?.getClientRects().length) return 'not on the page'
    for (let node = el; node; node = node.parentElement) {
      const why = moving(node.getAnimations())
      if (why) return why
    }
  }
  const place = el => {
    const { x, y, width: w, height: h } = el.getBoundingClientRect()
    return { x, y, w, h }
  }
  // Scrolled by a script and not reported yet: the event only comes with the next frame.
  const scrolled = () => {
    let sum = 0
    for (const el of document.querySelectorAll('*')) sum += el.scrollTop * 7 + el.scrollLeft
    return sum
  }

  /** What `ready` returns, as soon as that is true. */
  window.soon = ready => until(() => {
    const value = ready()
    return value ? { value } : 'not true yet: ' + ready
  }, () => Promise.race([frame(), next.promise.then(turn)]))

  /** What `read` returns once the whole page is at rest and `ready` holds: no request, no motion that ends, no change. */
  window.still = (read, ready) => rest(() => {
    if (requests.size) return 'requests under way: ' + [...requests].map(r => r.what)
    if (document.fonts.status !== 'loaded') return 'fonts are loading'
    return moving(document.getAnimations()) || (ready() ? '' : 'not true yet: ' + ready)
  }, () => [changes, scrolled()], read)

  /** What `read` returns once the element has stopped, with everything it sits in. The rest of the page may go on. */
  window.look = (selector, read) => {
    const el = () => document.querySelector(selector)
    return rest(() => {
      if (document.fonts.status !== 'loaded') return 'fonts are loading'
      const why = off(el())
      return why && `${selector}: ${why}`
    }, () => place(el()), read)
  }

  /** The middle of an element that has stopped where nothing covers it. */
  window.reach = selector => {
    const spot = el => {
      const { x, y, w, h } = place(el)
      return { x: x + w / 2, y: y + h / 2, w, h }
    }
    return rest(() => {
      const el = document.querySelector(selector), why = off(el)
      if (why) return `${selector}: ${why}`
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      const { x, y } = spot(el), top = document.elementFromPoint(x, y)
      return el.contains(top) ? '' : `${selector} at ${x}, ${y} is under ${name(top)}`
    }, () => null, () => spot(document.querySelector(selector)))
  }
}

/**
 * The page of withPhonePage() with waits that run inside it. Call this before the first go(). `measure` is a function
 * that also runs in every document first, for what the test calls there. `read`, `ready` and `act` are expressions.
 * - `wait(ready)`: the same as on the page, asked after every change and every frame.
 * - `still(read, ready, act)`: does `act`, then gives `read` once the whole page is at rest.
 * - `look(selector, read, act)`: the same as soon as this element is at rest, for a page that is busy elsewhere.
 * - `tap(selector)`: a real tap on the element, once it has stopped and can be reached.
 */
export async function atRest(page, measure = () => {}) {
  const { send } = page
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${watch})();(${measure})()` })
  // The page gives up first and says why; the protocol's own 15 s would only say that it timed out.
  const evaluate = async expression => {
    const { result, exceptionDetails: failed } = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, 30_000)
    if (failed) throw new Error(failed.exception?.description || failed.text)
    return result.value
  }
  const wait = (ready, what = '') => evaluate(`soon(() => (${ready})).then(value => value instanceof Node || value)`)
    .catch(err => { throw new Error(`${what}\n${err.message}`, { cause: err }) })
  const after = (act, waiting) => evaluate(`(() => { ${act}; return ${waiting} })()`)
  const still = (read = 'true', ready = 'true', act = '') => after(act, `still(() => (${read}), () => (${ready}))`)
  const look = (selector, read = 'true', act = '') => after(act, `look(${JSON.stringify(selector)}, () => (${read}))`)
  const tap = async selector => {
    const at = await evaluate(`reach(${JSON.stringify(selector)})`)
    // Sent together, handled in this order.
    await Promise.all(['mousePressed', 'mouseReleased'].map(type => send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 })))
    return at
  }
  return { ...page, evaluate, wait, still, look, tap }
}
