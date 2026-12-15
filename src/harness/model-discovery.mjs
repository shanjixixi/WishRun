// Zero-dependency per-harness availability & full model discovery service.
// Runs strictly zero-token probes (never dispatches a chat prompt), watches CLI credential mtimes
// for external login auto-activation, and persists discovered catalogs atomically under dataDir.
import { execCli, killTree, spawnCli } from './cli-process.mjs'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { authFingerprintFor, detectSpecFor, resolveNativeBinary } from './detect-specs.mjs'
import { classifyHarnessAvailability, flattenAcpConfigOptions, launchOf } from './status.mjs'
import { acpBaseModels, dshAccountDefault } from './acp/model-options.mjs'
import { modelEfforts, normalizeEfforts } from '../shared/reasoning-effort.mjs'
import { VERSION } from '../shared/version.mjs'

const CACHE_VERSION = 2
const DEFAULT_PROBE_TIMEOUT_MS = 12_000
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000
const DEFAULT_WATCH_INTERVAL_MS = 20_000
const DEFAULT_CONCURRENCY = 3
const MAX_BUFFER_BYTES = 4 * 1024 * 1024
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

function stripAnsi(s) {
  return String(s || '').replace(ANSI_RE, '')
}

function inferContextWindowFromText(text) {
  const m = /\[(\d+(?:\.\d+)?)\s*([mk])\]/i.exec(String(text || ''))
  if (!m) return null
  const num = Number(m[1])
  if (!Number.isFinite(num) || num <= 0) return null
  return Math.round(num * (m[2].toLowerCase() === 'm' ? 1_000_000 : 1_000))
}

export function normalizeDiscoveredModel(raw, { harness = '', engine = '' } = {}) {
  if (!raw) return null
  const id = typeof raw === 'string'
    ? raw.trim()
    : String(raw.id || raw.modelId || raw.model || raw.resolvedModel || raw.value || '').trim()
  if (!id) return null
  const obj = typeof raw === 'object' ? raw : {}
  const name = String(obj.name || obj.displayName || id).trim() || id
  const description = String(obj.description || '').trim()
  let provider = String(obj.provider || obj.providerID || '').trim()
  if (!provider && id.startsWith('[') && id.endsWith(']')) {
    try {
      const tuple = JSON.parse(id)
      if (Array.isArray(tuple) && tuple.length >= 2 && typeof tuple[0] === 'string') provider = tuple[0].trim()
    } catch {}
  }
  if (!provider && id.includes(':')) provider = id.split(':')[0]
  else if (!provider && id.includes('/')) provider = id.split('/')[0]
  const rawCtx = Number(obj.contextWindow ?? obj.context_window ?? obj.limit?.context ?? 0)
  const contextWindow = (Number.isFinite(rawCtx) && rawCtx > 0)
    ? Math.floor(rawCtx)
    : (inferContextWindowFromText(id) || inferContextWindowFromText(name) || null)
  const reasoningEfforts = modelEfforts(obj)
  const defaultEffort = String(obj.defaultEffort || obj.defaultReasoningEffort || '').trim().toLowerCase()
  return {
    id,
    name,
    ...(description ? { description: description.slice(0, 240) } : {}),
    harness: String(obj.harness || harness || '').trim(),
    engine: String(obj.engine || engine || '').trim(),
    ...(provider ? { provider } : {}),
    ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(obj.isDefault ? { isDefault: true } : {}),
  }
}

export function dedupeModels(list, { preferFirstEfforts = false } = {}) {
  const byKey = new Map()
  for (const item of list || []) {
    if (!item?.id) continue
    const key = `${item.harness || item.engine || ''}\0${item.id}`
    const prev = byKey.get(key)
    if (!prev) {
      byKey.set(key, item)
      continue
    }
    const merged = {
      ...prev,
      ...item,
      name: (item.name && item.name !== item.id) ? item.name : prev.name,
    }
    const desc = item.description || prev.description
    if (desc) merged.description = desc
    else delete merged.description
    const ctx = item.contextWindow || prev.contextWindow
    if (ctx) merged.contextWindow = ctx
    else delete merged.contextWindow
    const usePrevious = !item.reasoningEfforts?.length || (preferFirstEfforts && prev.reasoningEfforts?.length)
    const efforts = usePrevious ? prev.reasoningEfforts : item.reasoningEfforts
    if (efforts?.length) merged.reasoningEfforts = efforts
    else delete merged.reasoningEfforts
    const defEff = item.defaultEffort || prev.defaultEffort
    if (defEff) merged.defaultEffort = defEff
    else delete merged.defaultEffort
    if (prev.isDefault || item.isDefault) merged.isDefault = true
    else delete merged.isDefault
    byKey.set(key, merged)
  }
  return [...byKey.values()]
}

function killChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  killTree(child, 'SIGTERM', { group: false })
  const hard = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      killTree(child, 'SIGKILL', { group: false })
    }
  }, 1500)
  hard.unref?.()
}

function execText(bin, args, { cwd, env, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, signal } = {}) {
  if (signal?.aborted) return Promise.reject(new Error('discovery aborted'))
  return new Promise((resolve, reject) => {
    execCli(bin, args, { cwd, env, timeout: timeoutMs, maxBuffer: MAX_BUFFER_BYTES, windowsHide: true, signal }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = String(stderr || '')
        err.stdout = String(stdout || '')
        reject(err)
        return
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
}

function waitDelay(ms, signal) {
  if (signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(t)
      signal?.removeEventListener?.('abort', done)
      resolve()
    }
    const t = setTimeout(done, ms)
    t.unref?.()
    signal?.addEventListener?.('abort', done, { once: true })
  })
}

export function parseClaudeInitModels(models, meta) {
  const out = []
  for (const entry of Array.isArray(models) ? models : []) {
    if (!entry || typeof entry !== 'object') continue
    const value = String(entry.value || '').trim()
    const resolved = String(entry.resolvedModel || '').trim()
    const id = resolved || value
    if (!id) continue
    const isDefault = value === 'default'
    const name = isDefault ? `${id} (默认)` : String(entry.displayName || id).trim()
    const m = normalizeDiscoveredModel({
      id,
      name,
      description: entry.description || '',
      reasoningEfforts: modelEfforts(entry),
      isDefault,
    }, meta)
    if (m) out.push(m)
  }
  return dedupeModels(out)
}

export function parseCodexModelsList(items, meta) {
  const out = []
  for (const entry of Array.isArray(items) ? items : []) {
    if (!entry || typeof entry !== 'object') continue
    if (entry.hidden === true || String(entry.visibility || '').toLowerCase() === 'hide') continue
    const id = String(entry.model || entry.id || entry.slug || '').trim()
    if (!id) continue
    const m = normalizeDiscoveredModel({
      id,
      name: entry.displayName || entry.display_name || entry.name || id,
      description: entry.description || '',
      reasoningEfforts: modelEfforts(entry),
      defaultReasoningEffort: entry.defaultReasoningEffort || entry.default_reasoning_level,
      contextWindow: entry.contextWindow || entry.context_window,
      isDefault: Boolean(entry.isDefault),
    }, meta)
    if (m) out.push(m)
  }
  return dedupeModels(out)
}

export function parseCursorModelsOutput(stdout, meta) {
  const out = []
  for (const rawLine of stripAnsi(stdout).split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || /^(available|models|loading|fetching|usage|─|═|-+$)/i.test(line)) continue
    const dash = /^([A-Za-z0-9._:/[\]-]+)\s+-\s+(.+)$/.exec(line)
    const tab = !dash ? /^([A-Za-z0-9._:/[\]-]+)\t+(.+)$/.exec(line) : null
    const id = dash ? dash[1] : (tab ? tab[1] : (/^[A-Za-z0-9._:/[\]-]{2,}$/.test(line) ? line : ''))
    if (!id) continue
    const label = dash ? dash[2].trim() : (tab ? tab[2].trim() : id)
    const isDefault = /\((?:default|current)\)/i.test(label)
    const m = normalizeDiscoveredModel({ id, name: label, isDefault }, meta)
    if (m) out.push(m)
  }
  return dedupeModels(out)
}

export function parseOpencodeModelsPayload(payload, meta) {
  const out = []
  const providers = Array.isArray(payload?.providers)
    ? payload.providers
    : (Array.isArray(payload?.all) ? payload.all : (Array.isArray(payload) ? payload : []))
  for (const prov of providers) {
    const pid = String(prov?.id || '').trim()
    const modelsObj = prov?.models
    const entries = Array.isArray(modelsObj)
      ? modelsObj
      : (modelsObj && typeof modelsObj === 'object' ? Object.values(modelsObj) : [])
    for (const entry of entries) {
      const mid = String(entry?.id || '').trim()
      if (!mid) continue
      const fullId = pid && !mid.includes('/') ? `${pid}/${mid}` : mid
      const m = normalizeDiscoveredModel({
        id: fullId,
        name: entry?.name || mid,
        provider: pid,
        contextWindow: entry?.limit?.context || entry?.contextWindow,
        reasoningEfforts: modelEfforts(entry),
      }, meta)
      if (m) out.push(m)
    }
  }
  return dedupeModels(out)
}

export function parseAcpSessionModels(result, meta, { hasApiKey = false } = {}) {
  const r = result && typeof result === 'object' ? result : {}
  const cfgOptions = Array.isArray(r.configOptions) ? r.configOptions : []
  const effortOpt = cfgOptions.find(o => o && (o.id === 'reasoning_effort' || o.category === 'thought_level'))
  const sharedEfforts = normalizeEfforts(flattenAcpConfigOptions(effortOpt?.options))
  const rawLists = [
    ...(Array.isArray(r.models?.availableModels) ? r.models.availableModels : []),
    ...(Array.isArray(r._meta?.modelState?.availableModels) ? r._meta.modelState.availableModels : []),
  ]
  const modelOpt = cfgOptions.find(o => o && (o.id === 'model' || o.category === 'model'))
  const baseModels = acpBaseModels(meta?.engine, modelOpt, rawLists)
  if (baseModels) {
    return baseModels.map(m => normalizeDiscoveredModel({
      ...m, isDefault: m.id === modelOpt.currentValue,
    }, meta))
  }
  for (const opt of flattenAcpConfigOptions(modelOpt?.options)) {
    rawLists.push({
      id: opt.value,
      reasoningEfforts: modelEfforts(opt),
      name: opt.name,
      description: opt.description,
      ...(opt.group ? { provider: opt.group } : {}),
    })
  }
  const account = meta?.engine === 'dsh' ? dshAccountDefault(modelOpt, hasApiKey) : ''
  const currentId = account || String(r.models?.currentModelId || r._meta?.modelState?.currentModelId || modelOpt?.currentValue || '').trim()
  const out = []
  for (const entry of rawLists) {
    const m = normalizeDiscoveredModel(entry, meta)
    if (m) {
      if (currentId && m.id === currentId) m.isDefault = true
      out.push(m)
    }
  }
  // Config rows often repeat availableModels. Apply the engine fallback only after
  // merging them so an option without metadata cannot erase a model's own list.
  const merged = dedupeModels(out)
  if (sharedEfforts.length) {
    for (const m of merged) m.reasoningEfforts ??= sharedEfforts
  }
  return merged
}

function discoverClaudeInit(bin, meta, { cwd, env, timeoutMs, signal }) {
  if (signal?.aborted) return Promise.reject(new Error('discovery aborted'))
  return new Promise((resolve, reject) => {
    const child = spawnCli(bin, [
      '--print', '--verbose',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--permission-mode', 'plan',
    ], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let buf = ''
    let totalBytes = 0
    let stderr = ''
    let settled = false
    const onAbort = () => finish(new Error('discovery aborted'))
    const finish = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      killChild(child)
      err ? reject(err) : resolve(val)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    const timer = setTimeout(() => finish(new Error(`claude initialize timed out after ${timeoutMs} ms`)), timeoutMs)
    timer.unref?.()
    child.stderr.on('data', c => { if (stderr.length < 4000) stderr += String(c) })
    child.stdout.on('data', chunk => {
      totalBytes += Buffer.byteLength(chunk)
      if (totalBytes > MAX_BUFFER_BYTES) {
        finish(new Error('claude initialize stdout exceeded buffer limit'))
        return
      }
      buf += String(chunk)
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        let msg
        try { msg = JSON.parse(trimmed) } catch { continue }
        if (msg.type === 'control_response' && msg.response?.request_id === 'ic-init') {
          if (msg.response?.subtype === 'error') {
            finish(new Error(String(msg.response?.error || stderr || 'claude initialize rejected')))
            return
          }
          finish(null, parseClaudeInitModels(msg.response?.response?.models, meta))
          return
        }
      }
    })
    child.once('error', finish)
    child.once('close', code => {
      finish(new Error(stderr.trim() || `claude initialize exited with code ${code}`))
    })
    child.stdin.on('error', () => {})
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'ic-init', request: { subtype: 'initialize' } }) + '\n')
  })
}

async function discoverCodexAppServer(bin, meta, { cwd, env, home, timeoutMs, signal }) {
  if (signal?.aborted) throw new Error('discovery aborted')
  try {
    const models = await new Promise((resolve, reject) => {
      const child = spawnCli(bin, ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      let buf = ''
      let totalBytes = 0
      let stderr = ''
      let settled = false
      let reqId = 1
      let pages = 0
      const collected = []
      const onAbort = () => finish(new Error('discovery aborted'))
      const finish = (err, val) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener?.('abort', onAbort)
        killChild(child)
        err ? reject(err) : resolve(val)
      }
      signal?.addEventListener?.('abort', onAbort, { once: true })
      const timer = setTimeout(() => finish(new Error(`codex app-server timed out after ${timeoutMs} ms`)), timeoutMs)
      timer.unref?.()
      const requestModels = cursor => {
        reqId += 1
        const params = cursor ? { limit: 100, cursor } : { limit: 100 }
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: reqId, method: 'model/list', params }) + '\n')
      }
      child.stderr.on('data', c => { if (stderr.length < 4000) stderr += String(c) })
      child.stdout.on('data', chunk => {
        totalBytes += Buffer.byteLength(chunk)
        if (totalBytes > MAX_BUFFER_BYTES) {
          finish(new Error('codex app-server stdout exceeded buffer limit'))
          return
        }
        buf += String(chunk)
        const lines = buf.split('\n')
        buf = lines.pop() || ''
        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed) continue
          let msg
          try { msg = JSON.parse(trimmed) } catch { continue }
          if (msg.id === 1) {
            if (msg.error) { finish(new Error(msg.error.message || 'codex initialize error')); return }
            child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n')
            requestModels(null)
          } else if (msg.id === reqId && reqId >= 2) {
            if (msg.error) { finish(new Error(msg.error.message || 'codex model/list error')); return }
            const r = msg.result || {}
            const items = Array.isArray(r.data) ? r.data : (Array.isArray(r.models) ? r.models : [])
            collected.push(...items)
            pages += 1
            if (r.nextCursor && pages < 10) requestModels(r.nextCursor)
            else finish(null, parseCodexModelsList(collected, meta))
            return
          }
        }
      })
      child.once('error', finish)
      child.once('close', code => {
        finish(new Error(stderr.trim() || `codex app-server exited with code ${code}`))
      })
      child.stdin.on('error', () => {})
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'infinite-code-probe', version: VERSION } },
      }) + '\n')
    })
    return models
  } catch (err) {
    if (signal?.aborted) throw err
    const cls = classifyHarnessAvailability(err)
    if (cls.state === 'needs-auth' || cls.state === 'not-installed') throw err
    const cacheFile = join(env?.CODEX_HOME || join(home, '.codex'), 'models_cache.json')
    if (existsSync(cacheFile)) {
      try {
        const cached = JSON.parse(readFileSync(cacheFile, 'utf8'))
        const parsed = parseCodexModelsList(cached?.models || cached?.data, meta)
        if (parsed.length) return parsed
      } catch {}
    }
    throw err
  }
}

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => resolve(port))
    })
    srv.once('error', reject)
  })
}

async function discoverOpencodeHttp(bin, meta, { cwd, env, timeoutMs, signal }) {
  if (signal?.aborted) throw new Error('discovery aborted')
  const port = await getFreeLoopbackPort()
  if (signal?.aborted) throw new Error('discovery aborted')
  const child = spawnCli(bin, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd, env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
  })
  let stderr = ''
  let spawnErr = null
  let activeAc = null
  const onAbort = () => {
    activeAc?.abort()
    killChild(child)
  }
  signal?.addEventListener?.('abort', onAbort, { once: true })
  child.stderr.on('data', c => { if (stderr.length < 4000) stderr += String(c) })
  child.once('error', e => { spawnErr = e })
  const deadline = Date.now() + timeoutMs
  try {
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new Error('discovery aborted')
      if (spawnErr) throw spawnErr
      if (child.exitCode !== null) throw new Error(stderr.trim() || `opencode serve exited (${child.exitCode})`)
      const ac = new AbortController()
      activeAc = ac
      const t = setTimeout(() => ac.abort(), Math.min(2000, Math.max(200, deadline - Date.now())))
      t.unref?.()
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/model`, { signal: ac.signal })
        if (res.ok) {
          const json = await res.json()
          return parseOpencodeModelsPayload(json, meta)
        }
        await res.body?.cancel?.()
      } catch {} finally {
        clearTimeout(t)
        if (activeAc === ac) activeAc = null
      }
      await waitDelay(200, signal)
    }
    throw new Error(`opencode serve timed out after ${timeoutMs} ms`)
  } finally {
    signal?.removeEventListener?.('abort', onAbort)
    killChild(child)
  }
}

function discoverAcpSession(manifest, meta, { cwd, env, timeoutMs, binaryPath = '', signal }) {
  if (signal?.aborted) return Promise.reject(new Error('discovery aborted'))
  const parseSession = result => parseAcpSessionModels(result, meta, { hasApiKey: Boolean(env?.DEEPSEEK_API_KEY) })
  const l = launchOf(manifest)
  const spec = detectSpecFor(manifest)
  const useNativeDirect = Boolean(binaryPath && (l.via === 'launch' || spec?.nativeReplacesNpx))
  const spawnCmd = useNativeDirect ? binaryPath : l.command
  const spawnArgs = useNativeDirect && l.via === 'npx'
    ? [...(manifest?.distribution?.npx?.args || [])]
    : [...l.args]
  if (!spawnCmd) return Promise.resolve([])
  return new Promise((resolve, reject) => {
    const child = spawnCli(spawnCmd, spawnArgs, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let buf = ''
    let totalBytes = 0
    let stderr = ''
    let settled = false
    let settleDelay = null
    let sessionNewResult = null
    let lateConfigOptions = null
    const onAbort = () => finish(new Error('discovery aborted'))
    const finish = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (settleDelay) clearTimeout(settleDelay)
      signal?.removeEventListener?.('abort', onAbort)
      killChild(child)
      err ? reject(err) : resolve(val)
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    const timer = setTimeout(() => finish(new Error(`${manifest.id} session/new timed out after ${timeoutMs} ms`)), timeoutMs)
    timer.unref?.()
    child.stderr.on('data', c => { if (stderr.length < 4000) stderr += String(c) })
    child.stdout.on('data', chunk => {
      totalBytes += Buffer.byteLength(chunk)
      if (totalBytes > MAX_BUFFER_BYTES) {
        finish(new Error(`${manifest.id} stdout exceeded buffer limit`))
        return
      }
      buf += String(chunk)
      const lines = buf.split('\n')
      buf = lines.pop() || ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        let msg
        try { msg = JSON.parse(trimmed) } catch { continue }
        if (msg.method === 'session/update' && msg.params?.update?.sessionUpdate === 'config_option_update' && Array.isArray(msg.params.update.configOptions)) {
          lateConfigOptions = msg.params.update.configOptions
          if (sessionNewResult) {
            const parsed = parseSession({ ...sessionNewResult, configOptions: lateConfigOptions })
            if (parsed.length) { finish(null, parsed); return }
          }
        }
        if (msg.id === 1) {
          if (msg.error) {
            const err = Object.assign(new Error(msg.error.message || 'ACP initialize failed'), { data: msg.error.data })
            finish(err)
            return
          }
          child.stdin.write(JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'session/new',
            params: { cwd, mcpServers: [] },
          }) + '\n')
        } else if (msg.id === 2) {
          if (msg.error) {
            const err = Object.assign(new Error(msg.error.message || 'ACP session/new failed'), { data: msg.error.data })
            finish(err)
            return
          }
          sessionNewResult = msg.result && typeof msg.result === 'object' ? msg.result : {}
          const merged = lateConfigOptions && !Array.isArray(sessionNewResult.configOptions)
            ? { ...sessionNewResult, configOptions: lateConfigOptions }
            : sessionNewResult
          const parsed = parseSession(merged)
          if (parsed.length) {
            finish(null, parsed)
            return
          }
          // Some ACP agents emit config_option_update right after session/new reply; wait briefly before resolving empty.
          settleDelay = setTimeout(() => {
            const finalMerged = lateConfigOptions ? { ...sessionNewResult, configOptions: lateConfigOptions } : sessionNewResult
            finish(null, parseSession(finalMerged))
          }, 800)
          settleDelay.unref?.()
        }
      }
    })
    child.once('error', finish)
    child.once('close', code => {
      finish(new Error(stderr.trim() || `${manifest.id} exited with code ${code}`))
    })
    child.stdin.on('error', () => {})
    const protocolVersion = Number(manifest?._meta?.['infinite-code']?.acpProtocolVersion || 1)
    child.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'infinite-code-probe', version: VERSION },
      },
    }) + '\n')
  })
}

export async function probeHarnessCatalog(manifest, {
  cwd = tmpdir(),
  env = process.env,
  home = homedir(),
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  signal,
} = {}) {
  const metaInfo = manifest?._meta?.['infinite-code'] || {}
  const harness = String(manifest?.id || '').trim()
  const engine = String(metaInfo.engine || harness.replace(/-acp$/i, '')).trim()
  const l = launchOf(manifest)
  const native = resolveNativeBinary(manifest, { env, home, fallbackCommand: l.command })
  if (!native.found || !native.path) {
    return { ok: false, state: 'not-installed', reason: `未检测到本机命令 ${native.command || l.command || harness}`, stage: 'detect', models: [] }
  }
  const spec = detectSpecFor(manifest)
  const strategy = spec?.discovery || ((metaInfo.protocol || 'acp') === 'acp' ? 'acp-session' : 'version-only')
  const meta = { harness, engine }
  const probeCwd = existsSync(cwd) ? cwd : tmpdir()
  const manifestInitMs = Number(metaInfo.timeouts?.initializeMs || 0)
  const effectiveTimeoutMs = manifestInitMs > timeoutMs
    ? Math.min(45_000, manifestInitMs)
    : timeoutMs
  try {
    let models = []
    if (strategy === 'claude-init') {
      models = await discoverClaudeInit(native.path, meta, { cwd: probeCwd, env, timeoutMs: effectiveTimeoutMs, signal })
    } else if (strategy === 'codex-app-server') {
      models = await discoverCodexAppServer(native.path, meta, { cwd: probeCwd, env, home, timeoutMs: effectiveTimeoutMs, signal })
    } else if (strategy === 'cursor-models') {
      const { stdout } = await execText(native.path, ['--list-models'], { cwd: probeCwd, env, timeoutMs: effectiveTimeoutMs, signal })
      models = parseCursorModelsOutput(stdout, meta)
    } else if (strategy === 'opencode-http') {
      models = await discoverOpencodeHttp(native.path, meta, { cwd: probeCwd, env, timeoutMs: effectiveTimeoutMs, signal })
    } else if (strategy === 'acp-session') {
      models = await discoverAcpSession(manifest, meta, { cwd: probeCwd, env, timeoutMs: effectiveTimeoutMs, binaryPath: native.path, signal })
    } else {
      const versionArgs = Array.isArray(metaInfo.streamJson?.versionArgs) ? metaInfo.streamJson.versionArgs : ['--version']
      await execText(native.path, versionArgs, { cwd: probeCwd, env, timeoutMs: Math.min(timeoutMs, 6000), signal })
      // #58: `--version` confirms the CLI binary runs, not login/session readiness; keep state `unknown`.
      return { ok: true, state: 'unknown', reason: '已检测到本机 CLI，待首次会话或手动探活验证登录', stage: 'version', models: [], binaryPath: native.path }
    }
    return { ok: true, state: 'available', reason: '', stage: 'discovery', models, binaryPath: native.path }
  } catch (err) {
    const cls = classifyHarnessAvailability(err)
    return { ok: false, state: cls.state, reason: cls.reason, stage: 'discovery', models: [], binaryPath: native.path }
  }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, filePath)
  } catch (err) {
    try { unlinkSync(tmp) } catch {}
    throw err
  }
}

export function createHarnessDiscoveryService({
  dataDir,
  registry = null,
  workspaceDir = tmpdir(),
  log = console,
  onChange = () => {},
  clock = () => Date.now(),
  env = process.env,
  home = homedir(),
  enabled = false,
  autoStartDelayMs = 3000,
  watchIntervalMs = DEFAULT_WATCH_INTERVAL_MS,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  concurrency = DEFAULT_CONCURRENCY,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  discoverFn = probeHarnessCatalog,
} = {}) {
  const cachePath = dataDir ? join(dataDir, 'model-catalog-cache.json') : ''
  const entries = new Map() // harnessId -> { state, reason, stage, checkedAt, authFingerprint, binaryPath, models }
  const lastObserved = new Map() // harnessId -> `${found}:${binaryPath || ''}:${authFingerprint}`
  const inFlight = new Map() // harnessId -> Promise
  const reprobeQueued = new Set() // harnessIds whose auth/binary fingerprint flipped mid-probe
  const abortController = new AbortController()
  let disposed = false
  let startTimer = null
  let watchTimer = null

  if (cachePath && existsSync(cachePath)) {
    try {
      const raw = JSON.parse(readFileSync(cachePath, 'utf8'))
      if (raw?.version === CACHE_VERSION && raw.entries && typeof raw.entries === 'object') {
        for (const [id, rec] of Object.entries(raw.entries)) {
          if (!rec || typeof rec !== 'object' || !manifests().some(m => m.id === id)) continue
          const models = Array.isArray(rec.models)
            ? dedupeModels(rec.models.map(m => normalizeDiscoveredModel(m, { harness: id })).filter(Boolean))
            : []
          entries.set(id, {
            state: String(rec.state || 'unknown'),
            reason: String(rec.reason || ''),
            stage: String(rec.stage || 'cache'),
            checkedAt: Number(rec.checkedAt || 0),
            authFingerprint: String(rec.authFingerprint || ''),
            binaryPath: String(rec.binaryPath || ''),
            models,
          })
        }
      }
    } catch (err) {
      log?.warn?.('[discovery] ignored corrupt model-catalog-cache.json', { error: String(err?.message || err) })
    }
  }

  function persist() {
    if (!cachePath || disposed) return
    try {
      writeJsonAtomic(cachePath, { version: CACHE_VERSION, updatedAt: clock(), entries: Object.fromEntries(entries) })
    } catch (err) {
      log?.warn?.('[discovery] failed writing model-catalog-cache.json', { error: String(err?.message || err) })
    }
  }

  function manifests() {
    return typeof registry?.list === 'function' ? registry.list() : []
  }

  function observe(manifest) {
    const l = launchOf(manifest)
    const native = resolveNativeBinary(manifest, { env, home, fallbackCommand: l.command })
    const fp = native.found ? authFingerprintFor(manifest, { env, home }) : ''
    return { found: native.found, path: native.path || '', command: native.command, fp, key: `${native.found ? 1 : 0}:${native.path || ''}:${fp}` }
  }

  function getEntry(harnessId) {
    return entries.get(String(harnessId || '')) || null
  }

  function summarySignature(rec) {
    if (!rec) return ''
    return `${rec.state}|${rec.reason}|${JSON.stringify((rec.models || []).map(m => [m.id, m.reasoningEfforts]))}`
  }

  async function refreshOne(idOrEngine, { force = false } = {}) {
    if (disposed) return null
    const key = String(idOrEngine || '').trim()
    const manifest = registry?.get?.(key) || registry?.byEngine?.(key) || manifests().find(m => m.id === key || m._meta?.['infinite-code']?.engine === key)
    if (!manifest) return null
    const id = manifest.id
    if (inFlight.has(id)) return inFlight.get(id)

    const obs = observe(manifest)
    lastObserved.set(id, obs.key)
    const prev = entries.get(id) || null
    const now = clock()
    if (!obs.found) {
      const next = { state: 'not-installed', reason: `未检测到本机命令 ${obs.command || id}`, stage: 'detect', checkedAt: now, authFingerprint: '', binaryPath: '', models: [] }
      if (summarySignature(prev) !== summarySignature(next)) {
        entries.set(id, next)
        persist()
        try { onChange({ harnessId: id, entry: next }) } catch {}
      }
      return next
    }
    const cacheValid = !force && prev && prev.authFingerprint === obs.fp && (now - prev.checkedAt) < cacheTtlMs
      && ((prev.state !== 'unknown' && (prev.state !== 'available' || prev.models.length > 0)) || prev.stage === 'version')
    if (cacheValid) {
      return prev
    }

    const task = (async () => {
      const res = await discoverFn(manifest, { cwd: workspaceDir, env, home, timeoutMs, signal: abortController.signal })
      if (disposed) return prev
      const engine = String(manifest._meta?.['infinite-code']?.engine || id.replace(/-acp$/i, ''))
      const models = dedupeModels((res?.models || []).map(m => normalizeDiscoveredModel(m, { harness: id, engine })).filter(Boolean))
      const keepPrevModels = res?.state === 'error' && prev?.models?.length ? prev.models : models
      const next = {
        state: String(res?.state || (res?.ok ? 'available' : 'error')),
        reason: String(res?.reason || ''),
        stage: String(res?.stage || 'discovery'),
        checkedAt: now,
        authFingerprint: obs.fp,
        binaryPath: String(res?.binaryPath || obs.path || ''),
        models: keepPrevModels,
      }
      const changed = summarySignature(prev) !== summarySignature(next)
      entries.set(id, next)
      persist()
      if (changed) {
        try { onChange({ harnessId: id, entry: next }) } catch {}
      }
      return next
    })().finally(() => {
      inFlight.delete(id)
      if (!disposed && reprobeQueued.delete(id)) {
        void refreshOne(id, { force: true }).catch(err => {
          log?.warn?.('[discovery] queued reprobe failed', { harness: id, error: String(err?.message || err) })
        })
      }
    })
    inFlight.set(id, task)
    return task
  }

  async function refreshAll({ force = false, onlyInstalled = true } = {}) {
    if (disposed) return []
    const all = manifests()
    const targets = []
    for (const m of all) {
      const obs = observe(m)
      const prevKey = lastObserved.get(m.id)
      lastObserved.set(m.id, obs.key)
      if (inFlight.has(m.id) && prevKey !== undefined && prevKey !== obs.key) {
        reprobeQueued.add(m.id)
      }
      if (!obs.found) {
        if (!onlyInstalled) await refreshOne(m.id, { force })
        else {
          const prev = entries.get(m.id)
          if (prev && prev.state !== 'not-installed') {
            entries.set(m.id, { state: 'not-installed', reason: `未检测到本机命令 ${obs.command || m.id}`, stage: 'detect', checkedAt: clock(), authFingerprint: '', binaryPath: '', models: [] })
            persist()
            try { onChange({ harnessId: m.id }) } catch {}
          }
        }
        continue
      }
      targets.push(m)
    }
    const results = []
    const limit = Math.max(1, Math.min(8, Number(concurrency) || DEFAULT_CONCURRENCY))
    let cursor = 0
    const worker = async () => {
      while (!disposed && cursor < targets.length) {
        const cur = targets[cursor++]
        try {
          results.push({ id: cur.id, entry: await refreshOne(cur.id, { force }) })
        } catch (err) {
          log?.warn?.('[discovery] probe error', { harness: cur.id, error: String(err?.message || err) })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, targets.length) }, worker))
    return results
  }

  function pollAuthChanges() {
    if (disposed) return []
    const triggered = []
    for (const m of manifests()) {
      const obs = observe(m)
      const prevKey = lastObserved.get(m.id)
      lastObserved.set(m.id, obs.key)
      if (prevKey !== undefined && prevKey !== obs.key) {
        triggered.push(m.id)
        if (inFlight.has(m.id)) {
          reprobeQueued.add(m.id)
        } else {
          void refreshOne(m.id, { force: true }).catch(err => {
            log?.warn?.('[discovery] auth-change reprobe failed', { harness: m.id, error: String(err?.message || err) })
          })
        }
      }
    }
    return triggered
  }

  function start() {
    if (!enabled || disposed) return
    for (const m of manifests()) lastObserved.set(m.id, observe(m).key)
    if (autoStartDelayMs >= 0) {
      startTimer = setTimeout(() => {
        startTimer = null
        void refreshAll({ force: false, onlyInstalled: true })
      }, autoStartDelayMs)
      startTimer.unref?.()
    }
    if (watchIntervalMs > 0) {
      watchTimer = setInterval(pollAuthChanges, watchIntervalMs)
      watchTimer.unref?.()
    }
  }

  function getCachedModels({ harness = '' } = {}) {
    const filter = String(harness || '').trim()
    const filterBase = filter.replace(/-acp$/i, '')
    const out = []
    for (const [id, rec] of entries.entries()) {
      if (filter) {
        const m = registry?.get?.(id)
        const engine = String(m?._meta?.['infinite-code']?.engine || id.replace(/-acp$/i, ''))
        if (id !== filter && engine !== filter && engine !== filterBase) continue
      }
      if (Array.isArray(rec.models)) out.push(...rec.models)
    }
    return dedupeModels(out)
  }

  function recordExternalModels(harnessId, engine, rawModels) {
    const id = String(harnessId || '').trim()
    if (!id || !Array.isArray(rawModels) || !rawModels.length) return
    const normalized = dedupeModels(rawModels.map(m => normalizeDiscoveredModel(m, { harness: id, engine })).filter(Boolean))
    if (!normalized.length) return
    const prev = entries.get(id)
    const merged = dedupeModels([...(prev?.models || []), ...normalized], { preferFirstEfforts: true })
    if (prev && summarySignature(prev) === summarySignature({ ...prev, models: merged })) return
    entries.set(id, {
      state: prev?.state || 'unknown',
      reason: prev?.reason || '',
      stage: prev?.stage || 'runtime',
      checkedAt: prev?.checkedAt || 0,
      authFingerprint: prev?.authFingerprint || '',
      binaryPath: prev?.binaryPath || '',
      models: merged,
    })
    persist()
  }

  function dispose() {
    disposed = true
    reprobeQueued.clear()
    abortController.abort()
    if (startTimer) { clearTimeout(startTimer); startTimer = null }
    if (watchTimer) { clearInterval(watchTimer); watchTimer = null }
  }

  return {
    start,
    dispose,
    getEntry,
    refreshOne,
    refreshAll,
    pollAuthChanges,
    getCachedModels,
    recordExternalModels,
    isProbing: id => inFlight.has(String(id || '')),
  }
}
