#!/usr/bin/env node
// K6-0 probe MCP server: one tool `whoami` that echoes the identity this connection was opened with.
// Written for scripts/harness-acp-probe.mjs; every request it sees is appended to <logFile> as one JSON line,
// so evidence of "the harness really called the tool" comes from this process, not from the model's reply.
//
//   node scripts/k6-whoami-mcp.mjs http <port> <logFile>    Streamable HTTP (JSON responses);
//                                                         identity = header X-K6-Probe-Identity
//   node scripts/k6-whoami-mcp.mjs stdio <label> <logFile>  stdio (newline JSON); identity = env K6_PROBE_IDENTITY
//
// Identities are fixed fixture strings chosen by the probe (not credentials), and deliberately not shaped like
// `Bearer …` / `mcp_<hex>` so the evidence redaction gate has nothing to strip.
import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [mode, arg, logFile] = process.argv.slice(2)
const log = entry => appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', { mode: 0o600 })

function handle(msg, identity) {
  if (msg.id === undefined || msg.id === null) return null // notification
  switch (msg.method) {
    case 'initialize':
      return { jsonrpc: '2.0', id: msg.id, result: {
        protocolVersion: msg.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'k6-whoami-probe', version: '0.0.1' },
      } }
    case 'tools/list':
      return { jsonrpc: '2.0', id: msg.id, result: { tools: [{
        name: 'whoami',
        description: 'Return the identity this MCP connection was opened with (K6-0 per-session MCP probe).',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }] } }
    case 'tools/call':
      return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `identity=${identity}` }] } }
    case 'ping':
      return { jsonrpc: '2.0', id: msg.id, result: {} }
    default:
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } }
  }
}

if (mode === 'http') {
  const port = Number(arg)
  const server = createServer((req, res) => {
    const identity = String(req.headers['x-k6-probe-identity'] || '(none)')
    if (req.method !== 'POST') {
      log({ transport: 'http', port, httpMethod: req.method, path: req.url, identity })
      res.writeHead(405).end()
      return
    }
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      let msg
      try { msg = JSON.parse(body) } catch { log({ transport: 'http', port, event: 'bad-json' }); res.writeHead(400).end(); return }
      const batch = Array.isArray(msg) ? msg : [msg]
      const out = []
      for (const m of batch) {
        log({ transport: 'http', port, path: req.url, method: m.method, identity, toolName: m.params?.name })
        const r = handle(m, identity)
        if (r) out.push(r)
      }
      if (!out.length) { res.writeHead(202).end(); return }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `k6-probe-${port}` })
      res.end(JSON.stringify(Array.isArray(msg) ? out : out[0]))
    })
  })
  server.listen(port, '127.0.0.1', () => log({ transport: 'http', port, event: 'listening' }))
} else if (mode === 'stdio') {
  const identity = String(process.env.K6_PROBE_IDENTITY || '(none)')
  log({ transport: 'stdio', label: arg, event: 'spawned', identity, pid: process.pid })
  createInterface({ input: process.stdin }).on('line', line => {
    if (!line.trim()) return
    let msg
    try { msg = JSON.parse(line) } catch { return }
    log({ transport: 'stdio', label: arg, method: msg.method, identity, toolName: msg.params?.name })
    const r = handle(msg, identity)
    if (r) process.stdout.write(JSON.stringify(r) + '\n')
  })
} else {
  console.error('usage: k6-whoami-mcp.mjs http <port> <log> | stdio <label> <log>')
  process.exit(2)
}
