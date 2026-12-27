import { t as translate, tZh } from './i18n/index.js'
// #68 Composer model picker: pure helpers (grouping, search, catalog direct selection, reasoning effort,
// current / pending marks, keyboard wrap). No DOM / React so `node --test` imports it directly.
import { EFFORT_ORDER, effortValue, modelEfforts } from '../../../src/shared/reasoning-effort.mjs'
import { HERMES_BUILTIN_PROVIDERS } from '../../../src/shared/hermes-providers.mjs'
import { formatEffortLabel, formatHarnessLabel } from './agent-avatar.js'
import { harnessState, isHarnessInstalled } from './harness-matrix.js'
import { modelProviderLabel } from './model-providers.js'
import { formatModelDisplayName } from './workbench-ui.js'

/** Index rule of the backend (failover.resolveActiveConfig): unknown / empty id → the first config. */
export function currentConfigIndex(configs, activeConfigId = '') {
  const list = Array.isArray(configs) ? configs : []
  const i = list.findIndex(c => c && c.id === activeConfigId)
  return i >= 0 ? i : 0
}

function configRoleLabel(index) {
  return index === 0 ? translate('models.primary') : translate('agents.fallback', { idx: index })
}

function stripHarnessSuffix(id) {
  return String(id || '').trim().replace(/-(?:acp|cli)$/, '')
}

/** `<engine>::<model id>`; `codex`, `codex-acp` and `codex-cli` are one engine. '' without a model. */
export function modelKey(harness, modelId) {
  const engine = stripHarnessSuffix(harness)
  const model = String(modelId || '').trim()
  return engine && model ? `${engine}::${model}` : ''
}

function findHarnessEntry(harnesses, harnessId) {
  const list = Array.isArray(harnesses) ? harnesses : []
  const base = stripHarnessSuffix(harnessId)
  return list.find(h => h && (h.id === harnessId || h.engine === harnessId || stripHarnessSuffix(h.id) === base)) || null
}

function parseDirectCatalogId(id, catalogModels = []) {
  const raw = String(id || '')
  if (!raw.startsWith('catalog:')) return null
  const rest = raw.slice('catalog:'.length)
  const sep = rest.indexOf(':')
  if (sep <= 0) return null
  const harness = rest.slice(0, sep)
  const tail = rest.slice(sep + 1)
  if (!tail) return null
  const lastColon = tail.lastIndexOf(':')
  // A colon may also be part of a provider/model ID. Prefer an exact match,
  // then a discovered suffix, then the legacy grammar for offline selections.
  if (lastColon > 0 && !catalogEntry(catalogModels, harness, tail)) {
    const model = tail.slice(0, lastColon)
    const effort = effortValue(tail.slice(lastColon + 1))
    const entry = catalogEntry(catalogModels, harness, model)
    if (EFFORT_ORDER.includes(effort) || modelEfforts(entry).includes(effort)) {
      return { id: raw, harness, model, effort }
    }
  }
  return { id: raw, harness, model: tail, effort: '' }
}

/**
 * Uninstalled harnesses shown as a dimmed footer hint inside the picker so users know why they are absent.
 */
export function catalogMissingHarnesses(harnesses = []) {
  return (Array.isArray(harnesses) ? harnesses : []).filter(h => h && !isHarnessInstalled(h))
}

/**
 * One group per engine, with the current model's group first. Within each group, current and pending
 * precede the remaining presets in config order and catalog models in discovery order.
 *
 * One row per model. A direct choice of a preset's model (another level, or the other spelling of a Hermes id) is shown
 * on the preset's row: role and place stay the preset's; id, level and marks are those of the choice, so a click sends
 * what the row says. The composer's level menu leads back to the preset's own level; if it does not offer that level,
 * the preset keeps its row. Presets are routes: two of one model keep a row each.
 * @returns {{harness:string, label:string, state:string, items:Array<object>}[]}
 */
export function buildModelPickerGroups({
  agent = null,
  activeConfigId = '',
  pendingConfigId = '',
  harnesses = [],
  catalogModels = [],
  query = '',
} = {}) {
  const configs = Array.isArray(agent?.modelConfigs) ? agent.modelConfigs.filter(c => c && c.id) : []
  const discovered = Array.isArray(catalogModels) ? catalogModels : []

  const activeIsCatalog = String(activeConfigId || '').startsWith('catalog:')
  const pendingIsCatalog = String(pendingConfigId || '').startsWith('catalog:')
  const activeDirect = activeIsCatalog ? parseDirectCatalogId(activeConfigId, discovered) : null
  const pendingDirect = pendingIsCatalog ? parseDirectCatalogId(pendingConfigId, discovered) : null

  const curIndex = activeIsCatalog ? -1 : currentConfigIndex(configs, activeConfigId)
  const curHarness = activeDirect?.harness || configs[curIndex]?.harness || ''
  const q = String(query || '').trim().toLowerCase()
  const tokens = q ? q.split(/\s+/).filter(Boolean) : []
  const matchesQuery = parts => {
    if (!tokens.length) return true
    const hay = parts.filter(Boolean).join(' ').toLowerCase()
    return tokens.every(w => hay.includes(w))
  }

  const groups = new Map()
  const ensureGroup = harnessId => {
    if (!groups.has(harnessId)) {
      const entry = findHarnessEntry(harnesses, harnessId)
      const st = entry?.status ? harnessState(entry) : 'unknown'
      groups.set(harnessId, {
        harness: harnessId,
        label: formatHarnessLabel(harnessId, harnesses),
        state: st,
        items: [],
      })
    }
    return groups.get(harnessId)
  }

  const identity = modelIdentity(discovered)
  const { keyOf, spellings } = identity
  const presetIds = configs.map(c => configIds(c, discovered))
  const presetKeys = configs.map((c, i) => presetIds[i].map(id => keyOf(c.harness, id)))
  const activeKey = activeDirect ? keyOf(activeDirect.harness, activeDirect.model) : ''
  const pendingKey = pendingDirect ? keyOf(pendingDirect.harness, pendingDirect.model) : ''
  // The preset row that shows a direct choice, -1 for none. Of several: the row in use, the one with that level, the first.
  const presetOf = (direct, key, inUse = -1) => {
    const rows = configs.flatMap((c, i) => (presetKeys[i].includes(key) ? [i] : []))
    if (rows.includes(inUse)) return inUse
    const offered = ['', 'default', ...modelEfforts(effortEntry(discovered, direct.harness, direct))]
    const level = i => effortValue(configs[i].effort)
    return rows.find(i => level(i) === direct.effort) ?? rows.find(i => offered.includes(level(i))) ?? -1
  }
  const currentRow = activeDirect ? presetOf(activeDirect, activeKey) : curIndex
  const pendingRow = pendingDirect ? presetOf(pendingDirect, pendingKey, currentRow) : configs.findIndex(c => c.id === pendingConfigId)

  configs.forEach((c, index) => {
    const harnessLabel = formatHarnessLabel(c.harness, harnesses)
    const short = formatModelDisplayName(c.model) || translate('agents.defaultModel', { value: harnessLabel })
    const isCurrent = index === currentRow
    const isNext = index === pendingRow
    const direct = isCurrent ? activeDirect : isNext ? pendingDirect : null
    const id = direct?.id || c.id
    const fullModel = direct?.model || c.model || ''
    const effort = direct ? direct.effort : c.effort || ''
    const effortLabel = formatEffortLabel(effort)
    const role = configRoleLabel(index)
    const meta = modelEntry(discovered, c.harness, c)
    const ids = spellings(c.harness, presetIds[index][0])
    // Sent back with a direct choice, so only the preset itself or the row of that very id may name the provider.
    const provider = direct
      ? (fullModel === c.model && c.provider) || catalogEntry(discovered, c.harness, fullModel)?.provider || ''
      : c.provider || meta?.provider || ''
    const providerLabel = modelProviderLabel({ model: fullModel, provider }, findHarnessEntry(harnesses, c.harness)?.vendor || harnessLabel)
    if (!matchesQuery([...ids, c.model, fullModel, short, c.label, c.harness, harnessLabel, c.effort, effortLabel, role, provider, providerLabel])) return
    ensureGroup(c.harness).items.push({
      id,
      source: direct ? 'catalog' : 'preset',
      index,
      role,
      short,
      fullModel,
      spellings: ids,
      label: c.label || '',
      provider,
      providerLabel,
      contextWindow: meta?.contextWindow ?? identity.windowOf(c.harness, ids[0]),
      reasoningEfforts: Array.isArray(meta?.reasoningEfforts) ? meta.reasoningEfforts : [],
      effort,
      effortLabel,
      configuredEffortLabel: effortLabel === formatEffortLabel(c.effort) ? '' : formatEffortLabel(c.effort),
      harness: c.harness,
      pendingEffortLabel: isCurrent && isNext && pendingConfigId !== id ? formatEffortLabel((pendingDirect || c).effort) : '',
      isCurrent,
      isPending: isNext && !isCurrent,
      otherEngine: Boolean(curHarness) && c.harness !== curHarness,
    })
  })

  // A direct choice the catalog misses (left out by the last scan) keeps a row, so the check mark and the next-turn mark
  // agree with the capsule.
  const chosen = [activeDirect, pendingDirect].filter(Boolean).map(direct => ({ id: direct.model, harness: direct.harness }))
  const listed = [...uniqueModels(discovered, identity), ...chosen]
  if (listed.length > 0) {
    const seen = new Set(presetKeys.flat())
    if (currentRow < 0) seen.delete(activeKey)
    if (pendingRow < 0) seen.delete(pendingKey)
    for (const m of listed) {
      if (!m || typeof m !== 'object') continue
      const mid = rowId(m)
      if (!mid) continue
      const matchedHarness = findHarnessEntry(harnesses, m.harness || m.engine || '')
      if (matchedHarness && !isHarnessInstalled(matchedHarness)) continue
      const harnessId = matchedHarness?.id || String(m.harness || m.engine || '').trim()
      if (!harnessId) continue
      const key = keyOf(harnessId, mid)
      if (seen.has(key)) continue
      seen.add(key)
      const isCurrentCatalog = currentRow < 0 && key === activeKey
      const pendingHere = pendingRow < 0 && key === pendingKey
      const isPendingCatalog = pendingHere && !isCurrentCatalog
      // A choice keeps the id it was made with, whichever spelling the catalog lists.
      const direct = isCurrentCatalog ? activeDirect : isPendingCatalog ? pendingDirect : null
      const fullModel = direct?.model || mid
      const provider = (fullModel === mid ? m : catalogEntry(discovered, harnessId, fullModel))?.provider || ''

      const harnessLabel = formatHarnessLabel(harnessId, harnesses)
      const parsedShort = formatModelDisplayName(mid) || m.name || mid
      const friendlyName = m.isDefault && m.name === tZh('models.defaultDiscovered', { id: mid })
        ? translate('models.defaultDiscovered', { id: mid })
        : String(m.name || '').trim()
      const short = (mid.startsWith('[') && friendlyName && friendlyName !== mid)
        ? friendlyName
        : (friendlyName && friendlyName.toLowerCase() === parsedShort.toLowerCase() ? friendlyName : parsedShort)
      const displayName = friendlyName && friendlyName !== mid && friendlyName.toLowerCase() !== short.toLowerCase() ? friendlyName : ''
      const chosenEffort = direct?.effort || ''
      const effortLabel = formatEffortLabel(chosenEffort)
      const role = direct ? translate('models.catalog') : (m.provider && m.provider !== stripHarnessSuffix(harnessId) ? m.provider : translate('models.allModels'))
      const providerLabel = modelProviderLabel({ model: mid, provider: m.provider }, matchedHarness?.vendor || harnessLabel)
      const ids = spellings(harnessId, mid)
      if (!matchesQuery([...ids, fullModel, mid, short, displayName, m.description, m.provider, providerLabel, harnessId, harnessLabel, chosenEffort, effortLabel, role])) continue

      ensureGroup(harnessId).items.push({
        id: chosenEffort ? `catalog:${harnessId}:${fullModel}:${chosenEffort}` : `catalog:${harnessId}:${fullModel}`,
        source: 'catalog',
        index: -1,
        role,
        short,
        fullModel,
        spellings: ids,
        displayName,
        label: m.description || displayName || '',
        provider,
        providerLabel,
        contextWindow: m.contextWindow ?? identity.windowOf(harnessId, mid),
        reasoningEfforts: Array.isArray(m.reasoningEfforts) ? m.reasoningEfforts : [],
        effort: chosenEffort,
        effortLabel,
        harness: harnessId,
        pendingEffortLabel: pendingHere && isCurrentCatalog && pendingConfigId !== activeConfigId ? formatEffortLabel(pendingDirect.effort) : '',
        isCurrent: isCurrentCatalog,
        isPending: isPendingCatalog,
        otherEngine: Boolean(curHarness) && harnessId !== curHarness,
      })
    }
  }

  // Stable sorts preserve the original order of ties. Only a visible current item promotes its group.
  const ordered = [...groups.values()]
  const priority = item => item.isCurrent ? 0 : item.isPending ? 1 : 2
  for (const { items } of ordered) items.sort((a, b) => priority(a) - priority(b))
  return ordered.sort((a, b) => Number(b.items[0].isCurrent) - Number(a.items[0].isCurrent))
}

export function flattenPickerItems(groups) {
  return (Array.isArray(groups) ? groups : []).flatMap(g => g.items)
}

/** Arrow-key move inside the option list, wrapping at both ends; -1 (search box) steps into the list. */
export function movePickerIndex(current, delta, count) {
  const n = Number(count) || 0
  if (n <= 0) return -1
  if (current < 0) return delta > 0 ? 0 : n - 1
  return (((current + delta) % n) + n) % n
}

const rowId = m => String((typeof m === 'string' ? m : m?.id || m?.model) || '').trim()

function catalogEntry(models, harness, target) {
  if (!Array.isArray(models) || !target) return null
  const base = stripHarnessSuffix(harness)
  const matches = m => rowId(m) === target
  return models.find(m => matches(m) && m.harness === harness)
    || models.find(m => matches(m) && (m.engine === harness || stripHarnessSuffix(m.harness || m.engine) === base))
}

const isHermes = harness => stripHarnessSuffix(harness) === 'hermes'

// A Hermes id read as provider and model: `custom:acme:x` names an endpoint of the config, `acme:x` either that endpoint
// or a provider of Hermes' own. Tuples and bare ids give null.
function providerOf(id) {
  const match = /^(custom:)?(?!custom:)([^:/[]+):(.+)$/i.exec(id)
  return match && { named: Boolean(match[1]), name: match[2].toLowerCase(), model: match[3] }
}

// The same for a catalog row; with `autoProvider` Hermes picks the provider at runtime and a colon is part of the name.
const rowProvider = m => (isHermes(m?.harness || m?.engine) && !m.autoProvider ? providerOf(rowId(m)) : null)

/**
 * Hermes lists the models of a configured endpoint as `custom:<name>:<model>`, but the default model of its config the
 * way the config spells it, `<name>:<model>`. So a `custom:` id also finds that default row, unless other plain rows
 * show that the name is a provider of Hermes' own (`openrouter` is not `custom:openrouter`, #132). The other way round
 * the catalog proves nothing, there the engine's report decides (effortEntry). `ollama` and `custom:ollama` are one.
 */
function otherSpelling(models, id) {
  const want = providerOf(id)
  const ollama = want?.name === 'ollama'
  if (!want || (!want.named && !ollama) || HERMES_BUILTIN_PROVIDERS.has(want.name)) return null
  let hit = null
  for (const m of models) {
    const row = rowProvider(m)
    if (row?.name !== want.name || row.named === want.named) continue
    if (!m.isDefault && !ollama) return null
    if (row.model === want.model) hit ||= m
  }
  return hit
}

const explicitId = ({ name, model }) => `custom:${name}:${model}`

/**
 * Which ids are one model, as far as this catalog tells. idOf(harness, id) is the id a model is known by: the two
 * spellings of a Hermes model (see otherSpelling) both give the explicit `custom:` one, whichever of them is listed right
 * now; any other id is a model of its own. keyOf() adds the engine (modelKey).
 */
export function modelIdentity(models) {
  const list = Array.isArray(models) ? models : []
  const same = new Map() // id of the default row → the explicit id of the same model
  const aliases = new Map()
  const automatic = new Set(list.filter(m => m?.autoProvider && isHermes(m.harness || m.engine)).map(rowId))
  for (const m of list) {
    const row = m?.isDefault ? rowProvider(m) : null
    if (row && !row.named && !automatic.has(explicitId(row)) && otherSpelling(list, explicitId(row))) {
      same.set(rowId(m), explicitId(row))
      aliases.set(explicitId(row), rowId(m))
    }
  }
  const idOf = (harness, model) => {
    const id = String(model || '').trim()
    const read = isHermes(harness) && !automatic.has(id) ? providerOf(id) : null
    if (!read) return id
    if (read.named || read.name === 'ollama') return automatic.has(explicitId(read)) ? id : explicitId(read)
    return same.get(id) || id
  }
  // The first spelling is the storage key. Older preferences can name the same row by its short id.
  const spellings = (harness, model) => {
    const id = idOf(harness, model)
    if (!isHermes(harness) || !id) return [id]
    const alias = aliases.get(id) || (id.startsWith('custom:ollama:') ? id.slice(7) : '')
    return [...new Set([id, alias, model].filter(s => s && idOf(harness, s) === id))]
  }
  const keyOf = (harness, model) => modelKey(harness, idOf(harness, model))
  // Sometimes only the short row reports a context window. Share it without borrowing that row's route.
  const windows = new Map()
  for (const m of list) {
    if (m?.contextWindow && (m.harness || m.engine)) windows.set(keyOf(m.harness || m.engine, rowId(m)), m.contextWindow)
  }
  const windowOf = (harness, model) => windows.get(keyOf(harness, model)) ?? null
  return { idOf, keyOf, spellings, windowOf }
}

/** A split route also answers to the bare id unless that id is its own automatic route. */
export function configIds(config, models = []) {
  if (!config?.model) return []
  if (!isHermes(config.harness)) return [config.model]
  const full = fullModelId(config)
  if (config.model === full || catalogEntry(models, config.harness, config.model)?.autoProvider) return [full]
  return [full, config.model]
}

/** The catalog without second spellings: when both of a Hermes model are listed, the explicit one stays. */
export function uniqueModels(models, { idOf, keyOf } = modelIdentity(models)) {
  const list = Array.isArray(models) ? models : []
  const explicit = new Set(list.filter(m => rowProvider(m)?.named).map(m => idOf('hermes', rowId(m))))
  const seen = new Set()
  return list.filter(m => {
    const row = rowProvider(m)
    if (row && !row.named && explicit.has(idOf('hermes', rowId(m)))) return false
    const key = keyOf(m?.harness || m?.engine, rowId(m))
    if (!key) return true
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

// The full id a configured (provider, model) spells. `custom:` ids, tuples and ids that repeat the provider are whole.
function fullModelId({ provider, model } = {}) {
  const id = String(model || '').trim()
  const prov = String(provider || '').trim()
  return !id || !prov || /^(?:custom:|\[)/i.test(id) || id.toLowerCase().startsWith(`${prov.toLowerCase()}:`) ? id : `${prov}:${id}`
}

/**
 * The catalog row of a configured model: its full id first. Hermes ids carry the provider, so there only the other
 * spelling of the same endpoint may stand in; ids of other engines may leave the provider out.
 */
function modelEntry(models, harness, config) {
  const full = fullModelId(config)
  if (!full) return null
  return catalogEntry(models, harness, full)
    || (isHermes(harness) ? otherSpelling(models, full) : catalogEntry(models, harness, String(config.model).trim()))
}

/**
 * Where the effort levels of a configured model come from; null leaves only `default`. What is sent back is always the
 * exact id, never the row found here.
 *
 * The catalog can miss a configured Hermes model: rows that only sessions report go away with the next local scan.
 * Hermes takes the same levels for every model, and the kernel already gives one session's list to all its rows, so
 * such a model gets the levels all Hermes rows share. `persistent` is the exception, Hermes refuses it outside one
 * model family. Other engines report levels per model, so nothing is assumed for them.
 */
export function effortEntry(models, harness, config, reportedModel = '') {
  const list = Array.isArray(models) ? models : []
  const full = fullModelId(config)
  if (!full) return null
  // `x` and `acme:x` are resolved by the engine, which reports the full id it runs (`custom:acme:x`).
  const reported = String(reportedModel || '').trim()
  const entry = modelEntry(list, harness, config)
    || (isHermes(harness) && reported.endsWith(`:${full}`) ? modelEntry(list, harness, { model: reported }) : null)
  if (entry || !isHermes(harness)) return entry
  const [first, ...rest] = list.filter(m => isHermes(m?.harness || m?.engine)).map(modelEfforts).filter(levels => levels.length)
  return first ? { reasoningEfforts: first.filter(v => v !== 'persistent' && rest.every(levels => levels.includes(v))) } : null
}

export function effortOptionsForModel(entry) {
  const values = modelEfforts(entry).filter(value => value !== 'default')
  return ['', ...values].map(value => {
    const label = formatEffortLabel(value)
    return { value, label, short: label, optionText: !value && !values.length ? translate('models.defaultEffort') : label }
  })
}

export function effortChoicesForSelection({ currentConfig = null, reportedModel = '', catalogModels = [] } = {}) {
  const harness = String(currentConfig?.harness || '').trim()
  const targetModel = String(currentConfig?.model || reportedModel || '').trim()
  if (!harness || !targetModel) return null
  // Sent back with the model id, so only the row of that very id may name the provider.
  const entry = catalogEntry(Array.isArray(catalogModels) ? catalogModels : [], harness, targetModel)
  return {
    harness,
    targetModel,
    provider: currentConfig?.provider || entry?.provider || '',
    currentEffort: effortValue(currentConfig?.effort),
    levels: effortOptionsForModel(effortEntry(catalogModels, harness, { provider: currentConfig?.provider, model: targetModel }, reportedModel)),
  }
}

/**
 * One source for the capsule text, the picker's check mark and the「→ X」hint, so the three never disagree.
 * Supports both Chief preset configs and synthetic `catalog:<harness>:<model>[:<effort>]` direct selections.
 */
export function resolveTopicModelView({ agent = null, topic = null, catalogModels = [] } = {}) {
  const configs = Array.isArray(agent?.modelConfigs) ? agent.modelConfigs.filter(c => c && c.id) : []
  const ms = topic?.modelState && typeof topic.modelState === 'object' ? topic.modelState : {}
  const directFor = id => {
    if (!id) return null
    if (ms.userSelection?.configId === id && ms.userSelection?.directConfig) return ms.userSelection.directConfig
    if (ms.pendingSelection?.configId === id && ms.pendingSelection?.directConfig) return ms.pendingSelection.directConfig
    return parseDirectCatalogId(id, catalogModels)
  }
  const byId = id => configs.find(c => c.id === id) || directFor(id) || null
  const current = byId(ms.configId) || byId(topic?.activeConfigId) || configs[0] || null
  const currentConfigId = current?.id || ms.configId || topic?.activeConfigId || ''
  const rawPending = ms.pendingSelection && ms.pendingSelection.configId ? ms.pendingSelection : null
  const pendingConfig = rawPending && rawPending.configId !== currentConfigId
    ? (rawPending.directConfig || byId(rawPending.configId))
    : null
  const reported = String(ms.actualModelId || ms.requestedModel || '').trim()
  const label = formatModelDisplayName(current?.model) || formatModelDisplayName(reported) || ''
  return {
    currentConfigId,
    currentConfig: current,
    label,
    reportedModel: reported,
    pendingConfigId: pendingConfig?.id || '',
    pendingConfig,
    pendingShort: pendingConfig ? (formatModelDisplayName(pendingConfig.model) || formatHarnessLabel(pendingConfig.harness)) : '',
  }
}

/** Toast after a successful switch, matching the backend's「下一轮生效」rule. */
export function describeModelSwitch(res, item) {
  const name = item ? `${item.short} · ${formatEffortLabel(item.effort)}` : translate('models.selectedModel')
  if (!res?.changed) return translate('models.alreadyUsing', { name })
  const engine = res.freshSessionNext ? translate('models.engineChangedNextTurnStartsA') : ''
  return res.running
    ? translate('models.switchedToForTheNextTurn', { name, engine })
    : translate('models.switchedToForTheNextMessage', { name, engine })
}
