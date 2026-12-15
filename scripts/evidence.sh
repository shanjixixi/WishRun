#!/bin/bash
# End-to-end standalone workbench evidence run:
#   K1  node main.mjs --data-dir <Studio tree>   must exit 2 (protected directory guard)
#   A2  node main.mjs --no-engine --rpc get-diagnostics (CLI RPC path, process exits)
#   A1  node main.mjs --no-engine (HTTP server) → start log; SIGINT → clean exit
#   A3  python3 scripts/a3-screenshot.py (real headless Chromium dual-theme render) while server runs
#
# Isolation & safety guard:
#   - By default (when neither EVIDENCE_OUT_DIR nor INFINITE_CODE_HOME is set), outputs land in an
#     isolated temporary directory created via `mktemp -d "${TMPDIR:-/tmp}/ic-evidence.XXXX"` so
#     ~/.infinite-code/data is never touched.
#   - When EVIDENCE_OUT_DIR or INFINITE_CODE_HOME is explicitly provided and
#     $K/data/infinite-code.sqlite or $K/data/kernel.sqlite already exists, this script refuses to
#     wipe $K/data and exits 2 unless EVIDENCE_WIPE=1 is explicitly set.
set -u
cd "$(dirname "$0")/.."

if [ -n "${EVIDENCE_OUT_DIR:-}" ]; then
  K="$EVIDENCE_OUT_DIR"
elif [ -n "${INFINITE_CODE_HOME:-}" ]; then
  K="$INFINITE_CODE_HOME"
else
  TMP_BASE="${TMPDIR:-/tmp}"
  K="$(mktemp -d "${TMP_BASE%/}/ic-evidence.XXXX")"
fi

if { [ -e "$K/data/infinite-code.sqlite" ] || [ -e "$K/data/kernel.sqlite" ]; } && [ "${EVIDENCE_WIPE:-0}" != "1" ]; then
  echo "ERROR: refusing to wipe existing database under $K/data (infinite-code.sqlite or kernel.sqlite exists)." >&2
  echo "Set EVIDENCE_WIPE=1 to explicitly allow wiping, or unset EVIDENCE_OUT_DIR/INFINITE_CODE_HOME to run in an isolated temp dir." >&2
  exit 2
fi

PORT="${INFINITE_CODE_PORT:-47100}"
mkdir -p "$K"
rm -rf "$K/data" "$K/workspace" "$K/a3-ui" "$K"/a1-server.log "$K"/a2-*.json "$K"/a2-*.err "$K"/guard.err "$K"/a3.json "$K"/a3-board*.png "$K"/lsof.txt

echo "node $(node -v)  home=$K"

node main.mjs --data-dir "$HOME/.hermes-web-ui/plugins/global/plugin-data/protected/guard-test" --no-engine --rpc get-diagnostics >/dev/null 2>"$K/guard.err"
echo "GUARD_EXIT=$? ($(head -c 80 "$K/guard.err"))"

node main.mjs --data-dir "$K/data" --workspace "$K/workspace" --no-engine --rpc get-diagnostics >"$K/a2-rpc.json" 2>"$K/a2-rpc.err"
echo "A2_RPC_EXIT=$?"

node main.mjs --data-dir "$K/data" --workspace "$K/workspace" --no-engine --port "$PORT" >"$K/a1-server.log" 2>&1 &
PID=$!
for _ in $(seq 1 50); do
  curl -s -o /dev/null "http://127.0.0.1:$PORT/api/system/info" && break
  sleep 0.2
done
curl -s -X POST -H 'content-type: application/json' -d '{}' "http://127.0.0.1:$PORT/api/rpc/get-diagnostics" >"$K/a2-http.json"
echo "A2_HTTP_CURL_EXIT=$?"
python3 scripts/a3-screenshot.py --url "http://127.0.0.1:$PORT/" --themes light,dark --out-dir "$K/a3-ui" --report "$K/a3.json"
echo "A3_EXIT=$?"
lsof -p "$PID" 2>/dev/null | awk '{print $9}' | grep -E 'sqlite' | sort -u >"$K/lsof.txt"
echo "OPEN_SQLITE_FILES:"; cat "$K/lsof.txt"
echo "STUDIO_DB_OPEN_COUNT=$(grep -c '.hermes-web-ui/plugins' "$K/lsof.txt" || true)"
kill -INT "$PID"
wait "$PID"
echo "A1_SERVER_EXIT_AFTER_SIGINT=$?"
echo "--- a1-server.log"
cat "$K/a1-server.log"
