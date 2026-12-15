#!/usr/bin/env node
// Scan / redact credentials in committed evidence files.
//
//   node scripts/redact-evidence.mjs            # scan only; exit 1 if any unredacted credential is found
//   node scripts/redact-evidence.mjs --write    # rewrite files in place, then rescan
//   node scripts/redact-evidence.mjs --dir evidence --json
//
// Rules (substring replacement only; no line is ever added or removed):
//   R1 MCP bridge session token  mcp_<hex 6..36>[…]   -> mcp_<redacted:S<n>>
//        n = order of first appearance; files named acp-frames.jsonl are read first, so n follows the
//        session/new order. No hash is kept: the committed values are 6 random hex chars, a hash of
//        that would be brute-forced in seconds.
//   R2 memory token              (mat|mct|mrt).<8+ chars>  -> $1.<redacted>
//   R3 Bearer / <PREFIX>_MCP_TOKEN env values that do NOT appear as string literals in acp-probe/*.mjs
//        -> <redacted:B<n>>. Values that are literals in acp-probe source are fixtures written by
//        the probe itself (e.g. `Bearer tok-S1`), not credentials, and are reported but kept.
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, relative, basename } from 'node:path'
// Same patterns the kernel applies before writing frame logs / harness stderr (G17).
import { MCP_TOKEN_RE as MCP_RE, MEMORY_TOKEN_RE as MEM_RE, BEARER_RE } from '../src/shared/redact.mjs'

const argv = process.argv.slice(2)
const WRITE = argv.includes('--write')
const JSON_OUT = argv.includes('--json')
const root = process.cwd()
const dir = argv.includes('--dir') ? argv[argv.indexOf('--dir') + 1] : 'evidence'

const ENVTOK_RE = /("[A-Z][A-Z0-9]*_MCP_TOKEN",\s*"value":\s*")([^"<][^"]*)(")/g

const fixtureSrc = existsSync(join(root, 'acp-probe'))
  ? readdirSync(join(root, 'acp-probe')).filter(f => f.endsWith('.mjs')).map(f => readFileSync(join(root, 'acp-probe', f), 'utf8')).join('\n')
  : ''
const isFixture = v => fixtureSrc.includes(`'${v}'`) || fixtureSrc.includes(`Bearer ${v}'`) || fixtureSrc.includes(`"${v}"`)

function walk(d) {
  const out = []
  for (const name of readdirSync(d)) {
    const p = join(d, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else out.push(p)
  }
  return out
}
const isText = p => !/\.(png|jpe?g|gif|webp|ico|pdf|zip|gz)$/i.test(p)
const files = walk(join(root, dir)).filter(isText)
  .sort((a, b) => (basename(b) === 'acp-frames.jsonl') - (basename(a) === 'acp-frames.jsonl') || a.localeCompare(b))

const mcpLabels = new Map()
const bearerLabels = new Map()
const hits = [] // { file, rule, line, label, len, kept }

for (const file of files) {
  const before = readFileSync(file, 'utf8')
  const lines = before.split('\n')
  const rel = relative(root, file)
  const out = lines.map((line, i) => {
    let l = line.replace(MCP_RE, m => {
      const core = m.replace(/…$/, '')
      if (!mcpLabels.has(core)) mcpLabels.set(core, `S${mcpLabels.size + 1}`)
      const label = mcpLabels.get(core)
      hits.push({ file: rel, line: i + 1, rule: 'R1', label, len: core.length, truncated: m.endsWith('…'), kept: false })
      return `mcp_<redacted:${label}>`
    })
    l = l.replace(MEM_RE, (m, kind) => {
      hits.push({ file: rel, line: i + 1, rule: 'R2', label: kind, len: m.length, kept: false })
      return `${kind}.<redacted>`
    })
    const bearer = v => {
      if (isFixture(v)) { hits.push({ file: rel, line: i + 1, rule: 'R3', label: `fixture:${v}`, len: v.length, kept: true }); return null }
      if (!bearerLabels.has(v)) bearerLabels.set(v, `B${bearerLabels.size + 1}`)
      hits.push({ file: rel, line: i + 1, rule: 'R3', label: bearerLabels.get(v), len: v.length, kept: false })
      return `<redacted:${bearerLabels.get(v)}>`
    }
    l = l.replace(BEARER_RE, (m, v) => { const r = bearer(v); return r === null ? m : `Bearer ${r}` })
    l = l.replace(ENVTOK_RE, (m, a, v, c) => { const r = bearer(v); return r === null ? m : `${a}${r}${c}` })
    return l
  })
  const after = out.join('\n')
  if (WRITE && after !== before) {
    if (out.length !== lines.length) throw new Error(`line count changed in ${rel}`)
    writeFileSync(file, after)
  }
}

const open = hits.filter(h => !h.kept)
const summary = {
  dir, mode: WRITE ? 'write' : 'scan', files: files.length,
  unredacted: open.length, fixturesKept: hits.length - open.length,
  byRule: Object.fromEntries(['R1', 'R2', 'R3'].map(r => [r, open.filter(h => h.rule === r).length])),
  mcpSessions: [...mcpLabels.entries()].map(([core, label]) => ({ label, storedLen: core.length, occurrences: open.filter(h => h.label === label).length })),
}
if (JSON_OUT) console.log(JSON.stringify({ summary, hits }, null, 2))
else {
  for (const h of hits) console.log(`${h.kept ? 'keep' : (WRITE ? 'redacted' : 'FOUND')}\t${h.rule}\t${h.file}:${h.line}\t${h.label}\tlen=${h.len}${h.truncated ? '+…' : ''}`)
  console.log(JSON.stringify(summary))
}
process.exitCode = !WRITE && open.length ? 1 : 0
