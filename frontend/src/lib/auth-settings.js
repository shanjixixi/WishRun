import { t as translate } from './i18n/index.js'
// #72 Login settings form logic (no JSX so `node --test` can import it). Mirrors the server rules in
// src/auth.mjs; the server re-validates everything, this only gives instant feedback.

export const AUTH_MIN_PASSWORD = 8
export const AUTH_MAX_PASSWORD = 256
export const AUTH_MAX_USERNAME = 64
export const AUTH_MIN_DAYS = 1
export const AUTH_MAX_DAYS = 365

export function authDraftFrom(auth = {}) {
  return {
    username: auth?.username || '',
    newPassword: '',
    confirmPassword: '',
    currentPassword: '',
    sessionDays: String(auth?.sessionDays || 7),
  }
}

/**
 * Build the /api/auth/settings body for "save" (and optionally a new `enabled` value).
 * Returns `{ patch }` or `{ error }`. Passwords are only included when typed; nothing is echoed back.
 */
export function buildAuthPatch(draft = {}, auth = {}, { enabled } = {}) {
  const patch = {}
  const username = String(draft.username ?? '').trim()
  if (username !== (auth?.username || '')) {
    if (!username) return { error: translate('authSettings.enterAUsername') }
    if ([...username].length > AUTH_MAX_USERNAME) return { error: translate('authSettings.usernameLimitCharacters', { value: AUTH_MAX_USERNAME }) }
    patch.username = username
  }
  const pw = String(draft.newPassword ?? '')
  const pw2 = String(draft.confirmPassword ?? '')
  if (pw || pw2) {
    if (pw !== pw2) return { error: translate('authSettings.passwordsDoNotMatch') }
    const n = [...pw].length
    if (n < AUTH_MIN_PASSWORD) return { error: translate('authSettings.useAtLeastCharacters', { value: AUTH_MIN_PASSWORD }) }
    if (n > AUTH_MAX_PASSWORD) return { error: translate('authSettings.passwordLimitCharacters', { value: AUTH_MAX_PASSWORD }) }
    patch.newPassword = pw
  }
  const days = Number(draft.sessionDays)
  if (!Number.isInteger(days) || days < AUTH_MIN_DAYS || days > AUTH_MAX_DAYS) {
    return { error: translate('authSettings.sessionLifetimeMustBeAWhole', { first: AUTH_MIN_DAYS, second: AUTH_MAX_DAYS }) }
  }
  if (days !== Number(auth?.sessionDays || 7)) patch.sessionDays = days
  if (enabled !== undefined && Boolean(enabled) !== Boolean(auth?.enabled)) patch.enabled = Boolean(enabled)

  const finalEnabled = patch.enabled ?? Boolean(auth?.enabled)
  const finalUser = patch.username ?? (auth?.username || '')
  const willHavePassword = Boolean(patch.newPassword) || Boolean(auth?.hasPassword)
  if (finalEnabled && (!finalUser || !willHavePassword)) {
    return { error: translate('authSettings.enterAUsernameAndTheNew') }
  }
  const credentialChange = 'username' in patch || 'newPassword' in patch || 'enabled' in patch
  if (auth?.enabled && credentialChange) {
    if (!draft.currentPassword) return { error: translate('authSettings.enterYourCurrentPasswordToChange') }
    patch.currentPassword = String(draft.currentPassword)
  }
  return { patch, credentialChange }
}

/** #578 The body that adds an account, or renames `account` and resets its password. Same rules, no current password. */
export function buildAccountPatch(draft = {}, account = null) {
  const { patch, error } = buildAuthPatch({ ...draft, sessionDays: 7 }, { username: account?.username })
  if (error) return { error }
  if (!account && !(patch.username && patch.newPassword)) return { error: translate('account.needsBoth') }
  return { patch: { username: patch.username, password: patch.newPassword } }
}

export function hasAuthDraftChanges(draft = {}, auth = {}) {
  return String(draft.username ?? '').trim() !== (auth?.username || '')
    || Boolean(draft.newPassword)
    || Boolean(draft.confirmPassword)
    || String(draft.sessionDays ?? '') !== String(auth?.sessionDays || 7)
}
