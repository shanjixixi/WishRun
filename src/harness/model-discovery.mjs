// Zero-dependency per-harness availability & full model discovery service.
// Runs strictly zero-token probes (never dispatches a chat prompt), watches credential changes
// for external login auto-activation, and persists discovered catalogs atomically under dataDir.
import { execCli, killTree, spawnCli } from './cli-process.mjs'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { probeDirectory, releaseSession } from './acp/session-cleanup.mjs'
import {
  authSnapshotFor, codexModelFields, detectSpecFor,
  readDiscoveryFile, resolveHermesDiscoveryHome, resolveNativeBinary,
} from './detect-specs.mjs'
import { hermesDefault } from './hermes-default.mjs'
import { discoverHermesCustom } from './hermes-custom-models.mjs'
import { classifyHarnessAvailability, flattenAcpConfigOptions, launchOf } from './status.mjs'
import { acpBaseModels, dshAccountDefault } from './acp/model-options.mjs'
import { modelEfforts, normalizeEfforts } from '../shared/reasoning-effort.mjs'
import { VERSION } from '../shared/version.mjs'

export { probeDirectory }

const CACHE_VERSION = 2
const DEFAULT_PROBE_TIMEOUT_MS = 12_000
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000
const DEFAULT_WATCH_INTERVAL_MS = 20_000
export const DEFAULT_MIN_REPROBE_INTERVAL_MS = 5 * 60 * 1000
const MANUAL_DEBOUNCE_MS = 1000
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
  const autoProvider = obj.autoProvider === true
  let provider = String(obj.provider || obj.providerID || '').trim()
  if (!provider && id.startsWith('[') && id.endsWith(']')) {
    try {
      const tuple = JSON.parse(id)
      if (Array.isArray(tuple) && tuple.length >= 2 && typeof tuple[0] === 'string') provider = tuple[0].trim()
    } catch {}
  }
  if (!provider && !autoProvider) {
    if (id.includes(':')) provider = id.split(':')[0]
    else if (id.includes('/')) provider = id.split('/')[0]
  }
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
    ...(autoProvider ? { autoProvider } : provider ? { provider } : {}),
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
    // Runtime rows can infer a provider from a slash or variant suffix. The
    // configured automatic route survives enrichment and disk round trips.
    if (merged.autoProvider) delete merged.provider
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
    const m = normalizeDiscoveredModel(codexModelFields(entry), meta)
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
        const cached = JSON.parse(readDiscoveryFile(cacheFile))
        const parsed = parseCodexModelsList(cached?.models || cached?.data, meta)
        if (parsed.length) return parsed
      } catch {}
    }
    throw err
  }
}

// Hermes persists session/new even if the client immediately disconnects.
// The CLI config reader and named /models requests need no ACP session.
async function discoverHermesLocal(meta, bin, base, { hermesRows, selectCustom, readDefault }, options) {
  const models = []
  const [custom, fallback] = await Promise.all([
    selectCustom ? discoverHermesCustom(bin, base, selectCustom, options) : null,
    readDefault ? hermesDefault(bin, readDefault(), options) : null,
  ])
  if (fallback) {
    const [source, name] = fallback
    const provider = source.toLowerCase() === 'auto' ? '' : source
    const id = provider ? `${provider}:${name}` : name
    models.push(normalizeDiscoveredModel({ id, provider, name, autoProvider: !provider, isDefault: true }, meta))
  }
  for (const [source, ids] of [...hermesRows, ...(custom?.rows ?? [])]) {
    // Hermes resolves "auto" at runtime. A literal prefix would pin the model to it.
    const provider = source.toLowerCase() === 'auto' ? '' : source
    for (const model of ids) {
      const id = provider ? `${provider}:${model}` : model
      models.push(normalizeDiscoveredModel({ id, provider, name: model }, meta))
    }
  }
  return {
    models: dedupeModels(models), failedProviders: custom?.failed,
    configFailed: Boolean(custom?.configFailed),
    revalidateHermes: Boolean(custom?.revalidate || custom?.configFailed),
    reason: custom?.configFailed || custom?.failed.size
      ? '自定义供应商目录刷新不完整，保留已知模型，登录状态待会话验证'
      : '已读取 Hermes 模型目录，登录状态待会话验证',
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

async function discoverAcpOptions(manifest, meta, { cwd, env, timeoutMs, binaryPath = '', signal, manual }) {
  if (signal?.aborted) return Promise.reject(new Error('discovery aborted'))
  const parseSession = result => parseAcpSessionModels(result, meta, { hasApiKey: Boolean(env?.DEEPSEEK_API_KEY) })
  const l = launchOf(manifest)
  const spec = detectSpecFor(manifest)
  const useNativeDirect = Boolean(binaryPath && (l.via === 'launch' || spec?.nativeReplacesNpx))
  const spawnCmd = useNativeDirect ? binaryPath : l.command
  const spawnArgs = useNativeDirect && l.via === 'npx'
    ? [...(manifest?.distribution?.npx?.args || [])]
    : [...l.args]
  if (!spawnCmd) return []
  // A native Claude install alone must not trigger a package download for preview.
  if (spec?.discovery === 'claude-init' && l.via === 'npx') spawnArgs.unshift('--offline')
  const child = spawnCli(spawnCmd, spawnArgs, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let buf = ''
  let totalBytes = 0
  let stderr = ''
  let seq = 0
  let pending = null
  let failure = null
  let sessionId = ''
  let caps
  const late = Promise.withResolvers()
  const deadline = Date.now() + timeoutMs
  const remaining = () => Math.max(1, deadline - Date.now())
  const abort = () => pending?.reject(new Error('discovery aborted'))
  const fail = err => {
    failure = err
    pending?.reject(err)
  }
  // One outstanding request at a time. Cleanup has its own bounded budget after
  // timeout/abort so the child stays alive until close and delete have replied.
  async function request(method, params, { timeoutMs = remaining() } = {}) {
    if (failure) throw failure
    const id = ++seq
    const rpc = Promise.withResolvers()
    pending = { ...rpc, id }
    const timer = setTimeout(() => rpc.reject(new Error(`${manifest.id} ${method} timed out`)), timeoutMs)
    try {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      return await rpc.promise
    } finally {
      clearTimeout(timer)
      pending = null
    }
  }
  child.once('error', fail)
  child.once('close', code => fail(new Error(stderr.trim() || `${manifest.id} exited with code ${code}`)))
  child.stdin.on('error', fail)
  child.stderr.on('data', c => { if (stderr.length < 4000) stderr += String(c) })
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    if (failure) return
    totalBytes += Buffer.byteLength(chunk)
    if (totalBytes > MAX_BUFFER_BYTES) return fail(new Error(`${manifest.id} stdout exceeded buffer limit`))
    buf += chunk
    const lines = buf.split('\n')
    buf = lines.pop() || ''
    for (const line of lines) {
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg?.method === 'session/update' && msg.params?.update?.sessionUpdate === 'config_option_update'
        && Array.isArray(msg.params.update.configOptions)) late.resolve(msg.params.update.configOptions)
      if (!pending || msg?.method || msg?.id !== pending.id) continue
      if (msg.error) pending.reject(Object.assign(new Error(msg.error.message || 'ACP request failed'), { code: msg.error.code, data: msg.error.data }))
      else pending.resolve(msg.result || {})
    }
  })
  signal?.addEventListener('abort', abort, { once: true })
  try {
    const init = await request('initialize', {
      protocolVersion: Number(manifest?._meta?.['infinite-code']?.acpProtocolVersion || 1),
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'infinite-code-probe', version: VERSION },
    })
    caps = init.agentCapabilities?.sessionCapabilities
    if (caps?.options) {
      // Preview is unstable. Reserve time for the explicit manual fallback.
      const budget = manual ? Math.ceil(remaining() / 2) : remaining()
      const preview = await request('session/options', { cwd: resolvePath(cwd) }, { timeoutMs: budget }).catch(() => null)
      const models = parseSession(preview)
      if (models.length) return models
    }
    if (signal?.aborted) throw new Error('discovery aborted')
    if (manual !== true) return []
    const result = await request('session/new', { cwd: probeDirectory(cwd), mcpServers: [] })
    sessionId = result.sessionId
    if (!sessionId) throw new Error('ACP session/new returned no sessionId')
    const models = parseSession(result)
    if (models.length) return models
    // Some agents send config_option_update immediately after the reply.
    const timer = setTimeout(() => late.resolve([]), Math.min(800, remaining()))
    try { return parseSession({ ...result, configOptions: await late.promise }) } finally { clearTimeout(timer) }
  } finally {
    signal?.removeEventListener('abort', abort)
    await releaseSession(request, caps, sessionId, { probe: true })
    killChild(child)
  }
}

function discoveryStrategy(manifest) {
  const protocol = manifest?._meta?.['infinite-code']?.protocol || 'acp'
  return detectSpecFor(manifest)?.discovery || (protocol === 'acp' ? 'acp-options' : 'version-only')
}

export async function probeHarnessCatalog(manifest, {
  cwd = tmpdir(),
  env = process.env,
  home = homedir(),
  hermesHome,
  hermesRows,
  selectCustom,
  readDefault,
  manual = false,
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
  const strategy = discoveryStrategy(manifest)
  const meta = { harness, engine }
  const probeCwd = existsSync(cwd) ? cwd : tmpdir()
  const manifestInitMs = Number(metaInfo.timeouts?.initializeMs || 0)
  const effectiveTimeoutMs = manifestInitMs > timeoutMs
    ? Math.min(45_000, manifestInitMs)
    : timeoutMs
  try {
    let models = []
    if (strategy === 'claude-init') {
      // Claude's ACP wrapper may support preview. Never open a session here:
      // the native control initialize remains a zero-session fallback.
      models = await discoverAcpOptions(manifest, meta, { cwd: probeCwd, env, timeoutMs: effectiveTimeoutMs, signal }).catch(() => [])
      if (!models.length) models = await discoverClaudeInit(native.path, meta, { cwd: probeCwd, env, timeoutMs: effectiveTimeoutMs, signal })
    } else if (strategy === 'codex-app-server') {
      models = await discoverCodexAppServer(native.path, meta, { cwd: probeCwd, env, home, timeoutMs: effectiveTimeoutMs, signal })
    } else if (strategy === 'hermes-local') {
      if (signal?.aborted) throw new Error('discovery aborted')
      const base = hermesHome === undefined ? resolveHermesDiscoveryHome({ env, home, cwd, args: l.args }) : hermesHome
      const local = { ok: Boolean(base), state: 'unknown', stage: 'local', binaryPath: native.path }
      if (!base) return { ...local, models, reason: '所选 Hermes profile 无效或不存在，未读取模型目录' }
      const snapshot = hermesRows === undefined
        ? authSnapshotFor(manifest, { env, home, cwd, hermesHome: base }) : { hermesRows, selectCustom, readDefault }
      const catalog = await discoverHermesLocal(meta, native.path, base, snapshot, { cwd: probeCwd, env, timeoutMs, signal })
      return { ...local, ...catalog }
    } else if (strategy === 'cursor-models') {
      const { stdout } = await execText(native.path, ['--list-models'], { cwd: probeCwd, env, timeoutMs: effectiveTimeoutMs, signal })
      models = parseCursorModelsOutput(stdout, meta)
    } else if (strategy === 'opencode-http') {
      models = await discoverOpencodeHttp(native.path, meta, { cwd: probeCwd, env, timeoutMs: effectiveTimeoutMs, signal })
    } else if (strategy === 'acp-options') {
      models = await discoverAcpOptions(manifest, meta, { cwd: probeCwd, env, timeoutMs: effectiveTimeoutMs, binaryPath: native.path, signal, manual })
      if (!manual && !models.length) return { ok: true, state: 'unknown', reason: '未取得模型预览，待手动刷新或首次会话', stage: 'preview', models, binaryPath: native.path }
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
  minReprobeIntervalMs = Number(env.INFINITE_CODE_MIN_REPROBE_INTERVAL_MS),
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  concurrency = DEFAULT_CONCURRENCY,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  discoverFn = probeHarnessCatalog,
} = {}) {
  const cachePath = dataDir ? join(dataDir, 'model-catalog-cache.json') : ''
  const entries = new Map() // harnessId -> { state, reason, stage, checkedAt, authFingerprint, binaryPath, models }
  const probes = new Map() // One admission state per harness, shared by every caller.
  const minInterval = Number.isSafeInteger(minReprobeIntervalMs) && minReprobeIntervalMs > 0
    ? minReprobeIntervalMs : DEFAULT_MIN_REPROBE_INTERVAL_MS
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
            profileId: /^[a-f0-9]{64}$/.test(rec.profileId || '') ? rec.profileId : '',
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

  function manifestFor(key) {
    return registry?.get?.(key) || registry?.byEngine?.(key) || manifests().find(m => m.id === key || m._meta?.['infinite-code']?.engine === key)
  }

  function observe(manifest) {
    const l = launchOf(manifest)
    const native = resolveNativeBinary(manifest, { env, home, fallbackCommand: l.command })
    // Use the same directory for the fingerprint and the local read.
    const hermesHome = native.found && native.spec?.discovery === 'hermes-local'
      ? resolveHermesDiscoveryHome({ env, home, cwd: workspaceDir, args: l.args }) : undefined
    const { fingerprint: fp, hermesRows, selectCustom, readDefault } = native.found
      ? authSnapshotFor(manifest, { env, home, cwd: workspaceDir, hermesHome }) : { fingerprint: '' }
    const profileId = hermesHome ? createHash('sha256').update(hermesHome).digest('hex') : ''
    return { found: native.found, path: native.path || '', command: native.command, fp, hermesHome, profileId, hermesRows, selectCustom, readDefault, key: `${native.found ? 1 : 0}:${native.path || ''}:${fp}` }
  }

  function getEntry(harnessId) {
    return entries.get(String(harnessId || '')) || null
  }

  function summarySignature(rec) {
    if (!rec) return ''
    return `${rec.state}|${rec.reason}|${JSON.stringify((rec.models || []).map(m => [m.id, m.reasoningEfforts]))}`
  }

  function probeState(id) {
    if (!probes.has(id)) probes.set(id, {})
    return probes.get(id)
  }

  function clearPending(state) {
    clearTimeout(state.timer)
    state.timer = null
    state.pending = false
  }

  function armPending(id, state) {
    if (disposed || !state.pending || state.inFlight || state.timer) return
    const remaining = Math.max(0, state.lastProbeAt + minInterval - clock())
    state.timer = setTimeout(() => {
      state.timer = null
      const manifest = manifestFor(id)
      // Sample again at admission so multiple changes coalesce and reversions cancel.
      if (!disposed && manifest) pollOne(manifest)
    }, Math.min(remaining, 2 ** 31 - 1))
    state.timer.unref?.()
  }

  // The only entry to discovery. A poll reports new work only. RPC and startup
  // callers may also join the existing promise or read the current cache.
  function requestProbe(manifest, { force = false, watch = false, onlyInstalled = false, revalidate = false } = {}) {
    const id = manifest.id
    const state = probeState(id)
    const obs = observe(manifest)
    state.lastObserved ??= obs.key
    const changed = state.lastObserved !== obs.key
    const prev = getEntry(id)
    const now = clock()
    if (!changed) {
      clearPending(state)
      // A named endpoint can change with no local edits. Let expired local
      // entries through the normal in-flight, throttle and cache checks.
      const expiredCustom = obs.selectCustom && state.revalidateHermes !== false
        && prev?.stage === 'local' && now - prev.checkedAt >= cacheTtlMs
      if (watch && !expiredCustom) return null
    }

    // A missing command may just be mid-update. Keep the previous observation
    // and catalog until the same gate admits the change or the command returns.
    const manual = force === true
    const throttled = state.lastProbeAt !== undefined && now - state.lastProbeAt < minInterval
    if (state.inFlight || (!manual && throttled)) {
      if (changed) {
        state.pending = true
        armPending(id, state)
      }
      return null
    }

    if (!obs.found) {
      state.lastObserved = obs.key
      clearPending(state)
      if (onlyInstalled && !prev) return null
      const next = { state: 'not-installed', reason: `未检测到本机命令 ${obs.command || id}`, stage: 'detect', checkedAt: now, authFingerprint: '', binaryPath: '', models: [] }
      if (summarySignature(prev) !== summarySignature(next)) {
        entries.set(id, next)
        persist()
        try { onChange({ harnessId: id, entry: next }) } catch {}
      }
      return Promise.resolve(next)
    }

    if (!changed && manual && state.lastManualAt !== undefined && now - state.lastManualAt < MANUAL_DEBOUNCE_MS) return null
    if (!changed && !manual && !revalidate && prev && prev.binaryPath === obs.path && prev.authFingerprint === obs.fp
      && now - prev.checkedAt < cacheTtlMs
      && ((prev.state !== 'unknown' && (prev.state !== 'available' || prev.models.length > 0)) || prev.stage === 'version' || prev.stage === 'preview' || prev.stage === 'local')) {
      if (prev.stage === 'local') state.hermesHome = obs.hermesHome
      return null
    }

    clearPending(state)
    state.lastObserved = obs.key
    state.lastProbeAt = now
    state.lastManualAt = manual ? now : undefined
    // Reserve the slot before even a synchronous discovery callback can re-enter.
    const { promise, resolve, reject } = Promise.withResolvers()
    state.inFlightManual = manual
    state.inFlight = promise.finally(() => {
      state.inFlight = null
      armPending(id, state)
    })
    runProbe(manifest, obs, now, manual).then(resolve, reject)
    return state.inFlight
  }

  async function runProbe(manifest, obs, now, manual) {
    const id = manifest.id
    const res = await discoverFn(manifest, {
      manual, cwd: workspaceDir, env, home, hermesHome: obs.hermesHome, hermesRows: obs.hermesRows, selectCustom: obs.selectCustom, readDefault: obs.readDefault,
      timeoutMs, signal: abortController.signal,
    })
    if (disposed) return null
    const prev = getEntry(id)
    const engine = String(manifest._meta?.['infinite-code']?.engine || id.replace(/-acp$/i, ''))
    let models = dedupeModels((res?.models || []).map(m => normalizeDiscoveredModel(m, { harness: id, engine })).filter(Boolean))
    if ((res?.state === 'error' || res?.stage === 'preview') && prev?.models?.length) models = prev.models
    // A local read may lack effort levels and models learned during real sessions.
    if (res?.stage === 'local') {
      const state = probeState(id)
      if (res.ok && prev?.models?.length) {
        if ((prev.stage === 'runtime' && (!prev.profileId || prev.profileId === obs.profileId)) || (prev.authFingerprint === obs.fp && (!prev.profileId || prev.profileId === obs.profileId))) {
          models = dedupeModels([...models, ...prev.models])
        } else if (obs.profileId && prev.profileId === obs.profileId) {
          // A changed local catalog invalidates old rows, not session choices for surviving IDs.
          const efforts = new Map(prev.models.map(m => [m.id, m.reasoningEfforts]))
          for (const model of models) {
            const levels = efforts.get(model.id)
            if (levels?.length) model.reasoningEfforts ??= levels
          }
          // Local files may also change during an outage. Never cross profiles.
          const stale = prev.models.filter(m => m.id.startsWith('custom:')
            && (res.configFailed || res.failedProviders?.has(m.id.split(':', 2).join(':'))))
          models = dedupeModels([...models, ...stale])
        }
      }
      state.hermesHome = obs.hermesHome
      state.revalidateHermes = res.revalidateHermes
    }
    const next = {
      state: String(res?.state || (res?.ok ? 'available' : 'error')),
      reason: String(res?.reason || ''),
      stage: String(res?.stage || 'discovery'),
      checkedAt: now,
      authFingerprint: obs.fp,
      binaryPath: String(res?.binaryPath || obs.path || ''),
      ...(res?.stage === 'local' && obs.profileId ? { profileId: obs.profileId } : {}),
      models,
    }
    entries.set(id, next)
    persist()
    if (summarySignature(prev) !== summarySignature(next)) {
      try { onChange({ harnessId: id, entry: next }) } catch {}
    }
    return next
  }

  async function refreshOne(idOrEngine, options = {}) {
    if (disposed) return null
    const manifest = manifestFor(String(idOrEngine || '').trim())
    if (!manifest) return null
    const state = probeState(manifest.id)
    const task = requestProbe(manifest, options)
    if (task) return task
    if (options.force === true && state.inFlight && !state.inFlightManual && discoveryStrategy(manifest) === 'acp-options') {
      // A preview can return cached models even when the agent had no options.
      // Only manual callers join the follow-up, through the usual admission gate.
      state.manualFallback ??= state.inFlight.then(entry => {
        if (disposed || (entry?.stage !== 'preview' && entry?.state === 'available' && entry.models.length)) return entry
        return requestProbe(manifest, options) || state.inFlight || getEntry(manifest.id)
      }).finally(() => { state.manualFallback = null })
      return state.manualFallback
    }
    return state.inFlight || getEntry(manifest.id)
  }

  async function refreshAll({ force = false, onlyInstalled = true, revalidate = false } = {}) {
    if (disposed) return []
    const targets = manifests()
    const results = []
    const limit = Math.max(1, Math.min(8, Number(concurrency) || DEFAULT_CONCURRENCY))
    let cursor = 0
    const worker = async () => {
      while (!disposed && cursor < targets.length) {
        const cur = targets[cursor++]
        try {
          const entry = await refreshOne(cur.id, { force, onlyInstalled, revalidate })
          if (entry && (!onlyInstalled || entry.state !== 'not-installed')) results.push({ id: cur.id, entry })
        } catch (err) {
          log?.warn?.('[discovery] probe error', { harness: cur.id, error: String(err?.message || err) })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(limit, targets.length) }, worker))
    return results
  }

  function pollOne(manifest) {
    const task = requestProbe(manifest, { watch: true })
    if (!task) return false
    task.catch(err => {
      log?.warn?.('[discovery] auth-change reprobe failed', { harness: manifest.id, error: String(err?.message || err) })
    })
    return true
  }

  function pollAuthChanges() {
    if (disposed) return []
    return manifests().filter(pollOne).map(m => m.id)
  }

  function start() {
    if (!enabled || disposed) return
    for (const m of manifests()) probeState(m.id).lastObserved ??= observe(m).key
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
      ...(prev?.profileId ? { profileId: prev.profileId } : {}),
      models: merged,
    })
    persist()
  }

  function dispose() {
    disposed = true
    for (const state of probes.values()) clearPending(state)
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
    isProbing: id => Boolean(probes.get(String(id || ''))?.inFlight),
  }
}
