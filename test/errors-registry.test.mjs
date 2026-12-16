// E2/E3 locks: the error-code registry (src/shared/errors.mjs) matches docs/errors.md and every code literal in
// src/, and the kernel's version comes from package.json only (src/shared/version.mjs) and reaches the wire.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { ERRORS, ERROR_CODES, MAX_REMEDY_LENGTH } from '../src/shared/errors.mjs'
import { VERSION } from '../src/shared/version.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createAcpClient } from '../src/acp/client.mjs'

const root = new URL('../', import.meta.url)
const read = rel => readFileSync(new URL(rel, root), 'utf8')
const pkg = JSON.parse(read('package.json'))
const REGISTRY_FILE = 'src/shared/errors.mjs'
const key = e => JSON.stringify([e.name, String(e.code), e.kind, e.meaning, e.remedy, e.firstSeen])

function parseDocTable() {
  const rows = []
  for (const line of read('docs/errors.md').split('\n')) {
    if (!line.startsWith('|')) continue
    const cells = line.split('|').slice(1, -1).map(c => c.trim())
    if (cells[0] === '稳定名' || /^-+$/.test(cells[0])) continue
    const [name, code, kind, meaning, remedy, firstSeen] = cells
    rows.push({ name, code, kind, meaning, remedy, firstSeen })
  }
  return rows
}

// Every error-code literal in src/ (registry file excluded), scanned in sorted path order, then by line:
//   numeric: object key `code: <n>` / assignment `x.code = <n>`, plus any bare JSON-RPC literal (-32xxx) such as `|| -32603`
//   string:  `code: 'UPPER_CASE'` / `x.code = 'UPPER_CASE'`
// A ternary like `error.code : 1` (a process exit status) is neither form and is not a code.
const CODE_AT = String.raw`(?:(?<![\w.])code:\s*|\.code\s*=(?!=)\s*)`
function scanSource() {
  const files = readdirSync(new URL('src/', root), { recursive: true })
    .map(f => `src/${String(f).split('\\').join('/')}`)
    .filter(f => f.endsWith('.mjs') && f !== REGISTRY_FILE)
    .sort()
  const hits = []
  for (const file of files) {
    read(file).split('\n').forEach((text, i) => {
      const at = `${file}:${i + 1}`
      const seen = new Set()
      for (const m of text.matchAll(new RegExp(String.raw`${CODE_AT}(-?\d+)\b`, 'g'))) seen.add(Number(m[1]))
      for (const m of text.matchAll(/(?<![\w.])(-32\d{3})\b/g)) seen.add(Number(m[1]))
      for (const m of text.matchAll(new RegExp(String.raw`${CODE_AT}['"]([A-Z][A-Z0-9_]*)['"]`, 'g'))) seen.add(m[1])
      for (const code of seen) hits.push({ code, at })
    })
  }
  return hits
}

test('E2: registry entries are well-formed and unique', () => {
  assert.ok(ERRORS.length > 0)
  assert.equal(new Set(ERRORS.map(e => e.name)).size, ERRORS.length, 'names are unique')
  assert.equal(new Set(ERRORS.map(e => e.code)).size, ERRORS.length, 'values are unique')
  for (const e of ERRORS) {
    assert.match(e.name, /^[A-Z][A-Z0-9_]*$/, `${e.name}: stable name is UPPER_SNAKE`)
    assert.ok(e.kind === 'jsonrpc' ? Number.isInteger(e.code) : (e.kind === 'internal' && typeof e.code === 'string'), `${e.name}: kind matches value type`)
    assert.ok(e.meaning && !e.meaning.includes('|'), `${e.name}: meaning present and table-safe`)
    assert.equal(typeof e.remedy, 'string', `${e.name}: remedy is a string`)
    assert.ok(e.remedy.trim().length > 0 && !e.remedy.includes('|'), `${e.name}: remedy non-empty and table-safe`)
    assert.ok(e.remedy.length <= MAX_REMEDY_LENGTH, `${e.name}: remedy <= ${MAX_REMEDY_LENGTH} chars (got ${e.remedy.length})`)
    assert.match(e.firstSeen, /^src\/.+\.mjs:\d+$/, `${e.name}: firstSeen is file:line`)
    assert.equal(ERROR_CODES[e.name], e.code)
  }
})

test('E2: wire values the business layer branches on are pinned', () => {
  // Changing any of these breaks callers (e.g. runtime.test asserts -32001 for a rejected token).
  assert.deepEqual(
    Object.fromEntries(ERRORS.filter(e => e.kind === 'jsonrpc').map(e => [e.name, e.code])),
    { MCP_TOKEN_INVALID: -32001, ACP_SESSION_NOT_FOUND: -32002, METHOD_NOT_FOUND: -32601, INVALID_PARAMS: -32602, INTERNAL_ERROR: -32603, PARSE_ERROR: -32700 },
  )
})

test('E2: errors.mjs and docs/errors.md list the same entries, field for field', () => {
  const doc = parseDocTable()
  assert.equal(doc.length, ERRORS.length, 'same row count')
  assert.deepEqual(new Set(doc.map(key)), new Set(ERRORS.map(key)))
})

test('E2: every code literal in src/ is registered, each entry is used, and firstSeen is the first occurrence', () => {
  const hits = scanSource()
  const registered = new Map(ERRORS.map(e => [e.code, e]))
  const unregistered = hits.filter(h => !registered.has(h.code))
  assert.deepEqual(unregistered, [], 'register new codes in src/shared/errors.mjs and docs/errors.md')
  for (const e of ERRORS) {
    const first = hits.find(h => h.code === e.code)
    assert.ok(first, `${e.name} (${e.code}) no longer appears in src/; remove it or fix the scan`)
    assert.equal(e.firstSeen, first.at, `${e.name}: firstSeen must point at the first occurrence`)
  }
})

test('E3: VERSION comes from package.json and src/ has no hard-coded copy of it', () => {
  assert.equal(typeof pkg.version, 'string')
  assert.equal(VERSION, pkg.version)
  const files = readdirSync(new URL('src/', root), { recursive: true }).map(String).filter(f => f.endsWith('.mjs'))
  for (const f of files) {
    assert.ok(!read(`src/${f}`).includes(`'${pkg.version}'`), `src/${f} hard-codes the version string`)
  }
})

test('E3: MCP serverInfo.version on the wire equals package.json version', async () => {
  const bridge = createMcpBridge({ tools: new Map(), makeRun: identity => ({ identity }), log: { info() {}, warn() {}, error() {} } })
  const { port } = await bridge.listen(0)
  try {
    const token = bridge.issueToken({ sessionId: 's1' })
    for (const method of ['initialize', 'server/discover']) {
      const res = await fetch(`http://127.0.0.1:${port}/mcp/${token}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }) })
      const body = await res.json()
      assert.equal(body.result.serverInfo.version, pkg.version, `${method} reports the package version`)
    }
  } finally { await bridge.close() }
})

// A real child process that answers every request by echoing its params back.
const ECHO_AGENT = `
const rl = require('node:readline').createInterface({ input: process.stdin })
rl.on('line', line => { const f = JSON.parse(line); if (f.id !== undefined && f.method) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: f.id, result: { echo: f.params } }) + '\\n') })
`

test('E3: ACP initialize sends clientInfo.version equal to package.json version (real child process)', async () => {
  const client = createAcpClient({ command: process.execPath, args: ['-e', ECHO_AGENT], log: { info() {}, warn() {}, error() {} } })
  try {
    await client.start()
    const result = await client.initialize()
    assert.deepEqual(result.echo.clientInfo, { name: 'infinite-code-kernel', version: pkg.version })
  } finally { await client.dispose() }
})
