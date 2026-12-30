// @tier render @area engine topics shell
// Choosing a model opens one centred dialog (topic picker and agent form). Providers are filter chips, and the same
// dialog decides which models are listed: hidden models live in localStorage only and are left out of both lists and
// the ⌘K palette. On a phone one press of the back key closes the dialog and nothing below it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildPaletteCommands } from '../frontend/src/lib/command-palette.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import { buildModelPickerGroups, flattenPickerItems } from '../frontend/src/lib/model-picker.js'
import { openCoreDb } from '../src/core/db.mjs'
import { settleFrames } from './helpers/deterministic.mjs'
import { seedFonts } from './helpers/k460-font-scale.mjs'
import { atRest } from './helpers/page-at-rest.mjs'
import { wearLook } from './helpers/palette-looks.mjs'
import { gone, openPhonePage, shows, withPhonePage } from './helpers/phone-page.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, rpc, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = rel => readFileSync(join(ROOT, rel), 'utf8')
const BANNER = ' * Centred model dialog: provider chips and model visibility management'
const KEY = 'ic.hiddenModels.v1'
// Imported per test: a broken module fails the tests that use it, not the whole file.
const visibility = () => import('../frontend/src/lib/model-visibility.js')

/** One localStorage shared by several "tabs": a write notifies every window but the writer's, like a browser. */
function fakeBrowser() {
  const data = new Map()
  const tabs = []
  return {
    data,
    tab() {
      const handlers = new Set()
      const events = { addEventListener: (_, fn) => handlers.add(fn), removeEventListener: (_, fn) => handlers.delete(fn) }
      const tell = key => { for (const other of tabs) if (other !== handlers) for (const fn of other) fn({ key }) }
      const storage = {
        getItem: k => (data.has(k) ? data.get(k) : null),
        setItem: (k, v) => { data.set(k, String(v)); tell(k) },
        removeItem: k => { data.delete(k); tell(k) },
      }
      tabs.push(handlers)
      return { storage: () => storage, events: () => events, handlers }
    },
  }
}

test('模型弹窗 纯函数：可见性键按引擎 + 模型 ID 精确对应，引擎别名互通，引擎默认不可隐藏', async () => {
  const { modelVisibilityKey: key, isModelHidden } = await visibility()
  assert.equal(key('codex-acp', 'gpt-9'), key('codex', ' gpt-9 '))
  assert.equal(key('cursor-cli', 'm'), key('cursor', 'm'))
  assert.notEqual(key('codex-acp', 'gpt-9'), key('hermes-acp', 'gpt-9'), 'same id, another engine')
  assert.notEqual(key('codex-acp', 'gpt-9'), key('codex-acp', 'GPT-9'), 'ids are exact')
  assert.notEqual(key('codex-acp', 'gpt-9'), key('codex-acp', 'gpt-9-mini'))
  for (const [h, m] of [['', 'x'], ['codex-acp', ''], [null, null], [undefined, 'x']]) assert.equal(key(h, m), '')
  const hidden = new Set([key('codex-acp', 'gpt-9')])
  assert.equal(isModelHidden(hidden, 'codex-acp', 'gpt-9'), true)
  assert.equal(isModelHidden(hidden, 'codex-acp', ''), false)
  assert.equal(isModelHidden(null, 'codex-acp', 'gpt-9'), false)
})

test('模型弹窗 存储：损坏 / 异形内容按空处理；读写抛错不影响本页使用；清空后不留键', async () => {
  const { createHiddenModelsStore, parseHiddenModels, HIDDEN_MODELS_KEY } = await visibility()
  assert.equal(HIDDEN_MODELS_KEY, KEY)
  for (const raw of [null, undefined, '', '{', 'null', '7', '{"a":1}', '"codex::x"']) assert.equal(parseHiddenModels(raw).size, 0, String(raw))
  assert.deepEqual([...parseHiddenModels('["codex::gpt-9", 1, null, "", "::x", "codex::", "plain", "a::b::c"]')], ['codex::gpt-9', 'a::b::c'])

  const browser = fakeBrowser()
  const store = createHiddenModelsStore(browser.tab())
  assert.equal(store.getSnapshot(), store.getSnapshot(), 'stable snapshot between changes')
  let calls = 0
  const off = store.subscribe(() => { calls += 1 })
  store.setHidden(['codex::b', 'codex::a', ''], true)
  assert.equal(browser.data.get(KEY), '["codex::a","codex::b"]')
  store.setHidden(['codex::a'], true)
  assert.equal(calls, 1, 'one notification per real change')
  store.setHidden(['codex::a', 'codex::b'], false)
  assert.equal(browser.data.has(KEY), false)
  store.setHidden(['codex::a'], true)
  store.clear()
  assert.equal(browser.data.has(KEY), false)
  off()

  const denied = () => { throw new Error('denied') }
  for (const storage of [denied, () => undefined, () => ({ getItem: () => null, setItem: denied, removeItem: denied })]) {
    const blocked = createHiddenModelsStore({ storage, events: () => undefined })
    let told = 0
    blocked.subscribe(() => { told += 1 })
    blocked.setHidden(['codex::a'], true)
    blocked.setHidden(['codex::b'], true)
    assert.deepEqual([...blocked.getSnapshot()], ['codex::a', 'codex::b'], 'kept in memory for this page')
    blocked.setHidden(['codex::a'], false)
    assert.deepEqual([...blocked.getSnapshot()], ['codex::b'])
    assert.equal(told, 3)
  }
})

test('模型弹窗 存储：两个标签页即时同步，互不覆盖对方的写入；退订后不再监听', async () => {
  const { createHiddenModelsStore } = await visibility()
  const browser = fakeBrowser()
  const [tabA, tabB] = [browser.tab(), browser.tab()]
  const [a, b] = [createHiddenModelsStore(tabA), createHiddenModelsStore(tabB)]
  let seen = 0
  const off = b.subscribe(() => { seen += 1 })
  a.subscribe(() => {})
  a.setHidden(['codex::a'], true)
  assert.deepEqual([...b.getSnapshot()], ['codex::a'])
  assert.equal(seen, 1)
  b.setHidden(['codex::b'], true)
  assert.deepEqual([...a.getSnapshot()].sort(), ['codex::a', 'codex::b'])
  for (const fn of tabB.handlers) fn({ key: 'something-else' })
  assert.equal(seen, 2, 'other keys are ignored')
  off()
  assert.equal(tabB.handlers.size, 0)
  a.setHidden(['codex::c'], true) // b hears nothing, but still starts from what is stored
  b.setHidden(['codex::a'], false)
  assert.deepEqual(JSON.parse(browser.data.get(KEY)), ['codex::b', 'codex::c'])
  browser.data.clear()
  for (const fn of tabA.handlers) fn({ key: null }) // localStorage.clear() in another tab
  assert.equal(a.getSnapshot().size, 0)
  // A local action can read a remote change before its asynchronous storage event arrives.
  let syncs = 0
  a.subscribe(() => { syncs++ })
  browser.data.set(KEY, '["codex::a"]')
  a.setHidden(['codex::a'], true)
  for (const fn of tabA.handlers) fn({ key: KEY })
  assert.equal(syncs, 1)
  assert.deepEqual([...a.getSnapshot()], ['codex::a'])
})

test('模型弹窗 列表：选择视图去掉隐藏项，当前 / 待生效仍在并带标记；管理视图每个模型一行，不改原数据', async () => {
  const { modelVisibilityKey: key, selectableModelGroups, manageableModelGroups } = await visibility()
  const groups = buildModelPickerGroups({
    agent: { modelConfigs: [
      { id: 'now', harness: 'hermes-acp', model: 'alpha/a-1', effort: 'high' },
      { id: 'low', harness: 'hermes-acp', model: 'alpha/a-1', effort: 'low' },
      { id: 'engine-default', harness: 'codex-acp', model: '' },
    ] },
    activeConfigId: 'now',
    pendingConfigId: 'catalog:hermes-acp:alpha/a-2',
    catalogModels: ['alpha/a-2', 'alpha/a-3', 'beta/b-1'].map(id => ({ id, harness: 'hermes-acp' })),
  })
  const before = JSON.stringify(groups)
  const hidden = new Set(['alpha/a-1', 'alpha/a-2', 'alpha/a-3'].map(m => key('hermes-acp', m)))
  const view = selectableModelGroups(groups, hidden)
  assert.deepEqual(flattenPickerItems(view.groups).map(i => [i.id, Boolean(i.isHidden)]), [
    ['now', true], ['catalog:hermes-acp:alpha/a-2', true], ['low', true],
    ['catalog:hermes-acp:beta/b-1', false], ['engine-default', false],
  ])
  assert.equal(view.omitted, 1, 'only a-3: presets are never filtered')
  assert.deepEqual(flattenPickerItems(manageableModelGroups(groups, hidden)).map(i => [i.fullModel, i.isHidden]), [
    ['alpha/a-1', true], ['alpha/a-2', true], ['alpha/a-3', true], ['beta/b-1', false],
  ])
  assert.equal(JSON.stringify(groups), before)
  assert.deepEqual(selectableModelGroups(groups, new Set()).groups, groups)
})

test('模型弹窗 ⌘K：目录模型按隐藏集合过滤；预设与其他命令不变；不传参数时与原来一致', async () => {
  const { modelVisibilityKey: key } = await visibility()
  const opts = {
    activeTopic: { id: 'tp' },
    chiefAgent: { modelConfigs: [{ id: 'cfg', harness: 'codex-acp', model: 'gpt-9' }] },
    catalogModels: [{ id: 'gpt-9', harness: 'codex-acp' }, { id: 'gpt-8', harness: 'codex-acp' }, { id: 'gpt-8', harness: 'hermes-acp' }],
  }
  const all = buildPaletteCommands(opts)
  assert.deepEqual(buildPaletteCommands({ ...opts, hiddenModels: new Set() }), all)
  const hiddenModels = new Set([key('codex-acp', 'gpt-9'), key('codex-acp', 'gpt-8')])
  const some = buildPaletteCommands({ ...opts, hiddenModels })
  assert.deepEqual(some.filter(a => a.kind === 'select-model').map(a => a.id), ['model:preset:cfg', 'model:catalog:hermes-acp:gpt-8'])
  assert.equal(some.length, all.length - 1)
  const activeTopic = { id: 'tp', modelState: {
    configId: 'catalog:codex-acp:gpt-8:high',
    pendingSelection: { configId: 'catalog:hermes-acp:gpt-8' },
  } }
  hiddenModels.add(key('hermes-acp', 'gpt-8'))
  assert.deepEqual(buildPaletteCommands({ ...opts, activeTopic, hiddenModels }), all, 'current and queued catalog entries survive too')
})

test('模型弹窗 供应商标签：四边各数没露全的标签，露出一部分也算没露全，1px 以内不算', async () => {
  const { countCutOff } = await import('../frontend/src/lib/chip-overflow.js')
  const box = { top: 100, bottom: 200, left: 0, right: 300 }
  const chip = (top, left = 10) => ({ top, bottom: top + 28, left, right: left + 80 })
  const none = { top: 0, bottom: 0, left: 0, right: 0 }
  assert.deepEqual(countCutOff(box, []), none)
  assert.deepEqual(countCutOff(box, [chip(102), chip(136), chip(170)]), none, 'three whole rows')
  assert.deepEqual(countCutOff(box, [chip(99), chip(173), chip(136, -1), chip(136, 221)]), none, 'one pixel of rounding')
  assert.deepEqual(countCutOff(box, [chip(102), chip(174), chip(204), chip(204, 100)]), { ...none, bottom: 3 }, 'partly and wholly below')
  assert.deepEqual(countCutOff(box, [chip(68), chip(98), chip(136)]), { ...none, top: 2 })
  assert.deepEqual(countCutOff(box, [chip(136, -50), chip(136, 50), chip(136, 250), chip(136, 400)]), { ...none, left: 1, right: 2 })
})

test('模型弹窗 接线：两个入口共用 ModelSelectModal；不再有原生厂商下拉与贴身定位；管理行只切换可见性', () => {
  const src = name => read(`frontend/src/components/${name}.jsx`)
  const modal = src('ModelSelectModal')
  for (const [name, text] of [['ModelSelectModal', modal], ['ModelProviderSelect', src('ModelProviderSelect')], ['ModelPicker', src('ModelPicker')], ['ModelCombobox', src('ModelCombobox')]]) {
    assert.doesNotMatch(text, /<select\b|<datalist\b/, name)
    assert.doesNotMatch(text, /getBoundingClientRect\(\)[\s\S]*maxListHeight/, name)
    if (/Picker|Combobox/.test(name)) assert.match(text, /<ModelSelectModal\b/, name)
  }
  assert.match(modal, /ic-backdrop ic-model-select-backdrop/)
  assert.match(modal, /ic-modal ic-model-select/)
  assert.match(modal, /\n    document\.body,\n  \)/)
  const [managed, selecting] = modal.slice(modal.indexOf('const renderRow')).split('role="option"')
  assert.match(managed, /role="switch"[\s\S]*onClick=\{\(\) => setVisibility\(\[item\], !item\.isHidden\)\}/)
  assert.match(modal, /const setVisibility = \(rows, hide\) => hiddenModels\.setHidden\(rows\.flatMap\(item => hide \? \[item\.visibilityKey\] : item\.visibilityKeys\), hide\)/)
  assert.doesNotMatch(managed, /onSelect/)
  assert.match(selecting, /onClick=\{\(\) => onSelect\?\.\(item\)\}/)
  assert.match(src('AgentsView'), /<ModelCombobox\b[^>]*\bharness=\{rowHarness\}/)
  assert.doesNotMatch(src('WorkbenchView'), /placeModelPicker/)
  assert.doesNotMatch(modal, /visibleFrame|visualViewport|marginTop/i)
  assert.match(src('CardDeckStage'), /\.ic-model-select-backdrop:not\(\.is-closing\)/)
  assert.doesNotMatch(read('frontend/src/lib/model-visibility.js'), /\brpc\(|fetch\(|from 'react'/)
})

test('模型弹窗 样式与文案：独立顶层块，在应用内更新块之后、#81 之前，只用 token；modelSelect.* / modelCombobox.* / modelProviderSelect.* 中英成对', () => {
  const css = read('frontend/src/styles/app.css')
  const only = text => {
    const at = css.indexOf(text)
    assert.ok(at > 0 && css.indexOf(text, at + 1) === -1, `exactly one: ${text}`)
    return at
  }
  const at = only(BANNER)
  assert.ok(only(' * k377 In-app update') < at && at < only(' * #81 Mobile touch targets'), 'after the in-app update block, before #81')
  const [start, end] = [css.lastIndexOf('/* ====', at), css.indexOf('/* ====', at)]
  assert.ok(start > 0 && end > at)
  const block = css.slice(start, end)
  const depth = text => [...text.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/[{}]/g)].reduce((n, [brace]) => n + (brace === '{' ? 1 : -1), 0)
  assert.deepEqual([depth(css.slice(0, start)), depth(block)], [0, 0], 'a top-level block, not nested in a media query')
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(|!important|@keyframes|transition/)
  const phoneInput = '.ic-model-select .ic-model-picker-search input[type="search"]'
  assert.ok(block.includes(phoneInput))
  for (const m of block.matchAll(/font-size:\s*([^;]+);/g)) {
    const rule = block.slice(block.lastIndexOf('}', m.index) + 1, m.index)
    if (rule.includes(phoneInput)) assert.equal(m[1], 'var(--fs-lg)', '16px phone field avoids automatic zoom')
    else assert.match(m[1], /^var\(--fs-(xs|sm)\)$/, m[0])
  }
  const masks = [...block.matchAll(/^\s*(-webkit-)?mask-image: (.+);$/gm)]
  assert.deepEqual(masks.filter(m => m[1]).map(m => m[2]), masks.filter(m => !m[1]).map(m => m[2]), 'Safari gets every fade too')
  assert.ok(masks.length >= 4, 'fades for rows and for the single phone row')
  // The dialog moves only through the shared modal motion, which has the reduced-motion fallback.
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n  \.ic-modal,\n  \.ic-modal\.is-closing,[\s\S]*?animation: none !important;/)
  const mine = dict => Object.keys(dict).filter(k => /^(modelSelect|modelCombobox|modelProviderSelect)\./.test(k)).sort()
  assert.equal(mine(zh).length, 23)
  assert.deepEqual(mine(zh), mine(en))
  const params = s => (s.match(/\{\w+\}/g) || []).sort()
  for (const k of mine(zh)) {
    assert.deepEqual(params(zh[k]), params(en[k]), k)
    assert.doesNotMatch(en[k], /\p{Script=Han}/u, k)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Real render: kernel + Chromium on web/dist. The model catalog and the list of engines are fixed in the page, so what is
// installed on the machine running the test does not matter; topic, agents and set-topic-model are the real kernel's.

const binary = findChromium()
const skip = !binary && '未找到 Chromium 或 Chrome'
const model = (harness, id) => ({ id, harness, contextWindow: 200000 })
const CATALOG = {
  harnesses: [
    { id: 'hermes-acp', name: 'Hermes', status: { state: 'available', installed: true } },
    { id: 'codex-acp', name: 'Codex', status: { state: 'available', installed: true } },
    { id: 'qwen-acp', name: 'Qwen', status: { state: 'not-installed', installed: false } },
  ],
  models: [
    ...[1, 2, 3].map(n => model('hermes-acp', `alpha/a-${n}`)),
    ...Array.from({ length: 14 }, (_, i) => model('hermes-acp', `beta/b-${i + 1}`)),
    model('hermes-acp', 'gamma/shared'), model('codex-acp', 'gamma/shared'), model('codex-acp', 'gamma/g-2'),
  ],
}

/**
 * Page-side, before the app. The address can ask for another language (`locale`) and for a catalog of that many
 * providers with three models each (`vendors`). Their chips have one width, so the number of rows does not depend on the
 * fonts of the machine.
 */
function pageSetup(catalog) {
  const asked = new URLSearchParams(location.search)
  const vendors = Number(asked.get('vendors'))
  if (vendors) {
    catalog = {
      harnesses: catalog.harnesses.slice(0, 1),
      models: Array.from({ length: vendors }, (_, i) => `vendor-${String(i + 1).padStart(2, '0')}`)
        .flatMap(v => [1, 2, 3].map(n => ({ id: `${v}/m-${n}`, harness: 'hermes-acp', contextWindow: 200000 }))),
    }
    document.addEventListener('DOMContentLoaded', () => {
      document.head.appendChild(document.createElement('style')).textContent = '.ic-model-select-providers > button { width: 100px }'
    })
  }
  const error = message => { (window.__pageErrors ||= []).push(String(message)) }
  window.addEventListener('error', e => error(e.message))
  window.addEventListener('unhandledrejection', e => error(e.reason))
  const report = console.error
  console.error = (...args) => { error(args[0]); report(...args) }
  localStorage.setItem('infinite-code:welcome-seen', '1')
  sessionStorage.setItem('infinite-code:welcome-seen', '1')
  localStorage.setItem('infinite-code:locale', asked.get('locale') || 'zh')
  const original = window.fetch
  window.__calls = []
  window.fetch = async (url, init) => {
    const name = /\/api\/rpc\/([\w-]+)/.exec(String(url))?.[1]
    if (name) window.__calls.push(name)
    if (name === 'get-model-catalog' || name === 'refresh-harnesses') {
      return new Response(JSON.stringify({ ok: true, result: catalog }), { headers: { 'content-type': 'application/json' } })
    }
    const response = await original(url, init)
    if (!name || !response.ok) return response
    // ⌘K takes the installed engines from the board snapshot: get-state returns it, an action's answer carries it as `state`.
    const body = await response.json()
    for (const snapshot of [body.result, body.result?.state]) {
      if (snapshot?.harnesses) snapshot.harnesses = catalog.harnesses
    }
    return Response.json(body)
  }
}

/** Page-side: the open dialog as plain data. */
function probeDialog(id) {
  const q = s => document.querySelector(`[data-testid="${id}${s}"]`)
  const dialog = q('')
  if (!dialog || dialog.dataset.presence !== 'open') return null
  const box = dialog.getBoundingClientRect()
  const list = dialog.querySelector('.ic-model-picker-list').getBoundingClientRect()
  const rows = s => [...document.querySelectorAll(`[data-testid="${id}${s}"]`)]
  const small = [...dialog.querySelectorAll('button, .ic-model-picker-search')].filter(el => el.offsetWidth && (el.offsetHeight < 40 || el.offsetWidth < 40))
  return {
    box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height },
    vw: innerWidth, vh: innerHeight,
    settled: dialog.getAnimations().every(a => a.playState === 'finished'),
    inBody: dialog.parentElement.parentElement === document.body,
    modal: dialog.getAttribute('aria-modal'),
    selects: document.querySelectorAll('.ic-model-select select').length,
    focus: document.activeElement?.dataset?.testid || '',
    focusInside: dialog.contains(document.activeElement),
    query: q('-search').value,
    managing: q('-manage').getAttribute('aria-pressed') === 'true',
    hiddenCount: Number(/\d+/.exec(q('-hidden-count')?.textContent || '0')[0]),
    chips: Object.fromEntries([...dialog.querySelectorAll('[data-provider]')].map(b => [b.dataset.provider || 'all', Number(b.lastElementChild.textContent)])),
    options: rows('-option').map(b => b.dataset.model),
    current: rows('-option').filter(b => b.getAttribute('aria-selected') === 'true').map(b => b.dataset.model),
    badged: rows('-hidden-badge').map(b => b.closest('button').dataset.model),
    toggles: Object.fromEntries(rows('-visibility').map(b => [`${b.dataset.harness}|${b.dataset.model}`, b.getAttribute('aria-checked') === 'true'])),
    omitted: q('-omitted')?.textContent || '',
    missing: q('-missing')?.textContent || '',
    listHeight: list.height,
    overflowX: Math.max(dialog.scrollWidth - dialog.clientWidth, document.documentElement.scrollWidth - innerWidth),
    wide: [...dialog.querySelectorAll('button, input')].filter(el => !el.closest('.ic-model-select-providers') && el.offsetWidth > 1 && el.getBoundingClientRect().right > box.right + 0.5).length,
    small: small.map(el => el.dataset.testid || el.className),
  }
}

/**
 * Page-side: the provider chips of the open topic picker. `cut` is how far the last chip reaches below the visible edge.
 * `below` and `edges` are measured here; `more` and `fades` are what the dialog says about them. `band` is the width of
 * the fade at the start and at the end, read from the mask in use.
 */
function probeChips() {
  const dialog = document.querySelector('[data-testid="model-picker"]')
  const bar = document.querySelector('[data-testid="model-picker-provider"]')
  if (!bar || dialog.dataset.presence !== 'open' || !dialog.getAnimations().every(a => a.playState === 'finished')) return null
  const buttons = [...bar.querySelectorAll('button')]
  const chips = buttons.map(b => b.getBoundingClientRect())
  const box = bar.getBoundingClientRect()
  const body = dialog.querySelector('.ic-modal-body')
  const list = dialog.querySelector('.ic-model-picker-list')
  const beyond = { top: c => box.top - c.top, bottom: c => c.bottom - box.bottom, left: c => box.left - c.left, right: c => c.right - box.right }
  const edges = Object.keys(beyond)
  const whole = c => edges.every(e => beyond[e](c) <= 1)
  const mask = getComputedStyle(bar).maskImage
  return {
    chips: chips.length,
    rows: new Set(chips.map(c => Math.round(c.top))).size,
    height: bar.clientHeight,
    scrollHeight: bar.scrollHeight,
    scrolled: bar.scrollTop,
    cut: Math.max(...chips.map(c => c.bottom)) - (box.top + bar.clientTop + bar.clientHeight),
    below: chips.filter(c => beyond.bottom(c) > 1).length,
    edges: edges.filter(e => chips.some(c => beyond[e](c) > 1)),
    fades: edges.filter(e => bar.classList.contains(`has-fade-${e}`)),
    masked: mask !== 'none',
    band: [/\) ([\d.]+)px,/, /calc\(100% - ([\d.]+)px\)/].map(width => Number(width.exec(mask)?.[1] || 0)),
    pad: parseFloat(getComputedStyle(bar).scrollPaddingTop) || 0,
    more: document.querySelector('[data-testid="model-picker-provider-more"]')?.textContent || '',
    whole: buttons.filter((_, i) => whole(chips[i])).map(b => b.dataset.provider),
    covered: buttons.filter((b, i) => whole(chips[i]) && !b.contains(document.elementFromPoint((chips[i].left + chips[i].right) / 2, (chips[i].top + chips[i].bottom) / 2))).length,
    overflowX: Math.max(bar.scrollWidth - bar.clientWidth, dialog.scrollWidth - dialog.clientWidth, document.documentElement.scrollWidth - innerWidth),
    extraGap: list.getBoundingClientRect().top - box.bottom - parseFloat(getComputedStyle(body).rowGap),
    list: list.clientHeight,
    listTop: list.getBoundingClientRect().top,
    bodyScrolls: body.scrollHeight > body.clientHeight,
    bodyScrolled: body.scrollTop,
    focus: document.activeElement?.dataset?.provider ?? document.activeElement?.dataset?.testid ?? '',
    focusClear: Math.min(99, ...buttons.flatMap((b, i) => (b === document.activeElement ? edges.filter(e => bar.classList.contains(`has-fade-${e}`)).map(e => -beyond[e](chips[i])) : []))),
  }
}

/** The hint and the fades say what is really out of sight: the number of chips below, and the edges that cut chips. */
const truthful = d => Number(/\d+/.exec(d.more)?.[0] || 0) === d.below && d.fades.join() === d.edges.join() && d.masked === d.edges.length > 0
const quiet = d => d.more === '' && d.fades.length === 0 && Math.abs(d.extraGap) <= 0.5
/** Rows fade over 34px, the single phone row over 20px, an edge that cuts nothing over 0px; Tab stops clear of it. */
const faded = (d, width) => {
  const at = (a, b) => (d.fades.includes(a) || d.fades.includes(b) ? width : 0)
  assert.deepEqual([d.band, d.pad], [[at('top', 'left'), at('bottom', 'right')], width], JSON.stringify(d))
}

/** Page-side: two pictures of the chips, with and without the fade -> what is left of each whole chip, 1 = all of it. */
async function inkLeft(faded, plain) {
  const bar = document.querySelector('[data-testid="model-picker-provider"]')
  const box = bar.getBoundingClientRect()
  const [a, b] = await Promise.all([faded, plain].map(async data => {
    const image = await createImageBitmap(new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: 'image/png' }))
    const ctx = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height }).getContext('2d')
    ctx.drawImage(image, 0, 0)
    return ctx.getImageData(0, 0, image.width, image.height)
  }))
  const zoom = a.width / box.width
  const ink = (img, c) => { // distance from the colour of the dialog, which shows in the corner of the box
    let sum = 0
    for (let y = Math.round((c.top - box.top) * zoom); y < (c.bottom - box.top) * zoom; y++) {
      for (let x = Math.round((c.left - box.left) * zoom); x < (c.right - box.left) * zoom; x++) {
        for (let i = 0; i < 3; i++) sum += Math.abs(img.data[(y * img.width + x) * 4 + i] - b.data[i])
      }
    }
    return sum
  }
  return [...bar.children].map(chip => ({ provider: chip.dataset.provider, c: chip.getBoundingClientRect() }))
    .filter(({ c }) => c.top >= box.top && c.bottom <= box.bottom && c.left >= box.left && c.right <= box.right)
    .map(({ provider, c }) => ({ provider, top: Math.round(c.top - box.top), left: c.left - box.left, right: box.right - c.right, ink: ink(a, c) / ink(b, c) }))
}

const id = name => `[data-testid="${name}"]`
const at = selector => `document.querySelector(${JSON.stringify(selector)})`
const setup = catalog => `() => {
  (${pageSetup})(${JSON.stringify(catalog)});
  Object.assign(window, { probeDialog: ${probeDialog}, probeChips: ${probeChips}, truthful: ${truthful}, quiet: ${quiet} });
}`
const PICK = 'model-picker'
const CAPSULE = id('topic-model-capsule')
const OPTIONS = id('composer-options')
const SEARCH = id('model-picker-search')
const MANAGE = id('model-picker-manage')
const CHIPS = id('model-picker-provider')
const MORE = id('model-picker-provider-more')
const chip = provider => `${CHIPS} [data-provider="${provider}"]`
const searching = `document.activeElement === ${at(SEARCH)}`

/** What the kernel starts with: one topic, and a chief with these models. */
function seedModels(dataDir, models, topic = {}) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    const chief = db.listAgents().find(a => a.role === 'chief')
    db.saveAgent({ ...chief, harness: 'hermes-acp', modelConfigs: models.map(([config, harness, name]) => ({ id: config, harness, model: name, effort: '' })) })
    db.createTopic({ id: 'tp-models', title: '选模型', autopilot: false })
    if (topic.modelState) db.updateTopic('tp-models', topic)
  } finally {
    db.close()
  }
}

/**
 * A kernel and a page of the workbench. A visit shows what its address asks for and what the test has stored, nothing is
 * left over from the one before. The waits run in the page: what decides them (`ok`) sees its argument and nothing else
 * of the test. Repeated openings have reduced motion; `motion(true)` where the animation itself matters.
 */
function modelTest(name, models, timeout, body) {
  renderTest('模型弹窗 ' + name, { skip, timeout }, async signal => {
    const [port, mcpPort] = await freePorts(2)
    const root = makeTempRoot('ic-k485-models-')
    const pages = []
    let kernel, browser
    const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
    try {
      seedModels(join(root, 'data'), models)
      kernel = startKernel({ repo: ROOT, root, port, mcpPort })
      const { base } = kernel
      await waitFor(async () => (await fetchBounded(base + '/api/system/info')).ok, 'kernel')
      browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
      const tab = async options => {
        pages.push(await openPage(browser.debugPort, options))
        await pages.at(-1).send('Page.enable')
        return atRest(pages.at(-1), setup(CATALOG))
      }
      const page = await tab()
      const { send, evaluate, wait } = page
      await send('Page.bringToFront')
      const size = (width, height, mobile = false) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
      const motion = on => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: on ? 'no-preference' : 'reduce' }] })
      const noErrors = async () => assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
      let visits = 0
      const visit = async (query = '') => {
        await noErrors()
        const mark = `visit=${++visits}.`
        await send('Page.navigate', { url: `${base}/?topic=tp-models${query}&${mark}` })
        await waitFor(() => evaluate(`location.search.endsWith('${mark}') && Boolean(window.soon)`), 'new page')
      }
      /** What `probe` finds once `ok` holds for it. */
      const until = (probe, ok, what) => wait(`(d => d && (${ok})(d) && d)(${probe})`, what)
        .catch(async err => { throw new Error(`${what}: ${JSON.stringify(await evaluate(probe))}`, { cause: err }) })
      const dialog = (name, ok, what) => until(`probeDialog('${name}')`, `d => d.settled && (${ok})(d)`, what)
      const chips = (ok, what) => until('probeChips()', `d => truthful(d) && (${ok})(d)`, what)
      const mouse = async ({ x, y }) => {
        for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
      }
      const key = async (name, modifiers = 0) => {
        const vk = { Tab: 9, Enter: 13, Escape: 27, ArrowUp: 38, ArrowDown: 40, Backspace: 8, k: 75 }[name]
        const press = { key: name, code: name === 'k' ? 'KeyK' : name, windowsVirtualKeyCode: vk, modifiers }
        await send('Input.dispatchKeyEvent', { type: 'keyDown', ...press, text: name === 'Enter' ? '\r' : undefined })
        await send('Input.dispatchKeyEvent', { type: 'keyUp', ...press })
      }
      await motion(false)
      await body({ ...page, base, tab, size, motion, visit, dialog, chips, mouse, key })
      await noErrors()
    } finally {
      unwatch()
      for (const page of pages) page.close()
      await stop(browser?.proc)
      await stop(kernel?.proc)
      removeTempRoot(root)
    }
  })
}

modelTest('真实页面：工作台与 Agent 页的居中弹窗，选择、单条 / 批量隐藏、刷新与跨标签页同步、⌘K 过滤，1440 与 390 / 340 视口', [
  ['cfg-main', 'hermes-acp', 'alpha/a-1'], ['cfg-next', 'codex-acp', 'gamma/g-2'],
], 140_000, async ({ send, evaluate, wait, look, tap, base, tab, size, motion, visit, dialog, mouse, key }) => {
  const state = async () => (await rpc(base, 'get-state', {})).result
  const chief = (await state()).agents.find(a => a.role === 'chief')
  const routes = async () => JSON.stringify((await state()).agents.map(a => [a.id, a.harness, a.model, a.modelConfigs]))
  const savedRoutes = await routes()
  assert.match(savedRoutes, /alpha\/a-1/)
  const topicModel = async () => (await state()).topics.find(t => t.id === 'tp-models').activeConfigId
  const stored = () => evaluate(`JSON.parse(localStorage.getItem('${KEY}') || '[]')`)
  const switches = () => evaluate("window.__calls.filter(n => n === 'set-topic-model').length")

  const type = async (name, text) => {
    await evaluate(`${at(id(name))}.focus(), ${at(id(name))}.select()`)
    if (text) await send('Input.insertText', { text })
    else await key('Backspace')
    await wait(`${at(id(name))}.value === ${JSON.stringify(text)}`, `typed ${text}`)
  }
  const workbench = async (theme = 'light') => {
    await visit('&theme=' + theme)
    await wait(`${at(CAPSULE)} && window.__calls.includes('get-model-catalog')`, 'workbench')
  }
  // Open means that the keys go to the search box. Before that they would still press the button that opened the dialog.
  const opened = (name, ok, what) => dialog(name, `d => d.focus === '${name}-search' && (${ok})(d)`, what)
  const openPicker = async (what, ok = () => true) => {
    await tap(CAPSULE)
    return opened(PICK, `d => (d.options.length > 1 || d.omitted) && (${ok})(d)`, what)
  }
  const shut = (name, what, then = 'true') => wait(`!${at(id(name))} && ${then}`, what)
  const provider = key => `${id(PICK)} [data-provider="${key}"]`
  const option = (name, m) => `${id(name + '-option')}[data-model="${m}"]`
  const row = (name, harness, m) => `${id(name + '-visibility')}[data-harness="${harness}"][data-model="${m}"]`
  const centred = d => assert.ok(d.inBody && d.modal === 'true' && d.selects === 0
    && Math.abs(d.box.left + d.box.right - d.vw) <= 2 && Math.abs(d.box.top + d.box.bottom - d.vh) <= 2, `centred ${JSON.stringify(d)}`)

  // 1. Workbench, 1440 x 900, with the animations: a centred modal dialog, no native select, focus inside, Esc and scrim dismiss it.
  await motion(true)
  await size(1440, 900)
  await workbench()
  let d = await openPicker('picker opens')
  centred(d)
  assert.equal(d.overflowX, 0)
  assert.deepEqual(d.small, [], 'desktop controls are at least 40px square')
  assert.deepEqual(d.chips, { all: 20, alpha: 3, beta: 14, gamma: 3 })
  assert.equal(d.options.length, 20)
  assert.equal(d.options[0], 'alpha/a-1')
  assert.deepEqual(d.current, ['alpha/a-1'])
  assert.match(d.missing, /Qwen/)
  assert.equal(d.focus, 'model-picker-search', 'search focused')
  for (let i = 0; i < 4; i++) await key('Tab', 8)
  assert.equal((await evaluate(`probeDialog('${PICK}')`)).focusInside, true, 'Shift+Tab stays in the dialog')
  await key('Escape')
  await shut(PICK, 'Esc closes')
  await wait(`document.activeElement === ${at(CAPSULE)}`, 'focus returns to the capsule')
  await openPicker('reopened')
  await mouse({ x: 20, y: 450 })
  await shut(PICK, 'scrim closes')
  await motion(false)

  // 2. Provider chips and search combine; arrows + Enter choose; the kernel gets exactly that model.
  await openPicker('for the keyboard')
  await tap(provider('beta'))
  await dialog(PICK, d => d.options.length === 14 && d.options.every(m => m.startsWith('beta/')), 'beta only')
  await type('model-picker-search', 'b-1')
  await dialog(PICK, d => d.options.length === 6 && d.options[0] === 'beta/b-1', 'provider + query')
  await evaluate(`${at(SEARCH)}.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', isComposing:true, bubbles:true }))`)
  for (const [arrow, focused, why] of [
    ['ArrowUp', 'beta/b-14', 'IME Enter ignored, Up from search wraps to last'],
    ['ArrowDown', 'beta/b-1', 'last wraps to first'],
    ['ArrowUp', 'beta/b-14', 'first wraps to last'],
    ['ArrowDown', 'beta/b-1', 'and round again'],
    ['ArrowDown', 'beta/b-10', 'second match focused'],
  ]) {
    await key(arrow)
    await wait(`document.activeElement.dataset.model === '${focused}'`, why)
  }
  await key('Enter')
  await shut(PICK, 'switched', `${at(CAPSULE)}.innerText.includes('b-10')`)
  assert.equal(await topicModel(), 'catalog:hermes-acp:beta/b-10')

  // 3. Management: rows and bulk buttons only change visibility.
  const switched = await switches()
  await openPicker('for management')
  await tap(MANAGE)
  d = await dialog(PICK, d => d.managing && Object.keys(d.toggles).length === 20, 'every model listed once')
  assert.ok(Object.values(d.toggles).every(Boolean) && d.options.length === 0)
  await tap(row(PICK, 'codex-acp', 'gamma/shared'))
  d = await dialog(PICK, d => d.toggles['codex-acp|gamma/shared'] === false && d.hiddenCount === 1, 'one model hidden')
  assert.equal(d.toggles['hermes-acp|gamma/shared'], true)
  assert.deepEqual(await stored(), ['codex::gamma/shared'])
  await tap(provider('beta'))
  await dialog(PICK, d => Object.keys(d.toggles).length === 14, 'beta rows')
  await tap(id('model-picker-hide-listed'))
  await dialog(PICK, d => d.hiddenCount === 15 && Object.values(d.toggles).every(v => !v), 'a whole provider hidden')
  await type('model-picker-search', 'b-14')
  await dialog(PICK, d => Object.keys(d.toggles).length === 1, 'one row')
  await key('Enter')
  await tap(id('model-picker-show-listed'))
  await dialog(PICK, d => d.hiddenCount === 14, 'shown again, by filter')
  assert.ok(await evaluate(`Boolean(${at(id(PICK))})`), 'Enter does not choose while managing')
  await type('model-picker-search', '')
  await tap(MANAGE)
  // The model in use is hidden and stays listed, marked; everything else hidden is gone.
  await dialog(PICK, d => !d.managing && d.options.length === 2, 'the provider chip still applies')
  await tap(provider(''))
  d = await dialog(PICK, d => d.options.length === 7, 'visible models only')
  assert.deepEqual(d.options, ['beta/b-10', 'alpha/a-1', 'alpha/a-2', 'alpha/a-3', 'beta/b-14', 'gamma/shared', 'gamma/g-2'])
  assert.deepEqual(d.chips, { all: 7, alpha: 3, beta: 2, gamma: 2 })
  assert.deepEqual([d.current, d.badged], [['beta/b-10'], ['beta/b-10']])
  await type('model-picker-search', 'b-13')
  d = await dialog(PICK, d => d.options.length === 0 && d.omitted, 'hidden match reported')
  assert.match(d.omitted, /1/)
  await tap(id('model-picker-omitted-manage'))
  await dialog(PICK, d => d.managing && d.query === 'b-13' && d.toggles['hermes-acp|beta/b-13'] === false, 'straight to that model')
  await key('Escape')
  await dialog(PICK, d => !d.managing && d.query === 'b-13' && d.omitted, 'Esc returns to filtered selection')
  await key('Escape')
  await shut(PICK, 'closed')
  assert.equal(await switches(), switched, 'managing never switches the model')
  assert.equal(await topicModel(), 'catalog:hermes-acp:beta/b-10')

  // 4. The palette leaves hidden models out, presets stay.
  const palette = async query => {
    await key('k', 4)
    await wait(at(id('command-palette-input')), 'palette')
    await type('command-palette-input', query)
    await wait("document.querySelectorAll('.ic-cmd-item').length > 0", `results for ${query}`)
    const text = await look(id('command-palette'), at(id('command-palette')) + '.innerText')
    await key('Escape')
    await shut('command-palette', 'palette closed')
    return text
  }
  const text = await palette('beta')
  assert.ok(text.includes('b-14') && text.includes('b-10') && !/b-(?!14|10)\d/.test(text), text)
  assert.match(await palette('g-2'), /g-2/)

  // 5. Reload keeps it. The agent form shows the same list, and a change there reaches the workbench.
  await workbench()
  d = await openPicker('after reload', d => d.options.length === 7)
  assert.equal(d.hiddenCount, 14)
  await key('Escape')
  await shut(PICK, 'closed')
  await tap('.ic-sb-foot [aria-label="Agent 团队"]')
  await tap(id(`agent-list-item-${chief.id}`))
  const FIELD = 'agent-model-combobox-0'
  const AGENT = `${FIELD}-dialog`
  const field = `${at(id(FIELD + '-input'))}?.textContent`
  await wait(`${field} === 'alpha/a-1'`, 'agent form')
  const openAgent = async (what, ok = () => true, from = '-input') => {
    await tap(id(FIELD + from))
    return opened(AGENT, ok, what)
  }
  d = await openAgent('agent dialog', d => d.options.length > 1)
  centred(d)
  assert.deepEqual(d.options, ['', 'alpha/a-1', 'alpha/a-2', 'alpha/a-3', 'beta/b-14', 'gamma/shared'], 'default first, this engine only, hidden left out')
  assert.deepEqual(d.current, ['alpha/a-1'])
  await key('Enter')
  await shut(AGENT, 'Enter on an empty search')
  assert.equal(await evaluate(field), 'alpha/a-1', 'keeps the current model')
  assert.equal(await evaluate(`Boolean(${at(id('btn-reset-agent'))})`), false, 'confirming the same route leaves the form clean')
  await openAgent('caret opens it too', undefined, '-toggle')
  await tap(option(AGENT, 'alpha/a-3'))
  await shut(AGENT, 'discovered model chosen', `${field} === 'alpha/a-3'`)
  await openAgent('open')
  await type(AGENT + '-search', 'my-lab/own-model')
  await dialog(AGENT, d => d.options.length === 1 && d.options[0] === 'my-lab/own-model', 'custom id offered')
  await key('Enter')
  await shut(AGENT, 'custom id', `${field} === 'my-lab/own-model'`)
  d = await openAgent('open')
  assert.deepEqual(d.current, ['my-lab/own-model'], 'an undiscovered saved id is listed as current')
  await type(AGENT + '-search', 'beta/b-2')
  d = await dialog(AGENT, d => d.options.includes('beta/b-2'), 'a hidden id can still be typed in full')
  assert.match(d.omitted, /1/)
  await type(AGENT + '-search', '')
  await evaluate('window.__calls.length = 0')
  await tap(id(AGENT + '-refresh'))
  await wait("window.__calls.includes('refresh-harnesses')", 'refresh')
  await tap(id(AGENT + '-manage'))
  await tap(row(AGENT, 'hermes-acp', 'alpha/a-2'))
  await dialog(AGENT, d => d.toggles['hermes-acp|alpha/a-2'] === false, 'hidden from the agent form')
  await tap(id(AGENT + '-manage'))
  await tap(option(AGENT, ''))
  await shut(AGENT, 'engine default', `!${at(id(FIELD + '-clear'))}`)
  assert.equal(await routes(), savedRoutes, 'nothing was saved to any agent')

  // 6. A second tab: opened on the workbench, it follows changes made in the first one without a reload. It is asked from
  // here, because the one of the two that is behind the other has no frames.
  const second = await tab({ newTab: true })
  await second.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
  await second.send('Page.navigate', { url: `${base}/?topic=tp-models&theme=light` })
  await waitFor(() => second.evaluate(`Boolean(${at(CAPSULE)})`), 'second tab')
  await second.evaluate(at(CAPSULE) + '.click()')
  const listed = m => second.evaluate(`Boolean(${at(id(PICK))}) && Boolean(${at(option(PICK, m))})`)
  await waitFor(() => listed('alpha/a-3'), 'second tab lists models')
  assert.equal(await listed('alpha/a-2'), false)
  await send('Page.bringToFront')
  await openAgent('open')
  await tap(id(AGENT + '-manage'))
  await tap(id(AGENT + '-restore-all'))
  await dialog(AGENT, d => d.hiddenCount === 0 && Object.values(d.toggles).every(Boolean), 'all visible again')
  await waitFor(() => listed('alpha/a-2'), 'second tab followed')
  assert.deepEqual(await stored(), [])
  second.close()
  await key('Escape')
  await dialog(AGENT, d => !d.managing && d.focusInside, 'Esc exits management in the agent form')
  await key('Escape')
  await shut(AGENT, 'closed')

  // 7. Even hiding the entire catalog preserves the current choice and every preset.
  await workbench('dark')
  await openPicker('dark')
  await tap(MANAGE)
  await tap(id('model-picker-hide-listed'))
  await tap(MANAGE)
  d = await dialog(PICK, d => !d.managing, 'the current model and presets are left')
  assert.deepEqual(d.options, ['beta/b-10', 'alpha/a-1', 'gamma/g-2'])
  assert.deepEqual(d.badged, d.options)
  await tap(MANAGE)
  await tap(id('model-picker-restore-all'))
  for (const [width, height] of [[390, 844], [340, 640], [390, 340]]) {
    const where = `${width}x${height}`
    await size(width, height, true)
    await workbench()
    await wait(at(OPTIONS), where)
    await evaluate(`${at(OPTIONS)}.click()`)
    await wait(`${at(CAPSULE)}.offsetHeight > 0`, where)
    await evaluate(`${at(CAPSULE)}.click()`)
    for (const managing of [false, true]) {
      const how = `${where} ${managing ? 'manage' : 'select'}`
      if (managing) await tap(MANAGE)
      d = await dialog(PICK, `d => d.managing === ${managing} && d.box.width > 0`, how)
      assert.ok(d.box.left >= 0 && d.box.right <= width && d.box.top >= 0 && d.box.bottom <= height, `${how}: ${JSON.stringify(d.box)}`)
      assert.deepEqual([d.overflowX, d.wide], [0, 0], `${how}: no overflow`)
      assert.deepEqual(d.small, [], `${how}: 40px targets`)
      assert.ok(d.listHeight >= 120, `${how}: list ${d.listHeight}px`)
    }
    await tap(row(PICK, 'hermes-acp', 'beta/b-14')) // the last rows can be reached and toggled
    await dialog(PICK, d => d.toggles['hermes-acp|beta/b-14'] === false, `${where}: toggled`)
    await evaluate(`localStorage.removeItem('${KEY}')`)
  }
  assert.equal(await routes(), savedRoutes)
})

renderTest('模型弹窗 手机返回键：Agent 页与话题里按一次只关掉弹窗并留在原页，再按一次才返回列表；用按钮、Esc 或遮罩关闭后不多留历史记录', {
  skip, timeout: 110_000,
}, signal => withPhonePage(signal, dataDir => {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createTopic({ id: 'tp-models', title: '选模型' })
    db.saveAgent({ id: 'agent-builder', name: '织光', role: 'builder', harness: 'hermes-acp', modelConfigs: [{ id: 'cfg-main', harness: 'hermes-acp', model: 'alpha/a-1', effort: '' }] })
  } finally {
    db.close()
  }
}, async phone => {
  const { send, evaluate, wait, size, go, tap, key } = await atRest(phone)
  const depth = 'history.state?.icDepth' // one history entry per open layer, 0 on a root page
  // The ways to leave a layer.
  const back = () => evaluate('history.back()')
  const escape = () => key('Escape')
  const button = () => tap(id(`${DIALOG}-close`))
  const scrim = async () => {
    const p = await wait(`(() => {
      const x = innerWidth / 2, y = 4
      return document.elementFromPoint(x, y)?.matches('.ic-model-select-backdrop') && { x, y }
    })()`, 'reachable scrim')
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 })
  }
  await size(390, 844)

  // Agent form: detail page (1), dialog (2).
  const FIELD = 'agent-model-combobox-0'
  const DIALOG = `${FIELD}-dialog`
  await go()
  await openPhonePage({ evaluate, wait }, 'agents')
  await tap(id('agent-list-item-agent-builder'))
  await wait(`${shows('agents-detail-pane')} && ${depth} === 1`)
  let grown
  for (const [nth, close] of [back, escape, button, scrim, back].entries()) {
    const how = `${nth + 1}. ${close.name}`
    await tap(id(FIELD + '-input'))
    await wait(`${shows(DIALOG)} && ${depth} === 2`, `${how}: the dialog has a history entry of its own`)
    grown ??= await evaluate('history.length')
    assert.equal(await evaluate('history.length'), grown, `${how}: the next dialog reuses the entry`)
    await close()
    await wait(`!${at(id(DIALOG))} && ${depth} === 1`, `closed by: ${how}`)
    assert.ok(await evaluate(`${shows('agents-detail-pane')} && ${at(id(FIELD + '-input'))}.textContent === 'alpha/a-1'`), `${how}: same page, same model`)
    assert.equal(await evaluate('history.length'), grown, `${how}: closing adds no entry`)
  }
  await back()
  await wait(`${shows('agents-overview')} && ${gone('agents-detail-pane')} && ${depth} === 0`, 'the next press leaves the agent')

  // Topic: chat (1), options (2), modal (3), visibility management (4).
  await go('&topic=tp-models')
  await wait(`${shows('chat-back')} && ${depth} === 1`)
  await tap(OPTIONS)
  const optionsOpen = `${at(OPTIONS)}.ariaExpanded === 'true'`
  const selecting = `${shows('model-picker')} && !${shows('model-picker-bulk')} && ${depth} === 3`
  for (const dismiss of [back, escape, scrim]) {
    await tap(CAPSULE)
    await wait(selecting, 'dialog on top of options')
    await tap(MANAGE)
    await wait(`${shows('model-picker-bulk')} && ${depth} === 4`, dismiss.name)
    await dismiss()
    await wait(selecting, `${dismiss.name} returns to selection`)
    await dismiss()
    await wait(`${gone('model-picker')} && ${optionsOpen} && ${depth} === 2`, `${dismiss.name}: options stay open`)
  }
  await back()
  await wait(`!(${optionsOpen}) && ${shows('chat-back')} && ${depth} === 1`, 'still in the chat')
  await back()
  await wait(`${shows('mobile-home')} && ${gone('chat-back')} && ${depth} === 0`, 'the next press leaves the chat')
}))

const DESKTOP = { width: 1440, height: 900 }
const PHONE = { width: 390, height: 844, mobile: true }

/** The provider chips of the topic picker, with as many providers as the test asks for. */
function chipsTest(name, body) {
  modelTest('真实页面：' + name, [['cfg-main', 'hermes-acp', 'vendor-01/m-1']], 120_000, async page => {
    const { send, evaluate, wait, size, visit, chips, mouse } = page
    /** Open the picker with n providers: n + 1 chips, five to a row. */
    const open = async (vendors, { width, height, mobile = false, theme = 'light', locale = 'zh', shown = vendors + 1 } = DESKTOP) => {
      await size(width, height, mobile)
      await visit(`&theme=${theme}&locale=${locale}&vendors=${vendors}`)
      if (mobile) {
        await wait(at(OPTIONS), 'composer options')
        await evaluate(`${at(OPTIONS)}.click()`)
      }
      await wait(`${at(CAPSULE)}?.offsetHeight > 0`, 'capsule')
      await evaluate(`${at(CAPSULE)}.click()`)
      return chips(`d => d.chips === ${shown}`, `${shown} chips at ${width}x${height}`)
    }
    /** A real click where the element is now: nothing scrolls it into view first, and nothing may cover it. */
    const click = async selector => {
      const p = await wait(`(() => {
        const el = ${at(selector)}
        const r = el?.getBoundingClientRect()
        const x = r?.x + r?.width / 2, y = r?.y + r?.height / 2
        return r?.width && el.contains(document.elementFromPoint(x, y)) && { x, y }
      })()`, `clickable ${selector}`)
      await mouse(p)
      return p
    }
    /** Wait for the end of the smooth scroll this starts: Chromium drops a wheel that lands on its last frame. */
    const scrolls = async start => {
      await evaluate(`(() => { window.__scrollEnded = false; ${at(CHIPS)}.addEventListener('scrollend', () => { window.__scrollEnded = true }, { once: true }) })()`)
      const p = await start()
      await wait('window.__scrollEnded', 'the smooth scroll to end')
      return p
    }
    const more = () => scrolls(() => click(MORE))
    const wheel = deltaY => scrolls(async () => {
      const p = await evaluate(`(() => { const r = ${at(CHIPS)}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
      await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...p, deltaX: 0, deltaY })
    })
    await body({ ...page, open, click, more, wheel })
  })
}

chipsTest('15 个供应商标签 3 行完整、没有提示；18 与 26 个限高并说明下方还有几个；矮屏与手机不误报', async ({ evaluate, chips, open }) => {
  // Three rows: all of the last row is visible, border included, nothing to scroll in either direction and nothing added.
  const three = await open(14)
  const seen = JSON.stringify(three)
  assert.equal(three.rows, 3, seen)
  assert.ok(three.scrollHeight <= three.height + 0.5, `no scrolling: ${seen}`)
  assert.ok(three.cut <= 0.5, `last row not cut: ${seen}`)
  assert.ok(three.overflowX <= 0, `no sideways overflow: ${seen}`)
  assert.ok(three.list >= 300 && !three.bodyScrolls, `the list keeps its room: ${seen}`)
  assert.ok(quiet(three), `no hint, no fade, no extra height: ${seen}`)

  // Four rows and more: no taller than three, the visible rows stay free to click, and the rest is announced.
  for (const [providers, rows] of [[17, 4], [25, 6]]) {
    const many = await open(providers)
    const text = JSON.stringify(many)
    assert.ok(many.rows === rows && many.scrollHeight > many.height + 0.5 && many.cut > 0.5, text)
    assert.ok(many.height <= three.height && many.overflowX <= 0, text)
    assert.ok(await evaluate(`[...document.querySelectorAll('.ic-model-select-providers button, .ic-model-select-more button')].every(b => b.offsetWidth >= 40 && b.offsetHeight >= 40)`), 'all chips and the hint have a 40px target')
    assert.match(many.more, /^下方还有 \d+ 个供应商$/)
    assert.deepEqual([many.fades, many.covered], [['bottom'], 0], text)
    faded(many, 34)
    assert.ok(many.list >= 300 && !many.bodyScrolls, `the list keeps its room: ${text}`)
  }

  // Little height left: the body scrolls as one, the three rows stay whole. The hint still depends on the rows alone.
  const low = await open(14, { width: 1440, height: 400 })
  assert.ok(low.rows === 3 && low.cut <= 0.5 && low.scrollHeight <= low.height + 0.5 && low.bodyScrolls && quiet(low), JSON.stringify(low))
  const lowMany = await open(17, { width: 1440, height: 400 })
  assert.ok(lowMany.more && lowMany.height === low.height && lowMany.overflowX <= 0, JSON.stringify(lowMany))

  // Phones: one row that scrolls sideways inside itself. Only its ends fade; nothing talks about rows below.
  for (const providers of [14, 25]) {
    const phone = await open(providers, PHONE)
    assert.ok(phone.rows === 1 && phone.cut <= 0.5 && phone.scrollHeight <= phone.height + 0.5 && phone.height < 60, JSON.stringify(phone))
    assert.deepEqual([phone.more, phone.fades], ['', ['right']])
    faded(phone, 20)
    assert.ok(Math.abs(phone.extraGap) <= 0.5, `no extra height: ${phone.extraGap}`)
    assert.equal(await evaluate('document.documentElement.scrollWidth - innerWidth'), 0)
    await evaluate(`${at(CHIPS)}.scrollLeft = 60`)
    faded(await chips(d => d.fades.join() === 'left,right', 'both ends fade in the middle'), 20)
    await evaluate(`${at(CHIPS)}.scrollLeft = 99999`)
    await chips(d => d.fades.join() === 'left' && d.more === '', 'the right end is reached')
  }
})

chipsTest('点提示或滚轮到底后提示消失、顶部渐隐，列表不跳、焦点不动，末行标签点得到', async ({ evaluate, wait, look, motion, chips, open, click, more, wheel, key }) => {
  const end = d => d.below === 0 && d.scrolled > 0
  /** At the end: no hint, only the top fades, the last chip is whole and a real click on it lists that provider alone. */
  const pickLast = async (d, start, vendor) => {
    const seen = JSON.stringify(d)
    assert.deepEqual([d.more, d.fades, d.covered], ['', ['top'], 0], seen)
    faded(d, 34)
    assert.ok(d.cut <= 0.5 && d.whole.includes(vendor), seen)
    assert.ok(Math.abs(d.listTop - start.listTop) <= 0.5, `the list does not move: ${start.listTop} -> ${d.listTop}`)
    await click(chip(vendor))
    await wait(`[...document.querySelectorAll('${id('model-picker-option')}')].map(b => b.dataset.model).join() === '${[1, 2, 3].map(n => `${vendor}/m-${n}`)}'`, `${vendor} only`)
    await wheel(-1000)
    await chips(d => d.scrolled === 0 && d.fades.join() === 'bottom' && d.more, 'and back up again')
  }

  // The hint scrolls smoothly here, as it does for everybody who has not asked for less motion.
  await motion(true)
  let start = await open(17)
  await wait(searching, 'search focused')
  const spot = await more()
  let d = await chips(end, '18 chips: one click shows the last row')
  assert.equal(d.focus, 'model-picker-search', 'the hint takes no focus, so nothing is lost when it goes away')
  assert.equal(await evaluate(`document.elementFromPoint(${spot.x}, ${spot.y}).closest('button') === null`), true, 'a second click there hits no model')
  await pickLast(d, start, 'vendor-17')

  // Keyboard: the hint is no extra Tab stop, and a chip in focus is never under the fade.
  await evaluate(`${at(id('model-picker-option'))}.focus()`)
  await key('Tab', 8)
  await chips(d => d.focus === 'vendor-17', 'Shift+Tab goes from the models to the last chip')
  await wheel(-1000)
  await chips(d => d.scrolled === 0, 'at the top')
  await evaluate(`${at(chip('vendor-09'))}.focus()`)
  await key('Tab')
  await chips(d => d.focus === 'vendor-10' && d.focusClear >= 33.5, 'the third row moves clear of the fade')
  await wheel(1000)
  await chips(end, 'at the end again')
  await key('Tab', 8)
  await chips(d => d.focus === 'vendor-09' && d.focusClear >= 33.5 && d.fades.includes('top'), 'and the second row clear of the top one')

  start = await open(25)
  await wheel(1000)
  await pickLast(await chips(end, '26 chips: the wheel reaches the end'), start, 'vendor-25')

  // Nine rows: each click brings the next rows, and every chip has been whole at some stop.
  d = await open(40)
  const met = new Set(d.whole)
  for (let clicks = 0; d.more; clicks++) {
    assert.ok(clicks < 5, 'the end is reached')
    await more()
    await chips(`d => d.below < ${d.below}`, 'further down')
    d = await look(CHIPS, 'probeChips()')
    assert.ok(truthful(d), JSON.stringify(d))
    for (const key of d.whole) met.add(key)
  }
  assert.equal(met.size, 41, 'no row is skipped')

  // Little height left: only the chips scroll, the search box stays where it is.
  await open(17, { width: 1440, height: 400 })
  await more()
  d = await chips(end, 'short window: one click shows the last row')
  assert.equal(d.bodyScrolled, 0)
})

chipsTest('渐隐在亮色和暗色下都看得出来：边缘一行的标签明显变淡但仍可读，其他行一点不淡；手机只淡左右两端', async ({ send, evaluate, chips, open }) => {
  const ink = async () => {
    const clip = await evaluate(`(() => { const r = ${at(CHIPS)}.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, scale: 1 } })()`)
    const picture = async mask => {
      await evaluate(`${at(CHIPS)}.style.maskImage = '${mask}'`)
      return (await send('Page.captureScreenshot', { format: 'png', clip })).data
    }
    const plain = await picture('none')
    return evaluate(`(${inkLeft})('${await picture('')}', '${plain}')`)
  }
  /** Rows from the top of the box, each with what is left of its faintest and its strongest chip. */
  const rows = async () => {
    const all = await ink()
    return [...new Set(all.map(c => c.top))].sort((a, b) => a - b).map(top => {
      const left = all.filter(c => c.top === top).map(c => c.ink)
      return { top, min: Math.min(...left), max: Math.max(...left) }
    })
  }
  // The same page in both themes: only the colours change, not what is where.
  const inBoth = async read => {
    const palette = await evaluate('document.documentElement.dataset.palette')
    for (const theme of ['light', 'dark']) {
      await evaluate(wearLook({ palette, theme }))
      await read(theme)
    }
  }
  // About two thirds of the row is left. A fade that only takes the border and spares the label leaves about 0.9. The
  // range is wide on purpose: the exact share depends on the glyphs of the installed fonts.
  const dim = r => r.min >= 0.4 && r.max <= 0.82
  const solid = r => r.min >= 0.99 && r.max <= 1.01
  // Providers, how far the chips are scrolled, the edges that cut some off, and what each of the three rows looks like.
  let opened
  for (const [providers, top, edges, looks] of [
    [17, 0, 'bottom', [solid, solid, dim]],
    [17, 9999, 'top', [dim, solid, solid]],
    [25, 46, 'top,bottom', [dim, solid, dim]],
    [14, 0, '', [solid, solid, solid]],
  ]) {
    if (opened !== providers) await open(opened = providers)
    await evaluate(`${at(CHIPS)}.scrollTo({ top: ${top}, behavior: 'instant' })`)
    const d = await chips(`d => d.fades.join() === '${edges}'`, `${providers} providers, ${edges || 'nothing'} cut`)
    if (edges) faded(d, 34)
    await inBoth(async theme => {
      const seen = await rows()
      assert.ok(seen.length === 3 && looks.every((look, i) => look(seen[i])), `${theme}, ${providers} providers, ${edges || 'nothing'} cut: ${JSON.stringify(seen)}`)
    })
  }

  // Phone: vendor-04 whole, right at the left end and then right at the right end. It fades and stays readable.
  await open(17, PHONE)
  for (const side of ['left', 'right']) {
    await evaluate(`(() => {
      const bar = ${at(CHIPS)}, c = ${at(chip('vendor-04'))}.getBoundingClientRect(), box = bar.getBoundingClientRect()
      bar.scrollBy({ left: ${side === 'left' ? 'c.left - box.left - 2' : 'c.right - box.right + 2'}, behavior: 'instant' })
    })()`)
    await chips(d => d.fades.join() === 'left,right', 'the middle of the phone row')
    await inBoth(async theme => {
      const phone = await ink()
      const text = `${theme}, phone, ${side}: ${JSON.stringify(phone)}`
      const edge = phone.find(c => c.provider === 'vendor-04')
      assert.ok(Math.abs(edge[side] - 2) <= 1 && edge.ink > 0.8 && edge.ink < 0.99, text)
      const clear = phone.filter(c => c.left >= 20 && c.right >= 20)
      assert.ok(clear.length > 0 && clear.every(c => c.ink >= 0.99), text)
    })
  }
})

chipsTest('隐藏供应商、搜索、缩窗、重开之后提示跟着实际行数变；英文、暗色可读，减少动态时直接跳到', async ({ send, evaluate, wait, size, motion, chips, open, click, wheel, key }) => {
  // Hiding four providers leaves three rows in the same 136px box; managing lists all of them again.
  await open(17)
  await evaluate(`localStorage.setItem('${KEY}', ${JSON.stringify(JSON.stringify([14, 15, 16, 17].flatMap(v => [1, 2, 3].map(n => `hermes::vendor-${v}/m-${n}`))))})`)
  const few = await open(17, { ...DESKTOP, shown: 14 })
  assert.ok(few.rows === 3 && quiet(few), JSON.stringify(few))
  await click(MANAGE)
  const all = await chips(d => d.chips === 18 && d.more, 'managing: four rows and the hint')
  assert.ok(all.list >= 300, JSON.stringify(all))
  await wheel(1000)
  await chips(d => d.fades.join() === 'top', 'managing: at the end')
  await click(MANAGE)
  await chips(d => d.chips === 14 && quiet(d) && d.scrolled === 0, 'back to three rows, nothing left behind')
  await evaluate(`localStorage.removeItem('${KEY}')`)

  await open(17)
  await evaluate(`${at(SEARCH)}.focus()`)
  await send('Input.insertText', { text: 'vendor-17' })
  await wait(`document.querySelectorAll('${id('model-picker-option')}').length === 3`, 'search results')
  await chips(d => d.below === 3, 'searching keeps the chips, so the hint stays')
  await size(390, 844)
  await chips(d => d.rows === 1 && d.more === '' && d.fades.join() === 'right', 'narrowed to one row')
  await size(1440, 900)
  await chips(d => d.rows === 4 && d.below === 3, 'wide again')
  await wheel(1000)
  await chips(d => d.fades.join() === 'top', 'at the end')
  await key('Escape')
  await wait(`!${at(id(PICK))}`, 'closed')
  await evaluate(`${at(CAPSULE)}.click()`)
  await chips(d => d.scrolled === 0 && d.below === 3, 'reopened at the top')

  const contrast = () => evaluate(`(() => {
    const light = c => c.match(/[\\d.]+/g).slice(0, 3).map(v => v / 255).map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
    const { color, backgroundColor } = getComputedStyle(${at(MORE)})
    const [a, b] = [light(color), light(backgroundColor)].sort((x, y) => y - x)
    return (a + 0.05) / (b + 0.05)
  })()`)
  assert.ok(await contrast() >= 4.5, 'readable, light')
  const dark = await open(17, { ...DESKTOP, theme: 'dark', locale: 'en' })
  assert.deepEqual([dark.more, dark.fades], ['More providers below (3)', ['bottom']])
  assert.ok(await contrast() >= 4.5, 'readable, dark')

  const jump = () => evaluate(`(() => { ${at(MORE)}.click(); return ${at(CHIPS)}.scrollTop })()`)
  await motion(true)
  assert.equal(await jump(), 0, 'scrolls smoothly')
  await motion(false)
  await open(17)
  assert.ok(await jump() > 0, 'reduced motion: there at once')

  // Between two phone widths only the size changes. The page's own refresh, every 15 s, would also put this right: too late.
  const slim = await open(4, PHONE)
  assert.deepEqual(slim.fades, ['right'])
  for (const [width, ok, what] of [
    [700, d => d.fades.length === 0 && !d.masked, 'room for all five chips, so nothing fades'],
    [390, d => d.fades.join() === 'right', 'and narrow again'],
  ]) {
    const start = performance.now()
    await size(width, 844, true)
    await chips(ok, what)
    assert.ok(performance.now() - start < 5000, `${what}, but only after ${performance.now() - start} ms`)
  }
})

renderTest('模型弹窗 真渲染：键盘平移缩小视口，搜索与底部可达，滚轮只移动列表', { skip }, signal => withPhonePage(signal, seedFonts, async phone => {
  const { size, go, tap, wait, look, evaluate, send } = await atRest(phone, setup(CATALOG))
  await size(390, 844)
  await go('&topic=tp-atlas&welcome=0')
  await tap(OPTIONS)
  const trigger = await tap(CAPSULE)
  assert.ok(trigger.h >= 40 && trigger.w >= 40)
  await wait(searching)
  await evaluate(`(() => {
    window.setKeyboard = height => {
      for (const [key, value] of Object.entries({ height, offsetTop: 24 })) {
        if (height) Object.defineProperty(visualViewport, key, { configurable: true, value })
        else delete visualViewport[key]
      }
      for (const event of ['resize', 'scroll']) visualViewport.dispatchEvent(new Event(event))
    }
    window.modelList = document.querySelector('.ic-model-picker-list')
    window.behind = () => [scrollY, document.querySelector('.ic-chat-messages').scrollTop, document.querySelector('.ic-main')?.scrollTop]
    window.reachable = selector => {
      const el = document.querySelector(selector)
      const r = el.getBoundingClientRect()
      return r.height > 0 && r.top >= visualViewport.offsetTop && r.bottom <= visualViewport.height + visualViewport.offsetTop &&
        el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
    }
    setKeyboard(340)
  })()`)
  await wait("document.querySelector('.ic-model-select-backdrop.is-above-keyboard')?.getBoundingClientRect().top === 24")
  await send('Input.insertText', { text: 'beta' })
  await wait("document.querySelectorAll('[data-testid=model-picker-option]').length === 14")
  for (const [managing, controls] of [[false, []], [true, ['show-listed', 'hide-listed', 'restore-all']]]) {
    if (managing) await tap(MANAGE)
    const { before, box } = await look('.ic-model-picker-list', '({ before: behind(), box: modelList.getBoundingClientRect().toJSON() })')
    assert.ok(box.height >= 100 && box.bottom <= 364, JSON.stringify(box))
    await evaluate('modelList.scrollTop = 0')
    await wait('modelList.scrollTop === 0 && modelList.scrollHeight > modelList.clientHeight')
    const wheel = { type: 'mouseWheel', x: box.x + box.width / 2, y: box.y + box.height / 2, deltaX: 0, deltaY: 1500 }
    await send('Input.dispatchMouseEvent', wheel)
    await wait('modelList.scrollTop > 0 && modelList.scrollTop + modelList.clientHeight >= modelList.scrollHeight - 1')
    await send('Input.dispatchMouseEvent', wheel)
    await settleFrames(evaluate, 3)
    assert.deepEqual(await evaluate('behind()'), before, 'the page and the chat stayed still')
    const lost = ['.ic-model-picker-search input', '.ic-model-picker-foot', ...controls.map(name => id('model-picker-' + name))]
    assert.deepEqual(await evaluate(`${JSON.stringify(lost)}.filter(selector => !reachable(selector))`), [], managing ? 'managing' : 'selecting')
  }
  await evaluate('setKeyboard(0)')
  await wait("!document.querySelector('.ic-model-select-backdrop.is-above-keyboard') && document.querySelector('.ic-model-select').offsetHeight === 640")
}))

renderTest('模型弹窗 真渲染：许愿台捕获阶段不截走组合键，弹窗不向底层冒泡，关闭后恢复快捷键', { skip }, signal => withPhonePage(signal, seedFonts, async phone => {
  const { size, go, wait, tap, send, evaluate, key, kernel } = await atRest(phone)
  await size(1440, 900)
  await go('&topic=tp-atlas&welcome=0&card=card-tiles')
  const decision = async () => (await rpc(kernel.base, 'get-card', { cardId: 'card-tiles' })).result.card
  const picked = `${at(id('deck-opt-size-s'))}?.ariaChecked === 'true'`
  await tap(id('deck-opt-size-s'))
  await wait(picked)
  // Simulate the overlap with the real topic button, even though the desk's backdrop covers the composer.
  await evaluate(`window.leaked = []
    window.addEventListener('keydown', e => { if (e.metaKey || e.ctrlKey) window.leaked.push(e.key) })
    ${at(CAPSULE)}.click()`)
  await wait(searching)
  const chord = async (key, modifiers) => {
    const code = key === 'Enter' ? 'Enter' : 'Digit' + key
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key, code, modifiers, windowsVirtualKeyCode: key === 'Enter' ? 13 : key.charCodeAt(0) })
    }
  }
  for (const mod of [4, 2]) {
    for (const digit of ['1', '2', '3', '4', 'Enter']) await chord(digit, mod)
    await settleFrames(evaluate)
    assert.deepEqual(await evaluate('window.leaked'), [])
    assert.equal((await decision()).status, 'open')
    assert.ok(await evaluate(`${picked} && ${searching}`))
  }
  await key('Escape')
  await wait(gone('model-picker'))
  await chord('2', 4)
  // On a single-choice decision, the shortcut submits immediately.
  await waitFor(async () => (await decision()).resolution?.answers[0]?.optionId === 'l', 'deck shortcuts work again')
}))

renderTest('模型弹窗 真渲染：存储损坏且写入超额，两个入口仍保留预设、在用与下一轮模型', { skip }, signal => withPhonePage(signal, dataDir => seedModels(dataDir, [['main', 'hermes-acp', 'alpha/a-1']], { modelState: {
  configId: 'catalog:hermes-acp:alpha/a-2:high',
  pendingSelection: { configId: 'catalog:hermes-acp:alpha/a-3' },
} }), async phone => {
  const catalog = { ...CATALOG, models: [...CATALOG.models, model('hermes-acp', 'alpha/a-4')] }
  const { size, go, wait, tap, send, evaluate, key } = await atRest(phone, `() => {
    (${setup(catalog)})();
    localStorage.setItem('${KEY}', '{')
    const save = Storage.prototype.setItem
    Storage.prototype.setItem = function(k, value) {
      if (k === '${KEY}') throw new DOMException('full', 'QuotaExceededError')
      return save.call(this, k, value)
    }
  }`)
  await size(1280, 800)
  await go('&topic=tp-models&welcome=0')
  await tap(CAPSULE)
  await wait(at('.ic-model-option[data-model="alpha/a-4"]'))
  await tap(MANAGE)
  await tap(id('model-picker-hide-listed'))
  await tap(MANAGE)
  const d = await wait(`(d => d?.options.length === 3 && d)(probeDialog('${PICK}'))`, 'the three in use are left')
  assert.deepEqual(d.options, ['alpha/a-2', 'alpha/a-3', 'alpha/a-1'])
  assert.deepEqual(d.current, ['alpha/a-2'])
  assert.equal(await evaluate("document.querySelector('.ic-model-option.is-pending').dataset.model"), 'alpha/a-3')
  assert.equal(await evaluate(`localStorage.getItem('${KEY}')`), '{')
  await key('Escape')
  await wait(gone('model-picker'))
  for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'k', code: 'KeyK', modifiers: 4 })
  await wait(`document.activeElement === ${at(id('command-palette-input'))}`)
  await send('Input.insertText', { text: 'alpha' })
  const labels = await wait(`(text => text.includes('a-3') && text)(${at(id('command-palette'))}.innerText)`, 'queued model in the palette')
  assert.ok(labels.includes('a-1') && labels.includes('a-2') && !labels.includes('a-4'), labels)
}))
