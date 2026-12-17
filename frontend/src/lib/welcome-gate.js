// Pure welcome-back transition gating logic (browser-safe & Node-testable, zero React dependency).

export const WELCOME_STORAGE_KEY = 'infinite-code:welcome-seen'
export const WELCOME_DURATION_MS = 1080
export const WELCOME_EXIT_MS = 260

function defaultReducedMotion() {
  try {
    return Boolean(typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

export function shouldPlayWelcome({
  storage = typeof window !== 'undefined' ? window.localStorage : null,
  session = typeof window !== 'undefined' ? window.sessionStorage : null,
  search = typeof window !== 'undefined' ? window.location.search : '',
  reduced = defaultReducedMotion(),
} = {}) {
  try {
    const params = new URLSearchParams(search || '')
    const forced = params.get('welcome')
    if (forced === '0' || forced === 'off' || forced === 'skip') return false
    if (forced === '1' || forced === 'force') return !reduced
  } catch {}
  if (reduced) {
    try { storage?.setItem(WELCOME_STORAGE_KEY, '1') } catch {}
    try { session?.setItem(WELCOME_STORAGE_KEY, '1') } catch {}
    return false
  }
  try {
    if (storage?.getItem(WELCOME_STORAGE_KEY) === '1') return false
  } catch {}
  try {
    if (session?.getItem(WELCOME_STORAGE_KEY) === '1') return false
  } catch {}
  try { storage?.setItem(WELCOME_STORAGE_KEY, '1') } catch {}
  try { session?.setItem(WELCOME_STORAGE_KEY, '1') } catch {}
  return true
}
