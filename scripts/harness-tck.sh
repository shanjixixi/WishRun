#!/bin/bash
# K6-0 harness probe: run acp-tck and the per-session MCP probe against one third-party ACP harness.
#
#   bash scripts/harness-tck.sh <id>          id = codex-acp | claude-acp (alias: claude-agent-acp)
#
# Output (fixed layout): evidence/k6/<YYYYMMDD Beijing>-probe/<id>/{tck.json, frames.jsonl, mcp-requests.jsonl, MANIFEST.json}
# plus tck.log (acp-tck console) and probe.json (raw probe summary that MANIFEST.json is built from).
#
# Installs: adapters go to `npm install --prefix $K6_SCRATCH/npm` and acp-tck runs through uvx with
# UV_CACHE_DIR/UV_TOOL_DIR under $K6_SCRATCH. Nothing is installed globally.
#
# Auth (measured, see MANIFEST.auth):
#   native  (default)  the harness uses the operator's own ~/.codex / ~/.claude login as-is.
#   relay   (K6_MODEL_BASE_URL + K6_MODEL_KEY + K6_MODEL set)  the harness gets an isolated config home under
#           $K6_SCRATCH (CODEX_HOME / CLAUDE_CONFIG_DIR) that points at an OpenAI-Responses / Anthropic-Messages
#           compatible endpoint. K6_MODEL_BASE_URL ends in /v1. The key only travels in the child env and every
#           occurrence of its value is stripped from the evidence before the script exits.
# Env knobs: K6_SCRATCH (default $TMPDIR/k6-0), K6_DATE (default: today in Asia/Shanghai), K6_TCK_TIMEOUT (s, 180),
#            K6_TCK_TEST_TIMEOUT (s, 300), K6_SKIP_TCK=1, K6_SKIP_PROBE=1.
set -u -o pipefail

ID="${1:-}"
case "$ID" in
  codex-acp)                  PKG=@agentclientprotocol/codex-acp;        VER=2.13.0;  BIN=codex-acp;        PORT=47911 ;;
  claude-acp|claude-agent-acp) ID=claude-acp; PKG=@agentclientprotocol/claude-agent-acp; VER=0.115.1; BIN=claude-agent-acp; PORT=47912 ;;
  *) echo "usage: $0 codex-acp|claude-acp" >&2; exit 2 ;;
esac
TCK_REF=v0.5.0

REPO="$(cd "$(dirname "$0")/.." && pwd)"
SCRATCH="${K6_SCRATCH:-${TMPDIR:-/tmp}/k6-0}"
SCRATCH="${SCRATCH%/}"
DAY="${K6_DATE:-$(TZ=Asia/Shanghai date +%Y%m%d)}"
OUT="$REPO/evidence/k6/${DAY}-probe/$ID"
WORK="$SCRATCH/work/$ID"
mkdir -p "$OUT" "$WORK" "$SCRATCH/npm" "$SCRATCH/npm-cache"
STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
log() { echo "[harness-tck $ID] $*" >&2; }

# ---- 1. install (temporary prefix only) -------------------------------------------------------------
PKG_JSON="$SCRATCH/npm/node_modules/$PKG/package.json"
if [ ! -f "$PKG_JSON" ] || [ "$(node -p "require('$PKG_JSON').version")" != "$VER" ]; then
  log "npm install --prefix $SCRATCH/npm $PKG@$VER"
  npm install --prefix "$SCRATCH/npm" --cache "$SCRATCH/npm-cache" --no-audit --no-fund "$PKG@$VER" >&2 || { log "install failed"; exit 1; }
fi
AGENT="$SCRATCH/npm/node_modules/.bin/$BIN"
[ -x "$AGENT" ] || { log "missing $AGENT"; exit 1; }

# ---- 2. auth mode -----------------------------------------------------------------------------------
AUTH_MODE=native
if [ -n "${K6_MODEL_BASE_URL:-}" ] && [ -n "${K6_MODEL_KEY:-}" ] && [ -n "${K6_MODEL:-}" ]; then
  AUTH_MODE=relay
  if [ "$ID" = codex-acp ]; then
    export CODEX_HOME="$SCRATCH/codex-home"
    mkdir -p "$CODEX_HOME"; chmod 700 "$CODEX_HOME"
    cat > "$CODEX_HOME/config.toml" <<EOF
model = "$K6_MODEL"
model_provider = "k6relay"

[model_providers.k6relay]
name = "k6relay"
base_url = "$K6_MODEL_BASE_URL"
env_key = "K6_MODEL_KEY"
wire_api = "responses"
EOF
    chmod 600 "$CODEX_HOME/config.toml"
    export K6_MODEL_KEY
  else
    export CLAUDE_CONFIG_DIR="$SCRATCH/claude-home"
    mkdir -p "$CLAUDE_CONFIG_DIR"; chmod 700 "$CLAUDE_CONFIG_DIR"
    export ANTHROPIC_BASE_URL="${K6_MODEL_BASE_URL%/v1}"
    export ANTHROPIC_AUTH_TOKEN="$K6_MODEL_KEY"
    export ANTHROPIC_MODEL="$K6_MODEL"
    unset ANTHROPIC_API_KEY
  fi
fi
log "auth mode: $AUTH_MODE"

# ---- 3. acp-tck --------------------------------------------------------------------------------------
export UV_CACHE_DIR="$SCRATCH/uv-cache" UV_TOOL_DIR="$SCRATCH/uv-tools" UV_PYTHON_INSTALL_DIR="$SCRATCH/uv-python"
unset UV_PROJECT_ENVIRONMENT UV_PYTHON VIRTUAL_ENV
TCK=(uvx --from "git+https://github.com/agentclientprotocol/acp-tck@$TCK_REF" acp-tck)
TCK_VERSION="$("${TCK[@]}" --version 2>/dev/null | tail -1)"
TCK_EXIT=skipped
if [ "${K6_SKIP_TCK:-0}" != 1 ]; then
  rm -f "$OUT/tck.json" "$OUT/tck.log"
  log "acp-tck ($TCK_VERSION) -> $OUT/tck.json"
  "${TCK[@]}" --protocol-version 1 --agent-cwd "$WORK" \
    --timeout "${K6_TCK_TIMEOUT:-180}" --test-timeout "${K6_TCK_TEST_TIMEOUT:-300}" \
    --report-json "$OUT/tck.json" -- "$AGENT" > "$OUT/tck.log" 2>&1
  TCK_EXIT=$?
  log "acp-tck exit=$TCK_EXIT"
fi

# ---- 4. per-session MCP probe ---------------------------------------------------------------------------
PROBE_EXIT=skipped
if [ "${K6_SKIP_PROBE:-0}" != 1 ] && [ "$AUTH_MODE" = relay ] && [ "${K6_NATIVE_CHECK:-1}" = 1 ]; then
  # Record why relay mode was needed: same probe with the operator's own login, relay env removed.
  log "native-auth check -> $OUT/native-auth"
  env -u CODEX_HOME -u CLAUDE_CONFIG_DIR -u ANTHROPIC_BASE_URL -u ANTHROPIC_AUTH_TOKEN -u ANTHROPIC_MODEL -u K6_MODEL_KEY \
    node "$REPO/scripts/harness-acp-probe.mjs" --id "$ID" --out "$OUT/native-auth" --cwd "$WORK" --port "$((PORT + 100))" -- "$AGENT" > /dev/null 2>&1
  log "native-auth check exit=$?"
fi
if [ "${K6_SKIP_PROBE:-0}" != 1 ]; then
  node "$REPO/scripts/harness-acp-probe.mjs" --id "$ID" --out "$OUT" --cwd "$WORK" --port "$PORT" -- "$AGENT" >&2
  PROBE_EXIT=$?
  log "probe exit=$PROBE_EXIT"
fi
FINISHED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# ---- 5. strip the relay key value from everything this run wrote, then build MANIFEST.json ---------------
export K6_ID="$ID" K6_PKG="$PKG" K6_VER="$VER" K6_AGENT="$AGENT" K6_OUT="$OUT" K6_WORK="$WORK" K6_SCRATCH_DIR="$SCRATCH" \
  K6_AUTH_MODE="$AUTH_MODE" K6_TCK_VERSION="$TCK_VERSION" K6_TCK_REF="$TCK_REF" K6_TCK_EXIT="$TCK_EXIT" \
  K6_PROBE_EXIT="$PROBE_EXIT" K6_STARTED="$STARTED" K6_FINISHED="$FINISHED" K6_DAY="$DAY"
node --input-type=module - <<'EOF'
import { readFileSync, writeFileSync, existsSync, readdirSync, chmodSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
const e = process.env
const out = e.K6_OUT
// Scrub: the relay key value (if any) must not survive in any evidence file.
const key = e.K6_MODEL_KEY || ''
let scrubbed = 0
for (const f of readdirSync(out, { recursive: true })) {
  const p = join(out, f)
  if (!statSync(p).isFile()) continue
  let t = readFileSync(p, 'utf8')
  const before = t
  if (key.length >= 8 && t.includes(key)) { scrubbed += t.split(key).length - 1; t = t.split(key).join('<redacted:K6_MODEL_KEY>') }
  // Same provider-key patterns as harness-acp-probe.mjs (tck.log / tck.json are written by acp-tck, not the probe).
  t = t.replace(/\bsk-[A-Za-z0-9_-]*\*{3,}[A-Za-z0-9_-]*/g, 'sk-<redacted:masked>').replace(/\bsk-[A-Za-z0-9_-]{20,}/g, 'sk-<redacted>')
  if (t !== before) writeFileSync(p, t)
  chmodSync(p, 0o644)
}
const read = f => existsSync(join(out, f)) ? readFileSync(join(out, f), 'utf8') : null
const probe = JSON.parse(read('probe.json') || 'null')
const tck = JSON.parse(read('tck.json') || 'null')
const sha = f => { const t = read(f); return t === null ? null : createHash('sha256').update(t).digest('hex') }
const lines = f => { const t = read(f); return t === null ? 0 : t.split('\n').filter(Boolean).length }
const sh = (c, a) => { try { return execFileSync(c, a, { encoding: 'utf8' }).trim() } catch { return null } }

// acp-tck summary: keep verdict + per-status counts; full report stays in tck.json.
let tckSummary = null
if (tck) {
  const rows = tck.results || tck.requirements || tck.tests || []
  const counts = {}
  for (const r of Array.isArray(rows) ? rows : Object.values(rows)) { const s = r.status || r.outcome || 'unknown'; counts[s] = (counts[s] || 0) + 1 }
  tckSummary = { verdict: tck.verdict ?? tck.summary?.verdict ?? null, counts, topLevelKeys: Object.keys(tck) }
}
const s = probe?.sessions?.find(x => x.ok) || probe?.sessions?.[0] || null
// tool_call frames carry the title ("<server>: whoami"); later tool_call_update frames only carry toolCallId.
const toolLines = name => {
  const tc = s?.prompt?.toolCalls || []
  const ids = new Set(tc.filter(t => (t.title || '').includes(name)).map(t => t.toolCallId))
  return tc.filter(t => ids.has(t.toolCallId)).map(t => `${t.line}:${t.kind}:${t.status ?? ''}`)
}
const cap = (k, server) => probe ? {
  pass: probe.capabilities[k].pass,
  evidence: {
    'mcp-requests.jsonl': { toolsCallLines: probe.capabilities[k].toolsCallLines, firstRequestLines: probe.capabilities[k].firstRequestLines, identitySeen: probe.capabilities[k].identitySeen },
    'frames.jsonl': { sessionNewRequestLine: s?.requestLine ?? null, sessionNewResponseLine: s?.responseLine ?? null, toolCallUpdateLines: toolLines(server), promptResponseLine: s?.prompt?.responseLine ?? null },
  },
} : null

const manifest = {
  id: e.K6_ID,
  package: `${e.K6_PKG}@${e.K6_VER}`,
  command: [e.K6_AGENT],
  installPath: join(e.K6_SCRATCH_DIR, 'npm', 'node_modules', e.K6_PKG),
  installCommand: `npm install --prefix ${join(e.K6_SCRATCH_DIR, 'npm')} --cache ${join(e.K6_SCRATCH_DIR, 'npm-cache')} ${e.K6_PKG}@${e.K6_VER}`,
  installedVersion: JSON.parse(readFileSync(join(e.K6_SCRATCH_DIR, 'npm', 'node_modules', e.K6_PKG, 'package.json'), 'utf8')).version,
  node: process.version,
  npm: sh('npm', ['--version']),
  agentCwd: e.K6_WORK,
  startedAt: e.K6_STARTED, finishedAt: e.K6_FINISHED, evidenceDate: e.K6_DAY,
  auth: {
    mode: e.K6_AUTH_MODE,
    relay: e.K6_AUTH_MODE === 'relay' ? {
      baseUrl: e.K6_MODEL_BASE_URL, model: e.K6_MODEL,
      configHome: e.K6_ID === 'codex-acp' ? { CODEX_HOME: e.CODEX_HOME } : { CLAUDE_CONFIG_DIR: e.CLAUDE_CONFIG_DIR, ANTHROPIC_BASE_URL: e.ANTHROPIC_BASE_URL },
      keyEnv: e.K6_ID === 'codex-acp' ? 'K6_MODEL_KEY (config.toml env_key)' : 'ANTHROPIC_AUTH_TOKEN',
      keyOccurrencesScrubbed: scrubbed,
    } : null,
    note: e.K6_AUTH_NOTE || null,
    nativeCheck: (() => {
      const t = read('native-auth/probe.json')
      if (t === null) return null
      const n = JSON.parse(t)
      return { dir: 'native-auth/', sessions: (n.sessions || []).map(x => ({ servers: x.servers, sessionNewOk: x.ok, promptStopReason: x.prompt?.stopReason ?? null, promptError: x.prompt?.error?.message ?? x.error?.message ?? null, promptErrorFrameLine: x.prompt?.error?.responseLine ?? null })) }
    })(),
  },
  acpTck: { ref: e.K6_TCK_REF, version: e.K6_TCK_VERSION, exit: e.K6_TCK_EXIT, report: read('tck.json') ? 'tck.json' : null, summary: tckSummary },
  initialize: probe?.initialize ?? null,
  session: s ? { servers: s.servers, ok: s.ok, sessionId: s.sessionId, error: s.error ?? null,
    prompt: s.prompt ? { stopReason: s.prompt.stopReason ?? null, error: s.prompt.error ?? null, usage: s.prompt.usage ?? null, updateKinds: s.prompt.updateKinds ?? null, toolCalls: s.prompt.toolCalls ?? null, text: s.prompt.text ?? null } : null } : null,
  sessionAttempts: probe?.sessions?.map(x => ({ servers: x.servers, ok: x.ok, error: x.error?.message ?? null })) ?? null,
  capabilities: probe ? { httpMcp: cap('httpMcp', 'k6_http'), stdioMcp: cap('stdioMcp', 'k6_stdio'),
    rule: 'pass = mcp-requests.jsonl has >=1 tools/call whoami on that transport and every call carried the identity of its own session/new entry' } : null,
  permissionRequests: probe?.permissionRequests ?? null,
  unhandledClientRequests: probe?.unhandledClientRequests ?? null,
  probeExit: e.K6_PROBE_EXIT, agentExit: probe?.agentExit ?? null,
  files: Object.fromEntries(['tck.json', 'tck.log', 'frames.jsonl', 'mcp-requests.jsonl', 'probe.json'].map(f => [f, { lines: lines(f), sha256: sha(f) }])),
}
writeFileSync(join(out, 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(JSON.stringify({ id: manifest.id, tck: manifest.acpTck.summary?.verdict, tckExit: manifest.acpTck.exit, httpMcp: manifest.capabilities?.httpMcp?.pass, stdioMcp: manifest.capabilities?.stdioMcp?.pass, scrubbed }))
EOF
log "done -> $OUT"
