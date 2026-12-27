// Read named providers through Hermes so profile overlays, YAML and variable
// expansion stay with the CLI. Only provider slugs and model IDs leave here.
import { createHash } from 'node:crypto'
import { basename, dirname } from 'node:path'
import { promisify } from 'node:util'
import { execCli } from './cli-process.mjs'
import { hermesModelId } from './detect-specs.mjs'

const runCli = promisify(execCli)
const text = value => typeof value === 'string' ? value.trim() : ''
const MAX_BYTES = 4 * 1024 * 1024
const MAX_CONCURRENT = 4
const OLLAMA_PORT = '11434'
// hermes_cli/config_providers.py is_provider_enabled and model_switch_providers.py _discover_flag.
const FALSE_WORDS = new Set(['false', '0', 'no', 'off'])
const NO_DISCOVERY = new Set(['false', 'no', '0'])
// The sentinels config_providers.py _normalize_provider_models drops from a models mapping.
const MODEL_SENTINELS = new Set(['__explicit_model_allowlist__', '__discovered_model_catalog__'])

// Python truthiness of a YAML value read as JSON.
const truthy = v => Array.isArray(v) ? v.length > 0 : v && typeof v === 'object' ? Object.keys(v).length > 0 : Boolean(v)

/** Whether a providers: block is enabled (is_provider_enabled). Legacy custom_providers: entries lose the flag. */
function providerEnabled(entry) {
  if (!Object.hasOwn(entry, 'enabled')) return true
  const flag = entry.enabled
  if (typeof flag === 'boolean') return flag
  if (typeof flag === 'string') return !FALSE_WORDS.has(flag.trim().toLowerCase())
  return truthy(flag)
}

/** discover_models, default on (_discover_flag). Normalization keeps only booleans and strings. */
function discoverFlag(entry) {
  const flag = entry.discover_models
  if (typeof flag === 'boolean') return flag
  return typeof flag === 'string' ? !NO_DISCOVERY.has(flag.toLowerCase()) : true
}

/**
 * #131 The model IDs a named catalog declares, as acp_adapter/model_catalog.py sees them: the entry is first
 * normalized (config_providers.py _normalize_provider_models: a list becomes a mapping of its string items and
 * of each item's `id`, else `name`; a mapping drops the two sentinels; anything else, a string included, is
 * dropped), then read by model_switch.py _declared_model_ids (string keys, trimmed, first spelling of each
 * case-insensitive ID).
 */
export function declaredModelIds(models) {
  let candidates = []
  if (Array.isArray(models)) {
    candidates = models.map(item => typeof item === 'string' ? item
      : item && typeof item === 'object' && !Array.isArray(item) ? (text(item.id) ? item.id : item.name) : null)
  } else if (models && typeof models === 'object') {
    candidates = Object.keys(models).filter(key => !MODEL_SENTINELS.has(key))
  }
  const ids = []
  const seen = new Set()
  for (const candidate of candidates) {
    const id = text(candidate)
    if (id && !seen.has(id.toLowerCase())) {
      seen.add(id.toLowerCase())
      ids.push(id)
    }
  }
  return ids
}

// hermes_cli/models_local.py _root_for_ollama_native_api: the native API root of an OpenAI-style URL.
function nativeRoot(url) {
  let root = text(url).replace(/\/+$/, '')
  if (root.startsWith(':')) root = 'http://127.0.0.1' + root
  else if (root && !root.includes('://')) root = 'http://' + root
  const suffix = ['/api/tags', '/v1/models', '/api', '/v1'].find(s => root.endsWith(s))
  return suffix ? root.slice(0, -suffix.length).replace(/\/+$/, '') : root
}

function sameNativeRoot(a, b) {
  const [x, y] = [a, b].map(url => URL.parse(nativeRoot(url)))
  return Boolean(x && y) && x.origin === y.origin && x.pathname.replace(/\/+$/, '') === y.pathname.replace(/\/+$/, '')
}

/**
 * #131 Whether Hermes reads this endpoint's catalog from Ollama's native /api/tags
 * (models_local.py should_use_ollama_native_catalog, as model_catalog.py _entry_catalog asks it): 'yes', 'no', or
 * 'probe' when Hermes decides by whether /api/tags answers. `key` is the providers: key ('' for a legacy entry),
 * `configuredBase` the URL of the providers.ollama block.
 */
export function hermesNativeEndpoint(key, url, configuredBase = '') {
  const requested = ['ollama', 'custom:ollama'].includes(key.toLowerCase()) ? key.toLowerCase() : 'custom'
  const root = nativeRoot(url)
  const parsed = URL.parse(root)
  const host = parsed?.hostname.toLowerCase() ?? ''
  if (host === 'ollama.com' || host.endsWith('.ollama.com')) return 'no'
  const configured = Boolean(configuredBase && root) && sameNativeRoot(root, configuredBase)
  if (requested === 'ollama') return !root ? 'no' : configuredBase && !configured ? 'probe' : 'yes'
  if (configured) return 'yes'
  if (!root) return 'no'
  if (requested === 'custom:ollama') return 'yes'
  return parsed?.port === OLLAMA_PORT ? 'probe' : 'no'
}

// #131 Hermes v1.0.4 provider_models_cache.json windows (hermes_cli/models.py, models_local.py).
export const HERMES_CACHE_TTL_S = 3600
export const HERMES_NATIVE_TTL_S = 300
export const HERMES_STALE_SERVE_S = 7 * 24 * 3600
// Named-provider outcomes after which no older row of that provider may be kept.
export const AUTHORITATIVE_STATUSES = new Set(['complete', 'empty'])

// Node only offers BLAKE2b-512; Hermes keys custom endpoints with an 8-byte digest, which
// is a different parameter block, not a truncation.
const MASK = (1n << 64n) - 1n
const IV = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
]
const SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4], [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13], [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11], [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5], [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
]
const rotr = (x, n) => ((x >> n) | (x << (64n - n))) & MASK

export function blake2b(input, outlen = 64) {
  const h = IV.slice()
  h[0] ^= 0x01010000n ^ BigInt(outlen)
  const blocks = Math.max(1, Math.ceil(input.length / 128))
  for (let b = 0; b < blocks; b++) {
    const last = b === blocks - 1
    const chunk = Buffer.alloc(128)
    input.copy(chunk, 0, b * 128, Math.min(input.length, (b + 1) * 128))
    const m = Array.from({ length: 16 }, (_, i) => chunk.readBigUInt64LE(i * 8))
    const v = [...h, ...IV]
    v[12] ^= BigInt(last ? input.length : (b + 1) * 128)
    if (last) v[14] ^= MASK
    const g = (a, c, e, d, x, y) => {
      v[a] = (v[a] + v[c] + x) & MASK; v[d] = rotr(v[d] ^ v[a], 32n)
      v[e] = (v[e] + v[d]) & MASK; v[c] = rotr(v[c] ^ v[e], 24n)
      v[a] = (v[a] + v[c] + y) & MASK; v[d] = rotr(v[d] ^ v[a], 16n)
      v[e] = (v[e] + v[d]) & MASK; v[c] = rotr(v[c] ^ v[e], 63n)
    }
    for (let r = 0; r < 12; r++) {
      const s = SIGMA[r % 10]
      g(0, 4, 8, 12, m[s[0]], m[s[1]]); g(1, 5, 9, 13, m[s[2]], m[s[3]])
      g(2, 6, 10, 14, m[s[4]], m[s[5]]); g(3, 7, 11, 15, m[s[6]], m[s[7]])
      g(0, 5, 10, 15, m[s[8]], m[s[9]]); g(1, 6, 11, 12, m[s[10]], m[s[11]])
      g(2, 7, 8, 13, m[s[12]], m[s[13]]); g(3, 4, 9, 14, m[s[14]], m[s[15]])
    }
    for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8]
  }
  const out = Buffer.alloc(64)
  h.forEach((word, i) => out.writeBigUInt64LE(word, i * 8))
  return out.subarray(0, outlen)
}

const API_MODE_ALIASES = {
  openai: 'chat_completions', openai_chat: 'chat_completions', 'openai-chat': 'chat_completions',
  'chat-completions': 'chat_completions', chatcompletions: 'chat_completions', responses: 'codex_responses',
  openai_responses: 'codex_responses', 'openai-responses': 'codex_responses', anthropic: 'anthropic_messages',
  'anthropic-messages': 'anthropic_messages', messages: 'anthropic_messages', bedrock: 'bedrock_converse',
  'bedrock-converse': 'bedrock_converse',
}

// Python json.dumps(..., sort_keys=True) of a str -> str mapping, with its default ASCII escaping.
function pythonJson(headers) {
  const quote = s => JSON.stringify(s).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
  const order = (a, b) => {
    const x = [...a].map(c => c.codePointAt(0))
    const y = [...b].map(c => c.codePointAt(0))
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i]
    return x.length - y.length
  }
  return '{' + Object.keys(headers).sort(order).map(k => quote(k) + ': ' + quote(headers[k])).join(', ') + '}'
}

// hermes_cli/config_providers.py normalize_extra_headers keeps str(value). Only strings convert
// the same way in both runtimes, so any other value leaves the identity unknown.
function hermesHeaders(entry) {
  const raw = entry.extra_headers
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const headers = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || value === undefined) continue
    if (typeof value !== 'string') return null
    headers[key] = value
  }
  return headers
}

function hermesApiMode(entry) {
  const raw = text(entry.api_mode) || (Object.hasOwn(entry, 'api_mode') ? '' : text(entry.apiMode)) || text(entry.transport)
  return API_MODE_ALIASES[raw.toLowerCase()] ?? raw
}

/**
 * #131 The fingerprint Hermes appends to a named endpoint's cache key
 * (_custom_endpoint_fingerprint: blake2b-8 of api_key|api_mode|json(headers)). Empty when it cannot be
 * reproduced exactly; that endpoint's cache row is then never used.
 */
export function hermesEndpointFingerprint(apiKey, entry = {}) {
  const headers = hermesHeaders(entry)
  if (headers === null) return ''
  const blob = [apiKey || '', hermesApiMode(entry), pythonJson(headers)].join('|')
  return blake2b(Buffer.from(blob, 'utf8'), 8).toString('hex')
}

/** How a validated cache row may stand in for its endpoint at `nowSec` (Hermes _disk_serve_tier). */
export function hermesRowTier(row, nowSec, nativeTtl = Boolean(row?.native)) {
  if (!row) return ''
  const age = nowSec - row.at
  if (age < (nativeTtl ? HERMES_NATIVE_TTL_S : HERMES_CACHE_TTL_S)) return 'fresh'
  return row.models.length && age < HERMES_STALE_SERVE_S ? 'stale' : ''
}

/**
 * How a cache row is served as Hermes' native list (_NativePickerModelList), '' when it is not. Three things stay
 * apart, as in hermes_cli/models.py cached_fetch_api_models: the row's own native_catalog flag picks the result
 * type, the endpoint picks the TTL (300 s only for a native endpoint, the generic 1 h otherwise), and an empty
 * native row counts only under a native endpoint. Under any other endpoint a non-empty native row still replaces
 * the declared models and the listing, fresh or stale (probes GK3-GK5), while an empty one is read as a generic
 * row (GK1, GK2).
 */
export function hermesNativeRowTier(row, nowSec, native) {
  if (!row?.native || (!native && !row.models.length)) return ''
  return hermesRowTier(row, nowSec, native)
}

/**
 * #131 One named provider's catalog, aligned with acp_adapter/model_catalog.py _entry_catalog, in order:
 * - discovery off, or nothing to discover with (no credential and not native Ollama): the declared models
 *   are the catalog (complete).
 * - native endpoint (`native`, see hermesNativeEndpoint): a usable native row comes first, as Hermes serves it
 *   from cache (hermes_cli/models.py cached_fetch_api_models): fresh it replaces declared models and is
 *   authoritative, so an empty one clears the provider (empty); stale and non-empty it is still served, as a
 *   refresh that failed. Without one, Ollama's own /api/tags answer (`tags`) replaces declared models the same
 *   way, an empty answer included. When that fails too, the generic listing below follows. Declared models
 *   never pin a native catalog: Hermes normalizes `models` into a mapping first, which
 *   model_switch.py _models_config_is_allowlist never reads as an allowlist.
 * - any other endpoint keeps a non-empty native row's result type: on the generic 1 h TTL, fresh it replaces
 *   declared models and the listing, stale it is served as a refresh that failed (hermesNativeRowTier). An empty
 *   native row there is read as a generic one: never authoritative.
 * - a live listing: declared plus listed models are the catalog (complete). A listing that says it
 *   has more pages is partial and also keeps the cache row.
 * - no usable listing: Hermes serves its generic cache row (failed). Rows past the stale window are
 *   no longer served.
 * `confirmed` is this endpoint identity's last local confirmation ({ ids, at } in ms). A cache row Hermes
 * wrote before it is older than that listing, so it can keep confirmed models but never bring back one
 * the listing removed. A newer row is Hermes' own later listing and stands in full (rowNewer).
 */
export function composeNamedCatalog({ declared = [], discover = true, keyless = false, native = false, tags = null, live = null, partial = false, row = null, nowSec, confirmed = null }) {
  if (!discover || (keyless && !native)) return { ids: declared, status: 'complete' }
  // The endpoint picks the TTL: only a native endpoint serves native rows on the 300 s one.
  const tier = hermesRowTier(row, nowSec, Boolean(row?.native) && native)
  const nativeTier = hermesNativeRowTier(row, nowSec, native)
  const rowNewer = Boolean(tier) && (!confirmed || row.at * 1000 > confirmed.at)
  const cached = !tier ? [] : rowNewer ? row.models : row.models.filter(id => confirmed.ids.includes(id))
  const source = tier ? { rowAt: row.at, rowNewer } : {}
  // A usable native row outranks the generic listing (models.py 2603-2606, model_catalog.py 86-92).
  if (nativeTier === 'fresh') return { ids: row.models, status: row.models.length ? 'complete' : 'empty' }
  if (nativeTier) return { ids: cached, status: 'failed', ...source }
  if (native && tags) return { ids: tags, status: tags.length ? 'complete' : 'empty' }
  if (live?.length) {
    if (!partial) return { ids: [...declared, ...live], status: 'complete' }
    return { ids: [...declared, ...live, ...cached], status: 'partial', ...source }
  }
  if (tier) return { ids: [...declared, ...cached], status: 'failed', ...source }
  return { ids: declared, status: 'failed' }
}

function readConfig(bin, base, { cwd, env, signal }) {
  // A named HERMES_HOME is pinned. Explicitly pin the root as well, even
  // when active_profile would otherwise override a requested default.
  const profile = basename(dirname(base)) === 'profiles' ? [] : ['--profile', 'default']
  const options = { cwd, env: { ...env, HERMES_HOME: base }, signal, timeout: 5000, maxBuffer: MAX_BYTES, windowsHide: true }
  return async section => {
    if (signal.aborted) return
    try {
      const args = ['config', 'get', section, '--json', '--raw', ...profile]
      return JSON.parse(await runCli(bin, args, options))
    } catch (err) {
      // CLI errors, stderr and parse failures can quote the raw config.
      return err?.message?.includes('Config key not set:') ? null : undefined
    }
  }
}

function provider(entry, rawKey = '') {
  // provider_key as config_providers.py coerce_provider_id keeps it: stripped, case kept.
  const key = rawKey.trim()
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || (key && !providerEnabled(entry))) return
  const name = (key || text(entry.name)).trim().toLowerCase().replaceAll(' ', '-').replace(/^custom:/, '')
  const url = text(entry.base_url || entry.baseUrl || entry.url || entry.api).replace(/\/+$/, '')
  if (!/^[\w.-]+$/.test(name) || !/^https?:\/\//i.test(url) || /[{}?#]/.test(url)) return
  const parsed = URL.parse(url)
  if (!parsed || parsed.username || parsed.password) return
  // _entry_catalog: the entry's model first, then its declared IDs, each once.
  const model = text(entry.model || entry.default_model || entry.defaultModel)
  const declared = [...new Set([model, ...declaredModelIds(entry.models)])].filter(Boolean)
  // get_compatible_custom_providers keeps the first entry of each display name, URL and model.
  const pair = [text(entry.name) || key, url.toLowerCase(), model].map(s => s.toLowerCase()).join('\n')
  return { entry, key, slug: `custom:${name}`, url, declared, discover: discoverFlag(entry), pair }
}

async function listModels({ url, entry }, apiKey, signal) {
  const mode = text(entry.api_mode || entry.apiMode || entry.transport)
  const headers = new Headers()
  if (apiKey && /^(anthropic[_-]messages|anthropic|messages)$/i.test(mode)) {
    headers.set('x-api-key', apiKey)
    headers.set('anthropic-version', '2023-06-01')
  } else if (apiKey) headers.set('Authorization', 'Bearer ' + apiKey)
  for (const [key, value] of Object.entries(entry.extra_headers || {})) headers.set(key, value)

  const alternate = url.endsWith('/v1') ? url.slice(0, -3) : url + '/v1'
  for (const base of [url, alternate]) {
    if (signal.aborted) break
    try {
      // Never forward custom auth headers to a redirect target.
      const res = await fetch(base + '/models', {
        headers, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
      })
      if (!res.ok) {
        await res.body?.cancel()
        continue
      }
      const chunks = []
      let length = 0
      for await (const chunk of res.body) {
        length += chunk.length
        if (length > MAX_BYTES) return
        chunks.push(chunk)
      }
      const { data, has_more: more } = JSON.parse(Buffer.concat(chunks).toString())
      // Hermes reads one page as the whole list. Only an explicit next page marks it partial.
      if (Array.isArray(data)) return { ids: data.map(item => item?.id), partial: more === true }
    } catch {
      // Network and JSON errors may include a URL, credentials or response text.
    }
  }
}

// #131 Ollama's native catalog (models_local.py probe_ollama_local_models and _parse_ollama_tags): the model IDs,
// possibly none, or undefined when the endpoint did not answer like Ollama. Extra headers win over the key.
async function listNativeModels({ url, entry }, apiKey, signal, timeoutMs) {
  const headers = new Headers()
  for (const [key, value] of Object.entries(entry.extra_headers || {})) headers.set(key, value)
  if (apiKey && !headers.has('authorization')) headers.set('Authorization', 'Bearer ' + apiKey)
  try {
    const res = await fetch(nativeRoot(url) + '/api/tags', {
      headers, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    })
    if (!res.ok) {
      await res.body?.cancel()
      return
    }
    const chunks = []
    let length = 0
    for await (const chunk of res.body) {
      length += chunk.length
      if (length > MAX_BYTES) return
      chunks.push(chunk)
    }
    const raw = JSON.parse(Buffer.concat(chunks).toString())?.models
    if (!Array.isArray(raw) || raw.some(item => !item || typeof item !== 'object' || Array.isArray(item))) return
    const ids = [...new Set(raw.map(item => String(item.model || item.name || '').trim()).filter(Boolean))]
    return raw.length && !ids.length ? undefined : ids
  } catch {
    // Network and JSON errors may include a URL, credentials or response text.
  }
}

// A stable, non-reversible owner for rows kept while a provider is unavailable. Any change of
// endpoint, credential, API mode or headers starts a different source.
function identityKey(url, entry, apiKey, keyEnv) {
  const headers = Object.entries(entry.extra_headers || {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const parts = [url.toLowerCase(), apiKey, text(entry.api_key || entry.apiKey), hermesApiMode(entry), headers, keyEnv, text(entry.key_cmd)]
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}

// Several entries can share a slug. Hermes then drops the slug for an empty one and never
// counts a slug as complete while any of its entries failed.
const STATUS_RANK = { complete: 0, partial: 1, failed: 2, empty: 3 }

/**
 * Every named provider of the selected profile. `confirmed` holds the last local confirmation of each
 * endpoint identity ({ [slug]: { entries: { [key]: { ids, at } } } }). Each slug reports its aggregate
 * status and identity plus one record per entry: identity key, status, its own model IDs, for an
 * authoritative entry the time its result was in hand (`confirmedAt`, ms on `clock`) and, when a cache
 * row was used, that row's write time and whether it postdates the confirmation.
 * #131 `confirmedAt` is read after the listing arrives, not when the scan began: Hermes may write a
 * row during the request, and that row must count as older than the listing that answered after it.
 */
export async function discoverHermesCustom(bin, base, selectCustom, { cwd, env, timeoutMs, signal, now = Date.now(), clock = Date.now, confirmed = {} }) {
  const deadline = AbortSignal.timeout(Math.min(timeoutMs, 10_000))
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline
  const get = readConfig(bin, base, { cwd, env, signal })
  const [legacy, keyed] = await Promise.all([get('custom_providers'), get('providers')])
  const configFailed = legacy === undefined || keyed === undefined
  const providersBlock = keyed && typeof keyed === 'object' && !Array.isArray(keyed) ? keyed : {}
  // get_compatible_custom_providers: legacy entries first, then enabled providers: blocks in config order (the
  // order `config get --json` prints). The first entry of each provider_key, trimmed and lowercased, stays, and
  // each display name, URL and model once; an entry skipped for either claims neither.
  const keys = new Set()
  const pairs = new Set()
  // _named_custom_provider_catalogs then drops every entry whose key matches a disabled providers: block.
  const disabledKeys = new Set(Object.entries(providersBlock)
    .filter(([, entry]) => entry && typeof entry === 'object' && !Array.isArray(entry) && !providerEnabled(entry))
    .map(([key]) => key.trim().toLowerCase()))
  const providers = [
    ...(Array.isArray(legacy) ? legacy.map(entry => provider(entry)) : []),
    ...Object.entries(providersBlock).map(([key, entry]) => provider(entry, key)),
  ].filter(p => {
    if (!p) return false
    const id = p.key.toLowerCase()
    if ((id && keys.has(id)) || pairs.has(p.pair)) return false
    if (id) keys.add(id)
    pairs.add(p.pair)
    return true
  }).filter(p => !disabledKeys.has(p.key.toLowerCase()))
  // models_local.py _configured_ollama_base_url.
  const ollama = providersBlock.ollama
  const ollamaBase = ollama && typeof ollama === 'object' ? text(ollama.base_url || ollama.api || ollama.url) : ''
  const nowSec = now / 1000
  const owners = new Map()
  async function readProvider(p) {
    const { entry, slug, url, declared, discover } = p
    const keyEnv = text(entry.key_env || entry.api_key_env || entry.keyEnv || entry.apiKeyEnv)
    let apiKey = text(entry.api_key || entry.apiKey)
    if (!apiKey && /^[A-Z_][A-Z0-9_]*$/.test(keyEnv)) {
      // The selected profile's .env overrides values inherited by WishRun.
      apiKey = (discover ? text(await get(keyEnv)) : '') || text(env[keyEnv])
    }
    // A placeholder key (a local proxy often takes the provider's own name) or a header value such as 1 says nothing
    // secret, yet would drop every slug and model ID containing it. Values of 8 characters and more stay filtered, also
    // when YAML reads them as a number.
    const secrets = [apiKey, ...Object.values(entry.extra_headers || {})]
      .map(value => String(value ?? '').trim()).filter(value => value.length >= 8)
    const safe = id => !secrets.some(secret => id.includes(secret))
    if (!safe(slug)) return [slug, []]

    // A key WishRun cannot resolve may still reach Hermes. _entry_catalog never runs key_cmd, so without a key
    // or key_env the endpoint has no credential at all.
    const unresolved = apiKey.includes('${') || (!apiKey && Boolean(keyEnv))
    const keyless = !apiKey && !unresolved
    // Without the exact credential WishRun cannot tell which cache row Hermes would read.
    const fp = unresolved ? '' : hermesEndpointFingerprint(apiKey, entry)
    const valid = id => hermesModelId(id) && safe(id) && !(fp && id.includes(fp))
    const cached = fp ? selectCustom(url, fp) : null
    const row = cached && { ...cached, models: cached.models.filter(valid) }
    const key = identityKey(url, entry, apiKey, keyEnv)
    const reach = discover && !unresolved
    // Native Ollama: 'probe' is decided as Hermes does, by whether /api/tags answers.
    const kind = reach ? hermesNativeEndpoint(p.key, url, ollamaBase) : 'no'
    let native = kind === 'yes'
    // A usable native row is served before any listing (composeNamedCatalog), so a known native endpoint asks nothing.
    const nativeServed = native && Boolean(row?.native && hermesRowTier(row, nowSec))
    let tags = null
    if (kind === 'probe' || (native && !nativeServed)) {
      tags = await listNativeModels(p, apiKey, signal, kind === 'probe' ? 500 : 1500) ?? null
      if (kind === 'probe') native = tags !== null
    }
    // Hermes serves a usable native row from cache without a synchronous request, under any endpoint; a stale one
    // it refreshes off-thread itself (cached_fetch_api_models).
    const generic = reach && !hermesNativeRowTier(row, nowSec, native) && (native ? !tags : !keyless)
    const listed = generic ? await listModels(p, apiKey, signal).catch(() => null) : null
    const resultAt = clock()
    const { ids, status, rowAt, rowNewer } = composeNamedCatalog({
      declared: declared.filter(valid), discover, keyless, native, tags: tags && tags.filter(valid),
      row, nowSec, confirmed: confirmed?.[slug]?.entries?.[key] ?? null,
      live: listed ? listed.ids.filter(valid) : null, partial: Boolean(listed?.partial),
    })
    const owner = owners.get(slug) || { status, entries: [] }
    if (STATUS_RANK[status] > STATUS_RANK[owner.status]) owner.status = status
    owner.entries.push({
      key, status, ids: [...new Set(ids)],
      ...((status === 'complete' || status === 'empty') && { confirmedAt: resultAt }),
      ...(rowAt !== undefined && { rowAt, rowNewer }),
    })
    owners.set(slug, owner)
    return [slug, ids]
  }

  const rows = []
  for (let i = 0; i < providers.length; i += MAX_CONCURRENT) {
    rows.push(...await Promise.all(providers.slice(i, i + MAX_CONCURRENT).map(readProvider)))
  }
  const named = new Map([...owners].map(([slug, { status, entries }]) => {
    const keys = entries.map(e => e.key)
    const key = keys.length === 1 ? keys[0] : createHash('sha256').update(keys.sort().join('|')).digest('hex').slice(0, 32)
    return [slug, { status, key, entries }]
  }))
  return { rows, named, configFailed, revalidate: providers.some(p => p.discover) }
}
