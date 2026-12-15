// stream-json event dialects (#65): one CLI's JSON lines → the kernel's HarnessEvent stream (src/harness/types.d.ts).
// Pure and stateful per turn: `createDialect(name).handle(obj)` returns a list of outputs:
//   { kind: 'init', sessionId, model, tools, mcpServers }           the CLI's handshake line (session opened)
//   { kind: 'event', event: { type: 'text.delta' | 'reasoning.delta' | 'tool.started' | 'tool.completed' | 'tool.failed', … } }
//   { kind: 'result', ok, text, error, usage, stopReason }           the turn's end as the CLI reported it
//   { kind: 'notice', text }                                          a non-fatal error/log line the CLI put in the stream
// Nothing is synthesised: a field the CLI did not send stays empty.
//
// Where each shape comes from (evidence/k65/README.md):
//   claude       Claude Code `-p --output-format stream-json --verbose [--include-partial-messages]` — measured on
//                this machine (claude 2.1.304). Amp `-x` and Qoder `-p` print the same Claude Code message shapes
//                (assistant/user/result, Qoder also stream_event) per the upstream docs; not measured here.
//   codex        `codex exec --json` — measured on this machine (codex-cli 0.138.0).
//   cursor       `cursor-agent -p --output-format stream-json` — not installed here; shapes from the upstream docs
//                (system/init, assistant, thinking{subtype:delta}, tool_call{subtype:started|completed}, result).
//   antigravity  `agy -p --output-format stream-json` — measured on this machine (agy 1.5.28: init, step_update,
//                result); the agent_response/tool step fields come from the same binary's step_update schema.
//   zcode        `zcode --prompt --output-format=stream-json` — not installed here; shapes from the upstream docs
//                (model.streaming, tool.updated, turn.completed/failed, result).

export const TOOL_RESULT_MAX = 4000

const isObj = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const str = v => (typeof v === 'string' ? v : '')
const clip = (s, n = TOOL_RESULT_MAX) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

function resultText(v) {
  if (v === undefined || v === null) return ''
  if (typeof v === 'string') return clip(v)
  if (Array.isArray(v)) return clip(v.map(x => (typeof x === 'string' ? x : str(x?.text) || (x === null ? '' : JSON.stringify(x)))).join(''))
  try { return clip(JSON.stringify(v)) } catch { return '' }
}

/** Text emitter that puts a blank line between text separated by a tool call (the CLIs send them as separate messages). */
function textPump() {
  let any = false
  let gap = false
  return {
    text(t) {
      if (!t) return null
      const out = gap && any ? `\n\n${t}` : t
      any = true
      gap = false
      return { kind: 'event', event: { type: 'text.delta', text: out } }
    },
    tool() { gap = true },
    get any() { return any },
  }
}

const ev = event => ({ kind: 'event', event })

// ── Claude Code (also Amp, Qoder) ───────────────────────────────────────────────────────────────────────────────
function claudeDialect() {
  const pump = textPump()
  let streamedText = false // stream_event text deltas already carried this message's text
  let streamedThinking = false
  const started = new Set()
  return {
    handle(o) {
      const out = []
      if (o.type === 'system') {
        if (o.subtype === 'init') out.push({ kind: 'init', sessionId: str(o.session_id), model: str(o.model), tools: Array.isArray(o.tools) ? o.tools : [], mcpServers: Array.isArray(o.mcp_servers) ? o.mcp_servers : [] })
        return out
      }
      if (o.parent_tool_use_id) return out // a subagent's own stream: its tool call is already shown
      if (o.type === 'stream_event' && isObj(o.event)) {
        const d = o.event.delta
        if (o.event.type === 'content_block_delta' && isObj(d)) {
          if (d.type === 'text_delta' && str(d.text)) { streamedText = true; const e = pump.text(d.text); if (e) out.push(e) }
          if (d.type === 'thinking_delta' && str(d.thinking)) { streamedThinking = true; out.push(ev({ type: 'reasoning.delta', text: d.thinking })) }
        }
        return out
      }
      if (o.type === 'assistant' && isObj(o.message)) {
        if (str(o.error)) out.push({ kind: 'notice', text: str(o.error) })
        for (const b of Array.isArray(o.message.content) ? o.message.content : []) {
          if (b?.type === 'text' && str(b.text) && !streamedText) { const e = pump.text(b.text); if (e) out.push(e) }
          else if (b?.type === 'thinking' && str(b.thinking) && !streamedThinking) out.push(ev({ type: 'reasoning.delta', text: b.thinking }))
          else if (b?.type === 'tool_use' && b.id) {
            const callId = String(b.id)
            if (!started.has(callId)) {
              started.add(callId)
              pump.tool()
              out.push(ev({ type: 'tool.started', callId, name: str(b.name) || 'tool', input: b.input ?? {} }))
            }
          }
        }
        streamedText = false
        streamedThinking = false
        return out
      }
      if (o.type === 'user' && isObj(o.message)) {
        for (const b of Array.isArray(o.message.content) ? o.message.content : []) {
          if (b?.type !== 'tool_result' || !b.tool_use_id) continue
          const callId = String(b.tool_use_id)
          out.push(b.is_error === true
            ? ev({ type: 'tool.failed', callId, error: resultText(b.content) || 'tool error' })
            : ev({ type: 'tool.completed', callId, result: { text: resultText(b.content) } }))
        }
        return out
      }
      if (o.type === 'result') {
        const ok = o.is_error !== true && (o.subtype === undefined || o.subtype === 'success')
        const errors = Array.isArray(o.errors) ? o.errors.map(x => (typeof x === 'string' ? x : JSON.stringify(x))).join('; ') : ''
        out.push({
          kind: 'result',
          ok,
          text: str(o.result),
          error: ok ? '' : (str(o.result) || errors || `result ${str(o.subtype) || 'error'}`),
          usage: isObj(o.usage) ? o.usage : null,
          stopReason: o.subtype === 'error_max_turns' ? 'max_turn_requests' : (ok ? 'end_turn' : 'error'),
        })
      }
      return out
    },
    get anyText() { return pump.any },
  }
}

// ── Codex `exec --json` ─────────────────────────────────────────────────────────────────────────────────────────
const CODEX_TOOL_ITEMS = new Set(['command_execution', 'mcp_tool_call', 'web_search', 'file_change'])
function codexToolStart(item) {
  if (item.type === 'command_execution') return { name: 'shell', input: { command: str(item.command) } }
  if (item.type === 'mcp_tool_call') return { name: [str(item.server), str(item.tool)].filter(Boolean).join('.') || 'mcp', input: item.arguments ?? {} }
  if (item.type === 'web_search') return { name: 'web_search', input: { query: str(item.query) } }
  return { name: 'apply_patch', input: { changes: Array.isArray(item.changes) ? item.changes : [] } }
}
function codexDialect() {
  const pump = textPump()
  const started = new Set()
  let text = ''
  return {
    handle(o) {
      const out = []
      const item = isObj(o.item) ? o.item : null
      switch (o.type) {
        case 'thread.started':
          out.push({ kind: 'init', sessionId: str(o.thread_id), model: '', tools: [], mcpServers: [] })
          break
        case 'item.started':
          if (item && CODEX_TOOL_ITEMS.has(item.type) && item.id) {
            const callId = String(item.id)
            if (!started.has(callId)) {
              started.add(callId)
              pump.tool()
              out.push(ev({ type: 'tool.started', callId, ...codexToolStart(item) }))
            }
          }
          break
        case 'item.completed':
          if (!item) break
          if (item.type === 'agent_message') { text += str(item.text); const e = pump.text(str(item.text)); if (e) out.push(e) }
          else if (item.type === 'reasoning' && str(item.text)) out.push(ev({ type: 'reasoning.delta', text: item.text }))
          else if (item.type === 'error') out.push({ kind: 'notice', text: str(item.message) })
          else if (CODEX_TOOL_ITEMS.has(item.type) && item.id) {
            const callId = String(item.id)
            if (!started.has(callId)) { started.add(callId); pump.tool(); out.push(ev({ type: 'tool.started', callId, ...codexToolStart(item) })) }
            const failed = item.status === 'failed' || (item.type === 'mcp_tool_call' && item.error)
            const body = item.type === 'command_execution' ? str(item.aggregated_output) : resultText(item.result ?? item.error ?? '')
            out.push(failed
              ? ev({ type: 'tool.failed', callId, error: clip(body || resultText(item.error) || 'tool failed') })
              : ev({ type: 'tool.completed', callId, result: { text: clip(body) } }))
          }
          break
        case 'error':
          out.push({ kind: 'notice', text: str(o.message) })
          break
        case 'turn.completed':
          out.push({ kind: 'result', ok: true, text, error: '', usage: isObj(o.usage) ? o.usage : null, stopReason: 'end_turn' })
          break
        case 'turn.failed':
          out.push({ kind: 'result', ok: false, text, error: str(o.error?.message) || 'turn failed', usage: isObj(o.usage) ? o.usage : null, stopReason: 'error' })
          break
        default:
      }
      return out
    },
    get anyText() { return pump.any },
  }
}

// ── Cursor `cursor-agent -p --output-format stream-json` ────────────────────────────────────────────────────────
function cursorDialect() {
  const pump = textPump()
  let sinceTool = ''
  return {
    handle(o) {
      const out = []
      if (o.type === 'system' && o.subtype === 'init') {
        out.push({ kind: 'init', sessionId: str(o.session_id), model: str(o.model), tools: [], mcpServers: [] })
      } else if (o.type === 'assistant' && isObj(o.message)) {
        const t = (Array.isArray(o.message.content) ? o.message.content : []).map(p => (p?.type === 'text' ? str(p.text) : '')).join('')
        // cursor-agent may repeat the text written since the last tool call as one closing message
        if (t && t !== sinceTool) { sinceTool += t; const e = pump.text(t); if (e) out.push(e) }
      } else if (o.type === 'thinking') {
        if (o.subtype === 'delta' && str(o.text)) out.push(ev({ type: 'reasoning.delta', text: o.text }))
      } else if (o.type === 'tool_call') {
        const call = isObj(o.tool_call) ? o.tool_call : {}
        const kind = Object.keys(call).find(k => k.endsWith('ToolCall')) || ''
        const callId = String(o.call_id || call.toolCallId || kind || 'tool')
        const body = kind && isObj(call[kind]) ? call[kind] : {}
        if (o.subtype === 'started') {
          sinceTool = ''
          pump.tool()
          out.push(ev({ type: 'tool.started', callId, name: kind.replace(/ToolCall$/, '') || 'tool', input: body.args ?? {} }))
        } else if (o.subtype === 'completed') {
          const r = body.result
          if (isObj(r) && r.error !== undefined && r.success === undefined) out.push(ev({ type: 'tool.failed', callId, error: resultText(r.error) || 'tool failed' }))
          else out.push(ev({ type: 'tool.completed', callId, result: { text: resultText(isObj(r) && r.success !== undefined ? r.success : r) } }))
        }
      } else if (o.type === 'result') {
        const ok = o.is_error !== true
        out.push({ kind: 'result', ok, text: str(o.result), error: ok ? '' : (str(o.result) || 'Cursor ended the turn with an error'), usage: isObj(o.usage) ? o.usage : null, stopReason: ok ? 'end_turn' : 'error' })
      }
      return out
    },
    get anyText() { return pump.any },
  }
}

// ── Antigravity `agy -p --output-format stream-json` ───────────────────────────────────────────────────────────
function antigravityDialect() {
  const pump = textPump()
  const started = new Set()
  return {
    handle(o) {
      const out = []
      if (o.event === 'init') {
        const init = isObj(o.init) ? o.init : {}
        out.push({ kind: 'init', sessionId: str(o.conversation_id), model: str(init.model), tools: Array.isArray(init.tools) ? init.tools : [], mcpServers: [] })
      } else if (o.event === 'step_update' && isObj(o.step_update)) {
        const s = o.step_update
        if (s.step_type === 'agent_response' || s.step_type === 'planner_response') {
          if (str(s.thinking_delta)) out.push(ev({ type: 'reasoning.delta', text: s.thinking_delta }))
          if (str(s.text_delta)) { const e = pump.text(s.text_delta); if (e) out.push(e) }
        } else if (s.step_type === 'tool' || s.step_type === 'subagent') {
          const callId = `step-${s.step_index ?? '?'}`
          const info = isObj(s.tool_info) ? s.tool_info : {}
          if (!started.has(callId)) {
            started.add(callId)
            pump.tool()
            out.push(ev({ type: 'tool.started', callId, name: str(s.tool_name) || str(info.name) || s.step_type, input: info.parameters ?? {} }))
          }
          if (s.state === 'DONE') out.push(ev({ type: 'tool.completed', callId, result: { text: resultText(s.tool_result ?? '') } }))
          else if (s.state === 'ERROR' || s.state === 'CANCELED' || s.state === 'CANCELLED') out.push(ev({ type: 'tool.failed', callId, error: resultText(s.tool_result ?? s.state) }))
        }
      } else if (o.event === 'result' && isObj(o.result)) {
        const r = o.result
        const ok = r.status !== 'ERROR' && r.finished_reason !== 'error'
        out.push({ kind: 'result', ok, text: str(r.response), error: ok ? '' : (str(r.error) || `Antigravity result ${str(r.status) || 'error'}`), usage: isObj(r.usage) ? r.usage : null, stopReason: ok ? 'end_turn' : 'error' })
      }
      return out
    },
    get anyText() { return pump.any },
  }
}

// ── ZCode `zcode --prompt --output-format=stream-json` ──────────────────────────────────────────────────────────
function zcodeDialect() {
  const pump = textPump()
  const started = new Set()
  let session = ''
  let failure = ''
  return {
    handle(o) {
      const out = []
      if (!session && str(o.sessionId)) {
        session = o.sessionId
        out.push({ kind: 'init', sessionId: session, model: '', tools: [], mcpServers: [] })
      }
      const p = isObj(o.payload) ? o.payload : {}
      switch (o.type) {
        case 'model.streaming':
          if (p.kind === 'text_delta' && str(p.delta)) { const e = pump.text(p.delta); if (e) out.push(e) }
          else if (p.kind === 'reasoning_delta' && str(p.delta)) out.push(ev({ type: 'reasoning.delta', text: p.delta }))
          break
        case 'tool.updated': {
          const callId = str(p.toolCallId)
          if (!callId) break
          if (p.kind === 'scheduled' || p.kind === 'started') {
            if (!started.has(callId)) { started.add(callId); pump.tool(); out.push(ev({ type: 'tool.started', callId, name: str(p.toolName) || 'tool', input: p.input ?? {} })) }
          } else if (p.kind === 'failed' || p.kind === 'error' || p.kind === 'denied') {
            out.push(ev({ type: 'tool.failed', callId, error: resultText(p.error ?? p.output ?? p.kind) }))
          } else {
            out.push(ev({ type: 'tool.completed', callId, result: { text: resultText(p.output ?? p.result ?? '') } }))
          }
          break
        }
        case 'turn.failed':
          failure = str(p.error?.message) || 'ZCode ended the turn with an error'
          break
        case 'turn.completed':
          if (!pump.any && str(p.response)) { const e = pump.text(p.response); if (e) out.push(e) }
          if (str(p.resultType) && p.resultType !== 'success' && !failure) failure = `ZCode ended the turn: ${p.resultType}`
          break
        case 'result':
          out.push({ kind: 'result', ok: !failure, text: str(o.response), error: failure, usage: isObj(o.usage) ? o.usage : null, stopReason: failure ? 'error' : 'end_turn' })
          break
        default:
      }
      return out
    },
    get anyText() { return pump.any },
  }
}

const FACTORIES = Object.freeze({ claude: claudeDialect, codex: codexDialect, cursor: cursorDialect, antigravity: antigravityDialect, zcode: zcodeDialect })
export const DIALECT_NAMES = Object.freeze(Object.keys(FACTORIES))

/** A fresh per-turn mapper for `name` (one of DIALECT_NAMES). */
export function createDialect(name) {
  const f = FACTORIES[name]
  if (!f) throw Object.assign(new Error(`unknown stream-json dialect ${JSON.stringify(name)}`), { code: 'HARNESS_MANIFEST_INVALID' })
  return f()
}
