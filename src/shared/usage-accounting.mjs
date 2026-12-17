// Usage accounting: distinguishes per-turn vs session-cumulative token counters (Hermes v1.0.4 gateway
// pushes cumulative session_*_tokens into PromptResponse.usage), computes per-turn deltas within the same
// counting cycle, handles reconnect/restart baseline recovery, counter zeroing/rollback, and refuses to
// fabricate deltas when the baseline cannot be confirmed or the scope is unknown.

export const USAGE_SCOPES = Object.freeze({
  turn: 'turn',
  sessionCumulative: 'session_cumulative',
  unknown: 'unknown',
})

export const USAGE_ACCOUNTING = Object.freeze({
  turn: 'turn',
  delta: 'delta',
  cycleReset: 'cycle_reset',
  unknown: 'unknown',
  contextOnly: 'context_only',
})

export const TOKEN_COUNTER_KEYS = Object.freeze([
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'thoughtTokens',
  'totalTokens',
])

const RAW_TOKEN_ALIAS_KEYS = Object.freeze([
  'inputTokens', 'input_tokens',
  'outputTokens', 'output_tokens',
  'cacheReadTokens', 'cachedReadTokens', 'cache_read_tokens', 'cached_read_tokens', 'cache_read_input_tokens',
  'cacheWriteTokens', 'cachedWriteTokens', 'cache_write_tokens', 'cached_write_tokens', 'cache_creation_input_tokens',
  'thoughtTokens', 'thought_tokens', 'reasoningTokens', 'reasoning_tokens',
  'totalTokens', 'total_tokens',
])

const VALID_SCOPES = new Set(Object.values(USAGE_SCOPES))

/** Non-negative safe integer parser. Rejects booleans, blanks, floats, negatives, and objects. */
export function parseTokenCount(v) {
  if (v === null || v === undefined || typeof v === 'boolean' || typeof v === 'object') return null
  if (typeof v === 'string' && v.trim() === '') return null
  const n = Number(v)
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

/** Extract canonical token counters (each non-negative integer or null) from raw usage payloads. */
export function extractTokenCounts(u) {
  if (!u || typeof u !== 'object') return null
  return {
    inputTokens: parseTokenCount(u.inputTokens ?? u.input_tokens),
    outputTokens: parseTokenCount(u.outputTokens ?? u.output_tokens),
    cacheReadTokens: parseTokenCount(
      u.cacheReadTokens ?? u.cachedReadTokens ?? u.cache_read_tokens ?? u.cached_read_tokens ?? u.cache_read_input_tokens,
    ),
    cacheWriteTokens: parseTokenCount(
      u.cacheWriteTokens ?? u.cachedWriteTokens ?? u.cache_write_tokens ?? u.cached_write_tokens ?? u.cache_creation_input_tokens,
    ),
    thoughtTokens: parseTokenCount(
      u.thoughtTokens ?? u.thought_tokens ?? u.reasoningTokens ?? u.reasoning_tokens,
    ),
    totalTokens: parseTokenCount(u.totalTokens ?? u.total_tokens),
  }
}

export function hasAnyTokenCount(counts) {
  return Boolean(counts && TOKEN_COUNTER_KEYS.some(k => counts[k] !== null))
}

/** Normalize raw harness usage while never inventing token counts from context occupancy. */
export function normalizeUsagePayload(u) {
  if (!u || typeof u !== 'object') return null
  const counts = extractTokenCounts(u)
  const out = {
    ...u,
    inputTokens: counts.inputTokens,
    outputTokens: counts.outputTokens,
    isEstimated: typeof u.isEstimated === 'boolean' ? u.isEstimated : false,
  }
  if (counts.cacheReadTokens !== null) out.cacheReadTokens = counts.cacheReadTokens
  if (counts.cacheWriteTokens !== null) out.cacheWriteTokens = counts.cacheWriteTokens
  if (counts.thoughtTokens !== null) out.thoughtTokens = counts.thoughtTokens
  if (counts.totalTokens !== null) out.totalTokens = counts.totalTokens
  return out
}

/** Determine whether a usage payload is confirmed cumulative, confirmed per-turn, or unknown scope. */
export function resolveUsageScope(usage = null, adapter = null) {
  const explicit = usage?.usageScope ?? usage?.accountingScope
  if (VALID_SCOPES.has(explicit)) return explicit
  if (typeof usage?.cumulative === 'boolean') {
    return usage.cumulative ? USAGE_SCOPES.sessionCumulative : USAGE_SCOPES.turn
  }
  if (VALID_SCOPES.has(adapter?.usageScope)) return adapter.usageScope
  if (adapter?.gateway === true) return USAGE_SCOPES.sessionCumulative
  if (adapter?.protocol === 'stream-json') return USAGE_SCOPES.turn
  if (adapter?.manifest && typeof adapter.manifest === 'object') {
    const eng = String(adapter.manifest.engine || adapter.manifest._meta?.['infinite-code']?.engine || '')
    const id = String(adapter.manifest.id || adapter.id || '')
    if (eng === 'hermes' || id === 'hermes-acp') return USAGE_SCOPES.sessionCumulative
    return USAGE_SCOPES.turn
  }
  return USAGE_SCOPES.unknown
}

function zeroCounters() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    thoughtTokens: 0,
    totalTokens: 0,
  }
}

export function sanitizeUsageCycleState(raw) {
  if (!raw || typeof raw !== 'object') return null
  if (raw.scope !== USAGE_SCOPES.sessionCumulative) return null
  const cycleId = typeof raw.cycleId === 'string' ? raw.cycleId.trim() : ''
  const baselineKnown = raw.baselineKnown === true
  let counters = null
  if (baselineKnown && raw.counters && typeof raw.counters === 'object') {
    counters = {}
    for (const k of TOKEN_COUNTER_KEYS) counters[k] = parseTokenCount(raw.counters[k])
  }
  return {
    scope: USAGE_SCOPES.sessionCumulative,
    cycleId,
    baselineKnown: Boolean(baselineKnown && counters),
    counters,
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0,
  }
}

/**
 * Establish or recover the counting-cycle baseline after a session opens/resumes/reuses.
 * - `sessionOpened === 'new'`: confirmed fresh counting cycle starting at zero.
 * - `session/resume` / `session/load`: recovers persisted baseline ONLY when cycleId matches; otherwise baseline is missing.
 * - `reused`: keeps existing state for the same cycleId; otherwise baseline is missing.
 */
export function prepareUsageCycleState(prevState, {
  scope = USAGE_SCOPES.unknown,
  cycleId = '',
  sessionOpened = '',
  baselineKnown = undefined,
  now = Date.now(),
} = {}) {
  if (scope !== USAGE_SCOPES.sessionCumulative) return sanitizeUsageCycleState(prevState)
  const prev = sanitizeUsageCycleState(prevState)
  const cid = String(cycleId || '').trim()
  const opened = String(sessionOpened || '').trim()

  if (opened === 'new') {
    return {
      scope: USAGE_SCOPES.sessionCumulative,
      cycleId: cid,
      baselineKnown: true,
      counters: zeroCounters(),
      updatedAt: now,
    }
  }
  if (opened === 'session/resume' || opened === 'session/load' || opened === 'restored') {
    if (prev && prev.baselineKnown && prev.counters && cid && prev.cycleId === cid) {
      return prev
    }
    if (baselineKnown === true) {
      return {
        scope: USAGE_SCOPES.sessionCumulative,
        cycleId: cid,
        baselineKnown: true,
        counters: zeroCounters(),
        updatedAt: now,
      }
    }
    return {
      scope: USAGE_SCOPES.sessionCumulative,
      cycleId: cid,
      baselineKnown: false,
      counters: null,
      updatedAt: now,
    }
  }
  if (opened === 'reused') {
    if (prev && prev.cycleId === cid) return prev
    return {
      scope: USAGE_SCOPES.sessionCumulative,
      cycleId: cid,
      baselineKnown: false,
      counters: null,
      updatedAt: now,
    }
  }
  if (prev && prev.baselineKnown && prev.counters && prev.cycleId === cid) {
    return prev
  }
  if (baselineKnown === true) {
    return {
      scope: USAGE_SCOPES.sessionCumulative,
      cycleId: cid,
      baselineKnown: true,
      counters: zeroCounters(),
      updatedAt: now,
    }
  }
  return {
    scope: USAGE_SCOPES.sessionCumulative,
    cycleId: cid,
    baselineKnown: false,
    counters: null,
    updatedAt: now,
  }
}

function stripRawTokenAliases(obj) {
  const clean = { ...obj }
  for (const key of RAW_TOKEN_ALIAS_KEYS) delete clean[key]
  delete clean.usageUnknownReason
  delete clean.cumulativeUsage
  return clean
}

function compactCounters(counts) {
  const out = {}
  for (const k of TOKEN_COUNTER_KEYS) {
    if (counts[k] !== null) out[k] = counts[k]
  }
  return out
}

function deltaFields(delta) {
  const out = {
    inputTokens: delta.inputTokens,
    outputTokens: delta.outputTokens,
  }
  if (delta.cacheReadTokens !== null) out.cacheReadTokens = delta.cacheReadTokens
  if (delta.cacheWriteTokens !== null) out.cacheWriteTokens = delta.cacheWriteTokens
  if (delta.thoughtTokens !== null) out.thoughtTokens = delta.thoughtTokens
  if (delta.totalTokens !== null) out.totalTokens = delta.totalTokens
  return out
}

/**
 * Reconcile a single run's observed usage into per-turn billable usage + next persisted cycle state.
 * - Context-only usage updates never touch token baselines.
 * - Confirmed `turn` and `unknown` scopes keep existing per-turn behavior without fabricating cumulative diffs.
 * - Confirmed `session_cumulative` diffs against the same cycle's confirmed baseline; on counter zeroing/rollback
 *   starts a fresh cycle from zero; on missing baseline marks unknown (null counts) and anchors the baseline.
 */
export function reconcileRunUsage({
  rawUsage,
  scope = USAGE_SCOPES.unknown,
  cycleState = null,
  cycleId = '',
  now = Date.now(),
} = {}) {
  const base = normalizeUsagePayload(rawUsage)
  const prev = sanitizeUsageCycleState(cycleState)
  if (!base) return { usage: null, nextState: prev }

  const counts = extractTokenCounts(rawUsage)
  if (!hasAnyTokenCount(counts)) {
    return {
      usage: {
        ...base,
        inputTokens: null,
        outputTokens: null,
        usageScope: scope,
        usageAccounting: USAGE_ACCOUNTING.contextOnly,
      },
      nextState: prev,
    }
  }

  if (scope !== USAGE_SCOPES.sessionCumulative) {
    return {
      usage: {
        ...base,
        usageScope: VALID_SCOPES.has(scope) ? scope : USAGE_SCOPES.unknown,
        usageAccounting: USAGE_ACCOUNTING.turn,
      },
      nextState: prev,
    }
  }

  const cid = String(cycleId || rawUsage.usageCycleId || rawUsage.cycleId || prev?.cycleId || '').trim()
  const sameCycle = Boolean(prev && prev.baselineKnown && prev.counters && prev.cycleId === cid)
  const stripped = stripRawTokenAliases(base)
  const cumulativeSnapshot = compactCounters(counts)

  if (!sameCycle) {
    return {
      usage: {
        ...stripped,
        inputTokens: null,
        outputTokens: null,
        isEstimated: base.isEstimated,
        usageScope: USAGE_SCOPES.sessionCumulative,
        usageAccounting: USAGE_ACCOUNTING.unknown,
        usageUnknownReason: 'missing_baseline',
        ...(cid ? { usageCycleId: cid } : {}),
        cumulativeUsage: cumulativeSnapshot,
      },
      nextState: {
        scope: USAGE_SCOPES.sessionCumulative,
        cycleId: cid,
        baselineKnown: true,
        counters: { ...counts },
        updatedAt: now,
      },
    }
  }

  const prevCounters = prev.counters
  let regressed = false
  for (const k of TOKEN_COUNTER_KEYS) {
    if (counts[k] !== null && prevCounters[k] !== null && counts[k] < prevCounters[k]) {
      regressed = true
      break
    }
  }

  if (regressed) {
    // Hermes resets all session_* counters atomically on agent recreation/reset; any regression starts a fresh cycle from 0.
    const nextCounters = {}
    for (const k of TOKEN_COUNTER_KEYS) nextCounters[k] = counts[k] ?? 0
    return {
      usage: {
        ...stripped,
        ...deltaFields(counts),
        isEstimated: base.isEstimated,
        usageScope: USAGE_SCOPES.sessionCumulative,
        usageAccounting: USAGE_ACCOUNTING.cycleReset,
        ...(cid ? { usageCycleId: cid } : {}),
        cumulativeUsage: cumulativeSnapshot,
      },
      nextState: {
        scope: USAGE_SCOPES.sessionCumulative,
        cycleId: cid,
        baselineKnown: true,
        counters: nextCounters,
        updatedAt: now,
      },
    }
  }

  const delta = {}
  const nextCounters = {}
  for (const k of TOKEN_COUNTER_KEYS) {
    if (counts[k] !== null && prevCounters[k] !== null) {
      delta[k] = counts[k] - prevCounters[k]
      nextCounters[k] = counts[k]
    } else if (counts[k] !== null && prevCounters[k] === null) {
      delta[k] = null
      nextCounters[k] = counts[k]
    } else {
      delta[k] = null
      nextCounters[k] = prevCounters[k]
    }
  }

  if (!hasAnyTokenCount(delta)) {
    return {
      usage: {
        ...stripped,
        inputTokens: null,
        outputTokens: null,
        isEstimated: base.isEstimated,
        usageScope: USAGE_SCOPES.sessionCumulative,
        usageAccounting: USAGE_ACCOUNTING.unknown,
        usageUnknownReason: 'missing_baseline',
        ...(cid ? { usageCycleId: cid } : {}),
        cumulativeUsage: cumulativeSnapshot,
      },
      nextState: {
        scope: USAGE_SCOPES.sessionCumulative,
        cycleId: cid,
        baselineKnown: true,
        counters: nextCounters,
        updatedAt: now,
      },
    }
  }

  return {
    usage: {
      ...stripped,
      ...deltaFields(delta),
      isEstimated: base.isEstimated,
      usageScope: USAGE_SCOPES.sessionCumulative,
      usageAccounting: USAGE_ACCOUNTING.delta,
      ...(cid ? { usageCycleId: cid } : {}),
      cumulativeUsage: cumulativeSnapshot,
    },
    nextState: {
      scope: USAGE_SCOPES.sessionCumulative,
      cycleId: cid,
      baselineKnown: true,
      counters: nextCounters,
      updatedAt: now,
    },
  }
}

/** Whether a reconciled usage payload holds known positive billable token counts for usage_records. */
export function extractBillableUsage(u) {
  if (!u || typeof u !== 'object') return null
  if (u.usageAccounting === USAGE_ACCOUNTING.unknown || u.usageAccounting === USAGE_ACCOUNTING.contextOnly) return null
  const counts = extractTokenCounts(u)
  if (!hasAnyTokenCount(counts)) return null
  const inputTokens = counts.inputTokens ?? 0
  const outputTokens = counts.outputTokens ?? 0
  const cacheReadTokens = counts.cacheReadTokens ?? 0
  const cacheWriteTokens = counts.cacheWriteTokens ?? 0
  const totalTokens = counts.totalTokens ?? 0
  if (inputTokens <= 0 && outputTokens <= 0 && cacheReadTokens <= 0 && cacheWriteTokens <= 0 && totalTokens <= 0) {
    return null
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    totalTokens,
    isEstimated: Boolean(u.isEstimated),
  }
}
