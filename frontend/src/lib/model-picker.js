import { t as translate, tZh } from './i18n/index.js'
// #68 Composer model picker: pure helpers (grouping, search, catalog direct selection, reasoning effort,
// current / pending marks, keyboard wrap). No DOM / React so `node --test` imports it directly.
import { EFFORT_ORDER, effortValue, modelEfforts } from '../../../src/shared/reasoning-effort.mjs'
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
  if (!configs.length && !discovered.length) return []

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

  const presetKeys = new Set()
  const catalogByKey = new Map()
  for (const m of discovered) {
    if (!m || typeof m !== 'object') continue
    const mid = String(m.id || m.model || '').trim()
    const mh = String(m.harness || '').trim()
    if (mid && mh && !catalogByKey.has(`${mh}\0${mid}`)) catalogByKey.set(`${mh}\0${mid}`, m)
  }

  configs.forEach((c, index) => {
    const harnessLabel = formatHarnessLabel(c.harness, harnesses)
    const short = formatModelDisplayName(c.model) || translate('agents.defaultModel', { value: harnessLabel })
    const effortLabel = formatEffortLabel(c.effort)
    const role = configRoleLabel(index)
    if (c.model) presetKeys.add(`${c.harness}\0${c.model}`)
    const meta = c.model ? catalogByKey.get(`${c.harness}\0${c.model}`) : null
    const provider = c.provider || meta?.provider || ''
    const providerLabel = modelProviderLabel({ model: c.model || '', provider }, findHarnessEntry(harnesses, c.harness)?.vendor || harnessLabel)
    if (!matchesQuery([c.model, short, c.label, c.harness, harnessLabel, c.effort, effortLabel, role, provider, providerLabel])) return
    ensureGroup(c.harness).items.push({
      id: c.id,
      source: 'preset',
      index,
      role,
      short,
      fullModel: c.model || '',
      label: c.label || '',
      provider,
      providerLabel,
      contextWindow: meta?.contextWindow ?? null,
      reasoningEfforts: Array.isArray(meta?.reasoningEfforts) ? meta.reasoningEfforts : [],
      effort: c.effort || '',
      effortLabel,
      harness: c.harness,
      isCurrent: !activeIsCatalog && index === curIndex,
      isPending: Boolean(pendingConfigId) && !pendingIsCatalog && c.id === pendingConfigId && index !== curIndex,
      otherEngine: Boolean(curHarness) && c.harness !== curHarness,
    })
  })

  if (discovered.length > 0) {
    const seenCatalog = new Set()
    for (const m of discovered) {
      if (!m || typeof m !== 'object') continue
      const mid = String(m.id || m.model || '').trim()
      if (!mid) continue
      const matchedHarness = findHarnessEntry(harnesses, m.harness || m.engine || '')
      if (matchedHarness && !isHarnessInstalled(matchedHarness)) continue
      const harnessId = matchedHarness?.id || String(m.harness || m.engine || '').trim()
      if (!harnessId) continue
      const dedupeKey = `${harnessId}\0${mid}`
      if (seenCatalog.has(dedupeKey)) continue
      seenCatalog.add(dedupeKey)
      const isCurrentCatalog = Boolean(activeDirect && activeDirect.harness === harnessId && activeDirect.model === mid)
      const pendingHere = pendingDirect?.harness === harnessId && pendingDirect.model === mid
      const isPendingCatalog = pendingHere && !isCurrentCatalog
      if (presetKeys.has(dedupeKey) && !isCurrentCatalog && !isPendingCatalog) continue

      const harnessLabel = formatHarnessLabel(harnessId, harnesses)
      const parsedShort = formatModelDisplayName(mid) || m.name || mid
      const friendlyName = m.isDefault && m.name === tZh('models.defaultDiscovered', { id: mid })
        ? translate('models.defaultDiscovered', { id: mid })
        : String(m.name || '').trim()
      const short = (mid.startsWith('[') && friendlyName && friendlyName !== mid)
        ? friendlyName
        : (friendlyName && friendlyName.toLowerCase() === parsedShort.toLowerCase() ? friendlyName : parsedShort)
      const displayName = friendlyName && friendlyName !== mid && friendlyName.toLowerCase() !== short.toLowerCase() ? friendlyName : ''
      const chosenEffort = isCurrentCatalog ? activeDirect.effort : (isPendingCatalog ? pendingDirect.effort : '')
      const effortLabel = formatEffortLabel(chosenEffort)
      const role = isCurrentCatalog || isPendingCatalog ? translate('models.catalog') : (m.provider && m.provider !== stripHarnessSuffix(harnessId) ? m.provider : translate('models.allModels'))
      const providerLabel = modelProviderLabel({ model: mid, provider: m.provider }, matchedHarness?.vendor || harnessLabel)
      if (!matchesQuery([mid, short, displayName, m.description, m.provider, providerLabel, harnessId, harnessLabel, chosenEffort, effortLabel, role])) continue

      ensureGroup(harnessId).items.push({
        id: chosenEffort ? `catalog:${harnessId}:${mid}:${chosenEffort}` : `catalog:${harnessId}:${mid}`,
        source: 'catalog',
        index: -1,
        role,
        short,
        fullModel: mid,
        displayName,
        label: m.description || displayName || '',
        provider: m.provider || '',
        providerLabel,
        contextWindow: m.contextWindow ?? null,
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

function catalogEntry(models, harness, target) {
  const base = stripHarnessSuffix(harness)
  const matches = m => String(m?.id || m?.model || '').trim() === target
  return models.find(m => matches(m) && m.harness === harness)
    || models.find(m => matches(m) && (m.engine === harness || stripHarnessSuffix(m.harness || m.engine) === base))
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
  const entry = catalogEntry(Array.isArray(catalogModels) ? catalogModels : [], harness, targetModel)
  return {
    harness,
    targetModel,
    provider: currentConfig?.provider || entry?.provider || '',
    currentEffort: effortValue(currentConfig?.effort),
    levels: effortOptionsForModel(entry),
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
