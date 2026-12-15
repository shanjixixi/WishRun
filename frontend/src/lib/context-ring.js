import { t as translate } from './i18n/index.js'
// #56 Pure helpers for the Chief conversation's context ring, compaction panel, long-text editor and tool strip
// details. No DOM / React here so `node --test` can import them directly.

/** Ring geometry: radius r inside a (2r + stroke) box; the arc length is fraction × circumference. */
export function ringDash(fraction, r) {
  const f = Number.isFinite(Number(fraction)) ? Math.min(1, Math.max(0, Number(fraction))) : 0
  const circumference = 2 * Math.PI * r
  return { circumference, offset: circumference * (1 - f) }
}

function tokens(n) {
  const v = Number(n)
  if (!Number.isFinite(v) || v < 0) return ''
  if (v >= 1_000_000) return `${Math.round((v / 1_000_000) * 10) / 10}M`
  if (v >= 1000) return `${Math.round(v / 1000)}K`
  return String(Math.round(v))
}

/**
 * What the ring shows for a `contextStatus` (frontend `evaluateContextStatus` shape: known, contextWindow, contextUsed,
 * percent, thresholdPercent, shouldWarn). Three honest modes, never a made-up 0:
 *   used    — window and used known: arc = percent, text `85% · 170K/200K`
 *   window  — window known, used not reported yet: empty arc, text `已用未知 · 200K`
 *   unknown — no window: dashed track, text `窗口未知`
 */
export function contextRingModel(contextStatus) {
  const cs = contextStatus && typeof contextStatus === 'object' ? contextStatus : {}
  const windowTokens = Number(cs.contextWindow)
  const hasWindow = Boolean(cs.known) && Number.isFinite(windowTokens) && windowTokens > 0
  const usedTokens = cs.contextUsed === null || cs.contextUsed === undefined ? NaN : Number(cs.contextUsed)
  // A reported 0 is treated as "not reported": a live session always holds at least its system prompt, and some
  // engine routes (hermes-acp → MiniMax, evidence/k56/live-compact.json) send usage_update{used:0} on every turn.
  const hasUsed = hasWindow && Number.isFinite(usedTokens) && usedTokens > 0 && Number.isFinite(Number(cs.percent))
  const threshold = Number.isFinite(Number(cs.thresholdPercent)) ? Number(cs.thresholdPercent) : 80
  if (!hasWindow) {
    return {
      mode: 'unknown',
      fraction: 0,
      warn: false,
      percentText: '',
      fullText: translate('workbench.windowUnknown'),
      shortText: translate('workbench.windowUnknown'),
      usedText: translate('common.unknown'),
      windowText: translate('common.unknown'),
      thresholdPercent: threshold,
      title: translate('contextRing.contextSizeUnknownClickForDetails'),
    }
  }
  const windowText = tokens(windowTokens)
  if (!hasUsed) {
    return {
      mode: 'window',
      fraction: 0,
      warn: false,
      percentText: '',
      fullText: translate('contextRing.usageUnknown', { windowText }),
      shortText: translate('contextRing.usageUnknown', { windowText }),
      usedText: translate('common.unknown'),
      windowText,
      thresholdPercent: threshold,
      title: translate('contextRing.contextWindowTokensUsagePendingUntil', { value: windowTokens.toLocaleString() }),
    }
  }
  const percent = Number(cs.percent)
  const warn = Boolean(cs.shouldWarn) || percent >= threshold
  const usedText = tokens(usedTokens)
  return {
    mode: 'used',
    fraction: percent / 100,
    warn,
    percentText: `${percent}%`,
    fullText: `${percent}% · ${usedText}/${windowText}`,
    // #56: the split / phone capsule keeps 已用/窗口 visible too (the user asked to see the numbers, not a hover).
    shortText: `${percent}% · ${usedText}/${windowText}`,
    usedText,
    windowText,
    thresholdPercent: threshold,
    title: translate('contextRing.contextTokensThresholdClickForDetails', { first: usedTokens.toLocaleString(), second: windowTokens.toLocaleString(), percent, threshold, fifth: warn ? translate('contextRing.thresholdReachedCompactOrStartA') : '' }),
  }
}

/** `85%（170K）` style figure for a before/after block from the compaction RPC; unknown stays unknown. */
export function formatCompactFigure(f) {
  if (!f || typeof f !== 'object') return translate('common.unknown')
  const pct = f.percent === null || f.percent === undefined ? '' : `${f.percent}%`
  if (!(Number(f.contextUsed) > 0)) return translate('common.unknown')
  return pct ? translate('common.withDetail', { label: pct, detail: tokens(f.contextUsed) }) : tokens(f.contextUsed)
}

/** One-line summary of a finished compaction for the panel. */
export function summarizeCompactResult(res) {
  if (!res || typeof res !== 'object') return ''
  const secs = Number.isFinite(Number(res.durationMs)) ? `${(Number(res.durationMs) / 1000).toFixed(1)}s` : '—'
  const before = formatCompactFigure(res.before)
  const after = res.after?.reported ? formatCompactFigure(res.after) : translate('contextRing.usagePendingUntilTheNextTurn')
  return translate('contextRing.compactedElapsed', { command: res.command || 'compact', secs, before, after })
}

const COMPACT_ERROR_HEADLINES = Object.freeze({
  get COMPACT_UNSUPPORTED() { return translate('workbench.engineDoesNotSupportCompaction') },
  get COMPACT_NO_SESSION() { return translate('contextRing.noSessionToCompact') },
  get COMPACT_IN_PROGRESS() { return translate('contextRing.compactionInProgress') },
  get COMPACT_TOPIC_BUSY() { return translate('contextRing.leadIsRunning') },
  get COMPACT_TIMEOUT() { return translate('contextRing.compactionTimedOut') },
  get COMPACT_FAILED() { return translate('contextRing.compactionFailed') },
})

/** `{ headline, detail, code }` for an RPC error of compact-topic-session (shown as is, never as success). */
export function describeCompactError(err) {
  const code = String(err?.code || '')
  return {
    code,
    headline: COMPACT_ERROR_HEADLINES[code] || translate('contextRing.compactionRequestFailed'),
    detail: String(err?.message || err || translate('contextRing.unknownError')),
  }
}

/** ⌘⇧E (macOS) / Ctrl+Shift+E: toggle the long-text editor. */
export function matchesExpandComposerKey(e) {
  if (!e || e.altKey) return false
  const key = String(e.key || '').toLowerCase()
  const code = String(e.code || '')
  return Boolean((key === 'e' || code === 'KeyE') && e.shiftKey && (e.metaKey || e.ctrlKey))
}

/** ⌘Enter / Ctrl+Enter sends from the long-text editor (plain Enter is a newline there). */
export function matchesExpandedSendKey(e) {
  return Boolean(e && e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey)
}

function firstLine(text, max = 80) {
  const line = String(text).split(/\r?\n/).map(s => s.trim()).find(Boolean) || ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/**
 * First line of a tool call's arguments for its summary row: a plain string as is; an object by its first scalar
 * field (`command: ls -la`), falling back to compact JSON. Empty when the call carried no arguments we saw.
 */
export function toolArgSummary(input, max = 80) {
  if (input === null || input === undefined) return ''
  if (typeof input === 'string') return firstLine(input, max)
  if (typeof input !== 'object') return firstLine(String(input), max)
  for (const [k, v] of Object.entries(input)) {
    if (v === null || v === undefined || v === '') continue
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return firstLine(`${k}: ${v}`, max)
  }
  let json = ''
  try { json = JSON.stringify(input) } catch { json = '' }
  return json && json !== '{}' && json !== '[]' ? firstLine(json, max) : ''
}

/** Pretty text of a tool payload for the details row, capped so a huge result cannot flood the chat. */
export function formatToolPayload(value, max = 4000) {
  if (value === null || value === undefined || value === '') return ''
  let text = ''
  if (typeof value === 'string') text = value
  else {
    try { text = JSON.stringify(value, null, 2) } catch { text = String(value) }
  }
  return text.length > max ? translate('common.truncated', { text: text.slice(0, max), count: text.length }) : text
}

/** Fold a session SSE frame into the per-call details map (input on start, result / error on end). */
export function applyToolDetailEvent(prev, evt) {
  const ev = String(evt?.event || evt?.type || '')
  const id = String(evt?.call_id || evt?.callId || '')
  if (!id) return prev
  if (ev === 'tool.started' && evt.input !== undefined) {
    return { ...prev, [id]: { ...(prev[id] || {}), input: evt.input } }
  }
  if (ev === 'tool.completed' && evt.result !== undefined) {
    return { ...prev, [id]: { ...(prev[id] || {}), result: evt.result } }
  }
  if (ev === 'tool.failed' && evt.error !== undefined) {
    return { ...prev, [id]: { ...(prev[id] || {}), error: evt.error } }
  }
  return prev
}
