// Fake Hermes ACP agent process for #141 profile passthrough & isolation tests. Not a test file.
// Reads HERMES_HOME and argv, loads per-profile markers/models/efforts/global-MCP tags from
// <HERMES_HOME>/config.yaml, logs every spawn and ACP request to FAKE_HERMES_LOG, and echoes
// the isolated process state on session/prompt.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'

const logFile = process.env.FAKE_HERMES_LOG || ''
const hermesHome = process.env.HERMES_HOME || ''
const argv = process.argv.slice(2)
const version = process.env.FAKE_HERMES_VERSION || '1.0.4'

function readProfileConfig(dir) {
  const fallback = {
    profileMarker: dir ? basename(dir) : 'inherited',
    mcpTag: 'none',
    defaultModel: 'default-model',
    models: ['default-model'],
    efforts: ['low', 'medium', 'high'],
  }
  if (!dir) return fallback
  const file = join(dir, 'config.yaml')
  if (!existsSync(file)) return fallback
  const raw = readFileSync(file, 'utf8')
  const match = key => raw.match(new RegExp(`^\\s*${key}:\\s*(.+)$`, 'm'))?.[1]?.trim() || ''
  const defaultModel = match('default') || fallback.defaultModel
  const modelsRaw = match('fake_models')
  const models = modelsRaw ? modelsRaw.split(',').map(s => s.trim()).filter(Boolean) : [defaultModel]
  const effortsRaw = match('fake_efforts')
  const efforts = effortsRaw ? effortsRaw.split(',').map(s => s.trim()).filter(Boolean) : fallback.efforts
  return {
    profileMarker: match('profile_marker') || basename(dir),
    mcpTag: match('fake_mcp') || fallback.mcpTag,
    defaultModel,
    models: models.length ? models : [defaultModel],
    efforts,
  }
}

const profileCfg = readProfileConfig(hermesHome)
const record = (method, params = null) => {
  if (!logFile) return
  appendFileSync(logFile, JSON.stringify({
    pid: process.pid,
    hermesHome,
    hasHermesHomeEnv: Object.hasOwn(process.env, 'HERMES_HOME'),
    argv,
    profileMarker: profileCfg.profileMarker,
    method,
    params,
  }) + '\n')
}
record('spawn')

const send = frame => process.stdout.write(JSON.stringify(frame) + '\n')
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })
const text = (sessionId, t) => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } })

let seq = 0
const sessions = new Map()

function configOptionsFor(st) {
  const opts = [{
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: st.currentModelId,
    options: st.models.map(id => ({ value: id, name: id })),
  }]
  if (profileCfg.efforts.length) {
    opts.push({
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: st.currentEffort,
      options: profileCfg.efforts.map(v => ({ value: v, name: v })),
    })
  }
  return opts
}

async function listHttpMcp(servers) {
  if (process.env.FAKE_HERMES_LIST !== '1') return
  for (const s of Array.isArray(servers) ? servers : []) {
    if (s?.type !== 'http' || !s.url) continue
    await fetch(s.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }).catch(() => {})
  }
}

async function handle(frame) {
  if (frame.id === undefined || !frame.method) return
  record(frame.method, frame.params || null)
  if (frame.method === 'initialize') {
    return send({
      jsonrpc: '2.0',
      id: frame.id,
      result: {
        agentInfo: { name: 'hermes-agent', version },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      },
    })
  }
  if (frame.method === 'session/new') {
    await listHttpMcp(frame.params?.mcpServers)
    const sessionId = `hermes-${profileCfg.profileMarker}-${process.pid}-${++seq}`
    const st = {
      models: [...profileCfg.models],
      currentModelId: profileCfg.defaultModel,
      currentEffort: profileCfg.efforts[0] || '',
    }
    sessions.set(sessionId, st)
    return send({
      jsonrpc: '2.0',
      id: frame.id,
      result: {
        sessionId,
        models: {
          availableModels: st.models.map(modelId => ({ modelId })),
          currentModelId: st.currentModelId,
        },
        configOptions: configOptionsFor(st),
      },
    })
  }
  if (frame.method === 'session/resume' || frame.method === 'session/load') {
    const sid = String(frame.params?.sessionId || '')
    const st = sessions.get(sid) || {
      models: [...profileCfg.models],
      currentModelId: profileCfg.defaultModel,
      currentEffort: profileCfg.efforts[0] || '',
    }
    sessions.set(sid, st)
    return send({
      jsonrpc: '2.0',
      id: frame.id,
      result: {
        sessionId: sid,
        models: {
          availableModels: st.models.map(modelId => ({ modelId })),
          currentModelId: st.currentModelId,
        },
        configOptions: configOptionsFor(st),
      },
    })
  }
  if (frame.method === 'session/set_config_option') {
    const sid = String(frame.params?.sessionId || '')
    const st = sessions.get(sid)
    if (!st) return send({ jsonrpc: '2.0', id: frame.id, error: { code: -32002, message: 'session not found' } })
    if (frame.params?.configId === 'model') {
      const val = String(frame.params?.value || '').trim()
      if (!st.models.includes(val)) {
        return send({ jsonrpc: '2.0', id: frame.id, error: { code: -32602, message: `model_resolution_failed: unknown model ${val}` } })
      }
      st.currentModelId = val
    } else if (frame.params?.configId === 'reasoning_effort') {
      st.currentEffort = String(frame.params?.value || '').trim()
    }
    const configOptions = configOptionsFor(st)
    update(sid, { sessionUpdate: 'config_option_update', configOptions })
    return send({ jsonrpc: '2.0', id: frame.id, result: { configOptions } })
  }
  if (frame.method === 'session/prompt') {
    const sid = String(frame.params?.sessionId || '')
    const st = sessions.get(sid)
    if (!st) return send({ jsonrpc: '2.0', id: frame.id, error: { code: -32002, message: 'session not found' } })
    const body = (frame.params?.prompt || []).map(p => p?.text || '').join('')
    const mSwitch = body.trim().match(/^\/model(?:\s+([^\s]+))?(?:\s+--provider\s+([^\s]+))?$/i)
    if (mSwitch) {
      const target = mSwitch[1] ? (mSwitch[2] ? `${mSwitch[2]}:${mSwitch[1]}` : mSwitch[1]) : ''
      if (target) {
        if (!st.models.includes(target)) {
          text(sid, `ModelRejected: ${target}`)
          return send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } })
        }
        st.currentModelId = target
        update(sid, { sessionUpdate: 'config_option_update', configOptions: configOptionsFor(st) })
      }
      text(sid, `Current model: ${st.currentModelId}`)
      return send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } })
    }
    text(sid, JSON.stringify({
      pid: process.pid,
      hermesHome,
      argv,
      profileMarker: profileCfg.profileMarker,
      mcpTag: profileCfg.mcpTag,
      currentModelId: st.currentModelId,
      currentEffort: st.currentEffort,
      prompt: body,
    }))
    return send({ jsonrpc: '2.0', id: frame.id, result: { stopReason: 'end_turn' } })
  }
  if (frame.method === 'session/close' || frame.method === 'session/delete') {
    sessions.delete(String(frame.params?.sessionId || ''))
    return send({ jsonrpc: '2.0', id: frame.id, result: {} })
  }
  return send({ jsonrpc: '2.0', id: frame.id, error: { code: -32601, message: `unknown method: ${frame.method}` } })
}

const rl = createInterface({ input: process.stdin })
rl.on('line', line => {
  if (!line.trim()) return
  try {
    void handle(JSON.parse(line))
  } catch {}
})
rl.on('close', () => process.exit(0))
