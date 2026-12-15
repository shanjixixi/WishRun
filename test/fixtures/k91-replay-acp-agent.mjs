#!/usr/bin/env node
// #91 replay ACP agent. Answers initialize / session/new itself, and on session/prompt replays a recorded sequence
// of agent→client frames (sessionId and request id rewritten to the live ones). Scenarios, picked by prompt text:
//   "replay"   → the frames `hermes acp` really wrote for an upstream HTTP 429 (test/fixtures/recorded/k91-wire-frames.jsonl, sanitized copy of the #91 wire capture,
//                every agent→client frame after the session/prompt request: session/update … + the -32603 error)
//   "bare"     → only the error {code:-32603, message:"Internal error", data:{details:"admitted_turn_failed"}}
//   "internal" → a reply that talks about rate limits, then a tool call, then -32603 data.details "boom"
//                (a genuine internal error: the earlier text must not relabel it)
//   "details"  → -32603 with data.details "API Error: 429 rate limit exceeded" and no streamed text
//   anything else → a normal reply "ok" + end_turn
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const WIRE = fileURLToPath(new URL('./recorded/k91-wire-frames.jsonl', import.meta.url))
const recorded = readFileSync(WIRE, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
const promptAt = recorded.findIndex(r => r.dir === 'client->agent' && r.frame.method === 'session/prompt')
const replayFrames = recorded.slice(promptAt + 1).filter(r => r.dir === 'agent->client').map(r => r.frame)

const send = f => process.stdout.write(JSON.stringify(f) + '\n')
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } })
const ADMITTED_FAILED = { code: -32603, message: 'Internal error', data: { details: 'admitted_turn_failed' } }

let buf = ''
let sessions = 0
process.stdin.on('data', chunk => {
  buf += chunk.toString()
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (line) handle(JSON.parse(line))
  }
})
process.stdin.on('end', () => process.exit(0))

function handle(f) {
  if (f.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: f.id, result: { protocolVersion: 1, agentInfo: { name: 'k91-replay', version: '1' }, agentCapabilities: { loadSession: false, mcpCapabilities: {} } } })
  }
  if (f.method === 'session/new') {
    sessions += 1
    return send({ jsonrpc: '2.0', id: f.id, result: { sessionId: `k91-sess-${sessions}` } })
  }
  if (f.method === 'session/prompt') {
    const sid = f.params.sessionId
    const t = (f.params.prompt || []).map(b => b.text || '').join('')
    if (t.includes('replay')) {
      for (const fr of replayFrames) {
        if (fr.method === 'session/update') send({ ...fr, params: { ...fr.params, sessionId: sid } })
        else if (fr.error) send({ jsonrpc: '2.0', id: f.id, error: fr.error })
      }
      return
    }
    if (t.includes('bare')) return send({ jsonrpc: '2.0', id: f.id, error: ADMITTED_FAILED })
    if (t.includes('internal')) {
      update(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'm-1', content: { type: 'text', text: 'Note: the API returns 429 Too Many Requests when the rate limit is exceeded. Checking the docs.' } })
      update(sid, { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'read docs', kind: 'read', status: 'in_progress' })
      return send({ jsonrpc: '2.0', id: f.id, error: { code: -32603, message: 'Internal error', data: { details: 'boom' } } })
    }
    if (t.includes('details')) {
      return send({ jsonrpc: '2.0', id: f.id, error: { code: -32603, message: 'Internal error', data: { details: 'API Error: 429 rate limit exceeded' } } })
    }
    update(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'm-ok', content: { type: 'text', text: 'ok' } })
    return send({ jsonrpc: '2.0', id: f.id, result: { stopReason: 'end_turn' } })
  }
  if (f.method === 'session/set_mode' || f.method === 'session/cancel') {
    if (f.id !== undefined) send({ jsonrpc: '2.0', id: f.id, result: {} })
    return
  }
  if (f.id !== undefined) send({ jsonrpc: '2.0', id: f.id, error: { code: -32601, message: `Method not found: ${f.method}` } })
}
