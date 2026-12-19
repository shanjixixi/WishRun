// UI copy semantics: wording and de-duplication helpers shared by several views (engine names, reasoning levels,
// project row state, memory counts, member tile subtitles, page eyebrows, notification previews). Pure helpers
// (no JSX / DOM), so `node --test` can import them directly. Every `uiCopy.*` key is referenced from this module only (k36 shared-key audit): components
// call these helpers and never name a `uiCopy.*` key themselves.
import { t as translate } from './i18n/index.js'
import { roleName } from './i18n/kernel.js'
import { ROLE_LABELS, formatEffortLabel, formatHarnessLabel } from './agent-avatar.js'

const EFFORT_KEYS = Object.freeze({
  off: 'uiCopy.effortOff',
  none: 'uiCopy.effortNone',
  minimal: 'uiCopy.effortMinimal',
  low: 'uiCopy.effortLow',
  medium: 'uiCopy.effortMedium',
  high: 'uiCopy.effortHigh',
  xhigh: 'uiCopy.effortXhigh',
  max: 'uiCopy.effortMax',
  ultra: 'uiCopy.effortUltra',
  persistent: 'uiCopy.effortPersistent',
})

/** A reasoning level in words; the raw level stays in brackets for people who know the engine flags. */
export function friendlyEffortLabel(effort) {
  const raw = formatEffortLabel(effort)
  if (raw === 'default') return translate('uiCopy.effortDefault')
  return Object.hasOwn(EFFORT_KEYS, raw) ? translate('uiCopy.effortWithRaw', { label: translate(EFFORT_KEYS[raw]), raw }) : raw
}

/**
 * Executor / reviewer option text. The engine is only named when the listed agents do not all run on the
 * same one (then it is the friendly engine name, as in Settings), so "(hermes-acp)" is not repeated on every row.
 */
export function agentOptionLabel(agent, agents = [], harnessOptions = []) {
  const name = String(agent?.name || agent?.id || '').trim()
  const harness = String(agent?.harness || '').trim()
  const engines = new Set((Array.isArray(agents) ? agents : []).map(a => String(a?.harness || '').trim()).filter(Boolean))
  if (!harness || engines.size <= 1) return name
  return `${name} · ${formatHarnessLabel(harness, harnessOptions)}`
}

/**
 * A project row carries the strong "current page" state only on the workbench, where the project really
 * filters the board (topic rows already work this way upstream). On global pages it is a light context mark.
 */
export function projectRowClass(view, selected) {
  if (!selected) return ''
  return view === 'workbench' ? 'active' : 'is-context'
}

/** Memory counts that add up: visible (unarchived, the「All」tab) + archived = total. */
export function memoryCountSummary(overview) {
  const total = Math.max(0, Math.floor(Number(overview?.total)) || 0)
  const archived = Math.min(total, Math.max(0, Math.floor(Number(overview?.archived)) || 0))
  return { total, archived, visible: total - archived }
}

/** Hover text of the overview count, spelling out what each number counts. */
export function memoryTotalsTitle(overview) {
  return translate('uiCopy.memoryTotalsTitle', memoryCountSummary(overview))
}

/**
 * Member tile subtitle. A job title that only repeats the agent's name says nothing, so the tile falls back
 * to the system role category; otherwise this is exactly the upstream text (job title, role category, raw role).
 */
export function agentTileRoleLabel(agent) {
  const ag = agent && typeof agent === 'object' ? agent : {}
  const name = String(ag.name || '').trim()
  const title = String(roleName(ag) || '').trim()
  const role = String(ag.role || '').trim()
  const category = Object.hasOwn(ROLE_LABELS, role) ? ROLE_LABELS[role] : ''
  if (title && title !== name) return title
  return category || title || role
}

const EYEBROW_KEYS = Object.freeze({
  agents: 'uiCopy.eyebrowAgents',
  knowledge: 'uiCopy.eyebrowKnowledge',
  quota: 'uiCopy.eyebrowQuota',
  schedules: 'uiCopy.eyebrowSchedules',
})

/** Page eyebrows follow the interface language (they were fixed English capitals). */
export function pageEyebrow(page) {
  return Object.hasOwn(EYEBROW_KEYS, page) ? translate(EYEBROW_KEYS[page]) : ''
}

// Decorative kaomoji / emoji in notification previews (never applied to a message body itself): a bracket
// group without Han, ASCII letters or digits plus its trailing decoration, a ฅ…ฅ paw pair, or a pictograph together
// with its joiners, presentation selectors, skin tones and joined pictographs (a whole ZWJ family / profession).
const KAOMOJI_RE = /[(（][^()（）\p{Script=Han}A-Za-z0-9\n]{1,16}[)）][\u0600-\u06FFﾉ✧☆★♪♡~～ﾟ*]*|ฅ[^\sฅ]{1,10}ฅ|\p{Extended_Pictographic}[\u200D\uFE0E\uFE0F\u{1F3FB}-\u{1F3FF}\p{Extended_Pictographic}]*/gu

const segmenter = typeof Intl === 'object' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null
const graphemes = text => (segmenter ? Array.from(segmenter.segment(text), part => part.segment) : Array.from(text))

/** Clip to `max` user-perceived characters (never inside an emoji or a surrogate pair) and mark a cut with「…」. */
export function clipText(text, max = 120) {
  const parts = graphemes(String(text ?? ''))
  const limit = Math.max(1, Math.floor(Number(max)) || 1)
  return parts.length > limit ? `${parts.slice(0, limit - 1).join('').trimEnd()}…` : parts.join('')
}

/** One-line preview: markdown marks and decorative kaomoji removed, then a grapheme-safe clip. */
export function cleanPreviewText(text, max = 120) {
  const flat = String(text ?? '')
    .replace(/[#*`>_~[\]]+/g, ' ')
    .replace(KAOMOJI_RE, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([，。！？、；：,.!?])/g, '$1')
    .replace(/([，。！？、；：])\s+/g, '$1')
    .trim()
  return clipText(flat, max)
}
