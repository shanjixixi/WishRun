// Legacy index and merge budgets remain stable for the knowledge overview and incremental sync.
// resolveMemoryHomeBudget supplies the separate whole-section cap used by new sessions.
export const MAX_MEMORY_CONTENT_CHARS = 4000
export const MAX_PROJECT_RULE_CHARS = 20000

export function memoryContentLimit({ scope, category }) {
  return scope === 'project' && category === 'convention' ? MAX_PROJECT_RULE_CHARS : MAX_MEMORY_CONTENT_CHARS
}

export const MEMORY_BUDGET_DEFAULTS = Object.freeze({ maxItems: 40, maxChars: 12000 })
export const MEMORY_BUDGET_LIMITS = Object.freeze({ minItems: 1, maxItems: 500, minChars: 500, maxChars: 200000 })
export const MEMORY_BUDGET_ENV = Object.freeze({
  maxItems: 'INFINITE_CODE_MEMORY_MAX_ITEMS',
  maxChars: 'INFINITE_CODE_MEMORY_MAX_CHARS',
})

// Actionable rules first (things that break builds when ignored), background last.
export const MEMORY_CATEGORY_PRIORITY = Object.freeze(['pitfall', 'convention', 'architecture', 'decision', 'preference', 'general'])

export const MEMORY_INDEX_PREVIEW_CHARS = 180 // = prompts.mjs MEMORY_INDEX_SUMMARY_CHARS
export const MEMORY_BUDGET_NOTICE_ID = 'memory-budget-notice'
export const MEMORY_BUDGET_NOTICE_CATEGORY = 'budget'

// Same algorithm as core/diff-budget.mjs clampText (kept local so the frontend bundle stays free of core modules).
function clamp(value, maxChars) {
  const text = String(value ?? '')
  if (text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  let head = text.slice(0, maxChars - 1)
  const last = head.charCodeAt(head.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1)
  return `${head}…`
}

function indexScopeLabel(scope) {
  return scope === 'project' ? '项目' : (scope === 'agent' ? 'Agent' : '全局')
}

/** Characters one memory occupies in the injected index (mirrors prompts.mjs formatMemoryIndex). */
export function memoryIndexLine(m = {}) {
  const preview = clamp(String(m.content || '').replace(/\s+/g, ' ').trim(), MEMORY_INDEX_PREVIEW_CHARS)
  return `- [${m.category || 'general'}](${indexScopeLabel(m.scope)}) ${m.id} ${m.title}: ${preview}`
}

export function memoryIndexLineLength(m) {
  return memoryIndexLine(m).length
}

/** Sum of index lines joined by '\n' (what formatMemoryIndex(list) returns for a non-empty list). */
export function estimateIndexChars(list = []) {
  const arr = Array.isArray(list) ? list : []
  if (!arr.length) return 0
  return arr.reduce((n, m) => n + memoryIndexLineLength(m), 0) + (arr.length - 1)
}

function toInt(v) {
  if (v === undefined || v === null || v === '') return NaN
  const n = Number(v)
  return Number.isFinite(n) ? Math.floor(n) : NaN
}

/**
 * Effective budget: explicit overrides > environment > defaults; out-of-range values clamp to the limits.
 * `env` is injected so tests (and the frontend, which passes nothing) stay deterministic.
 */
export function resolveMemoryBudget(overrides = null, env = {}) {
  const o = overrides && typeof overrides === 'object' ? overrides : {}
  const pick = (key, min, max) => {
    for (const v of [o[key], env?.[MEMORY_BUDGET_ENV[key]]]) {
      const n = toInt(v)
      if (Number.isFinite(n)) return Math.min(max, Math.max(min, n))
    }
    return MEMORY_BUDGET_DEFAULTS[key]
  }
  return {
    maxItems: pick('maxItems', MEMORY_BUDGET_LIMITS.minItems, MEMORY_BUDGET_LIMITS.maxItems),
    maxChars: pick('maxChars', MEMORY_BUDGET_LIMITS.minChars, MEMORY_BUDGET_LIMITS.maxChars),
  }
}

// The original index budget remains available to older callers. The new home counts the entire section.
export function resolveMemoryHomeBudget(overrides, env = {}) {
  const configured = toInt(env?.[MEMORY_BUDGET_ENV.maxChars])
  return resolveMemoryBudget({
    maxItems: overrides?.maxItems,
    maxChars: Number.isFinite(toInt(overrides?.maxChars)) ? overrides.maxChars : Number.isFinite(configured) ? configured : 4000,
  }, env)
}

export function categoryRank(category) {
  const i = MEMORY_CATEGORY_PRIORITY.indexOf(String(category || 'general'))
  return i === -1 ? MEMORY_CATEGORY_PRIORITY.length : i
}

/** Injection order: category priority, then most recently updated, then id (stable). */
export function sortForInjection(list = []) {
  return [...(Array.isArray(list) ? list : [])].sort((a, b) => (
    categoryRank(a.category) - categoryRank(b.category)
    || (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)
    || String(a.id).localeCompare(String(b.id))
  ))
}

/**
 * Truncate to `maxItems` entries or `maxChars` index characters, whichever comes first. Stops at the first entry
 * that would overflow so the injected set is always a prefix of the priority order (predictable, never skips a
 * higher-priority entry to squeeze in a lower one).
 */
export function applyMemoryBudget(list = [], budget = MEMORY_BUDGET_DEFAULTS) {
  const b = resolveMemoryBudget(budget)
  const ordered = sortForInjection(list)
  const injected = []
  let chars = 0
  for (const m of ordered) {
    if (injected.length >= b.maxItems) break
    const add = memoryIndexLineLength(m) + (injected.length ? 1 : 0)
    if (chars + add > b.maxChars) break
    injected.push(m)
    chars += add
  }
  const omitted = ordered.slice(injected.length)
  return {
    injected,
    omitted,
    total: ordered.length,
    injectedCount: injected.length,
    omittedCount: omitted.length,
    injectedChars: chars,
    totalChars: estimateIndexChars(ordered),
    budget: b,
    truncated: omitted.length > 0,
  }
}

export function formatBudgetNoticeTitle(omittedCount) {
  return `另有 ${omittedCount} 条记忆因预算未注入`
}

/**
 * Pseudo-entry appended to the injected list when the budget truncated it. It goes through the unchanged
 * formatMemoryIndex, so the prompt line reads:
 *   - [budget](全局) memory-budget-notice 另有 N 条记忆因预算未注入: 已注入 n / 总 M（…）；查看方式…
 */
export function budgetNoticeEntry(result) {
  const r = result || {}
  return {
    id: MEMORY_BUDGET_NOTICE_ID,
    scope: 'global',
    scopeId: '',
    category: MEMORY_BUDGET_NOTICE_CATEGORY,
    title: formatBudgetNoticeTitle(r.omittedCount || 0),
    content: `已注入 ${r.injectedCount || 0} / 总 ${r.total || 0}（预算 ${r.budget?.maxItems ?? MEMORY_BUDGET_DEFAULTS.maxItems} 条或 ${r.budget?.maxChars ?? MEMORY_BUDGET_DEFAULTS.maxChars} 字符，按分类优先级与最近更新截断）；需要时调用 list_memories（scope/scope_id/category/query 过滤）再用 get_memory 读全文`,
    status: 'approved',
    notice: true,
  }
}

const SCOPES = ['global', 'project', 'agent']

/** Overview counts for a memory list (archived = has archivedAt). Mirrors db.memoryOverview's SQL. */
export function summarizeMemoryOverview(list = []) {
  const arr = Array.isArray(list) ? list : []
  const out = {
    total: arr.length,
    archived: 0,
    byScope: { global: 0, project: 0, agent: 0, other: 0 },
    byStatus: { approved: 0, pending: 0, rejected: 0, other: 0 },
    injectable: 0,
    injectableChars: 0,
  }
  const injectable = []
  for (const m of arr) {
    const scope = SCOPES.includes(m.scope) ? m.scope : 'other'
    out.byScope[scope] += 1
    const st = ['approved', 'pending', 'rejected'].includes(m.status) ? m.status : 'other'
    out.byStatus[st] += 1
    if (Number(m.archivedAt) > 0) out.archived += 1
    else if (m.status === 'approved' && scope !== 'other') injectable.push(m)
  }
  out.injectable = injectable.length
  out.injectableChars = estimateIndexChars(injectable)
  return out
}

/** Merge draft from ≥2 memories: keeps every source id; the person edits it before anything is written. */
export function draftMergedMemory(list = []) {
  const src = (Array.isArray(list) ? list : []).filter(Boolean)
  if (src.length < 2) return null
  const ordered = [...src].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
  const first = ordered[0]
  const sameScope = ordered.every(m => m.scope === first.scope && (m.scopeId || '') === (first.scopeId || ''))
  const cats = [...new Set(ordered.map(m => m.category || 'general'))]
  const category = [...cats].sort((a, b) => categoryRank(a) - categoryRank(b))[0]
  const title = clamp(`[合并] ${first.title}`, 160)
  const content = ordered.map(m => `## ${m.title}\n（来源 ${m.id}）\n\n${String(m.content || '').trim()}`).join('\n\n')
  // Mixed scopes never widen to global (that would leak one project's memory into every prompt): the draft keeps
  // the newest source's scope and flags mixedScope so the form asks the person to confirm the owner.
  return {
    title,
    content,
    category: category || 'general',
    scope: first.scope || 'global',
    scopeId: first.scopeId || '',
    mergedFrom: ordered.map(m => m.id),
    mixedScope: !sameScope,
  }
}
