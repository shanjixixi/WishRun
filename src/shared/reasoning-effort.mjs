// Ordering and legacy ID parsing only. A model's choices come from discovery.
export const EFFORT_ORDER = Object.freeze(['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])

export function effortValue(effort) {
  const raw = String(effort ?? '').trim()
  const lower = raw.toLowerCase()
  return EFFORT_ORDER.includes(lower) ? lower : raw
}

export function formatEffortLabel(effort) {
  return effortValue(effort) || 'default'
}

export function normalizeEfforts(raw) {
  if (!Array.isArray(raw)) return []
  const values = raw.map(item => effortValue(typeof item === 'string'
    ? item : item?.reasoningEffort || item?.effort || item?.value || item?.id))
  return [...new Set(values.filter(Boolean))]
}

export function modelEfforts(model) {
  for (const raw of [model?.reasoningEfforts, model?.supportedReasoningEfforts, model?.supported_reasoning_levels, model?.supportedEffortLevels, model?.efforts]) {
    const levels = normalizeEfforts(raw)
    if (levels.length) return levels
  }
  const variants = model?.variants
  return variants && typeof variants === 'object' && !Array.isArray(variants)
    ? normalizeEfforts(Object.keys(variants)) : []
}

export function effortFailure(effort, reason) {
  const prefix = `effort ${formatEffortLabel(effort)} 未生效`
  return reason?.startsWith(prefix) ? reason : `${prefix}（${reason}）`
}
