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
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { seedFonts } from './helpers/k460-font-scale.mjs'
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

function pageSetup(catalog, locale = 'zh') {
  const error = message => { (window.__pageErrors ||= []).push(String(message)) }
  window.addEventListener('error', e => error(e.message))
  window.addEventListener('unhandledrejection', e => error(e.reason))
  const report = console.error
  console.error = (...args) => { error(args[0]); report(...args) }
  localStorage.setItem('infinite-code:welcome-seen', '1')
  sessionStorage.setItem('infinite-code:welcome-seen', '1')
  localStorage.setItem('infinite-code:locale', locale)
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

renderTest('模型弹窗 真实页面：工作台与 Agent 页的居中弹窗，选择、单条 / 批量隐藏、刷新与跨标签页同步、⌘K 过滤，1440 与 390 / 340 视口', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 140000,
}, async signal => {
  const [port, mcpPort] = await freePorts(2)
  const root = makeTempRoot('ic-k485-models-')
  let kernel, browser, page, second
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const db = openCoreDb({ dataDir: join(root, 'data') })
    try {
      db.updateSettings({ onboardingCompleted: true })
      db.createTopic({ id: 'tp-models', title: '选模型', autopilot: false })
    } finally {
      db.close()
    }
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    const { base } = kernel
    await waitFor(async () => (await fetchBounded(base + '/api/system/info')).ok, 'kernel')
    const state = async () => (await rpc(base, 'get-state', {})).result
    const chief = (await state()).agents.find(a => a.role === 'chief')
    await rpc(base, 'save-agent', { ...chief, harness: 'hermes-acp', modelConfigs: [
      { id: 'cfg-main', harness: 'hermes-acp', model: 'alpha/a-1', effort: '' },
      { id: 'cfg-next', harness: 'codex-acp', model: 'gamma/g-2', effort: '' },
    ] })
    const routes = async () => JSON.stringify((await state()).agents.map(a => [a.id, a.harness, a.model, a.modelConfigs]))
    const savedRoutes = await routes()
    assert.match(savedRoutes, /alpha\/a-1/)
    const topicModel = async () => (await state()).topics.find(t => t.id === 'tp-models').activeConfigId

    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    const attach = async options => {
      const p = await openPage(browser.debugPort, options)
      await p.send('Page.enable')
      await p.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageSetup})(${JSON.stringify(CATALOG)})` })
      return p
    }
    page = await attach()
    const { send, evaluate } = page
    await send('Page.bringToFront')
    const size = (width, height, mobile = false) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
    const until = (expr, what) => waitFor(() => evaluate(expr), what)
    const at = id => `document.querySelector('[data-testid="${id}"]')`
    const probe = id => evaluate(`(${probeDialog})('${id}')`)
    const dialog = async (id, ok, what) => {
      let last
      try {
        return await waitFor(async () => {
          last = await probe(id)
          return last?.settled && ok(last) ? last : null
        }, what)
      } catch (err) {
        throw new Error(`${what}: ${JSON.stringify(last)}`, { cause: err })
      }
    }
    const mouse = async (x, y) => {
      for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    }
    /** A real click: the element must be the one under the pointer. */
    const click = async expr => {
      const p = await waitFor(() => evaluate(`(() => {
        const el = ${expr}
        el?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        const r = el?.getBoundingClientRect()
        if (!r?.width) return null
        const x = r.x + r.width / 2, y = r.y + r.height / 2
        return el.contains(document.elementFromPoint(x, y)) ? { x, y } : null
      })()`), `clickable ${expr}`)
      await mouse(p.x, p.y)
    }
    const key = async (name, code = name, vk = 0, modifiers = 0) => {
      const text = name === 'Enter' ? '\r' : undefined
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: name, code, windowsVirtualKeyCode: vk, modifiers, text })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: vk, modifiers })
    }
    const type = async (id, text) => {
      await evaluate(`${at(id)}.focus(), ${at(id)}.select()`)
      if (text) await send('Input.insertText', { text })
      else await key('Backspace', 'Backspace', 8)
      await until(`${at(id)}.value === ${JSON.stringify(text)}`, `typed ${text}`)
    }
    const workbench = async (theme = 'light') => {
      await send('Page.navigate', { url: `${base}/?topic=tp-models&theme=${theme}` })
      await until(`Boolean(${at('topic-model-capsule')}) && window.__calls.includes('get-model-catalog')`, 'workbench')
    }
    const stored = () => evaluate(`JSON.parse(localStorage.getItem('${KEY}') || '[]')`)
    const PICK = 'model-picker'
    const openPicker = async (what, ok = () => true) => {
      await click(at('topic-model-capsule'))
      return dialog(PICK, d => (d.options.length > 1 || d.omitted) && ok(d), what)
    }
    const option = (id, m) => `[...document.querySelectorAll('[data-testid="${id}-option"]')].find(b => b.dataset.model === '${m}')`
    const row = (id, h, m) => `document.querySelector('[data-testid="${id}-visibility"][data-harness="${h}"][data-model="${m}"]')`

    // 1. Workbench, 1440 x 900: a centred modal dialog, no native select, focus inside, Esc and scrim dismiss it.
    await size(1440, 900)
    await workbench()
    let d = await openPicker('picker opens')
    assert.ok(d.inBody && d.modal === 'true' && d.selects === 0, JSON.stringify(d))
    assert.ok(Math.abs(d.box.left + d.box.right - d.vw) <= 2 && Math.abs(d.box.top + d.box.bottom - d.vh) <= 2, `centred ${JSON.stringify(d.box)}`)
    assert.equal(d.overflowX, 0)
    assert.deepEqual(d.small, [], 'desktop controls are at least 40px square')
    assert.deepEqual(d.chips, { all: 20, alpha: 3, beta: 14, gamma: 3 })
    assert.equal(d.options.length, 20)
    assert.equal(d.options[0], 'alpha/a-1')
    assert.deepEqual(d.current, ['alpha/a-1'])
    assert.match(d.missing, /Qwen/)
    await waitFor(async () => (await probe(PICK)).focus === 'model-picker-search', 'search focused')
    await key('Tab', 'Tab', 9, 8)
    await key('Tab', 'Tab', 9, 8)
    await key('Tab', 'Tab', 9, 8)
    await key('Tab', 'Tab', 9, 8)
    assert.equal((await probe(PICK)).focusInside, true, 'Shift+Tab stays in the dialog')
    await key('Escape', 'Escape', 27)
    await until(`!${at(PICK)}`, 'Esc closes')
    await until(`document.activeElement === ${at('topic-model-capsule')}`, 'focus returns to the capsule')
    await openPicker('reopened')
    await mouse(20, 450)
    await until(`!${at(PICK)}`, 'scrim closes')

    // 2. Provider chips and search combine; arrows + Enter choose; the kernel gets exactly that model.
    await openPicker('for the keyboard')
    await click(`${at(PICK)}.querySelector('[data-provider="beta"]')`)
    await dialog(PICK, x => x.options.length === 14 && x.options.every(m => m.startsWith('beta/')), 'beta only')
    await type('model-picker-search', 'b-1')
    await dialog(PICK, x => x.options.length === 6 && x.options[0] === 'beta/b-1', 'provider + query')
    await evaluate(`${at('model-picker-search')}.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', isComposing:true, bubbles:true }))`)
    await key('ArrowUp', 'ArrowUp', 38)
    await until("document.activeElement.dataset.model === 'beta/b-14'", 'IME Enter ignored, Up from search wraps to last')
    await key('ArrowDown', 'ArrowDown', 40)
    await until("document.activeElement.dataset.model === 'beta/b-1'", 'last wraps to first')
    await key('ArrowUp', 'ArrowUp', 38)
    await until("document.activeElement.dataset.model === 'beta/b-14'", 'first wraps to last')
    await key('ArrowDown', 'ArrowDown', 40)
    await key('ArrowDown', 'ArrowDown', 40)
    await until("document.activeElement.dataset.model === 'beta/b-10'", 'second match focused')
    await key('Enter', 'Enter', 13)
    await until(`!${at(PICK)} && ${at('topic-model-capsule')}.innerText.includes('b-10')`, 'switched')
    assert.equal(await topicModel(), 'catalog:hermes-acp:beta/b-10')

    // 3. Management: rows and bulk buttons only change visibility.
    const switches = () => evaluate("window.__calls.filter(n => n === 'set-topic-model').length")
    const switched = await switches()
    await openPicker('for management')
    await click(at('model-picker-manage'))
    d = await dialog(PICK, x => x.managing && Object.keys(x.toggles).length === 20, 'every model listed once')
    assert.ok(Object.values(d.toggles).every(Boolean) && d.options.length === 0)
    await click(row(PICK, 'codex-acp', 'gamma/shared'))
    await dialog(PICK, x => x.toggles['codex-acp|gamma/shared'] === false && x.hiddenCount === 1, 'one model hidden')
    assert.equal(d.toggles['hermes-acp|gamma/shared'], true)
    assert.deepEqual(await stored(), ['codex::gamma/shared'])
    await click(`${at(PICK)}.querySelector('[data-provider="beta"]')`)
    await dialog(PICK, x => Object.keys(x.toggles).length === 14, 'beta rows')
    await click(at('model-picker-hide-listed'))
    await dialog(PICK, x => x.hiddenCount === 15 && Object.values(x.toggles).every(v => !v), 'a whole provider hidden')
    await type('model-picker-search', 'b-14')
    await dialog(PICK, x => Object.keys(x.toggles).length === 1, 'one row')
    await key('Enter', 'Enter', 13)
    await click(at('model-picker-show-listed'))
    await dialog(PICK, x => x.hiddenCount === 14, 'shown again, by filter')
    assert.ok(await evaluate(`Boolean(${at(PICK)})`), 'Enter does not choose while managing')
    await type('model-picker-search', '')
    await click(at('model-picker-manage'))
    // The model in use is hidden and stays listed, marked; everything else hidden is gone.
    d = await dialog(PICK, x => !x.managing && x.options.length === 2, 'the provider chip still applies')
    await click(`${at(PICK)}.querySelector('[data-provider=""]')`)
    d = await dialog(PICK, x => x.options.length === 7, 'visible models only')
    assert.deepEqual(d.options, ['beta/b-10', 'alpha/a-1', 'alpha/a-2', 'alpha/a-3', 'beta/b-14', 'gamma/shared', 'gamma/g-2'])
    assert.deepEqual(d.chips, { all: 7, alpha: 3, beta: 2, gamma: 2 })
    assert.deepEqual([d.current, d.badged], [['beta/b-10'], ['beta/b-10']])
    await type('model-picker-search', 'b-13')
    d = await dialog(PICK, x => x.options.length === 0 && x.omitted, 'hidden match reported')
    assert.match(d.omitted, /1/)
    await click(at('model-picker-omitted-manage'))
    await dialog(PICK, x => x.managing && x.query === 'b-13' && x.toggles['hermes-acp|beta/b-13'] === false, 'straight to that model')
    await key('Escape', 'Escape', 27)
    await dialog(PICK, x => !x.managing && x.query === 'b-13' && x.omitted, 'Esc returns to filtered selection')
    await key('Escape', 'Escape', 27)
    await until(`!${at(PICK)}`, 'closed')
    assert.equal(await switches(), switched, 'managing never switches the model')
    assert.equal(await topicModel(), 'catalog:hermes-acp:beta/b-10')

    // 4. The palette leaves hidden models out, presets stay.
    const palette = async query => {
      await key('k', 'KeyK', 75, 4)
      await until(`Boolean(${at('command-palette-input')})`, 'palette')
      await type('command-palette-input', query)
      await until(`document.querySelectorAll('.ic-cmd-item').length > 0`, `results for ${query}`)
      const text = await evaluate(at('command-palette') + '.innerText')
      await key('Escape', 'Escape', 27)
      await until(`!${at('command-palette')}`, 'palette closed')
      return text
    }
    let text = await palette('beta')
    assert.ok(text.includes('b-14') && text.includes('b-10') && !/b-(?!14|10)\d/.test(text), text)
    assert.match(await palette('g-2'), /g-2/)

    // 5. Reload keeps it. The agent form shows the same list, and a change there reaches the workbench.
    await workbench()
    d = await openPicker('after reload', x => x.options.length === 7)
    assert.equal(d.hiddenCount, 14)
    await key('Escape', 'Escape', 27)
    await until(`!${at(PICK)}`, 'closed')
    await click("document.querySelector('.ic-sb-foot [aria-label=\"Agent 团队\"]')")
    await click(at(`agent-list-item-${chief.id}`))
    const FIELD = 'agent-model-combobox-0'
    const AGENT = `${FIELD}-dialog`
    const field = `${at(FIELD + '-input')}.textContent`
    await until(`${at(FIELD + '-input')} && ${field} === 'alpha/a-1'`, 'agent form')
    await click(at(FIELD + '-input'))
    d = await dialog(AGENT, x => x.options.length > 1, 'agent dialog')
    assert.ok(d.inBody && d.selects === 0 && Math.abs(d.box.left + d.box.right - d.vw) <= 2 && Math.abs(d.box.top + d.box.bottom - d.vh) <= 2)
    assert.deepEqual(d.options, ['', 'alpha/a-1', 'alpha/a-2', 'alpha/a-3', 'beta/b-14', 'gamma/shared'], 'default first, this engine only, hidden left out')
    assert.deepEqual(d.current, ['alpha/a-1'])
    await key('Enter', 'Enter', 13)
    await until(`!${at(AGENT)}`, 'Enter on an empty search')
    assert.equal(await evaluate(field), 'alpha/a-1', 'keeps the current model')
    assert.equal(await evaluate(`Boolean(${at('btn-reset-agent')})`), false, 'confirming the same route leaves the form clean')
    await click(at(FIELD + '-toggle'))
    await dialog(AGENT, () => true, 'caret opens it too')
    await click(option(AGENT, 'alpha/a-3'))
    await until(`!${at(AGENT)} && ${field} === 'alpha/a-3'`, 'discovered model chosen')
    await click(at(FIELD + '-input'))
    await dialog(AGENT, () => true, 'open')
    await type(AGENT + '-search', 'my-lab/own-model')
    await dialog(AGENT, x => x.options.length === 1 && x.options[0] === 'my-lab/own-model', 'custom id offered')
    await key('Enter', 'Enter', 13)
    await until(`!${at(AGENT)} && ${field} === 'my-lab/own-model'`, 'custom id')
    await click(at(FIELD + '-input'))
    d = await dialog(AGENT, () => true, 'open')
    assert.deepEqual(d.current, ['my-lab/own-model'], 'an undiscovered saved id is listed as current')
    await type(AGENT + '-search', 'beta/b-2')
    d = await dialog(AGENT, x => x.options.includes('beta/b-2'), 'a hidden id can still be typed in full')
    assert.match(d.omitted, /1/)
    await type(AGENT + '-search', '')
    await evaluate("window.__calls.length = 0")
    await click(at(AGENT + '-refresh'))
    await until("window.__calls.includes('refresh-harnesses')", 'refresh')
    await click(at(AGENT + '-manage'))
    await click(row(AGENT, 'hermes-acp', 'alpha/a-2'))
    await dialog(AGENT, x => x.toggles['hermes-acp|alpha/a-2'] === false, 'hidden from the agent form')
    await click(at(AGENT + '-manage'))
    await click(option(AGENT, ''))
    await until(`!${at(AGENT)} && !${at(FIELD + '-clear')}`, 'engine default')
    assert.equal(await routes(), savedRoutes, 'nothing was saved to any agent')

    // 6. A second tab: opened on the workbench, it follows changes made in the first one without a reload.
    second = await attach({ newTab: true })
    await second.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
    await second.send('Page.navigate', { url: `${base}/?topic=tp-models&theme=light` })
    const there = expr => second.evaluate(expr)
    await waitFor(() => there(`Boolean(${at('topic-model-capsule')})`), 'second tab')
    await there(at('topic-model-capsule') + '.click()')
    const listed = m => there(`Boolean(${at(PICK)}) && Boolean(${option(PICK, m)})`)
    await waitFor(() => listed('alpha/a-3'), 'second tab lists models')
    assert.equal(await listed('alpha/a-2'), false)
    await send('Page.bringToFront')
    await click(at(FIELD + '-input'))
    await dialog(AGENT, () => true, 'open')
    await click(at(AGENT + '-manage'))
    await click(at(AGENT + '-restore-all'))
    await dialog(AGENT, x => x.hiddenCount === 0 && Object.values(x.toggles).every(Boolean), 'all visible again')
    await waitFor(() => listed('alpha/a-2'), 'second tab followed')
    assert.deepEqual(await stored(), [])
    second.close()
    await key('Escape', 'Escape', 27)
    await dialog(AGENT, x => !x.managing && x.focusInside, 'Esc exits management in the agent form')
    await key('Escape', 'Escape', 27)
    await until(`!${at(AGENT)}`, 'closed')

    // 7. Even hiding the entire catalog preserves the current choice and every preset.
    await workbench('dark')
    await openPicker('dark')
    await click(at('model-picker-manage'))
    await click(at('model-picker-hide-listed'))
    await click(at('model-picker-manage'))
    d = await dialog(PICK, x => !x.managing, 'the current model and presets are left')
    assert.deepEqual(d.options, ['beta/b-10', 'alpha/a-1', 'gamma/g-2'])
    assert.deepEqual(d.badged, d.options)
    await click(at('model-picker-manage'))
    await click(at('model-picker-restore-all'))
    for (const [width, height] of [[390, 844], [340, 640], [390, 340]]) {
      const where = `${width}x${height}`
      await size(width, height, true)
      await workbench()
      await until(`Boolean(${at('composer-options')})`, where)
      await evaluate(`${at('composer-options')}.click()`)
      await until(`${at('topic-model-capsule')}.offsetHeight > 0`, where)
      await evaluate(`${at('topic-model-capsule')}.click()`)
      for (const mode of ['select', 'manage']) {
        if (mode === 'manage') await click(at('model-picker-manage'))
        d = await dialog(PICK, x => x.managing === (mode === 'manage') && x.box.width > 0, `${where} ${mode}`)
        assert.ok(d.box.left >= 0 && d.box.right <= width && d.box.top >= 0 && d.box.bottom <= height, `${where} ${mode}: ${JSON.stringify(d.box)}`)
        assert.deepEqual([d.overflowX, d.wide], [0, 0], `${where} ${mode}: no overflow`)
        assert.deepEqual(d.small, [], `${where} ${mode}: 40px targets`)
        assert.ok(d.listHeight >= 120, `${where} ${mode}: list ${d.listHeight}px`)
      }
      await click(row(PICK, 'hermes-acp', 'beta/b-14')) // the last rows can be reached and toggled
      await dialog(PICK, x => x.toggles['hermes-acp|beta/b-14'] === false, `${where}: toggled`)
      await evaluate(`localStorage.removeItem('${KEY}')`)
    }
    assert.equal(await routes(), savedRoutes)
    assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
  } finally {
    unwatch()
    second?.close()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})

renderTest('模型弹窗 手机返回键：Agent 页与话题里按一次只关掉弹窗并留在原页，再按一次才返回列表；用按钮、Esc 或遮罩关闭后不多留历史记录', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 110_000,
}, signal => withPhonePage(signal, dataDir => {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createTopic({ id: 'tp-models', title: '选模型' })
    db.saveAgent({ id: 'agent-builder', name: '织光', role: 'builder', harness: 'hermes-acp', modelConfigs: [{ id: 'cfg-main', harness: 'hermes-acp', model: 'alpha/a-1', effort: '' }] })
  } finally {
    db.close()
  }
}, async ({ send, evaluate, wait, size, go, tap, key }) => {
  const depth = 'history.state?.icDepth' // one history entry per open layer, 0 on a root page
  const back = () => evaluate('history.back()')
  await size(390, 844)

  // Agent form: detail page (1), dialog (2).
  const FIELD = 'agent-model-combobox-0'
  const DIALOG = `${FIELD}-dialog`
  await go()
  await openPhonePage({ evaluate, wait }, 'agents')
  await tap('[data-testid=agent-list-item-agent-builder]')
  await wait(`${shows('agents-detail-pane')} && ${depth} === 1`)
  const open = async () => {
    await tap(`[data-testid=${FIELD}-input]`)
    await wait(`${shows(DIALOG)} && ${depth} === 2`, 'the dialog has a history entry of its own')
  }
  await open()
  const grown = await evaluate('history.length')
  const scrim = async () => {
    const p = await wait(`(() => {
      const x = innerWidth / 2, y = 4
      return document.elementFromPoint(x, y)?.matches('.ic-model-select-backdrop') && { x, y }
    })()`, 'reachable scrim')
    for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 })
  }
  for (const [how, close] of [['back', back], ['Escape', () => key('Escape')], ['button', () => tap(`[data-testid=${DIALOG}-close]`)], ['scrim', scrim], ['back again', back]]) {
    await wait(`${shows(DIALOG)} && ${depth} === 2`, `open before: ${how}`)
    await close()
    await wait(`!document.querySelector('[data-testid=${DIALOG}]') && ${depth} === 1`, `closed by: ${how}`)
    assert.ok(await evaluate(`${shows('agents-detail-pane')} && document.querySelector('[data-testid=${FIELD}-input]').textContent === 'alpha/a-1'`), `${how}: same page, same model`)
    if (how !== 'back again') await open()
    assert.equal(await evaluate('history.length'), grown, `${how}: the next dialog reuses the entry`)
  }
  await back()
  await wait(`${shows('agents-overview')} && ${gone('agents-detail-pane')} && ${depth} === 0`, 'the next press leaves the agent')

  // Topic: chat (1), options (2), modal (3), visibility management (4).
  await go('&topic=tp-models')
  await wait(`${shows('chat-back')} && ${depth} === 1`)
  await tap('[data-testid=composer-options]')
  await tap('[data-testid=topic-model-capsule]')
  const optionsOpen = "document.querySelector('[data-testid=composer-options]').ariaExpanded === 'true'"
  const selecting = `${shows('model-picker')} && !${shows('model-picker-bulk')} && ${depth} === 3`
  await wait(selecting, 'dialog on top of options')
  for (const dismiss of [back, () => key('Escape'), scrim]) {
    await tap('[data-testid=model-picker-manage]')
    await wait(`${shows('model-picker-bulk')} && ${depth} === 4`)
    await dismiss()
    await wait(selecting, 'returns to selection')
    await dismiss()
    await wait(`${gone('model-picker')} && ${optionsOpen} && ${depth} === 2`, 'options stay open')
    if (dismiss !== scrim) {
      await tap('[data-testid=topic-model-capsule]')
      await wait(selecting)
    }
  }
  await back()
  await wait(`!(${optionsOpen}) && ${shows('chat-back')} && ${depth} === 1`, 'still in the chat')
  await back()
  await wait(`${shows('mobile-home')} && ${gone('chat-back')} && ${depth} === 0`, 'the next press leaves the chat')
}))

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

/** Page-side: chips of one width, so the number of rows does not depend on the fonts of the machine. */
function fiveToARow() {
  document.addEventListener('DOMContentLoaded', () => {
    document.head.appendChild(document.createElement('style')).textContent = '.ic-model-select-providers > button { width: 100px }'
  })
}

/** The hint and the fades say what is really out of sight: the number of chips below, and the edges that cut chips. */
const truthful = d => Number(/\d+/.exec(d.more)?.[0] || 0) === d.below && d.fades.join() === d.edges.join() && d.masked === d.edges.length > 0
/** Rows fade over 34px, the single phone row over 20px, an edge that cuts nothing over 0px; Tab stops clear of it. */
const faded = (d, width) => {
  const at = (a, b) => (d.fades.includes(a) || d.fades.includes(b) ? width : 0)
  assert.deepEqual([d.band, d.pad], [[at('top', 'left'), at('bottom', 'right')], width], JSON.stringify(d))
}
const quiet = d => d.more === '' && d.fades.length === 0 && Math.abs(d.extraGap) <= 0.5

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

/** A kernel and a page whose catalog has as many providers as the test asks for. */
function chipsTest(name, body) {
  renderTest(name, { skip: !binary && '未找到 Chromium 或 Chrome', timeout: 120000 }, async signal => {
    const [port, mcpPort] = await freePorts(2)
    const root = makeTempRoot('ic-k485-models-')
    let kernel, browser, page
    const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
    try {
      kernel = startKernel({ repo: ROOT, root, port, mcpPort })
      const { base } = kernel
      await waitFor(() => rpc(base, 'save-settings', { onboardingCompleted: true }), 'kernel')
      await rpc(base, 'create-topic', { id: 'tp-models', title: '选模型', autopilot: false })
      const chief = (await rpc(base, 'get-state', {})).result.agents.find(a => a.role === 'chief')
      await rpc(base, 'save-agent', { ...chief, harness: 'hermes-acp', modelConfigs: [{ id: 'cfg-main', harness: 'hermes-acp', model: 'vendor-01/m-1', effort: '' }] })

      browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
      page = await openPage(browser.debugPort)
      const { send, evaluate } = page
      await send('Page.enable')
      await send('Page.bringToFront')
      const at = id => `document.querySelector('[data-testid="${id}"]')`
      const chip = key => `${at('model-picker-provider')}.querySelector('[data-provider="${key}"]')`
      const size = (width, height, mobile = false) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
      /** The chips once the dialog is still, what it says is true and `ok` holds. */
      const chips = async (ok, what, ms = 25_000) => {
        let last
        try {
          return await waitFor(async () => { last = await evaluate(`(${probeChips})()`); return last && truthful(last) && ok(last) ? last : null }, ms, what)
        } catch (err) {
          throw new Error(`${what}: ${JSON.stringify(last)}`, { cause: err })
        }
      }
      let script
      /** Open the picker with n providers: n + 1 chips, five to a row. */
      const open = async (providers, { width = 1440, height = 900, mobile = false, theme = 'light', locale = 'zh', shown = providers + 1 } = {}) => {
        const models = Array.from({ length: providers }, (_, i) => `vendor-${String(i + 1).padStart(2, '0')}`)
          .flatMap(v => [1, 2, 3].map(n => model('hermes-acp', `${v}/m-${n}`)))
        if (script) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: script })
        script = (await send('Page.addScriptToEvaluateOnNewDocument', {
          source: `(${pageSetup})(${JSON.stringify({ harnesses: CATALOG.harnesses.slice(0, 1), models })}, '${locale}');(${fiveToARow})()`,
        })).identifier
        await size(width, height, mobile)
        await evaluate('window.__old = true')
        await send('Page.navigate', { url: `${base}/?topic=tp-models&theme=${theme}` })
        await waitFor(() => evaluate('!window.__old'), 'new page')
        if (mobile) {
          await waitFor(() => evaluate(`Boolean(${at('composer-options')})`), 'composer options')
          await evaluate(`${at('composer-options')}.click()`)
        }
        await waitFor(() => evaluate(`${at('topic-model-capsule')}?.offsetHeight > 0`), 'capsule')
        await evaluate(`${at('topic-model-capsule')}.click()`)
        return chips(x => x.chips === shown, `${shown} chips at ${width}x${height}`)
      }
      /** A real click where the element is now: nothing scrolls it into view first, and nothing may cover it. */
      const click = async expr => {
        const p = await waitFor(() => evaluate(`(() => {
          const el = ${expr}
          const r = el?.getBoundingClientRect()
          const x = r?.x + r?.width / 2, y = r?.y + r?.height / 2
          return r?.width && el.contains(document.elementFromPoint(x, y)) ? { x, y } : null
        })()`), `clickable ${expr}`)
        for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 })
        return p
      }
      /** Click the hint and wait for the end of the smooth scroll it starts: Chromium drops a wheel that lands on its last frame. */
      const more = async () => {
        const bar = at('model-picker-provider')
        await evaluate(`(() => { window.__scrollEnded = false; ${bar}.addEventListener('scrollend', () => { window.__scrollEnded = true }, { once: true }) })()`)
        const p = await click(at('model-picker-provider-more'))
        await waitFor(() => evaluate('window.__scrollEnded'), 'the smooth scroll to end')
        return p
      }
      const wheel = async deltaY => {
        const p = await evaluate(`(() => { const r = ${at('model-picker-provider')}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
        await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...p, deltaX: 0, deltaY })
      }
      const key = async (name, vk, modifiers = 0) => {
        for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: vk, modifiers })
      }
      const ink = async () => {
        const bar = at('model-picker-provider')
        const clip = await evaluate(`(() => { const r = ${bar}.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, scale: 1 } })()`)
        const picture = async mask => {
          await evaluate(`${bar}.style.maskImage = '${mask}'`)
          return (await send('Page.captureScreenshot', { format: 'png', clip })).data
        }
        const plain = await picture('none')
        return evaluate(`(${inkLeft})('${await picture('')}', '${plain}')`)
      }
      await body({ send, evaluate, at, chip, size, chips, open, click, more, wheel, key, ink, MORE: at('model-picker-provider-more') })
      assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
      await stop(kernel?.proc)
      removeTempRoot(root)
    }
  })
}

chipsTest('模型弹窗 真实页面：15 个供应商标签 3 行完整、没有提示；18 与 26 个限高并说明下方还有几个；矮屏与手机不误报', async ({ evaluate, at, chips, open }) => {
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
  const low = await open(14, { height: 400 })
  assert.ok(low.rows === 3 && low.cut <= 0.5 && low.scrollHeight <= low.height + 0.5 && low.bodyScrolls && quiet(low), JSON.stringify(low))
  const lowMany = await open(17, { height: 400 })
  assert.ok(lowMany.more && lowMany.height === low.height && lowMany.overflowX <= 0, JSON.stringify(lowMany))

  // Phones: one row that scrolls sideways inside itself. Only its ends fade; nothing talks about rows below.
  for (const providers of [14, 25]) {
    const phone = await open(providers, { width: 390, height: 844, mobile: true })
    assert.ok(phone.rows === 1 && phone.cut <= 0.5 && phone.scrollHeight <= phone.height + 0.5 && phone.height < 60, JSON.stringify(phone))
    assert.deepEqual([phone.more, phone.fades], ['', ['right']])
    faded(phone, 20)
    assert.ok(Math.abs(phone.extraGap) <= 0.5, `no extra height: ${phone.extraGap}`)
    assert.equal(await evaluate('document.documentElement.scrollWidth - innerWidth'), 0)
    await evaluate(`${at('model-picker-provider')}.scrollLeft = 60`)
    faded(await chips(d => d.fades.join() === 'left,right', 'both ends fade in the middle'), 20)
    await evaluate(`${at('model-picker-provider')}.scrollLeft = 99999`)
    await chips(d => d.fades.join() === 'left' && d.more === '', 'the right end is reached')
  }
})

chipsTest('模型弹窗 真实页面：点提示或滚轮到底后提示消失、顶部渐隐，列表不跳、焦点不动，末行标签点得到', async ({ evaluate, at, chip, chips, open, click, more, wheel, key }) => {
  const end = d => d.below === 0 && d.scrolled > 0
  const models = () => evaluate(`[...document.querySelectorAll('[data-testid="model-picker-option"]')].map(b => b.dataset.model)`)
  /** At the end: no hint, only the top fades, the last chip is whole and a real click on it lists that provider alone. */
  const pickLast = async (d, start, vendor) => {
    const seen = JSON.stringify(d)
    assert.deepEqual([d.more, d.fades, d.covered], ['', ['top'], 0], seen)
    faded(d, 34)
    assert.ok(d.cut <= 0.5 && d.whole.includes(vendor), seen)
    assert.ok(Math.abs(d.listTop - start.listTop) <= 0.5, `the list does not move: ${start.listTop} -> ${d.listTop}`)
    await click(chip(vendor))
    await waitFor(async () => (await models()).join() === [1, 2, 3].map(n => `${vendor}/m-${n}`).join(), `${vendor} only`)
    await wheel(-1000)
    await chips(x => x.scrolled === 0 && x.fades.join() === 'bottom' && x.more, 'and back up again')
  }

  let start = await open(17)
  await waitFor(async () => (await evaluate(`document.activeElement === ${at('model-picker-search')}`)), 'search focused')
  const spot = await more()
  let d = await chips(end, '18 chips: one click shows the last row')
  assert.equal(d.focus, 'model-picker-search', 'the hint takes no focus, so nothing is lost when it goes away')
  assert.equal(await evaluate(`document.elementFromPoint(${spot.x}, ${spot.y}).closest('button') === null`), true, 'a second click there hits no model')
  await pickLast(d, start, 'vendor-17')

  // Keyboard: the hint is no extra Tab stop, and a chip in focus is never under the fade.
  await evaluate(`document.querySelector('[data-testid="model-picker-option"]').focus()`)
  await key('Tab', 9, 8)
  await chips(x => x.focus === 'vendor-17', 'Shift+Tab goes from the models to the last chip')
  await wheel(-1000)
  await chips(x => x.scrolled === 0, 'at the top')
  await evaluate(`${chip('vendor-09')}.focus()`)
  await key('Tab', 9)
  await chips(x => x.focus === 'vendor-10' && x.focusClear >= 33.5, 'the third row moves clear of the fade')
  await wheel(1000)
  await chips(end, 'at the end again')
  await key('Tab', 9, 8)
  await chips(x => x.focus === 'vendor-09' && x.focusClear >= 33.5 && x.fades.includes('top'), 'and the second row clear of the top one')

  start = await open(25)
  await wheel(1000)
  await pickLast(await chips(end, '26 chips: the wheel reaches the end'), start, 'vendor-25')

  // Nine rows: each click brings the next rows, and every chip has been whole at some stop.
  d = await open(40)
  const met = new Set(d.whole)
  for (let clicks = 0; d.more; clicks++) {
    assert.ok(clicks < 5, 'the end is reached')
    const before = d.below
    await more()
    let still
    d = await chips(x => { const same = x.scrolled === still; still = x.scrolled; return same && x.below < before }, 'further down')
    for (const key of d.whole) met.add(key)
  }
  assert.equal(met.size, 41, 'no row is skipped')

  // Little height left: only the chips scroll, the search box stays where it is.
  await open(17, { height: 400 })
  await more()
  d = await chips(end, 'short window: one click shows the last row')
  assert.equal(d.bodyScrolled, 0)
})

chipsTest('模型弹窗 真实页面：渐隐在亮色和暗色下都看得出来：边缘一行的标签明显变淡但仍可读，其他行一点不淡；手机只淡左右两端', async ({ evaluate, at, chip, chips, open, ink }) => {
  /** Rows from the top of the box, each with what is left of its faintest and its strongest chip. */
  const rows = async () => {
    const all = await ink()
    return [...new Set(all.map(c => c.top))].sort((a, b) => a - b).map(top => {
      const left = all.filter(c => c.top === top).map(c => c.ink)
      return { top, min: Math.min(...left), max: Math.max(...left) }
    })
  }
  const scrollTo = (top, left = 0) => evaluate(`${at('model-picker-provider')}.scrollTo({ top: ${top}, left: ${left}, behavior: 'instant' })`)
  // About two thirds of the row is left. A fade that only takes the border and spares the label leaves about 0.9. The
  // range is wide on purpose: the exact share depends on the glyphs of the installed fonts.
  const dim = r => r.min >= 0.4 && r.max <= 0.82
  const solid = r => r.min >= 0.99 && r.max <= 1.01
  for (const theme of ['light', 'dark']) {
    await open(17, { theme })
    let seen = await rows()
    assert.ok(seen.length === 3 && solid(seen[0]) && solid(seen[1]) && dim(seen[2]), `${theme}, at the top: ${JSON.stringify(seen)}`)
    await scrollTo(9999)
    await chips(d => d.fades.join() === 'top', 'at the end')
    seen = await rows()
    assert.ok(seen.length === 3 && dim(seen[0]) && solid(seen[1]) && solid(seen[2]), `${theme}, at the end: ${JSON.stringify(seen)}`)
    await open(25, { theme })
    await scrollTo(46)
    faded(await chips(d => d.fades.join() === 'top,bottom', 'one row down: both edges cut chips'), 34)
    seen = await rows()
    assert.ok(seen.length === 3 && dim(seen[0]) && solid(seen[1]) && dim(seen[2]), `${theme}, between: ${JSON.stringify(seen)}`)
    await open(14, { theme })
    seen = await rows()
    assert.ok(seen.length === 3 && seen.every(solid), `${theme}, three rows: ${JSON.stringify(seen)}`)

    // Phone: vendor-04 whole, right at the left end and then right at the right end. It fades and stays readable.
    await open(17, { theme, width: 390, height: 844, mobile: true })
    for (const side of ['left', 'right']) {
      await evaluate(`(() => {
        const bar = ${at('model-picker-provider')}, c = ${chip('vendor-04')}.getBoundingClientRect(), box = bar.getBoundingClientRect()
        bar.scrollBy({ left: ${side === 'left' ? 'c.left - box.left - 2' : 'c.right - box.right + 2'}, behavior: 'instant' })
      })()`)
      await chips(d => d.fades.join() === 'left,right', 'the middle of the phone row')
      const phone = await ink()
      const text = `${theme}, phone, ${side}: ${JSON.stringify(phone)}`
      const edge = phone.find(c => c.provider === 'vendor-04')
      assert.ok(Math.abs(edge[side] - 2) <= 1 && edge.ink > 0.8 && edge.ink < 0.99, text)
      const clear = phone.filter(c => c.left >= 20 && c.right >= 20)
      assert.ok(clear.length > 0 && clear.every(c => c.ink >= 0.99), text)
    }
  }
})

chipsTest('模型弹窗 真实页面：隐藏供应商、搜索、缩窗、重开之后提示跟着实际行数变；英文、暗色可读，减少动态时直接跳到', async ({ send, evaluate, at, size, chips, open, click, wheel, key, MORE }) => {
  // Hiding four providers leaves three rows in the same 136px box; managing lists all of them again.
  await open(17)
  await evaluate(`localStorage.setItem('${KEY}', ${JSON.stringify(JSON.stringify([14, 15, 16, 17].flatMap(v => [1, 2, 3].map(n => `hermes::vendor-${v}/m-${n}`))))})`)
  const few = await open(17, { shown: 14 })
  assert.ok(few.rows === 3 && quiet(few), JSON.stringify(few))
  await click(at('model-picker-manage'))
  const all = await chips(d => d.chips === 18 && d.more, 'managing: four rows and the hint')
  assert.ok(all.list >= 300, JSON.stringify(all))
  await wheel(1000)
  await chips(d => d.fades.join() === 'top', 'managing: at the end')
  await click(at('model-picker-manage'))
  await chips(d => d.chips === 14 && quiet(d) && d.scrolled === 0, 'back to three rows, nothing left behind')
  await evaluate(`localStorage.removeItem('${KEY}')`)

  await open(17)
  await evaluate(`${at('model-picker-search')}.focus()`)
  await send('Input.insertText', { text: 'vendor-17' })
  await waitFor(() => evaluate(`document.querySelectorAll('[data-testid="model-picker-option"]').length === 3`), 'search results')
  await chips(d => d.below === 3, 'searching keeps the chips, so the hint stays')
  await size(390, 844)
  await chips(d => d.rows === 1 && d.more === '' && d.fades.join() === 'right', 'narrowed to one row')
  await size(1440, 900)
  await chips(d => d.rows === 4 && d.below === 3, 'wide again')
  await wheel(1000)
  await chips(d => d.fades.join() === 'top', 'at the end')
  await key('Escape', 27)
  await waitFor(() => evaluate(`!${at('model-picker')}`), 'closed')
  await evaluate(`${at('topic-model-capsule')}.click()`)
  await chips(d => d.scrolled === 0 && d.below === 3, 'reopened at the top')

  const contrast = () => evaluate(`(() => {
    const light = c => c.match(/[\\d.]+/g).slice(0, 3).map(v => v / 255).map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0)
    const { color, backgroundColor } = getComputedStyle(${MORE})
    const [a, b] = [light(color), light(backgroundColor)].sort((x, y) => y - x)
    return (a + 0.05) / (b + 0.05)
  })()`)
  assert.ok(await contrast() >= 4.5, 'readable, light')
  const dark = await open(17, { theme: 'dark', locale: 'en' })
  assert.deepEqual([dark.more, dark.fades], ['More providers below (3)', ['bottom']])
  assert.ok(await contrast() >= 4.5, 'readable, dark')

  const jump = () => evaluate(`(() => { ${MORE}.click(); return ${at('model-picker-provider')}.scrollTop })()`)
  assert.equal(await jump(), 0, 'scrolls smoothly')
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await open(17)
  assert.ok(await jump() > 0, 'reduced motion: there at once')

  // Between two phone widths only the size changes. The page's own refresh, every 15 s, would also put this right: too late.
  const slim = await open(4, { width: 390, height: 844, mobile: true })
  assert.deepEqual(slim.fades, ['right'])
  await size(700, 844, true)
  await chips(d => d.fades.length === 0 && !d.masked, 'room for all five chips, so nothing fades', 5000)
  await size(390, 844, true)
  await chips(d => d.fades.join() === 'right', 'and narrow again', 5000)
})

renderTest('模型弹窗 真渲染：键盘平移缩小视口，搜索与底部可达，滚轮只移动列表', {
  skip: !binary && '未找到 Chromium 或 Chrome',
}, signal => withPhonePage(signal, seedFonts, async ({ size, go, tap, wait, evaluate, send }) => {
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageSetup})(${JSON.stringify(CATALOG)})` })
  await size(390, 844)
  await go('&topic=tp-atlas&welcome=0')
  await tap('[data-testid=composer-options]')
  const trigger = await tap('[data-testid=topic-model-capsule]')
  assert.ok(trigger.h >= 40 && trigger.w >= 40)
  await wait("document.activeElement.matches('[data-testid=model-picker-search]')")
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
  for (const managing of [false, true]) {
    if (managing) await tap('[data-testid=model-picker-manage]')
    await waitCssSettled(evaluate, '.ic-model-picker-list')
    const before = await evaluate('behind()')
    const box = await evaluate('modelList.getBoundingClientRect().toJSON()')
    assert.ok(box.height >= 100 && box.bottom <= 364, JSON.stringify(box))
    await evaluate('modelList.scrollTop = 0')
    await wait('modelList.scrollTop === 0 && modelList.scrollHeight > modelList.clientHeight')
    const wheel = { type: 'mouseWheel', x: box.x + box.width / 2, y: box.y + box.height / 2, deltaX: 0, deltaY: 1500 }
    await send('Input.dispatchMouseEvent', wheel)
    await wait('modelList.scrollTop > 0 && modelList.scrollTop + modelList.clientHeight >= modelList.scrollHeight - 1')
    await send('Input.dispatchMouseEvent', wheel)
    await settleFrames(evaluate, 3)
    assert.deepEqual(await evaluate('behind()'), before, 'the page and the chat stayed still')
    assert.ok(await evaluate("reachable('.ic-model-picker-search input') && reachable('.ic-model-picker-foot')"))
    if (managing) {
      assert.ok(await evaluate("['show-listed', 'hide-listed', 'restore-all'].every(id => reachable('[data-testid=model-picker-' + id + ']'))"))
    }
  }
  await evaluate('setKeyboard(0)')
  await wait("!document.querySelector('.ic-model-select-backdrop.is-above-keyboard') && document.querySelector('.ic-model-select').offsetHeight === 640")
}))

renderTest('模型弹窗 真渲染：许愿台捕获阶段不截走组合键，弹窗不向底层冒泡，关闭后恢复快捷键', {
  skip: !binary && '未找到 Chromium 或 Chrome',
}, signal => withPhonePage(signal, seedFonts, async ({ size, go, wait, tap, send, evaluate, key, kernel }) => {
  await size(1440, 900)
  await go('&topic=tp-atlas&welcome=0&card=card-tiles')
  const decision = async () => (await rpc(kernel.base, 'get-card', { cardId: 'card-tiles' })).result.card
  const picked = "document.querySelector('[data-testid=deck-opt-size-s]')?.ariaChecked === 'true'"
  await tap('[data-testid=deck-opt-size-s]')
  await wait(picked)
  // Simulate the overlap with the real topic button, even though the desk's backdrop covers the composer.
  await evaluate(`window.leaked = []
    window.addEventListener('keydown', e => { if (e.metaKey || e.ctrlKey) window.leaked.push(e.key) })
    document.querySelector('[data-testid=topic-model-capsule]').click()`)
  await wait("document.activeElement.matches('[data-testid=model-picker-search]')")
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
    assert.ok(await evaluate(`${picked} && document.activeElement.matches('[data-testid=model-picker-search]')`))
  }
  await key('Escape')
  await wait(gone('model-picker'))
  await chord('2', 4)
  // On a single-choice decision, the shortcut submits immediately.
  await waitFor(async () => (await decision()).resolution?.answers[0]?.optionId === 'l', 'deck shortcuts work again')
}))

renderTest('模型弹窗 真渲染：存储损坏且写入超额，两个入口仍保留预设、在用与下一轮模型', {
  skip: !binary && '未找到 Chromium 或 Chrome',
}, signal => withPhonePage(signal, dataDir => {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    const chief = db.listAgents().find(a => a.role === 'chief')
    db.saveAgent({ ...chief, harness: 'hermes-acp', modelConfigs: [{ id: 'main', harness: 'hermes-acp', model: 'alpha/a-1' }] })
    db.createTopic({ id: 'tp-models', title: '下一轮', autopilot: false })
    db.updateTopic('tp-models', { modelState: {
      configId: 'catalog:hermes-acp:alpha/a-2:high',
      pendingSelection: { configId: 'catalog:hermes-acp:alpha/a-3' },
    } })
  } finally {
    db.close()
  }
}, async ({ size, go, wait, tap, send, evaluate, key }) => {
  const catalog = { ...CATALOG, models: [...CATALOG.models, model('hermes-acp', 'alpha/a-4')] }
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    (${pageSetup})(${JSON.stringify(catalog)})
    localStorage.setItem('${KEY}', '{')
    const save = Storage.prototype.setItem
    Storage.prototype.setItem = function(k, value) {
      if (k === '${KEY}') throw new DOMException('full', 'QuotaExceededError')
      return save.call(this, k, value)
    }
  ` })
  await size(1280, 800)
  await go('&topic=tp-models&welcome=0')
  await tap('[data-testid=topic-model-capsule]')
  await wait("!!document.querySelector('.ic-model-option[data-model=\"alpha/a-4\"]')")
  await tap('[data-testid=model-picker-manage]')
  await tap('[data-testid=model-picker-hide-listed]')
  await tap('[data-testid=model-picker-manage]')
  await wait("document.querySelectorAll('[data-testid=model-picker-option]').length === 3")
  const d = await evaluate(`(${probeDialog})('model-picker')`)
  assert.deepEqual(d.options, ['alpha/a-2', 'alpha/a-3', 'alpha/a-1'])
  assert.deepEqual(d.current, ['alpha/a-2'])
  assert.equal(await evaluate("document.querySelector('.ic-model-option.is-pending').dataset.model"), 'alpha/a-3')
  assert.equal(await evaluate(`localStorage.getItem('${KEY}')`), '{')
  await key('Escape')
  await wait(gone('model-picker'))
  for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'k', code: 'KeyK', modifiers: 4 })
  await wait("document.activeElement.matches('[data-testid=command-palette-input]')")
  await send('Input.insertText', { text: 'alpha' })
  const labels = await wait(`(() => {
    const text = document.querySelector('[data-testid=command-palette]').innerText
    return text.includes('a-3') && text
  })()`, 'queued model in the palette')
  assert.ok(labels.includes('a-1') && labels.includes('a-2') && !labels.includes('a-4'), labels)
}))
