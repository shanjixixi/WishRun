// Generic ACP harness adapter. Everything harness-specific comes from the manifest (harness.json shape,
// docs/archive/04-oss-alignment.md §4.2): launch command/args/env, env allowlist, MCP transport, permission policy,
// timeouts and declared capabilities. A harness that needs more than that (Hermes: its MCP-free engine profile)
// wraps this factory and passes `prepareEnv`; see src/adapters/hermes-acp.mjs.
//
// Fixed in K6-1:
//   G8  session/update mapping covers ACP v1's 19 kinds (./map-update.mjs)
//   G13 agent process exit → session table cleared, client = null, next call respawns; known sessions come back via
//       session/resume or session/load (when the agent advertises it) with mcpServers re-sent
//   G14 session/request_permission answered by a configurable allow/reject policy, logged and emitted as status;
//       the other permission control plane, session/set_mode, is the manifest's `mode` (applied when offered)
// Also: mcpServers are normalised to the ACP McpServer shape before they go out (headers/env as [{name,value}],
// stdio command an absolute path), and when the kernel can see the MCP side (`mcpListed`), a session whose agent
// never fetched tools/list is reopened once in a fresh process, then refused — never run silently without tools.
import { isAbsolute, join } from 'node:path'
import { execCli, findExecutable } from '../cli-process.mjs'
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createAcpClient, ACP_PROTOCOL_VERSION } from '../../acp/client.mjs'
import { parseContextWindow, resolveModelContextWindow } from '../../shared/context-window.mjs'
import { effortFailure, formatEffortLabel, modelEfforts, normalizeEfforts } from '../../shared/reasoning-effort.mjs'
import { compileRedactPatterns } from '../../shared/redact.mjs'
import { detectSpecFor, resolveNativeBinary, windowsLaunchCommand } from '../detect-specs.mjs'
import { classifyHarnessAvailability, flattenAcpConfigOptions } from '../status.mjs'
import { acpBaseModels, dshAccountDefault, splitAcpVariant } from './model-options.mjs'
import { isKnownSessionUpdate, mapSessionUpdate } from './map-update.mjs'
import { releaseSession } from './session-cleanup.mjs'

export const PERMISSION_POLICIES = Object.freeze(['allow', 'reject'])
export const MCP_TRANSPORTS = Object.freeze(['http', 'stdio'])
// Stage timeout defaults (ms, except reattachRetries):
//   • initializeMs    (60 s): spawn + initialize handshake (unchanged K4 default)
//   • sessionNewMs   (120 s): session/new connects MCP servers before answering (unchanged K4 default)
//   • loadMs         (300 s): session/load & session/resume replay full history as notifications before answering
//   • compactMs      (300 s): /compact or /compress runs a full-context model summarization turn
//   • cancelMs         (3 s): wait for the prompt result after session/cancel
//   • exitGraceMs     (10 s): grace after closing stdin for the agent to flush session writes and exit on its own
//   • mcpListedMs     (10 s): grace for tools/list after session/new returns (claude-agent-acp lists ~28 ms after;
//                             evidence/k6/20261209-probe/claude-acp: frames 12.163Z vs mcp-requests 12.191Z)
//   • reattachRetries / reattachRetryMs: bounded retry loop when reattach hits session_busy
export const DEFAULT_TIMEOUTS = Object.freeze({
  initializeMs: 60000,
  sessionNewMs: 120000,
  loadMs: 300000,
  compactMs: 300000,
  cancelMs: 3000,
  exitGraceMs: 10000,
  mcpListedMs: 10000,
  reattachRetries: 5,
  reattachRetryMs: 1000,
})
const META_KEY = 'infinite-code'

const manifestError = (id, msg) => Object.assign(new Error(`harness manifest ${id || '?'}: ${msg}`), { code: 'HARNESS_MANIFEST_INVALID' })

/**
 * Manifest (harness.json) → the settings this adapter runs on. Only the fields the adapter consumes are checked
 * here; the full schema check is the registry's job (K6-2).
 */
export function resolveAcpManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') throw manifestError('', 'must be an object')
  const id = String(manifest.id || '')
  if (!/^[a-z][a-z0-9-]*$/.test(id)) throw manifestError(id, 'id must match ^[a-z][a-z0-9-]*$')
  let launch = manifest.launch
  // The daemon's PATH can be shorter than the interactive shell's. Use the binary discovery checked.
  if (id !== 'hermes-acp' && launch?.command && detectSpecFor(manifest)?.commands.includes(launch.command)) {
    const native = resolveNativeBinary(manifest)
    if (native.found) launch = { ...launch, command: native.path }
  }
  if (!launch && manifest.distribution) {
    if (manifest.distribution.npx?.package) {
      const d = manifest.distribution.npx
      const spec = detectSpecFor(manifest)
      const native = spec?.nativeReplacesNpx ? resolveNativeBinary(manifest) : null
      if (native?.found && native.path) {
        launch = { command: native.path, args: [...(d.args || [])], env: d.env }
      } else {
        launch = { command: 'npx', args: ['-y', d.package, ...(d.args || [])], env: d.env }
      }
    } else if (manifest.distribution.uvx?.package) {
      const d = manifest.distribution.uvx
      launch = { command: 'uvx', args: [d.package, ...(d.args || [])], env: d.env }
    }
  }
  launch = launch || {}
  if (!launch.command || typeof launch.command !== 'string') throw manifestError(id, 'launch.command is required')
  if (launch.args !== undefined && !(Array.isArray(launch.args) && launch.args.every(a => typeof a === 'string'))) throw manifestError(id, 'launch.args must be string[]')
  if (launch.env !== undefined && (typeof launch.env !== 'object' || Array.isArray(launch.env))) throw manifestError(id, 'launch.env must be an object')
  const meta = manifest._meta?.[META_KEY] || {}
  if (meta.protocol !== undefined && meta.protocol !== 'acp') throw manifestError(id, `protocol must be "acp", got ${JSON.stringify(meta.protocol)}`)
  if (meta.acpProtocolVersion !== undefined && meta.acpProtocolVersion !== ACP_PROTOCOL_VERSION) throw manifestError(id, `acpProtocolVersion must be ${ACP_PROTOCOL_VERSION}`)
  const mcp = meta.mcp || {}
  if (!MCP_TRANSPORTS.includes(mcp.transport)) throw manifestError(id, `mcp.transport must be one of ${MCP_TRANSPORTS.join('|')}`)
  if (mcp.ignoreAdvertisedCapability !== undefined && typeof mcp.ignoreAdvertisedCapability !== 'boolean') throw manifestError(id, 'mcp.ignoreAdvertisedCapability must be boolean')
  if (mcp.verifyListed !== undefined && typeof mcp.verifyListed !== 'boolean') throw manifestError(id, 'mcp.verifyListed must be boolean')
  if (meta.mode !== undefined && meta.mode !== null && (typeof meta.mode !== 'string' || !meta.mode)) throw manifestError(id, 'mode must be a non-empty string or null')
  if (!PERMISSION_POLICIES.includes(meta.permission)) throw manifestError(id, `permission must be one of ${PERMISSION_POLICIES.join('|')}`)
  if (meta.envAllowlist !== undefined && !(Array.isArray(meta.envAllowlist) && meta.envAllowlist.every(k => typeof k === 'string'))) throw manifestError(id, 'envAllowlist must be string[]')
  const timeouts = { ...DEFAULT_TIMEOUTS }
  if (meta.timeouts !== undefined) {
    if (!meta.timeouts || typeof meta.timeouts !== 'object' || Array.isArray(meta.timeouts)) {
      throw manifestError(id, 'timeouts must be an object')
    }
    for (const [k, v] of Object.entries(meta.timeouts)) {
      if (!Object.hasOwn(DEFAULT_TIMEOUTS, k)) throw manifestError(id, `timeouts.${k} is an unknown field`)
      if (v === undefined) continue
      if (!Number.isSafeInteger(v) || v <= 0) throw manifestError(id, `timeouts.${k} must be a positive integer`)
      timeouts[k] = v
    }
  }
  const caps = meta.capabilities || {}
  for (const k of ['loadSession', 'resumeSession', 'usage', 'http_mcp']) {
    if (caps[k] !== undefined && typeof caps[k] !== 'boolean') throw manifestError(id, `capabilities.${k} must be boolean`)
  }
  // #58 capability matrix: true | false | "version"; absent = null (undeclared). Declarative only (see status.mjs).
  const matrix = {}
  for (const k of ['interject', 'checkpoint', 'compaction']) {
    if (caps[k] !== undefined && caps[k] !== true && caps[k] !== false && caps[k] !== 'version') throw manifestError(id, `capabilities.${k} must be true, false or "version"`)
    matrix[k] = caps[k] === undefined ? null : caps[k]
  }
  let redact = []
  if (meta.redact !== undefined) {
    try {
      compileRedactPatterns(meta.redact, { stringsOnly: true })
      redact = [...meta.redact]
    } catch (err) {
      if (err.reason === 'invalid-regex') throw manifestError(id, `redact regex invalid: ${err.message}`)
      throw manifestError(id, 'redact must be string[]')
    }
  }
  return Object.freeze({
    id,
    engine: String(meta.engine || id.replace(/-acp$/i, '')),
    name: String(manifest.name || id),
    command: launch.command,
    args: Object.freeze([...(launch.args || [])]),
    env: Object.freeze({ ...(launch.env || {}) }),
    envAllowlist: meta.envAllowlist ? Object.freeze([...meta.envAllowlist]) : null, // null = inherit process.env (K4 behaviour)
    mcp: Object.freeze({ transport: mcp.transport, ignoreAdvertisedCapability: mcp.ignoreAdvertisedCapability === true, verifyListed: mcp.verifyListed !== false }),
    permission: meta.permission,
    mode: meta.mode || null, // ACP session/set_mode modeId applied to every opened session; null = leave the agent's default
    timeouts: Object.freeze(timeouts),
    capabilities: Object.freeze({
      loadSession: caps.loadSession === true,
      resumeSession: caps.resumeSession === true,
      usage: caps.usage !== false,
      http_mcp: caps.http_mcp === true,
    }),
    matrix: Object.freeze(matrix),
    redact: Object.freeze(redact),
  })
}

const PERMISSION_KINDS = Object.freeze({ allow: ['allow_once', 'allow_always'], reject: ['reject_once', 'reject_always'] })

/**
 * G14: the option the policy picks. `allow` prefers allow_once over allow_always (a one-shot grant leaves no
 * standing rule in the agent's config), `reject` prefers reject_once. No option of the policy's side → null, and
 * the caller answers `cancelled`; the other side is never picked as a fallback.
 */
export function selectPermissionOption(options, policy) {
  if (!PERMISSION_POLICIES.includes(policy)) throw Object.assign(new Error(`permission policy must be one of ${PERMISSION_POLICIES.join('|')}`), { code: 'HARNESS_MANIFEST_INVALID' })
  const list = Array.isArray(options) ? options : []
  for (const kind of PERMISSION_KINDS[policy]) {
    const hit = list.find(o => String(o?.kind || '') === kind)
    if (hit) return hit
  }
  return null
}

const SUBAGENT_TOOL_RE = /\b(delegate_task|spawn_agent|spawn_subagent|invoke_subagent|dispatch_agent|create_subagent|subagent|agent_spawn|multi_agent)\b|^(?:task|agent)(?:\s|$|:)/i
const FILE_OR_EXEC_KINDS = new Set(['read', 'edit', 'write', 'delete', 'move', 'patch', 'search', 'fetch', 'execute', 'think'])
const READ_ONLY_KINDS = new Set(['read', 'search', 'fetch', 'think'])
const REVIEWER_WRITE_KINDS = new Set(['edit', 'write', 'delete', 'move', 'patch'])
const REVIEWER_WRITE_RE = /\b(write_file|edit_file|replace_file|create_file|delete_file|apply_patch|str_replace|notebook_edit|multi_edit|patch_file)\b|\b(?:rm\s+-[a-z]*[rf]|git\s+(?:add|commit|push|reset|checkout\s+--|clean|merge|rebase|cherry-pick)|sed\s+-i|tee\s+)/i

/**
 * Role guards for tools the agent submits to session/request_permission:
 *  - `builder` / `reviewer`: hard-reject subagent spawning / delegation tools to prevent runaway nested agent trees.
 *  - `reviewer`: reject writes and calls with insufficient information for the read-only check.
 */
export function evaluatePermissionPolicy({ sessionRole = 'chief', policy = 'allow', toolCall = {} } = {}) {
  const role = String(sessionRole || 'chief').trim().toLowerCase()
  const toolName = String(toolCall?.name || toolCall?.toolName || toolCall?.tool || toolCall?.rawInput?.tool || '').trim()
  const title = String(toolCall?.title || '').trim()
  const kind = typeof toolCall?.kind === 'string' ? toolCall.kind.trim().toLowerCase() : ''
  const command = toolCall?.rawInput?.command ?? toolCall?.input?.command ?? toolCall?.command
  const cmd = typeof command === 'string' ? command.trim() : ''
  if (role === 'builder' || role === 'reviewer') {
    const checkTitleForSubagent = !FILE_OR_EXEC_KINDS.has(kind)
    if (
      kind === 'subagent'
      || SUBAGENT_TOOL_RE.test(kind)
      || (toolName && SUBAGENT_TOOL_RE.test(toolName))
      || (checkTitleForSubagent && title && SUBAGENT_TOOL_RE.test(title))
    ) {
      return { effectivePolicy: 'reject', reason: '任务卡执行/审查会话禁止再自主派生子 Agent' }
    }
  }
  if (role === 'reviewer' && !READ_ONLY_KINDS.has(kind)) {
    const hay = [toolName, title, cmd].filter(Boolean).join(' ')
    if (REVIEWER_WRITE_KINDS.has(kind) || REVIEWER_WRITE_RE.test(hay)) {
      return { effectivePolicy: 'reject', reason: '独立审查会话处于只读模式，禁止修改文件或执行写命令' }
    }
    // A benign display title cannot establish the tool kind or the command to be executed.
    if (kind !== 'execute' || !cmd) {
      return { effectivePolicy: 'reject', reason: '独立审查会话处于只读模式，无法确认工具类型或执行命令' }
    }
  }
  return { effectivePolicy: policy, reason: '' }
}

const mcpInvalid = msg => Object.assign(new Error(`mcpServers: ${msg}`), { code: 'HARNESS_MCP_INVALID' })

function nameValueList(value, what, label) {
  if (value === undefined || value === null) return []
  if (Array.isArray(value)) {
    return value.map((p, i) => {
      if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.name !== 'string' || typeof p.value !== 'string') {
        throw mcpInvalid(`${label}.${what}[${i}] must be {name, value} with string fields (ACP ${what === 'headers' ? 'HttpHeader' : 'EnvVariable'}), got ${JSON.stringify(p)?.slice(0, 80)}`)
      }
      return { name: p.name, value: p.value }
    })
  }
  if (typeof value === 'object') {
    return Object.entries(value).map(([name, v]) => {
      if (typeof v !== 'string') throw mcpInvalid(`${label}.${what}.${name} must be a string`)
      return { name, value: v }
    })
  }
  throw mcpInvalid(`${label}.${what} must be an array of {name, value}`)
}

/**
 * ACP requires an absolute McpServerStdio command. Keep explicit paths intact, including ones
 * installed in the agent's own environment. Relative paths have no stable meaning in its cwd.
 */
export function resolveMcpCommand(command, {
  PATH = process.env.PATH || '',
  PATHEXT = process.env.PATHEXT,
  platform = process.platform,
} = {}) {
  if (isAbsolute(command)) return command
  if (/[\\/]/.test(command)) return null
  return findExecutable(command, { PATH, PATHEXT }, platform, { requireMode: false })
}

/**
 * One kernel MCP entry → the ACP McpServer shape (schema-v1.36.1 McpServerHttp / McpServerSse / McpServerStdio):
 * http/sse `{type, name, url, headers:[{name,value}]}`, stdio `{name, command(absolute), args:[], env:[{name,value}]}`.
 * Object maps for headers/env are converted; anything else is refused with HARNESS_MCP_INVALID.
 */
export function normalizeMcpServer(server, i = 0, lookup = {}) {
  const label = `mcpServers[${i}]`
  if (!server || typeof server !== 'object' || Array.isArray(server)) throw mcpInvalid(`${label} must be an object`)
  if (typeof server.name !== 'string' || !server.name) throw mcpInvalid(`${label}.name is required`)
  if (server.type === 'http' || server.type === 'sse') {
    if (typeof server.url !== 'string' || !/^https?:\/\//.test(server.url)) throw mcpInvalid(`${label}.url must be an http(s) URL`)
    return { type: server.type, name: server.name, url: server.url, headers: nameValueList(server.headers, 'headers', label) }
  }
  if (server.type !== undefined && server.type !== 'stdio') throw mcpInvalid(`${label}.type must be http, sse or absent (stdio)`)
  if (typeof server.command !== 'string' || !server.command) throw mcpInvalid(`${label}.command is required for stdio`)
  const command = resolveMcpCommand(server.command, lookup)
  if (!command) throw mcpInvalid(`${label}.command must be an absolute path; ${JSON.stringify(server.command)} is not one and was not found on PATH`)
  const args = server.args ?? []
  if (!Array.isArray(args) || !args.every(a => typeof a === 'string')) throw mcpInvalid(`${label}.args must be string[]`)
  return { name: server.name, command, args: [...args], env: nameValueList(server.env, 'env', label) }
}

/**
 * @param {{
 *   manifest: object, cwd?: string, env?: Record<string,string>, log?: object, frameLog?: string|null,
 *   permission?: 'allow'|'reject', mode?: string|null, clientFactory?: Function,
 *   prepareEnv?: () => Promise<{ env?: Record<string,string>, isolation?: object }>,
 *   mcpListed?: (o: { sessionId: string, since: number }) => boolean|Promise<boolean>,
 * }} opts
 */
export function createAcpAdapter({
  manifest,
  cwd,
  env,
  log = console,
  frameLog = null,
  permission, // overrides manifest permission (e.g. INFINITE_CODE_PERMISSION); default comes from the manifest
  mode, // overrides manifest mode (INFINITE_CODE_ACP_MODE); null/'' = no session/set_mode
  clientFactory = createAcpClient,
  prepareEnv = async () => ({}),
  // MCP self-check: did the agent fetch tools/list for this kernel session at/after `since`? The kernel's bridge
  // answers it (bridge.toolsListedSince). Absent → no check (tests, or a harness whose MCP side is not ours).
  mcpListed = null,
} = {}) {
  const m = resolveAcpManifest(manifest)
  const modeId = mode === undefined ? m.mode : (mode || null)
  const policy = permission === undefined || permission === null || permission === '' ? m.permission : permission
  if (!PERMISSION_POLICIES.includes(policy)) throw manifestError(m.id, `permission override must be one of ${PERMISSION_POLICIES.join('|')}`)

  const listeners = new Set()
  const sessions = new Map() // kernel sessionId -> { cwd, models, currentModelId, currentEffort, configOptions, availableCommands, mcpServers, acpSessionId }
  const prompts = new Set() // In-flight wire requests, including compact and internal slash commands
  const stops = new Set() // Cancellation deadlines are bounded. Ownership lasts until confirmed stop.
  const epochs = new Map() // A cancel invalidates even operations still awaiting their first session lookup.
  const gateway = m.engine === 'hermes' || m.id === 'hermes-acp'
  const byAcpId = new Map() // ACP sessionId -> kernel sessionId (updates arrive keyed by the ACP id)
  const detached = new Map() // kernel sessionId -> { acpSessionId, cwd, mcpServers, prompting } of sessions whose process died (G13)
  const muted = new Set() // ACP session ids whose history session/load is replaying; not part of any run
  const internalCaptures = new Map() // ACP sessionId -> { text: string[], configUpdated: boolean, currentModelId: string, currentEffort: string }
  // ACP sessionId -> { commands: Set<string>, configOptions?: any[] } for session-state updates that arrive before
  // createSession registers the session (agents send available_commands_update right after the session/new reply,
  // often in the same stdout chunk); merged into the entry on registration instead of being dropped.
  const earlyState = new Map()
  const unknownKinds = new Set()
  let client = null
  let hasDshApiKey = false
  let starting = null
  let disposed = false
  let draining = null
  const pendingRpcs = new Set() // non-prompt requests on the current shared client
  let activity = 0
  let generation = 0
  let opening = 0 // concurrent createSession calls in flight; guards restartClient against cutting another open
  let agentInfo = null
  let agentCapabilities = null
  let lastModels = []
  let isolation = null
  // #58 availability as measured by this process (src/harness/status.mjs): unknown until a session opens.
  let health = { state: 'unknown', reason: '', stage: '', at: 0 }
  const setHealth = (state, reason, stage) => { health = { state, reason: String(reason || ''), stage, at: Date.now() } }
  const failHealth = (err, stage) => { const c = classifyHarnessAvailability(err); setHealth(c.state, c.reason, stage) }

  const emit = event => {
    for (const fn of listeners) { try { fn(event) } catch (err) { log.warn?.('[acp] update listener failed', { error: String(err?.message || err) }) } }
  }
  const emitFor = (acpSessionId, event) => emit({ ...event, sessionId: byAcpId.get(acpSessionId) || acpSessionId, acpSessionId })

  function applyConfigOptions(sess, configOptions) {
    const modelOpt = configOptions.find(o => o && (o.id === 'model' || o.category === 'model'))
    const effortOpt = configOptions.find(o => o && (o.id === 'reasoning_effort' || o.category === 'thought_level'))
    sess.configOptions = configOptions
    if (modelOpt?.currentValue) {
      sess.currentModelId = String(modelOpt.currentValue)
      sess.contextWindow = resolveModelContextWindow(sess.models?.length ? sess.models : lastModels, sess.currentModelId)
    }
    if (effortOpt?.currentValue !== undefined) sess.currentEffort = String(effortOpt.currentValue || '')
  }

  function childEnv(prepared) {
    const picked = {}
    if (m.envAllowlist) for (const k of m.envAllowlist) if (process.env[k] !== undefined) picked[k] = process.env[k]
    return { ...picked, ...m.env, ...(env || {}), ...(prepared?.env || {}) }
  }

  // G13: the process is gone. Live ACP sessions died with it; remember their ids so the next createSession (or
  // prompt) can resume them, drop the client and clear agentInfo so detect() re-probes instead of reporting a dead
  // engine as installed.
  function onClientExit(gen, err, restarting = false) {
    if (!restarting) finishProcessStops(gen, 'exited')
    if (gen !== generation || !client) return
    for (const turn of prompts) releasePrompt(turn, 'exiting')
    pendingRpcs.clear()
    client = null
    agentInfo = null
    agentCapabilities = null
    for (const [sid, entry] of sessions) {
      detached.set(sid, { acpSessionId: entry.acpSessionId, cwd: entry.cwd, mcpServers: entry.mcpServers, sessionRole: entry.sessionRole || 'chief', prompting: entry.prompting > 0 })
    }
    const n = sessions.size
    sessions.clear()
    byAcpId.clear()
    muted.clear()
    internalCaptures.clear()
    earlyState.clear()
    log.warn?.(`[acp] ${m.id} process exited; ${n} session(s) detached, next call respawns`, { error: String(err?.message || err) })
  }

  async function answerPermission(params, gen) {
    const acpSessionId = String(params?.sessionId || '')
    const sess = sessions.get(byAcpId.get(acpSessionId))
    if (!sess || gen !== generation || draining || [...stops].some(s => s.gen === gen && s.acpId === acpSessionId)) {
      return { outcome: { outcome: 'cancelled' } }
    }
    const sessionRole = sess.sessionRole
    const toolCall = mergePermissionToolCall(sess.toolCalls, params.toolCall || {})
    const title = String(toolCall.title || toolCall.kind || toolCall.toolCallId || 'tool').slice(0, 120)
    const { effectivePolicy, reason: guardReason } = evaluatePermissionPolicy({ sessionRole, policy, toolCall })
    const option = selectPermissionOption(params?.options, effectivePolicy)
    const decision = option
      ? `${effectivePolicy === 'allow' ? 'allowed' : 'rejected'} (${option.kind})${guardReason ? ` — ${guardReason}` : ''}`
      : `cancelled (no ${effectivePolicy} option offered)${guardReason ? ` — ${guardReason}` : ''}`
    log.info?.(`[acp] permission ${decision}: ${title}`, { harness: m.id, policy: effectivePolicy, sessionRole, sessionId: acpSessionId, optionId: option?.optionId ?? null })
    if (acpSessionId) emitFor(acpSessionId, { type: 'status', phase: 'working', message: `permission ${decision}: ${title}` })
    if (!option) return { outcome: { outcome: 'cancelled' } }
    return { outcome: { outcome: 'selected', optionId: option.optionId ?? option.id ?? option.kind } }
  }

  function makeClient(envForChild, gen) {
    return clientFactory({
      command: windowsLaunchCommand(manifest, m.command, { ...process.env, ...envForChild }),
      args: [...m.args],
      cwd,
      env: envForChild,
      inheritEnv: !m.envAllowlist,
      redactPatterns: m.redact,
      log,
      frameLog,
      onExit: err => onClientExit(gen, err),
      onNotification(method, params) {
        if (method !== 'session/update' || gen !== generation) return
        activity++
        const acpSessionId = String(params.sessionId || '')
        if (!acpSessionId) return
        const update = params.update
        const kind = update?.sessionUpdate
        const kid = byAcpId.get(acpSessionId)
        const sess = kid ? sessions.get(kid) : null
        if (sess && gen === generation && (kind === 'tool_call' || kind === 'tool_call_update')) {
          mergePermissionToolCall(sess.toolCalls, update, kind === 'tool_call')
        }
        const early = () => {
          if (!earlyState.has(acpSessionId)) earlyState.set(acpSessionId, { commands: new Set() })
          return earlyState.get(acpSessionId)
        }
        if (kind === 'available_commands_update' && Array.isArray(update?.availableCommands)) {
          const target = sess ? sess.availableCommands : early().commands
          for (const cmd of update.availableCommands) {
            if (cmd?.name) target.add(String(cmd.name))
          }
        }
        if (kind === 'config_option_update' && Array.isArray(update?.configOptions)) {
          const effortOpt = update.configOptions.find(o => o && (o.id === 'reasoning_effort' || o.category === 'thought_level'))
          const modelOpt = update.configOptions.find(o => o && (o.id === 'model' || o.category === 'model'))
          if (sess) applyConfigOptions(sess, update.configOptions)
          else early().configOptions = update.configOptions
          const cap = internalCaptures.get(acpSessionId)
          if (cap) {
            cap.configUpdated = true
            if (modelOpt?.currentValue) cap.currentModelId = String(modelOpt.currentValue)
            if (effortOpt?.currentValue !== undefined) cap.currentEffort = String(effortOpt.currentValue || '')
          }
        }
        const cap = internalCaptures.get(acpSessionId)
        if (cap) {
          if (kind === 'agent_message_chunk' && update?.content?.type === 'text' && update.content.text) {
            cap.text.push(String(update.content.text))
          }
          return
        }
        if (muted.has(acpSessionId)) return
        if (sess && (
          kind === 'agent_message_chunk'
          || kind === 'agent_thought_chunk'
          || kind === 'tool_call'
          || (kind === 'tool_call_update' && (update?.status === 'in_progress' || update?.status === 'completed' || update?.status === 'failed'))
          || kind === 'usage_update'
          || kind === 'subagent_update'
          || kind === 'session_message'
          || kind === 'session_message_chunk'
        )) {
          sess.lastUpdateAt = Date.now()
        }
        if (sess && sess.turnTail) trackTurnTail(sess.turnTail, kind, update)
        if (!isKnownSessionUpdate(kind) && !unknownKinds.has(String(kind))) {
          unknownKinds.add(String(kind))
          log.warn?.(`[acp] ${m.id} sent a session/update kind outside ACP v1: ${String(kind).slice(0, 80)} (dropped)`)
        }
        if (!m.capabilities.usage && kind === 'usage_update') return
        for (const event of mapSessionUpdate(update)) emitFor(acpSessionId, event)
      },
      async onRequest(method, params) {
        if (gen === generation) activity++
        if (method === 'session/request_permission') return answerPermission(params, gen)
        if (method === 'fs/read_text_file' || method === 'fs/write_text_file') {
          throw Object.assign(new Error('kernel does not grant fs capability'), { code: 'UNSUPPORTED' })
        }
        throw Object.assign(new Error(`unsupported client request: ${method}`), { code: 'UNSUPPORTED' })
      },
    })
  }

  async function spawnClient(extraEnv = null, retriedNpx = false) {
    // Optional per-adapter environment hook (default: inherit caller environment without modifying HERMES_HOME).
    const prepared = await prepareEnv()
    if (disposed) throw new Error(`${m.id}: adapter disposed`)
    isolation = prepared?.isolation || { enabled: false }
    const gen = ++generation
    const baseEnv = childEnv(prepared)
    if (m.engine === 'dsh') hasDshApiKey = Boolean(baseEnv.DEEPSEEK_API_KEY ?? (m.envAllowlist ? '' : process.env.DEEPSEEK_API_KEY))
    const c = makeClient(extraEnv ? { ...baseEnv, ...extraEnv } : baseEnv, gen)
    client = c
    try {
      await c.start()
      const result = await c.initialize(undefined, { timeoutMs: m.timeouts.initializeMs })
      if (disposed || gen !== generation || client !== c) throw new Error(`${m.id}: ACP client closed during initialize`)
      // dsh's ACP plugin reports its own version (0.0.1), independently of the CLI package.
      // Ask the same native executable. Keep the handshake version if the CLI has no --version.
      let info = result.agentInfo || { name: m.id, version: 'unknown' }
      if (m.id === 'dsh-acp' && manifest.distribution?.npx && m.command !== 'npx') {
        const version = await new Promise(resolve => {
          execCli(m.command, ['--version'], { cwd, timeout: 2500, maxBuffer: 4096, windowsHide: true },
            (error, output) => resolve(error ? '' : String(output).trim()))
        }).catch(() => '')
        if (disposed || gen !== generation || client !== c) throw new Error(`${m.id}: ACP client closed during version check`)
        if (/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) info = { ...info, acpPluginVersion: info.version, version }
      }
      agentInfo = info
      agentCapabilities = result.agentCapabilities || {}
      if (health.state !== 'available') setHealth('unknown', 'initialize 握手成功，尚未打开会话（登录态在 session/new 时才校验）', 'initialize')
      const initMeta = extractSessionModelMeta(result)
      if (initMeta.models.length) lastModels = mergeModelEntries(lastModels, initMeta.models)
      const advertised = Boolean(agentCapabilities.mcpCapabilities?.http)
      if (advertised !== m.capabilities.http_mcp && !m.mcp.ignoreAdvertisedCapability) {
        log.warn?.(`[acp] ${m.id}: manifest declares http_mcp=${m.capabilities.http_mcp}, agent advertises ${advertised}`)
      }
      return agentInfo
    } catch (err) {
      // A process that failed to start or initialize is not reusable; the next call starts over.
      if (client === c) client = null
      try { await c.dispose?.({ timeoutMs: m.timeouts.exitGraceMs }) } catch {}
      // Self-heal corrupted `~/.npm/_npx` cache entries (where npx sees a half-unpacked dir without `.bin/` and exits 127).
      const errMsg = String(err?.message || '') + ' ' + String(err?.stderr || '')
      if (!disposed && !retriedNpx && m.command === 'npx' && (/\bcode=127\b|command not found/i.test(errMsg))) {
        const cleanCache = join(tmpdir(), `ic-npx-cache-${m.id}`)
        try { mkdirSync(cleanCache, { recursive: true }) } catch {}
        log.warn?.(`[acp] ${m.id}: npx failed with code=127 (corrupted _npx cache suspected); retrying once with clean npm_config_cache`, { cleanCache })
        return spawnClient({ npm_config_cache: cleanCache, NPM_CONFIG_CACHE: cleanCache }, true)
      }
      failHealth(err, 'initialize')
      throw err
    }
  }

  async function start() {
    if (disposed || draining) throw new Error(`${m.id}: adapter disposed`)
    // Process launch precedes the initialize reply. All callers need the negotiated MCP capabilities.
    if (starting) return starting
    if (client && client.running !== false) return agentInfo
    if (client) onClientExit(generation, new Error('ACP process is not running'))
    starting = spawnClient().finally(() => { starting = null })
    return starting
  }

  // MCP entries go out as given, or the call fails; dropping one silently would run the engine without its tools.
  function mcpServersForAgent(list) {
    const servers = (Array.isArray(list) ? list : []).map((s, i) => normalizeMcpServer(s, i))
    const needsHttp = servers.some(s => s && (s.type === 'http' || s.type === 'sse'))
    if (!needsHttp) return servers
    if (m.mcp.transport !== 'http') {
      throw Object.assign(new Error(`${m.id}: manifest mcp.transport=${m.mcp.transport}; HTTP MCP entries need the stdio proxy, which is not implemented`), { code: 'HARNESS_MCP_UNSUPPORTED' })
    }
    if (!agentCapabilities?.mcpCapabilities?.http && !m.mcp.ignoreAdvertisedCapability) {
      throw Object.assign(new Error(`${m.id}: agent does not advertise mcpCapabilities.http and the manifest does not set mcp.ignoreAdvertisedCapability`), { code: 'HARNESS_MCP_UNSUPPORTED' })
    }
    return servers
  }

  const canResume = () => m.capabilities.resumeSession && agentCapabilities?.sessionCapabilities?.resume != null
  const canLoad = () => m.capabilities.loadSession && agentCapabilities?.loadSession === true

  const sessionBusy = err => /busy/i.test(`${err?.message} ${JSON.stringify(err?.data ?? '')}`)

  async function restoreRpc(method, params, retryBusy, deadline = Infinity) {
    const owner = client
    for (let attempt = 0; ; attempt++) {
      const remaining = deadline - Date.now()
      if (owner !== client) throw new Error('ACP client changed during session restore')
      if (remaining <= 0) throw new Error('Gateway stop confirmation deadline elapsed')
      try {
        return await requestRpc(method, params, { timeoutMs: Math.min(m.timeouts.loadMs, remaining) })
      } catch (err) {
        if (!retryBusy || attempt >= m.timeouts.reattachRetries || !sessionBusy(err)) throw err
        await sleep(Math.min(m.timeouts.reattachRetryMs, Math.max(0, deadline - Date.now())))
      }
    }
  }

  // G13: bring back a session whose process died: resume first, then load; any history either replays is muted. Both re-send mcpServers (docs/02 §1). null → caller opens a new session.
  async function reattach(kernelId, prev, sessionCwd, mcpServers) {
    // A turn that was running when the process died may live on in the agent's backend (Hermes: the host gateway
    // keeps it and answers resume with `session_busy`, evidence/k6/20261209-k6-1-g13). Cancel it first, so the
    // dead run cannot keep working next to the next one, then give the backend a moment to settle it.
    if (prev.prompting) {
      try { client.notify('session/cancel', { sessionId: prev.acpSessionId }) } catch {}
      log.info?.(`[acp] ${m.id}: cancelled the turn orphaned by the restart (session ${kernelId})`)
    }
    const attempts = []
    if (canResume()) attempts.push('session/resume')
    if (canLoad()) attempts.push('session/load')
    for (const method of attempts) {
      // load replays history by spec; Hermes' resume does too (evidence/k6/20261209-k6-1-g13/frames.jsonl:16-19).
      // None of it belongs to the run being started.
      muted.add(prev.acpSessionId)
      try {
        const params = { sessionId: prev.acpSessionId, cwd: sessionCwd, mcpServers }
        const result = await restoreRpc(method, params, prev.prompting)
        log.info?.(`[acp] ${m.id}: ${method} restored session ${kernelId} after process restart`)
        return { method, result: result || {} }
      } catch (err) {
        if (err?.code === 'ACP_TIMEOUT') {
          log.error?.(`[acp] ${m.id}: ${method} timed out after ${m.timeouts.loadMs} ms for ${kernelId}`, { error: String(err?.message || err) })
          await cleanupTimedOutClient(`${method} timed out`, prev.acpSessionId, { duringOpen: true })
          detached.set(kernelId, prev)
          throw err
        }
        if (gateway && prev.prompting && sessionBusy(err)) {
          detached.set(kernelId, prev)
          throw err
        }
        log.warn?.(`[acp] ${m.id}: ${method} failed for ${kernelId}; trying next`, { error: String(err?.message || err), data: err?.data ?? null })
      } finally {
        muted.delete(prev.acpSessionId)
      }
    }
    return null
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms))

  async function waitListed(kernelId, since) {
    const deadline = Date.now() + m.timeouts.mcpListedMs
    for (;;) {
      try { if (await mcpListed({ sessionId: kernelId, since })) return true } catch (err) { log.warn?.('[acp] mcpListed check failed', { error: String(err?.message || err) }) }
      if (Date.now() >= deadline) return false
      await sleep(50)
    }
  }

  // Prompts have their own cancellation lifecycle. Track every other RPC until its
  // reply, including model/mode changes which do not mark a session as prompting.
  async function requestRpc(method, params, options) {
    if (disposed || draining) throw new Error(`${m.id}: adapter disposed`)
    const rpc = client.request(method, params, options)
    pendingRpcs.add(rpc)
    try {
      const result = await rpc
      if (pendingRpcs.has(rpc)) activity++
      return result
    } catch (err) {
      // JSON-RPC errors are engine replies too. Local timeouts, write failures and exits are not.
      if (pendingRpcs.has(rpc) && Number.isInteger(err?.code)) activity++
      throw err
    } finally {
      pendingRpcs.delete(rpc)
      observeIdleStops()
    }
  }

  function clientBusy({ duringOpen = false, exceptTurn = null } = {}) {
    return opening > (duringOpen ? 1 : 0) || pendingRpcs.size > 0
      || [...prompts].some(turn => turn !== exceptTurn)
  }

  // Replace the process: every live session is detached (resumed on its next call), the exit of the old process
  // is ignored (generation moves on). Waits up to manifest `exitGraceMs` for clean self-exit before SIGTERM/SIGKILL.
  async function restartClient(reason) {
    const c = client
    if (!c) return
    notifyActiveCancellations()
    const gen = generation
    onClientExit(gen, new Error(reason), true)
    generation++
    let exited = false
    try { exited = (await c.dispose({ timeoutMs: m.timeouts.exitGraceMs })) !== false } catch {}
    finishProcessStops(gen, exited ? 'exited' : 'abandoned')
  }

  // Never leak a wedged agent process after ACP_TIMEOUT: if another session is prompting on this shared process,
  // cancel only the timed-out ACP session; otherwise dispose the wedged process using `exitGraceMs`.
  async function cleanupTimedOutClient(reason, acpSessionId = null, { duringOpen = false } = {}) {
    if (acpSessionId) abandonAcpSession(acpSessionId)
    if (clientBusy({ duringOpen }) || draining) return
    await restartClient(reason)
  }

  async function newSession(workdir, servers) {
    const since = Date.now()
    let result
    try {
      result = await requestRpc('session/new', { cwd: workdir, mcpServers: servers }, { timeoutMs: m.timeouts.sessionNewMs })
    } catch (err) {
      failHealth(err, 'session/new')
      if (err?.code === 'ACP_TIMEOUT') {
        log.error?.(`[acp] ${m.id}: session/new timed out after ${m.timeouts.sessionNewMs} ms`)
        await cleanupTimedOutClient('session/new timed out', null, { duringOpen: true })
      }
      throw err
    }
    const acpSessionId = String(result?.sessionId || '')
    if (!acpSessionId) throw new Error('ACP session/new returned no sessionId')
    setHealth('available', `session/new 成功（${[agentInfo?.name || m.id, agentInfo?.version].filter(Boolean).join(' ')}）`, 'session/new')
    return { acpSessionId, result, how: 'new', since }
  }

  // Second control plane for permissions (G14): the agent's session mode. Applied only when the agent offers it.
  async function applyMode(acpSessionId, result, notes) {
    if (!modeId) return
    const offered = result?.modes?.availableModes
    if (Array.isArray(offered) && !offered.some(md => md?.id === modeId)) {
      const ids = offered.map(md => md?.id).filter(Boolean).join(', ')
      log.warn?.(`[acp] ${m.id}: mode ${modeId} not offered (available: ${ids}); permission policy ${policy} still answers requests`)
      notes.push(`mode ${modeId} not offered by the agent (available: ${ids})`)
      return
    }
    try {
      await requestRpc('session/set_mode', { sessionId: acpSessionId, modeId }, { timeoutMs: m.timeouts.sessionNewMs })
      log.info?.(`[acp] ${m.id}: session mode set to ${modeId}`, { sessionId: acpSessionId })
      notes.push(`mode set: ${modeId}`)
    } catch (err) {
      log.warn?.(`[acp] ${m.id}: session/set_mode ${modeId} failed; permission policy ${policy} still answers requests`, { error: String(err?.message || err) })
      notes.push(`mode ${modeId} could not be set: ${String(err?.message || err).slice(0, 120)}`)
    }
  }

  function abandonAcpSession(acpSessionId) {
    earlyState.delete(acpSessionId)
    if (!acpSessionId || !client) return
    try { client.notify('session/cancel', { sessionId: acpSessionId }) } catch (err) {
      log.warn?.('[acp] abandon cancel failed', { sessionId: acpSessionId, error: String(err?.message || err) })
    }
  }

  // A normal cancel keeps the session reusable. Only retire irrevocably discarded IDs.
  async function retireAcpSession(id, probe = false, cancelled = false) {
    if (!id || !client || byAcpId.has(id)) return
    const owner = client
    if (!cancelled) abandonAcpSession(id)
    await releaseSession((method, params, options) => {
      if (client !== owner || byAcpId.has(id)) throw new Error('ACP session owner changed')
      return requestRpc(method, params, options)
    }, agentCapabilities?.sessionCapabilities, id, { probe, log })
  }

  function notifyActiveCancellations() {
    const ids = new Set([...prompts].map(turn => turn.entry.acpSessionId))
    for (const s of stops) if (s.gen === generation || s.exited) ids.add(s.acpId)
    for (const id of ids) abandonAcpSession(id)
  }

  async function createSession({ sessionId, cwd: sessionCwd, mcpServers = [], sessionRole = '', modelConfig = null }) {
    const kernelId = String(sessionId)
    // A locally abandoned turn can still be running at the gateway. Keep the same
    // kernel session serial through the observation window, without blocking others.
    if (stops.size && await waitForCancellation(kernelId) === 'abandoned') throw new Error('上一回合尚未确认停止')
    await start()
    const existing = sessions.get(kernelId)
    // K4 shape kept as-is (G9 freezes the code as it is): a reused session answers with the kernel id, a new one
    // with the ACP id. The runtime does not read either.
    if (existing) {
      if (sessionRole) existing.sessionRole = String(sessionRole)
      return {
        sessionId: kernelId,
        models: existing.models,
        currentModelId: existing.currentModelId,
        currentEffort: existing.currentEffort,
        contextWindow: existing.contextWindow,
      }
    }
    opening++
    try {
      const servers = mcpServersForAgent(mcpServers)
      const workdir = sessionCwd || cwd || process.cwd()
      const prev = detached.get(kernelId)
      const notes = []
      let opened = null
      if (prev) {
        detached.delete(kernelId)
        const back = await reattach(kernelId, prev, workdir, servers)
        if (back) opened = { acpSessionId: prev.acpSessionId, result: back.result, how: back.method, since: 0 }
        else await retireAcpSession(prev.acpSessionId)
      }
      if (!opened) opened = await newSession(workdir, servers)
      // Tool-list self-check. session/new must be followed by a fresh tools/list; after resume/load an earlier
      // listing counts, because Hermes' gateway keeps the session's MCP client across `hermes acp` restarts and
      // does not list again, yet the tools work (measured: resume → no tools/list, then tools/call succeeds).
      if (mcpListed && m.mcp.verifyListed && servers.length && !(await waitListed(kernelId, opened.how === 'new' ? opened.since : 0))) {
        // Closing a new attempt can yield to another run. Check shared-client activity afterwards.
        if (opened.how === 'new') await retireAcpSession(opened.acpSessionId)
        const busy = clientBusy({ duringOpen: true })
        log.warn?.(`[acp] ${m.id}: agent listed no MCP tools for session ${kernelId} within ${m.timeouts.mcpListedMs} ms after ${opened.how}; ${busy ? 'other runs active, retrying in the same process' : 'restarting the agent'} and opening it again`)
        const failNotListed = () => {
          log.error?.(`[acp] ${m.id}: agent still listed no MCP tools for session ${kernelId}; refusing to run it without tools`)
          throw Object.assign(new Error(`${m.id}: the agent did not fetch tools/list from the session's MCP server (twice, ${m.timeouts.mcpListedMs} ms each); refusing to run without tools`), { code: 'HARNESS_MCP_NOT_LISTED' })
        }
        if (!busy) {
          await restartClient('MCP tools not listed')
          await start()
          let restored = false
          if (prev) {
            const back = await reattach(kernelId, { ...prev, prompting: false }, workdir, servers)
            if (back && await waitListed(kernelId, 0)) {
              opened = { acpSessionId: prev.acpSessionId, result: back.result, how: back.method, since: 0 }
              notes.push('MCP tools were not listed; agent restarted and session restored')
              restored = true
            } else {
              await retireAcpSession(prev.acpSessionId)
            }
          }
          if (!restored) {
            opened = await newSession(workdir, servers)
            if (!(await waitListed(kernelId, opened.since))) {
              await retireAcpSession(opened.acpSessionId)
              failNotListed()
            }
            notes.push(prev
              ? 'MCP tools were not listed; agent restarted, session could not be restored, started a new one'
              : 'MCP tools were not listed; agent restarted and session reopened')
          }
        } else {
          if (opened.how !== 'new') await retireAcpSession(opened.acpSessionId)
          opened = await newSession(workdir, servers)
          if (!(await waitListed(kernelId, opened.since))) {
            await retireAcpSession(opened.acpSessionId)
            failNotListed()
          }
          notes.push(prev
            ? 'MCP tools were not listed; reopened a new session in the same process (previous context lost)'
            : 'MCP tools were not listed; session reopened in the same process')
        }
      }
      const { acpSessionId, result } = opened
      const ownerClient = client
      await applyMode(acpSessionId, result, notes)
      if (!ownerClient || client !== ownerClient) {
        throw Object.assign(new Error(`${m.id}: ACP process exited while opening session ${kernelId}`), { code: 'ACP_EXIT' })
      }
      const modelMeta = extractSessionModelMeta(result, m.engine)
      const models = mergeModelEntries(lastModels, modelMeta.models)
      if (models.length) lastModels = models
      const early = earlyState.get(acpSessionId)
      earlyState.delete(acpSessionId)
      const entry = {
        cwd: sessionCwd || cwd,
        models,
        currentModelId: modelMeta.currentModelId,
        currentEffort: modelMeta.currentEffort,
        contextWindow: resolveModelContextWindow(models.length ? models : lastModels, modelMeta.currentModelId),
        configOptions: modelMeta.configOptions,
        availableCommands: new Set(early?.commands || []),
        mcpServers: servers,
        sessionRole: String(sessionRole || prev?.sessionRole || 'chief'),
        toolCalls: new Map(), // Only this live ACP session owns its pending permission data.
        acpSessionId,
      }
      if (early?.configOptions) applyConfigOptions(entry, early.configOptions)
      if (m.engine === 'dsh' && opened.how === 'new' && !modelConfig?.model && !modelConfig?.provider) {
        const opt = entry.configOptions.find(o => o?.id === 'model' || o?.category === 'model')
        const value = dshAccountDefault(opt, hasDshApiKey)
        if (value) {
          try {
            const res = await requestRpc('session/set_config_option', {
              sessionId: acpSessionId, configId: opt.id, value,
            }, { timeoutMs: m.timeouts.sessionNewMs })
            if (Array.isArray(res?.configOptions)) applyConfigOptions(entry, res.configOptions)
            if (entry.currentModelId !== value) throw new Error('ModelRejected: dsh 未确认账号线路，请手动选择模型')
            notes.push('dsh 已选择本机登录的 DeepSeek 账号')
          } catch (err) {
            if (client === ownerClient) await retireAcpSession(acpSessionId)
            throw err
          }
        }
      }
      const currentContextWindow = entry.contextWindow
      sessions.set(kernelId, entry)
      activity++
      byAcpId.set(acpSessionId, kernelId)
      if (prev) {
        emitFor(acpSessionId, { type: 'status', phase: 'working', message: acpSessionId === prev.acpSessionId ? 'harness restarted; session restored' : 'harness restarted; previous session could not be restored, started a new one' })
      }
      for (const message of notes) emitFor(acpSessionId, { type: 'status', phase: 'working', message })
      return {
        sessionId: acpSessionId,
        models,
        currentModelId: entry.currentModelId,
        currentEffort: entry.currentEffort,
        contextWindow: currentContextWindow,
      }
    } catch (err) {
      // #58: a session that could not be opened (MCP refused, tools never listed, auth, exit) is what the user must
      // see in get-state.harnesses, not the earlier session/new success of a half-opened attempt.
      failHealth(err, 'session/new')
      throw err
    } finally {
      opening--
      observeIdleStops()
    }
  }

  async function ensureLiveSessionEntry(sessionId) {
    await start()
    const kernelId = String(sessionId)
    let entry = sessions.get(kernelId)
    if (!entry) {
      const det = detached.get(kernelId)
      if (!det) throw new Error(`ACP session not created: ${sessionId}`)
      await createSession({ sessionId: kernelId, cwd: det.cwd, mcpServers: det.mcpServers || [], sessionRole: det.sessionRole || 'chief' })
      entry = sessions.get(kernelId)
      if (!entry) throw new Error(`ACP session not created: ${sessionId}`)
    }
    return entry
  }

  function cancellationGuard(sessionId) {
    const id = String(sessionId)
    if (!epochs.has(id)) epochs.set(id, Symbol())
    const epoch = epochs.get(id)
    return entry => draining || disposed || epochs.get(id) !== epoch || sessions.get(id) !== entry || sessionStops(id).length > 0
  }

  async function finishStop(stop, outcome) {
    if (!stop || !stops.has(stop) || stop.cleaning) return
    if (outcome === 'abandoned') return stop.settled.resolve(outcome)
    clearTimeout(stop.observer)
    // Claim the old wire ID before calling the transport. Duplicate replies and
    // client exits must not complete this stop while retirement is still pending.
    if (outcome === 'replied' && stop.gen === generation && (stop.expired || stop.discarded)) {
      stop.cleaning = true
      try {
        await retireAcpSession(stop.acpId, stop.deleteProbe, true)
      } catch (err) {
        log.warn?.('[acp] stop cleanup failed', { code: err?.code })
      }
    }
    stops.delete(stop)
    stop.settled.resolve(outcome)
    stop.confirmed.resolve(outcome)
  }

  function finishProcessStops(gen, outcome) {
    for (const stop of stops) {
      if (stop.gen !== gen || stop.exited || stop.cleaning) continue
      if (gateway && outcome === 'exited') {
        stop.exited = true
        verifyGatewayStop(stop)
      } else finishStop(stop, outcome)
    }
  }

  // G13: Hermes owns the turn in the gateway. Only a successful resume of this exact
  // session proves it is no longer busy. Never fall through to load or session/new.
  function verifyGatewayStop(stop) {
    if (stop.probe) return stop.probe
    const { entry, kernelId, acpId } = stop
    const budget = Math.min(10000, Math.max(1000, m.timeouts.cancelMs))
    const deadline = Date.now() + budget
    let timer, owner
    opening++
    // Defer until onClientExit has detached the old generation. Repeated stop attempts
    // can retry a failed probe without ever releasing the original confirmation.
    const probe = Promise.resolve().then(async () => {
      if (draining || disposed) return 'abandoned'
      await start()
      if (draining || disposed || !stops.has(stop) || stop.probe !== confirmation) return 'abandoned'
      owner = client
      abandonAcpSession(acpId)
      if (!canResume()) return 'abandoned'
      muted.add(acpId)
      await restoreRpc('session/resume', {
        sessionId: acpId, cwd: entry.cwd || cwd || process.cwd(), mcpServers: entry.mcpServers,
      }, true, deadline)
      return 'verified'
    })
    // One budget covers reconnect, busy retries and the reply. Only the winner may
    // restore ownership, even if a transport delivers its response after the deadline.
    const timeout = new Promise(resolve => { timer = setTimeout(() => resolve('abandoned'), budget) })
    const confirmation = Promise.race([probe, timeout]).catch(err => {
      log.warn?.('[acp] gateway stop unconfirmed', { sessionId: kernelId, error: String(err?.message || err) })
      return 'abandoned'
    }).then(outcome => {
      clearTimeout(timer)
      opening--
      observeIdleStops()
      if (owner === client) muted.delete(acpId)
      stop.probe = null
      if (owner !== client || disposed || !stops.has(stop)) outcome = 'abandoned'
      if (outcome === 'verified') {
        detached.delete(kernelId)
        if (!stop.discarded) {
          sessions.set(kernelId, entry)
          byAcpId.set(acpId, kernelId)
        }
      }
      finishStop(stop, outcome)
      return outcome
    })
    stop.probe = confirmation
    return confirmation
  }

  function sessionStops(sessionId) {
    return [...stops].filter(s => s.kernelId === String(sessionId))
  }

  async function waitForCancellation(sessionId) {
    const outcomes = await Promise.all(sessionStops(sessionId).map(s => {
      // The second grace may already have resolved settled as abandoned.
      if (s.cleaning) return s.confirmed.promise
      return s.exited ? verifyGatewayStop(s) : s.settled.promise
    }))
    if (outcomes.includes('abandoned')) return 'abandoned'
    if (outcomes.includes('verified')) return 'verified'
    return outcomes.includes('exited') ? 'exited' : 'replied'
  }

  function releasePrompt(turn, outcome) {
    if (!prompts.delete(turn)) {
      // A transport without abandonPrompt can still settle its original promise later.
      if (outcome === 'replied') finishStop(turn.stop, outcome)
      return
    }
    clearTimeout(turn.timer)
    if (outcome === 'replied') activity++
    if (outcome !== 'exiting') finishStop(turn.stop, outcome)
    if (outcome !== 'exiting') observeIdleStops()
  }

  // Keep watching the wire after the caller has stopped waiting. A late reply cancels the
  // second timer and must never be delivered to a replacement session.
  async function requestPrompt(entry, text, opts) {
    if (disposed || draining) throw new Error(`${m.id}: adapter disposed`)
    const request = Promise.resolve(client.request('session/prompt', {
      sessionId: entry.acpSessionId, prompt: [{ type: 'text', text: String(text) }],
    }, opts))
    const abort = Promise.withResolvers()
    const turn = { entry, kernelId: byAcpId.get(entry.acpSessionId), request, reject: abort.reject, timer: null }
    prompts.add(turn)
    request.then(
      () => releasePrompt(turn, 'replied'),
      err => releasePrompt(turn, Number.isInteger(err?.code) ? 'replied' : 'abandoned'),
    )
    entry.prompting = (entry.prompting || 0) + 1
    try {
      return await Promise.race([request, abort.promise])
    } finally {
      entry.prompting--
      if (!entry.prompting) entry.toolCalls.clear()
    }
  }

  function expirePrompt(turn) {
    const { entry, kernelId } = turn
    if (turn.stop) turn.stop.expired = true
    if (sessions.get(kernelId) === entry) {
      sessions.delete(kernelId)
      byAcpId.delete(entry.acpSessionId)
    }
    turn.reject(new Error('cancelled by user (ACP cancel grace expired)'))
  }

  // An abandoned prompt can outlive another session's RPC. Start a fresh quiet
  // window once the shared client is idle, and recheck activity before recycling it.
  function observeIdleStops(retry = null) {
    if (!stops.size || draining || disposed || !client || clientBusy()) return
    for (const stop of stops) {
      if (!stop.graceMs || stop.gen !== generation || stop.exited || stop.cleaning) continue
      if (stop.observer && stop !== retry) continue
      clearTimeout(stop.observer)
      const observed = activity
      stop.observer = setTimeout(() => {
        stop.observer = null
        if (!stops.has(stop) || draining || disposed || stop.gen !== generation || clientBusy()) return
        if (activity !== observed) return observeIdleStops()
        void restartClient('abandoned session/cancel unresponsive')
      }, stop.graceMs)
      stop.observer.unref?.()
    }
  }

  function trackStop(kernelId, entry) {
    const stop = { kernelId, acpId: entry.acpSessionId, entry, gen: generation, settled: Promise.withResolvers(), confirmed: Promise.withResolvers() }
    stops.add(stop)
    return stop
  }

  function armCancel(turn, graceMs) {
    if (turn.stop || draining) return
    client?.disarmPromptTimeout?.(turn.request)
    const { entry } = turn
    const id = entry.acpSessionId
    const stop = turn.stop = trackStop(turn.kernelId, entry)
    turn.timer = setTimeout(() => {
      expirePrompt(turn)
      // Only a second full grace with no response or other activity suggests a wedged
      // process. Never cut another turn or a session/new or resume in progress.
      const observed = activity
      turn.timer = setTimeout(() => {
        if (draining || !prompts.has(turn)) return
        if (activity === observed && !clientBusy({ exceptTurn: turn })) {
          void restartClient('session/cancel unresponsive')
          return
        }
        stop.graceMs = graceMs
        releasePrompt(turn, 'abandoned')
        abandonAcpSession(id)
        client?.abandonPrompt?.(id, () => {
          if (generation === stop.gen) activity++
          finishStop(stop, 'replied')
        })
      }, graceMs)
    }, graceMs)
  }

  function cancelActivePrompts() {
    if (draining) return draining
    // One shared deadline per adapter, even if a caller previously used a longer
    // grace or a locally abandoned prompt is still awaiting its wire response.
    const deadline = Promise.withResolvers()
    for (const stop of stops) clearTimeout(stop.observer)
    // A gateway turn needs an identity even when shutdown was its first cancel.
    if (gateway) for (const turn of prompts) turn.stop ??= trackStop(turn.kernelId, turn.entry)
    const timer = setTimeout(() => {
      for (const turn of prompts) {
        expirePrompt(turn)
        releasePrompt(turn, 'abandoned')
        client?.abandonPrompt?.(turn.entry.acpSessionId)
      }
      deadline.resolve()
    }, m.timeouts.cancelMs)
    const replies = Promise.allSettled([
      ...[...prompts].map(turn => turn.request),
      ...[...stops].map(stop => stop.confirmed.promise),
    ])
    draining = Promise.race([replies, deadline.promise]).then(() => clearTimeout(timer))
    for (const turn of prompts) {
      clearTimeout(turn.timer)
      client?.disarmPromptTimeout?.(turn.request)
    }
    notifyActiveCancellations()
    return draining
  }

  async function runInternalSlashPrompt(entry, text) {
    const cap = { text: [], configUpdated: false, currentModelId: '', currentEffort: '' }
    internalCaptures.set(entry.acpSessionId, cap)
    try {
      const result = await requestPrompt(entry, text, { timeoutMs: m.timeouts.sessionNewMs })
      if (result?.stopReason === 'cancelled') {
        throw Object.assign(new Error('ACP model selection cancelled'), { stopReason: result.stopReason })
      }
      return {
        replyText: cap.text.join('').trim(),
        configUpdated: cap.configUpdated,
        currentModelId: cap.currentModelId,
        currentEffort: cap.currentEffort,
      }
    } finally {
      if (internalCaptures.get(entry.acpSessionId) === cap) {
        internalCaptures.delete(entry.acpSessionId)
      }
    }
  }

  function resolveConfigOptionModelValue(modelOpt, rawModel, target) {
    const flat = flattenAcpConfigOptions(modelOpt?.options)
    const exact = flat.find(o => o.value === rawModel || o.value === target.displayId)
    if (exact) return exact.value
    const lowerRaw = String(rawModel || '').toLowerCase()
    const lowerModel = String(target.model || '').toLowerCase()
    const ciExact = flat.find(o => o.value.toLowerCase() === lowerRaw || o.value.toLowerCase() === lowerModel)
    if (ciExact) return ciExact.value
    // Strip trailing bracketed effort/context suffix (e.g. codex-acp `gpt-6.2-sol[low]` -> `gpt-6.2-sol`).
    const strippedModel = String(target.model || '').replace(/\[[^\]]+\]$/, '').trim()
    if (strippedModel && strippedModel !== target.model) {
      const strippedHit = flat.find(o => o.value === strippedModel || o.value.toLowerCase() === strippedModel.toLowerCase())
      if (strippedHit) return strippedHit.value
    }
    for (const o of flat) {
      if (o.value.startsWith('[') && o.value.endsWith(']')) {
        try {
          const tuple = JSON.parse(o.value)
          if (Array.isArray(tuple) && tuple.length >= 2) {
            const prov = String(tuple[0] || '').trim()
            const mod = String(tuple[tuple.length - 1] || '').trim()
            if (target.provider && prov === target.provider && mod === target.model) return o.value
            if (!target.provider && mod === target.model) return o.value
          }
        } catch {}
      }
      if (modelMatchesTarget(o.value, target)) return o.value
    }
    const byName = flat.filter(o => o.name && o.name.toLowerCase() === lowerModel)
    if (byName.length === 1) return byName[0].value
    // Family alias resolution (e.g. claude-acp returns option values `default`/`opus`/`fable`/`sonnet`/`haiku`
    // while claude CLI init discovery returns full model IDs like `claude-sonnet-5-5[1M]`).
    const wants1m = /\[1m\]|\b1m\b/i.test(lowerRaw)
    for (const family of ['opus', 'sonnet', 'haiku', 'fable']) {
      if (!lowerModel.includes(family)) continue
      const familyHits = flat.filter(o => {
        const v = o.value.toLowerCase()
        const n = String(o.name || '').toLowerCase()
        return v === family || v.includes(family) || n.includes(family)
      })
      if (familyHits.length === 1) return familyHits[0].value
      if (familyHits.length > 1) {
        const with1m = familyHits.find(o => /\[1m\]|\b1m\b/i.test(`${o.value} ${o.name || ''}`))
        const without1m = familyHits.find(o => !/\[1m\]|\b1m\b/i.test(`${o.value} ${o.name || ''}`))
        if (wants1m && with1m) return with1m.value
        if (!wants1m && without1m) return without1m.value
        return familyHits[0].value
      }
    }
    return rawModel || target.displayId
  }

  async function setModel(sessionId, { provider = '', model = '', effort = '' } = {}) {
    const guard = cancellationGuard(sessionId)
    const entry = await ensureLiveSessionEntry(sessionId)
    // One change may span multiple RPCs. A normal reply racing cancel must not start the next one.
    const cancelled = () => guard(entry)
    const stopped = { ok: false, rejected: true, reason: 'ACP model selection cancelled' }
    if (cancelled()) return stopped
    const requested = String(model || '').trim()
    const modelOpt = entry.configOptions.find(o => o?.id === 'model' || o?.category === 'model')
    const variant = splitAcpVariant(m.engine, requested, flattenAcpConfigOptions(modelOpt?.options), entry.models)
    const rawModel = variant?.model || requested
    const cleanProvider = rawModel.startsWith('[') ? '' : provider
    const target = normalizeModelTarget({ provider: cleanProvider, model: rawModel })
    const reqEffort = String(effort || '').trim() || variant?.effort || ''
    // Restrict slash `/model` strictly to Hermes ACP. Non-Hermes ACP engines (claude-acp, codex-acp, dsh-acp,
    // devin-acp) MUST use standard ACP `session/set_config_option` (or `session/set_model`), never `/model` chat!
    const useHermesSlashModel = Boolean(m.engine === 'hermes' || m.id === 'hermes-acp')

    let modelResult = {
      ok: true,
      skipped: true,
      unsupported: false,
      rejected: false,
      reason: '',
      currentModelId: entry.currentModelId || '',
    }

    if (target.model) {
      if (!useHermesSlashModel && modelOpt) {
        const chosenValue = resolveConfigOptionModelValue(modelOpt, rawModel, target)
        try {
          const cfgRes = await requestRpc(
            'session/set_config_option',
            { sessionId: entry.acpSessionId, configId: modelOpt.id, value: chosenValue },
            { timeoutMs: m.timeouts.sessionNewMs },
          )
          if (Array.isArray(cfgRes?.configOptions)) {
            applyConfigOptions(entry, cfgRes.configOptions)
          } else {
            entry.currentModelId = chosenValue
          }
          const readbackId = entry.currentModelId || ''
          const readbackMatches = !readbackId
            || readbackId === chosenValue
            || readbackId.toLowerCase() === chosenValue.toLowerCase()
            || modelMatchesTarget(readbackId, target)
          if (!readbackMatches) {
            modelResult = {
              ok: false,
              skipped: false,
              unsupported: false,
              rejected: true,
              reason: `模型切换回读不一致：期望 ${chosenValue}，实际 ${readbackId}`,
              currentModelId: readbackId,
            }
          } else {
            modelResult = {
              ok: true,
              skipped: false,
              unsupported: false,
              rejected: false,
              reason: '',
              currentModelId: readbackId || chosenValue,
            }
          }
        } catch (err) {
          if (err?.code === 'ACP_TIMEOUT') {
            await cleanupTimedOutClient('setModel timed out', entry.acpSessionId)
          }
          const detail = err?.data?.details || err?.data?.message || err?.message || String(err)
          const isUnsupported = err?.code === -32601 || /(?:unknown|unsupported) method|method not found|set_config_option.*unsupported|unsupported (?:operation|request|config(?:uration)?(?: option)?)/i.test(String(err?.message || ''))
          // Fallback to legacy ACP `session/set_model` when `set_config_option` is unsupported.
          if (isUnsupported) {
            if (cancelled()) return stopped
            try {
              await requestRpc(
                'session/set_model',
                { sessionId: entry.acpSessionId, modelId: chosenValue },
                { timeoutMs: m.timeouts.sessionNewMs },
              )
              entry.currentModelId = chosenValue
              modelResult = {
                ok: true,
                skipped: false,
                unsupported: false,
                rejected: false,
                reason: '',
                currentModelId: chosenValue,
              }
            } catch (setModelErr) {
              const smUnsupported = setModelErr?.code === -32601 || /(?:unknown|unsupported) method|method not found/i.test(String(setModelErr?.message || ''))
              modelResult = {
                ok: false,
                skipped: false,
                unsupported: smUnsupported,
                rejected: !smUnsupported,
                reason: smUnsupported
                  ? `${m.id} 不支持运行时 model 配置项切换`
                  : `ModelRejected: ${String(setModelErr?.data?.details || setModelErr?.message || setModelErr).slice(0, 240)}`,
                currentModelId: entry.currentModelId || '',
              }
            }
          } else {
            modelResult = {
              ok: false,
              skipped: false,
              unsupported: false,
              rejected: true,
              reason: `ModelRejected: ${String(detail).slice(0, 240)}`,
              currentModelId: entry.currentModelId || '',
            }
          }
        }
      } else if (!useHermesSlashModel) {
        // No model configOption exposed — try ACP `session/set_model` before honestly reporting unsupported.
        const chosenValue = rawModel || target.displayId
        try {
          await requestRpc(
            'session/set_model',
            { sessionId: entry.acpSessionId, modelId: chosenValue },
            { timeoutMs: m.timeouts.sessionNewMs },
          )
          entry.currentModelId = chosenValue
          modelResult = {
            ok: true,
            skipped: false,
            unsupported: false,
            rejected: false,
            reason: '',
            currentModelId: chosenValue,
          }
        } catch (err) {
          const isUnsupported = err?.code === -32601 || /(?:unknown|unsupported) method|method not found/i.test(String(err?.message || ''))
          modelResult = {
            ok: false,
            skipped: false,
            unsupported: isUnsupported,
            rejected: !isUnsupported,
            reason: isUnsupported
              ? `${m.id} 不支持运行时模型切换`
              : `ModelRejected: ${String(err?.data?.details || err?.message || err).slice(0, 240)}`,
            currentModelId: entry.currentModelId || '',
          }
        }
      } else {
        const cmd = target.provider
          ? `/model ${target.model} --provider ${target.provider}`
          : `/model ${target.model}`
        try {
          const first = await runInternalSlashPrompt(entry, cmd)
          if (cancelled()) return stopped
          const parsedFirst = parseModelReplyText(first.replyText)
          let readbackId = first.configUpdated && first.currentModelId ? first.currentModelId : ''

          // Read back live model state when config_option_update did not deliver currentModelId.
          if (!readbackId && !parsedFirst.rejected) {
            try {
              const check = await runInternalSlashPrompt(entry, '/model')
              if (check.configUpdated && check.currentModelId) {
                readbackId = check.currentModelId
              } else {
                const parsedCheck = parseModelReplyText(check.replyText)
                readbackId = parsedCheck.combined || parsedFirst.combined || entry.currentModelId || ''
              }
            } catch (err) {
              if (err?.stopReason === 'cancelled' || cancelled()) throw err
              readbackId = parsedFirst.combined || entry.currentModelId || ''
            }
          }

          if (parsedFirst.rejected) {
            modelResult = {
              ok: false,
              skipped: false,
              unsupported: false,
              rejected: true,
              reason: `ModelRejected: ${first.replyText.slice(0, 240) || target.displayId}`,
              currentModelId: readbackId || entry.currentModelId || '',
            }
          } else if (!modelMatchesTarget(readbackId, target)) {
            modelResult = {
              ok: false,
              skipped: false,
              unsupported: false,
              rejected: true,
              reason: `模型切换回读不一致：期望 ${target.displayId}，实际 ${readbackId || '未知'}`,
              currentModelId: readbackId || entry.currentModelId || '',
            }
          } else {
            entry.currentModelId = readbackId
            modelResult = {
              ok: true,
              skipped: false,
              unsupported: false,
              rejected: false,
              reason: '',
              currentModelId: readbackId,
            }
          }
        } catch (err) {
          if (err?.code === 'ACP_TIMEOUT') {
            await cleanupTimedOutClient('setModel timed out', entry.acpSessionId)
          }
          const detail = err?.data?.details || err?.data?.message || err?.message || String(err)
          modelResult = {
            ok: false,
            skipped: false,
            unsupported: false,
            rejected: true,
            reason: `ModelRejected: ${String(detail).slice(0, 240)}`,
            currentModelId: entry.currentModelId || '',
          }
        }
      }
    }

    let effortResult = {
      ok: true,
      skipped: true,
      unsupported: false,
      reason: '',
      value: entry.currentEffort || '',
    }

    if (reqEffort && !modelResult.rejected) {
      if (cancelled()) return stopped
      const effortOpt = (entry.configOptions || []).find(
        o => o && (o.id === 'reasoning_effort' || o.category === 'thought_level'),
      )
      if (!effortOpt) {
        effortResult = {
          ok: false,
          skipped: false,
          unsupported: true,
          reason: effortFailure(reqEffort, `${m.id} 未提供 reasoning_effort 控制面`),
          value: entry.currentEffort || '',
        }
      } else {
        try {
          const cfgRes = await requestRpc(
            'session/set_config_option',
            { sessionId: entry.acpSessionId, configId: effortOpt.id, value: reqEffort },
            { timeoutMs: m.timeouts.sessionNewMs },
          )
          if (Array.isArray(cfgRes?.configOptions)) {
            entry.configOptions = cfgRes.configOptions
            const mOpt = cfgRes.configOptions.find(o => o && (o.id === 'model' || o.category === 'model'))
            const eOpt = cfgRes.configOptions.find(o => o && (o.id === effortOpt.id || o.category === 'thought_level'))
            if (mOpt?.currentValue) entry.currentModelId = String(mOpt.currentValue)
            if (eOpt?.currentValue !== undefined) entry.currentEffort = String(eOpt.currentValue || '')
          } else {
            entry.currentEffort = reqEffort
          }
          if (entry.currentEffort && entry.currentEffort !== reqEffort) {
            effortResult = {
              ok: false,
              skipped: false,
              unsupported: false,
              reason: effortFailure(reqEffort, `回读为 ${formatEffortLabel(entry.currentEffort)}`),
              value: entry.currentEffort,
            }
          } else {
            effortResult = {
              ok: true,
              skipped: false,
              unsupported: false,
              reason: '',
              value: entry.currentEffort || reqEffort,
            }
          }
        } catch (err) {
          if (err?.code === 'ACP_TIMEOUT') {
            await cleanupTimedOutClient('setConfigOption timed out', entry.acpSessionId)
          }
          const isUnsupported = err?.code === -32601 || /unknown method|method not found|unsupported/i.test(String(err?.message || ''))
          effortResult = {
            ok: false,
            skipped: false,
            unsupported: isUnsupported,
            reason: isUnsupported
              ? effortFailure(reqEffort, `${m.id} 不支持 reasoning_effort 配置项`)
              : effortFailure(reqEffort, `reasoning_effort 设置失败：${String(err?.data?.details || err?.message || err).slice(0, 200)}`),
            value: entry.currentEffort || '',
          }
        }
      }
    }

    if (!modelResult.rejected && cancelled()) return stopped
    const currentModelId = entry.currentModelId || modelResult.currentModelId || ''
    const currentEffort = entry.currentEffort || effortResult.value || ''
    const modelPool = entry.models?.length ? entry.models : lastModels
    const contextWindow = resolveModelContextWindow(modelPool, currentModelId)
    entry.contextWindow = contextWindow

    if (target.model && modelResult.rejected) {
      return { ok: false, unsupported: false, rejected: true, reason: modelResult.reason, currentModelId, currentEffort, contextWindow, model: modelResult, effort: effortResult }
    }
    if (target.model && modelResult.unsupported) {
      return { ok: false, unsupported: true, rejected: false, reason: modelResult.reason, currentModelId, currentEffort, contextWindow, model: modelResult, effort: effortResult }
    }
    if (!target.model && reqEffort && effortResult.unsupported) {
      return { ok: false, unsupported: true, rejected: false, reason: effortResult.reason, currentModelId, currentEffort, contextWindow, model: modelResult, effort: effortResult }
    }
    return {
      ok: true,
      unsupported: false,
      rejected: false,
      reason: effortResult.unsupported || !effortResult.ok ? effortResult.reason : '',
      currentModelId,
      currentEffort,
      contextWindow,
      model: modelResult,
      effort: effortResult,
    }
  }

  return {
    id: m.id,
    manifest: m,
    get permission() { return policy },
    get mode() { return modeId },
    get agentInfo() { return agentInfo },
    get agentCapabilities() { return agentCapabilities },
    get models() { return lastModels },
    get isolation() { return isolation },
    get pid() { return client?.pid ?? null },
    /** #58: `{ state, reason, stage, at }` measured by this process (unknown | available | needs-auth | not-installed | error). */
    health: () => ({ ...health }),

    onUpdate(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },

    start,

    async detect() {
      if (agentInfo && client && client.running !== false) return { installed: true, version: String(agentInfo.version || '') }
      try {
        await start()
        return { installed: true, version: String(agentInfo?.version || '') }
      } catch (err) {
        log.warn?.('[acp] detect failed', { error: String(err?.message || err) })
        return { installed: false, version: '' }
      }
    },

    /** Create (or reuse) the ACP session for a kernel session. mcpServers must be supplied every time. */
    createSession,

    setModel,

    hasSession(sessionId) {
      return sessions.has(String(sessionId))
    },

    getSessionLastActivity(sessionId) {
      return Number(sessions.get(String(sessionId))?.lastUpdateAt || 0)
    },

    getSessionModel(sessionId) {
      const entry = sessions.get(String(sessionId))
      if (!entry) return null
      const modelPool = entry.models?.length ? entry.models : lastModels
      const contextWindow = parseContextWindow(entry.contextWindow) ?? resolveModelContextWindow(modelPool, entry.currentModelId)
      return {
        currentModelId: entry.currentModelId || '',
        currentEffort: entry.currentEffort || '',
        models: entry.models || [],
        contextWindow,
      }
    },

    async compact(sessionId, { instruction = '' } = {}) {
      const cancelled = cancellationGuard(sessionId)
      const entry = await ensureLiveSessionEntry(sessionId)
      if (cancelled(entry)) return { command: '', stopReason: 'cancelled', usage: null }
      // ACP v1 has no standalone session/compact RPC; compaction is triggered via slash command on session/prompt
      // (claude-acp & codex-acp advertise `compact`; hermes-acp advertises `compress`). It is a full-context model
      // summarization turn, bounded by manifest `timeouts.compactMs`.
      const advertised = entry.availableCommands?.has('compact') || entry.availableCommands?.has('compress')
      // #58: a harness whose manifest says compaction=false and whose session advertised neither command gets no
      // slash command: dsh 0.2.2-rc.5 answers "/compact" as plain chat ("Context compacted") while context used grows
      // (evidence/k58/kernel-probe/dsh-acp.json), which would be a faked compaction.
      if (m.matrix.compaction === false && !advertised) {
        return { command: '', stopReason: '', usage: null, unsupported: true, reason: `${m.id}: manifest capabilities.compaction=false and the session advertised no compact/compress command` }
      }
      const cmd = entry.availableCommands?.has('compact')
        ? '/compact'
        : (entry.availableCommands?.has('compress') || m.engine === 'hermes' || m.id === 'hermes-acp'
            ? '/compress'
            : '/compact')
      const extra = String(instruction || '').trim()
      const body = extra ? `${cmd} ${extra}` : cmd
      let result
      try {
        result = await requestPrompt(entry, body, { timeoutMs: m.timeouts.compactMs })
      } catch (err) {
        if (err?.code === 'ACP_TIMEOUT') {
          log.error?.(`[acp] ${m.id}: compact (${cmd}) timed out after ${m.timeouts.compactMs} ms for session ${sessionId}`)
          await cleanupTimedOutClient('compact timed out', entry.acpSessionId)
        }
        throw err
      }
      return {
        command: cmd,
        stopReason: String(result?.stopReason || 'end_turn'),
        usage: m.capabilities.usage ? result?.usage || null : null,
      }
    },

    async prompt(sessionId, text) {
      const cancelled = cancellationGuard(sessionId)
      const entry = await ensureLiveSessionEntry(sessionId)
      if (cancelled(entry)) return { stopReason: 'cancelled', usage: null }
      const body = String(text)
      // Normal turns have no timeout: ended by result or session/cancel (120 s budget is per MCP RPC, not per turn).
      // Explicit /compact or /compress slash commands run a full-context summarization turn bounded by `compactMs`.
      const isCompact = /^\/(?:compact|compress)(?:\s|$)/i.test(body.trim())
      const reqOpts = isCompact ? { timeoutMs: m.timeouts.compactMs } : undefined
      const turnTail = newTurnTail()
      entry.turnTail = turnTail
      let result
      try {
        result = await requestPrompt(entry, body, reqOpts)
        // codex-acp can end the turn normally after the provider rejects the selected model.
        // Only recognize the complete provider diagnostic, never a passage in a worker report.
        if (m.id === 'codex-acp' && !isCompact && !turnTail.usedTool && (!result?.stopReason || result.stopReason === 'end_turn')
          && isCodexModelRejection(turnTail.text)) {
          throw new Error('ModelRejected: 当前 ChatGPT 账号不支持所选 Codex 模型，请切换为账号可用的模型')
        }
      } catch (err) {
        // #91: a JSON-RPC error whose own text says nothing (hermes acp: INTERNAL_ERROR "Internal error" /
        // data.details "admitted_turn_failed") gets the turn's closing agent message attached, unchanged.
        attachTurnTail(err, turnTail)
        if (classifyHarnessAvailability(err).state === 'needs-auth') {
          // Selecting the API provider must not disable a separately signed-in account.
          const modelOpt = entry.configOptions.find(o => o?.id === 'model' || o?.category === 'model')
          if (m.engine === 'dsh' && dshAccountDefault(modelOpt, false) && entry.currentModelId === modelOpt.currentValue) {
            setHealth('unknown', 'DeepSeek API 线路需要授权，可在供应商中选择 DeepSeek 账号', 'session/prompt')
            err.message = `DeepSeek API 线路需要授权，可切换至 DeepSeek 账号。${err.message}`
          } else failHealth(err, 'session/prompt')
        }
        if (isCompact && err?.code === 'ACP_TIMEOUT') {
          log.error?.(`[acp] ${m.id}: compact prompt timed out after ${m.timeouts.compactMs} ms for session ${sessionId}`)
          await cleanupTimedOutClient('compact timed out', entry.acpSessionId)
        }
        throw err
      } finally {
        if (entry.turnTail === turnTail) entry.turnTail = null
      }
      if (!isCompact) setHealth('available', `一次 session/prompt 完成（${[agentInfo?.name || m.id, agentInfo?.version].filter(Boolean).join(' ')}）`, 'session/prompt')
      return { stopReason: String(result?.stopReason || 'end_turn'), usage: m.capabilities.usage ? result?.usage || null : null }
    },

    /**
     * #58 probe: can this harness take the kernel's per-session HTTP MCP server? Pure check against the agent's
     * advertised capability and the manifest (nothing is contacted); a refusal is recorded in health().
     */
    checkKernelMcp() {
      try {
        mcpServersForAgent([{ type: 'http', name: 'infinite-code', url: 'http://127.0.0.1:1/mcp/probe', headers: [] }])
        return true
      } catch (err) {
        failHealth(err, 'mcp')
        return false
      }
    },

    /** #58 probe: record a failure the caller observed (probe prompt timeout, …) as the harness availability. */
    recordFailure(err, stage = 'probe') { failHealth(err, stage) },

    async discardSession(sessionId, { probe = false } = {}) {
      const kernelId = String(sessionId)
      epochs.delete(kernelId)
      const pending = sessionStops(kernelId)
      const firstDiscard = pending.some(stop => !stop.discarded)
      for (const stop of pending) {
        stop.discarded = true
        stop.deleteProbe ||= probe
      }
      const entry = sessions.get(kernelId) || detached.get(kernelId)
      if (!entry) return firstDiscard
      detached.delete(kernelId)
      sessions.delete(kernelId)
      if (byAcpId.get(entry.acpSessionId) === kernelId) byAcpId.delete(entry.acpSessionId)
      if (!pending.some(stop => stop.acpId === entry.acpSessionId)) await retireAcpSession(entry.acpSessionId, probe)
      return true
    },

    async cancel(sessionId, { graceMs = m.timeouts.cancelMs } = {}) {
      epochs.delete(String(sessionId))
      const entry = sessions.get(String(sessionId))
      if (!entry) {
        for (const s of sessionStops(sessionId)) {
          if (s.cleaning) continue
          // The old process is gone, but its gateway turn may still be running.
          if (s.exited) {
            void verifyGatewayStop(s)
            continue
          }
          if (s.gen !== generation) continue
          abandonAcpSession(s.acpId)
          observeIdleStops(s)
        }
        return
      }
      for (const turn of prompts) {
        if (turn.entry === entry) armCancel(turn, Number.isSafeInteger(graceMs) && graceMs > 0 ? graceMs : m.timeouts.cancelMs)
      }
      abandonAcpSession(entry.acpSessionId)
    },

    waitForCancellation,
    unconfirmedGatewayStops() {
      return gateway ? [...stops].map(({ kernelId, acpId }) => ({ kernelId, acpId })) : []
    },
    async confirmGatewayStop({ sessionId, acpSessionId, cwd, mcpServers }) {
      if (!gateway || !acpSessionId) return false
      const stop = sessionStops(sessionId).find(s => s.acpId === acpSessionId)
        || trackStop(sessionId, { acpSessionId, cwd, mcpServers })
      // The previous kernel's prompt context and MCP bridge do not belong to a new run.
      stop.exited = true
      stop.discarded = true
      return await verifyGatewayStop(stop) === 'verified'
    },
    pendingCancellation(sessionId) {
      const pending = sessionStops(sessionId)
      if (pending.length < 2) return pending[0]?.confirmed.promise || null
      return Promise.all(pending.map(s => s.confirmed.promise))
    },

    cancelActivePrompts,

    async dispose() {
      if (prompts.size || stops.size) await cancelActivePrompts()
      disposed = true
      epochs.clear()
      earlyState.clear()
      for (const turn of prompts) releasePrompt(turn, 'abandoned')
      sessions.clear()
      byAcpId.clear()
      detached.clear()
      muted.clear()
      internalCaptures.clear()
      const gen = generation++
      const c = client
      client = null
      agentInfo = null
      agentCapabilities = null
      if (c && await c.dispose({ timeoutMs: m.timeouts.exitGraceMs }) !== false) finishProcessStops(gen, 'exited')
    },
  }
}

// Both tool_call_update and request_permission.toolCall are sparse ToolCallUpdates.
// Keep only policy inputs, never the potentially large tool output or content.
function mergePermissionToolCall(calls, update, start = false) {
  const id = update.toolCallId
  if (typeof id !== 'string' || !id) return update
  const call = (!start && calls.get(id)) || { toolCallId: id }
  for (const key of ['kind', 'title', 'name', 'toolName', 'tool', 'rawInput', 'input', 'command']) {
    if (Object.hasOwn(update, key)) call[key] = update[key]
  }
  if (update.status === 'completed' || update.status === 'failed') calls.delete(id)
  else calls.set(id, call)
  return call
}

function normalizeExtractedModel(x, { valueKey = 'modelId', preserveExtra = false } = {}) {
  if (typeof x === 'string') {
    const id = x.trim()
    return id ? { id, name: id, contextWindow: undefined } : null
  }
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null
  const id = String(x[valueKey] || x.modelId || x.id || x.value || '').trim()
  if (!id) return null
  const rawMeta = x._meta && typeof x._meta === 'object' && !Array.isArray(x._meta) ? x._meta : null
  const totalContextTokens = rawMeta ? parseContextWindow(rawMeta.totalContextTokens) : undefined
  const contextWindow = totalContextTokens ?? parseContextWindow(x.contextWindow)
  const base = preserveExtra ? { ...x } : {}
  const reasoningEfforts = modelEfforts(x)
  const entry = {
    ...(reasoningEfforts.length ? { reasoningEfforts } : {}),
    ...base,
    id,
    name: String(x.name || id),
    description: String(x.description || ''),
    contextWindow,
  }
  if (totalContextTokens !== undefined) {
    entry._meta = { ...rawMeta, totalContextTokens }
  } else if (preserveExtra && rawMeta) {
    // Strip malformed/non-positive totalContextTokens instead of preserving bogus values.
    const cleanMeta = { ...rawMeta }
    delete cleanMeta.totalContextTokens
    if (Object.keys(cleanMeta).length > 0) entry._meta = cleanMeta
    else delete entry._meta
  } else {
    delete entry._meta
  }
  return entry
}

function mergeModelEntries(prev = [], next = []) {
  const prevList = Array.isArray(prev) ? prev : []
  const nextList = Array.isArray(next) ? next : []
  if (!nextList.length) return prevList
  if (!prevList.length) return nextList
  const prevWindows = new Map()
  for (const item of prevList) {
    if (!item || typeof item !== 'object') continue
    const id = String(item.id || '').trim()
    const win = parseContextWindow(item.contextWindow ?? item._meta?.totalContextTokens)
    if (id && win !== undefined) prevWindows.set(id, win)
  }
  return nextList.map(item => {
    if (!item || typeof item !== 'object') return item
    if (parseContextWindow(item.contextWindow) !== undefined) return item
    const inherited = prevWindows.get(String(item.id || '').trim())
    if (inherited === undefined) return item
    return {
      ...item,
      contextWindow: inherited,
      _meta: { ...(item._meta || {}), totalContextTokens: inherited },
    }
  })
}

export function extractSessionModelMeta(result, engine = '') {
  let models = []
  let currentModelId = ''
  if (Array.isArray(result?.models)) {
    models = result.models
      .map(x => normalizeExtractedModel(x, { valueKey: 'id', preserveExtra: true }))
      .filter(Boolean)
  } else if (result?.models && typeof result.models === 'object') {
    const avail = Array.isArray(result.models.availableModels) ? result.models.availableModels : []
    models = avail
      .map(x => normalizeExtractedModel(x, { valueKey: 'modelId' }))
      .filter(Boolean)
    currentModelId = String(result.models.currentModelId || '')
  }
  if (!models.length && result?._meta?.modelState && typeof result._meta.modelState === 'object') {
    const ms = result._meta.modelState
    const avail = Array.isArray(ms.availableModels) ? ms.availableModels : []
    models = avail
      .map(x => normalizeExtractedModel(x, { valueKey: 'modelId' }))
      .filter(Boolean)
    if (!currentModelId && ms.currentModelId) currentModelId = String(ms.currentModelId)
  }
  const configOptions = Array.isArray(result?.configOptions) ? result.configOptions : []
  const modelOpt = configOptions.find(o => o && (o.id === 'model' || o.category === 'model'))
  const baseModels = acpBaseModels(engine, modelOpt, models)
  if (baseModels) {
    models = baseModels
    currentModelId = modelOpt.currentValue || currentModelId
  }
  if (!currentModelId && modelOpt?.currentValue) currentModelId = String(modelOpt.currentValue)
  if (!models.length && Array.isArray(modelOpt?.options)) {
    models = flattenAcpConfigOptions(modelOpt.options)
      .map(o => normalizeExtractedModel(o, { valueKey: 'value' }))
      .filter(Boolean)
  }
  const effortOpt = configOptions.find(o => o && (o.id === 'reasoning_effort' || o.category === 'thought_level'))
  const currentEffort = effortOpt?.currentValue ? String(effortOpt.currentValue) : ''
  // Variant-based catalogs already resolved their per-model choices in acpBaseModels.
  if (effortOpt && !baseModels) {
    const shared = normalizeEfforts(flattenAcpConfigOptions(effortOpt.options))
    const byModel = new Map()
    for (const option of flattenAcpConfigOptions(modelOpt?.options)) {
      const levels = modelEfforts(option)
      if (levels.length) byModel.set(option.value, levels)
    }
    for (const model of models) {
      const levels = byModel.get(model.id) || shared
      if (levels.length && !modelEfforts(model).length) model.reasoningEfforts = levels
    }
  }
  const currentContextWindow = resolveModelContextWindow(models, currentModelId)
  return { models, currentModelId, currentEffort, configOptions, currentContextWindow }
}

export function normalizeModelTarget({ provider = '', model = '' } = {}) {
  let prov = String(provider || '').trim()
  let mod = String(model || '').trim()
  // An explicit provider embedded inside `model` (e.g. `custom:acme:deepseek/deepseek-v4.1-flash`
  // or `anthropic:claude-sonnet-4`) ALWAYS overrides any stale `provider` saved on the agent config row.
  if (mod && !mod.startsWith('[')) {
    const customColon = /^custom:([^:/]+):(.+)$/i.exec(mod)
    if (customColon) {
      prov = `custom:${customColon[1]}`
      mod = customColon[2]
    } else {
      const customSlash = /^custom:([^:/]+)\/(.+)$/i.exec(mod)
      if (customSlash) {
        prov = `custom:${customSlash[1]}`
        mod = customSlash[2]
      } else {
        const prefixed = /^([a-z0-9._-]+):(.+)$/i.exec(mod)
        if (prefixed && prefixed[1].toLowerCase() !== 'custom') {
          prov = prefixed[1]
          mod = prefixed[2]
        } else if (prov) {
          if (prov.toLowerCase() === 'custom') {
            const stripped = mod.replace(/^custom:/i, '')
            const customSplit = /^([^:/]+)[/:](.+)$/.exec(stripped)
            if (customSplit) {
              prov = `custom:${customSplit[1]}`
              mod = customSplit[2]
            }
          } else if (mod.startsWith(`${prov}:`)) {
            mod = mod.slice(prov.length + 1)
          } else if (prov.toLowerCase().startsWith('custom:') && mod.startsWith(`${prov}/`)) {
            mod = mod.slice(prov.length + 1)
          } else if (!prov.toLowerCase().startsWith('custom:') && (mod.startsWith(`custom:${prov}:`) || mod.startsWith(`custom:${prov}/`))) {
            prov = `custom:${prov}`
            mod = mod.slice(prov.length + 1)
          }
        }
      }
    }
  }
  const displayId = prov && mod ? `${prov}:${mod}` : (mod || prov)
  return { provider: prov, model: mod, displayId }
}

function parseModelReplyText(replyText) {
  const text = String(replyText || '').trim()
  const modelMatch = /(?:Model switched to|Current model)\s*:\s*([^\r\n]+)/i.exec(text)
  const providerMatch = /Provider\s*:\s*([^\r\n]+)/i.exec(text)
  const model = modelMatch ? modelMatch[1].trim() : ''
  const provider = providerMatch ? providerMatch[1].trim() : ''
  const combined = provider && model ? `${provider}:${model}` : model
  const rejected = !modelMatch && /\b(model[_ ]?rejected|cannot switch|not applied|cancelled|refused|unknown model|not found|invalid|unsupported|failed|error)\b/i.test(text)
  return { model, provider, combined, rejected }
}

export function modelMatchesTarget(actualModelId, target) {
  const actual = String(actualModelId || '').trim()
  const normTarget = normalizeModelTarget(target || {})
  const tModel = normTarget.model
  const tProv = normTarget.provider
  if (!actual || !tModel) return false
  if (actual === tModel && !tProv) return true
  const stripCustom = v => String(v || '').replace(/^custom:/i, '')
  const actualNorm = stripCustom(actual)
  const provNorm = stripCustom(tProv)
  const parsedActual = normalizeModelTarget({ model: actual })
  if (tProv) {
    if (actual === `${tProv}:${tModel}` || actual === `${tProv}/${tModel}`) return true
    if (actualNorm === `${provNorm}:${tModel}` || actualNorm === `${provNorm}/${tModel}`) return true
    if (parsedActual.model === tModel && parsedActual.provider && stripCustom(parsedActual.provider) === provNorm) return true
    return false
  }
  return actual === tModel || actual.endsWith(`:${tModel}`) || parsedActual.model === tModel
}

function isCodexModelRejection(text) {
  return /^(?:[^\n]{0,12}Model [^\n]{1,400}not found\.[^\n]*\n+)?The ['"`]?[a-z0-9._:/[\]-]+['"`]? model is not supported when using Codex with a ChatGPT account\.?$/i.test(String(text || '').trim())
}

// #91 turn tail. `hermes acp` (GatewayACPAgent) answers a turn the upstream model failed with
//   {code: <JSON-RPC INTERNAL_ERROR>, message:"Internal error", data:{details:"admitted_turn_failed"}}
// and puts the provider's own words ("Provider said: HTTP 429: …") only in an agent_message_chunk of the same turn,
// right before that error (evidence/k91/wire). We keep the text of the turn's LAST agent message, and only when no
// tool activity followed it: an earlier message (a reply that merely talks about rate limits, then a tool call that
// crashes) is dropped as soon as a tool call or a new message id arrives, so it can never relabel a later failure.
export const TURN_TAIL_MAX_CHARS = 2000
export function newTurnTail() { return { messageId: null, text: '', usedTool: false } }
export function trackTurnTail(tail, kind, update) {
  if (!tail) return
  if (kind === 'tool_call' || kind === 'tool_call_update') { tail.usedTool = true; tail.messageId = null; tail.text = ''; return }
  if (kind !== 'agent_message_chunk' || update?.content?.type !== 'text' || !update.content.text) return
  const id = update.messageId === undefined || update.messageId === null ? '' : String(update.messageId)
  if (tail.messageId !== id) { tail.messageId = id; tail.text = '' }
  tail.text = (tail.text + String(update.content.text)).slice(-TURN_TAIL_MAX_CHARS)
}
// Attach the tail to a JSON-RPC error answered by the agent (numeric code). The error itself (code, message, data)
// is left exactly as received; `turnTail` is an extra field the failure classifier reads.
export function attachTurnTail(err, tail) {
  if (!err || typeof err !== 'object' || typeof err.code !== 'number') return err
  const text = String(tail?.text || '').trim()
  if (text && err.turnTail === undefined) err.turnTail = text
  return err
}
