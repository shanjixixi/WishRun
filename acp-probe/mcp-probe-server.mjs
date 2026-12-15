#!/usr/bin/env node
// Minimal MCP probe server used only by the ACP per-session injection test (#253).
// Two transports, one tool `whoami` that echoes the credential this connection was opened with:
//   node mcp-probe-server.mjs http <port> <logFile>   -> Streamable-HTTP (JSON responses), credential = Authorization header
//   node mcp-probe-server.mjs stdio <label> <logFile> -> stdio (newline JSON), credential = env PROBE_MCP_TOKEN
// Every request is appended to <logFile> as one JSON line so the test can see which token reached which server.
import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const [mode, arg, logFile] = process.argv.slice(2)

function log(entry) {
  appendFileSync(logFile, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
}

function handle(msg, credential) {
  if (msg.id === undefined || msg.id === null) return null // notification
  switch (msg.method) {
    case 'initialize':
      return { jsonrpc: '2.0', id: msg.id, result: {
        protocolVersion: msg.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'infinite-code-mcp-probe', version: '0.0.1' },
      } }
    case 'tools/list':
      return { jsonrpc: '2.0', id: msg.id, result: { tools: [{
        name: 'whoami',
        description: 'Return the credential this MCP connection was opened with (probe for per-session identity).',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }] } }
    case 'tools/call':
      return { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `credential=${credential}` }] } }
    case 'ping':
      return { jsonrpc: '2.0', id: msg.id, result: {} }
    default:
      return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } }
  }
}

if (mode === 'http') {
  const port = Number(arg)
  const server = createServer((req, res) => {
    const credential = String(req.headers.authorization || '(none)')
    if (req.method !== 'POST') {
      log({ transport: 'http', port, httpMethod: req.method, credential })
      res.writeHead(405).end()
      return
    }
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      let msg
      try { msg = JSON.parse(body) } catch { res.writeHead(400).end(); return }
      const batch = Array.isArray(msg) ? msg : [msg]
      const out = []
      for (const m of batch) {
        log({ transport: 'http', port, method: m.method, credential, toolName: m.params?.name })
        const r = handle(m, credential)
        if (r) out.push(r)
      }
      if (!out.length) { res.writeHead(202).end(); return }
      res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `probe-${port}` })
      res.end(JSON.stringify(Array.isArray(msg) ? out : out[0]))
    })
  })
  server.listen(port, '127.0.0.1', () => log({ transport: 'http', port, event: 'listening' }))
} else if (mode === 'stdio') {
  const credential = String(process.env.PROBE_MCP_TOKEN || '(none)')
  log({ transport: 'stdio', label: arg, event: 'spawned', credential, pid: process.pid })
  const rl = createInterface({ input: process.stdin })
  rl.on('line', line => {
    if (!line.trim()) return
    let msg
    try { msg = JSON.parse(line) } catch { return }
    log({ transport: 'stdio', label: arg, method: msg.method, credential, toolName: msg.params?.name })
    const r = handle(msg, credential)
    if (r) process.stdout.write(JSON.stringify(r) + '\n')
  })
} else {
  console.error('usage: mcp-probe-server.mjs http <port> <log> | stdio <label> <log>')
  process.exit(2)
}
