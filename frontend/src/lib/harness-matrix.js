import { t as translate } from './i18n/index.js'
// #58 engine capability matrix (settings → 智能体与引擎 / 高级与诊断). Pure helpers, shared by components and tests.
// Status values come from get-state.harnesses[].status.state (src/harness/status.mjs); nothing is guessed here.

export const HARNESS_STATUS_ORDER = Object.freeze(['available', 'unknown', 'needs-auth', 'not-installed', 'error'])

const STATUS_META = Object.freeze({
  available: { get label() { return translate('common.available') }, tone: 'success', get group() { return translate('common.available') } },
  unknown: { get label() { return translate('common.unchecked') }, tone: '', get group() { return translate('common.unchecked') } },
  'needs-auth': { get label() { return translate('harnessMatrix.loginRequired') }, tone: 'warn', get group() { return translate('harnessMatrix.loginRequired') } },
  'not-installed': { get label() { return translate('settings.notInstalled') }, tone: 'info', get group() { return translate('settings.notInstalled') } },
  error: { get label() { return translate('harnessMatrix.error') }, tone: 'danger', get group() { return translate('harnessMatrix.error') } },
})

/** States that must not be picked as the default engine (the current value always stays selectable). */
export const BLOCKED_STATES = Object.freeze(['needs-auth', 'not-installed', 'error'])

export const MATRIX_COLUMNS = Object.freeze([
  { key: 'interject', get label() { return translate('harnessMatrix.interject') } },
  { key: 'checkpoint', get label() { return translate('harnessMatrix.checkpoint') } },
  { key: 'compaction', get label() { return translate('harnessMatrix.compact') } },
])

export function harnessState(h) {
  const s = String(h?.status?.state || '')
  return STATUS_META[s] ? s : 'unknown'
}

export function isHarnessInstalled(h) {
  if (!h) return false
  if (h.status?.installed === false) return false
  return harnessState(h) !== 'not-installed'
}

// Readiness changes as probes finish. Display order must not override the user's saved default.
export function defaultAgentHarness(harnesses, configured) {
  const key = String(configured || '').trim()
  const chosen = key && harnesses.find(h => h.id === key || h.engine === key)
  return chosen?.id || harnesses.find(h => isHarnessSelectable(h) && isHarnessInstalled(h))?.id
    || harnesses[0]?.id || 'hermes-acp'
}

export function statusMeta(state) {
  return STATUS_META[state] || STATUS_META.unknown
}

/** Split harnesses into installed (sorted by readiness) and missing (`not-installed`), preserving relative order. */
export function splitHarnessesByInstall(harnesses = []) {
  const list = Array.isArray(harnesses) ? harnesses : []
  const rank = { available: 0, 'needs-auth': 1, unknown: 2, error: 3 }
  const installed = list
    .filter(isHarnessInstalled)
    .sort((a, b) => (rank[harnessState(a)] ?? 9) - (rank[harnessState(b)] ?? 9))
  const missing = list.filter(h => !isHarnessInstalled(h))
  return { installed, missing }
}

/** true → 支持, false → 不支持, "version" → 视版本, "restart" → 重开 (#65 stream-json), absent/null → 未声明. */
export function capabilityLabel(v) {
  if (v === true) return { text: translate('harnessMatrix.supported'), tone: 'success' }
  if (v === false) return { text: translate('harnessMatrix.unsupported'), tone: '' }
  if (v === 'version') return { text: translate('harnessMatrix.versionSpecific'), tone: 'info' }
  if (v === 'restart') return { text: translate('harnessMatrix.restart'), tone: 'warn', title: translate('harnessMatrix.resumeViaNewProcessWithContext') }
  return { text: translate('harnessMatrix.undeclared'), tone: '' }
}

/** #65 adapter family shown next to the engine name. */
export function protocolLabel(h) {
  const p = String(h?.protocol || 'acp')
  if (p === 'stream-json') return { text: 'stream-json', title: translate('harnessMatrix.oneProcessPerTurnWithJson') }
  return { text: 'ACP', title: translate('harnessMatrix.agentClientProtocolWithPersistentResumable') }
}

export function isHarnessSelectable(h, currentId = '') {
  if (!h) return false
  if (String(h.id) === String(currentId)) return true
  return !BLOCKED_STATES.includes(harnessState(h))
}

/** Groups in HARNESS_STATUS_ORDER; empty groups are dropped; input order kept inside a group. */
export function groupHarnesses(harnesses = []) {
  const list = Array.isArray(harnesses) ? harnesses : []
  return HARNESS_STATUS_ORDER
    .map(state => ({ state, ...statusMeta(state), items: list.filter(h => harnessState(h) === state) }))
    .filter(g => g.items.length > 0)
}

/** The copyable command the user needs next: install when missing, login when unauthenticated. */
export function nextStepCommand(h) {
  const st = harnessState(h)
  const s = h?.status || {}
  if (st === 'not-installed') return s.install ? { kind: translate('harnessMatrix.install'), text: s.install } : null
  if (st === 'needs-auth') return s.login ? { kind: translate('harnessMatrix.login'), text: s.login } : (s.install ? { kind: translate('harnessMatrix.install'), text: s.install } : null)
  return null
}

export function harnessVersionLabel(h) {
  if (h.status?.installedVersion) return `v${h.status.installedVersion}`
  return h.version ? translate('harnessMatrix.manifestVersion', { version: h.version }) : ''
}
