// Read named providers through Hermes so profile overlays, YAML and variable
// expansion stay with the CLI. Only provider slugs and model IDs leave here.
import { basename, dirname } from 'node:path'
import { promisify } from 'node:util'
import { execCli } from './cli-process.mjs'

const runCli = promisify(execCli)
const text = value => typeof value === 'string' ? value.trim() : ''
const disabled = value => /^(false|no|off|0)$/i.test(String(value).trim())
const MAX_BYTES = 4 * 1024 * 1024
const MAX_CONCURRENT = 4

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

function provider(entry, key = '') {
  if (!entry || typeof entry !== 'object' || disabled(entry.enabled)) return
  const name = (key || text(entry.name)).trim().toLowerCase().replaceAll(' ', '-').replace(/^custom:/, '')
  const url = text(entry.base_url || entry.baseUrl || entry.url || entry.api).replace(/\/+$/, '')
  if (!/^[\w.-]+$/.test(name) || !/^https?:\/\//i.test(url) || /[{}?#]/.test(url)) return
  const parsed = URL.parse(url)
  if (!parsed || parsed.username || parsed.password) return
  const models = entry.models
  const declared = Array.isArray(models) ? models.map(m => text(m) || text(m?.id) || text(m?.name))
    : models && typeof models === 'object' ? Object.keys(models).filter(id => !id.startsWith('__')) : []
  declared.unshift(text(entry.model || entry.default_model || entry.defaultModel))
  return { entry, slug: `custom:${name}`, url, declared, discover: !disabled(entry.discover_models) }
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
      const { data } = JSON.parse(Buffer.concat(chunks).toString())
      if (Array.isArray(data)) return data.map(item => item?.id)
    } catch {
      // Network and JSON errors may include a URL, credentials or response text.
    }
  }
}

export async function discoverHermesCustom(bin, base, selectCustom, { cwd, env, timeoutMs, signal }) {
  const deadline = AbortSignal.timeout(Math.min(timeoutMs, 10_000))
  signal = signal ? AbortSignal.any([signal, deadline]) : deadline
  const get = readConfig(bin, base, { cwd, env, signal })
  const [legacy, keyed] = await Promise.all([get('custom_providers'), get('providers')])
  const configFailed = legacy === undefined || keyed === undefined
  const providers = [
    ...(Array.isArray(legacy) ? legacy.map(entry => provider(entry)) : []),
    ...Object.entries(keyed && !Array.isArray(keyed) ? keyed : {}).map(([key, entry]) => provider(entry, key)),
  ].filter(Boolean)
  const byUrl = Map.groupBy(providers, p => p.url.toLowerCase())
  const failed = new Set()
  async function readProvider(p) {
    const { entry, slug, url, declared, discover } = p
    const keyEnv = text(entry.key_env || entry.api_key_env || entry.keyEnv || entry.apiKeyEnv)
    let apiKey = text(entry.api_key || entry.apiKey)
    if (!apiKey && /^[A-Z_][A-Z0-9_]*$/.test(keyEnv)) {
      // The selected profile's .env overrides values inherited by WishRun.
      apiKey = (discover ? text(await get(keyEnv)) : '') || text(env[keyEnv])
    }
    const secrets = [apiKey, ...Object.values(entry.extra_headers || {})].filter(Boolean)
    const safe = id => !secrets.some(secret => id.includes(secret))
    if (!safe(slug)) return [slug, []]
    const fallback = selectCustom(url, declared).filter(safe)
    if (!discover) return [slug, fallback]

    const unresolved = apiKey.includes('${') || (!apiKey && (keyEnv || entry.key_cmd))
    const result = unresolved ? null : await listModels(p, apiKey, signal).catch(() => null)
    const live = selectCustom(url, result ?? []).filter(safe)
    if (!live.length) failed.add(slug)
    // Successful responses can be partial. Preserve the known catalog only
    // where a single configured provider owns the cached endpoint.
    const cached = byUrl.get(url.toLowerCase()).length === 1 ? selectCustom(url).filter(safe) : []
    return [slug, live.length || cached.length ? [...cached, ...live] : fallback]
  }

  const rows = []
  for (let i = 0; i < providers.length; i += MAX_CONCURRENT) {
    rows.push(...await Promise.all(providers.slice(i, i + MAX_CONCURRENT).map(readProvider)))
  }
  return { rows, failed, configFailed, revalidate: providers.some(p => p.discover) }
}
