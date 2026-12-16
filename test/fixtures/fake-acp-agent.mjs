// A real ACP agent process for adapter tests: JSON-RPC 2.0 over stdio, one frame per line. Not a test file.
//
// Env:
//   FAKE_ACP_LOG          append every frame received from the client (one JSON line each)
//   FAKE_ACP_CANCEL_DELAY_MS  delay the original prompt's cancelled response, as with a remote gateway
//   FAKE_ACP_IGNORE_CANCEL  owner = ignore in the prompt's process, always = gateway stays busy across restarts
//   FAKE_ACP_CAPS         JSON agentCapabilities for initialize (default: resume supported, no load, no http MCP)
//   FAKE_ACP_RESUME_FAIL  "1" → session/resume answers with an error
//   FAKE_ACP_LIST         "1" → on session/new, POST tools/list to every HTTP mcpServers entry before answering
//   FAKE_ACP_LIST_SKIP    path of a counter file: the first N (file content, default 1) session/new calls skip the
//                         listing — models an agent that came up without its MCP servers
//   FAKE_ACP_MODES        JSON availableModes returned by session/new (default: none)
//   FAKE_ACP_PROMPT_ERROR_FILE  while this file exists, every ordinary session/prompt answers a JSON-RPC error whose
//                         message is the file's content (models a provider refusing the turn, e.g. quota exhausted)
//   FAKE_ACP_BUSY_FILE    models a backend that outlives the process (Hermes' gateway): a "hang" prompt marks its
//                         session busy in this file, session/cancel (from any process) clears it, and session/resume
//                         of a busy session answers `session_busy` until then
//
// Prompts: text containing "hang" never answers (until session/cancel); "perm" first asks session/request_permission
// and echoes the chosen option; anything else echoes `pid=<pid> echo:<text>`.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const logFile = process.env.FAKE_ACP_LOG || ''
const busyFile = process.env.FAKE_ACP_BUSY_FILE || ''
const isBusy = sid => busyFile && existsSync(busyFile) && readFileSync(busyFile, 'utf8') === sid
const caps = process.env.FAKE_ACP_CAPS ? JSON.parse(process.env.FAKE_ACP_CAPS) : { loadSession: false, sessionCapabilities: { resume: {} }, mcpCapabilities: {} }
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n')
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })
const text = (sessionId, t) => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } })

let seq = 0
let nextOwnId = 1000
const waiting = new Map() // our request id -> resolve
const held = new Map() // sessionId -> prompt request id
const sessionModels = new Map() // sessionId -> { currentModelId, currentEffort, availableModels }

function buildConfigOptions(st) {
  const opts = []
  if (st.availableModels.length || st.currentModelId) {
    opts.push({
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: st.currentModelId,
      options: st.availableModels.map(m => ({ value: m.modelId || m.id, name: m.name || m.modelId || m.id })),
    })
  }
  if (process.env.FAKE_ACP_EFFORT === '1') {
    opts.push({
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: st.currentEffort || 'default',
      options: ['default', 'low', 'medium', 'high', 'xhigh'].map(v => ({ value: v, name: v })),
    })
  }
  return opts
}

const rl = createInterface({ input: process.stdin })

if (process.env.FAKE_ACP_IGNORE_SIGTERM === '1') {
  process.on('SIGTERM', () => {})
}
if (process.env.FAKE_ACP_IGNORE_STDIN_EOF === '1') {
  setInterval(() => {}, 60000)
}
const selfExitDelayMs = Number(process.env.FAKE_ACP_SELF_EXIT_DELAY_MS || '0')
if (selfExitDelayMs > 0) {
  rl.on('close', () => {
    setTimeout(() => {
      if (process.env.FAKE_ACP_FLUSH_FILE) {
        writeFileSync(process.env.FAKE_ACP_FLUSH_FILE, `flushed:${process.pid}`)
      }
      process.exit(0)
    }, selfExitDelayMs)
  })
}

rl.on('line', line => {
  if (!line.trim()) return
  const f = JSON.parse(line)
  if (logFile) appendFileSync(logFile, JSON.stringify({ pid: process.pid, method: f.method ?? null, id: f.id ?? null, params: f.params ?? null, result: f.result ?? null }) + '\n')
  if (f.id !== undefined && f.method === undefined) { waiting.get(f.id)?.(f.result); waiting.delete(f.id); return }
  const reply = result => send({ jsonrpc: '2.0', id: f.id, result })
  const fail = message => send({ jsonrpc: '2.0', id: f.id, error: { code: -32000, message } })
  switch (f.method) {
    case 'initialize':
      if (process.env.FAKE_ACP_HANG_INIT === '1') return
      return reply({ protocolVersion: 1, agentInfo: { name: 'fake-acp', version: '1.2.3' }, agentCapabilities: caps })
    case 'session/new': {
      if (process.env.FAKE_ACP_HANG_NEW === '1') return
      const sessionId = `fake-${process.pid}-${++seq}`
      const modes = process.env.FAKE_ACP_MODES ? { currentModeId: 'default', availableModes: JSON.parse(process.env.FAKE_ACP_MODES) } : undefined
      let extra = {}
      if (process.env.FAKE_ACP_MODELS) {
        const parsedModels = JSON.parse(process.env.FAKE_ACP_MODELS)
        const st = {
          currentModelId: String(parsedModels.currentModelId || ''),
          currentEffort: String(parsedModels.currentEffort || 'default'),
          availableModels: Array.isArray(parsedModels.availableModels) ? parsedModels.availableModels : [],
        }
        sessionModels.set(sessionId, st)
        extra = {
          models: { currentModelId: st.currentModelId, availableModels: st.availableModels },
          configOptions: buildConfigOptions(st),
        }
      }
      const answer = () => {
        const result = { sessionId, ...(modes ? { modes } : {}), ...extra }
        if (process.env.FAKE_ACP_COMMANDS) {
          const availableCommands = JSON.parse(process.env.FAKE_ACP_COMMANDS).map(name => ({ name: String(name), description: '' }))
          const note = { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands } } }
          // FAKE_ACP_COMMANDS_SAME_WRITE=1: reply and notification in one stdout write (one chunk on the client side),
          // the shape that loaded machines produce and that used to lose the commands before session registration.
          if (process.env.FAKE_ACP_COMMANDS_SAME_WRITE === '1') {
            const notes = [note]
            if (process.env.FAKE_ACP_EARLY_CONFIG) {
              notes.push({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'config_option_update', configOptions: JSON.parse(process.env.FAKE_ACP_EARLY_CONFIG) } } })
            }
            process.stdout.write([{ jsonrpc: '2.0', id: f.id, result }, ...notes].map(fr => JSON.stringify(fr) + '\n').join(''))
            return
          }
          reply(result)
          send(note)
          return
        }
        reply(result)
      }
      if (process.env.FAKE_ACP_LIST !== '1') return answer()
      const skipFile = process.env.FAKE_ACP_LIST_SKIP
      if (skipFile && existsSync(skipFile)) {
        const left = Number(readFileSync(skipFile, 'utf8') || '1')
        if (left > 0) { writeFileSync(skipFile, String(left - 1)); return answer() }
      }
      const http = (f.params.mcpServers || []).filter(m => m.type === 'http')
      Promise.all(http.map(m => fetch(m.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) }).catch(() => null)))
        .then(answer)
      return
    }
    case 'session/set_mode':
      return reply({})
    case 'session/set_config_option': {
      const sid = f.params?.sessionId
      const st = sessionModels.get(sid)
      if (!st || process.env.FAKE_ACP_EFFORT !== '1') {
        return send({ jsonrpc: '2.0', id: f.id, error: { code: -32601, message: 'set_config_option unsupported' } })
      }
      if (f.params?.configId === 'reasoning_effort') {
        st.currentEffort = String(f.params.value || 'default')
      }
      const configOptions = buildConfigOptions(st)
      update(sid, { sessionUpdate: 'config_option_update', configOptions })
      return reply({ configOptions })
    }
    case 'session/resume':
      if (isBusy(f.params.sessionId)) return send({ jsonrpc: '2.0', id: f.id, error: { code: -32603, message: 'Internal error', data: { details: 'session_busy' } } })
      if (process.env.FAKE_ACP_RESUME_FAIL === '1') return fail('no such session')
      text(f.params.sessionId, 'HISTORY-REPLAY') // Hermes' resume replays history too (evidence/k6/20261209-k6-1-g13)
      return reply({})
    case 'session/load':
      // History replay, as the spec has load do: these belong to earlier turns, not to the current run.
      update(f.params.sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old prompt' } })
      text(f.params.sessionId, 'HISTORY-REPLAY')
      if (process.env.FAKE_ACP_HANG_LOAD === '1' || (process.env.FAKE_ACP_HANG_LOAD_FILE && existsSync(process.env.FAKE_ACP_HANG_LOAD_FILE))) return
      return reply({})
    case 'session/cancel': {
      const ignore = process.env.FAKE_ACP_IGNORE_CANCEL
      if (ignore === 'always' || (ignore === 'owner' && held.has(f.params.sessionId))) return
      if (isBusy(f.params.sessionId)) setTimeout(() => rmSync(busyFile, { force: true }), 300) // settles a moment later
      const id = held.get(f.params.sessionId)
      if (id !== undefined) {
        held.delete(f.params.sessionId)
        const delay = Number(process.env.FAKE_ACP_CANCEL_DELAY_MS)
        const answer = () => send({ jsonrpc: '2.0', id, result: {
          stopReason: 'cancelled', ...(delay > 0 ? { usage: { inputTokens: 11, outputTokens: 3 } } : {}),
        } })
        if (delay > 0) setTimeout(() => { if (!rl.closed) answer() }, delay)
        else answer()
      }
      return
    }
    case 'session/prompt': {
      const sid = f.params.sessionId
      const t = f.params.prompt.map(p => p.text || '').join('')
      if (process.env.FAKE_ACP_SLASH_MODEL === '1' && /^\/model(?:\s|$)/.test(t.trim())) {
        const st = sessionModels.get(sid) || { currentModelId: 'default:m0', currentEffort: 'default', availableModels: [] }
        const arg = t.trim().slice('/model'.length).trim()
        if (!arg) {
          text(sid, `Current model: ${st.currentModelId}\n`)
          return reply({ stopReason: 'end_turn' })
        }
        const mProv = /^(.*?)\s+--provider\s+(\S+)$/.exec(arg)
        const bareModel = mProv ? mProv[1].trim() : arg
        const prov = mProv ? mProv[2].trim() : ''
        if (process.env.FAKE_ACP_REJECT_MODEL && bareModel.includes(process.env.FAKE_ACP_REJECT_MODEL)) {
          return send({ jsonrpc: '2.0', id: f.id, error: { code: -32603, message: 'Internal error', data: { details: 'model_resolution_failed' } } })
        }
        if (process.env.FAKE_ACP_MISMATCH_MODEL && bareModel.includes(process.env.FAKE_ACP_MISMATCH_MODEL)) {
          // Pretend to succeed without changing currentModelId (must be caught by readback!)
          text(sid, `Model switched to: ${st.currentModelId}\n`)
          update(sid, { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions(st) })
          return reply({ stopReason: 'end_turn' })
        }
        st.currentModelId = prov ? `${prov}:${bareModel}` : bareModel
        sessionModels.set(sid, st)
        update(sid, { sessionUpdate: 'config_option_update', configOptions: buildConfigOptions(st) })
        text(sid, `Model switched to: ${bareModel}\n${prov ? `Provider: ${prov}\n` : ''}`)
        return reply({ stopReason: 'end_turn' })
      }
      if (/^\/(?:compact|compress)(?:\s|$)/i.test(t.trim())) {
        update(sid, { sessionUpdate: 'compaction_update', status: 'in_progress' })
        if (process.env.FAKE_ACP_HANG_COMPACT === '1') {
          held.set(sid, f.id)
          return
        }
        update(sid, { sessionUpdate: 'compaction_update', status: 'completed' })
        text(sid, `compacted:${t.trim()}`)
        return reply({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2 } })
      }
      const promptErrorFile = process.env.FAKE_ACP_PROMPT_ERROR_FILE
      if (promptErrorFile && existsSync(promptErrorFile)) {
        return send({ jsonrpc: '2.0', id: f.id, error: { code: -32603, message: readFileSync(promptErrorFile, 'utf8') } })
      }
      if (t.includes('hang')) { held.set(sid, f.id); if (busyFile) writeFileSync(busyFile, sid); text(sid, 'working on it'); return }
      if (t.includes('perm')) {
        const id = nextOwnId++
        waiting.set(id, result => {
          const o = result?.outcome
          text(sid, `permission:${o?.outcome === 'selected' ? o.optionId : o?.outcome}`)
          reply({ stopReason: 'end_turn' })
        })
        send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: {
          sessionId: sid,
          toolCall: { toolCallId: 'tc-1', title: 'write greet.js', kind: 'edit' },
          options: [
            { optionId: 'opt-always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'opt-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'opt-deny', name: 'Deny', kind: 'reject_once' },
          ],
        } })
        return
      }
      text(sid, `pid=${process.pid} echo:${t}`)
      const promptUsage = process.env.FAKE_ACP_PROMPT_USAGE
        ? JSON.parse(process.env.FAKE_ACP_PROMPT_USAGE)
        : { inputTokens: 3, outputTokens: 4 }
      return reply({ stopReason: 'end_turn', usage: promptUsage })
    }
    default:
      if (f.id !== undefined) send({ jsonrpc: '2.0', id: f.id, error: { code: -32601, message: `unknown method ${f.method}` } })
  }
})
