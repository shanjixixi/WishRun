// Browser bars take less than this from the layout height; only a keyboard takes more.
const KEYBOARD_MIN_PX = 120

/**
 * Calls `apply({ height, top })` with what a phone's keyboard leaves of the page, and `apply(null)` once it is gone.
 * #475 Only when that has changed, and in whole pixels: the visual viewport also reports every step of a browser bar that
 * slides away and of a page that bounces. Written through, each one laid the page out again, at half a pixel.
 * Returns the function that stops it, with a last `apply(null)` if the keyboard is still up.
 */
export function watchKeyboard(apply) {
  const viewport = window.visualViewport
  let height = 0
  let top = 0
  const fit = () => {
    if (viewport.scale !== 1) return
    const covered = document.documentElement.clientHeight - viewport.height > KEYBOARD_MIN_PX
    const next = covered ? [Math.round(viewport.height), Math.round(viewport.offsetTop)] : [0, 0]
    if (next[0] === height && next[1] === top) return
    ;[height, top] = next
    apply(height ? { height, top } : null)
  }
  fit()
  viewport.addEventListener('resize', fit)
  viewport.addEventListener('scroll', fit)
  return () => {
    viewport.removeEventListener('resize', fit)
    viewport.removeEventListener('scroll', fit)
    if (height) apply(null)
  }
}
