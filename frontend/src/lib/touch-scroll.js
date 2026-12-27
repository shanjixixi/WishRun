// #475 While a finger moves a list, and while the list glides on after the finger has left, nothing else may move it or
// redraw it: a `scrollTop` written then ends the glide in one step, a rebuilt list drops frames.

/** Without a scroll event for this long and without a finger, the list stands still. Not every Safari has `scrollend`. */
export const REST_MS = 120

const passive = { capture: true, passive: true }
const ENDS = ['touchend', 'touchcancel']

/**
 * Watches the fingers on `root` and the scrolling of `root` and every box inside it.
 * `busy()`: a finger is down, or what it has set in motion has not come to rest yet. Scrolling by script, mouse wheel or
 * keyboard never counts. `onRest(fn)` calls `fn` each time it comes to rest and returns its own removal.
 * `release()`: the app takes over now (a tap on "back to the bottom" during a glide).
 */
export function watchTouchScroll(root) {
  const calls = new Set()
  const view = root.ownerDocument.defaultView
  /** The fingers that began on `root`, each with its node. Others may be down elsewhere on the screen. */
  const fingers = new Map()
  let gliding = false
  let timer = 0
  let frame = 0
  const clear = () => {
    view.clearTimeout(timer)
    view.cancelAnimationFrame(frame)
    timer = frame = 0
  }
  const wait = () => {
    clear()
    // A long task can delay a scroll event past the timer. Within a frame scroll events come before this callback.
    timer = view.setTimeout(() => {
      frame = view.requestAnimationFrame(() => {
        frame = 0
        gliding = false
        for (const fn of [...calls]) fn()
      })
    }, REST_MS)
  }
  const forget = id => {
    const node = fingers.get(id)
    if (!fingers.delete(id) || [...fingers.values()].includes(node)) return
    for (const type of ENDS) node.removeEventListener(type, onUp, passive)
  }
  const onUp = e => {
    for (const { identifier } of Array.from(e.changedTouches)) forget(identifier)
    if (!fingers.size) wait()
  }
  const onDown = e => {
    clear()
    gliding = true
    const down = Array.from(e.touches, touch => touch.identifier)
    for (const id of [...fingers.keys()]) if (!down.includes(id)) forget(id) // its end was never reported
    // The touch belongs to the node it began on. When a render takes that node away, its `touchend` reaches nobody else.
    for (const { identifier, target } of Array.from(e.changedTouches)) {
      if (!root.contains(target)) continue
      fingers.set(identifier, target)
      for (const type of ENDS) target.addEventListener(type, onUp, passive)
    }
  }
  const onScroll = () => { if (gliding && !fingers.size) wait() }
  root.addEventListener('touchstart', onDown, passive)
  root.addEventListener('scroll', onScroll, passive)
  return {
    busy: () => gliding,
    onRest(fn) {
      calls.add(fn)
      return () => calls.delete(fn)
    },
    release() {
      clear()
      for (const id of [...fingers.keys()]) forget(id)
      gliding = false
    },
    stop() {
      this.release()
      calls.clear()
      root.removeEventListener('touchstart', onDown, passive)
      root.removeEventListener('scroll', onScroll, passive)
    },
  }
}
