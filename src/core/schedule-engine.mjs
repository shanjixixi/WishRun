// Wall-clock schedule engine for infinite-code (IANA timezone + DST safe, no backfill on missed cycles).
// #61: a schedule targets a card (startBuild, the original behaviour) or a topic (a ledgered wake message to the
// topic's Chief). An optional retry policy re-tries a quota / rate-limit failure once a fixed time has passed or the
// quota probe says the account is back, bounded by a consecutive-failure limit and a probe-check limit.
import { MAX_AGENT_REF_CHARS, MAX_RUN_AT_CHARS, assertMaxLength, clampText } from './diff-budget.mjs'
import { HARNESS_FAILURE_RULES, classifyHarnessFailure } from '../shared/failure-classifier.mjs'

export const MAX_SCHEDULES = 50
export const VALID_FREQUENCIES = Object.freeze(['hourly', 'daily', 'weekly', 'once'])
export const SCHEDULE_TARGETS = Object.freeze(['card', 'topic'])
export const RETRY_AFTER_QUOTA = 'quota-recovered'
export const DEFAULT_SCHEDULE_FAIL_LIMIT = 3
export const MAX_SCHEDULE_FAIL_LIMIT = 10
// Probe checks while waiting for the quota to come back: 15 min doubling, capped at 4 h → 8 checks ≈ 19.75 h.
export const MAX_SCHEDULE_PROBE_CHECKS = 8
export const SCHEDULE_BACKOFF_BASE_MS = 15 * 60 * 1000
export const SCHEDULE_BACKOFF_MAX_MS = 4 * 60 * 60 * 1000
// A trigger whose outcome is still unknown after this long stops being watched (result recorded as unknown).
export const SCHEDULE_CHECK_TIMEOUT_MS = 12 * 60 * 60 * 1000
export const SCHEDULE_RUNS_PER_SCHEDULE = 50
export const SCHEDULE_RECENT_RUNS = 5
// Codes from failure-classifier / errors.mjs that mean "the account is out of quota or throttled".
export const QUOTA_FAILURE_CODES = Object.freeze(['provider_quota_exceeded', 'provider_rate_limited', 'QUOTA_BLOCKED'])
const CARD_RUNNING_PHASES = new Set(['queued', 'building', 'reviewing', 'merging'])
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

const WEEKDAY_NAMES_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const WEEKDAY_EN_TO_NUM = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

export function getDefaultTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
  } catch {
    return 'Asia/Shanghai'
  }
}

export function isValidTimezone(tz) {
  if (!tz || typeof tz !== 'string') return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date())
    return true
  } catch {
    return false
  }
}

export function getZonedParts(ms, timeZone) {
  const tz = isValidTimezone(timeZone) ? timeZone : 'UTC'
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  })
  const parts = {}
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type !== 'literal') parts[p.type] = p.value
  }
  const hourNum = Number(parts.hour)
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: hourNum === 24 ? 0 : hourNum,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAY_EN_TO_NUM[parts.weekday] ?? 0,
  }
}

export function zonedWallClockToUtcMs({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone) {
  const tz = isValidTimezone(timeZone) ? timeZone : 'UTC'
  let guess = Date.UTC(year, month - 1, day, hour, minute, second)
  for (let i = 0; i < 4; i += 1) {
    const p = getZonedParts(guess, tz)
    const renderedAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
    const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second)
    const diff = targetAsUtc - renderedAsUtc
    if (diff === 0) break
    guess += diff
  }
  return guess
}

function addCalendarDays({ year, month, day }, deltaDays) {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays))
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  }
}

export function parseRunAtToMs(runAtIso, timeZone) {
  const raw = String(runAtIso || '').trim()
  if (!raw) return 0
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw)) {
    const parsed = Date.parse(raw)
    return Number.isFinite(parsed) ? parsed : 0
  }
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?/)
  if (m) {
    return zonedWallClockToUtcMs(
      {
        year: Number(m[1]),
        month: Number(m[2]),
        day: Number(m[3]),
        hour: Number(m[4]),
        minute: Number(m[5]),
        second: Number(m[6] || 0),
      },
      timeZone,
    )
  }
  const fallback = Date.parse(raw)
  return Number.isFinite(fallback) ? fallback : 0
}

export function normalizeScheduleInput(input = {}, existing = null) {
  const frequency = VALID_FREQUENCIES.includes(input.frequency)
    ? input.frequency
    : (existing?.frequency || 'daily')

  const clampInt = (val, min, max, fallback) => {
    const n = Number(val)
    if (!Number.isFinite(n)) return fallback
    return Math.max(min, Math.min(max, Math.floor(n)))
  }

  const hour = clampInt(input.hour !== undefined ? input.hour : existing?.hour, 0, 23, 9)
  const minute = clampInt(input.minute !== undefined ? input.minute : existing?.minute, 0, 59, 0)
  const weekday = clampInt(input.weekday !== undefined ? input.weekday : existing?.weekday, 0, 6, 1)
  const rawTz = String(input.timezone !== undefined ? input.timezone : (existing?.timezone || 'Asia/Shanghai')).trim()
  const timezone = isValidTimezone(rawTz) ? rawTz : getDefaultTimezone()
  const runAtIso = String(input.runAtIso !== undefined ? input.runAtIso : (input.runAt !== undefined ? input.runAt : (existing?.runAtIso || ''))).trim()
  const agentId = String(input.agentId !== undefined ? input.agentId : (existing?.agentId || '')).trim()

  if (runAtIso !== String(existing?.runAtIso || '')) assertMaxLength('runAtIso', runAtIso, MAX_RUN_AT_CHARS)
  if (agentId !== String(existing?.agentId || '')) assertMaxLength('agentId', agentId, MAX_AGENT_REF_CHARS)

  const enabled = input.enabled !== undefined ? Boolean(input.enabled) : (existing ? Boolean(existing.enabled) : true)
  const note = String(input.note !== undefined ? input.note : (existing?.note || '')).trim().slice(0, 200)

  if (frequency === 'once' && !runAtIso) {
    throw new Error('单次定时必须指定运行日期与时间（runAtIso）')
  }
  if (frequency === 'once' && !parseRunAtToMs(runAtIso, timezone)) {
    throw new Error(`无法解析单次定时时间：${runAtIso}`)
  }

  // #61 target + retry policy. Old rows (and callers that never send these fields) stay card / no retry.
  const rawTarget = input.target !== undefined && input.target !== null && input.target !== ''
    ? String(input.target).trim()
    : (existing?.target || 'card')
  if (!SCHEDULE_TARGETS.includes(rawTarget)) throw new Error(`调度目标只能是 card（任务卡）或 topic（话题），收到：${clampText(rawTarget, 40)}`)
  const target = rawTarget
  let todoId = String(input.todoId !== undefined ? input.todoId : (existing?.todoId || '')).trim()
  let topicId = String(input.topicId !== undefined ? input.topicId : (existing?.topicId || '')).trim()
  if (target === 'card') topicId = ''
  else todoId = ''
  const retryAfter = normalizeRetryAfter(input.retryAfter !== undefined ? input.retryAfter : (existing?.retryAfter || ''))
  const failLimitRaw = input.failLimit !== undefined ? input.failLimit : existing?.failLimit
  const failLimit = clampInt(failLimitRaw, 1, MAX_SCHEDULE_FAIL_LIMIT, DEFAULT_SCHEDULE_FAIL_LIMIT)

  return {
    projectId: String(input.projectId !== undefined ? input.projectId : (existing?.projectId || '')).trim(),
    target,
    todoId,
    topicId,
    retryAfter,
    failLimit,
    frequency,
    hour,
    minute,
    weekday,
    runAtIso,
    timezone,
    agentId,
    enabled,
    note,
  }
}

export function computeNextRunAt(schedule, fromMs = Date.now()) {
  if (!schedule || !schedule.enabled) return 0
  const tz = isValidTimezone(schedule.timezone) ? schedule.timezone : getDefaultTimezone()
  const frequency = schedule.frequency || 'daily'
  const minute = Math.max(0, Math.min(59, Number(schedule.minute) || 0))
  const hour = Math.max(0, Math.min(23, Number(schedule.hour) || 0))
  const weekday = Math.max(0, Math.min(6, Number(schedule.weekday) || 0))

  if (frequency === 'once') {
    const target = parseRunAtToMs(schedule.runAtIso, tz)
    if (!target) return 0
    return target
  }

  // Advance by 1 second so we never re-trigger the exact current slot; missed cycles never pile up.
  const probeMs = fromMs + 1000
  const nowParts = getZonedParts(probeMs, tz)

  if (frequency === 'hourly') {
    let candidate = zonedWallClockToUtcMs(
      { year: nowParts.year, month: nowParts.month, day: nowParts.day, hour: nowParts.hour, minute, second: 0 },
      tz,
    )
    if (candidate <= fromMs) {
      const nextHourMs = probeMs + 60 * 60 * 1000
      const p2 = getZonedParts(nextHourMs, tz)
      candidate = zonedWallClockToUtcMs(
        { year: p2.year, month: p2.month, day: p2.day, hour: p2.hour, minute, second: 0 },
        tz,
      )
      if (candidate <= fromMs) candidate += 60 * 60 * 1000
    }
    return candidate
  }

  if (frequency === 'daily') {
    let candidate = zonedWallClockToUtcMs(
      { year: nowParts.year, month: nowParts.month, day: nowParts.day, hour, minute, second: 0 },
      tz,
    )
    if (candidate <= fromMs) {
      const tomorrow = addCalendarDays(nowParts, 1)
      candidate = zonedWallClockToUtcMs({ ...tomorrow, hour, minute, second: 0 }, tz)
    }
    return candidate
  }

  if (frequency === 'weekly') {
    const deltaDays = (weekday - nowParts.weekday + 7) % 7
    let dateParts = addCalendarDays(nowParts, deltaDays)
    let candidate = zonedWallClockToUtcMs({ ...dateParts, hour, minute, second: 0 }, tz)
    if (candidate <= fromMs) {
      dateParts = addCalendarDays(nowParts, deltaDays === 0 ? 7 : deltaDays + 7)
      candidate = zonedWallClockToUtcMs({ ...dateParts, hour, minute, second: 0 }, tz)
    }
    return candidate
  }

  return 0
}

export function formatScheduleRuleLabel(schedule) {
  if (!schedule) return ''
  const hh = String(schedule.hour ?? 9).padStart(2, '0')
  const mm = String(schedule.minute ?? 0).padStart(2, '0')
  switch (schedule.frequency) {
    case 'hourly':
      return `每小时 :${mm}`
    case 'daily':
      return `每天 ${hh}:${mm}`
    case 'weekly':
      return `每${WEEKDAY_NAMES_ZH[schedule.weekday] || '周一'} ${hh}:${mm}`
    case 'once': {
      const raw = String(schedule.runAtIso || '').replace('T', ' ').slice(0, 16)
      return raw ? `单次 ${raw}` : '单次执行'
    }
    default:
      return `每天 ${hh}:${mm}`
  }
}


// ---- #61 target / retry policy helpers ----

// '' = never retry; 'HH:mm' = retry at that wall-clock time (schedule timezone) after a quota-class failure;
// 'quota-recovered' = retry once the quota probe lets it through (15 min doubling backoff between checks).
export function normalizeRetryAfter(value) {
  const v = String(value ?? '').trim()
  if (!v) return ''
  if (v === RETRY_AFTER_QUOTA) return v
  const m = v.match(/^(\d{1,2}):(\d{2})$/)
  if (m) {
    const hhmm = `${m[1].padStart(2, '0')}:${m[2]}`
    if (HHMM_RE.test(hhmm)) return hhmm
  }
  throw new Error(`重试策略只能是空（不重试）、HH:mm（如 06:00）或 ${RETRY_AFTER_QUOTA}，收到：${clampText(v, 40)}`)
}

// Called by the orchestrator after normalizeScheduleInput: the target must exist (and a topic must be live).
// Third arg { existing, input } (the stored row and the raw save payload):
//  - an archived topic target is only accepted when an existing rule stays / goes disabled and the payload does not
//    name that topicId itself (e.g. the list toggle `{ id, enabled: false }`); creating, enabling, or an edit form that
//    submits the archived topicId is refused, so "saved but can never be enabled" cannot happen silently;
//  - retargeting an existing rule (other target kind or other topic / card) moves projectId to the new target's project;
//  - `targetFix` clears a stale "target archived / deleted" auto-disable reason (and its `disabled: …` lastStatus) once
//    the rule points at a live target again, even if it is saved still disabled.
export function assertScheduleTarget(normalized, { getTodo, getTopic }, { existing = null, input = null } = {}) {
  const retargeted = Boolean(existing) && (
    existing.target !== normalized.target
    || (normalized.target === 'topic' ? existing.topicId !== normalized.topicId : existing.todoId !== normalized.todoId))
  if (normalized.target === 'topic') {
    if (!normalized.topicId) throw new Error('话题级调度必须指定 topicId')
    const topic = getTopic(normalized.topicId)
    if (!topic) throw new Error(`Topic not found: ${normalized.topicId}`)
    if (topic.archived) {
      if (!existing || normalized.enabled) throw new Error('目标话题已归档，不能为它创建或启用定时推进')
      const named = Boolean(input) && input.topicId !== undefined && input.topicId !== null
      if (named || retargeted) throw new Error('目标话题已归档，不能把定时保存到已归档话题：请改选一个未归档话题后再保存')
    }
    const projectId = retargeted ? (topic.projectId || '') : (normalized.projectId || topic.projectId || '')
    return { topic, projectId, targetFix: topic.archived ? {} : staleTargetFix(existing) }
  }
  if (!normalized.todoId) throw new Error('todoId 不能为空')
  const todo = getTodo(normalized.todoId)
  if (!todo) throw new Error(`Todo not found: ${normalized.todoId}`)
  const projectId = retargeted ? (todo.projectId || '') : (normalized.projectId || todo.projectId)
  return { todo, projectId, targetFix: staleTargetFix(existing) }
}

// The two auto-disable reasons the runner writes when a topic target goes away
// (topicGoneReason below); only these are "target invalid" — quota / failure-limit reasons are left alone.
export const SCHEDULE_TARGET_GONE_REASONS = Object.freeze([
  '目标话题已归档，调度已自动停用',
  '目标话题不存在（已删除），调度已自动停用',
])

export function isScheduleTargetGoneReason(reason) {
  return SCHEDULE_TARGET_GONE_REASONS.includes(String(reason || '').trim())
}

function staleTargetFix(existing) {
  if (!existing || !isScheduleTargetGoneReason(existing.disabledReason)) return {}
  const status = String(existing.lastStatus || '')
  const m = /^disabled\s*:\s*([\s\S]*)$/.exec(status)
  return { disabledReason: '', ...(m && isScheduleTargetGoneReason(m[1]) ? { lastStatus: '' } : {}) }
}

export function scheduleBackoffMs(attempt = 0) {
  const n = Math.max(0, Math.floor(Number(attempt) || 0))
  return Math.min(SCHEDULE_BACKOFF_MAX_MS, SCHEDULE_BACKOFF_BASE_MS * 2 ** Math.min(n, 20))
}

// When to retry after a quota-class failure at `failedAtMs`. afterProbe = the retry time already came and the probe
// said "not yet": from then on it is backoff checks for both policies.
export function computeRetryAt(schedule, failedAtMs, { probeChecks = 0, afterProbe = false } = {}) {
  const ra = String(schedule?.retryAfter || '')
  if (!ra) return 0
  if (ra === RETRY_AFTER_QUOTA || afterProbe) return failedAtMs + scheduleBackoffMs(probeChecks)
  const [hour, minute] = ra.split(':').map(Number)
  return computeNextRunAt({ frequency: 'daily', hour, minute, timezone: schedule.timezone, enabled: true }, failedAtMs)
}

// User-visible times in audit text: Asia/Shanghai, 24 h, date + minute (e.g. 2026-12-11 06:00). Machine fields
// (retry_at etc.) stay epoch ms.
export function formatShanghaiMinute(ms) {
  const p = getZonedParts(Number(ms), 'Asia/Shanghai')
  const pad = n => String(n).padStart(2, '0')
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`
}

export function formatRetryAfterLabel(retryAfter) {
  const ra = String(retryAfter || '')
  if (!ra) return '不重试'
  if (ra === RETRY_AFTER_QUOTA) return '额度恢复后重试'
  return `额度/限流失败则 ${ra} 后重试`
}

// Error classification goes through failure-classifier (no string matching here); quota = out of quota / throttled.
export function classifyScheduleFailure(input) {
  const obj = input && typeof input === 'object' ? input : { error: String(input ?? '') }
  const rawCode = String(obj.code || obj.errorCode || '')
  const text = String(obj.message || obj.error || '')
  const cls = classifyHarnessFailure({ code: rawCode || undefined, error: text })
  const quota = QUOTA_FAILURE_CODES.includes(cls.code) || QUOTA_FAILURE_CODES.includes(rawCode)
  const code = cls.code === 'unknown' && rawCode ? rawCode : cls.code
  return { code, remedy: cls.remedy, matchedRuleId: cls.matchedRuleId, quota, error: clampText(text, 300) }
}

export function scheduleWakeContent(schedule) {
  return `定时推进：${schedule.note || '按计划继续推进本话题的工作'}（计划 ${formatScheduleRuleLabel(schedule)}）`
}

// Retry policy / topic target opt into the consecutive-failure limit; a legacy card schedule (no retry policy)
// keeps its original behaviour: it never auto-disables on failures.
export function scheduleFailLimited(schedule) {
  return schedule?.target === 'topic' || Boolean(schedule?.retryAfter)
}

const QUOTA_REMEDY = HARNESS_FAILURE_RULES.find(r => r.code === 'provider_quota_exceeded')?.remedy || ''

// The trigger / tick logic behind orchestrator.triggerSchedule / tickSchedules. Rides the existing schedule poll
// loop (no timer of its own). All kernel effects come in through deps so the policy is testable in isolation.
export function createScheduleRunner({
  db,
  startBuild,
  sendTopicMessage,
  emit = () => {},
  chiefAgentFor = () => null,
  builderAgentFor = () => null,
  quotaPaused = () => false,
  probeQuota = async () => ({ recovered: false, detail: '未配置额度探测' }),
  canAutoRun = () => true,
  isStopping = () => false,
}) {
  const targetIdOf = sch => (sch.target === 'topic' ? sch.topicId : sch.todoId)

  function audit(sch, at, { kind, result, quotaBackoff = false, errorCode = '', remedy = '', detail = '' }) {
    return db.appendScheduleRun({ scheduleId: sch.id, target: sch.target, targetId: targetIdOf(sch), at, kind, result, quotaBackoff, errorCode, remedy, detail })
  }

  function save(sch, patch) {
    const updated = db.saveSchedule({ id: sch.id, ...patch })
    if (patch.enabled === false && patch.disabledReason) emit('core.schedule.disabled', { schedule: updated, reason: patch.disabledReason })
    return updated
  }

  function targetAgent(sch) {
    if (sch.target === 'topic') {
      const topic = db.getTopic(sch.topicId)
      return topic ? chiefAgentFor(topic) : null
    }
    const todo = db.getTodo(sch.todoId)
    return todo ? builderAgentFor(todo, sch.agentId) : null
  }

  // Probe before a retry. The #75 quota gate is the kernel's record of exhaustion: not paused → go; paused → the
  // quota probe decides.
  async function quotaReady(sch, now) {
    const agent = targetAgent(sch)
    if (!agent) return { ready: true, detail: '目标没有可探测的 Agent' }
    const name = agent.name || agent.id
    if (!quotaPaused(agent, now)) return { ready: true, detail: `${name} 额度闸门未暂停` }
    let res
    try {
      res = await probeQuota(agent)
    } catch (err) {
      res = { recovered: false, detail: `探测失败：${String(err?.message || err)}` }
    }
    return { ready: Boolean(res?.recovered), detail: clampText(`${name} 额度暂停中；探测：${String(res?.detail || '')}`, 300) }
  }

  function disabledPatch(reason) {
    return { enabled: false, nextRunAt: 0, retryAt: 0, checkAt: 0, disabledReason: reason }
  }

  function topicGoneReason(topic) {
    // Same strings as SCHEDULE_TARGET_GONE_REASONS (saveSchedule clears them on retarget).
    return topic ? SCHEDULE_TARGET_GONE_REASONS[0] : SCHEDULE_TARGET_GONE_REASONS[1]
  }

  async function deferRetry(sch, now, detail) {
    const probeChecks = Number(sch.probeChecks || 0) + 1
    if (probeChecks >= MAX_SCHEDULE_PROBE_CHECKS) {
      const reason = `额度探测 ${probeChecks} 次仍未恢复，已自动停用（${clampText(detail, 120)}）`
      audit(sch, now, { kind: 'probe', result: 'disabled', quotaBackoff: true, errorCode: 'provider_quota_exceeded', remedy: QUOTA_REMEDY, detail: reason })
      const updated = save(sch, { ...disabledPatch(reason), probeChecks, lastRunAt: now, lastStatus: 'disabled: 额度未恢复' })
      emit('core.schedule.triggered', { schedule: updated, status: 'quota-wait' })
      return { schedule: updated, status: 'quota-wait', disabled: true }
    }
    const retryAt = computeRetryAt(sch, now, { probeChecks, afterProbe: true })
    audit(sch, now, { kind: 'probe', result: 'denied', quotaBackoff: true, detail: `${detail}；下次探测 ${formatShanghaiMinute(retryAt)}` })
    const updated = save(sch, { probeChecks, retryAt, lastStatus: 'quota-wait' })
    emit('core.schedule.triggered', { schedule: updated, status: 'quota-wait' })
    return { schedule: updated, status: 'quota-wait' }
  }

  async function fireCard(sch) {
    try {
      const res = await startBuild({ todoId: sch.todoId, ...(sch.agentId ? { agentId: sch.agentId } : {}), auto: true })
      const result = res?.alreadyRunning ? 'already-running' : res?.quotaPaused ? 'quota-paused' : res?.queued ? 'queued' : 'started'
      return {
        status: 'triggered',
        result,
        quotaBackoff: Boolean(res?.quotaPaused),
        watch: !res?.alreadyRunning,
        detail: res?.quotaPaused ? '执行 Agent 全部模型配置在额度冷却中：卡已进入构建队列，等额度闸门解除后出队' : '',
      }
    } catch (err) {
      return {
        status: `error: ${String(err?.message || err).slice(0, 120)}`,
        result: 'failed',
        failure: classifyScheduleFailure(err),
      }
    }
  }

  async function fireTopic(sch, now, { probed = false } = {}) {
    const topic = db.getTopic(sch.topicId)
    if (!topic || topic.archived) {
      const reason = topicGoneReason(topic)
      return { status: `disabled: ${reason}`, result: 'disabled', disable: reason }
    }
    const content = scheduleWakeContent(sch)
    const chief = chiefAgentFor(topic)
    const autoRun = Boolean(topic.autopilot) && canAutoRun()
    // A retry the probe already let through skips this check (the probe is the newer signal than the cooldown).
    if (autoRun && chief && !probed && quotaPaused(chief, now)) {
      return {
        status: 'quota-wait',
        result: 'quota-wait',
        quotaBackoff: true,
        failure: {
          code: 'provider_quota_exceeded',
          remedy: QUOTA_REMEDY,
          quota: true,
          error: `总管 ${chief.name || chief.id} 的全部模型配置都在额度冷却中，本次未发送唤醒`,
        },
      }
    }
    const wakeKey = `schedule:${sch.id}:${now}`
    const row = db.appendWakeLog({ topicId: topic.id, todoId: '', trigger: 'schedule', status: 'pending', summary: content, wakeKey, at: now })
    if (row.duplicate) return { status: 'duplicate', result: 'duplicate', wakeId: row.id, detail: `${wakeKey} 仍有未结算的投递` }
    emit('core.wake', { topicId: topic.id, todoId: '', trigger: 'schedule', scheduleId: sch.id, wakeKey })
    const meta = { automatedWake: true, trigger: 'schedule', scheduleId: sch.id, wakeKey, wakeId: row.id }
    if (!autoRun) {
      const why = topic.autopilot ? '内核未连接引擎' : '话题未开 AUTO'
      const msg = db.appendTopicMessage(topic.id, {
        role: 'system',
        content: `${content}\n${why}：已记下这次唤醒，等你处理，不会自动开跑。`,
        meta: { ...meta, kind: 'schedule_wake', queued: true },
        createdAt: now,
      })
      emit('core.topic.message', { topicId: topic.id, message: msg })
      return { status: 'queued', result: 'queued', wakeId: row.id, detail: why }
    }
    db.updateWakeLog(row.id, { attempts: 1, attemptedAt: now })
    try {
      const res = await sendTopicMessage({ topicId: topic.id, content, meta })
      if (isStopping()) return
      if (res && !res.queued) db.updateWakeLog(row.id, { status: 'delivered' }, { from: 'pending' })
      return { status: 'triggered', result: res?.queued ? 'queued-behind-run' : 'delivered', wakeId: row.id, watch: true }
    } catch (err) {
      if (isStopping()) return
      db.updateWakeLog(row.id, { status: 'dropped' }, { from: 'pending' })
      return {
        status: `error: ${String(err?.message || err).slice(0, 120)}`,
        result: 'failed',
        wakeId: row.id,
        failure: classifyScheduleFailure(err),
      }
    }
  }

  // Failure bookkeeping shared by a failed trigger and a failed outcome seen later by the check pass.
  function failurePatch(sch, now, failure) {
    const limited = scheduleFailLimited(sch)
    const failCount = limited ? Number(sch.failCount || 0) + 1 : Number(sch.failCount || 0)
    const patch = { failCount, lastError: failure.error || '', lastErrorCode: failure.code || '', lastRemedy: failure.remedy || '' }
    if (limited && failCount >= sch.failLimit) {
      return { ...patch, ...disabledPatch(`连续失败 ${failCount}/${sch.failLimit} 次（最近：${failure.code || 'unknown'}），已自动停用`), disabled: true }
    }
    const retryAt = failure.quota && sch.retryAfter ? computeRetryAt(sch, now) : 0
    return { ...patch, retryAt, probeChecks: 0 }
  }

  async function trigger(scheduleId, now = Date.now(), { mode = 'regular' } = {}) {
    if (isStopping()) return
    const sch = db.getSchedule(scheduleId)
    if (!sch) throw new Error(`Schedule not found: ${scheduleId}`)
    const retry = mode === 'retry'
    let probeDetail = ''
    if (retry) {
      const q = await quotaReady(sch, now)
      if (isStopping()) return
      if (!q.ready) return deferRetry(sch, now, q.detail)
      probeDetail = q.detail
    }
    const out = sch.target === 'topic' ? await fireTopic(sch, now, { probed: retry }) : await fireCard(sch, now)
    if (isStopping()) return
    const isOnce = sch.frequency === 'once'
    let patch
    if (out.disable) {
      patch = disabledPatch(out.disable)
    } else {
      // Regular cadence exactly as before: once → off, recurring → next wall-clock slot (no backfill).
      const enabled = isOnce ? false : sch.enabled
      patch = { enabled, nextRunAt: enabled ? computeNextRunAt({ ...sch, enabled: true }, now) : 0, retryAt: 0, checkAt: 0 }
      if (out.failure) {
        const fp = failurePatch(sch, now, out.failure)
        delete fp.disabled
        patch = { ...patch, ...fp }
        if (patch.retryAt && isOnce && patch.enabled === false && !patch.disabledReason) patch.enabled = true
      } else if (out.watch) {
        patch.checkAt = now
      }
      if (out.wakeId) patch.lastWakeId = out.wakeId
      if (!retry) patch.probeChecks = 0
    }
    const updated = save(sch, { ...patch, lastRunAt: now, lastStatus: out.status })
    audit(sch, now, {
      kind: retry ? 'retry' : 'trigger',
      result: out.result,
      quotaBackoff: Boolean(out.quotaBackoff || out.failure?.quota),
      errorCode: out.failure?.code || '',
      remedy: out.failure?.remedy || '',
      detail: [probeDetail && `重试前探测：${probeDetail}`, out.detail, out.failure?.error, updated.disabledReason && !sch.disabledReason ? updated.disabledReason : '', updated.retryAt ? `将于 ${formatShanghaiMinute(updated.retryAt)} 重试` : ''].filter(Boolean).join('；'),
    })
    emit('core.schedule.triggered', { schedule: updated, status: out.status })
    return { schedule: updated, status: out.status }
  }

  function checkCard(sch) {
    const todo = db.getTodo(sch.todoId)
    if (!todo) return { result: 'gone', detail: '任务卡已不存在' }
    if (CARD_RUNNING_PHASES.has(todo.phase)) return null
    if (todo.phase === 'failed' && Number(todo.updatedAt || 0) >= sch.checkAt) {
      return { failure: classifyScheduleFailure({ error: todo.lastError || '构建失败' }) }
    }
    return { result: 'succeeded', detail: `任务卡进入 ${todo.phase}` }
  }

  function checkTopic(sch) {
    const topic = db.getTopic(sch.topicId)
    if (!topic) return { result: 'gone', detail: '话题已不存在' }
    const listed = db.listTopicMessages(topic.id, { limit: 40 })
    const msgs = Array.isArray(listed) ? listed : (listed?.messages || [])
    const failed = [...msgs].reverse().find(m => m.role === 'system' && m.meta?.role !== 'executor' && m.meta?.kind === 'run_failed' && Number(m.createdAt || 0) >= sch.checkAt)
    if (failed) return { failure: classifyScheduleFailure({ code: failed.meta.errorCode, error: failed.meta.error || failed.content }) }
    const wake = sch.lastWakeId ? db.getWakeLog(sch.lastWakeId) : null
    if (wake?.status === 'settled') return { result: 'succeeded', detail: '总管已完成这一轮推进' }
    if (topic.running || wake?.status === 'pending' || wake?.status === 'delivered') return null
    return { result: 'dropped', detail: '唤醒被停止或放弃（未见失败记录）' }
  }

  // Outcome of earlier triggers (a build / a Chief turn runs long after the trigger returned).
  function checkOutcomes(now) {
    for (const sch of db.listSchedules({ pendingCheck: true })) {
      let res = sch.target === 'topic' ? checkTopic(sch) : checkCard(sch)
      if (!res) {
        if (now - sch.checkAt < SCHEDULE_CHECK_TIMEOUT_MS) continue
        res = { result: 'unknown', detail: `触发后 ${Math.round(SCHEDULE_CHECK_TIMEOUT_MS / 3600000)} 小时仍未结束，停止跟踪` }
      }
      if (res.failure) {
        const fp = failurePatch(sch, now, res.failure)
        const disabled = Boolean(fp.disabled)
        delete fp.disabled
        const patch = { ...fp, checkAt: 0 }
        if (!disabled && fp.retryAt && !sch.enabled) {
          if (sch.frequency === 'once' && !sch.disabledReason) patch.enabled = true // once: keep alive for its retry
          else patch.retryAt = 0
        }
        const updated = save(sch, patch)
        audit(sch, now, {
          kind: 'outcome',
          result: disabled ? 'failed-disabled' : 'failed',
          quotaBackoff: Boolean(res.failure.quota && updated.retryAt),
          errorCode: res.failure.code,
          remedy: res.failure.remedy,
          detail: [res.failure.error, disabled ? updated.disabledReason : '', updated.retryAt ? `将于 ${formatShanghaiMinute(updated.retryAt)} 重试` : ''].filter(Boolean).join('；'),
        })
        continue
      }
      const ok = res.result === 'succeeded'
      save(sch, { checkAt: 0, ...(ok ? { failCount: 0, probeChecks: 0, lastError: '', lastErrorCode: '', lastRemedy: '' } : {}) })
      audit(sch, now, { kind: 'outcome', result: res.result, detail: res.detail || '' })
    }
  }

  // An archived / deleted topic switches its schedules off right away (not only at their next run).
  function sweepTopicTargets(now) {
    for (const sch of db.listSchedules({ target: 'topic', enabled: true })) {
      const topic = db.getTopic(sch.topicId)
      if (topic && !topic.archived) continue
      const reason = topicGoneReason(topic)
      save(sch, disabledPatch(reason))
      audit(sch, now, { kind: 'sweep', result: 'disabled', detail: reason })
    }
  }

  async function tick(now = Date.now()) {
    if (isStopping()) return []
    sweepTopicTargets(now)
    checkOutcomes(now)
    const results = []
    for (const sch of db.listDueSchedules(now)) {
      const regular = sch.nextRunAt > 0 && sch.nextRunAt <= now
      const result = await trigger(sch.id, now, { mode: regular ? 'regular' : 'retry' })
      if (isStopping()) break
      results.push(result)
    }
    return results
  }

  return { trigger, tick, checkOutcomes, sweepTopicTargets, quotaReady }
}
