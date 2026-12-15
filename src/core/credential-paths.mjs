/**
 * Cross-platform credential path discovery for infinite-code's native quota engine.
 *
 * Lookup order for every provider:
 *   explicit credentialPath -> CLI env override -> OS-native CLI config dir -> local Hermes home.
 * Never throws on missing, unreadable, or malformed files; never logs raw secrets.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export function platformInfo(over = {}) {
  const platform = over.platform || process.platform
  const env = over.env || process.env
  const home = over.home || homedir()
  const p = platform === 'win32' ? path.win32 : path.posix
  return { platform, env, home, join: (...a) => p.join(...a) }
}

const clean = v => String(v || '').trim()
const uniq = list => [...new Set(list.filter(Boolean))]

/** Expand leading `~` or `~/` (or `~\` on Windows) against the target home directory. */
export function expandHomePath(rawPath, home = homedir(), platform = process.platform) {
  const s = clean(rawPath)
  if (!s) return ''
  if (s === '~') return home
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    const p = platform === 'win32' ? path.win32 : path.posix
    return p.join(home, s.slice(2))
  }
  return s
}

/** Local Hermes home directories, most specific first. */
export function hermesHomes({ profile = '', ...over } = {}) {
  const { platform, env, home, join } = platformInfo(over)
  const suffix = clean(env.HERMES_DATA_DIR_SUFFIX)
  const roots = []
  if (clean(env.HERMES_HOME)) roots.push(clean(env.HERMES_HOME))
  if (platform === 'win32') {
    const local = clean(env.LOCALAPPDATA) || join(home, 'AppData', 'Local')
    roots.push(join(local, `hermes${suffix}`))
  }
  roots.push(join(home, `.hermes${suffix}`))
  const prof = clean(profile).replace(/[^A-Za-z0-9._-]/g, '')
  const out = []
  for (const r of uniq(roots)) {
    if (prof && prof !== 'default' && !/[\\/]profiles[\\/][^\\/]+[\\/]?$/.test(r)) {
      out.push(join(r, 'profiles', prof))
    }
    out.push(r)
  }
  return uniq(out)
}

/** Candidate credential files per provider for the current (or given) OS. */
export function credentialCandidates(provider, over = {}) {
  const { platform, env, home, join } = platformInfo(over)
  const xdg = clean(env.XDG_CONFIG_HOME) || join(home, '.config')
  const appData = clean(env.APPDATA) || join(home, 'AppData', 'Roaming')
  switch (String(provider || '').toLowerCase()) {
    case 'codex':
      return uniq([
        clean(env.CODEX_HOME) && join(clean(env.CODEX_HOME), 'auth.json'),
        join(home, '.codex', 'auth.json'),
        join(xdg, 'codex', 'auth.json'),
      ])
    case 'claude':
      return uniq([
        clean(env.CLAUDE_CONFIG_DIR) && join(clean(env.CLAUDE_CONFIG_DIR), '.credentials.json'),
        join(home, '.claude', '.credentials.json'),
        platform === 'linux' && join(xdg, 'claude', '.credentials.json'),
        join(home, '.claude.json'),
      ])
    case 'gemini':
    case 'antigravity':
      return uniq([
        clean(env.GEMINI_CLI_HOME) && join(clean(env.GEMINI_CLI_HOME), '.gemini', 'oauth_creds.json'),
        join(home, '.gemini', 'oauth_creds.json'),
        join(xdg, 'gemini', 'credentials.json'),
      ])
    case 'grok':
      return uniq([
        clean(env.GROK_HOME) && join(clean(env.GROK_HOME), 'auth.json'),
        join(home, '.grok', 'auth.json'),
        join(xdg, 'grok', 'credentials.json'),
        join(home, '.xai', 'config.json'),
      ])
    case 'kimi':
      return uniq([
        clean(env.KIMI_SHARE_DIR) && join(clean(env.KIMI_SHARE_DIR), 'credentials', 'kimi-code.json'),
        join(home, '.kimi', 'credentials', 'kimi-code.json'),
        join(home, '.kimi', 'config.json'),
        join(xdg, 'kimi', 'credentials.json'),
      ])
    case 'kimi-config':
      return uniq([
        clean(env.KIMI_SHARE_DIR) && join(clean(env.KIMI_SHARE_DIR), 'config.toml'),
        join(home, '.kimi', 'config.toml'),
        join(xdg, 'kimi', 'config.toml'),
        platform === 'win32' && join(appData, 'kimi', 'config.toml'),
      ])
    case 'hermes':
      return uniq(hermesHomes(over).flatMap(h => [join(h, 'config.yaml'), join(h, '.env'), join(h, 'auth.json')]))
    default:
      return []
  }
}

/** Only darwin has the login keychain that Claude Code CLI writes OAuth tokens into. */
export function usesMacKeychain(over = {}) {
  return platformInfo(over).platform === 'darwin'
}

export function readJsonFirst(paths, { exists = existsSync, read = p => readFileSync(p, 'utf8') } = {}) {
  for (const p of paths) {
    if (!p) continue
    try {
      if (!exists(p)) continue
      const parsed = JSON.parse(read(p))
      if (parsed && typeof parsed === 'object') return { path: p, data: parsed }
    } catch {
      // unreadable or malformed: try next candidate
    }
  }
  return null
}

/** `.env` lines (`KEY=value`, optional quotes / `export`), first non-empty hit across files. */
export function readDotEnvFirst(paths, keys, { exists = existsSync, read = p => readFileSync(p, 'utf8') } = {}) {
  for (const p of paths) {
    if (!p) continue
    try {
      if (!exists(p)) continue
      const raw = read(p)
      for (const key of keys) {
        const re = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*(.*)$`, 'm')
        const m = raw.match(re)
        const v = clean(m?.[1]).replace(/^(['"])(.*)\1$/, '$2').trim()
        if (v) return v
      }
    } catch {
      // ignore
    }
  }
  return ''
}

export function readTomlKey(filePath, keyNames, { exists = existsSync, read = p => readFileSync(p, 'utf8') } = {}) {
  if (!filePath) return ''
  try {
    if (!exists(filePath)) return ''
    const raw = read(filePath)
    for (const key of keyNames) {
      const re = new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm')
      const m = raw.match(re)
      if (m?.[1]?.trim()) return m[1].trim()
    }
  } catch {
    // ignore
  }
  return ''
}

const HERMES_OAUTH_IDS = Object.freeze({
  codex: ['openai-codex'],
  claude: ['anthropic'],
  grok: ['xai-oauth'],
  antigravity: ['google-gemini-cli', 'gemini'],
  gemini: ['google-gemini-cli', 'gemini'],
})

const HERMES_ENV_KEYS = Object.freeze({
  kimi: ['KIMI_CODE_API_KEY', 'KIMI_API_KEY', 'MOONSHOT_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
})

/**
 * Fallback discovery from local Hermes `auth.json` (`credential_pool.<id>[]` then `providers.<id>`)
 * or Hermes `.env` for API-key providers.
 */
export function discoverHermesCredential(provider, { profile = '', io, ...over } = {}) {
  const key = String(provider || '').toLowerCase()
  const homes = hermesHomes({ profile, ...over })
  const { join } = platformInfo(over)
  const envKeys = HERMES_ENV_KEYS[key]
  if (envKeys) {
    const v = readDotEnvFirst(homes.map(h => join(h, '.env')), envKeys, io)
    return v ? { secret: v, sourceLabel: '本机 Hermes 密钥直连' } : null
  }
  const ids = HERMES_OAUTH_IDS[key]
  if (!ids) return null
  for (const h of homes) {
    const hit = readJsonFirst([join(h, 'auth.json')], io)
    if (!hit) continue
    const store = hit.data
    for (const id of ids) {
      const pool = Array.isArray(store?.credential_pool?.[id]) ? store.credential_pool[id] : []
      const entries = pool
        .filter(e => e && typeof e === 'object' && clean(e.access_token))
        .sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0))
      const state = store?.providers?.[id]
      const fromState = clean(state?.tokens?.access_token || state?.access_token)
      const pick = entries[0]
      const token = clean(pick?.access_token) || fromState
      if (!token) continue
      // Claude's usage endpoint requires OAuth tokens (console API keys return 401).
      if (key === 'claude' && !token.startsWith('sk-ant-oat')) continue
      // Cloud Code quota endpoint requires Google OAuth access tokens (not Gemini API keys).
      if ((key === 'antigravity' || key === 'gemini') && !token.startsWith('ya29.')) continue
      return {
        secret: token,
        accountId: clean(pick?.account_id || state?.tokens?.account_id || state?.account_id),
        file: hit.path,
        sourceLabel: '本机 Hermes 凭据直连',
      }
    }
  }
  return null
}
