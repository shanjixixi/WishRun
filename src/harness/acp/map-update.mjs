// ACP `session/update` → the kernel's HarnessEvent.
//
// The universe is the 19 `SessionUpdate` kinds of ACP schema-v1.36.1 (schema/v1/schema.json, `$defs.SessionUpdate`;
// the extracted list is test/fixtures/acp-schema-v1.36.1.json). Every kind is either mapped below or listed in
// IGNORED_SESSION_UPDATES with the reason; a kind outside that list is not ACP v1 and maps to nothing (G8: the
// K4 mapper accepted `agent_message_delta` / `agent_thought_delta` and a tool status `error`, none of which exist).
//
// Event names are unchanged from K4 (`text.delta`, `reasoning.delta`, `status{phase}`, `tool.*`), so the replay of
// evidence/acp-frames.jsonl is frame-for-frame equal to the old mapper (scripts/replay-map-update.mjs). The G7
// rename to the SDK AgentEvent names is a separate change.

const TOOL_NAME_MAX = 120

/** All `sessionUpdate` discriminator values of ACP schema-v1.36.1, in schema order. */
export const SESSION_UPDATE_KINDS = Object.freeze([
  'user_message_chunk', 'agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan',
  'plan_update', 'plan_removed', 'available_commands_update', 'current_mode_update', 'config_option_update',
  'session_info_update', 'usage_update', 'notice', 'compaction_update', 'compaction_summary_chunk',
  'subagent_update', 'session_message', 'session_message_chunk',
])

/** `ToolCallStatus` of schema-v1.36.1. Only the two terminal ones produce an event. */
export const TOOL_CALL_STATUSES = Object.freeze(['pending', 'in_progress', 'completed', 'failed'])

/** Kinds that produce HarnessEvents, and which event. */
export const MAPPED_SESSION_UPDATES = Object.freeze({
  agent_message_chunk: 'text.delta',
  agent_thought_chunk: 'reasoning.delta',
  tool_call: 'tool.started',
  tool_call_update: 'tool.completed | tool.failed (status completed/failed; pending/in_progress/absent → nothing)',
  plan: 'status{phase:planning}',
  plan_update: 'status{phase:planning}',
  current_mode_update: 'status{phase:working, message:"mode: <id>"}',
  notice: 'status{phase:working, message:"notice: <title>"}',
  compaction_update: 'status{phase:compressing}',
  usage_update: 'usage{contextUsed, contextSize, cost?}',
})

/** Kinds deliberately dropped, with the reason. The test suite pins this list. */
export const IGNORED_SESSION_UPDATES = Object.freeze({
  user_message_chunk: 'echo of the prompt the kernel itself sent (already stored as the user message) or session/load history replay',
  plan_removed: 'no kernel slot for removing a plan entry; also gated on the client `plan` capability, which the kernel does not advertise',
  available_commands_update: 'slash-command catalogue; the kernel sends plain-text prompts and has no command UI',
  config_option_update: 'session config selectors; models come from the session/new response and setModel is unsupported (G12)',
  session_info_update: 'agent-side title/metadata; the kernel owns session titles (sessions.rename)',
  compaction_summary_chunk: 'compaction summary content has no transcript slot; gated on the client `session.compaction` capability, not advertised',
  subagent_update: 'gated on the client `subagents` capability, not advertised; child sessions are not modelled',
  session_message: 'gated on the client `subagents` capability, not advertised',
  session_message_chunk: 'gated on the client `subagents` capability, not advertised',
})

const KNOWN = new Set(SESSION_UPDATE_KINDS)
export const isKnownSessionUpdate = kind => KNOWN.has(String(kind || ''))

const chunkText = update => (update.content?.type === 'text' ? String(update.content.text || '') : '')
const uint = v => (Number.isSafeInteger(v) && v >= 0 ? v : null)

/** @returns {Array<object>} zero or more HarnessEvents (without sessionId; the adapter adds it). */
export function mapSessionUpdate(update) {
  if (!update || typeof update !== 'object') return []
  const kind = String(update.sessionUpdate || '')
  switch (kind) {
    case 'agent_message_chunk': {
      const text = chunkText(update)
      return text ? [{ type: 'text.delta', text }] : []
    }
    case 'agent_thought_chunk': {
      const text = chunkText(update)
      return text ? [{ type: 'reasoning.delta', text }] : []
    }
    case 'tool_call':
      return [{
        type: 'tool.started',
        callId: String(update.toolCallId || ''),
        name: String(update.title || update.kind || 'tool').slice(0, TOOL_NAME_MAX),
        input: update.rawInput ?? null,
      }]
    case 'tool_call_update': {
      const callId = String(update.toolCallId || '')
      const status = String(update.status || '')
      const text = Array.isArray(update.content)
        ? update.content.map(c => (c?.content?.text ? String(c.content.text) : '')).filter(Boolean).join('\n')
        : ''
      if (status === 'completed') return [{ type: 'tool.completed', callId, result: text ? { text } : null }]
      if (status === 'failed') return [{ type: 'tool.failed', callId, error: text || 'tool call failed' }]
      return []
    }
    case 'plan':
    case 'plan_update':
      return [{ type: 'status', phase: 'planning', message: 'plan updated' }]
    case 'current_mode_update':
      return update.currentModeId ? [{ type: 'status', phase: 'working', message: `mode: ${String(update.currentModeId).slice(0, 120)}` }] : []
    case 'notice':
      return update.title ? [{ type: 'status', phase: 'working', message: `notice: ${String(update.title).slice(0, 300)}` }] : []
    case 'compaction_update':
      return [{ type: 'status', phase: 'compressing', message: `compaction ${String(update.status || 'updated').slice(0, 40)}` }]
    case 'usage_update': {
      // Context-window figures, not token counts of the turn: never relabel them as input/output tokens.
      const contextUsed = uint(update.used)
      const contextSize = uint(update.size)
      if (contextUsed === null || contextSize === null) return []
      const usage = { contextUsed, contextSize }
      if (update.cost && typeof update.cost.amount === 'number' && typeof update.cost.currency === 'string') {
        usage.cost = { amount: update.cost.amount, currency: update.cost.currency }
      }
      return [{ type: 'usage', usage }]
    }
    default:
      return [] // ignored kinds (IGNORED_SESSION_UPDATES) and anything outside ACP v1
  }
}
