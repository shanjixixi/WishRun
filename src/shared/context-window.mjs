// Context-window parsing, lookup, and threshold advisory helpers (zero external dependencies).
// Unknown / missing / malformed token counts are never coerced to 0; they stay undefined / null.

export const DEFAULT_CONTEXT_WARN_PERCENT = 80
export const MIN_CONTEXT_WARN_PERCENT = 10
export const MAX_CONTEXT_WARN_PERCENT = 99

/**
 * Parse a model context-window token count.
 * Only positive safe integers are accepted; 0, negatives, floats, strings, booleans, NaN, Infinity,
 * null, undefined, objects, and arrays all return `undefined` (unknown).
 */
export function parseContextWindow(raw) {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) return undefined
  return raw
}

/**
 * Parse an observed context occupancy token count (non-negative safe integer, or null if unknown/malformed).
 */
export function parseContextUsed(raw) {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) return null
  return raw
}

/**
 * Normalize the configurable warning threshold percentage (integer in [MIN, MAX], default 80).
 */
export function normalizeContextWarnPercent(raw, fallback = DEFAULT_CONTEXT_WARN_PERCENT) {
  const fb = (typeof fallback === 'number' && Number.isFinite(fallback))
    ? Math.max(MIN_CONTEXT_WARN_PERCENT, Math.min(MAX_CONTEXT_WARN_PERCENT, Math.floor(fallback)))
    : DEFAULT_CONTEXT_WARN_PERCENT
  if (raw === undefined || raw === null || raw === '') return fb
  if (typeof raw === 'boolean' || typeof raw === 'object') return fb
  const n = Math.floor(Number(raw))
  if (!Number.isFinite(n)) return fb
  return Math.max(MIN_CONTEXT_WARN_PERCENT, Math.min(MAX_CONTEXT_WARN_PERCENT, n))
}

/**
 * Extract context window from an ACP model entry (`_meta.totalContextTokens` preferred, then `contextWindow`).
 */
export function extractModelContextWindow(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined
  const meta = entry._meta && typeof entry._meta === 'object' && !Array.isArray(entry._meta) ? entry._meta : null
  const fromMeta = meta ? parseContextWindow(meta.totalContextTokens) : undefined
  if (fromMeta !== undefined) return fromMeta
  return parseContextWindow(entry.contextWindow)
}

/**
 * Format a context-window token count for concise UI display; unknown/invalid returns '未知'.
 */
export function formatContextTokens(tokens) {
  const valid = parseContextWindow(tokens)
  if (valid === undefined) return '未知'
  if (valid >= 1_000_000) {
    const m = valid / 1_000_000
    const text = Number.isInteger(m) ? String(m) : String(Math.round(m * 100) / 100)
    return `${text}M`
  }
  if (valid >= 1_000) {
    const k = valid / 1_000
    const text = Number.isInteger(k) ? String(k) : String(Math.round(k * 10) / 10)
    return `${text}K`
  }
  return String(valid)
}

export function formatUsedTokens(tokens) {
  const valid = parseContextUsed(tokens)
  if (valid === null) return '未知'
  if (valid === 0) return '0'
  if (valid >= 1_000_000) {
    const m = valid / 1_000_000
    const text = Number.isInteger(m) ? String(m) : String(Math.round(m * 100) / 100)
    return `${text}M`
  }
  if (valid >= 1_000) {
    const k = valid / 1_000
    const text = Number.isInteger(k) ? String(k) : String(Math.round(k * 10) / 10)
    return `${text}K`
  }
  return String(valid)
}

function stripCustomPrefix(id) {
  return String(id || '').trim().replace(/^custom:/i, '')
}

function bareModelSuffix(id) {
  const clean = stripCustomPrefix(id)
  if (!clean) return ''
  const colonIdx = clean.indexOf(':')
  if (colonIdx > 0 && colonIdx < clean.length - 1) return clean.slice(colonIdx + 1)
  return clean
}

/**
 * Convert an array of model entries or a plain `{ [modelId]: tokens }` object into a clean
 * `{ [modelId]: positiveSafeInt }` dictionary. Invalid / missing / 0 entries are omitted.
 */
export function collectModelWindowsMap(source) {
  const out = {}
  if (!source) return out
  if (Array.isArray(source)) {
    for (const item of source) {
      if (!item || typeof item !== 'object') continue
      const id = String(item.id || item.modelId || item.value || '').trim()
      if (!id) continue
      const win = extractModelContextWindow(item)
      if (win !== undefined) out[id] = win
    }
    return out
  }
  if (typeof source === 'object') {
    for (const [k, v] of Object.entries(source)) {
      const id = String(k || '').trim()
      if (!id) continue
      const win = typeof v === 'object' && v !== null ? extractModelContextWindow(v) : parseContextWindow(v)
      if (win !== undefined) out[id] = win
    }
  }
  return out
}

/**
 * Look up a model's contextWindow from either a model array or a `{ [modelId]: tokens }` map.
 * Exact match wins; otherwise falls back to custom-prefix-stripped or bare-model-suffix match
 * only when all matching candidates agree on the exact same contextWindow.
 */
export function resolveModelContextWindow(source, modelId) {
  const target = String(modelId || '').trim()
  if (!target || !source) return undefined
  const map = Array.isArray(source) ? collectModelWindowsMap(source) : collectModelWindowsMap(source)
  if (Object.hasOwn(map, target)) return map[target]

  const targetStripped = stripCustomPrefix(target)
  const strippedMatches = new Set()
  for (const [id, win] of Object.entries(map)) {
    if (stripCustomPrefix(id) === targetStripped) strippedMatches.add(win)
  }
  if (strippedMatches.size === 1) return [...strippedMatches][0]

  const targetBare = bareModelSuffix(target)
  if (!targetBare) return undefined
  const bareMatches = new Set()
  for (const [id, win] of Object.entries(map)) {
    if (bareModelSuffix(id) === targetBare) bareMatches.add(win)
  }
  if (bareMatches.size === 1) return [...bareMatches][0]
  return undefined
}

/**
 * Evaluate context-window occupancy against the configurable warning threshold X%.
 * Pure advisory calculation — never triggers compaction automatically.
 */
export function evaluateContextThreshold({
  contextUsed = null,
  contextWindow = undefined,
  warnPercent = DEFAULT_CONTEXT_WARN_PERCENT,
} = {}) {
  const windowTokens = parseContextWindow(contextWindow) ?? null
  const usedTokens = parseContextUsed(contextUsed)
  const thresholdPercent = normalizeContextWarnPercent(warnPercent, DEFAULT_CONTEXT_WARN_PERCENT)

  if (windowTokens === null) {
    return {
      status: 'unknown',
      contextWindow: null,
      contextUsed: usedTokens,
      percent: null,
      thresholdPercent,
      shouldWarn: false,
      advice: '',
    }
  }

  if (usedTokens === null) {
    return {
      status: 'known',
      contextWindow: windowTokens,
      contextUsed: null,
      percent: null,
      thresholdPercent,
      shouldWarn: false,
      advice: '',
    }
  }

  const percent = Math.round((usedTokens / windowTokens) * 1000) / 10
  // Exact integer comparison avoids floating-point drift on boundary (e.g. 80000 / 100000 at 80%).
  const shouldWarn = usedTokens * 100 >= windowTokens * thresholdPercent
  const status = shouldWarn ? 'warn' : 'ok'
  const advice = shouldWarn
    ? `上下文占用已达 ${percent}%（${formatUsedTokens(usedTokens)} / ${formatContextTokens(windowTokens)}，阈值 ${thresholdPercent}%），建议手动发送 /compact 或 /compress 压缩上下文，或切换更大窗口模型 / 新开会话（不自动压缩）。`
    : ''

  return {
    status,
    contextWindow: windowTokens,
    contextUsed: usedTokens,
    percent,
    thresholdPercent,
    shouldWarn,
    advice,
  }
}
