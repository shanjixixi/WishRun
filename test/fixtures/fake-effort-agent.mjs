// A real ACP agent process for test/reasoning-effort-match-reset.test.mjs: how engines answer
// `session/set_config_option` for the reasoning effort. Not a test file.
//
//   EFFORT_AGENT_DIR      frames.jsonl (every request received) and sessions.json (levels outlive the process, as in
//                         Hermes' gateway) live here. A file `fault` changes how setting a level ends: `busy` (refused,
//                         nothing changed), `unknown` (no such method), `silent` (applied, but the reply lacks the options)
//                         A file `hold` gates a prompt until the test releases it.
//   EFFORT_AGENT_STYLE    hermes    lists `default` only while no level is set; a reset reads back the profile's level
//                         listed    always lists `default` and reads it back (claude-acp)
//                         unlisted  has no `default` and refuses it (antigravity-cli)
//   EFFORT_AGENT_PROFILE  the level the Hermes profile sets (default: none)
//   EFFORT_AGENT_NO_RESUME  "1" → session/resume fails
//   EFFORT_AGENT_CLOSE      "1" → advertises session/close, so an idle session can be closed (#417)
//   EFFORT_AGENT_SPEED      "1" → advertise the Codex Fast option
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { createFileGate } from '../helpers/deterministic.mjs'

const { EFFORT_AGENT_DIR: dir, EFFORT_AGENT_STYLE: style = 'hermes', EFFORT_AGENT_PROFILE: profile = '' } = process.env
const LEVELS = style === 'hermes' ? ['none', 'low', 'medium', 'high', 'max'] : ['low', 'medium', 'high', 'max']
const MODELS = ['custom:acme:lab/neon', 'custom:acme:lab/argon', 'deepseek:flash']
const store = join(dir, 'sessions.json')
const sessions = existsSync(store) ? JSON.parse(readFileSync(store, 'utf8')) : {}
const send = frame => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')

function configOptions({ model, level, fast = 'off' }) {
  const inForce = level || (style === 'unlisted' ? 'medium' : profile)
  const levels = style === 'listed' || (style === 'hermes' && !inForce) ? ['default', ...LEVELS] : LEVELS
  const select = (id, category, currentValue, values) => ({ id, name: id, category, type: 'select', currentValue, options: values.map(value => ({ value, name: value })) })
  return [
    select('model', 'model', model, MODELS),
    select(style === 'hermes' ? 'reasoning_effort' : 'effort', 'thought_level', inForce || 'default', levels),
    ...(process.env.EFFORT_AGENT_SPEED === '1' ? [select('fast-mode', 'other', fast, ['off', 'on'])] : []),
  ]
}

createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line)
  if (!method) return
  appendFileSync(join(dir, 'frames.jsonl'), JSON.stringify({ pid: process.pid, method, params }) + '\n')
  if (id === undefined) return
  const reply = result => send({ id, result })
  const fail = (code, details) => send({ id, error: { code, message: 'Internal error', data: { details } } })
  const session = sessions[params?.sessionId]
  if (method === 'initialize') {
    return reply({ protocolVersion: 1, agentInfo: { name: 'effort-agent', version: '1.0.0' }, agentCapabilities: { sessionCapabilities: { resume: {}, ...(process.env.EFFORT_AGENT_CLOSE === '1' ? { close: {} } : {}) } } })
  }
  if (method === 'session/new') {
    const sessionId = `effort-${process.pid}-${Object.keys(sessions).length}`
    sessions[sessionId] = { model: MODELS[0], level: '' }
    writeFileSync(store, JSON.stringify(sessions))
    return reply({ sessionId, configOptions: configOptions(sessions[sessionId]) })
  }
  if (method === 'session/resume') {
    if (process.env.EFFORT_AGENT_NO_RESUME === '1' || !session) return fail(-32603, 'not_found')
    return reply({ configOptions: configOptions(session) })
  }
  if (method === 'session/set_config_option') {
    const { configId, value } = params
    const fault = configId !== 'model' && existsSync(join(dir, 'fault')) ? readFileSync(join(dir, 'fault'), 'utf8') : ''
    if (configId === 'model') session.model = value
    else if (configId === 'fast-mode') session.fast = value
    else if (fault === 'busy') return fail(-32603, 'session_busy')
    else if (fault === 'unknown') return fail(-32601, 'method_not_found')
    else if (value === 'default' && style !== 'unlisted') session.level = ''
    else if (LEVELS.includes(value)) session.level = value
    else return fail(-32602, 'invalid_params')
    writeFileSync(store, JSON.stringify(sessions))
    return reply(fault === 'silent' ? {} : { configOptions: configOptions(session) })
  }
  if (method === 'session/prompt') {
    if (existsSync(join(dir, 'hold'))) {
      const gate = createFileGate(dir, 'prompt')
      gate.markReady(String(process.pid))
      await gate.waitReleased({ timeoutMs: 90_000 })
    }
    send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
    return reply({ stopReason: 'end_turn' })
  }
  return reply({})
})
