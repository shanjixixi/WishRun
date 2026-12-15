#!/usr/bin/env node
// #253 ACP per-session MCP injection probe.
// Spawns a real `hermes acp` over stdio, speaks hand-written ACP JSON-RPC (newline-delimited frames) and checks
// whether `session/new` can carry per-session `mcpServers`, whether each session reaches its own MCP endpoint
// with its own credential, and what happens when two sessions reuse one server name.
//
// Usage: node kernel/acp-probe/acp-mcp-probe.mjs [outDir] [--no-prompt]
// Output: <outDir>/acp-frames.jsonl (every raw frame, both directions), <outDir>/mcp-requests.jsonl (what the probe
// MCP servers saw), <outDir>/summary.json. Default outDir = ~/.infinite-code/acp-probe (outside the repo).
import { spawn } from 'node:child_process'
import { mkdirSync, appendFileSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const noPrompt = args.includes('--no-prompt')
const outDir = resolve(args.find(a => !a.startsWith('--')) || join(process.env.INFINITE_CODE_HOME || join(homedir(), '.infinite-code'), 'acp-probe'))
mkdirSync(outDir, { recursive: true })
const framesFile = join(outDir, 'acp-frames.jsonl')
const mcpLog = join(outDir, 'mcp-requests.jsonl')
for (const f of [framesFile, mcpLog]) if (existsSync(f)) rmSync(f)
const probeServer = join(here, 'mcp-probe-server.mjs')

const PORTS = { a1: 47811, a2: 47812, b2: 47813 }
const children = []
for (const port of Object.values(PORTS)) {
  children.push(spawn(process.execPath, [probeServer, 'http', String(port), mcpLog], { stdio: 'ignore' }))
}

const acp = spawn('hermes', ['acp', '--accept-hooks'], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env } })
children.push(acp)
let stderrTail = ''
acp.stderr.on('data', d => { stderrTail = (stderrTail + d.toString()).slice(-4000) })

let nextId = 1
const pending = new Map()
const updates = []
function frame(dir, obj) { appendFileSync(framesFile, JSON.stringify({ dir, at: new Date().toISOString(), frame: obj }) + '\n') }
function send(obj) { frame('client->agent', obj); acp.stdin.write(JSON.stringify(obj) + '\n') }
function request(method, params, timeoutMs = 120000) {
  const id = nextId++
  send({ jsonrpc: '2.0', id, method, params })
  return new Promise((res, rej) => {
    const t = setTimeout(() => { pending.delete(id); rej(new Error(`${method} timed out after ${timeoutMs}ms`)) }, timeoutMs)
    pending.set(id, { res: v => { clearTimeout(t); res(v) }, rej: e => { clearTimeout(t); rej(e) } })
  })
}

createInterface({ input: acp.stdout }).on('line', line => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { frame('agent->client(raw)', line); return }
  frame('agent->client', msg)
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && pending.has(msg.id)) {
    const p = pending.get(msg.id); pending.delete(msg.id)
    msg.error ? p.rej(Object.assign(new Error(msg.error.message), { rpc: msg.error })) : p.res(msg.result)
    return
  }
  if (msg.method === 'session/update') { updates.push(msg.params); return }
  if (msg.method === 'session/request_permission' && msg.id !== undefined) {
    const opt = (msg.params?.options || []).find(o => /allow/.test(o.kind)) || msg.params?.options?.[0]
    send({ jsonrpc: '2.0', id: msg.id, result: { outcome: opt ? { outcome: 'selected', optionId: opt.optionId } : { outcome: 'cancelled' } } })
    return
  }
  if (msg.id !== undefined && msg.method) {
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `probe client does not implement ${msg.method}` } })
  }
})

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }
function mcpRequests() {
  if (!existsSync(mcpLog)) return []
  return readFileSync(mcpLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
}
function agentText(sessionId) {
  return updates.filter(u => u.sessionId === sessionId)
    .map(u => u.update).filter(u => u?.sessionUpdate === 'agent_message_chunk')
    .map(u => u.content?.text || '').join('')
}
function toolCalls(sessionId) {
  return updates.filter(u => u.sessionId === sessionId).map(u => u.update)
    .filter(u => u?.sessionUpdate === 'tool_call').map(u => ({ title: u.title, kind: u.kind, rawInput: u.rawInput }))
}

const summary = { startedAt: new Date().toISOString(), ports: PORTS }
const cleanup = () => { for (const c of children) { try { c.kill('SIGTERM') } catch {} } }
process.on('exit', cleanup)

try {
  await sleep(500)
  const init = await request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'infinite-code-acp-probe', version: '0.0.1' },
  }, 60000)
  summary.initialize = { protocolVersion: init.protocolVersion, agentInfo: init.agentInfo, agentCapabilities: init.agentCapabilities }

  // Session 1: HTTP server `probe_a` (Bearer tok-S1) + stdio server `probe_sa` (env token tok-S1-stdio).
  const s1 = await request('session/new', {
    cwd: process.cwd(),
    mcpServers: [
      { type: 'http', name: 'probe_a', url: `http://127.0.0.1:${PORTS.a1}/mcp`, headers: [{ name: 'Authorization', value: 'Bearer tok-S1' }] },
      { name: 'probe_sa', command: process.execPath, args: [probeServer, 'stdio', 's1', mcpLog], env: [{ name: 'PROBE_MCP_TOKEN', value: 'tok-S1-stdio' }] },
    ],
  }, 180000)
  summary.session1 = s1.sessionId
  await sleep(4000)

  // Session 2: SAME name `probe_a` but a different URL + token (collision test), plus a unique name `probe_b_s2`.
  const s2 = await request('session/new', {
    cwd: process.cwd(),
    mcpServers: [
      { type: 'http', name: 'probe_a', url: `http://127.0.0.1:${PORTS.a2}/mcp`, headers: [{ name: 'Authorization', value: 'Bearer tok-S2' }] },
      { type: 'http', name: 'probe_b_s2', url: `http://127.0.0.1:${PORTS.b2}/mcp`, headers: [{ name: 'Authorization', value: 'Bearer tok-S2b' }] },
    ],
  }, 180000)
  summary.session2 = s2.sessionId
  await sleep(4000)
  summary.mcpAfterSessionNew = mcpRequests()

  if (!noPrompt) {
    const ask = 'Call the MCP tool `whoami` of server probe_a and the MCP tool `whoami` of server probe_b_s2 (if they exist), then reply with exactly the raw text each returned, one per line, prefixed by the server name. If a tool does not exist, write "<server>: MISSING". Do nothing else.'
    const r2 = await request('session/prompt', { sessionId: s2.sessionId, prompt: [{ type: 'text', text: ask }] }, 300000)
    summary.session2Prompt = { stopReason: r2.stopReason, toolCalls: toolCalls(s2.sessionId), text: agentText(s2.sessionId) }
    const ask1 = 'Call the MCP tool `whoami` of server probe_sa and the MCP tool `whoami` of server probe_b_s2 (if they exist), then reply with exactly the raw text each returned, one per line, prefixed by the server name. If a tool does not exist in your tool list, write "<server>: MISSING". Do nothing else.'
    const r1 = await request('session/prompt', { sessionId: s1.sessionId, prompt: [{ type: 'text', text: ask1 }] }, 300000)
    summary.session1Prompt = { stopReason: r1.stopReason, toolCalls: toolCalls(s1.sessionId), text: agentText(s1.sessionId) }
  }
  summary.mcpAll = mcpRequests()
  summary.ok = true
} catch (err) {
  summary.ok = false
  summary.error = { message: err.message, rpc: err.rpc }
  summary.stderrTail = stderrTail
}
summary.finishedAt = new Date().toISOString()
writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))
console.log(JSON.stringify(summary, null, 2))
cleanup()
process.exit(summary.ok ? 0 : 1)
