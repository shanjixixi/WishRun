#!/usr/bin/env node
// When does real Hermes fetch tools/list from the per-session MCP server? Measures the rule the adapter's MCP
// self-check is built on (src/harness/acp/adapter.mjs, `mcpListed`):
//   1. session/new → is tools/list in by the time the response arrives?
//   2. kill -9 the agent, session/resume → is tools/list fetched again? and do the tools still work (tools/call)?
//
// Usage: node scripts/probe-mcp-listed-hermes.mjs [--out evidence/k6/20261209-k6-1-g13/mcp-listed.json]
// The adapter here runs WITHOUT mcpListed, so the probe observes Hermes, not the self-check.
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { createHermesAcpAdapter } from '../src/adapters/hermes-acp.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'

const root = resolve(new URL('..', import.meta.url).pathname)
const argv = process.argv.slice(2)
const out = resolve(root, argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : 'evidence/k6/20261209-k6-1-g13/mcp-listed.json')
const log = { info() {}, warn() {}, error() {} }
const calls = []
const bridge = createMcpBridge({
  tools: new Map([['whoami', { name: 'whoami', description: 'Return the probe identity', execute: async () => { calls.push(new Date().toISOString()); return { ok: true, content: 'identity=K61-PROBE' } } }]]),
  makeRun: identity => ({ identity }), log,
})
const { port } = await bridge.listen(0, '127.0.0.1')
const token = bridge.issueToken({ sessionId: 'k1' })
const servers = [{ type: 'http', name: 'infinite-code', url: `http://127.0.0.1:${port}/mcp/${token}`, headers: [] }]
const adapter = createHermesAcpAdapter({ cwd: process.cwd(), log })
const sleep = ms => new Promise(r => setTimeout(r, ms))
const result = { startedAt: new Date().toISOString(), harness: null, steps: [] }
try {
  let since = Date.now()
  await adapter.createSession({ sessionId: 'k1', cwd: process.cwd(), mcpServers: servers })
  result.harness = adapter.agentInfo
  const atReturn = bridge.toolsListedSince('k1', since)
  await sleep(3000)
  result.steps.push({ step: 'session/new', toolsListedByResponse: atReturn, toolsListedWithin3s: bridge.toolsListedSince('k1', since) })

  const pid = adapter.pid
  process.kill(pid, 'SIGKILL')
  await sleep(500)
  since = Date.now()
  await adapter.createSession({ sessionId: 'k1', cwd: process.cwd(), mcpServers: servers }) // → session/resume
  const resumedAt = bridge.toolsListedSince('k1', since)
  await sleep(3000)
  result.steps.push({ step: 'kill -9 + session/resume', killedPid: pid, newPid: adapter.pid, toolsListedByResponse: resumedAt, toolsListedWithin3s: bridge.toolsListedSince('k1', since) })

  const seen = []
  adapter.onUpdate(e => { if (e.type === 'tool.started') seen.push(e.name) })
  const r = await adapter.prompt('k1', 'Call the whoami tool of the infinite-code MCP server now and reply with exactly what it returned.')
  result.steps.push({ step: 'prompt after resume', stopReason: r.stopReason, toolsStarted: seen, bridgeToolCalls: calls.length, toolsListedDuringPrompt: bridge.toolsListedSince('k1', since) })
} catch (err) {
  result.error = String(err?.message || err)
  process.exitCode = 1
} finally {
  await adapter.dispose()
  await bridge.close()
}
result.finishedAt = new Date().toISOString()
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify(result, null, 2))
