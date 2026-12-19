import { isKernelPaceAhead, kernelText, quotaName, quotaWindowName } from './i18n/kernel.js'
import { t as translate } from './i18n/index.js'
// #78 Standalone 额度与用量 page helpers (no JSX, so `node --test` can import them).
// Reads the same rows as the workbench quota strip (list-quota-providers / state.quotaProviders, see
// src/core/db.mjs mapQuotaProvider) and the probe objects of refresh-quota-provider / refresh-all-quotas
// (src/core/quota-engine.mjs probeSingleQuotaProvider). No new RPC: everything here is derived client-side.
import { classifyHarnessFailure } from '../../../src/shared/failure-classifier.mjs'
import { quotaSourceLabel, summarizeQuotaProvider } from './quota-strip.js'

/** True when the raw kernel pace line (status.paceSummary, before translation) says consumption runs ahead. */
export function isPaceAhead(rawPaceSummary) {
  return isKernelPaceAhead(rawPaceSummary)
}

/** View id of the primary nav entry; the quota strip, pause banner and ⌘K all navigate here. */
export const QUOTA_VIEW_ID = 'quota'

const BUILTIN_QUOTA_IDS = Object.freeze(new Set([
  'qp-kimi',
  'qp-grok',
  'qp-deepseek',
  'qp-antigravity',
  'qp-codex',
  'qp-claude',
  'qp-openrouter',
  'qp-hermes',
  'qp-gemini',
]))

export function isBuiltinQuotaProvider(row) {
  return BUILTIN_QUOTA_IDS.has(String(row?.id || '').trim())
}

const unconfiguredRemedy = () => translate('quota.noCredentialsOrEnvironmentVariableFound')

// #74 Compliance notices. Detected rows carry `notice.textKey` from listDetectedQuotaSources
// (src/core/quota-engine.mjs POLICY_NOTICES); saved rows from list-quota-providers have no notice,
// so the provider id maps to the same key. Only keys in this closed table are rendered.
const POLICY_NOTICE_TEXT = Object.freeze({
  'quota.antigravityPolicyWarning': {
    summary: () => translate('quota.antigravityPolicyWarning'),
    detail: () => translate('quota.antigravityPolicyDetail'),
    probe: () => translate('quota.antigravityProbeWarning'),
  },
})
const PROVIDER_POLICY_NOTICE = Object.freeze({ antigravity: 'quota.antigravityPolicyWarning' })

/** Warning shown with a detected source or saved monitor, or null. It never blocks adding or checking. */
export function quotaPolicyNotice(source) {
  const provider = String(source?.provider || '').trim().toLowerCase()
  const key = source?.notice?.textKey || PROVIDER_POLICY_NOTICE[provider]
  const text = Object.hasOwn(POLICY_NOTICE_TEXT, key) ? POLICY_NOTICE_TEXT[key] : null
  if (!text) return null
  return { level: 'warning', risk: 'policy', textKey: key, summary: text.summary(), detail: text.detail(), probe: text.probe() }
}

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function parseTimestampMs(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return v > 1e12 ? Math.round(v) : Math.round(v * 1000)
  }
  if (typeof v === 'string' && v.trim()) {
    const s = v.trim()
    if (/^\d+(\.\d+)?$/.test(s)) {
      const n = Number(s)
      if (Number.isFinite(n) && n > 0) return n > 1e12 ? Math.round(n) : Math.round(n * 1000)
      return 0
    }
    const ms = Date.parse(s)
    if (Number.isFinite(ms) && ms > 0) return ms
  }
  return 0
}

function firstPositive(...values) {
  for (const v of values) {
    const n = parseTimestampMs(v)
    if (n > 0) return n
  }
  return 0
}

/** Remedy for a probe / RPC failure text, reusing the kernel's ordered failure classifier. */
export function quotaFailureRemedy(errorText) {
  const text = String(errorText || '').trim()
  if (!text) return ''
  try {
    return kernelText(classifyHarnessFailure(text).remedy) || ''
  } catch {
    return ''
  }
}

/**
 * "剩余 / 上限" in words. The native probe only checks whether a credential exists (it never reads a
 * balance), so for those rows we say so instead of inventing a number.
 */
export function quotaRemainingText(status) {
  const st = status && typeof status === 'object' ? status : {}
  const wins = Array.isArray(st.windows) ? st.windows : []
  const parts = wins
    .map(w => {
      if (w?.usageReported === false) return translate('common.withDetail', { label: String(quotaWindowName(w) || translate('quota.window')), detail: kernelText(w?.display) || translate('quotaStrip.usageUnavailableFromProvider') })
      const rem = w?.remainingPct !== undefined && w?.remainingPct !== null
        ? num(w.remainingPct)
        : (w?.usedPct !== undefined && w?.usedPct !== null ? 100 - Number(w.usedPct) : null)
      if (rem === null || !Number.isFinite(rem)) return ''
      return translate('quotaStrip.left', { name: String(quotaWindowName(w) || translate('quota.window')), rem: Math.round(Math.max(0, Math.min(100, rem))) })
    })
    .filter(Boolean)
  if (parts.length) return parts.join(' · ')
  if (st.balance) return translate('quota.balance', { balance: kernelText(st.balance) })
  const remaining = num(st.available ?? st.remaining)
  const limit = num(st.limit)
  if (remaining !== null && limit !== null && limit > 0) return translate('quota.leftLimit', { remaining, limit, third: st.unit ? ` ${st.unit}` : '' })
  const remPct = num(st.remainingPercent)
  if (remPct !== null) return translate('quota.left', { value: Math.round(remPct) })
  return translate('quota.balanceUnavailableCredentialCheckOnly')
}

/** Reset time (ms) from either the snapshot itself or its tightest window; 0 when unknown. */
export function quotaResetAt(status) {
  const st = status && typeof status === 'object' ? status : {}
  const wins = Array.isArray(st.windows) ? st.windows : []
  const winResets = wins.map(w => firstPositive(w?.resetAt, w?.resetsAt)).filter(n => n > 0)
  if (winResets.length) return Math.min(...winResets)
  return firstPositive(st.resetAt, st.resetsAt)
}

/**
 * Format a positive duration (ms) into compact countdown parts (e.g. "4h 18min", "18min", "3d 5h").
 * Returns "" when remaining duration is under 1 minute.
 */
export function formatResetDuration(diffMs) {
  const n = Number(diffMs)
  if (!Number.isFinite(n) || n < 60_000) return ''
  const totalMin = Math.floor(n / 60_000)
  const days = Math.floor(totalMin / 1440)
  const hours = Math.floor((totalMin % 1440) / 60)
  const mins = totalMin % 60
  if (days > 0) {
    if (hours > 0) return `${days}d ${hours}h`
    if (mins > 0) return `${days}d ${mins}min`
    return `${days}d`
  }
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}min` : `${hours}h`
  }
  return `${mins}min`
}

/**
 * Format a quota window reset timestamp as a localized relative countdown ("4h 18min 后重置" / "Resets in 4h 18min").
 * Uses pure UTC epoch difference (immune to host timezone mismatch). Never fabricates a time when absent.
 */
export function formatResetCountdown(resetAt, nowMs = Date.now()) {
  const targetMs = parseTimestampMs(resetAt)
  if (!targetMs) {
    return {
      status: 'unavailable',
      resetAt: 0,
      remainingMs: null,
      text: translate('quota.resetUnavailable'),
    }
  }
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
  const diffMs = targetMs - now
  if (diffMs <= 0) {
    return {
      status: 'elapsed',
      resetAt: targetMs,
      remainingMs: 0,
      text: translate('quota.resetElapsed'),
    }
  }
  if (diffMs < 60_000) {
    return {
      status: 'soon',
      resetAt: targetMs,
      remainingMs: diffMs,
      text: translate('quota.resetSoon'),
    }
  }
  const duration = formatResetDuration(diffMs)
  return {
    status: 'active',
    resetAt: targetMs,
    remainingMs: diffMs,
    text: translate('quota.resetsIn', { duration }),
  }
}

/**
 * One provider row of the quota page.
 * @param provider row from list-quota-providers
 * @param probe    newer probe result (refresh-*) that overrides provider.status, optional
 * @param rpcError message of a failed refresh-quota-provider call for this row, optional
 */
export function describeQuotaProvider(provider, probe = null, rpcError = '') {
  const p = provider && typeof provider === 'object' ? provider : {}
  const status = probe && typeof probe === 'object' && Object.keys(probe).length ? probe : (p.status || {})
  const summary = summarizeQuotaProvider({ ...p, status })
  const hasStatus = status && typeof status === 'object' && Object.keys(status).length > 0
  let problem = null
  if (rpcError) {
    problem = { reason: translate('quota.refreshFailed', { rpcError }), remedy: quotaFailureRemedy(rpcError) || translate('quota.retryLaterIfItPersistsCheck') }
  } else if (status?.status === 'error' || status?.error) {
    const reason = String(status.error || translate('quotaStrip.credentialOrQuotaCheckFailed'))
    problem = { reason: kernelText(reason), remedy: quotaFailureRemedy(reason) || translate('quota.checkEngineLoginCredentialsAndNetwork') }
  } else if (hasStatus && (status.status === 'unconfigured' || status.configured === false)) {
    problem = { reason: translate('quota.noCredentialsFound'), remedy: unconfiguredRemedy() }
  }
  const windows = Array.isArray(status?.windows)
    ? status.windows.map(w => {
      const rem = w?.remainingPct !== undefined && w?.remainingPct !== null
        ? num(w.remainingPct)
        : (w?.usedPct !== undefined && w?.usedPct !== null ? 100 - Number(w.usedPct) : null)
      const safeRem = rem !== null ? Math.round(Math.max(0, Math.min(100, rem))) : null
      return {
        id: String(w?.id || w?.name || 'win'),
        name: String(quotaWindowName(w) || translate('quota.quotaWindow')),
        remainingPct: safeRem,
        usedPct: safeRem !== null ? 100 - safeRem : null,
        resetAt: firstPositive(w?.resetAt, w?.resetsAt),
        display: String(kernelText(w?.display) || (safeRem !== null ? translate('quota.left2', { safeRem }) : '')),
        usageReported: w?.usageReported !== false,
        tone: safeRem === null ? 'muted' : (safeRem <= 15 ? 'danger' : safeRem <= 40 ? 'warn' : 'ok'),
      }
    })
    : []
  // A card whose pace line warns that consumption runs ahead must not keep the green "ok" badge next to it: an
  // otherwise-ok card reads "<metric> · pace ahead" in the warn tone. Problem / low / critical / unchecked cards keep theirs.
  const paceAhead = !rpcError && !problem && isPaceAhead(status?.paceSummary)
  const paceBadge = paceAhead && summary.tone === 'ok'

  return {
    id: String(p.id || p.provider || ''),
    name: String(quotaName(p) || p.provider || p.id || 'Provider'),
    // `native` (the default sign-in) is implied, so the meta line only names a non-default auth mode.
    meta: [p.provider, p.authMode && p.authMode !== 'native' ? p.authMode : '', p.harness].filter(Boolean).join(' · '),
    statusLabel: rpcError ? translate('quota.refreshFailed2') : (paceBadge ? translate('quota.paceAheadBadge', { metric: summary.metric }) : summary.metric),
    tone: rpcError ? 'danger' : (paceBadge ? 'warn' : summary.tone),
    remainingText: hasStatus ? quotaRemainingText(status) : '—',
    resetAt: hasStatus ? quotaResetAt(status) : 0,
    checkedAt: firstPositive(status?.checkedAt, p.lastCheckedAt),
    source: String(quotaSourceLabel(status)),
    accountHint: String(status?.accountHint || ''),
    plan: String(kernelText(status?.plan) || ''),
    balance: String(kernelText(status?.balance) || ''),
    balanceDetail: String(kernelText(status?.balanceDetail) || ''),
    windows,
    paceSummary: String(kernelText(status?.paceSummary) || ''),
    paceAhead,
    note: String(kernelText(status?.note) || ''),
    stale: Boolean(status?.stale),
    lastValidCheckedAt: firstPositive(status?.lastValidCheckedAt),
    exhausted: Boolean(status?.exhausted),
    problem,
  }
}

/** Counts behind the settings-page summary line ("额度：N 个 provider，M 个异常"). */
export function summarizeQuotaOverview(providers) {
  const list = Array.isArray(providers) ? providers : []
  let abnormal = 0
  let unconfigured = 0
  let enabled = 0
  for (const p of list) {
    if (p?.enabled) enabled += 1
    const d = describeQuotaProvider(p)
    if (d.tone === 'danger') abnormal += 1
    else if (d.problem) unconfigured += 1
  }
  return { total: list.length, enabled, abnormal, unconfigured }
}

export function quotaOverviewText(overview) {
  const o = overview || { total: 0, abnormal: 0, unconfigured: 0 }
  if (!o.total) return translate('quota.quotaNoMonitors')
  const tail = [translate('quota.errors', { abnormal: o.abnormal })]
  if (o.unconfigured) tail.push(translate('quota.unconfigured', { unconfigured: o.unconfigured }))
  return translate('quota.quotaProviders', { total: o.total, second: tail.join(translate('punctuation.comma')) })
}

/** Form state of the add / edit provider modal; `toSavePayload` keeps id + enabled when editing. */
export function providerFormFromRow(row) {
  const p = row && typeof row === 'object' ? row : null
  return {
    id: p?.id || '',
    provider: p?.provider || 'custom',
    label: p?.label || '',
    harness: p?.harness || '',
    authMode: p?.authMode || (p ? 'native' : 'custom'),
    credentialPath: p?.credentialPath || '',
    baseUrl: p?.baseUrl || '',
    enabled: p ? Boolean(p.enabled) : true,
  }
}

export function toSavePayload(form) {
  const f = form || {}
  const provider = String(f.provider || '').trim() || 'custom'
  const payload = {
    provider,
    label: String(f.label || '').trim() || provider,
    harness: String(f.harness || '').trim(),
    authMode: f.authMode || 'custom',
    credentialPath: String(f.credentialPath || '').trim(),
    baseUrl: String(f.baseUrl || '').trim(),
    enabled: f.enabled !== false,
  }
  if (f.id) payload.id = f.id
  if (f.clearApiKey === true) payload.clearApiKey = true
  else if (typeof f.apiKey === 'string' && f.apiKey.trim()) payload.apiKey = f.apiKey.trim()
  return payload
}

/** Token usage breakdown rows (desc), shared by harness / provider / model / agent / project. */
export function usageBreakdown(map, limit = 8) {
  return Object.entries(map && typeof map === 'object' ? map : {})
    .map(([key, value]) => [key, Number(value) || 0])
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
}

export const TOKEN_RANGES = Object.freeze([
  { id: 'today', get label() { return translate('quota.today') } },
  { id: '7d', get label() { return translate('quota.lastWeek') } },
  { id: '30d', get label() { return translate('quota.lastMonth') } },
  { id: 'all', get label() { return translate('common.all') } },
])

export const TOKEN_DIMENSIONS = Object.freeze([
  { id: 'model', get label() { return translate('quota.model') } },
  { id: 'agent', label: 'Agent' },
  { id: 'project', get label() { return translate('common.project') } },
  { id: 'provider', label: 'Provider' },
  { id: 'harness', get label() { return translate('guide.engine') } },
])

/** Compact numeric format for chart axis ticks and KPI headlines (e.g. 12.4K, 3.28M). */
export function formatCompactTokens(value) {
  const n = Math.max(0, Number(value) || 0)
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(n >= 10_000_000_000 ? 1 : 2)}B`
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 1 : 2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}K`
  return String(Math.round(n))
}

export function formatPercent(ratio) {
  const r = Number(ratio)
  if (!Number.isFinite(r) || r <= 0) return '0%'
  const pct = Math.min(100, r * 100)
  return pct >= 99.95 ? '100%' : `${pct.toFixed(1)}%`
}

/** Round an upper bound to clean human-readable integer Y-axis grid ticks starting at 0. */
export function buildNiceAxisTicks(maxVal, steps = 4) {
  const n = Number(maxVal)
  const raw = Number.isFinite(n) && n > 0 ? n : 0
  const count = Math.max(2, Math.round(Number(steps) || 4))
  if (raw === 0) return { max: 4, ticks: [0, 1, 2, 3, 4] }
  const roughStep = raw / count
  const mag = 10 ** Math.floor(Math.log10(roughStep))
  const norm = roughStep / mag
  let niceNorm = 10
  if (norm <= 1) niceNorm = 1
  else if (norm <= 2) niceNorm = 2
  else if (norm <= 2.5) niceNorm = 2.5
  else if (norm <= 5) niceNorm = 5
  const step = Math.max(1, Math.round(niceNorm * mag))
  const max = Math.ceil(raw / step) * step
  const ticks = []
  for (let v = 0; v <= max; v += step) {
    ticks.push(v)
  }
  return { max, ticks }
}

/** Build SVG stroke-dasharray arcs for a KPI donut chart, grouping tail items into `其他`. */
export function buildDonutSegments(rows = [], { maxSlices = 5, radius = 54 } = {}) {
  const clean = (Array.isArray(rows) ? rows : [])
    .map(r => (Array.isArray(r) ? { key: String(r[0]), label: String(r[0]), value: Math.max(0, Number(r[1]) || 0) } : { ...r, value: Math.max(0, Number(r?.value) || 0) }))
    .filter(r => r.value > 0)
    .sort((a, b) => b.value - a.value)
  const total = clean.reduce((sum, r) => sum + r.value, 0)
  const circumference = 2 * Math.PI * radius
  if (total <= 0) return { total: 0, circumference, segments: [] }

  const cap = Math.max(1, maxSlices)
  const head = clean.slice(0, clean.length > cap ? cap : clean.length)
  if (clean.length > cap) {
    const tail = clean.slice(cap)
    const restVal = tail.reduce((sum, r) => sum + r.value, 0)
    const restCount = tail.reduce((sum, r) => sum + Math.max(0, Number(r?.count) || 0), 0)
    if (restVal > 0) {
      head.push({
        key: '__other__',
        label: translate('quota.other', { count: tail.length }),
        value: restVal,
        ...(restCount > 0 ? { count: restCount } : {}),
        isOther: true,
      })
    }
  }

  let offset = 0
  const segments = head.map((item, idx) => {
    const share = item.value / total
    const length = share * circumference
    const seg = {
      ...item,
      share,
      tone: item.isOther ? 'other' : String(idx % 5),
      dashArray: `${Math.max(0, length)} ${circumference}`,
      dashOffset: -offset,
    }
    offset += length
    return seg
  })
  return { total, circumference, segments }
}

/** Map a positive heatmap bucket value into discrete intensity tiers 1..4 (0 for empty). */
export function heatLevel(value, maxVal) {
  const v = Math.max(0, Number(value) || 0)
  const m = Math.max(0, Number(maxVal) || 0)
  if (v <= 0 || m <= 0) return 0
  const ratio = v / m
  if (ratio <= 0.25) return 1
  if (ratio <= 0.52) return 2
  if (ratio <= 0.78) return 3
  return 4
}
