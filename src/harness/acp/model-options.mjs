import { ERROR_CODES } from '../../shared/errors.mjs'
import { EFFORT_ORDER, effortValue, modelEfforts } from '../../shared/reasoning-effort.mjs'
import { classifyHarnessAvailability, flattenAcpConfigOptions } from '../status.mjs'

// dsh advertises the account tuple only when the profile has an account. The stock ACP
// default is the API provider even after an interactive login. Never infer a login from files.
export function dshAccountDefault(modelOpt, hasApiKey) {
  if (hasApiKey || modelOpt?.currentValue !== '["deepseek-official","deepseek-v4-flash"]') return ''
  const options = flattenAcpConfigOptions(modelOpt.options)
  return options.find(o => o.value === '["deepseek-account","deepseek-flash"]')?.value || ''
}

const modelId = item => typeof item === 'string' ? item : String(item?.modelId || item?.id || '')

// Modern ACP clients offer a base model and a separate thought level. Older saved selections
// still contain the combined id. Split only on an exact advertised base, never a guessed prefix.
export function splitAcpVariant(engine, id, options, models = []) {
  const match = engine === 'codex' ? /^(.+)\[([a-z0-9_-]+)\]$/i.exec(id)
    : engine === 'antigravity' ? /^(.+)-([a-z0-9_]+)$/i.exec(id) : null
  if (!match || options.some(o => o.value === id)) return null
  const base = options.find(o => o.value === match[1])
  if (!base) return null
  const effort = effortValue(match[2])
  // Antigravity also uses hyphens for model names (e.g. -preview). Accept a new
  // suffix only when this base explicitly advertises it, never from its spelling.
  if (engine === 'antigravity' && !EFFORT_ORDER.includes(effort)
    && !modelEfforts(base).includes(effort)
    && !models.some(item => modelId(item) === base.value && modelEfforts(item).includes(effort))) return null
  return { model: base.value, effort }
}

// Antigravity lists the currently selected level first; keep menu order stable across switches.
const rank = value => EFFORT_ORDER.includes(value) ? EFFORT_ORDER.indexOf(value) : EFFORT_ORDER.length

export function acpBaseModels(engine, modelOpt, models) {
  if (engine !== 'codex' && engine !== 'antigravity') return null
  const options = flattenAcpConfigOptions(modelOpt?.options)
  if (!options.length) return null
  const levels = new Map()
  const byId = new Map()
  for (const item of models) {
    const id = modelId(item)
    const variant = splitAcpVariant(engine, id, options, models)
    if (variant) {
      if (!levels.has(variant.model)) levels.set(variant.model, new Set())
      levels.get(variant.model).add(variant.effort)
    } else if (id) byId.set(id, item)
  }
  if (!levels.size) return null
  // A genuine variant elsewhere in the list must not hide a standalone preview.
  if (engine === 'antigravity') {
    for (const value of byId.keys()) {
      if (!options.some(o => o.value === value)) options.push({ value })
    }
  }
  return options.map(option => {
    const { value, name, description } = option
    const base = byId.get(value)
    const declared = modelEfforts(base)
    const explicit = declared.length ? declared : modelEfforts(option)
    return {
      ...(typeof base === 'object' ? base : {}),
      id: value, name: name || base?.name || value, description: description || base?.description || '',
      reasoningEfforts: explicit.length ? explicit : [...(levels.get(value) || [])].sort((a, b) => rank(a) - rank(b)),
    }
  })
}

export function dshTupleProvider(id) {
  const raw = String(id || '').trim()
  if (!raw.startsWith('[') || !raw.endsWith(']')) return ''
  try {
    const tuple = JSON.parse(raw)
    return Array.isArray(tuple) && tuple.length >= 2 && typeof tuple[0] === 'string' ? tuple[0].trim() : ''
  } catch {
    return ''
  }
}

const catalogModelId = item => (typeof item === 'string'
  ? item.trim()
  : String(item?.id || item?.modelId || item?.value || '').trim())

/**
 * #199 Compare a refreshed DSH catalog against the live ACP connection's advertised model option values
 * and launch auth fingerprint. Never treats non-managed built-in providers as extra during `stage: 'local'`,
 * and never treats an empty discovery catalog as a removal signal.
 */
export function detectDshCatalogMismatch({ liveOptionValues = [], liveAuthFingerprint = '', catalog = null } = {}) {
  const liveList = [...new Set((Array.isArray(liveOptionValues) ? liveOptionValues : []).map(v => String(v || '').trim()).filter(Boolean))]
  const liveSet = new Set(liveList)
  const stage = String(catalog?.stage || '').trim()
  const catalogFp = String(catalog?.authFingerprint || '').trim()
  const liveFp = String(liveAuthFingerprint || '').trim()
  const fpMismatch = Boolean(catalogFp && liveFp && catalogFp !== liveFp)
  const catalogIds = [...new Set((Array.isArray(catalog?.models) ? catalog.models : []).map(catalogModelId).filter(Boolean))]
  const catalogSet = new Set(catalogIds)
  const localProviders = new Set(
    (Array.isArray(catalog?.localProviders) ? catalog.localProviders : [])
      .map(p => String(p || '').trim())
      .filter(Boolean),
  )
  const missingInLive = (liveSet.size > 0 && catalogSet.size > 0)
    ? catalogIds.filter(id => !liveSet.has(id))
    : []
  let extraInLive = []
  if (liveSet.size > 0) {
    if (stage === 'discovery' && catalogSet.size > 0) {
      extraInLive = liveList.filter(id => !catalogSet.has(id))
    } else if (stage === 'local' && localProviders.size > 0) {
      extraInLive = liveList.filter(id => {
        if (catalogSet.has(id)) return false
        const prov = dshTupleProvider(id)
        return Boolean(prov && localProviders.has(prov))
      })
    }
  }
  return {
    mismatch: fpMismatch || missingInLive.length > 0 || extraInLive.length > 0,
    fpMismatch,
    missingInLive,
    extraInLive,
  }
}

export function catalogContainsModel(catalogModels, { rawModel = '', provider = '', model = '' } = {}) {
  const list = Array.isArray(catalogModels) ? catalogModels : []
  if (!list.length) return false
  const ids = list.map(catalogModelId).filter(Boolean)
  const raw = String(rawModel || '').trim()
  const prov = String(provider || '').trim()
  const mod = String(model || '').trim()
  const lowerRaw = raw.toLowerCase()
  const lowerMod = mod.toLowerCase()
  const lowerProv = prov.toLowerCase()
  for (const id of ids) {
    if (raw && (id === raw || id.toLowerCase() === lowerRaw)) return true
    if (mod && (id === mod || id.toLowerCase() === lowerMod)) return true
    if (id.startsWith('[') && id.endsWith(']')) {
      try {
        const tuple = JSON.parse(id)
        if (Array.isArray(tuple) && tuple.length >= 2) {
          const tp = String(tuple[0] || '').trim()
          const tm = String(tuple[tuple.length - 1] || '').trim()
          if (prov && tp.toLowerCase() === lowerProv && tm.toLowerCase() === lowerMod) return true
          if (!prov && mod && tm.toLowerCase() === lowerMod) return true
        }
      } catch {}
    }
  }
  return false
}

export function pickDshFallbackModel(modelOpt, hasApiKey = false) {
  const options = flattenAcpConfigOptions(modelOpt?.options)
  if (!options.length) return ''
  if (!hasApiKey) {
    const account = options.find(o => o.value === '["deepseek-account","deepseek-flash"]')
    if (account) return account.value
  }
  return options[0].value
}

export function isRecoverableModelRejection(err, { readbackMismatch = false } = {}) {
  if (readbackMismatch) return true
  if (!err) return false
  if (err.code === 'ACP_TIMEOUT' || err.code === 'ACP_EXIT' || err.code === ERROR_CODES.METHOD_NOT_FOUND) return false
  if (classifyHarnessAvailability(err).state === 'needs-auth') return false
  if (err.code === ERROR_CODES.INVALID_PARAMS) return true
  const detail = [
    err.message,
    typeof err.data === 'string' ? err.data : '',
    err.data?.message,
    err.data?.details,
    err.data?.reason,
  ].filter(Boolean).join(' ')
  return /unknown model option|unknown option|invalid (?:model|option|value)|model not (?:found|supported)|unknown model|\bModelRejected\b/i.test(detail)
}
