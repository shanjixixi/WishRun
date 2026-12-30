// @tier render @area engine runtime topics
// Reasoning effort of a configured model, from the menu to the wire.
//   A. Which levels the menu offers: Hermes spells one endpoint in two ways and the catalog can miss a model. The topic
//      picker, the agent form and ⌘K list such a model once.
//   B. Back to the engine default: an empty level takes back the level set in the session before, once.
//   C. Both of it from the page, through a real kernel and a real child process.
// B runs against a real child process (test/fixtures/fake-effort-agent.mjs), so what is asserted is what was on the wire.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildPaletteCommands } from '../frontend/src/lib/command-palette.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import * as picker from '../frontend/src/lib/model-picker.js'
import { HIDDEN_MODELS_KEY, manageableModelGroups, modelVisibilityKey, selectableModelGroups } from '../frontend/src/lib/model-visibility.js'
import { createCoreEngine } from '../src/core/index.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createFileGate, settleFrames, waitCssSettled, waitUntil } from './helpers/deterministic.mjs'
import { TRAVEL_MS } from '../frontend/src/lib/effort-slider.js'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { createRuntimeEventForwarder } from './helpers/runtime-event-forwarder.mjs'
import { makeTempRoot, removeTempRoot, tempDir } from './helpers/temp-dir.mjs'

const AGENT = fileURLToPath(new URL('./fixtures/fake-effort-agent.mjs', import.meta.url))
const registry = createHarnessRegistry({ log: {} })
const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const NEON = 'custom:acme:lab/neon'

// ── A. Which levels the menu offers ──────────────────────────────────────────────────────────────────────────────
const LEVELS = ['none', 'low', 'medium', 'high', 'max']
const hermes = (id, extra = {}) => ({ id, harness: 'hermes-acp', reasoningEfforts: LEVELS, ...extra })
const choices = (currentConfig, catalogModels, reportedModel = '') =>
  picker.effortChoicesForSelection({ currentConfig: { harness: 'hermes-acp', ...currentConfig }, catalogModels, reportedModel })
const values = result => result.levels.map(l => l.value)

test('推理档位 A1：配置写 custom:<端点>:<模型>、目录只有默认行 <端点>:<模型> 时，档位完整，回传的模型与供应商不变', () => {
  const catalog = [hermes('acme:lab/neon', { provider: 'acme', isDefault: true }), hermes('custom:demo:lab/neon', { provider: 'custom:demo', reasoningEfforts: ['low'] })]
  const got = choices({ model: NEON, effort: 'max' }, catalog)
  assert.deepEqual(values(got), ['', ...LEVELS])
  assert.equal(got.targetModel, NEON, 'the configured id goes back as it is')
  assert.equal(got.provider, '', 'a row in the other spelling does not name the provider that is sent')
  assert.equal(got.currentEffort, 'max')
})

test('推理档位 A2：精确 ID 优先；provider + model 拆开写、只写模型名（按引擎上报）都能找到同一行', () => {
  const own = hermes(NEON, { provider: 'custom:acme', reasoningEfforts: ['low', 'high'] })
  const plain = hermes('acme:lab/neon', { provider: 'acme', isDefault: true })
  const other = hermes('beta:lab/neon', { provider: 'beta', reasoningEfforts: ['max'] })
  const catalog = [other, plain, own]
  const find = (config, reported) => picker.effortEntry(catalog, 'hermes-acp', config, reported)
  assert.equal(find({ model: NEON }), own)
  assert.equal(find({ model: 'acme:lab/neon' }), plain)
  assert.equal(find({ provider: 'custom:acme', model: 'lab/neon' }), own)
  assert.equal(find({ provider: 'acme', model: 'lab/neon' }), plain)
  assert.equal(find({ provider: 'acme', model: 'acme:lab/neon' }), plain, 'an id that repeats its provider is whole')
  assert.equal(find({ model: 'lab/neon' }, NEON), own, 'the engine reported which provider a bare id runs on')
  assert.equal(find({ model: 'lab/neon' }, 'beta:lab/neon'), other)
  assert.deepEqual(values(choices({ provider: 'custom:acme', model: 'lab/neon' }, catalog)), ['', 'low', 'high'])
})

test('推理档位 A3：同名模型不跨供应商：别家的行、Hermes 自带的同名供应商、别的引擎都不算', () => {
  const beta = hermes('beta:lab/neon', { reasoningEfforts: ['low', 'medium'] })
  const routerDefault = hermes('openrouter:lab/neon', { isDefault: true, reasoningEfforts: ['low', 'medium'] })
  const routerOther = hermes('openrouter:lab/argon', { reasoningEfforts: ['low', 'medium'] })
  const codex = { id: 'acme:lab/neon', harness: 'codex-acp', reasoningEfforts: ['high'] }
  const rows = [beta, routerDefault, routerOther, codex]
  const none = config => {
    const entry = picker.effortEntry(rows, 'hermes-acp', config)
    assert.ok(!rows.includes(entry), JSON.stringify([config, entry]))
    return entry
  }
  none({ model: NEON })
  none({ provider: 'acme', model: 'lab/neon' })
  none({ model: 'custom:openrouter:lab/neon' }) // a provider of Hermes' own shares the name (#132)
  none({ model: 'acme:lab/neon' })
  assert.equal(picker.effortEntry([hermes('custom:acme:lab/neon')], 'hermes-acp', { model: 'custom:acme:lab/argon' }).id, undefined, 'another model')
  const local = hermes('ollama:demo:7b')
  assert.equal(picker.effortEntry([local, hermes('ollama:demo:8b')], 'hermes-acp', { model: 'custom:ollama:demo:7b' }), local, 'ollama is one provider in both spellings')
})

test('推理档位 A4：目录里没有的 Hermes 模型给全部 Hermes 行共有的档位（不含 persistent）；其他引擎仍只有默认', () => {
  const catalog = [
    hermes('acme:lab/neon', { reasoningEfforts: ['none', 'low', 'high', 'persistent'] }),
    hermes('custom:demo:x', { reasoningEfforts: ['none', 'high', 'max', 'persistent'] }),
    hermes('custom:demo:y', { reasoningEfforts: [] }),
    { id: 'gpt-x', harness: 'codex-acp', reasoningEfforts: ['ultra'] },
  ]
  const got = choices({ model: 'deepseek:flash', effort: 'high' }, catalog)
  assert.deepEqual(values(got), ['', 'none', 'high'], 'nothing taken from codex')
  assert.deepEqual([got.targetModel, got.provider], ['deepseek:flash', ''])
  for (const harness of ['codex-acp', 'claude-acp', 'antigravity-cli']) {
    assert.deepEqual(values(choices({ harness, model: 'unlisted' }, catalog)), [''], harness)
  }
  assert.deepEqual(values(choices({ model: 'deepseek:flash' }, [catalog[3]])), [''], 'no Hermes row, nothing to go by')
  assert.equal(picker.effortEntry(catalog, 'hermes-acp', { model: '' }), null, 'the engine default model has no levels of its own')
})

test('推理档位 A5：选择器：目录没有列出的当前 / 待生效直选保留一行，勾选与「下一轮」标记和胶囊一致，不多不重', () => {
  const agent = { modelConfigs: [{ id: 'main', harness: 'hermes-acp', model: NEON, effort: 'max' }, { id: 'next', harness: 'hermes-acp', model: 'deepseek:flash', effort: '' }] }
  const catalogModels = [hermes('acme:lab/neon', { isDefault: true, contextWindow: 200000 }), hermes('custom:demo:x')]
  const rows = (activeConfigId, pendingConfigId = '') => picker.flattenPickerItems(picker.buildModelPickerGroups({ agent, activeConfigId, pendingConfigId, catalogModels }))
  const marks = list => list.filter(i => i.isCurrent || i.isPending).map(i => [i.fullModel, i.effort, i.isCurrent, i.isPending])

  assert.deepEqual(marks(rows('main')), [[NEON, 'max', true, false]], 'a preset needs no extra row')
  assert.deepEqual(rows('main').map(i => i.fullModel), [NEON, 'deepseek:flash', 'custom:demo:x'])
  assert.equal(rows('main')[0].contextWindow, 200000, 'metadata of the same model')

  assert.deepEqual(marks(rows(`catalog:hermes-acp:${NEON}:high`)), [[NEON, 'high', true, false]])
  assert.deepEqual(marks(rows(`catalog:hermes-acp:${NEON}`)), [[NEON, '', true, false]])
  assert.deepEqual(marks(rows('main', 'catalog:hermes-acp:deepseek:flash:low')), [[NEON, 'max', true, false], ['deepseek:flash', 'low', false, true]])
  const same = rows(`catalog:hermes-acp:${NEON}:high`, `catalog:hermes-acp:${NEON}`)
  assert.deepEqual(marks(same), [[NEON, 'high', true, false]], 'one row for one model')
  assert.equal(same.find(i => i.isCurrent).pendingEffortLabel, 'default', 'the level of the next turn')
  const listed = picker.flattenPickerItems(picker.buildModelPickerGroups({ agent, activeConfigId: 'catalog:hermes-acp:custom:demo:x:low', catalogModels }))
  assert.equal(listed.filter(i => i.fullModel === 'custom:demo:x').length, 1, 'a listed model gets no second row')
})

// One Hermes model as the catalog may list it: only the default row, both spellings, or only the explicit one.
const PLAIN = hermes('acme:lab/neon', { provider: 'acme', isDefault: true, contextWindow: 200000 })
const OWN = hermes(NEON, { provider: 'custom:acme' })
const XENON = hermes('custom:demo:lab/xenon', { provider: 'custom:demo' })
const LISTINGS = { 'default row': [PLAIN, XENON], 'both spellings': [PLAIN, OWN, XENON], 'explicit row': [XENON, OWN] }
const CHIEF = { modelConfigs: [
  { id: 'main', harness: 'hermes-acp', model: NEON, effort: 'max' },
  { id: 'spare', harness: 'hermes-acp', model: 'deepseek:flash', effort: 'high' },
] }
const direct = (model, effort = '') => `catalog:hermes-acp:${model}${effort && `:${effort}`}`
const pickerRows = (catalogModels, { agent = CHIEF, active = '', next = '', query = '' } = {}) =>
  picker.flattenPickerItems(picker.buildModelPickerGroups({ agent, activeConfigId: active, pendingConfigId: next, catalogModels, query }))
const isNeon = i => i.fullModel.endsWith('acme:lab/neon')

test('推理档位 A6：首选、直选、目录里两种写法的同一模型只占一行：首选身份与位置不变，档位、勾选、「下一轮」与实际一致，点它发回的就是所示配置', () => {
  for (const [name, catalog] of Object.entries(LISTINGS)) {
    const one = (active, next = '') => {
      const list = pickerRows(catalog, { active, next })
      assert.deepEqual(list.map(i => i.fullModel).sort(), [NEON, XENON.id, 'deepseek:flash'].sort(), `${name}: ${active} → ${next}`)
      return list.find(isNeon)
    }
    // Its own level, another one, the default, and back again.
    for (const [active, effort, source, configured] of [
      ['main', 'max', 'preset', ''], [direct(NEON, 'low'), 'low', 'catalog', 'max'], [direct(NEON), '', 'catalog', 'max'], ['main', 'max', 'preset', ''],
    ]) {
      const row = one(active)
      assert.deepEqual([row.id, row.source, row.index, row.role, row.effort, row.effortLabel], [active, source, 0, '首选', effort, effort || 'default'], name)
      assert.deepEqual([row.isCurrent, row.isPending, row.pendingEffortLabel, row.configuredEffortLabel], [true, false, '', configured], name)
      assert.equal(pickerRows(catalog, { active })[0].id, active, 'the model in use leads the list')
    }
    // Chosen during a run: the row in use names the level of the next turn.
    for (const [active, next, effort, label] of [
      ['main', direct(NEON, 'low'), 'max', 'low'], ['main', direct(NEON), 'max', 'default'],
      [direct(NEON), 'main', '', 'max'], [direct(NEON, 'low'), direct(NEON, 'high'), 'low', 'high'],
    ]) {
      const row = one(active, next)
      assert.deepEqual([row.id, row.effort, row.pendingEffortLabel, row.isCurrent, row.isPending], [active, effort, label, true, false], `${name}: ${active} → ${next}`)
    }
    // Another model runs: the row of the next turn follows it, still the preset's.
    const queued = one('spare', direct(NEON, 'low'))
    assert.deepEqual([queued.id, queued.role, queued.effort, queued.isCurrent, queued.isPending], [direct(NEON, 'low'), '首选', 'low', false, true], name)
    assert.deepEqual(pickerRows(catalog, { active: 'spare', next: direct(NEON, 'low') }).slice(0, 2).map(i => i.fullModel), ['deepseek:flash', NEON], name)
  }

  // A choice made in the other spelling keeps its own id and provider: that is what a click sends.
  const other = pickerRows(LISTINGS['both spellings'], { active: direct('acme:lab/neon', 'low') }).filter(isNeon)
  assert.deepEqual(other.map(i => [i.id, i.fullModel, i.provider, i.effort, i.role, i.isCurrent]), [[direct('acme:lab/neon', 'low'), 'acme:lab/neon', 'acme', 'low', '首选', true]])
  assert.equal(other[0].contextWindow, 200000, 'the window on the default row survives deduplication')
  const unlisted = pickerRows(LISTINGS['default row'], { active: direct(NEON, 'low') }).find(isNeon)
  assert.deepEqual([unlisted.provider, unlisted.contextWindow], ['', 200000], 'the default row lends its context window, not its provider')

  // Without a preset the explicit row stays, wherever it is listed; the search finds either spelling.
  const none = { modelConfigs: [] }
  assert.deepEqual(pickerRows(LISTINGS['both spellings'], { agent: none }).map(i => i.fullModel), [NEON, XENON.id])
  for (const query of ['custom:acme', 'acme:lab/neon']) assert.equal(pickerRows(LISTINGS['both spellings'], { active: direct(NEON), query }).length, 1, query)
  const short = { modelConfigs: [{ id: 'main', harness: 'hermes-acp', model: 'acme:lab/neon', effort: 'max' }] }
  for (const agent of [short, none]) {
    assert.deepEqual(pickerRows([PLAIN], { agent, active: direct(NEON, 'low'), query: 'custom:acme' }).map(i => i.id), [direct(NEON, 'low')], 'found by the id in use')
  }
  // provider + model in two fields is the same route.
  const split = { modelConfigs: [{ id: 'main', harness: 'hermes-acp', provider: 'custom:acme', model: 'lab/neon', effort: 'max' }] }
  assert.deepEqual(pickerRows(LISTINGS['both spellings'], { agent: split, active: direct(NEON) }).map(i => [i.id, i.index]), [[direct(NEON), 0], [direct(XENON.id), -1]])
})

test('推理档位 A7：不该合并的照旧分开：Hermes 自带的同名供应商、autoProvider、别的引擎、两条同模型预设、菜单选不回的首选；只有默认行时保留', () => {
  const ids = (catalog, opts) => pickerRows(catalog, opts).map(i => i.fullModel)
  const preset = (model, effort = 'max', harness = 'hermes-acp') => ({ modelConfigs: [{ id: 'main', harness, model, effort }] })

  // `openrouter` lists more plain rows, so it is a provider of Hermes' own and not `custom:openrouter` (#132).
  const router = [hermes('openrouter:lab/neon', { isDefault: true }), hermes('openrouter:lab/argon')]
  const both = ['custom:openrouter:lab/neon', 'openrouter:lab/neon', 'openrouter:lab/argon']
  assert.deepEqual(ids(router, { agent: preset(both[0]), active: 'main' }), both)
  assert.deepEqual(ids([...router, hermes(both[0])], { agent: preset('') }).sort(), ['', ...both].sort())
  assert.deepEqual(ids(router, { agent: preset(both[0]), active: direct(both[1], 'low') }), [both[1], both[0], both[2]], 'a direct choice of the other one')

  assert.deepEqual(ids([PLAIN, XENON], { agent: { modelConfigs: [] } }), ['acme:lab/neon', XENON.id], 'a default row alone stays, under its own id')
  assert.deepEqual(ids([hermes('demo:7b', { isDefault: true, autoProvider: true })], { agent: preset('custom:demo:7b') }), ['custom:demo:7b', 'demo:7b'], 'the colon is part of the name')
  assert.deepEqual(ids([hermes('acme:lab/argon', { isDefault: true })], { agent: preset(NEON) }), [NEON, 'acme:lab/argon'], 'another model')
  assert.equal(picker.modelIdentity([hermes('custom:demo', { isDefault: true })]).idOf('hermes-acp', 'custom:demo'), 'custom:demo', 'an endpoint without a name')
  assert.deepEqual(ids([OWN], { agent: preset(NEON), active: direct('acme:lab/neon') }), ['acme:lab/neon', NEON], 'without the default row nothing says that the short id is this endpoint')
  assert.deepEqual(ids([hermes('ollama:demo:7b'), hermes('custom:ollama:demo:7b'), hermes('ollama:demo:8b')], { agent: { modelConfigs: [] } }), ['custom:ollama:demo:7b', 'ollama:demo:8b'], 'ollama is one provider in both spellings')
  const codex = ['acme:lab/neon', NEON].map((id, i) => ({ id, harness: 'codex-acp', isDefault: !i }))
  assert.deepEqual(ids(codex, { agent: preset(NEON) }), [NEON, 'acme:lab/neon', NEON], 'ids of other engines are exact')

  // The same ids next to the Hermes default row that ties the two spellings together. Each place that asks for the engine
  // has to hold by itself: with codex rows alone, the check on the rows would hide a missing one on the id.
  const exact = ['acme:lab/neon', NEON, 'ollama:demo:7b', 'custom:ollama:demo:7b']
  const mixed = [PLAIN, ...exact.map(id => ({ id, harness: 'codex-acp' }))]
  const { idOf, keyOf } = picker.modelIdentity(mixed)
  assert.equal(idOf('hermes-acp', 'acme:lab/neon'), NEON, 'one model for Hermes')
  for (const id of exact) assert.deepEqual([idOf('codex-acp', id), keyOf('codex-acp', id)], [id, `codex::${id}`], 'not for codex')
  assert.deepEqual(pickerRows(mixed, { agent: preset(NEON) }).map(i => [i.harness, i.fullModel]), [['hermes-acp', NEON], ...exact.map(id => ['codex-acp', id])])
  assert.deepEqual(picker.uniqueModels(mixed), mixed)
  // A provider in its own field is no part of a codex id: it hides no other row, and the levels come from the bare id.
  const bare = { id: 'lab/neon', harness: 'codex-acp', reasoningEfforts: ['high'] }
  const routed = { modelConfigs: [{ id: 'main', harness: 'codex-acp', provider: 'acme', model: bare.id, effort: '' }] }
  assert.deepEqual(ids([...mixed, bare], { agent: routed }), [bare.id, ...exact, PLAIN.id])
  assert.equal(picker.effortEntry([PLAIN, bare], 'codex-acp', routed.modelConfigs[0]), bare)

  // Two routes of the agent stay two rows; a choice takes the one in use, else the one of its level.
  const two = { modelConfigs: ['max', 'low'].map(effort => ({ id: effort, harness: 'hermes-acp', model: NEON, effort })) }
  const marks = (active, next) => pickerRows([PLAIN], { agent: two, active, next }).map(i => [i.id, i.role, i.isCurrent, i.isPending, i.pendingEffortLabel])
  assert.deepEqual(marks('max', 'low'), [['max', '首选', true, false, ''], ['low', '备选 #1', false, true, '']])
  assert.deepEqual(marks(direct(NEON, 'low')), [[direct(NEON, 'low'), '备选 #1', true, false, ''], ['max', '首选', false, false, '']])
  assert.deepEqual(marks('low', direct(NEON, 'high')), [['low', '备选 #1', true, false, 'high'], ['max', '首选', false, false, '']])

  // The engine reports no levels, so the composer's menu has no way back to `high`: the preset keeps its row.
  const gpt = levels => pickerRows([{ id: 'gpt-x', harness: 'codex-acp', reasoningEfforts: levels }], { agent: preset('gpt-x', 'high', 'codex-acp'), active: 'catalog:codex-acp:gpt-x' })
  assert.deepEqual(gpt([]).map(i => [i.id, i.effort, i.isCurrent]), [['catalog:codex-acp:gpt-x', '', true], ['main', 'high', false]])
  assert.deepEqual(gpt(['low', 'high']).map(i => [i.id, i.role, i.isCurrent]), [['catalog:codex-acp:gpt-x', '首选', true]])
  const busy = { modelConfigs: [...preset('gpt-x', 'high', 'codex-acp').modelConfigs, { id: 'busy', harness: 'codex-acp', model: 'gpt-y', effort: '' }] }
  const queued = pickerRows([{ id: 'gpt-x', harness: 'codex-acp' }], { agent: busy, active: 'busy', next: 'catalog:codex-acp:gpt-x' })
  assert.deepEqual(queued.map(i => [i.id, i.isCurrent, i.isPending]), [['busy', true, false], ['catalog:codex-acp:gpt-x', false, true], ['main', false, false]])
  for (const next of ['main', 'catalog:codex-acp:gpt-x:high']) {
    const back = pickerRows([{ id: 'gpt-x', harness: 'codex-acp' }], { agent: preset('gpt-x', 'high', 'codex-acp'), active: 'catalog:codex-acp:gpt-x', next })
    assert.deepEqual(back.map(i => [i.id, i.isCurrent, i.isPending, i.pendingEffortLabel]), [['catalog:codex-acp:gpt-x', true, false, ''], [next, false, true, '']], 'the next turn is marked once')
  }
})

test('推理档位 A8：⌘K 与选择器口径一致：同一模型一条；模型数按去重后的算', () => {
  const entries = (catalogModels, { chiefAgent = CHIEF } = {}) =>
    buildPaletteCommands({ activeTopic: { id: 'tp' }, chiefAgent, catalogModels }).filter(a => a.kind === 'select-model').map(a => a.id)
  for (const [name, catalog] of Object.entries(LISTINGS)) {
    assert.deepEqual(entries(catalog), ['model:preset:main', 'model:preset:spare', `model:catalog:hermes-acp:${XENON.id}`], name)
    assert.equal(entries(catalog, { chiefAgent: null }).filter(id => id.endsWith('acme:lab/neon')).length, 1, name)
    assert.equal(picker.uniqueModels(catalog).length, 2, name)
  }
  const split = { modelConfigs: [{ id: 'main', harness: 'hermes-acp', provider: 'custom:acme', model: 'lab/neon', effort: 'max' }] }
  assert.deepEqual(entries(LISTINGS['both spellings'], { chiefAgent: null }), [NEON, XENON.id].map(model => `model:catalog:hermes-acp:${model}`), 'the explicit id is offered')
  assert.deepEqual(entries(LISTINGS['both spellings'], { chiefAgent: split }), ['model:preset:main', `model:catalog:hermes-acp:${XENON.id}`])
  assert.deepEqual(picker.uniqueModels(null), [])
})

test('推理档位 A9：两种隐藏键在话题与 ⌘K 通用，当前、排队、拆字段预设仍显示，管理视图只计一次', () => {
  const harness = 'hermes-acp'
  const catalogModels = [PLAIN, OWN, XENON]
  const agent = { modelConfigs: [{ id: 'split', harness, provider: 'custom:acme', model: 'lab/neon' }] }
  const keys = [NEON, PLAIN.id].map(model => modelVisibilityKey(harness, model))
  for (const key of keys) {
    const hiddenModels = new Set([key])
    const visible = options => {
      const groups = picker.buildModelPickerGroups({ catalogModels, ...options })
      const managed = picker.flattenPickerItems(manageableModelGroups(groups, hiddenModels))
      assert.equal(managed.length, 2)
      assert.deepEqual(managed.filter(i => i.isHidden).map(i => i.visibilityKeys), [keys])
      return picker.flattenPickerItems(selectableModelGroups(groups, hiddenModels).groups)
    }
    assert.deepEqual(visible({}).map(i => i.fullModel), [XENON.id])
    assert.equal(visible({ agent })[0].isHidden, true)
    assert.equal(visible({ activeConfigId: direct(PLAIN.id) })[0].isHidden, true)
    assert.equal(visible({ pendingConfigId: direct(NEON) })[0].isHidden, true)
    const actions = modelState => buildPaletteCommands({ catalogModels, hiddenModels, activeTopic: { id: 'tp', modelState } })
      .filter(a => a.kind === 'select-model').map(a => a.model)
    assert.deepEqual(actions({}), [XENON.id])
    assert.deepEqual(actions({ configId: direct(PLAIN.id) }), [NEON, XENON.id])
    assert.deepEqual(actions({ pendingSelection: { configId: direct(NEON) } }), [NEON, XENON.id])
  }
})

test('推理档位 A10：目录只有一条内置默认行也不合并同名端点，自动路由和其他引擎隐藏键互不影响', () => {
  for (const name of ['openai', 'deepseek', 'openrouter', 'acme', 'ollama']) {
    const plain = hermes(`${name}:shared`, { isDefault: true, autoProvider: ['acme', 'ollama'].includes(name) })
    const custom = hermes(`custom:${plain.id}`)
    const catalogModels = [custom, plain, { ...plain, harness: 'codex-acp' }]
    assert.deepEqual(picker.uniqueModels(catalogModels), catalogModels)
    const groups = picker.buildModelPickerGroups({ catalogModels })
    const hidden = new Set([modelVisibilityKey(custom.harness, custom.id)])
    const items = picker.flattenPickerItems(selectableModelGroups(groups, hidden).groups)
    assert.deepEqual(items.map(i => i.fullModel), [plain.id, plain.id])
  }
  assert.equal(picker.effortEntry([{ harness: 'codex-acp', id: 'vendor:x' }], 'codex-acp', { model: 'x' }, 'vendor:x'), null)
})

test('推理档位 A11：拆字段的命名端点不占用同名自动路由，点选与隐藏相互独立', () => {
  const auto = hermes('lab/neon', { autoProvider: true, isDefault: true, reasoningEfforts: ['low'] })
  const catalogModels = [auto, OWN]
  const split = { id: 'split', harness: OWN.harness, provider: OWN.provider, model: auto.id }
  const agent = { modelConfigs: [split] }
  const activeConfigId = direct(auto.id)
  const groups = picker.buildModelPickerGroups({ agent, catalogModels, activeConfigId })
  assert.deepEqual(picker.flattenPickerItems(groups).map(i => [i.id, i.isCurrent]), [[activeConfigId, true], ['split', false]])
  const hidden = new Set([modelVisibilityKey(OWN.harness, OWN.id)])
  assert.deepEqual(picker.flattenPickerItems(selectableModelGroups(groups, hidden).groups).map(i => Boolean(i.isHidden)), [false, true])
  assert.equal(picker.effortEntry(catalogModels, OWN.harness, split), OWN)
  const actions = buildPaletteCommands({ activeTopic: { id: 'tp' }, chiefAgent: agent, catalogModels })
  assert.deepEqual(actions.filter(a => a.kind === 'select-model').map(a => a.id), ['model:preset:split', `model:catalog:hermes-acp:${auto.id}`])
})

// ── B. Taking a level back ───────────────────────────────────────────────────────────────────────────────────────
function engine(t, { id = 'hermes-acp', style = 'hermes', env = {} } = {}) {
  const { root, defer } = tempDir(t, 'ic-k486-effort-')
  const manifest = structuredClone(registry.get(id))
  manifest.launch = { command: process.execPath, args: [AGENT] }
  const frames = () => (existsSync(join(root, 'frames.jsonl')) ? readFileSync(join(root, 'frames.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [])
  const set = kind => frames().filter(f => f.method === 'session/set_config_option' && kind.includes(f.params.configId)).map(f => f.params.value)
  return {
    root, defer, frames, manifest,
    levels: () => set(['reasoning_effort', 'effort']),
    models: () => set(['model']),
    count: method => frames().filter(f => f.method === method).length,
    adapter() {
      const adapter = createAcpAdapter({ manifest, log: quiet, cwd: root, env: { EFFORT_AGENT_DIR: root, EFFORT_AGENT_STYLE: style, ...env } })
      defer(() => adapter.dispose())
      return adapter
    },
  }
}

/** One kernel session on the engine; every turn names its config, as the orchestrator does. */
function chat(f) {
  const adapter = f.adapter()
  const runtime = createSessionRuntime({ dataDir: join(f.root, 'data'), adapter, log: quiet })
  f.defer(() => runtime.close())
  const { id } = runtime.createSession({ title: 'effort', cwd: f.root })
  return {
    adapter, id,
    park: () => runtime.parkSession(id),
    state: () => runtime.getSessionModelState(id),
    async turn(effort, model = NEON, speedMode = 'inherit') {
      const res = await runtime.run(id, 'hi', { wait: true, modelConfig: { id: 'cfg', harness: 'x', model, effort, speedMode } })
      assert.equal(res.status, 'completed', res.error)
      return runtime.getSessionModelState(id)
    },
    async kill() {
      const { pid } = adapter
      process.kill(pid, 'SIGTERM')
      await waitUntil(() => adapter.pid !== pid, { timeoutMs: 10_000, intervalMs: 10, label: 'agent process gone' })
    },
  }
}

test('推理档位 B1：Hermes 切回默认只发一次 default（设过档位后它不再列出 default），回读 profile 的档位；之后多轮不重复', async t => {
  const f = engine(t, { env: { EFFORT_AGENT_PROFILE: 'medium' } })
  const c = chat(f)
  let ms = await c.turn('high')
  assert.deepEqual([f.levels(), ms.currentEffort, ms.effortStatus], [['high'], 'high', 'applied'])
  const picks = f.models().length
  ms = await c.turn('')
  assert.deepEqual(f.levels(), ['high', 'default'])
  assert.equal(f.models().length, picks, 'the model is not picked a second time')
  assert.deepEqual([ms.requestedEffort, ms.currentEffort, ms.confirmedEffort, ms.effortStatus, ms.effortReadback, ms.actualModelId],
    ['', 'medium', 'medium', 'applied', 'confirmed', NEON])
  for (let i = 0; i < 2; i++) {
    ms = await c.turn('')
    assert.deepEqual([ms.requestedEffort, ms.currentEffort, ms.effortStatus], ['', 'medium', 'skipped'])
  }
  await c.turn('default') // the same request, spelled out
  assert.deepEqual(f.levels(), ['high', 'default'], 'nothing left to take back')
  await c.turn('max')
  await c.turn('')
  assert.deepEqual(f.levels(), ['high', 'default', 'max', 'default'], 'a level set later is taken back again')
})

test('推理档位 B2：换模型同时回到默认：先切模型，再交回档位', async t => {
  const f = engine(t)
  const c = chat(f)
  await c.turn('max')
  const ms = await c.turn('', 'deepseek:flash')
  assert.deepEqual([ms.actualModelId, ms.requestedEffort, ms.currentEffort, ms.effortStatus], ['deepseek:flash', '', 'default', 'applied'])
  assert.deepEqual(f.frames().filter(x => x.method === 'session/set_config_option').slice(-2).map(x => x.params.value), ['deepseek:flash', 'default'])
})

test('推理档位 B3：从没设过档位的会话，空档位不发任何档位请求', async t => {
  for (const [id, style] of [['hermes-acp', 'hermes'], ['claude-acp', 'listed']]) {
    const f = engine(t, { id, style })
    const c = chat(f)
    for (let i = 0; i < 2; i++) assert.equal((await c.turn('')).effortStatus, 'skipped', id)
    await c.turn('', 'custom:acme:lab/argon')
    assert.deepEqual(f.levels(), [], id)
  }
})

test('推理档位 B4：其他引擎看它自己列不列 default：列出就交回，没列出就跳过，两者都不报错', async t => {
  const listed = engine(t, { id: 'claude-acp', style: 'listed' })
  const a = chat(listed)
  await a.turn('high')
  let ms = await a.turn('')
  assert.deepEqual([listed.levels(), ms.currentEffort, ms.effortStatus, ms.reason], [['high', 'default'], 'default', 'applied', ''])
  await a.turn('')
  assert.deepEqual(listed.levels(), ['high', 'default'])

  const unlisted = engine(t, { id: 'antigravity-cli', style: 'unlisted' })
  const b = chat(unlisted)
  await b.turn('high')
  ms = await b.turn('')
  assert.deepEqual(unlisted.levels(), ['high'], 'never asked for a level it does not have')
  assert.deepEqual([ms.ok, ms.effortStatus, ms.effortReason, ms.currentEffort], [true, 'skipped', '', 'high'], 'and the level in force stays visible')
})

test('推理档位 B5：引擎进程重启后续接同一会话：没交回的档位仍会交回，交回过的不再发；接不上而新开的会话没有可交回的', async t => {
  const f = engine(t)
  const c = chat(f)
  await c.turn('high')
  await c.kill()
  let ms = await c.turn('')
  assert.equal(f.count('session/resume'), 1)
  assert.deepEqual([f.levels(), ms.currentEffort], [['high', 'default'], 'default'], 'the level had survived the restart')
  await c.kill()
  ms = await c.turn('')
  assert.equal(f.count('session/resume'), 2)
  assert.deepEqual([f.levels(), ms.currentEffort], [['high', 'default'], 'default'])

  const lost = engine(t, { env: { EFFORT_AGENT_NO_RESUME: '1' } })
  const d = chat(lost)
  await d.turn('high')
  await d.kill()
  ms = await d.turn('')
  assert.equal(lost.count('session/new'), 2)
  assert.deepEqual([lost.levels(), ms.currentEffort], [['high'], 'default'])
})

test('推理档位 B6：交回失败如实报错、下一轮再试；设档位时没等到回读也算设过；引擎没有这个方法则不算', async t => {
  const f = engine(t)
  const c = chat(f)
  const fault = kind => (kind ? writeFileSync(join(f.root, 'fault'), kind) : rmSync(join(f.root, 'fault')))
  await c.turn('high')
  fault('busy')
  let ms = await c.turn('')
  assert.equal(ms.effortStatus, 'failed')
  assert.equal(ms.applied, false, 'already on the right model does not confirm a failed reset')
  assert.match(ms.effortReason, /^effort default 未生效/)
  fault('')
  ms = await c.turn('')
  assert.deepEqual([ms.effortStatus, ms.currentEffort, ms.effortReason], ['applied', 'default', ''])
  await c.turn('')
  assert.deepEqual(f.levels(), ['high', 'default', 'default'])

  fault('silent')
  assert.equal((await c.turn('max')).effortStatus, 'failed', 'applied by the engine, never confirmed')
  fault('')
  assert.equal((await c.turn('')).effortStatus, 'applied')
  assert.deepEqual(f.levels().slice(3), ['max', 'default'])

  const none = engine(t)
  const d = chat(none)
  writeFileSync(join(none.root, 'fault'), 'unknown')
  assert.equal((await d.turn('high')).effortStatus, 'unsupported')
  assert.equal((await d.turn('')).effortStatus, 'skipped')
  assert.deepEqual(none.levels(), ['high'], 'nothing was set, nothing to take back')
})

test('推理档位 B7：本机 CLI 升级、会话移交给新进程（#229）后，没交回的档位仍会交回', { skip: process.platform === 'win32' }, async t => {
  const f = engine(t)
  // An installer replaces the file; the running process keeps its own copy.
  const install = version => {
    const cli = join(f.root, 'agent-cli')
    writeFileSync(`${cli}.next`, `#!/bin/sh\n# ${version}\nexec "${process.execPath}" "${AGENT}" "$@"\n`, { mode: 0o755 })
    renameSync(`${cli}.next`, cli)
    return cli
  }
  f.manifest.launch = { command: install('1.0.0'), args: [] }
  const c = chat(f)
  await c.turn('high')
  const { pid } = c.adapter
  install('2.0.0')
  const ms = await c.turn('')
  assert.notEqual(c.adapter.pid, pid, 'a new process runs the new install')
  assert.equal(f.count('session/resume'), 1)
  assert.deepEqual([f.levels(), ms.effortStatus, ms.currentEffort], [['high', 'default'], 'applied', 'default'])
})

test('推理档位 B8：档位写在模型 ID 里的旧选择（codex 的 x[high]）不算空档位；换成不带档位的同一模型才交回', async t => {
  const f = engine(t, { id: 'codex-acp', style: 'listed' })
  const c = chat(f)
  for (let i = 0; i < 2; i++) assert.equal((await c.turn('', `${NEON}[high]`)).currentEffort, 'high')
  assert.ok(!f.levels().includes('default'), JSON.stringify(f.levels()))
  const ms = await c.turn('')
  assert.deepEqual([f.levels().at(-1), ms.currentEffort, ms.actualModelId], ['default', 'default', NEON])
})

test('推理档位 B9：闲置会话被关闭再恢复（#417）后，没交回的档位仍会交回，交回过的不再发', { skip: process.platform === 'win32' }, async t => {
  const f = engine(t, { id: 'claude-acp', style: 'listed', env: { EFFORT_AGENT_CLOSE: '1' } })
  const c = chat(f)
  await c.turn('high')
  const { pid } = c.adapter
  for (const round of [1, 2]) {
    assert.equal(await c.park(), true)
    const ms = await c.turn('')
    assert.deepEqual([f.count('session/close'), f.count('session/resume'), f.count('session/new')], [round, round, 1])
    assert.deepEqual([f.levels(), ms.currentEffort], [['high', 'default'], 'default'])
  }
  assert.equal(c.adapter.pid, pid, 'the engine process itself went on')
})

test('推理档位 B10：非 Hermes 交回后读到具体值，保留不匹配结果，不对同一读数每轮重发', async t => {
  const f = engine(t, { id: 'claude-acp', style: 'listed', env: { EFFORT_AGENT_PROFILE: 'medium' } })
  const c = chat(f)
  await c.turn('high')
  const reset = await c.turn('')
  assert.deepEqual([reset.applied, reset.effortStatus, reset.effortReadback, reset.currentEffort], [false, 'failed', 'mismatch', 'medium'])
  assert.notEqual(c.adapter.getSessionModel(c.id).effortPin, 'default')
  await c.turn('')
  await c.turn('default')
  assert.deepEqual(f.levels(), ['high', 'default'])
  await c.turn('low')
  await c.turn('')
  assert.deepEqual(f.levels(), ['high', 'default', 'low', 'default'])
})

test('推理档位 B11：同一模型只交回档位再设 Fast，空模型也可单独改速度，失败时两项各自回报', async t => {
  const f = engine(t, { id: 'codex-acp', style: 'listed', env: { EFFORT_AGENT_SPEED: '1' } })
  const c = chat(f)
  await c.turn('high')
  const meta = () => c.adapter.getSessionModel(c.id)
  assert.deepEqual([meta().effortPin, meta().speed.tier], ['set', 'default'])
  const calls = () => f.frames().filter(x => x.method === 'session/set_config_option').map(x => [x.params.configId, x.params.value])
  const first = calls().length
  let ms = await c.turn('', NEON, 'fast')
  assert.deepEqual(calls().slice(first), [['effort', 'default'], ['fast-mode', 'on']])
  assert.deepEqual([ms.applied, ms.effortStatus, ms.requestedSpeedMode, ms.speedStatus, meta().speed.tier, meta().effortPin],
    [true, 'applied', 'fast', 'applied', 'fast', 'default'])
  ms = await c.turn('', '', 'off')
  assert.deepEqual([ms.applied, ms.speedStatus, ms.currentSpeedTier, calls().at(-1)], [true, 'applied', 'default', ['fast-mode', 'off']])
  await c.turn('low')
  writeFileSync(join(f.root, 'fault'), 'busy')
  ms = await c.turn('', '', 'fast')
  assert.deepEqual([ms.applied, ms.effortStatus, ms.speedStatus, ms.currentSpeedTier], [false, 'failed', 'applied', 'fast'])
  rmSync(join(f.root, 'fault'))
  ms = await c.turn('', '')
  assert.deepEqual([ms.applied, ms.effortStatus, ms.speedStatus, ms.currentSpeedTier], [true, 'applied', 'inherited', 'fast'])
  ms = await c.turn('default', '', 'off')
  assert.deepEqual([ms.applied, ms.effortStatus, ms.effortReadback, ms.speedStatus, ms.currentSpeedTier], [true, 'applied', undefined, 'applied', 'default'])
  assert.deepEqual(f.levels(), ['high', 'default', 'low', 'default', 'default'])
})

test('推理档位 B12：Codex 未列 default，空值和显式 default 都不强发，Fast 仍然生效', async t => {
  const f = engine(t, { id: 'codex-acp', style: 'unlisted', env: { EFFORT_AGENT_SPEED: '1' } })
  const c = chat(f)
  await c.turn('high')
  assert.equal((await c.turn('')).effortStatus, 'skipped')
  const ms = await c.turn('default', NEON, 'fast')
  assert.deepEqual([ms.effortStatus, ms.speedStatus, ms.currentSpeedTier], ['unsupported', 'applied', 'fast'])
  assert.deepEqual(f.levels(), ['high'])
})

// ── C. From the RPC the page calls to the wire ───────────────────────────────────────────────────────────────────
async function workbench(f, { dataDir = join(f.root, 'data'), adapter = f.adapter(), emitEvent } = {}) {
  let core
  const forwarder = createRuntimeEventForwarder(() => core)
  const runtime = createSessionRuntime({ dataDir, adapters: new Map([['hermes', adapter]]), defaultAgent: 'hermes', log: quiet, emitPluginEvent: forwarder.emit })
  core = createCoreEngine({ dataDir, workspaceDir: join(f.root, 'ws'), runtime, registry, log: quiet, ...(emitEvent ? { emitEvent } : {}) })
  await core.startupRecovery
  const idle = async sessionId => {
    await waitUntil(() => !runtime.isRunning(sessionId), { timeoutMs: 15_000, intervalMs: 10, label: 'turn finished' })
    await forwarder.drain({ isIdle: () => !runtime.isRunning(sessionId) })
  }
  return {
    core, runtime, idle,
    topic: id => core.db.getTopic(id),
    pick: (topicId, effort, model = NEON) => core.dispatchRpc('set-topic-model', { topicId, source: 'catalog', harness: 'hermes-acp', model, provider: '', effort }),
    async say(topicId) {
      await core.dispatchRpc('send-topic-message', { topicId, content: 'hi' })
      await idle(core.db.getTopic(topicId).sessionId)
      return core.db.getTopic(topicId).modelState
    },
    async close() {
      await runtime.shutdown()
      await forwarder.drain()
      core.dispose()
      runtime.close()
      await adapter.dispose()
      assert.deepEqual(forwarder.failures, [])
    },
  }
}

const seedChief = (core, effort = '') => {
  const chief = core.db.listAgents().find(a => a.role === 'chief')
  core.db.saveAgent({ ...chief, harness: 'hermes-acp', modelConfigs: [{ id: 'cfg-main', harness: 'hermes-acp', authMode: 'native', model: NEON, effort }] })
}

test('推理档位 C1：话题里从首选的 max 切回默认，线路上发出 default，话题状态不留旧档位；内核重启后不弹回、不补发', async t => {
  const f = engine(t)
  let w = await workbench(f)
  let open = true
  f.defer(async () => { if (open) await w.close() })
  seedChief(w.core, 'max')
  const { id } = w.core.db.createTopic({ title: 'effort' })
  let ms = await w.say(id)
  assert.deepEqual([f.levels(), ms.currentEffort], [['max'], 'max'])

  const picked = await w.pick(id, '')
  assert.equal(picked.changed, true)
  assert.equal(w.topic(id).activeConfigId, `catalog:hermes-acp:${NEON}`)
  ms = await w.say(id)
  assert.deepEqual(f.levels(), ['max', 'default'])
  assert.deepEqual([ms.requestedEffort, ms.currentEffort, ms.effortStatus, ms.pendingSelection], ['', 'default', 'applied', undefined])
  ms = await w.say(id)
  assert.deepEqual([f.levels(), ms.currentEffort], [['max', 'default'], 'default'])

  open = false
  await w.close()
  w = await workbench(f)
  open = true
  assert.equal(w.topic(id).activeConfigId, `catalog:hermes-acp:${NEON}`)
  ms = await w.say(id)
  assert.deepEqual([f.levels(), ms.requestedEffort, ms.currentEffort], [['max', 'default'], '', 'default'])
})

const binary = findChromium()
const CATALOG = {
  harnesses: [{ id: 'hermes-acp', name: 'Hermes', status: { state: 'available', installed: true } }],
  models: [hermes('acme:lab/neon', { provider: 'acme', isDefault: true }), hermes('custom:demo:lab/xenon', { provider: 'custom:demo' })],
}

function pageSetup(catalog) {
  const error = message => { (window.__pageErrors ||= []).push(String(message)) }
  window.addEventListener('error', e => error(e.message))
  window.addEventListener('unhandledrejection', e => error(e.reason))
  const report = console.error
  console.error = (...args) => { error(args[0]); report(...args) }
  localStorage.setItem('infinite-code:welcome-seen', '1')
  sessionStorage.setItem('infinite-code:welcome-seen', '1')
  localStorage.setItem('infinite-code:locale', 'zh')
  const original = window.fetch
  window.fetch = async (url, init) => {
    if (String(url).endsWith('/api/rpc/set-topic-model')) {
      (window.__switches ||= []).push(JSON.parse(init.body).input)
      if (window.__failSwitch) return Response.json({ ok: false, error: '切档失败' }, { status: 409 })
    }
    if (/\/api\/rpc\/(get-model-catalog|refresh-harnesses)/.test(String(url))) {
      if (JSON.parse(init.body).input?.refresh) window.__refreshes = (window.__refreshes || 0) + 1
      return new Response(JSON.stringify({ ok: true, result: catalog }), { headers: { 'content-type': 'application/json' } })
    }
    const response = await original(url, init)
    if (/\/api\/rpc\/save-agent/.test(String(url)) && response.ok) window.__saved = (window.__saved || 0) + 1
    // The palette checks the installed engines on the board as well as the model catalog.
    if (/\/api\/rpc\//.test(String(url)) && response.ok) {
      const body = await response.json()
      for (const snapshot of [body.result, body.result?.state]) {
        if (snapshot?.harnesses) snapshot.harnesses = catalog.harnesses
      }
      return Response.json(body)
    }
    return response
  }
}

/** One topic open in a real page, its lead on the fake engine at `max`. Every launch is registered through renderTest here. */
function pageTest(name, models, body, prepare) {
  renderTest(name, { skip: !binary && '未找到 Chromium 或 Chrome', timeout: 110000 }, async (signal, t) => {
    const root = makeTempRoot('ic-k486-effort-page-')
    const f = engine(t)
    let w, web, browser, page
    const unwatch = killOnAbort(signal, () => [browser?.proc])
    try {
      w = await workbench(f, { emitEvent(type, data) { web?.broadcast({ type, data }) } })
      w.core.db.updateSettings({ onboardingCompleted: true })
      seedChief(w.core, 'max')
      prepare?.(w.core.db)
      const { id } = w.core.db.createTopic({ title: '思考深度', autopilot: false })
      web = createStandaloneServer({ core: w.core, runtime: w.runtime, log: quiet })
      const { port } = await web.listen(0)
      browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
      page = await openPage(browser.debugPort)
      const { send, evaluate } = page
      await send('Page.enable')
      await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageSetup})(${JSON.stringify({ ...CATALOG, models })})` })
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })
      await send('Page.navigate', { url: `http://127.0.0.1:${port}/?topic=${id}&theme=light` })
      const at = testid => `document.querySelector('[data-testid="${testid}"]')`
      const until = (expr, what) => waitFor(() => evaluate(`Boolean(${expr})`), what)
      const click = expr => evaluate(`${expr}.click()`)
      const pill = value => until(`${at('composer-effort-btn')}?.textContent.trim() === '${value}' && !${at('composer-effort-btn')}.disabled`, `level ${value} shown`)
      const menu = async () => {
        await click(at('composer-effort-btn'))
        await until(`${at('composer-effort-menu')}?.dataset.presence === 'open'`, 'effort menu')
        await waitCssSettled(evaluate, '#composer-effort-slider')
        return evaluate(`(() => {
          const slider = ${at('composer-effort-slider')}
          return [...slider.querySelectorAll('[data-level]')].map(b => [b.dataset.level || 'default', b.dataset.level === slider.dataset.value])
        })()`)
      }
      const pickLevel = async value => {
        const dot = `#composer-effort-slider [data-level="${value === 'default' ? '' : value}"]`
        const r = await evaluate(`document.querySelector('${dot}').getBoundingClientRect().toJSON()`)
        for (const type of ['mousePressed', 'mouseReleased']) {
          await send('Input.dispatchMouseEvent', { type, button: 'left', clickCount: 1, x: r.x + r.width / 2, y: r.y + r.height / 2 })
        }
        await escape()
        await until(`!${at('composer-effort-menu')}`, 'effort slider collapsed')
      }
      const post = async (text, turns) => {
        await evaluate(`${at('chat-composer-input')}.focus()`)
        await send('Input.insertText', { text })
        await until(`${at('btn-send-chat')} && !${at('btn-send-chat')}.disabled`, 'can send')
        await click(at('btn-send-chat'))
        await waitFor(() => f.count('session/prompt') === turns, `turn ${turns}`)
      }
      const say = async (text, turns) => {
        await post(text, turns)
        await w.idle(w.topic(id).sessionId)
      }
      const agentForm = async () => {
        await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"Agent 团队\"]').click()")
        const chief = w.core.db.listAgents().find(a => a.role === 'chief').id
        await until(at(`agent-list-item-${chief}`), 'agent list')
        await click(at(`agent-list-item-${chief}`))
        await until(`document.querySelector('#agent-effort-0') && ${at('agent-model-combobox-0-input')}?.textContent === '${NEON}'`, 'agent form')
      }
      const dialog = index => {
        const field = `agent-model-combobox-${index}`
        const input = at(`${field}-input`)
        const modal = `${field}-dialog`
        const search = at(`${modal}-search`)
        const options = `[...document.querySelectorAll('[data-testid="${modal}-option"]')]`
        return {
          input,
          async open() {
            await evaluate(`(() => { const el = ${input}; el.scrollIntoView({ block: 'center' }); el.focus(); el.click() })()`)
            await until(`${at(modal)}?.dataset.presence === 'open' && document.activeElement === ${search}`, 'model dialog')
          },
          async type(text) {
            await evaluate(`(${search}.focus(), ${search}.select())`)
            await send('Input.insertText', { text })
          },
          option: model => `${options}.find(b => b.dataset.model === '${model}')`,
          rows: () => evaluate(`${options}.map(b => [b.dataset.model, b.getAttribute('aria-selected') === 'true'])`),
          shut: () => until(`!${at(modal)}`, 'dialog closed'),
        }
      }
      const escape = () => send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await body({ w, f, id, send, evaluate, at, until, click, pill, menu, pickLevel, post, say, agentForm, dialog, escape })
      assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
      await web?.close()
      await w?.close()
      removeTempRoot(root)
    }
  })
}

/** Page-side: the model id a picker row stands for is the first part of its tooltip. */
const PICKED = `[...document.querySelectorAll('[data-testid="model-picker-option"]')].map(b => ({ model: b.title.split(' · ')[0], sub: b.querySelector('.ic-model-option-sub').textContent, on: b.getAttribute('aria-selected') === 'true' }))`

pageTest('推理档位 C2 真实页面：首选的档位在输入框滑块与 Agent 表单里都能看到、全部档位可选；切回默认后引擎依次收到 max、default；选择器勾选与胶囊一致', CATALOG.models, async ({ w, f, id, evaluate, at, until, pill, menu, pickLevel, say, agentForm, dialog, escape }) => {
  await pill('max')
  assert.deepEqual(await menu(), [['default', false], ...LEVELS.map(l => [l, l === 'max'])], 'every level Hermes takes')
  assert.ok(await evaluate(`${at('composer-effort-slider')}.offsetHeight >= 40`))
  await pickLevel('max')
  assert.deepEqual(await evaluate('window.__switches || []'), [])
  await say('第一轮', 1)
  assert.deepEqual(f.levels(), ['max'])

  assert.deepEqual((await menu()).filter(([, on]) => on), [['max', true]])
  await pickLevel('default')
  await pill('default')
  await say('第二轮', 2)
  assert.deepEqual(f.levels(), ['max', 'default'])
  assert.equal(w.topic(id).modelState.currentEffort, 'default')
  await pill('default')

  await evaluate(`${at('topic-model-capsule')}.click()`)
  await until(`${at('model-picker')}?.dataset.presence === 'open'`, 'model picker')
  assert.deepEqual((await evaluate(PICKED)).filter(row => row.on).map(row => row.model), [NEON], 'the one checked row is the model of the capsule')
  assert.match(await evaluate(`${at('topic-model-capsule')}.innerText`), /neon/i)
  await escape()
  await until(`!${at('model-picker')}`, 'picker closed')

  // The agent form reads its levels through the same lookup; a model typed by hand keeps a level every Hermes model takes.
  await agentForm()
  const level = "document.querySelector('#agent-effort-0')"
  const form = () => evaluate(`(() => { const s = ${level}; return [s.dataset.value, [...s.querySelectorAll('[data-level]')].map(o => o.dataset.level)] })()`)
  assert.deepEqual(await form(), ['max', ['', ...LEVELS]])
  const field = dialog(0)
  await field.open()
  await field.type('custom:acme')
  await until(`${field.option(NEON)}?.getAttribute('aria-selected') === 'true'`, 'the current model is found by the id in use')
  await field.type('deepseek:flash')
  await until(field.option('deepseek:flash'), 'typed id offered')
  await evaluate(`${field.option('deepseek:flash')}.click()`)
  await field.shut()
  await until(`${field.input}.textContent === 'deepseek:flash'`, 'typed id chosen')
  assert.deepEqual(await form(), ['max', ['', ...LEVELS]])
})

pageTest('推理档位 C3 真实页面：同一模型在选择器、Agent 表单、⌘K 里都只有一行；行上的档位跟着切换与「下一轮」走；选回当前行不改配置', [PLAIN, OWN, XENON],
  async ({ w, f, id, send, evaluate, at, until, click, pill, menu, pickLevel, post, agentForm, dialog, escape }) => {
    const PICK = 'model-picker'
    /** [id, second line, on] of every row that shows the model, in either spelling. */
    const rows = async () => (await evaluate(PICKED)).filter(row => row.model.endsWith('acme:lab/neon')).map(row => [row.model, row.sub, row.on])
    const row = model => `[...document.querySelectorAll('[data-testid="${PICK}-option"]')].find(b => b.title.split(' · ')[0] === '${model}')`
    const open = async () => {
      await click(at('topic-model-capsule'))
      await until(`${at(PICK)}?.dataset.presence === 'open'`, 'model picker')
    }
    const level = async value => {
      await menu()
      await pickLevel(value)
    }
    const shown = async expected => {
      await open()
      assert.deepEqual(await rows(), expected)
      await escape()
      await until(`!${at(PICK)}`, 'picker closed')
    }

    await pill('max')
    await shown([[NEON, 'max · 首选', true]])
    await level('default')
    await pill('default')
    await open()
    assert.deepEqual(await rows(), [[NEON, 'default · 首选', true]])
    assert.match(await evaluate(`${row(NEON)}.title`), /首选：max/, 'the level of the preset stays readable')

    // Another model in use: the row is the preset again, and a click goes back to it.
    await click(row(XENON.id))
    await until(`!${at(PICK)}`, 'switched')
    assert.equal(w.topic(id).activeConfigId, direct(XENON.id))
    await open()
    assert.deepEqual(await rows(), [[NEON, 'max · 首选', false]])
    await click(row(NEON))
    await until(`!${at(PICK)}`, 'switched back')
    assert.equal(w.topic(id).activeConfigId, 'cfg-main')
    await pill('max')

    // A level chosen during a run: capsule and row name the next one, and the row follows when the turn ends.
    const gate = createFileGate(f.root, 'prompt')
    writeFileSync(join(f.root, 'hold'), '')
    try {
      await post('运行中', 1)
      await gate.waitReady()
      await level('low')
      await until(`${at('topic-model-next')}?.textContent.includes('low')`, 'the capsule names the next turn')
      await shown([[NEON, 'max · 首选 → low', true]])
    } finally {
      gate.release()
    }
    await w.idle(w.topic(id).sessionId)
    await until(`!${at('topic-model-next')}`, 'the turn ended')
    await pill('low')
    await shown([[NEON, 'low · 首选', true]])
    await level('max') // the preset's own level: the kernel is back on the preset
    await pill('max')
    assert.equal(w.topic(id).activeConfigId, 'cfg-main')

    // ⌘K offers the preset only; the agent form has one row and counts models, not catalog rows.
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75, modifiers: 4 })
    await until(at('command-palette-input'), 'palette')
    await evaluate(`${at('command-palette-input')}.focus()`)
    await send('Input.insertText', { text: 'neon' })
    await until("[...document.querySelectorAll('.ic-cmd-item')].some(b => /neon/i.test(b.innerText))", 'palette results')
    assert.equal(await evaluate("[...document.querySelectorAll('.ic-cmd-item')].filter(b => /neon/i.test(b.innerText)).length"), 1)
    await escape()
    await until(`!${at('command-palette')}`, 'palette closed')
    const chief = w.core.db.listAgents().find(a => a.role === 'chief')
    const split = { id: 'cfg-split', harness: 'hermes-acp', authMode: 'native', label: '实验线路', provider: 'custom:acme', model: 'lab/neon', effort: 'low' }
    await w.core.dispatchRpc('save-agent', { ...chief, modelConfigs: [...chief.modelConfigs, split] })
    assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
    await evaluate('window.__before = true')
    await send('Page.reload')
    await until(`!window.__before && ${at('composer-effort-btn')}`, 'reloaded')
    await agentForm()
    const first = dialog(0)
    assert.equal(await evaluate(`${first.input}.closest('.ic-field').querySelector('.ic-label').textContent`),
      zh['agents.model'] + zh['agents.discovered'].replace('{count}', '2'))
    await first.open()
    assert.deepEqual(await first.rows(), [['', false], [NEON, true], [XENON.id, false]])
    await escape()
    await first.shut()

    // A provider kept in its own field: the row of that model is the current one, and choosing it changes nothing.
    const second = dialog(1)
    await until(`${second.input}?.textContent === 'lab/neon'`, 'second route')
    await second.open()
    assert.deepEqual(await second.rows(), [['', false], ['lab/neon', true], [XENON.id, false]], 'no second row under the full id')
    await click(second.option('lab/neon'))
    await second.shut()
    assert.equal(await evaluate(`Boolean(${at('btn-reset-agent')})`), false, 'the form is still clean')
    await click(at('btn-save-agent'))
    await waitFor(() => evaluate("window.__saved || 0"), 'saved')
    const kept = w.core.db.listAgents().find(a => a.id === chief.id).modelConfigs[1]
    assert.deepEqual([kept.provider, kept.model, kept.effort, kept.label], ['custom:acme', 'lab/neon', 'low', '实验线路'])
  })

async function assertFramedSlider(evaluate, slider) {
  const frame = await evaluate(`(() => {
    const el = ${slider}, style = getComputedStyle(el)
    const box = el.getBoundingClientRect(), canvas = el.querySelector('canvas').getBoundingClientRect()
    const dots = Array.from(el.querySelectorAll('[data-level]'), dot => dot.getBoundingClientRect())
    return {
      border: [style.borderLeftStyle, style.borderLeftWidth], fill: style.backgroundColor,
      height: box.height, inset: [canvas.left - box.left, canvas.top - box.top, box.right - canvas.right, box.bottom - canvas.bottom],
      ends: [dots[0].x + dots[0].width / 2 - box.left, box.right - dots.at(-1).x - dots.at(-1).width / 2],
    }
  })()`)
  assert.deepEqual(frame.border, ['solid', '1px'])
  assert.notEqual(frame.fill, 'rgba(0, 0, 0, 0)')
  assert.equal(frame.height, 40)
  assert.deepEqual(frame.inset, [1, 1, 1, 1])
  assert.ok(frame.ends.every(x => x >= 19 && x <= 21), '球在两端与边框都有留白')
}

pageTest('聊天框滑块：框内展开，跨多档只预览，松手仅提交一次，键盘到顶、失败回退、Esc 收起，保留 Agent 预设', CATALOG.models,
  async ({ w, id, send, evaluate, at, until, pill, menu, escape }) => {
    await pill('max')
    await menu()
    const s = at('composer-effort-slider')
    const button = at('composer-effort-btn')
    await assertFramedSlider(evaluate, s)
    assert.deepEqual(await evaluate(`[${button}.getAttribute('aria-controls'), ${button}.ariaExpanded,
      ${s}.closest('#composer-effort-menu').role, ${s}.closest('.ic-composer-box') === ${at('chat-composer-box')}, ${s} === document.activeElement,
      ${s}.role, ${s}.ariaValueNow, ${s}.ariaValueText, !!document.querySelector('.ic-effort-dust')]`),
    ['composer-effort-menu', 'true', 'group', true, true, 'slider', '5', 'max', false])
    const mouse = async (type, value) => {
      const r = await evaluate(`${s}.querySelector('[data-level="${value}"]').getBoundingClientRect().toJSON()`)
      await send('Input.dispatchMouseEvent', {
        type, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, x: r.x + r.width / 2, y: r.y + r.height / 2, clickCount: 1,
      })
    }
    await mouse('mousePressed', 'high')
    await mouse('mouseMoved', 'medium')
    await mouse('mouseMoved', 'low')
    await until(`${s}.dataset.value === 'low'`, '预览中')
    assert.deepEqual(await evaluate(`[${button}.textContent, window.__switches || []]`), ['max', []])
    await mouse('mouseReleased', 'low')
    await pill('low')
    assert.deepEqual(await evaluate('window.__switches.map(r => [r.topicId, r.model, r.effort])'), [[id, NEON, 'low']])
    assert.equal(w.core.db.listAgents().find(a => a.role === 'chief').modelConfigs[0].effort, 'max')
    const key = key => send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key })
    await evaluate('window.__failSwitch = true')
    await key('ArrowUp')
    await until(`window.__switches.length === 2 && ${s}.ariaDisabled === 'false' && ${s}.ariaValueText === 'low'`, '请求失败恢复原档')
    assert.equal(await evaluate(`${button}.textContent`), 'low')
    await evaluate('window.__failSwitch = false')
    await key('End')
    await until("document.querySelector('.ic-effort-dust')", '最高档可见爆散')
    await pill('max')
    assert.deepEqual(await evaluate('window.__switches.map(r => r.effort)'), ['low', 'medium', 'max'])
    await escape()
    await until(`!${s} && !document.querySelector('.ic-effort-dust') && document.activeElement === ${button}`, '收起清理并返回焦点')
  })

pageTest('聊天框滑块：手机暗色触屏取消不提交，减少动态效果下触屏到顶，点外部关闭', CATALOG.models,
  async ({ send, evaluate, at, until, click, pill, menu }) => {
    await pill('max')
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await evaluate("document.documentElement.dataset.theme = 'dark'")
    await until(at('composer-options'), '手机输入框')
    await click(at('composer-options'))
    await until(`${at('composer-effort-btn')}.offsetHeight > 0`, '展开选项')
    await menu()
    const s = at('composer-effort-slider')
    const r = await evaluate(`${s}.getBoundingClientRect().toJSON()`)
    assert.ok(r.left >= 0 && r.right <= 390 && r.top >= 0 && r.height >= 40)
    const touch = (type, x) => send('Input.dispatchTouchEvent', { type, touchPoints: x ? [{ x, y: r.top + r.height / 2 }] : [] })
    await touch('touchStart', r.left + 4)
    await until(`${s}.ariaValueNow === '0'`, '预览默认')
    await touch('touchCancel')
    await until(`${s}.ariaValueText === 'max'`, '取消恢复')
    assert.deepEqual(await evaluate('window.__switches || []'), [])
    await touch('touchStart', r.left + 4)
    await touch('touchEnd')
    await pill('default')
    await touch('touchStart', r.left + 4)
    await touch('touchMove', r.right - 4)
    await touch('touchEnd')
    await pill('max')
    await settleFrames(evaluate)
    assert.deepEqual(await evaluate(`[window.__switches.map(r => r.effort), ${s}.ariaValueText,
      !!document.querySelector('.ic-effort-dust'), ${s}.querySelector('canvas').style.opacity]`), [['', 'max'], 'max', false, '1'])
    await touch('touchStart', 4)
    await touch('touchEnd')
    await until(`!${s}`, '点击浮层外关闭')
  })

pageTest('聊天框滑块：未上报档位时保留原值，只有显式恢复默认才清空话题档位', [{ ...OWN, reasoningEfforts: [] }],
  async ({ w, evaluate, at, until, click, pill, menu }) => {
    await pill('max')
    await menu()
    const panel = at('composer-effort-menu')
    const slider = at('composer-effort-slider')
    await until(`${panel}.innerText.includes('${zh['agents.resetEffort']}')`, '未列出档位提示')
    assert.deepEqual(await evaluate(`[${slider}.ariaValueMax, ${slider}.ariaDisabled,
      ${panel}.innerText.includes('${zh['models.effortUnreported']}'), ${panel}.innerText.includes('max'),
      ${panel}.querySelectorAll('[data-level]').length, window.__switches || []]`), ['0', 'true', true, true, 1, []])
    await click(`${panel}.querySelector('button')`)
    await pill('default')
    await until(`!${panel}.querySelector('button')`, '话题恢复默认')
    assert.deepEqual(await evaluate('window.__switches.map(r => r.effort)'), [''])
    assert.equal(w.core.db.listAgents().find(a => a.role === 'chief').modelConfigs[0].effort, 'max')
  })

pageTest('推理档位 C4 真实页面：从旧短写隐藏键恢复，重新隐藏只写完整键，Agent 当前行仍带标记', CATALOG.models,
  async ({ send, evaluate, at, until, click, pill, agentForm, dialog, escape }) => {
    await pill('max')
    const key = model => modelVisibilityKey('hermes-acp', model)
    const stored = () => evaluate(`JSON.parse(localStorage.getItem('${HIDDEN_MODELS_KEY}') || '[]')`)
    await evaluate(`localStorage.setItem('${HIDDEN_MODELS_KEY}', JSON.stringify(['${key(PLAIN.id)}'])); window.__before = true`)
    await send('Page.reload')
    await until(`!window.__before && ${at('composer-effort-btn')}`, 'reloaded')
    await click(at('topic-model-capsule'))
    const current = suffix => `document.querySelector('[data-testid="${suffix}-option"][aria-selected=true] [data-testid="${suffix}-hidden-badge"]')`
    await until(current('model-picker'), 'hidden preset is marked')
    await click(at('model-picker-manage'))
    const row = `document.querySelector('[data-testid=model-picker-visibility][data-model="${NEON}"]')`
    await until(`${row}?.getAttribute('aria-checked') === 'false'`, 'one hidden model')
    await click(at('model-picker-show-listed'))
    await until(`${row}?.getAttribute('aria-checked') === 'true'`, 'legacy spelling restored')
    assert.deepEqual(await stored(), [])
    await click(row)
    await until(`${row}?.getAttribute('aria-checked') === 'false'`, 'hidden again')
    assert.deepEqual(await stored(), [key(NEON)])
    await click(at('model-picker-manage'))
    await until(current('model-picker'), 'hidden preset still marked')
    await escape()
    await until(`!${at('model-picker')}`, 'picker closed')
    await agentForm()
    const first = dialog(0)
    await first.open()
    await until(current('agent-model-combobox-0-dialog'), 'short catalog spelling stays marked in the agent form')
    assert.deepEqual(await first.rows(), [['', false], [NEON, true], [XENON.id, false]])
  })
// Advance the actual paint callbacks synchronously. The rest of the page keeps its own clock.
function burstFrames(travel) {
  const slider = document.getElementById('agent-effort-0')
  const weave = slider.querySelector('canvas')
  const raf = window.requestAnimationFrame
  const frames = new Map()
  let now = 0, count = 0
  function key(key) { slider.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })) }
  function frame(t) {
    now = t
    const pending = [...frames.values()]
    frames.clear()
    for (const fn of pending) fn(t)
    const dust = document.querySelector('.ic-effort-dust')
    return [Number(weave.style.opacity), Boolean(dust), frames.size]
  }
  try {
    window.requestAnimationFrame = fn => { frames.set(++count, fn); return count }
    performance.now = () => now
    key('Home')
    frame(travel)
    key('End')
    const at = ms => frame(2 * travel + ms)
    const start = at(0)
    const dust = document.querySelector('.ic-effort-dust')
    const overlay = [dust.width, dust.height, getComputedStyle(dust).pointerEvents, dust.parentElement === document.body]
    const times = [start, ...[300, 750, 960, 1030, 1130, 1350].map(at)]
    key('ArrowLeft')
    key('End')
    at(1550)
    const second = document.querySelector('.ic-effort-dust')
    for (let i = 0; i < 10; i++) { key('Home'); key('End') }
    const interrupted = at(1551)
    const clouds = document.querySelectorAll('.ic-effort-dust').length
    key('ArrowLeft')
    return { times, overlay, different: second !== dust, interrupted, clouds, end: at(1700) }
  } finally {
    window.requestAnimationFrame = raf
    delete performance.now
  }
}

pageTest('推理滑块：大总管历史最高档静止，真实键盘和拖动、爆散回收、改档中断、切模型去掉不支持的档位',
  [OWN, { ...XENON, reasoningEfforts: ['none', 'low'] }],
  async ({ w, send, evaluate, at, click, until, pill, agentForm, dialog }) => {
    await pill('max')
    await agentForm()
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 850, deviceScaleFactor: 2, mobile: false })
    const s = at('agent-effort-slider-0')
    await until(`${s}?.dataset.value === 'max'`, '最大档就绪')
    await evaluate(`${s}.scrollIntoView({ block: 'center', behavior: 'instant' }); ${s}.focus()`)
    await waitCssSettled(evaluate, '#agent-effort-0')
    const box = () => evaluate(`${s}.getBoundingClientRect().toJSON()`)
    const rect = await box()
    assert.ok(rect.height >= 32 && rect.width > 100)
    await assertFramedSlider(evaluate, s)
    assert.equal(rect.top, await evaluate(`${at('agent-model-combobox-0-input')}.getBoundingClientRect().top`))
    assert.deepEqual(await evaluate(`(() => {
      const el = ${s}
      return [el.id, el.role, el.tabIndex, el.ariaValueMin, el.ariaValueMax, el.ariaValueNow, el.ariaValueText,
        document.getElementById(el.getAttribute('aria-labelledby')).textContent, getComputedStyle(el).touchAction,
        document.querySelectorAll('.ic-effort-dust').length]
    })()`), ['agent-effort-0', 'slider', 0, '0', '5', '5', 'max', zh['agents.reasoningEffort'], 'none', 0])
    const film = await evaluate(`(${burstFrames})(${TRAVEL_MS})`)
    assert.deepEqual(film.overlay, [2560, 1700, 'none', true])
    assert.deepEqual(film.times.map(([opacity, dust, pending]) => [Math.round(100 * opacity), dust, pending]), [
      [0, true, 1], [0, true, 1], [0, true, 1], [9, true, 1], [50, true, 1], [100, true, 1], [100, false, 0],
    ])
    assert.ok(film.different && film.clouds === 1 && film.interrupted[2] === 1)
    assert.deepEqual(film.end, [1, false, 0])
    await until(`${s}.dataset.value === 'high'`, '中止后稳定在高档')
    assert.deepEqual(await box(), rect)
    for (const [key, value] of [['Home', ''], ['ArrowRight', 'none'], ['ArrowUp', 'low'], ['ArrowDown', 'none'], ['ArrowLeft', '']]) {
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: key })
      assert.equal(await evaluate(`${s}.dataset.value`), value)
    }
    const mouse = (type, x, dy = 0) => send('Input.dispatchMouseEvent', { type, x, y: rect.y + rect.height / 2 + dy, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 })
    const point = await evaluate(`${s}.querySelector('[data-level="medium"]').getBoundingClientRect().x`)
    await mouse('mousePressed', point)
    await mouse('mouseReleased', point)
    assert.equal(await evaluate(`${s}.dataset.value`), 'medium')
    await mouse('mousePressed', rect.x + 2)
    await mouse('mouseMoved', rect.right + 12, 44)
    await mouse('mouseReleased', rect.right + 12, 44)
    await until(`${s}.dataset.value === 'max'`, '拖到轨道外仍有捕获')
    const field = dialog(0)
    await field.open()
    await click(field.option(XENON.id))
    await field.shut()
    await until(`${s}.ariaValueMax === '2'`, '模型的真实档位')
    assert.deepEqual(await evaluate(`[${s}.dataset.value, ${s}.ariaValueText, !!document.querySelector('.ic-effort-dust')]`), ['', 'default', false])
    await click(at('btn-save-agent'))
    await until('window.__saved', '保存大总管默认档')
    assert.equal(w.core.db.listAgents().find(a => a.role === 'chief').modelConfigs[0].effort, '')
  })

pageTest('推理滑块：普通 Agent 主备路由独立，暗色触屏、减少动态效果、未列出值重置与单档刷新',
  [{ ...OWN, reasoningEfforts: ['off', 'max', 'ultra'] }, { ...XENON, reasoningEfforts: [] }],
  async ({ w, send, evaluate, at, until, click, pill }) => {
    await pill('max')
    await evaluate("document.querySelector('.ic-sb-foot [aria-label=\"Agent 团队\"]').click()")
    const row = at('agent-list-item-agent-builder')
    await until(row, '普通 Agent')
    await click(row)
    const s = at('agent-effort-slider-0'), backup = at('agent-effort-slider-1'), single = at('agent-effort-slider-2')
    await until(`${s}?.ariaValueMax === '3' && ${backup}?.ariaValueMax === '3' && ${single}?.ariaValueMax === '0'`, '主用与备用路由')
    await assertFramedSlider(evaluate, backup)
    await evaluate(`${backup}.focus()`)
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowRight', code: 'ArrowRight' })
    assert.deepEqual(await evaluate(`[${s}.dataset.value, ${backup}.dataset.value]`), ['off', 'max'])
    const hint = `${single}.parentElement`
    const text = await evaluate(`${hint}.innerText`)
    assert.ok(text.includes(zh['models.effortUnreported']) && text.includes('xhigh') && text.includes(zh['agents.resetEffort']))
    await click(`${hint}.querySelector('button')`)
    await until(`!${hint}.querySelector('button')`, '已恢复默认')
    const previous = await evaluate('window.__refreshes || 0')
    await evaluate(`${single}.focus()`)
    await until(`window.__refreshes > ${previous}`, '聚焦缺档线路刷新目录')
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true })
    await send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await evaluate("document.documentElement.dataset.theme = 'dark'")
    await until(`${s}?.offsetHeight >= 40 && innerWidth === 390`, '手机表单')
    await evaluate(`${s}.scrollIntoView({ block: 'center', behavior: 'instant' })`)
    await waitCssSettled(evaluate, '#agent-effort-0')
    const r = await evaluate(`${s}.getBoundingClientRect().toJSON()`)
    assert.ok(r.left >= 0 && r.right <= 390)
    for (const [type, x] of [['touchStart', r.left + 4], ['touchMove', r.right - 4], ['touchEnd']]) {
      await send('Input.dispatchTouchEvent', { type, touchPoints: x ? [{ x, y: r.y + r.height / 2 }] : [] })
    }
    await until(`${s}.dataset.value === 'ultra'`, '末档按引擎顺序')
    await settleFrames(evaluate)
    assert.deepEqual(await evaluate(`(() => {
      const ball = ${s}.querySelector('canvas')
      const pixels = ball.getContext('2d').getImageData(ball.width - 40, ball.height / 2 - 5, 10, 10).data
      return [${backup}.dataset.value, !!document.querySelector('.ic-effort-dust'), ball.style.opacity,
        pixels.every((v, i) => i % 4 !== 3 || v === 255), ${s}.parentElement.getAnimations({subtree:true}).length]
    })()`), ['max', false, '1', true, 0])
    await click(at('btn-save-agent'))
    await until('window.__saved', '保存普通 Agent')
    const saved = w.core.db.listAgents().find(a => a.id === 'agent-builder')
    assert.deepEqual(saved.modelConfigs.map(c => c.effort), ['ultra', 'max', ''])
  }, db => db.saveAgent({
    id: 'agent-builder', name: '织光', role: 'builder', harness: 'hermes-acp',
    modelConfigs: [NEON, NEON, XENON.id].map((model, i) => ({ id: 'cfg-' + i, harness: 'hermes-acp', model, effort: i === 2 ? 'xhigh' : 'off' })),
  }))
