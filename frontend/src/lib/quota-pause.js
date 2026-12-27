import { kernelText } from './i18n/kernel.js'
import { localeTag, t as translate } from './i18n/index.js'
// #75 quota pause banner: pure text helpers (node --test can import this file directly).

const SHANGHAI = 'Asia/Shanghai'

export function formatPauseEta(untilMs, { timeOnly = false } = {}) {
  const n = Number(untilMs)
  if (!Number.isFinite(n) || n <= 0) return ''
  try {
    return new Intl.DateTimeFormat(localeTag(), {
      timeZone: SHANGHAI,
      ...(!timeOnly && { month: '2-digit', day: '2-digit' }),
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date(n))
  } catch {
    return new Date(n).toISOString()
  }
}

// One banner line per paused agent. Returns [] when nothing is paused, so the banner renders nothing.
export function quotaPauseLines(pauses = []) {
  return (Array.isArray(pauses) ? pauses : [])
    .filter(p => p && p.agentId && !p.resumedAt)
    .map(p => {
      const name = String(p.agentName || p.agentId)
      const queued = Math.max(0, Number(p.queuedCount) || 0)
      const eta = formatPauseEta(p.untilMs)
      return {
        agentId: p.agentId,
        name,
        untilMs: Number(p.untilMs),
        title: translate('quotaPause.outOfQuotaDispatchPaused', { name }),
        queuedText: translate('quotaPause.cardsQueued', { queued }),
        etaText: eta ? translate('quotaPause.expectedToResumeAt', { eta }) : '',
        reason: String(kernelText(p.reason) || ''),
      }
    })
}

export const QUOTA_RESUMED_BY_LABEL = Object.freeze({
  get user() { return translate('quotaPause.resumedByUser') },
  get chief() { return translate('quotaPause.resumedByLead') },
  get success() { return translate('quotaPause.resumedAfterSuccessfulRun') },
  get auto_probe() { return translate('quotaPause.resumedAfterQuotaCheck') },
  get cooldown_expired() { return translate('quotaPause.resumedAfterCooldown') },
  get agent_deleted() { return translate('quotaPause.agentDeleted') },
})

export function resumedByLabel(by) {
  return QUOTA_RESUMED_BY_LABEL[by] || (by ? String(by) : translate('quota.paused'))
}
