// #567 A page in one look after the other (a palette, light or dark) without loading it again, and what is read off it
// in each of them. Shared by k546 (contrast), k457 (focus ring) and k460 (font sizes).
//
// With reduced motion every element has a transition of 0.01 ms (app.css). An inherited value then walks down the tree
// one level per frame, so the deepest text of a page has its new colour a dozen frames after the switch, and each of
// these frames restyles the whole page. Without the transitions the first style flush has it all: the values the page
// comes to rest at, with nothing to wait for.
import { PALETTES } from '../../frontend/src/lib/theme.js'

export const LOOKS = PALETTES.flatMap(({ id: palette }) => ['light', 'dark'].map(theme => ({ palette, theme })))

/** In the page: what `change(...args)` does to the styles has fully arrived when this returns. */
function withoutTransitions(change, ...args) {
  const still = document.createElement('style')
  still.textContent = '*, *::before, *::after { transition: none !important }'
  document.head.append(still)
  try {
    change(...args)
    // Flushes the styles. A transition that runs all the same would leave a value on its way.
    const moving = document.getAnimations().filter(a => a instanceof CSSTransition && a.playState === 'running')
    if (moving.length) throw Error(`${moving.length} transitions run: ${moving[0].transitionProperty} of ${moving[0].effect.target.className}`)
  } finally {
    still.remove()
  }
}

/** In the page: the attributes that applyPalette and applyThemePref set. */
function wear({ palette, theme }) {
  const root = document.documentElement
  Object.assign(root.dataset, { palette, theme, scheme: theme })
  root.style.colorScheme = theme
  root.classList.toggle('dark', theme === 'dark')
}

/** Expression that runs `change(...args)`, a self-contained function of the page, and has its styles arrive at once. */
export const atOnce = (change, ...args) => `(${withoutTransitions})(${[change, ...args.map(arg => JSON.stringify(arg))].join(', ')})`

/** Expression that puts on one look and leaves it on. */
export const wearLook = look => atOnce(wear, look)

/**
 * Expression for what `read(...args)`, a self-contained function of the page, returns in each of `looks`: one reply for
 * all of them, in their order. The page has its own look again afterwards.
 */
export const inEachLook = (looks, read, ...args) => `(() => {
  const wear = look => (${withoutTransitions})(${wear}, look)
  const { palette, theme } = document.documentElement.dataset
  try {
    return ${JSON.stringify(looks)}.map(look => { wear(look); return (${read})(...${JSON.stringify(args)}) })
  } finally {
    wear({ palette, theme })
  }
})()`
