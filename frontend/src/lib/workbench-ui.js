import { t as translate } from './i18n/index.js'
import { SYSTEM_FAILURE_CONTENT_RE, AUTO_WAKE_PREFIX_RE, LEGACY_AUTO_WAKE_RE, LEGACY_SCHED_WAKE_RE, WAKE_SEGMENT_HEADER_RE, WAKE_CARD_NUM_RE, SCHEDULE_PREFIX_RE } from './i18n/zh.js'
// #40 Workbench UI pure helpers (no JSX/DOM so `node --test` can import them directly):
// - Human-friendly model display name stripping verbose routing prefixes
// - Consecutive system failure grouping for collapsible chat failure summaries
// - Compact composer context capsule formatting

const MODEL_TAG_SUFFIX_RE = /^(?:\d+(?:\.\d+)?[bm]|latest|free|thinking|fast|preview|beta|alpha|mini|lite|nano|pro|flash|q\d[\w.-]*|fp\d+|bf\d+|int\d+)$/i


const WAKE_TRIGGER_META = {
  build_completed: { get label() { return translate('workbenchUi.buildComplete') }, tone: 'neutral' },
  build_failed: { get label() { return translate('workbenchUi.buildFailed') }, tone: 'warn' },
  gate_failed: { get label() { return translate('workbenchUi.testGateFailed') }, tone: 'warn' },
  deliverable_insufficient: { get label() { return translate('workbenchUi.deliveryEvidenceNeeded') }, tone: 'warn' },
  review_approved: { get label() { return translate('workbenchUi.independentReviewPassed') }, tone: 'success' },
  review_changes_requested: { get label() { return translate('workbenchUi.changesRequested') }, tone: 'neutral' },
  review_inconclusive: { get label() { return translate('workbenchUi.reviewVerdictPending') }, tone: 'warn' },
  rework_limit_reached: { get label() { return translate('workbenchUi.reworkLimitReached') }, tone: 'warn' },
  review_failed: { get label() { return translate('workbenchUi.independentReviewFailed') }, tone: 'warn' },
  review_stale: { get label() { return translate('workbenchUi.reviewExpired') }, tone: 'warn' },
  merged: { get label() { return translate('workbenchUi.mergedToMain') }, tone: 'success' },
  completed: { get label() { return translate('workbenchUi.accepted') }, tone: 'success' },
  merge_failed: { get label() { return translate('workbenchUi.mergeToMainFailed') }, tone: 'warn' },
  plan_ready: { get label() { return translate('workbenchUi.planReady') }, tone: 'neutral' },
  ask_user: { get label() { return translate('workbenchUi.decisionNeeded') }, tone: 'neutral' },
  stall_resweep: { get label() { return translate('workbenchUi.stallWarning') }, tone: 'warn' },
  stall_healed: { get label() { return translate('workbenchUi.stallRecovery') }, tone: 'neutral' },
  gate_resweep: { get label() { return translate('workbenchUi.actionNeededAtCheckpoint') }, tone: 'neutral' },
  schedule: { get label() { return translate('workbenchUi.scheduledWake') }, tone: 'neutral' },
  update: { get label() { return translate('workbenchUi.statusUpdate') }, tone: 'neutral' },
}

/**
 * Strip verbose routing/gateway prefixes from a raw model identifier for compact UI display,
 * keeping the canonical readable model name (full string stays in `title` tooltip).
 *
 * Examples:
 * - `custom:demo-gw:factory/claude-sonnet-4-5` -> `claude-sonnet-4-5`
 * - `custom:openrouter/anthropic/claude-3.7-sonnet` -> `claude-3.7-sonnet`
 * - `custom:demo:ctx-200k` -> `ctx-200k`
 * - `openai/gpt-5.4` -> `gpt-5.4`
 * - `anthropic:claude-opus-4-6` -> `claude-opus-4-6`
 * - `qwen2.5:14b` -> `qwen2.5:14b` (preserves parameter-size tag)
 */
export function formatModelDisplayName(rawModel) {
  const raw = String(rawModel || '').trim()
  if (!raw) return ''

  let s = raw
  // Unwrap JSON-encoded ACP option tuples like `["deepseek-account","deepseek-v4-pro"]`.
  if (s.startsWith('[') && s.endsWith(']')) {
    try {
      const tuple = JSON.parse(s)
      if (Array.isArray(tuple) && tuple.length >= 2 && tuple.every(x => typeof x === 'string' && x.trim())) {
        s = tuple[tuple.length - 1].trim()
      }
    } catch {}
  }
  // Strip leading `custom:` prefix (used by custom/proxy provider configs).
  const hadCustomPrefix = /^custom:/i.test(s)
  if (hadCustomPrefix) {
    s = s.replace(/^custom:/i, '')
  }

  // If slash-separated routing segments exist (e.g. `demo-gw:factory/claude-sonnet-4-5` or
  // `openrouter/anthropic/claude-3.7-sonnet`), keep the last non-empty path segment.
  if (s.includes('/')) {
    const parts = s.split('/').map(p => p.trim()).filter(Boolean)
    if (parts.length > 0) {
      s = parts[parts.length - 1]
    }
  }

  // Strip colon-separated provider/route prefix(es) like `demo:ctx-200k` or `openai:gpt-5.4`,
  // while preserving Ollama-style size/variant tags like `qwen2.5:14b` or `llama3.3:latest`.
  while (s.includes(':')) {
    const idx = s.indexOf(':')
    const left = s.slice(0, idx).trim()
    const right = s.slice(idx + 1).trim()
    if (!right) {
      s = left
      break
    }
    if (!left) {
      s = right
      break
    }
    if (!right.includes(':') && MODEL_TAG_SUFFIX_RE.test(right)) {
      break
    }
    s = right
  }

  return s || raw
}

/**
 * Determine whether a topic message is a system failure / error record eligible for
 * consecutive-failure collapsing in the Chief conversation stream.
 */
export function isSystemFailureMessage(msg) {
  if (!msg || msg.role !== 'system') return false
  const meta = msg.meta && typeof msg.meta === 'object' ? msg.meta : null
  if (meta) {
    if (meta.kind === 'run_failed' || meta.kind === 'error') return true
    if (meta.errorCode || meta.remedy || meta.error) return true
  }
  const content = String(msg.content || '').trim()
  return SYSTEM_FAILURE_CONTENT_RE.test(content)
}

/**
 * Collapse consecutive runs of >= 2 system failure messages into a single expandable group,
 * while keeping isolated single failures and all user/assistant/info messages directly visible.
 * Original `index` into `messages` is preserved on every item so reply-duration and label logic
 * continue to align with the underlying message array.
 */
export function groupTopicMessages(messages) {
  const list = Array.isArray(messages) ? messages : []
  const out = []
  let i = 0
  while (i < list.length) {
    const msg = list[i]
    if (!isSystemFailureMessage(msg)) {
      out.push({ type: 'message', msg, index: i })
      i += 1
      continue
    }
    const run = []
    while (i < list.length && isSystemFailureMessage(list[i])) {
      run.push({ msg: list[i], index: i })
      i += 1
    }
    if (run.length === 1) {
      out.push({ type: 'message', msg: run[0].msg, index: run[0].index })
    } else {
      const firstId = run[0].msg.id || `idx-${run[0].index}`
      const lastMsg = run[run.length - 1].msg
      const latestErrorCode = lastMsg?.meta?.errorCode ? String(lastMsg.meta.errorCode) : ''
      out.push({
        type: 'failure-group',
        id: `fail-group-${firstId}`,
        items: run,
        latestMsg: lastMsg,
        latestErrorCode,
      })
    }
  }
  return out
}

/**
 * Format compact composer-bar context capsule label & detailed hover title.
 */
export function formatComposerContextLabel(contextStatus) {
  const cs = contextStatus && typeof contextStatus === 'object' ? contextStatus : {}
  if (cs.known && cs.contextUsed != null) {
    return {
      text: `${cs.percent}% · ${cs.windowLabel}`,
      shortText: `${cs.percent}%`,
      title: translate('workbenchUi.contextTokensUsedTokensThreshold', { first: Number(cs.contextWindow).toLocaleString(), second: Number(cs.contextUsed).toLocaleString(), percent: cs.percent, thresholdPercent: cs.thresholdPercent }),
    }
  }
  if (cs.known) {
    return {
      text: `${cs.windowLabel}`,
      shortText: `${cs.windowLabel}`,
      title: translate('workbenchUi.contextTokensThreshold', { first: Number(cs.contextWindow).toLocaleString(), thresholdPercent: cs.thresholdPercent }),
    }
  }
  return {
    text: translate('workbenchUi.window'),
    shortText: '—',
    title: translate('workbenchUi.modelContextSizeUnavailableMetaTotalcontexttokens'),
  }
}

/**
 * Determine whether a Chief topic message (or queued steering item) is a kernel-generated
 * automated wake prompt meant for the Chief model rather than a human-authored user message.
 * Keeps `role === 'system'` notices (e.g. AUTO-off schedule alerts) untouched.
 */
export function isAutomatedWakeMessage(msg) {
  if (!msg || typeof msg !== 'object') return false
  if (msg.role && msg.role !== 'user') return false
  if (Array.isArray(msg.meta?.attachments) && msg.meta.attachments.length > 0) return false
  if (msg.meta?.automatedWake) return true
  const raw = String(msg.content ?? msg.text ?? '').trimStart()
  if (!raw) return false
  return LEGACY_AUTO_WAKE_RE.test(raw) || LEGACY_SCHED_WAKE_RE.test(raw)
}

function resolveTodoNumber(todoId, todos) {
  if (!todoId || !todos) return null
  if (typeof todos.get === 'function') {
    const t = todos.get(todoId)
    return t && Number.isFinite(Number(t.number)) ? Number(t.number) : null
  }
  if (Array.isArray(todos)) {
    const t = todos.find(item => item && item.id === todoId)
    return t && Number.isFinite(Number(t.number)) ? Number(t.number) : null
  }
  return null
}

function collectWakeTriggers(meta, raw) {
  const out = []
  const push = v => {
    const key = String(v || '').trim().toLowerCase()
    if (key) out.push(key)
  }
  if (Array.isArray(meta?.entries) && meta.entries.length) {
    for (const entry of meta.entries) {
      if (entry?.trigger) {
        push(entry.trigger)
      } else if (entry?.text) {
        const m = String(entry.text).trimStart().match(AUTO_WAKE_PREFIX_RE)
        if (m) push(m[2])
      }
    }
  }
  if (!out.length && meta?.trigger) push(meta.trigger)
  if (!out.length && raw) {
    for (const m of raw.matchAll(WAKE_SEGMENT_HEADER_RE)) push(m[1])
  }
  if (!out.length && SCHEDULE_PREFIX_RE.test(raw)) push('schedule')
  return out
}

function collectWakeCardTags(meta, raw, todos) {
  const tags = []
  const seen = new Set()
  const addNum = n => {
    if (!Number.isFinite(Number(n)) || Number(n) <= 0) return
    const tag = `#${Number(n)}`
    if (!seen.has(tag)) {
      seen.add(tag)
      tags.push(tag)
    }
  }
  const candidateIds = new Set()
  if (Array.isArray(meta?.entries)) {
    for (const entry of meta.entries) {
      if (entry?.todoId) candidateIds.add(String(entry.todoId))
    }
  }
  if (Array.isArray(meta?.coalescedTodoIds)) {
    for (const id of meta.coalescedTodoIds) {
      if (id) candidateIds.add(String(id))
    }
  }
  if (meta?.todoId) candidateIds.add(String(meta.todoId))
  for (const id of candidateIds) addNum(resolveTodoNumber(id, todos))
  if (raw) {
    for (const m of raw.matchAll(WAKE_CARD_NUM_RE)) addNum(Number(m[1]))
  }
  return { tags, uniqueTodoIds: candidateIds.size }
}

/**
 * Produce a minimal, single-line human-friendly reminder for an automated wake message so the
 * Chief conversation stream does not dump raw machine instructions to the user.
 */
export function summarizeAutomatedWake(msg, todos = null) {
  const meta = msg?.meta && typeof msg.meta === 'object' ? msg.meta : {}
  const raw = String(msg?.content ?? msg?.text ?? '').trim()
  const triggers = collectWakeTriggers(meta, raw)
  const { tags: cardTags, uniqueTodoIds } = collectWakeCardTags(meta, raw, todos)

  const headerMatches = raw ? [...raw.matchAll(WAKE_SEGMENT_HEADER_RE)] : []
  const entryCount = Math.max(
    Number(meta.coalescedCount || 0),
    Array.isArray(meta.entries) ? meta.entries.length : 0,
    headerMatches.length,
    1,
  )

  if (entryCount > 1) {
    const tones = triggers.map(t => (WAKE_TRIGGER_META[t]?.tone || 'neutral'))
    const tone = tones.includes('warn')
      ? 'warn'
      : (tones.length > 0 && tones.every(t => t === 'success') ? 'success' : 'neutral')
    let detail
    if (cardTags.length === 1 && uniqueTodoIds <= 1) {
      detail = translate('workbenchUi.hasUpdates', { first: cardTags[0], entryCount })
    } else if (cardTags.length === 2 && entryCount === 2) {
      detail = translate('workbenchUi.twoUpdates', { value: cardTags.join(translate('punctuation.list')) })
    } else if (cardTags.length > 0) {
      detail = translate('workbenchUi.andMoreUpdates', { first: cardTags.slice(0, 2).join(translate('punctuation.list')), entryCount })
    } else {
      detail = translate('workbenchUi.statusUpdates', { entryCount })
    }
    return {
      trigger: triggers[0] || 'coalesced',
      tone,
      count: entryCount,
      cardTags,
      text: translate('workbenchUi.reminder', { detail }),
    }
  }

  const trigger = triggers[0] || 'update'
  const info = WAKE_TRIGGER_META[trigger] || WAKE_TRIGGER_META.update
  const cardPrefix = cardTags[0] ? `${cardTags[0]} ` : ''
  return {
    trigger,
    tone: info.tone,
    count: 1,
    cardTags,
    text: translate('workbenchUi.reminder2', { cardPrefix, label: info.label }),
  }
}
