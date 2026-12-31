// @tier unit
// #460 Every font size of the workbench is one of six steps, the smallest 12px. A new size goes through tokens.css.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'frontend/src')
const read = path => readFileSync(join(src, path), 'utf8')
const STEPS = { xs: 12, sm: 13, md: 14, lg: 16, xl: 18, '2xl': 24 }
const STEP = /^var\(--fs-(xs|sm|md|lg|xl|2xl)\)$/

/** [selector, size] of every `font-size` and `font` in a stylesheet. A size that `inherit`s is not one. */
function sizes(css) {
  const found = []
  for (const [, selector, body] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{};]+)\{([^{}]*)\}/g)) {
    for (const [, prop, value] of body.matchAll(/(?:^|[;\s])(font-size|font)\s*:\s*([^;]+)/g)) {
      const size = prop === 'font' ? value.trim().split(/\s+/).find(part => /^(?:[\d.]|var\(--fs-|calc|max|min|clamp)/.test(part) && !/^\d{3}$/.test(part))?.split('/')[0] : value.trim()
      if (size && size !== 'inherit') found.push([selector.trim().replace(/\s+/g, ' '), size])
    }
  }
  return found
}
const offScale = css => sizes(css).filter(([, size]) => !STEP.test(size))

test('#460 tokens.css: six steps, rising from 12px', () => {
  const declared = [...read('styles/tokens.css').matchAll(/--fs-(\w+):\s*([^;]+);/g)].map(m => [m[1], m[2]])
  assert.deepEqual(declared, Object.entries(STEPS).map(([name, px]) => [name, `${px}px`]))
})

test('#460 app.css: every size is a step; three sizes are derived from steps and cannot fall below 12px', () => {
  const css = read('styles/app.css')
  assert.ok(sizes(css).length > 400, 'the scan sees the stylesheet')
  assert.deepEqual(offScale(css), [
    ['.ic-md-h .ic-md-inline-code', '0.9em'], // code in a heading; the smallest heading is 14px, so 12.6px
    ['.ic-project-avatar', 'max(var(--fs-xs), calc(var(--pa-size) * 0.55))'], // one glyph that grows with its tile
    // Cards of the desktop board follow the width of their lane: the title from 13px to 16px.
    ['.ic-kanban-col .ic-todo-card-title', 'clamp(var(--fs-sm), calc(var(--fs-md) - var(--lane-tight) + var(--lane-roomy)), var(--fs-lg))'],
  ])
  // The scan itself: what it has to catch, in every way a size can be written.
  assert.deepEqual(offScale(`
    .a { color: red; font-size: 11px }
    @media (max-width: 860px) { .b { font: 600 10.5px/1.4 var(--font-sans); } .c { font-size: var(--fs-xs); } }
    .d { font-size: var(--fs-base); }  /* .e { font-size: 9px; } */
    .f { font: inherit; } .g { font: 500 var(--fs-sm)/1.4 var(--font-sans); } .h { font-size: 0.8em; }`),
  [['.a', '11px'], ['.b', '10.5px'], ['.d', 'var(--fs-base)'], ['.h', '0.8em']])
})

test('#460 components: a size set inline is a step too', () => {
  const files = readdirSync(src, { recursive: true }).filter(file => /\.jsx?$/.test(file))
  const inline = files.flatMap(file => [...read(file).matchAll(/fontSize(?::\s*|=\{?)(['"`]?)([^'"`,}]+)\1/g)].map(m => [file, m[2]]))
  assert.ok(inline.length >= 5, 'the scan sees the components')
  assert.deepEqual(inline.filter(([, size]) => !STEP.test(size)), [])
})
