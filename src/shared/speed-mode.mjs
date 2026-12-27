// #482 Codex speed tiers. A model config asks for a mode; which tier a session is in is only ever read from the options
// that session reports. Codex's exact option ids count, so another engine's own speed option is never taken for one.
export const SPEED_MODES = Object.freeze(['inherit', 'fast', 'ultrafast', 'off'])
export const SPEED_TIERS = Object.freeze(['fast', 'ultrafast'])

const OPTION_IDS = { fast: 'fast-mode', ultrafast: 'ultrafast-mode' }
const LABELS = { fast: 'Fast', ultrafast: 'Ultrafast', off: '标准速度', default: '标准速度' }

/** Anything else, also a missing field of an older config, leaves the engine's own setting alone. */
export function normalizeSpeedMode(raw) {
  const mode = String(raw ?? '').trim().toLowerCase()
  return SPEED_MODES.includes(mode) ? mode : 'inherit'
}

/** The short mark behind a config's model and effort; '' for `inherit`. */
export function speedModeTag(mode) {
  return { fast: 'fast', ultrafast: 'ultra', off: 'speed off' }[normalizeSpeedMode(mode)] || ''
}

export function speedFailure(mode, reason) {
  return `速度档 ${LABELS[mode]} 未生效（${reason}）`
}

/** { fast?, ultrafast? } as the options report them. `on` is null when an option carries no readable value. */
export function readSpeedOptions(configOptions) {
  const found = {}
  for (const tier of SPEED_TIERS) {
    const option = (Array.isArray(configOptions) ? configOptions : []).find(o => o?.id === OPTION_IDS[tier])
    if (!option) continue
    const value = option.currentValue
    const on = value === true || value === 'on' ? true : (value === false || value === 'off' ? false : null)
    found[tier] = { id: option.id, type: option.type === 'boolean' ? 'boolean' : 'select', on }
  }
  return found
}

/**
 * What a session says about its speed: { tier, fast, ultrafast }, the last two telling which tiers its current model
 * offers. null for a session without Codex's speed options. codex-acp lists an option only when the model has that tier
 * and sends no tier it does not list, so a Codex session that reports options without a speed one runs at `default`.
 * tier is '' when that cannot be told.
 */
export function readSessionSpeed(engine, configOptions) {
  const options = readSpeedOptions(configOptions)
  const listed = Object.values(options)
  if (engine !== 'codex' && !listed.length) return null
  const on = SPEED_TIERS.filter(tier => options[tier]?.on)
  const readable = Boolean(configOptions?.length) && on.length < 2 && listed.every(o => o.on !== null)
  return {
    tier: readable ? on[0] || 'default' : '',
    fast: Boolean(options.fast),
    ultrafast: Boolean(options.ultrafast),
  }
}

/**
 * What `mode` comes to against that reading, before anything is sent: { status, tier, reason }.
 *   skipped      nothing to say (an engine without these tiers ignores the field)
 *   inherited    `inherit`: nothing is ever set, the tier is the one Codex came up with
 *   applied      the session already reads back what was asked for
 *   unsupported  the current model does not offer the tier; no other tier is set in its place
 *   pending      it has to be set, then read again
 */
export function judgeSpeed(mode, speed) {
  if (!speed) return { status: 'skipped', tier: '', reason: '' }
  const { tier } = speed
  if (mode === 'inherit') return { status: tier ? 'inherited' : 'skipped', tier, reason: '' }
  if (tier === (mode === 'off' ? 'default' : mode)) return { status: 'applied', tier, reason: '' }
  if (mode === 'off' ? speed.fast || speed.ultrafast : speed[mode]) return { status: 'pending', tier, reason: '' }
  return {
    status: 'unsupported', tier,
    reason: speedFailure(mode, mode === 'off' ? '会话没有上报速度选项' : `当前模型不支持 ${LABELS[mode]}`),
  }
}

/** Why a set was not confirmed, from what the session reads back after it. */
export function speedMismatch(mode, tier) {
  return speedFailure(mode, tier ? `回读为 ${LABELS[tier]}` : '未回读确认：引擎回包没有速度档的当前值')
}

/** The tier a finished state proves: 'fast' | 'ultrafast' | ''. Never the requested one. */
export function confirmedSpeedTier(modelState) {
  const { currentSpeedTier: tier, requestedSpeedMode, speedStatus } = modelState || {}
  if (!SPEED_TIERS.includes(tier)) return ''
  return tier === requestedSpeedMode && speedStatus !== 'applied' ? '' : tier
}
