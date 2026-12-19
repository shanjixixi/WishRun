// Session runtime: one serial queue per session, terminal states emitted exactly once, messages persisted so the
// orchestrator and web UI can read them back through runtime.messages.
//
// Contract notes (why each rule exists):
//   • Serial queue — two concurrent prompts in one session would interleave agent context.
//   • Terminal event once — the orchestrator settles a run on it (writes the card, runs the test gate, dispatches
//     the next turn). A duplicate would settle twice.
//   • is_running on getSession() and `resumed` on connect() — liveness probes are fail-closed: with neither, the
//     workbench would assume a dead run is still working and the pipeline would stall silently.
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_TIMEOUTS, modelMatchesTarget, normalizeModelTarget } from './harness/acp/adapter.mjs'
import {
  collectModelWindowsMap,
  parseContextUsed,
  parseContextWindow,
  resolveModelContextWindow,
} from './shared/context-window.mjs'
import { effortFailure } from './shared/reasoning-effort.mjs'
import { classifyHarnessFailure } from './shared/failure-classifier.mjs'
import {
  USAGE_SCOPES,
  extractTokenCounts,
  hasAnyTokenCount,
  normalizeUsagePayload,
  prepareUsageCycleState,
  reconcileRunUsage,
  resolveUsageScope,
  sanitizeUsageCycleState,
} from './shared/usage-accounting.mjs'
export const RUN_STATUS = Object.freeze({ queued: 'queued', running: 'running', completed: 'completed', failed: 'failed', stopped: 'stopped' })

/**
 * Canonical runtime event names consumed by the standalone orchestrator and web SSE streams:
 *   connect stream (session live SSE)
 *     stopped → `abort.completed` (terminal set: run.completed / run.failed / abort.completed)
 *     usage   → `usage.updated`
 *   business events (orchestrator handleRuntimeEvent)
 *     terminal → chat.run.completed / chat.run.failed / chat.run.stopped
 *     usage    → chat.usage.updated
 */
export const CONNECT_EVENTS = Object.freeze({
  resumed: 'resumed', queued: 'run.queued', started: 'run.started', completed: 'run.completed', failed: 'run.failed',
  stopped: 'abort.completed', usage: 'usage.updated',
})
export const PLUGIN_EVENTS = Object.freeze({
  queued: 'chat.run.queued', started: 'chat.run.started', completed: 'chat.run.completed', failed: 'chat.run.failed',
  stopped: 'chat.run.stopped', usage: 'chat.usage.updated', messageCreated: 'chat.message.created',
  modelApplied: 'chat.model.applied',
})
export const TERMINAL_PLUGIN_EVENTS = Object.freeze([PLUGIN_EVENTS.completed, PLUGIN_EVENTS.failed, PLUGIN_EVENTS.stopped])
export const TERMINAL_CONNECT_EVENTS = Object.freeze([CONNECT_EVENTS.completed, CONNECT_EVENTS.failed, CONNECT_EVENTS.stopped])

// These are prompt outcomes, not provider outages. Keep them out of model fallback and quota retries.
const STOP_FAILURES = new Map([
  ['refusal', { message: '模型拒绝回答，本次提示及其后内容不会进入下一轮上下文', remedy: '请检查并修改请求，重新提供必要的上下文' }],
  ['max_tokens', { message: '已达到输出 token 上限，回复被截断', remedy: '请检查已完成的部分，拆分任务后继续' }],
  ['max_turn_requests', { message: '已达到本轮模型请求次数上限，任务未完成', remedy: '请检查本轮进度并缩小下一轮任务范围' }],
])

// Why a stop stays unconfirmed (stopStatus().held[].reason) and what the user can do about it. Shown in errors and
// timelines; the board renders its own localized text from the reason codes.
export const UNCONFIRMED_STOP_REASONS = Object.freeze({
  'kernel-restart': '内核重启前原回合未确认结束，新内核取不到该回合的终态',
  'kernel-crash': '内核在原回合运行中退出（未经关停），新内核取不到该回合的终态',
  'process-exited': '引擎进程已退出，原回合可能仍在网关中运行或排队，重连成功不代表已停止',
  'prompt-abandoned': '本地已放弃该回合（请求超时或写入失败，如 /compact 超时），未收到原回合的终态应答',
  'reply-unverified': '原回合的回包不能证明它已结束（没有有效的 stopReason，或是连接丢失、结果未知等错误），可能仍在网关中运行或排队',
  'cancel-unanswered': '两个取消宽限期内都没有收到原回合的终态应答',
})
export const UNCONFIRMED_STOP_HINT = '请先在引擎侧确认该会话已没有运行或排队的回合，再在任务卡上点「确认已停止」；确认前不会续跑、重派或清理工作树。'
export const UNCONFIRMED_TOPIC_STOP_HINT = '请先在引擎侧确认该会话已没有运行或排队的回合，再在话题里点「确认已停止」；确认前不会发送新消息、切换备用模型或改用新会话。'

export function unconfirmedStopText({ held = [] } = {}) {
  const why = [...new Set(held.map(h => UNCONFIRMED_STOP_REASONS[h.reason] || h.reason))].join('；')
  const ids = held.map(h => h.acpSessionId).filter(Boolean).join('、')
  return `${why}${ids ? `（引擎会话 ${ids}）` : ''}`
}

export function acpStopFailure(reason) {
  const failure = STOP_FAILURES.get(reason)
  if (!failure) return null
  return {
    code: `acp_${reason}`, stopReason: reason, matchedRuleId: 'acp_stop_reason',
    message: `${failure.message}（${reason}）`, remedy: failure.remedy,
  }
}

/** Normalize harness usage (inputTokens/outputTokens/isEstimated required). Never invents counts. */
export function normalizeUsage(u) {
  return normalizeUsagePayload(u)
}

/** `run()` input → plain text (accepts a string or content block array). */
export function inputToText(input) {
  if (typeof input === 'string') return input
  if (Array.isArray(input)) {
    return input.map(part => (typeof part === 'string' ? part : part?.type === 'text' ? String(part.text || '') : '')).filter(Boolean).join('\n')
  }
  if (input && typeof input === 'object') {
    if (typeof input.text === 'string') return input.text
    if (Array.isArray(input.content)) return inputToText(input.content)
  }
  return ''
}

/**
 * Apply a picked agent model config ({ provider, model, effort, baseUrl, customModel }) to a live ACP adapter session.
 * Never fakes success: unsupported harnesses return `{ applied: false, unsupported: true, reason }`;
 * rejected / mismatched switches return `{ applied: false, unsupported: false, rejected: true, reason }` so
 * callers treat them as switchable model failures.
 */
export async function applyModelConfig(adapter, sessionId, config) {
  const cfg = config && typeof config === 'object' ? config : null
  const existingMeta = typeof adapter?.getSessionModel === 'function' ? adapter.getSessionModel(sessionId) : null
  const existingModels = Array.isArray(existingMeta?.models)
    ? existingMeta.models
    : (Array.isArray(adapter?.models) ? adapter.models : [])
  // #132 The session's advertised models decide which colon is a provider delimiter: `ollama` + `demo:7b` stays so.
  const norm = normalizeModelTarget({ provider: cfg?.provider, model: cfg?.model }, { choices: existingModels })
  const provider = norm.provider
  const model = norm.model
  const effort = String(cfg?.effort || '').trim()
  const requestedModel = norm.displayId
  // #132 Requested vs session-confirmed vs sent effort. The level a provider is actually sent is not observable
  // through ACP (an engine may route it, e.g. Hermes maps Kimi K3 medium to high), so it is reported unknown.
  const effortValues = confirmed => (effort ? { confirmedEffort: confirmed, wireEffortStatus: 'unknown' } : {})
  const windowForModel = (modelId, explicitWindow) => {
    const direct = parseContextWindow(explicitWindow)
    if (direct !== undefined) return direct
    if (modelId) {
      const matched = resolveModelContextWindow(existingModels, modelId)
      if (matched !== undefined) return matched
    }
    return null
  }

  if (!model && !effort) {
    const actualModelId = existingMeta?.currentModelId || ''
    return {
      ok: true,
      applied: false,
      skipped: true,
      unsupported: false,
      rejected: false,
      reason: '',
      requestedProvider: provider,
      requestedModel,
      requestedEffort: effort,
      actualModelId,
      currentEffort: existingMeta?.currentEffort || '',
      contextWindow: windowForModel(actualModelId, existingMeta?.contextWindow),
      effortStatus: 'skipped',
      effortReason: '',
    }
  }

  // Skip redundant setModel round-trip when live session is already confirmed on the exact requested model & effort.
  // The session's currentEffort is an engine readback (the ACP adapter never stores a requested level as current).
  // Never skip when the adapter's live connection is marked catalog-stale (#199).
  const adapterStale = Boolean(adapter?.catalogStale || existingMeta?.stale)
  const alreadyModelOk = !model || Boolean(existingMeta?.currentModelId && modelMatchesTarget(existingMeta.currentModelId, { provider, model }, { choices: existingModels }))
  const alreadyEffortOk = !effort || Boolean(existingMeta?.currentEffort && existingMeta.currentEffort.toLowerCase() === effort.toLowerCase())
  if (!adapterStale && existingMeta && (model || effort) && alreadyModelOk && alreadyEffortOk && (model ? Boolean(existingMeta.currentModelId) : true)) {
    const actualModelId = existingMeta.currentModelId || ''
    return {
      ok: true,
      applied: true,
      skipped: true,
      unsupported: false,
      rejected: false,
      reason: '',
      requestedProvider: provider,
      requestedModel,
      requestedEffort: effort,
      actualModelId,
      currentEffort: existingMeta.currentEffort || '',
      contextWindow: windowForModel(actualModelId, existingMeta.contextWindow),
      effortStatus: effort ? 'applied' : 'skipped',
      effortReason: '',
      ...effortValues(existingMeta.currentEffort || ''),
    }
  }

  if (typeof adapter?.setModel !== 'function') {
    const adapterName = String(adapter?.id || 'adapter')
    const actualModelId = existingMeta?.currentModelId || ''
    return {
      ok: false,
      applied: false,
      skipped: false,
      unsupported: true,
      rejected: false,
      reason: `${adapterName} 未实现运行时模型切换（setModel）`,
      requestedProvider: provider,
      requestedModel,
      requestedEffort: effort,
      actualModelId,
      currentEffort: existingMeta?.currentEffort || '',
      contextWindow: actualModelId ? windowForModel(actualModelId, existingMeta?.contextWindow) : null,
      effortStatus: effort ? 'unsupported' : 'skipped',
      effortReason: effort ? effortFailure(effort, `${adapterName} 未提供 reasoning_effort 控制面`) : '',
      ...effortValues(''),
    }
  }

  const res = await adapter.setModel(sessionId, {
    provider,
    model,
    effort,
    baseUrl: String(cfg?.baseUrl || '').trim(),
    customModel: Boolean(cfg?.customModel),
  })
  const afterMeta = typeof adapter?.getSessionModel === 'function' ? adapter.getSessionModel(sessionId) : null
  const afterModels = Array.isArray(afterMeta?.models) && afterMeta.models.length ? afterMeta.models : existingModels
  const actualModelId = String(res?.currentModelId || afterMeta?.currentModelId || existingMeta?.currentModelId || '')
  // #132 A requested level is current only as the adapter read it back after this call: an unconfirmed set leaves it
  // empty, and the level from before the call must not stand in for it.
  const currentEffort = effort
    ? String(res?.currentEffort ?? res?.effort?.value ?? '')
    : String(res?.currentEffort || res?.effort?.value || afterMeta?.currentEffort || existingMeta?.currentEffort || '')
  const contextWindow = actualModelId
    ? (parseContextWindow(res?.contextWindow)
      ?? resolveModelContextWindow(afterModels, actualModelId)
      ?? windowForModel(actualModelId, actualModelId === existingMeta?.currentModelId ? existingMeta?.contextWindow : undefined))
    : (parseContextWindow(res?.contextWindow) ?? null)
  const effortRes = res?.effort || null
  // #132 A requested level the adapter never set (the model switch failed first) is not applied either.
  const effortUntried = Boolean(effort && effortRes?.skipped)
  const effortStatus = !effort
    ? 'skipped'
    : (effortRes?.ok && !effortUntried ? 'applied' : (effortRes?.unsupported ? 'unsupported' : 'failed'))
  const effortReason = effortUntried ? effortFailure(effort, '模型切换未生效，未设置推理档位') : String(effortRes?.reason || '')
  const effortFields = {
    ...effortValues(effortStatus === 'applied' ? currentEffort : ''),
    ...(effort && effortRes?.readback ? { effortReadback: String(effortRes.readback) } : {}),
  }

  if (res?.rejected) {
    return {
      ok: false,
      applied: false,
      skipped: false,
      unsupported: false,
      rejected: true,
      reason: String(res.reason || 'ModelRejected'),
      requestedProvider: provider,
      requestedModel,
      requestedEffort: effort,
      actualModelId,
      currentEffort,
      contextWindow,
      effortStatus,
      effortReason,
      ...effortFields,
    }
  }
  if (res?.unsupported) {
    const status = effort ? (effortStatus === 'applied' ? 'applied' : (!effortRes || effortRes.unsupported ? 'unsupported' : 'failed')) : 'skipped'
    return {
      ok: false,
      applied: false,
      skipped: false,
      unsupported: true,
      rejected: false,
      reason: String(res.reason || 'harness does not support runtime model switching'),
      requestedProvider: provider,
      requestedModel,
      requestedEffort: effort,
      actualModelId,
      currentEffort,
      contextWindow,
      effortStatus: status,
      effortReason: effortReason || (effort && status !== 'applied' ? String(res.reason || '') : ''),
      ...effortFields,
    }
  }
  return {
    ok: Boolean(res?.ok !== false),
    applied: Boolean(model ? (res?.model?.ok ?? res?.ok !== false) : effortStatus === 'applied'),
    skipped: false,
    unsupported: false,
    rejected: false,
    reason: String(res?.reason || ''),
    requestedProvider: provider,
    requestedModel,
    requestedEffort: effort,
    actualModelId,
    currentEffort,
    contextWindow,
    effortStatus,
    effortReason,
    ...effortFields,
  }
}

function ensureSessionColumn(db, columnName, columnDef) {
  const cols = db.prepare('PRAGMA table_info(sessions)').all()
  if (!cols.some(c => c.name === columnName)) {
    db.exec(`ALTER TABLE sessions ADD COLUMN ${columnName} ${columnDef};`)
  }
}

function safeParseJson(raw) {
  if (!raw || typeof raw !== 'string') return null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function safeParseModelConfig(raw) {
  const parsed = safeParseJson(raw)
  return parsed && typeof parsed === 'object' ? parsed : null
}

function openStore(dataDir) {
  mkdirSync(dataDir, { recursive: true })
  const db = new DatabaseSync(join(dataDir, 'kernel.sqlite'))
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, agent TEXT NOT NULL, cwd TEXT NOT NULL,
      category_id INTEGER, created_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0,
      model_config_json TEXT,
      model_state_json TEXT
    );
    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '', reasoning TEXT, tool_calls TEXT, tool_call_id TEXT,
      finish_reason TEXT, timestamp INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL, status TEXT NOT NULL, input TEXT NOT NULL,
      error TEXT, started_at INTEGER, ended_at INTEGER, created_at INTEGER NOT NULL, usage TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_runs_queued ON runs(session_id, created_at) WHERE status = 'queued';
  `)
  ensureSessionColumn(db, 'model_config_json', 'TEXT')
  ensureSessionColumn(db, 'model_state_json', 'TEXT')
  ensureSessionColumn(db, 'project_id', "TEXT NOT NULL DEFAULT ''")
  ensureSessionColumn(db, 'agent_id', "TEXT NOT NULL DEFAULT ''")
  ensureSessionColumn(db, 'session_role', "TEXT NOT NULL DEFAULT ''")
  ensureSessionColumn(db, 'pending_acp_stop', 'TEXT')
  // #130: the ACP session of a Hermes turn whose session/prompt went out and whose own reply has not come back.
  ensureSessionColumn(db, 'inflight_acp_prompt', 'TEXT')
  // #134: persisted per-session cumulative usage cycle baseline (e.g. Hermes gateway session counters).
  ensureSessionColumn(db, 'usage_state_json', 'TEXT')
  // Read-only lock: decided when the session is created (orchestrator) and never changed afterwards.
  // Old databases get 0 for every existing row; older kernels ignore the column.
  ensureSessionColumn(db, 'read_only', 'INTEGER NOT NULL DEFAULT 0')
  return db
}

/**
 * @param {{
 *   dataDir: string,
 *   adapter?: object|null,
 *   adapters?: Map<string, object>|Record<string, object>|((engine: string) => object|null)|null,
 *   defaultAgent?: string,
 *   log?: object, defaultCwd?: string,
 *   mcpServerName?: string,
 *   emitPluginEvent?: (type: string, data: object) => void,
 *   mcpUrlFor?: (sessionId: string) => string,
 *   onSessionRemoved?: (sessionId: string) => void,
 * }} opts
 */
export function createSessionRuntime({
  dataDir,
  adapter = null,
  adapters = null,
  defaultAgent = 'hermes',
  log = console,
  defaultCwd = process.cwd(),
  mcpServerName = 'infinite-code',
  emitPluginEvent = () => {},
  mcpUrlFor = null,
  onSessionRemoved = null,
} = {}) {
  if (!dataDir) throw new Error('createSessionRuntime: dataDir is required')
  if (!adapter && !adapters) throw new Error('createSessionRuntime: adapter or adapters is required')
  const defaultEngine = String(defaultAgent || 'hermes')
  const resolvedMcpServerName = String(mcpServerName || 'infinite-code').trim() || 'infinite-code'
  const stopWatched = new WeakSet() // adapters whose stop records this runtime persists (watchStops)
  const lookupAdapter = engine => {
    const key = String(engine || defaultEngine)
    if (adapters) {
      if (typeof adapters === 'function') return adapters(key) || null
      if (adapters instanceof Map) return adapters.get(key) || null
      if (typeof adapters === 'object') return Object.hasOwn(adapters, key) ? adapters[key] || null : null
      return null
    }
    return adapter
  }
  const resolveAdapter = engine => {
    const target = lookupAdapter(engine)
    watchStops(target)
    return target
  }
  const db = openStore(dataDir)
  // Reconcile orphaned running/queued runs left behind by a prior crash or restart so reused sessions
  // never replay stale pre-crash prompts ahead of new input or report phantom queue_length.
  const bootReconciledAt = Date.now()
  const bootInterrupted = Number(db.prepare(
    "UPDATE runs SET status = 'interrupted', error = COALESCE(NULLIF(error, ''), 'runtime restarted while running'), ended_at = ? WHERE status = 'running'",
  ).run(bootReconciledAt).changes || 0)
  const bootAbandoned = Number(db.prepare(
    "UPDATE runs SET status = 'abandoned', error = COALESCE(NULLIF(error, ''), 'runtime restarted before dispatch'), ended_at = ? WHERE status = 'queued'",
  ).run(bootReconciledAt).changes || 0)
  const reconciledOnBoot = Object.freeze({ interrupted: bootInterrupted, abandoned: bootAbandoned })
  if (bootInterrupted || bootAbandoned) {
    log?.info?.(`[session-runtime] startup reconciliation: interrupted=${bootInterrupted} abandoned=${bootAbandoned}`)
  }
  const listeners = new Map() // sessionId -> Set<fn>
  let shuttingDown = false
  const active = new Map() // sessionId -> { runId, startedAt, promptStartedAt, lastActivityAt, openTools, cancelled, adapter }
  // A session/new response transfers ownership even if this turn never sends its first prompt.
  const ownedSessions = new Map() // sessionId -> adapter responsible for discard
  // #130: a Hermes turn still on record as in flight was never answered before the previous kernel ended (killed or
  // crashed, so not even shutdown() could turn it into a stop). It becomes an unconfirmed stop now, on record, before
  // anything can resume or dispatch; the in-flight record hands its identity over instead of being dropped.
  const crashedTurns = new Set(db.prepare('SELECT id FROM sessions WHERE inflight_acp_prompt IS NOT NULL AND pending_acp_stop IS NULL')
    .all().map(row => row.id))
  db.prepare('UPDATE sessions SET pending_acp_stop = COALESCE(pending_acp_stop, inflight_acp_prompt), inflight_acp_prompt = NULL WHERE inflight_acp_prompt IS NOT NULL').run()
  const restoredStops = new Map(db.prepare('SELECT id, pending_acp_stop FROM sessions WHERE pending_acp_stop IS NOT NULL')
    .all().map(row => [row.id, {
      acpId: row.pending_acp_stop, since: bootReconciledAt, confirmed: Promise.withResolvers(),
      reason: crashedTurns.has(row.id) ? 'kernel-crash' : 'kernel-restart',
    }]))
  const stopSessionIds = new Set() // kernel sessions an adapter reported a stop record for (pendingStopSessions)

  // #130: an unconfirmed stop is a persisted state from the moment the adapter records it (a cancel, a gateway turn
  // still in flight when its process died, shutdown), not from shutdown(): a kernel that dies without shutting down
  // must still restore it. The row mirrors the adapter's records plus the one restored at boot, and is cleared only
  // when those go: the original turn's own reply or the user's acknowledgement (acknowledgeStop). A reconnect, resume,
  // process exit or boot never clears it.
  function watchStops(target) {
    if (!target || typeof target.onStopChange !== 'function' || stopWatched.has(target)) return
    stopWatched.add(target)
    // The result goes back to the adapter: a Hermes turn whose in-flight record did not persist is not sent.
    target.onStopChange(({ sessionId }) => {
      if (!sessionId) return true
      stopSessionIds.add(String(sessionId))
      return syncStopRecord(String(sessionId), target)
    })
  }

  // Both records follow the adapter: pending_acp_stop its stop records (plus the one restored at boot),
  // inflight_acp_prompt its Hermes turns still waiting for their own reply. False when the write failed; a session
  // without a row here is not this runtime's to record (a harness probe keeps its own record in the core).
  function syncStopRecord(sid, target) {
    try {
      const row = db.prepare('SELECT pending_acp_stop, inflight_acp_prompt FROM sessions WHERE id = ?').get(sid)
      if (!row) return true
      const pick = (list, current, fallback = null) => (list.includes(current) ? current : (list[0] || fallback))
      const ids = list => list.filter(s => s.kernelId === sid).map(s => s.acpId).filter(Boolean)
      const current = row.pending_acp_stop ?? null
      const next = pick(ids(target?.unconfirmedGatewayStops?.() || []), current, restoredStops.get(sid)?.acpId || null)
      const inflight = row.inflight_acp_prompt ?? null
      const nextInflight = pick(ids(target?.inflightGatewayPrompts?.() || []), inflight)
      if (next !== current || nextInflight !== inflight) {
        db.prepare('UPDATE sessions SET pending_acp_stop = ?, inflight_acp_prompt = ? WHERE id = ?').run(next, nextInflight, sid)
      }
      return true
    } catch (err) {
      // The database is closed only after this runtime stopped owning its sessions (close()).
      log.warn?.('[runtime] persist stop record failed', { sessionId: sid, error: String(err?.message || err) })
      return false
    }
  }

  // Kernel sessions whose stop is not confirmed yet (still in its grace, held, or restored from the previous kernel).
  // The orchestrator keeps a card's build slot for these even when no in-memory owner is left.
  function pendingStopSessions() {
    const ids = new Set(restoredStops.keys())
    for (const sid of stopSessionIds) {
      if (pendingCancellation(sid)) ids.add(sid)
      else stopSessionIds.delete(sid)
    }
    return [...ids]
  }

  for (const target of adapters instanceof Map ? adapters.values() : (adapters && typeof adapters === 'object' ? Object.values(adapters) : [])) {
    watchStops(target)
  }
  watchStops(adapter)
  const hydratedSessions = new Set() // role, memory and history injected
  const toolsByRun = new Map() // runId -> [{ id, name, input, result, error }]
  const toolStatus = new WeakMap() // tool entry -> 'running' | 'done' | 'failed' (live snapshot only, never persisted)
  const assistantByRun = new Map() // runId -> string[]
  const reasoningByRun = new Map() // runId -> string[]
  const sessionModelConfigs = new Map() // sessionId -> modelConfig object
  const sessionModelStates = new Map() // sessionId -> last applyModelConfig result
  const sessionUsageStates = new Map() // sessionId -> persisted cumulative usage cycle baseline
  const runModelConfigs = new Map() // runId -> config captured at admission, including the engine default
  const waiters = new Map() // runId -> resolve a waiting caller after the terminal write
  function settleWaiter(runId, status = RUN_STATUS.stopped, { error, usage } = {}) {
    const entry = waiters.get(runId)
    if (!entry) return
    waiters.delete(runId)
    entry.resolve({ status, session_id: entry.sid, run_id: runId, error: error || undefined, usage: usage || null })
  }

  const now = () => Date.now()

  const getSessionRow = id => db.prepare('SELECT * FROM sessions WHERE id = ?').get(String(id)) || null
  const publicSession = row => row && ({
    id: row.id, title: row.title, agent: row.agent, cwd: row.cwd, category_id: row.category_id ?? null,
    is_running: active.has(row.id), created_at: row.created_at, archived: Boolean(row.archived),
  })

  function emitConnect(sessionId, event, extra = {}) {
    for (const fn of listeners.get(String(sessionId)) || []) {
      try { fn({ event, session_id: String(sessionId), ...extra }) } catch (err) { log.warn?.('[runtime] connect listener failed', { error: String(err?.message || err) }) }
    }
  }
  function emitPlugin(type, data) {
    // #48: the business handler is usually async; a sync try/catch alone never sees its rejection.
    const failed = err => log.error?.('[runtime] plugin event failed', { type, error: String(err?.message || err), stack: String(err?.stack || '') })
    try {
      const out = emitPluginEvent(type, data)
      if (out && typeof out.then === 'function') Promise.resolve(out).catch(failed)
    } catch (err) { failed(err) }
  }
  // #48: pump() reads the DB and drives execute(); a throw there (e.g. the DB closed under it) must be logged,
  // not escape as an unhandledRejection.
  function pumpSafe(sessionId) {
    pump(sessionId).catch(err => log.error?.('[runtime] run pump failed', { sessionId: String(sessionId), error: String(err?.message || err), stack: String(err?.stack || '') }))
  }
  function appendMessage(sessionId, msg) {
    const id = String(msg.id || `msg-${randomUUID().slice(0, 12)}`)
    db.prepare(`INSERT INTO messages (id, session_id, role, content, reasoning, tool_calls, tool_call_id, finish_reason, timestamp)
                VALUES (?,?,?,?,?,?,?,?,?)`).run(
      id, String(sessionId), String(msg.role), String(msg.content ?? ''), msg.reasoning ? String(msg.reasoning) : null,
      msg.tool_calls ? JSON.stringify(msg.tool_calls) : null, msg.tool_call_id ? String(msg.tool_call_id) : null,
      msg.finish_reason ? String(msg.finish_reason) : null, Number(msg.timestamp || now()),
    )
    return id
  }
  const setRunStatus = (runId, status, extra = {}) => {
    db.prepare(`UPDATE runs SET status = ?, error = COALESCE(?, error), started_at = COALESCE(?, started_at),
                ended_at = COALESCE(?, ended_at), usage = COALESCE(?, usage) WHERE id = ?`)
      .run(status, extra.error ?? null, extra.startedAt ?? null, extra.endedAt ?? null, extra.usage ? JSON.stringify(extra.usage) : null, String(runId))
    if (status !== RUN_STATUS.running) settleWaiter(runId, status, extra)
  }

  function persistSessionModelConfig(sessionId, modelConfig) {
    const sid = String(sessionId)
    const serialized = modelConfig && typeof modelConfig === 'object' ? JSON.stringify(modelConfig) : null
    try {
      db.prepare('UPDATE sessions SET model_config_json = ? WHERE id = ?').run(serialized, sid)
    } catch (err) {
      log.warn?.('[runtime] persist model_config_json failed', { sessionId: sid, error: String(err?.message || err) })
    }
  }

  function persistSessionModelState(sessionId, modelState) {
    const sid = String(sessionId)
    const serialized = modelState && typeof modelState === 'object' ? JSON.stringify(modelState) : null
    try {
      db.prepare('UPDATE sessions SET model_state_json = ? WHERE id = ?').run(serialized, sid)
    } catch (err) {
      log.warn?.('[runtime] persist model_state_json failed', { sessionId: sid, error: String(err?.message || err) })
    }
  }

  function getSessionUsageState(sessionId) {
    const sid = String(sessionId)
    if (sessionUsageStates.has(sid)) return sessionUsageStates.get(sid)
    const row = getSessionRow(sid)
    const persisted = sanitizeUsageCycleState(safeParseJson(row?.usage_state_json))
    if (persisted) sessionUsageStates.set(sid, persisted)
    return persisted
  }

  function setSessionUsageState(sessionId, usageState) {
    const sid = String(sessionId)
    const clean = sanitizeUsageCycleState(usageState)
    if (clean) sessionUsageStates.set(sid, clean)
    else sessionUsageStates.delete(sid)
    try {
      db.prepare('UPDATE sessions SET usage_state_json = ? WHERE id = ?').run(clean ? JSON.stringify(clean) : null, sid)
    } catch (err) {
      log.warn?.('[runtime] persist usage_state_json failed', { sessionId: sid, error: String(err?.message || err) })
    }
  }

  // Core provides context for direct/custom sessions and cold card continuations.
  let coldPromptProvider = null
  function getSessionContext(sid) {
    const row = getSessionRow(sid)
    // `readOnly` appears only on a read-only session; every other context keeps its shape.
    return row && { sessionId: row.id, role: row.session_role, projectId: row.project_id, agentId: row.agent_id, ...(row.read_only ? { readOnly: true } : {}) }
  }

  function createSession({ title = 'Session', agent, projectId = '', agentId = '', cwd = defaultCwd, categoryId = null, modelConfig = null, role = '', readOnly = false } = {}) {
    const id = `kernel-${randomUUID().slice(0, 12)}`
    const serialized = modelConfig && typeof modelConfig === 'object' ? JSON.stringify(modelConfig) : null
    const cleanRole = String(role || '').trim()
    db.prepare('INSERT INTO sessions (id, title, agent, cwd, category_id, created_at, model_config_json, session_role, project_id, agent_id, read_only) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, String(title).slice(0, 500), String(agent || defaultEngine), String(cwd), categoryId, now(), serialized, cleanRole, String(projectId), String(agentId), readOnly === true ? 1 : 0)
    if (modelConfig && typeof modelConfig === 'object') {
      sessionModelConfigs.set(id, { ...modelConfig })
    }
    return publicSession(getSessionRow(id))
  }

  function setSessionModelConfig(sessionId, modelConfig) {
    const sid = String(sessionId)
    if (modelConfig && typeof modelConfig === 'object') {
      const copy = { ...modelConfig }
      sessionModelConfigs.set(sid, copy)
      persistSessionModelConfig(sid, copy)
    } else {
      sessionModelConfigs.delete(sid)
      persistSessionModelConfig(sid, null)
    }
  }

  function getSessionModelConfig(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return null
    if (sessionModelConfigs.has(sid)) return sessionModelConfigs.get(sid)
    const row = getSessionRow(sid)
    const persisted = safeParseModelConfig(row?.model_config_json)
    if (persisted) sessionModelConfigs.set(sid, persisted)
    return persisted
  }

  function getSessionModelState(sessionId) {
    const sid = String(sessionId)
    if (sessionModelStates.has(sid)) return sessionModelStates.get(sid)
    const row = getSessionRow(sid)
    const persisted = safeParseModelConfig(row?.model_state_json)
    if (persisted) sessionModelStates.set(sid, persisted)
    return persisted
  }

  function listSessions({ limit = 100, offset = 0 } = {}) {
    const lim = Math.max(1, Math.min(500, Math.floor(Number(limit)) || 100))
    const off = Math.max(0, Math.floor(Number(offset)) || 0)
    const rows = db.prepare('SELECT * FROM sessions ORDER BY created_at DESC LIMIT ? OFFSET ?').all(lim, off)
    return rows.map(publicSession)
  }

  // #70: what the in-flight run has produced so far, read from the same in-memory state the run writes
  // (toolsByRun / assistantByRun), so a page that (re)connects mid-run starts from the real progress instead
  // of 0. Empty snapshot when nothing runs. `textLength` matches the `offset` carried by `message.delta`, which
  // is how a client drops deltas it already has. Tool ids fall back to `<runId>:tool-<index>` when the engine
  // sent no call id (the web reducer derives the same id for such a `tool.started`).
  function liveSnapshot(sessionId) {
    const state = active.get(String(sessionId))
    if (!state) return { runId: '', running: false, startedAt: 0, text: '', textLength: 0, tools: [] }
    const text = (assistantByRun.get(state.runId) || []).join('')
    const reasoning = (reasoningByRun.get(state.runId) || []).join('')
    const tools = (toolsByRun.get(state.runId) || []).map((t, i) => ({
      id: t.id ? String(t.id) : `${state.runId}:tool-${i}`,
      name: String(t.name || 'tool'),
      status: toolStatus.get(t) || 'running',
    }))
    return {
      runId: state.runId,
      running: true,
      startedAt: state.startedAt,
      text,
      textLength: text.length,
      reasoning,
      reasoningLength: reasoning.length,
      tools,
    }
  }

  function getSession(id) {
    const row = getSessionRow(id)
    if (!row) return null
    const run = active.get(row.id)
    const adapterAct = run?.adapter?.getSessionLastActivity ? Number(run.adapter.getSessionLastActivity(row.id) || 0) : 0
    const modelState = getSessionModelState(row.id)
    const live = liveSnapshot(row.id)
    const hasOutput = Boolean(
      run
      && ((assistantByRun.get(run.runId)?.length || 0) > 0
        || (reasoningByRun.get(run.runId)?.length || 0) > 0
        || (toolsByRun.get(run.runId)?.length || 0) > 0),
    )
    return {
      ...publicSession(row),
      session: publicSession(row),
      run_started_at: run?.startedAt || 0,
      // When the run sent session/prompt (0 = not yet). Before that the run is still creating / resuming the engine
      // session and applying the model ('initializing'); those requests have their own timeouts (sessionNewMs …).
      prompt_started_at: run?.promptStartedAt || 0,
      run_phase: run ? (run.promptStartedAt ? 'prompting' : 'initializing') : 'idle',
      has_output: hasOutput,
      last_activity_at: run ? Math.max(run.lastActivityAt || 0, adapterAct) : 0,
      open_tools: run?.openTools || 0,
      queue_length: countQueued(row.id),
      live,
      ...(modelState ? { model_state: modelState } : {}),
    }
  }

  function countQueued(sessionId) {
    const row = db.prepare("SELECT COUNT(*) AS n FROM runs WHERE session_id = ? AND status = 'queued'").get(String(sessionId))
    return Number(row?.n || 0)
  }

  function messages(sessionId, { limit = 50, offset = 0, tail = false } = {}) {
    const sid = String(sessionId)
    const row = getSessionRow(sid)
    if (!row) { const err = new Error(`session not found: ${sid}`); err.status = 404; throw err }
    const total = Number(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id = ?').get(sid)?.n || 0)
    const lim = Math.max(1, Math.min(500, Number(limit) || 50))
    const off = Math.max(0, Number(offset) || 0)
    let rows
    let effectiveOffset = off
    let hasMore = off + lim < total
    if (tail) {
      rows = db.prepare(
        'SELECT * FROM (SELECT * FROM messages WHERE session_id = ? ORDER BY seq DESC LIMIT ? OFFSET ?) ORDER BY seq ASC',
      ).all(sid, lim, off)
      effectiveOffset = Math.max(0, total - off - rows.length)
      hasMore = effectiveOffset > 0
    } else {
      rows = db.prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC LIMIT ? OFFSET ?').all(sid, lim, off)
    }
    return {
      session: publicSession(row),
      messages: rows.map(r => {
        const toolCalls = r.tool_calls ? safeParseJson(r.tool_calls) : null
        return {
          id: r.id, role: r.role, content: r.content,
          ...(r.reasoning ? { reasoning: r.reasoning } : {}),
          ...(toolCalls !== null ? { tool_calls: toolCalls } : {}),
          ...(r.tool_call_id ? { tool_call_id: r.tool_call_id } : {}),
          ...(r.finish_reason ? { finish_reason: r.finish_reason } : {}),
          timestamp: Math.floor(Number(r.timestamp) / 1000),
        }
      }),
      total, offset: effectiveOffset, limit: lim, hasMore,
    }
  }

  function mcpServersFor(sessionId, cfg) {
    if (!mcpUrlFor) return []
    if (cfg?.disableMcp) return []
    try {
      const url = mcpUrlFor(sessionId)
      if (!url) return []
      return [{ type: 'http', name: resolvedMcpServerName, url, headers: [] }]
    } catch (err) {
      log.warn?.('[runtime] no MCP url for session', { sessionId: String(sessionId), error: String(err?.message || err) })
      return []
    }
  }

  async function ensureAdapterSession(row, target, cfgForRun = null) {
    if (restoredStops.has(row.id) && !(await waitForStop(row.id))) throw new Error('上一回合尚未确认停止')
    const mcpServers = mcpServersFor(row.id, cfgForRun)
    const sessionRole = String(row?.session_role || '').trim() || 'chief'
    const created = await target.createSession({ sessionId: row.id, cwd: row.cwd, mcpServers, sessionRole, modelConfig: cfgForRun, ...(row?.read_only ? { readOnly: true } : {}) })
    if (shuttingDown) discardAdapterSession(target, row.id)
    else ownedSessions.set(row.id, target)
    return { row, created: created && typeof created === 'object' ? created : null }
  }

  async function execute(runId) {
    const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(String(runId))
    if (!run || run.status !== RUN_STATUS.queued) return
    const sessionId = run.session_id
    const startedAt = now()
    const state = {
      runId: run.id, startedAt, promptStartedAt: 0, lastActivityAt: startedAt, openTools: 0, cancelled: false, adapter: null,
      interrupt: Promise.withResolvers(), finished: Promise.withResolvers(),
    }
    active.set(sessionId, state)
    setRunStatus(run.id, RUN_STATUS.running, { startedAt })
    toolsByRun.set(run.id, [])
    assistantByRun.set(run.id, [])
    reasoningByRun.set(run.id, [])

    const text = String(run.input || '')
    appendMessage(sessionId, { role: 'user', content: text, timestamp: startedAt })
    emitConnect(sessionId, CONNECT_EVENTS.started, { run_id: run.id })
    emitConnect(sessionId, 'message.start', { run_id: run.id, turn_id: run.id, segment: 0, offset: 0 })
    emitPlugin(PLUGIN_EVENTS.started, { session_id: sessionId, run_id: run.id })

    let offset = 0
    let reasoningOffset = 0
    let streamedUsage = null
    let streamedContext = null
    let streamedTokenUsage = null
    const toolsById = new Map()
    const anonymous = new Set()
    const onUpdate = event => {
      if (event.sessionId !== sessionId || state.removed) return
      if (event.type === 'text.delta') {
        state.lastActivityAt = now()
        assistantByRun.get(run.id)?.push(event.text)
        emitConnect(sessionId, 'message.delta', { run_id: run.id, turn_id: run.id, segment: 0, offset, text: event.text })
        offset += event.text.length
      } else if (event.type === 'reasoning.delta') {
        state.lastActivityAt = now()
        const chunk = String(event.text || '')
        if (chunk) {
          reasoningByRun.get(run.id)?.push(chunk)
          emitConnect(sessionId, 'reasoning.delta', { run_id: run.id, offset: reasoningOffset, text: chunk })
          emitPlugin('chat.thinking.delta', { session_id: sessionId, run_id: run.id })
          reasoningOffset += chunk.length
        }
      } else if (event.type === 'activity') {
        state.lastActivityAt = now()
      } else if (event.type === 'tool.started') {
        state.lastActivityAt = now()
        const list = toolsByRun.get(run.id)
        const callId = String(event.callId || `${run.id}:tool-${list.length}`)
        if (toolsById.has(callId)) return
        const entry = { id: callId, name: event.name, input: event.input, result: null }
        toolsById.set(callId, entry)
        if (!event.callId) anonymous.add(callId)
        state.openTools += 1
        toolStatus.set(entry, 'running')
        list.push(entry)
        emitConnect(sessionId, 'tool.started', { run_id: run.id, call_id: callId, name: event.name, input: event.input })
        emitPlugin('chat.tool.started', { session_id: sessionId, run_id: run.id, call_id: callId, name: event.name, input: event.input })
      } else if (event.type === 'tool.completed' || event.type === 'tool.failed') {
        state.lastActivityAt = now()
        // Match anonymous completions in start order. Replayed or orphan events must
        // never decrement the watchdog count of a different call.
        const callId = event.callId ? String(event.callId) : anonymous.values().next().value
        const hit = toolsById.get(callId)
        if (hit) {
          if (toolStatus.get(hit) !== 'running') return
          anonymous.delete(callId)
          state.openTools -= 1
          if (event.type === 'tool.completed') hit.result = event.result; else hit.error = event.error
          toolStatus.set(hit, event.type === 'tool.completed' ? 'done' : 'failed')
        }
        emitConnect(sessionId, event.type, { run_id: run.id, call_id: callId, [event.type === 'tool.completed' ? 'result' : 'error']: event.type === 'tool.completed' ? event.result : event.error })
        emitPlugin(event.type === 'tool.completed' ? 'chat.tool.completed' : 'chat.tool.failed', { session_id: sessionId, run_id: run.id, call_id: callId, name: hit?.name || event.name || '' })
      } else if (event.type === 'status') {
        emitConnect(sessionId, 'status.update', { run_id: run.id, kind: event.phase, text: event.message || '' })
      } else if (event.type === 'usage') {
        state.lastActivityAt = now()
        const normalized = normalizeUsage(event.usage)
        if (normalized) {
          // Avoid letting an interim 0-used heartbeat frame clobber an already observed positive reading in the same turn,
          // and keep context-only updates separate from streamed token counters so neither clobbers the other.
          const prevUsed = parseContextUsed(streamedContext?.contextUsed)
          const nextUsed = parseContextUsed(normalized.contextUsed)
          const nextSize = parseContextWindow(normalized.contextSize)
          if (nextUsed !== null || nextSize !== null || normalized.cost !== undefined) {
            const mergedUsed = (prevUsed !== null && prevUsed > 0 && nextUsed === 0)
              ? prevUsed
              : (nextUsed ?? prevUsed)
            const mergedSize = nextSize ?? parseContextWindow(streamedContext?.contextSize) ?? null
            streamedContext = {
              ...(streamedContext || {}),
              ...(mergedUsed !== null ? { contextUsed: mergedUsed } : {}),
              ...(mergedSize !== null ? { contextSize: mergedSize } : {}),
              ...(normalized.cost !== undefined ? { cost: normalized.cost } : {}),
            }
          }
          if (hasAnyTokenCount(extractTokenCounts(normalized))) {
            streamedTokenUsage = normalized
          }
          if (streamedUsage && prevUsed !== null && prevUsed > 0 && nextUsed === 0) {
            streamedUsage = {
              ...streamedUsage,
              ...normalized,
              contextUsed: prevUsed,
              contextSize: nextSize ?? streamedUsage.contextSize,
            }
          } else {
            streamedUsage = normalized
          }
        }
      }
    }

    let off = null
    let outcome = RUN_STATUS.completed
    let errorText = '', failureInfo = null
    let rawResultUsage = null
    let usage = null
    let usageCycleId = ''
    let usageSessionOpened = ''
    let usageCyclePrepared = false
    let appliedModelId = ''
    let appliedEffort = ''
    try {
      const row = getSessionRow(sessionId)
      if (!row) throw new Error(`session not found: ${sessionId}`)
      const target = resolveAdapter(row.agent)
      if (!target) {
        throw Object.assign(
          new Error(`HARNESS_NOT_INSTALLED: no harness registered for engine "${row.agent}"`),
          { code: 'HARNESS_NOT_INSTALLED', engine: row.agent },
        )
      }
      state.adapter = target
      off = target.onUpdate(onUpdate)
      // A later turn may already have changed the session default. Never re-read it for an admitted run.
      const cfgForRun = runModelConfigs.has(run.id)
        ? runModelConfigs.get(run.id)
        : safeParseModelConfig(row.model_config_json)
      runModelConfigs.delete(run.id)
      const hadContext = hasLiveSession(sessionId)
      const { created } = await Promise.race([ensureAdapterSession(row, target, cfgForRun), state.interrupt.promise])
      if (state.cancelled || state.removed || shuttingDown) throw new Error('session closed during initialization')
      const adapterUsageCtx = typeof target.getSessionUsageContext === 'function' ? target.getSessionUsageContext(sessionId) : null
      usageCycleId = String(
        created?.acpSessionId
        || adapterUsageCtx?.acpSessionId
        || (created?.sessionOpened && created.sessionOpened !== 'reused' ? created?.sessionId : '')
        || '',
      ).trim()
      usageSessionOpened = String(created?.sessionOpened || adapterUsageCtx?.sessionOpened || '').trim()
      const adapterUsageScope = resolveUsageScope(null, target)
      if (adapterUsageScope === USAGE_SCOPES.sessionCumulative) {
        const prepared = prepareUsageCycleState(getSessionUsageState(sessionId), {
          scope: adapterUsageScope,
          cycleId: usageCycleId,
          sessionOpened: usageSessionOpened,
          now: now(),
        })
        setSessionUsageState(sessionId, prepared)
        usageCyclePrepared = true
      }
      const sessionMeta = typeof target.getSessionModel === 'function' ? target.getSessionModel(sessionId) : null
      const sessionModels = Array.isArray(sessionMeta?.models) && sessionMeta.models.length
        ? sessionMeta.models
        : (Array.isArray(created?.models) && created.models.length
          ? created.models
          : (sessionMeta ? [] : (Array.isArray(target.models) ? target.models : [])))
      const modelWindows = collectModelWindowsMap(sessionModels)
      const hasModelWindows = Object.keys(modelWindows).length > 0
      const createdContextWindow = parseContextWindow(sessionMeta?.contextWindow)
        ?? parseContextWindow(created?.contextWindow)
        ?? resolveModelContextWindow(modelWindows, sessionMeta?.currentModelId || created?.currentModelId || '')
        ?? null
      if (cfgForRun) {
        const prevSessionMs = getSessionModelState(sessionId)
        const modelRes = await Promise.race([applyModelConfig(target, sessionId, cfgForRun), state.interrupt.promise])
        if (state.cancelled || state.removed || shuttingDown) throw new Error('session closed during model selection')
        const resolvedWindow = parseContextWindow(modelRes.contextWindow)
          ?? (modelRes.actualModelId ? resolveModelContextWindow(modelWindows, modelRes.actualModelId) : undefined)
          ?? (!modelRes.unsupported && !modelRes.rejected ? createdContextWindow : null)
          ?? null
        const sameModel = Boolean(prevSessionMs?.actualModelId && modelRes.actualModelId && prevSessionMs.actualModelId === modelRes.actualModelId)
        const prevUsed = sameModel ? parseContextUsed(prevSessionMs?.contextUsed) : null
        const stamped = {
          ...modelRes,
          contextWindow: resolvedWindow,
          ...(prevUsed !== null ? { contextUsed: prevUsed, ...(prevSessionMs?.contextUpdatedAt ? { contextUpdatedAt: prevSessionMs.contextUpdatedAt } : {}) } : {}),
          appliedAt: now(),
        }
        sessionModelStates.set(sessionId, stamped)
        persistSessionModelState(sessionId, stamped)
        appliedModelId = stamped.actualModelId || ''
        appliedEffort = stamped.currentEffort || ''
        if (!stamped.skipped || appliedModelId || stamped.contextWindow !== null || hasModelWindows) {
          const modelPayload = {
            run_id: run.id,
            model_state: stamped,
            ...(hasModelWindows ? { model_windows: modelWindows } : {}),
          }
          emitConnect(sessionId, 'model.applied', modelPayload)
          emitPlugin(PLUGIN_EVENTS.modelApplied, { session_id: sessionId, ...modelPayload })
        }
        if (stamped.rejected) {
          throw new Error(stamped.reason || 'ModelRejected')
        }
      } else {
        const prevSessionMs = getSessionModelState(sessionId)
        appliedModelId = String(sessionMeta?.currentModelId || created?.currentModelId || '')
        appliedEffort = String(sessionMeta?.currentEffort || created?.currentEffort || '')
        const resolvedWindow = parseContextWindow(createdContextWindow)
          ?? (appliedModelId ? resolveModelContextWindow(modelWindows, appliedModelId) : undefined)
          ?? null
        if (appliedModelId || appliedEffort || resolvedWindow !== null || hasModelWindows) {
          const sameModel = Boolean(prevSessionMs?.actualModelId && appliedModelId && prevSessionMs.actualModelId === appliedModelId)
          const prevUsed = sameModel ? parseContextUsed(prevSessionMs?.contextUsed) : null
          const stamped = {
            ok: true,
            applied: false,
            skipped: true,
            unsupported: false,
            rejected: false,
            reason: '',
            actualModelId: appliedModelId,
            currentEffort: appliedEffort,
            contextWindow: resolvedWindow,
            ...(prevUsed !== null ? { contextUsed: prevUsed, ...(prevSessionMs?.contextUpdatedAt ? { contextUpdatedAt: prevSessionMs.contextUpdatedAt } : {}) } : {}),
            appliedAt: now(),
          }
          sessionModelStates.set(sessionId, stamped)
          persistSessionModelState(sessionId, stamped)
          const modelPayload = {
            run_id: run.id,
            model_state: stamped,
            ...(hasModelWindows ? { model_windows: modelWindows } : {}),
          }
          emitConnect(sessionId, 'model.applied', modelPayload)
          emitPlugin(PLUGIN_EVENTS.modelApplied, { session_id: sessionId, ...modelPayload })
        }
      }
      if (state.cancelled) {
        outcome = RUN_STATUS.stopped
      } else {
        hydratedSessions.add(sessionId)
        state.promptStartedAt = now()
        state.prompt = target.prompt(sessionId, text)
        const result = await Promise.race([state.prompt, state.interrupt.promise])
        rawResultUsage = normalizeUsage(result?.usage)
        const reason = result?.stopReason
        const failure = acpStopFailure(reason)
        if (state.cancelled || reason === 'cancelled') outcome = RUN_STATUS.stopped
        else if (failure) {
          if (reason === 'refusal' && !hadContext) hydratedSessions.delete(sessionId)
          outcome = RUN_STATUS.failed
          errorText = failure.message
          failureInfo = failure
        }
      }
    } catch (err) {
      outcome = state.cancelled ? RUN_STATUS.stopped : RUN_STATUS.failed
      errorText = String(err?.message || err).slice(0, 2000)
      if (outcome === RUN_STATUS.failed) {
        if (err?.code === 'ACP_EXIT' || err?.code === 'ACP_TIMEOUT') hydratedSessions.delete(sessionId)
        failureInfo = classifyHarnessFailure(err)
      }
    } finally {
      runModelConfigs.delete(run.id)
      try { off?.() } catch {}
      active.delete(sessionId)
      state.finished.resolve()
      if (state.removed) discardAdapterSession(state.adapter, sessionId)
    }

    const assistantText = (assistantByRun.get(run.id) || []).join('')
    const reasoningText = (reasoningByRun.get(run.id) || []).join('')
    const toolCalls = toolsByRun.get(run.id) || []
    assistantByRun.delete(run.id)
    reasoningByRun.delete(run.id)
    toolsByRun.delete(run.id)
    let sessionExists = false
    try {
      sessionExists = Boolean(getSessionRow(sessionId))
    } catch {
      return
    }
    if (!sessionExists) {
      if (outcome === RUN_STATUS.stopped) emitStopped(sessionId, run.id)
      else if (outcome === RUN_STATUS.failed) {
        emitPlugin(PLUGIN_EVENTS.failed, {
          session_id: sessionId,
          run_id: run.id,
          error: errorText || 'session removed',
          ...(failureInfo ? { error_code: failureInfo.code, remedy: failureInfo.remedy, matched_rule_id: failureInfo.matchedRuleId } : {}),
        })
      }
      return
    }
    if (assistantText || reasoningText || toolCalls.length) {
      const messageId = appendMessage(sessionId, {
        role: 'assistant',
        content: assistantText,
        reasoning: reasoningText || undefined,
        tool_calls: toolCalls.length ? toolCalls : undefined,
        finish_reason: outcome === RUN_STATUS.completed ? 'stop' : outcome === RUN_STATUS.stopped ? 'cancelled' : 'error',
        timestamp: now(),
      })
      emitConnect(sessionId, 'message.completed', { run_id: run.id, message_id: messageId, content: assistantText, ...(reasoningText ? { reasoning: reasoningText } : {}) })
      emitPlugin(PLUGIN_EVENTS.messageCreated, { session_id: sessionId, run_id: run.id, message_id: messageId, content: assistantText, ...(reasoningText ? { reasoning: reasoningText } : {}) })
    }

    // Reconcile streamed + prompt-result usage once per run (never double-counting a cumulative reading
    // carried by both streamed updates and PromptResponse.usage).
    const resultHasTokens = Boolean(rawResultUsage && hasAnyTokenCount(extractTokenCounts(rawResultUsage)))
    let rawTurnUsage = null
    if (resultHasTokens) {
      rawTurnUsage = rawResultUsage
      if (!rawTurnUsage.usageScope && streamedTokenUsage?.usageScope) {
        rawTurnUsage = { ...rawTurnUsage, usageScope: streamedTokenUsage.usageScope }
      }
      if (!rawTurnUsage.usageCycleId && !rawTurnUsage.cycleId && (streamedTokenUsage?.usageCycleId || streamedTokenUsage?.cycleId)) {
        rawTurnUsage = { ...rawTurnUsage, usageCycleId: streamedTokenUsage.usageCycleId || streamedTokenUsage.cycleId }
      }
    } else if (streamedTokenUsage) {
      rawTurnUsage = streamedContext
        ? { ...streamedTokenUsage, ...streamedContext }
        : streamedTokenUsage
    } else if (rawResultUsage) {
      rawTurnUsage = rawResultUsage
    } else if (streamedContext) {
      rawTurnUsage = normalizeUsage(streamedContext)
    } else if (streamedUsage) {
      rawTurnUsage = streamedUsage
    }

    if (rawTurnUsage) {
      const effectiveScope = resolveUsageScope(rawTurnUsage, state.adapter)
      const storedCycle = getSessionUsageState(sessionId)
      const effectiveCycleId = String(usageCycleId || rawTurnUsage.usageCycleId || rawTurnUsage.cycleId || '').trim()
      const needsPrepare = effectiveScope === USAGE_SCOPES.sessionCumulative && (
        !usageCyclePrepared
        || !storedCycle
        || storedCycle.cycleId !== effectiveCycleId
        || rawTurnUsage.usageBaselineKnown !== undefined
      )
      const cycleState = needsPrepare
        ? prepareUsageCycleState(storedCycle, {
            scope: effectiveScope,
            cycleId: effectiveCycleId,
            sessionOpened: usageSessionOpened || rawTurnUsage.sessionOpened || '',
            baselineKnown: rawTurnUsage.usageBaselineKnown,
            now: now(),
          })
        : storedCycle
      const reconciled = reconcileRunUsage({
        rawUsage: rawTurnUsage,
        scope: effectiveScope,
        cycleState,
        cycleId: effectiveCycleId,
        now: now(),
      })
      usage = reconciled.usage
      if (effectiveScope === USAGE_SCOPES.sessionCumulative && reconciled.nextState && reconciled.nextState !== storedCycle) {
        setSessionUsageState(sessionId, reconciled.nextState)
      }
    }

    if (usage) {
      const resultContext = rawResultUsage
        && (parseContextUsed(rawResultUsage.contextUsed) !== null || parseContextWindow(rawResultUsage.contextSize) !== null)
        ? rawResultUsage
        : null
      const ctxSource = streamedContext || resultContext || usage
      const ctxUsed = parseContextUsed(ctxSource?.contextUsed) ?? parseContextUsed(usage.contextUsed)
      const ctxSize = parseContextWindow(ctxSource?.contextSize) ?? parseContextWindow(usage.contextSize) ?? null
      if (ctxUsed !== null || ctxSize !== null) {
        const prevState = getSessionModelState(sessionId) || { actualModelId: appliedModelId, currentEffort: appliedEffort }
        const mergedState = {
          ...prevState,
          contextWindow: parseContextWindow(prevState.contextWindow) ?? ctxSize ?? null,
          ...(ctxUsed !== null ? { contextUsed: ctxUsed, contextUpdatedAt: now() } : {}),
        }
        sessionModelStates.set(sessionId, mergedState)
        persistSessionModelState(sessionId, mergedState)
      }
      setRunStatus(run.id, outcome, { endedAt: now(), error: errorText || null, usage })
      emitConnect(sessionId, CONNECT_EVENTS.usage, { run_id: run.id, usage })
      emitPlugin(PLUGIN_EVENTS.usage, {
        session_id: sessionId,
        run_id: run.id,
        usage,
        ...(streamedContext ? { context_usage: { contextUsed: streamedContext.contextUsed, contextSize: streamedContext.contextSize } } : {}),
        model: appliedModelId,
      })
    } else {
      setRunStatus(run.id, outcome, { endedAt: now(), error: errorText || null })
    }

    // Terminal event: exactly one per run id, and only after the message row exists.
    if (outcome === RUN_STATUS.completed) {
      emitConnect(sessionId, CONNECT_EVENTS.completed, { run_id: run.id, stop_reason: 'end_turn', model: appliedModelId, effort: appliedEffort })
      emitPlugin(PLUGIN_EVENTS.completed, { session_id: sessionId, run_id: run.id, usage, model: appliedModelId, effort: appliedEffort })
    } else if (outcome === RUN_STATUS.stopped) {
      emitStopped(sessionId, run.id)
    } else {
      const failureFields = {
        error_code: failureInfo.code, remedy: failureInfo.remedy, matched_rule_id: failureInfo.matchedRuleId,
        ...(failureInfo.stopReason ? { stop_reason: failureInfo.stopReason } : {}),
      }
      emitConnect(sessionId, CONNECT_EVENTS.failed, { run_id: run.id, error: errorText, ...failureFields })
      emitPlugin(PLUGIN_EVENTS.failed, { session_id: sessionId, run_id: run.id, error: errorText, ...failureFields })
    }

    pumpSafe(sessionId)
  }

  // G1: the connect stream says `abort.completed` (what the plugin page treats as terminal); the business event
  // stays chat.run.stopped. Used for the active run and, since G5, for every queued run a stop() drops.
  function emitStopped(sessionId, runId) {
    emitConnect(sessionId, CONNECT_EVENTS.stopped, { run_id: runId })
    emitPlugin(PLUGIN_EVENTS.stopped, { session_id: String(sessionId), run_id: runId })
  }

  async function pump(sessionId) {
    if (shuttingDown || active.has(String(sessionId))) return
    const next = db.prepare("SELECT id FROM runs WHERE session_id = ? AND status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1").get(String(sessionId))
    if (!next) return
    await execute(next.id)
  }

  function run(sessionId, input, options = {}) {
    if (shuttingDown) throw Object.assign(new Error('runtime shutting down'), { status: 503 })
    const sid = String(sessionId)
    const row = getSessionRow(sid)
    if (!row) { const err = new Error(`session not found: ${sid}`); err.status = 404; throw err }
    const runId = `run-${randomUUID().slice(0, 12)}`
    const busy = active.has(sid) || countQueued(sid) > 0
    const override = options.modelConfig && typeof options.modelConfig === 'object' ? { ...options.modelConfig } : null
    const config = override ?? sessionModelConfigs.get(sid) ?? safeParseModelConfig(row.model_config_json)
    let text = inputToText(input)
    if (coldPromptProvider && !busy && !options.memoryIncluded && !hasLiveSession(sid)) {
      const home = coldPromptProvider(getSessionContext(sid))
      if (home) text = home + '\n\n' + text
    }
    db.prepare('INSERT INTO runs (id, session_id, status, input, created_at) VALUES (?,?,?,?,?)')
      .run(runId, sid, RUN_STATUS.queued, text, now())
    runModelConfigs.set(runId, config)
    if (override) setSessionModelConfig(sid, override)
    // Register before queued listeners run. A listener may synchronously stop or remove the session.
    const waiting = options.wait === true ? new Promise(resolve => waiters.set(runId, { sid, resolve })) : null
    if (busy) {
      emitConnect(sid, CONNECT_EVENTS.queued, { run_id: runId, queue_id: runId })
      emitPlugin(PLUGIN_EVENTS.queued, { session_id: sid, run_id: runId, queue_id: runId })
    }
    if (!active.has(sid)) {
      // Start on the next tick so callers get their accepted/queued answer before any event lands,
      // while also draining any leftover queued rows if no active run is currently pumping.
      setImmediate(() => { pumpSafe(sid) })
    }
    if (waiting) return waiting
    return { status: busy ? 'queued' : 'accepted', session_id: sid, run_id: runId, ...(busy ? { queue_id: runId } : {}) }
  }

  function stopQueued(sid) {
    // G5: every queued run ends here with exactly one terminal event (it never reaches execute(), so this is
    // its only one). Done synchronously before awaiting the cancel, so pump() cannot pick one up in between.
    const queued = db.prepare("SELECT id FROM runs WHERE session_id = ? AND status = 'queued' ORDER BY created_at ASC, rowid ASC").all(sid)
    for (const r of queued) {
      runModelConfigs.delete(r.id)
      setRunStatus(r.id, RUN_STATUS.stopped, { endedAt: now() })
      emitStopped(sid, r.id)
    }
    return queued.length
  }

  async function stop(sessionId) {
    const sid = String(sessionId)
    const state = active.get(sid)
    if (state) state.cancelled = true
    const queued = stopQueued(sid)
    const pending = pendingCancellation(sid)
    if (state || pending) {
      const target = state?.adapter || ownedSessions.get(sid) || resolveAdapter(getSessionRow(sid)?.agent)
      if (target) {
        try {
          if (restoredStops.has(sid)) await waitForStop(sid)
          else await target.cancel(sid)
        } catch (err) {
          if (state) state.cancelled = false
          const message = String(err?.message || err)
          log.warn?.('[runtime] cancel failed', { error: message })
          return { ok: false, error: message, stopped: false }
        }
      }
    }
    return { ok: true, stopped: Boolean(state || pending) || queued > 0 }
  }

  // stop() acknowledges sending the cancellation. Card owners also wait for the
  // adapter's bounded wire cleanup and for the local run to leave the active map.
  async function waitForStop(sessionId) {
    const sid = String(sessionId)
    const state = active.get(sid)
    const target = state?.adapter || ownedSessions.get(sid) || resolveAdapter(getSessionRow(sid)?.agent)
    const previous = restoredStops.get(sid)
    if (previous) {
      // The turn the previous kernel could not confirm went with that kernel's prompt; nothing here can confirm
      // it (a reconnect or resume of the same id is not evidence). Only acknowledgeStop releases it.
      const row = getSessionRow(sid)
      if (row) target?.holdRestoredStop?.({
        sessionId: sid, acpSessionId: previous.acpId, cwd: row.cwd, reason: previous.reason,
        mcpServers: mcpServersFor(sid, safeParseModelConfig(row.model_config_json)),
      })
      return false
    }
    // Older non-ACP adapters have no cancellation deadline. Keep their existing watchdog fallback.
    if (!target?.waitForCancellation && !target?.manifest?.timeouts?.cancelMs) return null
    if (await target?.waitForCancellation?.(sid) === 'abandoned') return false
    if (!state || active.get(sid) !== state) return true
    const graceMs = target?.manifest?.timeouts?.cancelMs ?? DEFAULT_TIMEOUTS.cancelMs
    let timer
    try {
      await Promise.race([state.finished.promise, new Promise(resolve => { timer = setTimeout(resolve, graceMs) })])
      return active.get(sid) !== state
    } finally {
      clearTimeout(timer)
    }
  }

  // A local stopped event can precede the engine's acknowledgement by an arbitrary amount.
  function pendingCancellation(sessionId) {
    const sid = String(sessionId || '')
    return restoredStops.get(sid)?.confirmed.promise || ownedSessions.get(sid)?.pendingCancellation?.(sid) || null
  }

  function stopTarget(sid) {
    // Same adapter resolution as stop() and waitForStop().
    return active.get(sid)?.adapter || ownedSessions.get(sid) || resolveAdapter(getSessionRow(sid)?.agent)
  }

  // Why a stop is still unconfirmed and whether the user may acknowledge it. `held` lists the engine sessions to
  // check; empty while a stop is still inside its cancel grace (waiting can still confirm it).
  function stopStatus(sessionId) {
    const sid = String(sessionId || '')
    const restored = restoredStops.get(sid)
    const held = [
      ...(restored ? [{ acpSessionId: restored.acpId, reason: restored.reason, since: restored.since }] : []),
      ...(stopTarget(sid)?.heldStops?.(sid) || []).filter(s => !restored || s.acpSessionId !== restored.acpId),
    ]
    const pending = Boolean(pendingCancellation(sid))
    return { pending, running: active.has(sid), held, acknowledgeable: pending && held.length > 0 && !active.has(sid) }
  }

  // The user's explicit confirmation that the turns behind an unconfirmed stop have ended (checked on the engine
  // side). Releases the persisted and in-memory stop records; sends nothing to the engine and closes nothing there.
  function acknowledgeStop(sessionId, { acpSessionId = '' } = {}) {
    const sid = String(sessionId || '')
    const status = stopStatus(sid)
    if (status.running) return { ok: false, acknowledged: 0, error: '会话仍在本地运行，请先停止再确认' }
    if (!status.pending) return { ok: true, acknowledged: 0 }
    if (!status.acknowledgeable) return { ok: false, acknowledged: 0, error: '取消仍在等待原回合应答，请稍后再确认' }
    if (acpSessionId && !status.held.some(s => s.acpSessionId === acpSessionId)) {
      return { ok: false, acknowledged: 0, error: '引擎会话 ID 与待确认的停止不一致' }
    }
    let acknowledged = stopTarget(sid)?.acknowledgeStop?.(sid, { acpSessionId })?.acknowledged || 0
    const restored = restoredStops.get(sid)
    if (restored && (!acpSessionId || restored.acpId === acpSessionId)) {
      restoredStops.delete(sid)
      // The adapter's own records were released above; the row now follows whatever is left (normally nothing).
      syncStopRecord(sid, stopTarget(sid))
      restored.confirmed.resolve('acknowledged')
      acknowledged++
    }
    return { ok: true, acknowledged, pending: Boolean(pendingCancellation(sid)) }
  }

  // ACP also owns prompts outside run() (manual compaction, model selection and probes).
  // Cancel those together per adapter. Other adapters only expose per-session cancellation.
  async function shutdown() {
    shuttingDown = true
    const targets = new Set(adapters instanceof Map ? adapters.values() : Object.values(adapters || {}))
    if (adapter) targets.add(adapter)
    const waits = []
    for (const [sid, state] of active) {
      state.cancelled = true
      const target = state.adapter
      if (target?.cancelActivePrompts) targets.add(target)
      else if (target) waits.push(cancelRun(target, sid, state.prompt))
    }
    for (const target of targets) {
      if (target?.cancelActivePrompts) waits.push(target.cancelActivePrompts())
    }
    for (const row of db.prepare("SELECT DISTINCT session_id FROM runs WHERE status = 'queued'").all()) {
      stopQueued(row.session_id)
    }
    await Promise.allSettled(waits)
    // Every stop record reached the database when the adapter created it (watchStops); only the gateway identity is
    // kept, a new kernel issues its own MCP endpoint. Reconcile once more for an adapter this runtime never resolved.
    for (const target of targets) {
      for (const { kernelId } of target?.unconfirmedGatewayStops?.() || []) syncStopRecord(kernelId, target)
    }
    // Opening a session or selecting a model may never complete. Unblock execute()
    // itself so the database, terminal event and HTTP waiter share one settlement.
    const remaining = [...active.values()]
    for (const state of remaining) state.interrupt.resolve({})
    await Promise.all(remaining.map(state => state.finished.promise))
  }

  async function cancelRun(target, sid, prompt) {
    let timer
    const graceMs = target.manifest?.timeouts?.cancelMs ?? DEFAULT_TIMEOUTS.cancelMs
    try {
      await Promise.race([
        Promise.allSettled([target.cancel(sid), prompt]),
        new Promise(resolve => { timer = setTimeout(resolve, graceMs) }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  function connect(sessionId, listener) {
    const sid = String(sessionId)
    if (!listeners.has(sid)) listeners.set(sid, new Set())
    listeners.get(sid).add(listener)
    const state = active.get(sid)
    // First frame: the liveness probe in orchestrator.mjs reads exactly this. #70: it also carries the live
    // snapshot; listener registration and the snapshot happen in the same synchronous step, so no delta can fall
    // between them (every later frame is strictly after the snapshot).
    try {
      listener({ event: 'resumed', session_id: sid, isWorking: Boolean(state), runStartedAt: state?.startedAt || 0, queueLength: countQueued(sid), snapshot: liveSnapshot(sid) })
    } catch {}
    let closed = false
    return {
      sessionId: sid,
      run: async (input, options) => { run(sid, input, options) },
      stop: async () => { await stop(sid) },
      resume: async () => {},
      queue: { insert: async () => {}, cancel: async () => {} },
      interactions: { approve: async () => {}, clarify: async () => {} },
      close: () => {
        if (!closed) {
          closed = true
          const set = listeners.get(sid)
          if (set) {
            set.delete(listener)
            if (set.size === 0) listeners.delete(sid)
          }
        }
      },
    }
  }

  function discardAdapterSession(target, sid) {
    ownedSessions.delete(sid)
    try {
      Promise.resolve(target?.discardSession?.(sid)).catch(err => log.warn?.('[runtime] discard failed', { sid, error: String(err) }))
    } catch (err) {
      log.warn?.('[runtime] discard failed', { sid, error: String(err) })
    }
  }

  function remove(sessionId) {
    const sid = String(sessionId)
    // Deleting the session row would delete its stop or in-flight record with it; the session stays until the turn's
    // own reply or the user's confirmation.
    const stopOnRecord = () => {
      const row = restoredStops.has(sid) ? null : getSessionRow(sid)
      return restoredStops.has(sid) || Boolean(row?.pending_acp_stop || row?.inflight_acp_prompt)
    }
    const state = active.get(sid)
    // A running turn is cancelled first (below); anything else on record refuses straight away.
    if (state ? restoredStops.has(sid) || Boolean(getSessionRow(sid)?.pending_acp_stop) : stopOnRecord()) {
      throw new Error('上一回合尚未确认停止，已保留会话')
    }
    if (state) {
      state.cancelled = true
      // Wait for a racing session/new or a pending cancel to unwind before discarding.
      try { Promise.resolve(state.adapter?.cancel?.(sid)).catch(() => {}) } catch {}
      // The cancel just recorded a gateway stop (synchronously): keep the session and that record.
      if (stopOnRecord()) throw new Error('上一回合尚未确认停止，已保留会话')
      state.removed = true
    } else if (ownedSessions.has(sid)) {
      discardAdapterSession(ownedSessions.get(sid), sid)
    }
    const existingRuns = db.prepare("SELECT id FROM runs WHERE session_id = ? AND status IN ('running','queued')").all(sid)
    for (const r of existingRuns) {
      settleWaiter(r.id)
      runModelConfigs.delete(r.id)
      assistantByRun.delete(r.id)
      reasoningByRun.delete(r.id)
      toolsByRun.delete(r.id)
    }
    db.prepare('DELETE FROM messages WHERE session_id = ?').run(sid)
    db.prepare('DELETE FROM runs WHERE session_id = ?').run(sid)
    db.prepare('DELETE FROM sessions WHERE id = ?').run(sid)
    listeners.delete(sid)
    hydratedSessions.delete(sid)
    sessionModelConfigs.delete(sid)
    sessionModelStates.delete(sid)
    sessionUsageStates.delete(sid)
    try {
      onSessionRemoved?.(sid)
    } catch (err) {
      log.warn?.('[runtime] onSessionRemoved failed', { sessionId: sid, error: String(err?.message || err) })
    }
    return { ok: true }
  }

  function rename(sessionId, title) {
    db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run(String(title).slice(0, 500), String(sessionId))
    return { ok: true }
  }

  function archive(sessionId, archived = true) {
    db.prepare('UPDATE sessions SET archived = ? WHERE id = ?').run(archived ? 1 : 0, String(sessionId))
    return { ok: true }
  }

  function setWorkspace(sessionId, cwd) {
    db.prepare('UPDATE sessions SET cwd = ? WHERE id = ?').run(String(cwd), String(sessionId))
    return { ok: true }
  }

  function setCategory(sessionId, categoryId) {
    db.prepare('UPDATE sessions SET category_id = ? WHERE id = ?').run(categoryId ?? null, String(sessionId))
    return { ok: true }
  }

  function hasLiveSession(sessionId) {
    const sid = String(sessionId || '')
    if (!sid || !hydratedSessions.has(sid)) return false
    const row = getSessionRow(sid)
    if (!row) return false
    const target = resolveAdapter(row.agent)
    if (typeof target?.hasSession === 'function') return Boolean(target.hasSession(sid))
    return true
  }

  return {
    db,
    createSession, listSessions, getSession, liveSnapshot, messages, run, stop, waitForStop, pendingCancellation, connect,
    stopStatus, acknowledgeStop, pendingStopSessions,
    remove, rename, archive, setWorkspace, setCategory,
    setSessionModelConfig, getSessionModelConfig, getSessionModelState, hasLiveSession, getSessionContext,
    setColdPromptProvider(fn) { coldPromptProvider = fn },
    isRunning: sessionId => active.has(String(sessionId)),
    reconciledOnBoot,
    pump, shutdown,
    close() {
      for (const runId of waiters.keys()) settleWaiter(runId)
      try { db.close() } catch {}
    },
  }
}
