import { t as translate } from './i18n/index.js'
import { topicCode } from './topic-locator.js'
// #61 Pure view helpers for the schedules page (target names, retry policy, last result, audit trail).
// No React here so `node --test` can exercise them directly.

export const SCHEDULE_TARGET_OPTIONS = [
  { id: 'card', get label() { return translate('common.card') } },
  { id: 'topic', get label() { return translate('common.topic') } },
]

export const RETRY_MODES = [
  { id: '', get label() { return translate('schedule.noRetry') } },
  { id: 'quota-recovered', get label() { return translate('schedule.retryAfterQuotaCheckConfirmsRecovery') } },
  { id: 'time', get label() { return translate('schedule.retryQuotaOrRateLimitsAt') } },
]

const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

/** Form state → retryAfter field ('' | 'quota-recovered' | 'HH:mm'). Throws on a bad time so the form can say so. */
export function retryAfterFromForm(mode, time) {
  if (!mode) return ''
  if (mode === 'quota-recovered') return 'quota-recovered'
  const t = String(time || '').trim()
  if (!HHMM_RE.test(t)) throw new Error(translate('schedule.enterRetryTimeAsHhMm'))
  return t
}

/** retryAfter field → { mode, time } for the edit form. */
export function retryFormFromValue(retryAfter) {
  const v = String(retryAfter || '')
  if (!v) return { mode: '', time: '06:00' }
  if (v === 'quota-recovered') return { mode: 'quota-recovered', time: '06:00' }
  return { mode: 'time', time: v }
}

export function retryPolicyLabel(retryAfter) {
  const v = String(retryAfter || '')
  if (!v) return translate('schedule.noRetry')
  if (v === 'quota-recovered') return translate('schedule.retryWhenQuotaRecovers')
  return translate('schedule.retryQuotaOrRateLimitsAfter', { value: v })
}

/** Display name of the schedule's target; the backend joins the title (targetName) and liveness (targetState). */
export function scheduleTargetView(s, { todos = [], topics = [] } = {}) {
  const isTopic = s?.target === 'topic'
  const kind = isTopic ? translate('common.topic') : translate('common.card')
  let name = s?.targetName || ''
  if (!name) {
    if (isTopic) name = topics.find(t => t.id === s.topicId)?.title || ''
    else {
      const td = todos.find(t => t.id === s.todoId)
      name = td ? `#${td.number} ${td.title}` : ''
    }
  }
  // A topic target is named 「T-70 title」 when the topic is loaded and has a number; otherwise as before.
  const code = isTopic ? topicCode(topics.find(t => t.id === s?.topicId)) : ''
  if (code && name && !name.startsWith(`${code} `)) name = `${code} ${name}`
  const state = s?.targetState || (name ? 'ok' : 'missing')
  const warning = state === 'archived'
    ? translate('schedule.topicArchived')
    : state === 'missing'
      ? (isTopic ? translate('schedule.topicDeleted') : translate('schedule.cardDeleted'))
      : ''
  return { kind, isTopic, name: name || (isTopic ? s?.topicId : s?.todoId) || '—', state, warning }
}

const RESULT_LABELS = {
  get started() { return translate('schedule.buildStarted') },
  get queued() { return translate('schedule.queued') },
  get 'quota-paused'() { return translate('schedule.pausedForQuotaQueued') },
  get 'already-running'() { return translate('schedule.alreadyRunning') },
  get delivered() { return translate('schedule.leadNotified') },
  get 'queued-behind-run'() { return translate('schedule.queuedAfterThisTurn') },
  get 'quota-wait'() { return translate('schedule.quotaPendingAwaitingRetry') },
  get duplicate() { return translate('schedule.duplicateWakeSkipped') },
  get disabled() { return translate('schedule.disabledAutomatically') },
  get 'failed-disabled'() { return translate('schedule.failedAndDisabled') },
  get failed() { return translate('common.failed') },
  get succeeded() { return translate('common.done') },
  get dropped() { return translate('schedule.stoppedOrAbandoned') },
  get gone() { return translate('schedule.targetMissing') },
  get unknown() { return translate('schedule.timeoutResultUnknown') },
  get ready() { return translate('schedule.quotaRecovered') },
  get denied() { return translate('schedule.quotaStillUnavailable') },
}

const KIND_LABELS = {
  get trigger() { return translate('schedule.scheduledTrigger') },
  get retry() { return translate('schedule.quotaRetry') },
  get probe() { return translate('schedule.quotaCheck') },
  get outcome() { return translate('schedule.runResult') },
  get sweep() { return translate('schedule.targetInactive') },
}

export function runResultLabel(result) {
  return RESULT_LABELS[result] || result || '—'
}

export function runKindLabel(kind) {
  return KIND_LABELS[kind] || kind || '—'
}

/** Last result line for the table: tone + text + failure reason + remedy (all optional). */
export function scheduleResultView(s) {
  const status = String(s?.lastStatus || '')
  const last = (s?.recentRuns || [])[0] || null
  let tone = 'muted'
  let text = translate('schedule.neverRun')
  if (last) {
    text = translate('common.labelValue', { label: runKindLabel(last.kind), value: runResultLabel(last.result) })
    if (/fail|disabled|gone|denied/.test(last.result)) tone = 'danger'
    else if (/quota|queued|wait/.test(last.result)) tone = 'warn'
    else tone = 'ok'
  } else if (status) {
    text = status
    tone = status.startsWith('error') ? 'danger' : 'ok'
  }
  return {
    tone,
    text,
    error: s?.lastError || '',
    code: s?.lastErrorCode || '',
    remedy: s?.lastRemedy || '',
    disabledReason: !s?.enabled ? (s?.disabledReason || '') : '',
  }
}

/** Newest audit rows across schedules (each schedule carries its newest runs), with the target name attached. */
export function collectRecentRuns(schedules = [], limit = 20, ctx = {}) {
  const rows = []
  for (const s of schedules) {
    const target = scheduleTargetView(s, ctx)
    for (const r of s.recentRuns || []) rows.push({ ...r, targetKind: target.kind, targetName: target.name })
  }
  rows.sort((a, b) => (b.at - a.at) || String(b.id).localeCompare(String(a.id)))
  return rows.slice(0, Math.max(1, limit))
}
