#!/usr/bin/env node
// Probe one real `hermes acp` session's tool table under the active default Hermes profile.
//
// Starts the kernel's Hermes ACP adapter exactly as main.mjs does (inheriting process HERMES_HOME / ~/.hermes),
// opens one session with no per-session MCP servers, and records three things the engine itself writes:
//   1. `/tools`      — the session's visible tools, answered by the owning gateway (session.info)
//   2. tool_search   — one real call of Hermes' deferred-tool search for global MCP names (opt-in via --search)
//   3. agent.log     — Hermes' own `tools.deferral: … N deferred` line(s) written during this probe
// Output: one JSON line on stdout. Exit 0 always; the caller judges the numbers.
//
// Usage: node scripts/probe-tool-table.mjs [--label <name>] [--search]
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHermesAcpAdapter } from '../src/adapters/hermes-acp.mjs'

const argv = process.argv.slice(2)
const argOf = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null }
const label = argOf('--label') || 'default'
// The tool_search step depends on the model choosing to call it, so it is opt-in;
// the deferral log line is the engine's own count and needs no model cooperation.
const doSearch = argv.includes('--search')

const activeHermesHome = resolve(String(process.env.HERMES_HOME || '').trim() || join(homedir(), '.hermes'))
const logFiles = [join(activeHermesHome, 'logs', 'agent.log')]
const offsets = Object.fromEntries(logFiles.map(f => [f, existsSync(f) ? statSync(f).size : 0]))

const notes = []
const log = { info: m => notes.push(String(m)), warn: m => notes.push(String(m)), error: m => notes.push(String(m)), debug: () => {} }
const adapter = createHermesAcpAdapter({ cwd: process.cwd(), log })
let text = ''
const tools = []
adapter.onUpdate(e => {
  if (e.type === 'text.delta') text += e.text
  if (e.type === 'tool.started') tools.push({ name: e.name, input: e.input })
  if (e.type === 'tool.completed' || e.type === 'tool.failed') tools.push({ done: e.type, text: String(e.result?.text || e.error || '') })
})

const out = { label, hermesHome: activeHermesHome.replace(homedir(), '~'), startedAt: new Date().toISOString() }
try {
  await adapter.start()
  const s = await adapter.createSession({ sessionId: 'probe', cwd: process.cwd(), mcpServers: [] })
  out.acpSessionId = s.sessionId
  text = ''
  await adapter.prompt('probe', '/tools')
  out.toolsHeader = text.split('\n')[0]
  out.toolsVisibleMcp = (text.match(/\bmcp__\S+/g) || []).length
  if (doSearch) {
    text = ''
    tools.length = 0
    await adapter.prompt('probe', 'Call tool_search exactly once with queries ["code search", "todo memory", "binary analysis", "plan board"] and limit 5. Then reply with the word DONE. Do not call any other tool.')
    const results = tools.filter(t => t.done).map(t => t.text).join('\n')
    out.toolEvents = tools.filter(t => t.name).map(t => t.name)
    out.searchReply = text.slice(0, 300)
    out.toolSearchCalled = tools.some(t => /tool_search/i.test(t.name || ''))
    out.toolSearchResultChars = results.length
    out.toolSearchMcpNames = [...new Set(results.match(/mcp__[A-Za-z0-9_]+/g) || [])].sort()
    out.toolSearchGlobalHits = out.toolSearchMcpNames.filter(n => n.startsWith('mcp__') && !n.startsWith('mcp__editor_'))
    const total = results.match(/"total_available"\s*:\s*(\d+)/)
    out.toolSearchTotalAvailable = total ? Number(total[1]) : null
  }
} catch (err) {
  out.error = String(err?.message || err)
} finally {
  await adapter.dispose().catch(() => {})
}
await new Promise(r => setTimeout(r, 1500))
out.deferralLog = []
for (const f of logFiles) {
  if (!existsSync(f)) continue
  const buf = readFileSync(f)
  const fresh = buf.subarray(Math.min(offsets[f], buf.length)).toString('utf8')
  for (const line of fresh.split('\n')) if (/tools\.deferral: tool_search activated/.test(line)) out.deferralLog.push({ file: f.replace(homedir(), '~'), line: line.slice(0, 220) })
}
console.log(JSON.stringify(out))
