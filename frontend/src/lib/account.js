// #578 Several people in one browser. The session cookie is shared by every tab, so the last sign-in decides whose
// workbench it is. (No JSX, so `node --test` can import it.)
import { setAchievementAccount } from './achievements.js'

export const ACCOUNT_STORAGE_KEY = 'infinite-code:account'

/** Everyone but the administrator signs in with an account id. */
export const isMember = auth => Boolean(auth?.accountId)

/**
 * Notes who is signed in. True when it was someone else before: the address and everything the page keeps in memory are
 * still theirs, so the caller loads the page again. Where nothing can be stored it is always false, never a loop.
 */
export function accountSwitched(auth, storage = globalThis.localStorage) {
  if (!auth?.authenticated) return false
  const id = auth.accountId || ''
  setAchievementAccount(id)
  try {
    if ((storage.getItem(ACCOUNT_STORAGE_KEY) || '') === id) return false
    if (id) storage.setItem(ACCOUNT_STORAGE_KEY, id)
    else storage.removeItem(ACCOUNT_STORAGE_KEY)
    return true
  } catch {
    return false
  }
}

/** Snapshots name their account once there is more than one. */
export const isForeignSnapshot = (snap, accountId = '') => typeof snap?.accountId === 'string' && snap.accountId !== accountId
