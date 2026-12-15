#!/usr/bin/env node
// K6-0 per-session MCP probe for a third-party ACP harness (codex-acp, claude-agent-acp, ...).
// Same approach as acp-probe/acp-mcp-probe.mjs: spawn the adapter over stdio and speak HAND-WRITTEN JSON-RPC
// frames (no ACP SDK: the SDK gates HTTP MCP entries on initialize.mcpCapabilities, which would hide the real
// behaviour). Steps:
//   1. initialize (protocolVersion 1)            -> agentInfo / agentCapabilities / authMethods
//   2. session/new with one HTTP MCP server and one stdio MCP server (both serve `whoami`)
//      if the adapter rejects that, retry with each transport alone so each one is still measured
//   3. session/prompt asking the model to call `whoami` on every server that the session accepted
// Every raw frame (both directions) goes to frames.jsonl; the MCP servers log what they receive to
// mcp-requests.jsonl. Capabilities are concluded ONLY from mcp-requests.jsonl `tools/call` lines.
//
// Usage: node scripts/harness-acp-probe.mjs --id <id> --out <dir> --cwd <agentCwd> [--port N] -- <command> [args...]
// Writes <dir>/frames.jsonl, <dir>/mcp-requests.jsonl, <dir>/probe.json (consumed by harness-tck.sh -> MANIFEST.json).
import { spawn } from 'node:child_process'
import { appendFileSync, writeFileSync, readFileSync, existsSync, rmSync, mkdirSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { redactText } from '../src/shared/redact.mjs'
import { flushAndExit } from '../src/cli/exit.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const sep = argv.indexOf('--')
if (sep < 0 || sep === argv.length - 1) { console.error('usage: harness-acp-probe.mjs --id <id> --out <dir> --cwd <dir> [--port N] -- <cmd> [args...]'); process.exit(2) }
const opts = argv.slice(0, sep)
const cmd = argv.slice(sep + 1)
const opt = (k, d) => (opts.includes(k) ? opts[opts.indexOf(k) + 1] : d)
const id = opt('--id')
const outDir = resolve(opt('--out'))
const agentCwd = resolve(opt('--cwd', process.cwd()))
const port = Number(opt('--port', '47911'))
const promptTimeoutMs = Number(opt('--prompt-timeout-ms', '300000'))
mkdirSync(outDir, { recursive: true })
mkdirSync(agentCwd, { recursive: true })

const framesFile = join(outDir, 'frames.jsonl')
const mcpLog = join(outDir, 'mcp-requests.jsonl')
for (const f of [framesFile, mcpLog]) if (existsSync(f)) rmSync(f)
const mcpServer = join(here, 'k6-whoami-mcp.mjs')

// Fixture identities (not credentials). One per transport so the MCP log shows which entry was used.
const HTTP_NAME = 'k6_http', STDIO_NAME = 'k6_stdio'
const HTTP_ID = `k6-http-${id}`, STDIO_ID = `k6-stdio-${id}`
const httpEntry = { type: 'http', name: HTTP_NAME, url: `http://127.0.0.1:${port}/mcp`, headers: [{ name: 'X-K6-Probe-Identity', value: HTTP_ID }] }
const stdioEntry = { name: STDIO_NAME, command: process.execPath, args: [mcpServer, 'stdio', id, mcpLog], env: [{ name: 'K6_PROBE_IDENTITY', value: STDIO_ID }] }

const children = []
children.push(spawn(process.execPath, [mcpServer, 'http', String(port), mcpLog], { stdio: 'ignore' }))

// Kernel patterns (Bearer / mcp_<hex> / memory tokens) plus provider API keys, including the masked form
// upstream error messages echo back ("sk-4d60d****0271" still leaks a prefix and suffix).
const scrub = s => redactText(s)
  .replace(/\bsk-[A-Za-z0-9_-]*\*{3,}[A-Za-z0-9_-]*/g, 'sk-<redacted:masked>')
  .replace(/\bsk-[A-Za-z0-9_-]{20,}/g, 'sk-<redacted>')

let frameNo = 0
function frame(dir, obj) {
  frameNo++
  appendFileSync(framesFile, scrub(JSON.stringify({ n: frameNo, dir, at: new Date().toISOString(), frame: obj })) + '\n', { mode: 0o600 })
  return frameNo
}

const agent = spawn(cmd[0], cmd.slice(1), { cwd: agentCwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env } })
children.push(agent)
let stderrTail = ''
agent.stderr.on('data', d => { stderrTail = (stderrTail + d.toString()).slice(-6000) })
let exited = null
agent.on('exit', (code, signal) => { exited = { code, signal } })
agent.on('error', err => { exited = { error: err.message } })

let nextId = 1
const pending = new Map()
const responseLine = new Map() // request id -> frames.jsonl line of the response
const updates = [] // { line, params }
const permissionRequests = []
const unhandledClientRequests = []
function send(obj) { const n = frame('client->agent', obj); agent.stdin.write(JSON.stringify(obj) + '\n'); return n }
function request(method, params, timeoutMs) {
  const rid = nextId++
  const line = send({ jsonrpc: '2.0', id: rid, method, params })
  return new Promise((res, rej) => {
    const t = setTimeout(() => { pending.delete(rid); rej(Object.assign(new Error(`${method} timed out after ${timeoutMs}ms`), { requestLine: line })) }, timeoutMs)
    pending.set(rid, {
      res: v => { clearTimeout(t); res({ result: v, requestLine: line, responseLine: responseLine.get(rid) }) },
      rej: e => { clearTimeout(t); rej(Object.assign(e, { requestLine: line, responseLine: responseLine.get(rid) })) },
    })
  })
}

createInterface({ input: agent.stdout }).on('line', line => {
  if (!line.trim()) return
  let msg
  try { msg = JSON.parse(line) } catch { frame('agent->client(raw)', line); return }
  const n = frame('agent->client', msg)
  if (msg.id !== undefined && msg.method === undefined && pending.has(msg.id)) {
    responseLine.set(msg.id, n)
    const p = pending.get(msg.id); pending.delete(msg.id)
    msg.error ? p.rej(Object.assign(new Error(msg.error.message), { rpc: msg.error })) : p.res(msg.result)
    return
  }
  if (msg.method === 'session/update') { updates.push({ line: n, params: msg.params }); return }
  if (msg.method === 'session/request_permission' && msg.id !== undefined) {
    const o = msg.params?.options || []
    const opt = o.find(x => x.kind === 'allow_once') || o.find(x => /allow/.test(x.kind || '')) || o[0]
    permissionRequests.push({ line: n, title: msg.params?.toolCall?.title, chosen: opt?.optionId })
    send({ jsonrpc: '2.0', id: msg.id, result: { outcome: opt ? { outcome: 'selected', optionId: opt.optionId } : { outcome: 'cancelled' } } })
    return
  }
  if (msg.id !== undefined && msg.method) {
    unhandledClientRequests.push({ line: n, method: msg.method })
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `probe client does not implement ${msg.method}` } })
  }
})

const sleep = ms => new Promise(r => setTimeout(r, ms))
const readMcp = () => existsSync(mcpLog)
  ? readFileSync(mcpLog, 'utf8').split('\n').map((l, i) => ({ line: i + 1, l })).filter(x => x.l.trim()).map(x => ({ line: x.line, ...JSON.parse(x.l) }))
  : []
const errInfo = e => ({ message: e.message, rpc: e.rpc, requestLine: e.requestLine, responseLine: e.responseLine })

const probe = { id, command: cmd, agentCwd, startedAt: new Date().toISOString(), sessions: [] }
const cleanup = () => { for (const c of children) { try { c.kill('SIGTERM') } catch {} } }
process.on('exit', cleanup)

try {
  await sleep(500)
  const init = await request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'infinite-code-k6-probe', version: '0.0.1' },
  }, 120000)
  probe.initialize = {
    requestLine: init.requestLine, responseLine: init.responseLine,
    protocolVersion: init.result.protocolVersion,
    agentInfo: init.result.agentInfo ?? null,
    agentCapabilities: init.result.agentCapabilities ?? null,
    mcpCapabilities: init.result.agentCapabilities?.mcpCapabilities ?? null,
    authMethods: init.result.authMethods ?? null,
  }

  // Try both transports in one session; on rejection measure each transport alone.
  const attempts = [[httpEntry, stdioEntry], [httpEntry], [stdioEntry]]
  for (const servers of attempts) {
    const label = servers.map(s => s.name).join('+')
    const s = { servers: label }
    probe.sessions.push(s)
    try {
      const r = await request('session/new', { cwd: agentCwd, mcpServers: servers }, 180000)
      Object.assign(s, { ok: true, sessionId: r.result.sessionId, requestLine: r.requestLine, responseLine: r.responseLine })
    } catch (e) { Object.assign(s, { ok: false, error: errInfo(e) }); continue }
    await sleep(3000)
    const names = servers.map(x => `\`${x.name}\``).join(' and ')
    const ask = `This is an automated connectivity probe. Call the MCP tool \`whoami\` on the MCP server ${names} (one call per server, no arguments). Then reply with the exact text each call returned, one line per server, prefixed by the server name. If a server or tool is not available to you, write "<server>: MISSING". Do nothing else: no files, no shell commands.`
    try {
      const r = await request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: ask }] }, promptTimeoutMs)
      const mine = updates.filter(u => u.params?.sessionId === s.sessionId)
      s.prompt = {
        requestLine: r.requestLine, responseLine: r.responseLine, stopReason: r.result.stopReason,
        usage: r.result.usage ?? null,
        updateKinds: [...new Set(mine.map(u => u.params.update?.sessionUpdate))],
        toolCalls: mine.filter(u => /^tool_call/.test(u.params.update?.sessionUpdate || ''))
          .map(u => ({ line: u.line, kind: u.params.update.sessionUpdate, toolCallId: u.params.update.toolCallId, title: u.params.update.title, status: u.params.update.status })),
        text: mine.filter(u => u.params.update?.sessionUpdate === 'agent_message_chunk').map(u => u.params.update.content?.text || '').join(''),
      }
    } catch (e) { s.prompt = { ok: false, error: errInfo(e) } }
    break // one accepted session is the measurement; remaining attempts only run on rejection
  }
  probe.ok = true
} catch (e) {
  probe.ok = false
  probe.error = errInfo(e)
}
await sleep(500)

// Conclusions come from the MCP servers' own logs.
const mcp = readMcp()
const calls = t => mcp.filter(r => r.transport === t && r.method === 'tools/call' && r.toolName === 'whoami')
const seen = t => mcp.filter(r => r.transport === t && r.method)
const conclude = (t, identity) => {
  const c = calls(t)
  return {
    pass: c.length > 0 && c.every(r => r.identity === identity),
    toolsCallLines: c.map(r => r.line),
    firstRequestLines: seen(t).slice(0, 3).map(r => `${r.line}:${r.method}`),
    identitySeen: [...new Set(c.map(r => r.identity))],
  }
}
probe.capabilities = { httpMcp: conclude('http', HTTP_ID), stdioMcp: conclude('stdio', STDIO_ID) }
probe.permissionRequests = permissionRequests
probe.unhandledClientRequests = unhandledClientRequests
probe.frames = frameNo
probe.agentExit = exited
probe.stderrTail = scrub(stderrTail).split('\n').slice(-40).join('\n')
probe.finishedAt = new Date().toISOString()
writeFileSync(join(outDir, 'probe.json'), JSON.stringify(probe, null, 2) + '\n', { mode: 0o600 })
console.log(JSON.stringify({ id, ok: probe.ok, initialize: probe.initialize?.agentInfo, sessions: probe.sessions.map(s => ({ servers: s.servers, ok: s.ok, stopReason: s.prompt?.stopReason, err: s.error?.message || s.prompt?.error?.message })), capabilities: probe.capabilities }, null, 2))
cleanup()
await flushAndExit(probe.ok ? 0 : 1)
