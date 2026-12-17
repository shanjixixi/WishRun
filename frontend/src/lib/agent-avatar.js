import { t as translate, tZh } from './i18n/index.js'
// Pure deterministic Notion-style portrait derivation & human-readable Agent formatting helpers.
// Zero third-party dependencies; safe in Node test runners and LAN non-secure HTTP contexts.

export const AVATAR_BG_COUNT = 8
export const AVATAR_SHIRT_COUNT = 6
export const AVATAR_HEAD_COUNT = 4
export const AVATAR_HAIR_COUNT = 12
export const AVATAR_EYES_COUNT = 8
export const AVATAR_BROWS_COUNT = 6
export const AVATAR_NOSE_COUNT = 5
export const AVATAR_MOUTH_COUNT = 8
export const AVATAR_GLASSES_COUNT = 6
export const AVATAR_OUTFIT_COUNT = 6
export const AVATAR_DETAIL_COUNT = 6

// Curated distinctive trait specs for built-in role seeds so Chief / Builder / Reviewer
// immediately read as distinct, iconic personalities while remaining 100% deterministic.
const CURATED_SPECS = Object.freeze({
  chief: {
    bgIndex: 0,
    shirtIndex: 1,
    head: 0,
    hair: 0,
    eyes: 1,
    brows: 0,
    nose: 0,
    mouth: 0,
    glasses: 1,
    outfit: 4,
    detail: 5,
  },
  builder: {
    bgIndex: 1,
    shirtIndex: 0,
    head: 1,
    hair: 1,
    eyes: 0,
    brows: 1,
    nose: 1,
    mouth: 1,
    glasses: 0,
    outfit: 3,
    detail: 1,
  },
  reviewer: {
    bgIndex: 2,
    shirtIndex: 4,
    head: 2,
    hair: 6,
    eyes: 3,
    brows: 4,
    nose: 3,
    mouth: 2,
    glasses: 3,
    outfit: 2,
    detail: 0,
  },
})

// Initial gallery presets for the visual AvatarPicker (diverse silhouettes & expressions).
export const CURATED_AVATAR_PRESETS = Object.freeze([
  'notion:chief-orbit',
  'notion:builder-spark',
  'notion:reviewer-lens',
  'notion:sage-canvas',
  'notion:fern-studio',
  'notion:moss-craft',
  'notion:oat-quill',
  'notion:pine-compass',
  'notion:wisteria-note',
  'notion:terracotta-arc',
  'notion:mist-logic',
  'notion:sprout-zen',
])

export function hashStringFNV1a(input) {
  let h = 2166136261
  const str = String(input || 'infinite-code')
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function createMulberry32(seedInt) {
  let a = seedInt >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function isSafeRasterAvatarDataUrl(raw) {
  const s = String(raw || '').trim()
  if (!s) return false
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(s)
}

/**
 * Resolves a single canonical deterministic seed for an Agent across every view.
 * Rule:
 * 1. Explicit non-empty `avatar` (stripping `notion:` or `preset:` prefix) wins.
 * 2. When `avatar` is empty, deterministically fall back to `agent.id` (or `id`),
 *    then `name`, then `role`, so the same agent ALWAYS produces the exact same portrait everywhere.
 */
export function resolveAvatarSeed({ avatar, agent, id, role, name } = {}) {
  const raw = String(avatar || agent?.avatar || '').trim()
  if (raw) {
    if (raw.startsWith('notion:')) {
      const stripped = raw.slice(7).trim()
      if (stripped) return stripped
    } else if (raw.startsWith('preset:')) {
      const stripped = raw.slice(7).trim()
      if (stripped) return stripped
    } else {
      return raw
    }
  }
  const fallbackId = String(id || agent?.id || '').trim()
  if (fallbackId) return fallbackId
  const fallbackName = String(name || agent?.name || '').trim()
  if (fallbackName) return fallbackName
  const fallbackRole = String(role || agent?.role || '').trim()
  if (fallbackRole) return fallbackRole
  return 'infinite-agent'
}

/**
 * Deterministically derives every Notion-style portrait feature index from a seed string.
 */
export function deriveAvatarSpec(seed) {
  const normalized = String(seed || 'infinite-agent').trim() || 'infinite-agent'
  const lower = normalized.toLowerCase()
  if (CURATED_SPECS[lower]) {
    return { seed: normalized, ...CURATED_SPECS[lower] }
  }

  const rng = createMulberry32(hashStringFNV1a(`ic-notion-v1:${normalized}`))
  const pick = count => Math.floor(rng() * count)

  // Weighted eyewear (~44% wear glasses, ~56% none) for natural variety
  const glassesRoll = rng()
  const glasses = glassesRoll < 0.56 ? 0 : (1 + Math.floor(rng() * (AVATAR_GLASSES_COUNT - 1)))

  // Weighted subtle facial/collar details (~55% have a light accent)
  const detailRoll = rng()
  const detail = detailRoll < 0.45 ? 0 : (1 + Math.floor(rng() * (AVATAR_DETAIL_COUNT - 1)))

  return {
    seed: normalized,
    bgIndex: pick(AVATAR_BG_COUNT),
    shirtIndex: pick(AVATAR_SHIRT_COUNT),
    head: pick(AVATAR_HEAD_COUNT),
    hair: pick(AVATAR_HAIR_COUNT),
    eyes: pick(AVATAR_EYES_COUNT),
    brows: pick(AVATAR_BROWS_COUNT),
    nose: pick(AVATAR_NOSE_COUNT),
    mouth: pick(AVATAR_MOUTH_COUNT),
    glasses,
    outfit: pick(AVATAR_OUTFIT_COUNT),
    detail,
  }
}

/**
 * Generates a fresh random Notion avatar seed string (`notion:<prefix>-<hex>`).
 * Uses `crypto.getRandomValues` (safe in LAN HTTP non-secure contexts; never calls `crypto.randomUUID`).
 */
export function generateRandomAvatarSeed(prefix = 'agent') {
  const safePrefix = String(prefix || 'agent').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 10) || 'agent'
  let token = ''
  try {
    if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.getRandomValues === 'function') {
      const bytes = new Uint8Array(5)
      globalThis.crypto.getRandomValues(bytes)
      token = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
    }
  } catch {}
  if (!token) {
    token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`.slice(-10)
  }
  return `notion:${safePrefix}-${token}`
}

/**
 * Generates a non-repeating batch of random avatar seeds for gallery shuffling.
 */
export function generateAvatarBatch(count = 12, exclude = [], prefix = 'p') {
  const seen = new Set(Array.isArray(exclude) ? exclude : [])
  const batch = []
  let guard = 0
  while (batch.length < count && guard < count * 12) {
    guard += 1
    const next = generateRandomAvatarSeed(prefix)
    if (seen.has(next)) continue
    seen.add(next)
    batch.push(next)
  }
  return batch
}

// --- Human-readable commercial UI formatting helpers for AgentsView ---

// Role identifiers are fixed. The editor fills the job title in its current language.
const roleKeys = {
  chief: 'agents.workspaceLead',
  builder: 'agents.developer',
  reviewer: 'agents.independentReviewer',
  specialist: 'agents.specialist',
}

/** System role values the agent editor's role select offers (`custom` is the built-in assistant's role). */
export const AGENT_ROLE_VALUES = Object.freeze(['chief', 'builder', 'reviewer', 'specialist', 'custom'])

/**
 * Value for the role select: a known role maps to itself, anything else to '' so the select shows an
 * explicit "unknown role" placeholder. A value missing from the options would otherwise make the browser
 * display the first option (the workspace lead) and misreport the agent's role.
 */
export function roleSelectValue(role) {
  const v = String(role ?? '').trim()
  return AGENT_ROLE_VALUES.includes(v) ? v : ''
}

export function defaultRoleLabel(role) {
  return Object.hasOwn(ROLE_LABELS, role) ? ROLE_LABELS[role] : ''
}

export const ROLE_LABELS = Object.freeze({
  get chief() { return translate(roleKeys.chief) },
  get builder() { return translate(roleKeys.builder) },
  get reviewer() { return translate(roleKeys.reviewer) },
  get specialist() { return translate(roleKeys.specialist) },
})

function rolePreset(key, role, sandbox) {
  // Only the React key and data-testid use this stable, pre-i18n value.
  return { value: tZh(key), get label() { return translate(key) }, role, sandbox }
}

export const ROLE_PRESETS = Object.freeze([
  rolePreset('avatar.fullStackDeveloper', 'builder', 'workspace-write'),
  rolePreset('avatar.frontendLead', 'builder', 'workspace-write'),
  rolePreset('avatar.backendArchitect', 'builder', 'workspace-write'),
  rolePreset('avatar.independentCodeReview', 'reviewer', 'read-only'),
  rolePreset('avatar.qualityAssurance', 'specialist', 'workspace-write'),
  rolePreset('avatar.researchAndAnalysis', 'specialist', 'read-only'),
  rolePreset('avatar.technicalWriting', 'specialist', 'workspace-write'),
])

const HARNESS_FRIENDLY_LABELS = Object.freeze({
  'hermes-acp': 'Hermes',
  'codex-acp': 'Codex',
  'claude-acp': 'Claude Code',
  get 'antigravity-cli'() { return translate('avatar.antigravity') },
  'kimi-acp': 'Kimi Code',
  'opencode-acp': 'OpenCode',
  'dsh-acp': 'DeepSeek Harness',
  'qwen-acp': 'Qwen Code',
  'cline-acp': 'Cline',
  'auggie-acp': 'Auggie',
  'devin-acp': 'Devin',
})

const AUTH_FRIENDLY_LABELS = Object.freeze({
  get native() { return translate('avatar.localLogin') },
  get custom() { return translate('agents.customEndpoint') },
  get isolated() { return translate('avatar.isolatedLegacy') },
})

const SANDBOX_FRIENDLY_LABELS = Object.freeze({
  get 'workspace-write'() { return translate('agents.workspaceWrite') },
  get 'read-only'() { return translate('agents.readOnlyReview') },
  get 'full-access'() { return translate('agents.fullAccess') },
})

const APPROVAL_FRIENDLY_LABELS = Object.freeze({
  get 'on-request'() { return translate('agents.askAsNeeded') },
  get never() { return translate('agents.autoApprove') },
  get untrusted() { return translate('avatar.askOnHighRisk') },
})

export function formatHarnessLabel(harnessId, harnesses = []) {
  const id = String(harnessId || '').trim()
  if (!id) return translate('settings.defaultEngine')
  if (HARNESS_FRIENDLY_LABELS[id]) return HARNESS_FRIENDLY_LABELS[id]
  const found = (Array.isArray(harnesses) ? harnesses : []).find(h => h.id === id)
  if (found?.name) return found.name.replace(/\s*ACP\s*$/i, '').trim() || found.name
  return id.replace(/-acp$/i, '')
}

export function formatAuthModeLabel(authMode) {
  return AUTH_FRIENDLY_LABELS[String(authMode || '').trim()] || translate('avatar.localLogin')
}

export function formatSandboxLabel(sandbox) {
  return SANDBOX_FRIENDLY_LABELS[String(sandbox || '').trim()] || translate('agents.workspaceWrite')
}

export { formatEffortLabel } from '../../../src/shared/reasoning-effort.mjs'

export function formatApprovalLabel(policy) {
  return APPROVAL_FRIENDLY_LABELS[String(policy || '').trim()] || translate('agents.askAsNeeded')
}

export function formatCooldownDuration(minutes) {
  const m = Number(minutes || 0)
  if (!Number.isFinite(m) || m <= 0) return translate('avatar.noCooldown')
  if (m % 1440 === 0) return translate('avatar.days', { value: m / 1440 })
  if (m >= 1440) return translate('avatar.days', { value: (m / 1440).toFixed(1) })
  if (m % 60 === 0) return translate('avatar.hours', { value: m / 60 })
  return translate('avatar.min', { value: m })
}

export function formatAgentSummary(agent) {
  const desc = String(agent?.description || '').replace(/\s+/g, ' ').trim()
  if (desc) return desc
  const roleLabel = String(agent?.roleLabel || '').trim() || ROLE_LABELS[agent?.role] || translate('avatar.collaboratingAgent')
  return translate('avatar.responsibleForTasksAndCollaborativeDelivery', { roleLabel })
}
