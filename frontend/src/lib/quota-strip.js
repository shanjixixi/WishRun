import { kernelText, quotaName, quotaWindowName } from './i18n/kernel.js'
import { t as translate } from './i18n/index.js'
// #39 Compact workbench quota strip helpers (no JSX, so node --test can import them).
// Consumes real state.quotaProviders rows from src/core/db.mjs (mapQuotaProvider):
//   { id, provider, label, harness, enabled, status: { configured, status, source, accountHint, envVar, plan, checkedAt } }
// Also gracefully renders migrated snapshot fields (windows / balance / error) when present.

export const QUOTA_STRIP_LIMIT = 4

export const PROVIDER_SHORT_NAMES = Object.freeze({
  hermes: 'Hermes',
  codex: 'Codex',
  claude: 'Claude',
  gemini: 'Gemini',
  grok: 'Grok',
  kimi: 'Kimi',
  deepseek: 'DeepSeek',
  get antigravity() { return translate('quotaStrip.antigravity') },
  openrouter: 'OpenRouter',
})

const SOURCE_LABELS = Object.freeze({
  get credential_file() { return translate('quotaStrip.localCredentials') },
  get configured_key() { return translate('quotaStrip.savedKey') },
  get env_var() { return translate('quotaStrip.environment') },
  get direct() { return translate('quotaStrip.directApi') },
  get local() { return translate('quotaStrip.local') },
})

export function quotaSourceLabel(status) {
  const source = status?.source
  if (Object.hasOwn(SOURCE_LABELS, source)) return SOURCE_LABELS[source]
  return kernelText(status?.sourceLabel) || source || ''
}

function clampPct(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.round(Math.max(0, Math.min(100, n)))
}

function formatProviderTitle(p, shortName) {
  return String(quotaName(p) || shortName || p?.provider || 'Provider').trim()
}

export function summarizeQuotaProvider(provider) {
  const p = provider && typeof provider === 'object' ? provider : {}
  const key = String(p.provider || '').trim().toLowerCase()
  const shortName = PROVIDER_SHORT_NAMES[key] || String(p.label || p.provider || p.id || 'Provider').trim()
  const fullName = formatProviderTitle(p, shortName)
  const st = p.status && typeof p.status === 'object' && Object.keys(p.status).length > 0 ? p.status : null

  if (!st) {
    return {
      shortName,
      metric: translate('quotaStrip.unchecked'),
      pct: null,
      tone: 'muted',
      tooltip: translate('quotaStrip.uncheckedOpenQuotaUsage', { fullName }),
    }
  }

  // Migrated / extended quota snapshot with percentage windows or balance
  if (st.status === 'ok') {
    const wins = Array.isArray(st.windows) ? st.windows : []
    if (wins.length > 0) {
      const scored = wins
        .filter(w => w?.usageReported !== false)
        .map(w => {
          const rem = w?.remainingPct !== undefined && w?.remainingPct !== null
            ? clampPct(w.remainingPct)
            : clampPct(100 - Number(w?.usedPct ?? 0))
          return rem === null ? null : { name: String(quotaWindowName(w) || translate('quota.window')), rem }
        })
        .filter(Boolean)
      if (scored.length > 0) {
        const tightest = scored.reduce((a, b) => (b.rem < a.rem ? b : a), scored[0])
        const tone = tightest.rem <= 15 ? 'danger' : tightest.rem <= 40 ? 'warn' : 'ok'
        const detail = scored.map(w => translate('quotaStrip.left', { name: w.name, rem: w.rem })).join(' · ')
        return {
          shortName,
          metric: `${tightest.rem}%`,
          pct: tightest.rem,
          tone,
          tooltip: `${fullName}${st.plan ? ` (${kernelText(st.plan)})` : ''} · ${detail}`,
        }
      }
      if (!st.balance) {
        return {
          shortName,
          metric: kernelText(st.plan) || translate('quotaStrip.subscribed'),
          pct: null,
          tone: 'ok',
          tooltip: `${fullName}${st.plan ? ` (${kernelText(st.plan)})` : ''} · ${kernelText(st.note) || translate('quotaStrip.usageUnavailableFromProvider')}`,
        }
      }
    }
    if (st.balance) {
      const balTone = st.exhausted === true ? 'danger' : 'ok'
      return {
        shortName,
        metric: String(kernelText(st.balance)),
        pct: null,
        tone: balTone,
        tooltip: `${fullName} · ${kernelText(st.balanceDetail || st.balance)}`,
      }
    }
  }

  // Error state
  if (st.status === 'error') {
    const cachedHint = st.stale && (st.balance || (Array.isArray(st.windows) && st.windows.length))
      ? translate('quotaStrip.lastValid', { balance: kernelText(st.balance) || `${quotaWindowName(st.windows[0]) || translate('quota.window')} ${st.windows[0]?.remainingPct ?? ''}%` })
      : ''
    return {
      shortName,
      metric: translate('quotaStrip.error'),
      pct: null,
      tone: 'danger',
      tooltip: `${fullName} · ${kernelText(st.error) || translate('quotaStrip.credentialOrQuotaCheckFailed')}${cachedHint}`,
    }
  }

  // Native infinite-code probe result: { configured, status: 'ready'|'unconfigured', source, accountHint, envVar, plan }
  if (st.configured === true || st.status === 'ready' || st.status === 'ok') {
    const srcLabel = quotaSourceLabel(st)
    const parts = [
      fullName,
      translate('quotaStrip.ready'),
      srcLabel,
      st.accountHint ? String(st.accountHint) : '',
      st.envVar ? `$${st.envVar}` : '',
      st.plan ? String(kernelText(st.plan)) : '',
    ].filter(Boolean)
    return {
      shortName,
      metric: translate('quotaStrip.ready'),
      pct: null,
      tone: 'ok',
      tooltip: parts.join(' · '),
    }
  }

  if (st.status === 'unconfigured' || st.configured === false) {
    return {
      shortName,
      metric: translate('quotaStrip.unconfigured'),
      pct: null,
      tone: 'muted',
      tooltip: translate('quotaStrip.noCredentialsOrEnvironmentVariableFound', { fullName }),
    }
  }

  return {
    shortName,
    metric: translate('quotaStrip.unchecked'),
    pct: null,
    tone: 'muted',
    tooltip: translate('quotaStrip.openQuotaUsage2', { fullName }),
  }
}

export function computeQuotaScrollState({ scrollLeft = 0, scrollWidth = 0, clientWidth = 0, epsilon = 1 } = {}) {
  const sl = Number.isFinite(Number(scrollLeft)) ? Math.max(0, Number(scrollLeft)) : 0
  const sw = Number.isFinite(Number(scrollWidth)) ? Math.max(0, Number(scrollWidth)) : 0
  const cw = Number.isFinite(Number(clientWidth)) ? Math.max(0, Number(clientWidth)) : 0
  const eps = Number.isFinite(Number(epsilon)) && Number(epsilon) >= 0 ? Number(epsilon) : 1
  const maxScroll = Math.max(0, sw - cw)
  const scrollable = maxScroll > eps
  return {
    scrollable,
    canScrollLeft: scrollable && sl > eps,
    canScrollRight: scrollable && sl < maxScroll - eps,
  }
}

export function selectVisibleQuotaProviders(providers, limit = QUOTA_STRIP_LIMIT) {
  const safeLimit = Math.max(1, Number(limit) || QUOTA_STRIP_LIMIT)
  const enabled = (Array.isArray(providers) ? providers : []).filter(p => Boolean(p && p.enabled))
  return {
    visible: enabled.slice(0, safeLimit).map(p => ({
      id: p.id || p.provider,
      ...summarizeQuotaProvider(p),
    })),
    extraCount: Math.max(0, enabled.length - safeLimit),
    totalEnabled: enabled.length,
  }
}
