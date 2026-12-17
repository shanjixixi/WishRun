/**
 * Cross-platform credential path discovery for infinite-code's native quota engine.
 *
 * Lookup order for every provider:
 *   explicit credentialPath -> CLI env override -> OS-native CLI config dir -> the selected Hermes profile.
 * #133 Hermes candidates come only from the profile Hermes itself would select (resolveHermesProfile, the same
 * resolver model discovery uses). An unknown selection yields no Hermes candidate: never the root or another
 * profile instead.
 * Never throws on missing, unreadable, or malformed files; never logs raw secrets.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { resolveHermesProfile } from '../harness/detect-specs.mjs'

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

/**
 * #133 The Hermes profile to read: `over.hermesProfile` when the caller already resolved it (the orchestrator
 * passes the one its model discovery uses), else the shared resolver for this env/home, optional launch
 * arguments (`hermesArgs`) and working directory (`cwd`). Returns { home, name } or null (unknown).
 */
export function selectedHermesProfile(over = {}) {
  if (over.hermesProfile !== undefined) return over.hermesProfile?.home ? over.hermesProfile : null
  const { env, home, platform } = platformInfo(over)
  return resolveHermesProfile({ env, home, platform, cwd: over.cwd, args: over.hermesArgs })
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
    case 'hermes': {
      const profile = selectedHermesProfile(over)
      return profile ? ['config.yaml', '.env', 'auth.json'].map(file => join(profile.home, file)) : []
    }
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

/**
 * #133 The first TOML table holding one of `keyNames`, with that same table's `base_url`, so a key is never
 * paired with another provider's endpoint. Returns { key, baseUrl } or null. Quoted string values only.
 */
export function readTomlKeyWithBaseUrl(filePath, keyNames, { exists = existsSync, read = p => readFileSync(p, 'utf8') } = {}) {
  if (!filePath) return null
  try {
    if (!exists(filePath)) return null
    const tables = [{ values: {} }]
    for (const line of read(filePath).split(/\r?\n/)) {
      if (/^\s*\[/.test(line)) { tables.push({ values: {} }); continue }
      const m = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*["']([^"']*)["']/)
      if (m && tables.at(-1).values[m[1]] === undefined) tables.at(-1).values[m[1]] = m[2].trim()
    }
    for (const { values } of tables) {
      const key = keyNames.map(name => values[name]).find(Boolean)
      if (key) return { key, baseUrl: values.base_url || '' }
    }
  } catch {
    // ignore
  }
  return null
}

/**
 * #133 Region of a Kimi/Moonshot endpoint: 'cn' (api.moonshot.cn), 'global' (api.moonshot.ai), 'code' (Kimi Code,
 * api.kimi.com/coding) or 'unknown' for anything else, such as a proxy. Never returns or logs the URL.
 */
export function kimiRegionFromUrl(raw) {
  try {
    const u = new URL(clean(raw))
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443') || u.search || u.hash) return 'unknown'
    const host = u.hostname.toLowerCase()
    const route = u.pathname.replace(/\/+$/, '')
    if (host === 'api.moonshot.cn' && (route === '' || route === '/v1')) return 'cn'
    if (host === 'api.moonshot.ai' && (route === '' || route === '/v1')) return 'global'
    if (host === 'api.kimi.com' && (route === '/coding' || route === '/coding/v1')) return 'code'
  } catch {
    // not a URL
  }
  return 'unknown'
}

/**
 * #133 Hermes v1.0.4 Kimi providers (hermes_cli/auth.py PROVIDER_REGISTRY, plugins/model-providers/kimi-coding):
 * kimi-coding reads KIMI_API_KEY / KIMI_CODING_API_KEY and KIMI_BASE_URL (default api.moonshot.ai), kimi-coding-cn
 * reads KIMI_CN_API_KEY (api.moonshot.cn, no base URL variable). Without a base URL both send sk-kimi- keys to
 * Kimi Code. Registry order is Hermes' scan order.
 */
export const HERMES_KIMI_PROVIDERS = Object.freeze([
  Object.freeze({ id: 'kimi-coding', region: 'global', envKeys: Object.freeze(['KIMI_API_KEY', 'KIMI_CODING_API_KEY']), baseUrlEnv: 'KIMI_BASE_URL' }),
  Object.freeze({ id: 'kimi-coding-cn', region: 'cn', envKeys: Object.freeze(['KIMI_CN_API_KEY']), baseUrlEnv: '' }),
])

// Variables read before #133 that no Hermes provider consumes: kept, but their region is unknown.
export const LEGACY_KIMI_ENV_KEYS = Object.freeze(['KIMI_CODE_API_KEY', 'MOONSHOT_API_KEY'])

/** #133 Region a Kimi key is served from, given its provider default and an explicit base URL (which wins). */
export function kimiKeyRegion(secret, defaultRegion, baseUrl = '') {
  if (clean(baseUrl)) return kimiRegionFromUrl(baseUrl)
  return clean(secret).startsWith('sk-kimi-') ? 'code' : defaultRegion
}

/**
 * #133 Kimi key from the selected Hermes profile's `.env`: { secret, providerId, region, envVar, profile, file, ref }.
 * `accept(providerId)` limits the Hermes provider (kimi-coding / kimi-coding-cn; '' = a legacy variable).
 * A profile `.env` value overrides the process one (hermes_cli/env_loader.py), so KIMI_BASE_URL is read there first.
 */
export function discoverHermesKimiCredential({ io, accept = () => true, ...over } = {}) {
  const profile = selectedHermesProfile(over)
  if (!profile) return null
  const { env, join } = platformInfo(over)
  const file = join(profile.home, '.env')
  const read = key => readDotEnvFirst([file], [key], io)
  const hit = (secret, envVar, providerId, region) => ({
    secret, envVar, providerId, region, profile: profile.name, file,
    ref: `hermes:${profile.name}:${envVar}`, sourceLabel: '本机 Hermes 密钥直连',
  })
  for (const p of HERMES_KIMI_PROVIDERS) {
    if (!accept(p.id)) continue
    for (const envVar of p.envKeys) {
      const secret = read(envVar)
      if (!secret) continue
      const baseUrl = p.baseUrlEnv ? (read(p.baseUrlEnv) || clean(env[p.baseUrlEnv])) : ''
      return hit(secret, envVar, p.id, kimiKeyRegion(secret, p.region, baseUrl))
    }
  }
  if (!accept('')) return null
  for (const envVar of LEGACY_KIMI_ENV_KEYS) {
    const secret = read(envVar)
    if (secret) return hit(secret, envVar, '', kimiKeyRegion(secret, 'unknown'))
  }
  return null
}

const HERMES_OAUTH_IDS = Object.freeze({
  codex: ['openai-codex'],
  claude: ['anthropic'],
  grok: ['xai-oauth'],
  antigravity: ['google-gemini-cli', 'gemini'],
  gemini: ['google-gemini-cli', 'gemini'],
})

const HERMES_ENV_KEYS = Object.freeze({
  deepseek: ['DEEPSEEK_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
})

/**
 * Fallback discovery from the selected Hermes profile's `auth.json` (`credential_pool.<id>[]` then
 * `providers.<id>`) or its `.env` for API-key providers. Kimi has its own reader (discoverHermesKimiCredential).
 * The result carries the profile name and a `ref` ("hermes:<profile>:<variable or provider id>"), never a path hash.
 */
export function discoverHermesCredential(provider, { io, ...over } = {}) {
  const key = String(provider || '').toLowerCase()
  const profile = selectedHermesProfile(over)
  if (!profile) return null
  const { join } = platformInfo(over)
  const envKeys = HERMES_ENV_KEYS[key]
  if (envKeys) {
    const file = join(profile.home, '.env')
    for (const envVar of envKeys) {
      const v = readDotEnvFirst([file], [envVar], io)
      if (v) return { secret: v, envVar, profile: profile.name, ref: `hermes:${profile.name}:${envVar}`, sourceLabel: '本机 Hermes 密钥直连' }
    }
    return null
  }
  const ids = HERMES_OAUTH_IDS[key]
  if (!ids) return null
  const hit = readJsonFirst([join(profile.home, 'auth.json')], io)
  if (!hit) return null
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
      profile: profile.name,
      ref: `hermes:${profile.name}:${id}`,
      sourceLabel: '本机 Hermes 凭据直连',
    }
  }
  return null
}
