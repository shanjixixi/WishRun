// @tier unit
// The display scale: which values it takes and where they come from, that the script before the first paint agrees with the
// app, and how the lengths of the stylesheets are tied to it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { buildPaletteCommands } from '../frontend/src/lib/command-palette.js'
import { SIDEBAR_STYLES, dragFrame, sidebarFrame } from '../frontend/src/lib/sidebar-motion.js'
import {
  UI_SCALE_DEFAULT, UI_SCALE_MAX, UI_SCALE_MIN, UI_SCALE_PRESETS, UI_SCALE_STEP, UI_SCALE_STORAGE_KEY,
  applyUiScale, normalizeUiScale, readUiScale, uiScaleFromSearch,
} from '../frontend/src/lib/ui-scale.js'
import { UNSCALED, drawingSizes, scaleCss, uiScaleCss } from '../frontend/src/lib/ui-scale-css.js'

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
const bare = css => css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ')
const memory = (value = null) => {
  const map = new Map(value === null ? [] : [[UI_SCALE_STORAGE_KEY, value]])
  return { map, getItem: key => map.get(key) ?? null, setItem: (key, v) => map.set(key, String(v)), removeItem: key => map.delete(key) }
}
const page = () => {
  const props = {}
  return { dataset: {}, style: { setProperty: (name, value) => { props[name] = value } }, classList: { add() {}, remove() {} }, props }
}
const blocked = { getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') }, removeItem() { throw new Error('blocked') } }

test('a scale is a step of 5 from 75 to 125, and anything that is not a number is 100', () => {
  assert.deepEqual([UI_SCALE_DEFAULT, UI_SCALE_MIN, UI_SCALE_MAX, UI_SCALE_STEP], [100, 75, 125, 5])
  for (const [value, scale] of [
    [80, 80], ['80', 80], [' 90 ', 90], [82, 80], ['83', 85], [74, 75], [10, 75], [-80, 75], [126, 125], ['900', 125], [0, 75], ['0', 75],
    [null, 100], [undefined, 100], ['', 100], ['  ', 100], ['dense', 100], ['80%', 100], [NaN, 100], [Infinity, 100], ['Infinity', 100], [{}, 100], [true, 100],
  ]) assert.equal(normalizeUiScale(value), scale, String(value))
  assert.deepEqual(UI_SCALE_PRESETS.map(p => p.value), [80, 90, 100, 110])
  assert.ok(UI_SCALE_PRESETS.every(p => normalizeUiScale(p.value) === p.value && p.label))
})

test('an address can ask for a scale, but only for one there is', () => {
  for (const [search, scale] of [['?uiScale=80', 80], ['?theme=dark&uiScale=125', 125], ['?uiScale=75', 75]]) assert.equal(uiScaleFromSearch(search), scale)
  for (const search of ['', '?uiScale=', '?uiScale=82', '?uiScale=70', '?uiScale=130', '?uiScale=80.0', '?uiScale=+80', '?uiScale=080', '?uiScale=x', '?uiscale=80']) assert.equal(uiScaleFromSearch(search), null, search)
  assert.equal(readUiScale({ storage: memory('90'), search: '?uiScale=80' }), 80)
  assert.equal(readUiScale({ storage: memory('90'), search: '?uiScale=81' }), 90)
  assert.equal(readUiScale({ storage: memory('300'), search: '' }), 125)
  assert.equal(readUiScale({ storage: memory(), search: '' }), 100)
  assert.equal(readUiScale({ storage: blocked, search: '' }), 100)
})

test('a chosen scale is stored and shown; the default leaves nothing behind', () => {
  const [root, storage] = [page(), memory()]
  assert.equal(applyUiScale(80, { root, storage }), 80)
  assert.deepEqual([storage.map.get(UI_SCALE_STORAGE_KEY), root.dataset.uiScale, root.props['--ui-scale-pref']], ['80', '80', '0.8'])
  assert.equal(applyUiScale(999, { root, storage }), 125)
  assert.deepEqual([storage.map.get(UI_SCALE_STORAGE_KEY), root.props['--ui-scale-pref']], ['125', '1.25'])
  assert.equal(applyUiScale(100, { root, storage }), 100)
  assert.deepEqual([storage.map.size, root.dataset.uiScale, root.props['--ui-scale-pref']], [0, '100', '1'])
  assert.equal(applyUiScale(90, { root, storage: blocked }), 90)
  assert.equal(root.dataset.uiScale, '90', 'without storage it still applies to this page view')
})

test('the script before the first paint sets what the app would, ahead of the stylesheet', () => {
  const html = read('web/dist/index.html')
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)[1]
  assert.ok(html.indexOf('dataset.uiScale') > 0 && html.indexOf('dataset.uiScale') < html.indexOf('/dist/app.css'))
  const paint = (search, localStorage) => {
    const root = page()
    runInNewContext(script, { document: { documentElement: root }, URLSearchParams, window: { location: { search }, localStorage, matchMedia: () => ({ matches: false }) } })
    return [root.dataset.uiScale, root.props['--ui-scale-pref']]
  }
  for (const stored of [null, '', ' ', '80', ' 90 ', '82', '83', '10', '-5', '0', '900', 'x', 'Infinity', '1e2']) {
    for (const search of ['', '?uiScale=80', '?uiScale=82', '?uiScale=125', '?uiScale=130', '?uiScale=x', '?theme=dark&uiScale=75']) {
      const root = page()
      const scale = readUiScale({ storage: memory(stored), search })
      applyUiScale(scale, { root, storage: memory() })
      assert.deepEqual(paint(search, memory(stored)), [root.dataset.uiScale, root.props['--ui-scale-pref']], `${JSON.stringify(stored)} ${search}`)
    }
  }
  assert.deepEqual(paint('', blocked), ['100', '1'])
  assert.deepEqual(paint('?uiScale=80', blocked), ['80', '0.8'])
})

test('lengths follow the scale; hairlines, pictures, phones and animations do not', () => {
  const scaled = css => bare(scaleCss(css)).trim()
  for (const [css, want] of [
    ['.a { height: 32px; padding: 0 12px }', '.a { height: calc(32px*var(--ui-scale)); padding: 0 calc(12px*var(--ui-scale)) }'],
    ['.a { margin: -5px 1px; border: 1px solid; top: calc(100% + 6px) }', '.a { margin: calc(-5px*var(--ui-scale)) 1px; border: 1px solid; top: calc(100% + calc(6px*var(--ui-scale))) }'],
    ['.a { width: 34px; height: 34px }', '.a { width: calc(34px*var(--ui-scale)); height: calc(34px*var(--ui-scale)) }'],
    ['.a { width: 16px; height: 16px; margin: -2px }', '.a { width: calc(16px*var(--ui-scale-type)); height: calc(16px*var(--ui-scale-type)); margin: -2px }'],
    ['.a { padding: 2px 3px; gap: 2px }', '.a { padding: 2px calc(3px*var(--ui-scale)); gap: 2px }'],
    ['.a::-webkit-scrollbar { width: 8px; height: 8px }', null],
    ['.a { width: 14px; height: 14px; top: 2px }', '.a { width: calc(14px*var(--ui-scale)); height: calc(14px*var(--ui-scale)); top: calc(2px*var(--ui-scale)) }'],
    ['.a { width: 156px; height: 156px }', '.a { width: calc(156px*var(--ui-scale)); height: calc(156px*var(--ui-scale)) }'],
    ['.a { width: 220px; height: 32px; line-height: 18px }', '.a { width: calc(220px*var(--ui-scale-type)); height: calc(32px*var(--ui-scale)); line-height: calc(18px*var(--ui-scale-type)) }'],
    ['.a { width: 3px; height: 2px; flex: 1 1 0px; font-size: 12px; box-shadow: 0 4px 8px red }', null],
    ['.a { gap: calc(9px*var(--ui-scale)) }', null],
    ['.a { --lane-tight: clamp(0px, (164px - 100cqi) / 16, 1px) }', null],
    ['.ic-media-img { max-height: 220px }', null],
    ['.b > .ic-media-img:hover, .ic-att-thumb.is-broken { max-height: 220px }', null],
    ['.ic-media-img .c { gap: 6px }', '.ic-media-img .c { gap: calc(6px*var(--ui-scale)) }'],
    ['.ic-media-img-note { gap: 6px }', '.ic-media-img-note { gap: calc(6px*var(--ui-scale)) }'],
    ['@media (max-width: 860px) { .a { gap: 6px } @media (min-width: 1px) { .b { gap: 6px } } }', null],
    ['@keyframes k { from { transform: translateY(6px) } }', null],
    ['@media (max-width: 1280px) { .a { gap: 6px } } .b { gap: 6px }', '@media (max-width: 1280px) { .a { gap: calc(6px*var(--ui-scale)) } } .b { gap: calc(6px*var(--ui-scale)) }'],
    ['@container lane (max-width: 150px) { .a { gap: 6px } }', '@container lane (max-width: 150px) { .a { gap: calc(6px*var(--ui-scale)) } }'],
    ['/* .a { gap: 6px } */ .b { color: red }', null],
  ]) assert.equal(scaled(css), want ?? bare(css).trim(), css)
})

test('every stylesheet but tokens.css is scaled; at 100% it says what the source says, and every exception is still needed', async () => {
  const dir = fileURLToPath(new URL('../frontend/src/styles/', import.meta.url))
  let plugin
  uiScaleCss.setup({ onLoad: ({ filter }, load) => { plugin = { filter, load } } })
  const [files, built] = [readdirSync(dir).filter(file => file.endsWith('.css')), {}]
  for (const file of files) {
    assert.match(join(dir, file), plugin.filter)
    built[file] = (await plugin.load({ path: join(dir, file) }))?.contents
  }
  assert.deepEqual(files.filter(file => built[file] === undefined), ['tokens.css'])
  const selectors = []
  let lengths = 0
  for (const [file, css] of Object.entries(built).filter(([, css]) => css)) {
    const source = read(`frontend/src/styles/${file}`)
    lengths += css.match(/calc\(-?[\d.]+px\*var\(--ui-scale(?:-type)?\)\)/g)?.length ?? 0
    const at100 = css.replace(/calc\((-?[\d.]+px)\*var\(--ui-scale(?:-type)?\)\)/g, '$1')
    assert.equal(bare(file === 'app.css' ? at100.slice(0, at100.indexOf(':where(svg[viewBox]')) : at100).trim(), bare(source).trim(), file)
    selectors.push(...[...bare(source).matchAll(/([^{};]+)\{/g)].map(m => m[1]))
  }
  assert.ok(lengths > 1500, `${lengths} lengths`)
  assert.deepEqual(UNSCALED.filter(name => !selectors.some(selector => new RegExp(`\\.${name}(?![\\w-])`).test(selector))), [])
  assert.match(drawingSizes(), /^:where\(svg\[viewBox\]\[width="8"\]\[height="8"\]\)\{width:calc\(8px\*var\(--ui-scale-type\)\);/)
  assert.ok(built['app.css'].endsWith(drawingSizes()))
})

test('tokens: every length of tokens.css has its scaled one, from the same number', () => {
  const values = css => new Map([...css.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(m => [m[1], m[2]]))
  const base = new Map([...values(read('frontend/src/styles/tokens.css'))].filter(([, value]) => /^[\d.]+px$/.test(value)))
  const app = read('frontend/src/styles/app.css')
  const start = app.indexOf(":root[data-ui-scale]:not([data-ui-scale='100']) {")
  const scaled = new Map([...values(app.slice(start, app.indexOf('}', start)))].filter(([name]) => !name.startsWith('--ui-scale')))
  // A pill is round at any size, a phone has no display scale, and the rest are effects. A token that names another one
  // follows it by itself.
  const fixed = /^--(?:radius-full$|phone-|overlay-blur$|motion-|ic-vt-)/
  assert.deepEqual([...scaled.keys()], [...base.keys()].filter(name => !fixed.test(name)))
  for (const [name, value] of scaled) assert.ok(value.includes(`calc(${base.get(name)} * var(--ui-scale`), `${name}: ${value} from ${base.get(name)}`)
  // Six different sizes at every scale. Below 100% the smallest is 11px; from 100% on it is 12px or more.
  const at = (name, scale) => Math.max(...scaled.get(name).match(/[\d.]+(?=px)/g).map((n, i, all) => (i === all.length - 1 ? n * scale : Number(n))))
  for (let scale = UI_SCALE_MIN; scale <= UI_SCALE_MAX; scale += UI_SCALE_STEP) {
    const steps = ['xs', 'sm', 'md', 'lg', 'xl', '2xl'].map(step => at(`--fs-${step}`, scale / 100))
    assert.ok(steps[0] >= (scale < 100 ? 11 : 12) && steps.every((size, i) => !i || size > steps[i - 1]), `${scale}%: ${steps}`)
  }
})

test('the sidebar folds to a rail of any width', () => {
  for (const style of SIDEBAR_STYLES) {
    for (const scale of [0.75, 1, 1.25]) {
      const [open, rail] = [252, 68].map(width => dragFrame(width * scale, style))
      assert.deepEqual(sidebarFrame(open, rail.width, 1000, style), { ...rail, done: true }, `${style} ${scale}: the labels are gone`)
      assert.deepEqual(sidebarFrame(rail, open.width, 1000, style), { ...open, done: true }, `${style} ${scale}: and back`)
    }
  }
})

test('command palette: the presets, with the current one marked; none on phones', () => {
  const scales = uiScale => buildPaletteCommands({ uiScale }).filter(item => item.kind === 'set-ui-scale')
  assert.deepEqual(scales(80).map(item => item.scale), [80, 90, 100, 110])
  const [dense, compact] = scales(80)
  assert.notEqual(dense.subtitle, UI_SCALE_PRESETS[0].label)
  assert.equal(compact.subtitle, UI_SCALE_PRESETS[1].label)
  assert.ok(scales(85).every((item, i) => item.subtitle === UI_SCALE_PRESETS[i].label), 'a scale between the presets marks none')
  assert.deepEqual([scales(null), scales(undefined)], [[], []])
})
