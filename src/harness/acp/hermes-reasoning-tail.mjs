// hermes-acp duplicated reasoning tail.
//
// With `display.show_reasoning: true`, the Hermes gateway (run_turn_persistence.py) still prepends a
//   💭 **推理：**\n```\n<reasoning>\n```\n\n<final reply>
// block to the turn's final response, so acp_adapter/gateway_reply.py's `startswith(streamed)` de-dup no longer
// matches and, after the reply was already streamed chunk by chunk, Hermes sends ONE more agent_message_chunk
// (same messageId) holding the reasoning block + the whole reply again. The reasoning itself already arrived as
// agent_thought_chunk (the reasoning fold in the UI), so the tail frame only duplicates content.
//
// Pure functions, no I/O. The adapter keeps one state per session, reset at every prompt()/compact();
// the current segment also resets on tool_call / tool_call_update and when update.messageId changes.
// Only that exact shape is touched: tail === streamed → dropped; tail === streamed + new suffix → only the suffix
// goes out; anything else (including normal text that merely mentions 💭) passes through unchanged.

/** Hermes gateway reasoning block, fenced-code style (show_reasoning, default style). */
export const HERMES_REASONING_CODE_RE = /^\s*💭\s*\*\*(?:推理|Reasoning)[：:]\*\*\s*\n```[^\n]*\n[\s\S]*?\n```\s*\n+/u
/** Hermes gateway reasoning block, blockquote (`> `) / Discord subtext (`-# `) style. */
export const HERMES_REASONING_QUOTE_RE = /^\s*💭\s*\*\*(?:推理|Reasoning)[：:]\*\*\s*\n(?:(?:>|-#)[^\n]*\n)+\s*/u

/** Only the Hermes ACP harness gets the filter. */
export function isHermesAcpManifest(m) {
  return Boolean(m && (m.id === 'hermes-acp' || m.engine === 'hermes'))
}

export function newReasoningTailState() {
  return { messageId: null, streamed: '' }
}

export function resetReasoningTailSegment(state) {
  if (!state) return
  state.messageId = null
  state.streamed = ''
}

/** Body after a leading Hermes reasoning block, or null when the text does not start with one. */
export function stripHermesReasoningBlock(text) {
  const s = String(text ?? '')
  for (const re of [HERMES_REASONING_CODE_RE, HERMES_REASONING_QUOTE_RE]) {
    const m = re.exec(s)
    if (m) return s.slice(m[0].length)
  }
  return null
}

const chunkId = update => (update?.messageId === undefined || update?.messageId === null ? '' : String(update.messageId))

/**
 * Feed one ACP `session/update` through the filter.
 * @returns the update to map (the same object, or a copy whose text is the unstreamed suffix), or null to drop it.
 */
export function filterHermesReasoningTail(state, update) {
  if (!state || !update || typeof update !== 'object') return update
  const kind = String(update.sessionUpdate || '')
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    resetReasoningTailSegment(state)
    return update
  }
  if (kind !== 'agent_message_chunk' || update.content?.type !== 'text') return update
  const text = String(update.content.text ?? '')
  if (!text) return update
  const id = chunkId(update)
  if (state.messageId !== id) {
    state.messageId = id
    state.streamed = ''
  }
  const streamedTrim = state.streamed.trim()
  if (streamedTrim) {
    const tail = stripHermesReasoningBlock(text)
    if (tail !== null) {
      const tailTrim = tail.trim()
      if (tailTrim === streamedTrim) return null
      const lead = tail.replace(/^\s+/u, '')
      if (tailTrim.startsWith(streamedTrim)) {
        let suffix = lead.slice(streamedTrim.length)
        const streamedTrailingWs = state.streamed.slice(state.streamed.trimEnd().length)
        if (streamedTrailingWs && suffix.startsWith(streamedTrailingWs)) suffix = suffix.slice(streamedTrailingWs.length)
        if (!suffix.trim()) return null
        state.streamed += suffix
        return { ...update, content: { ...update.content, text: suffix } }
      }
    }
  }
  state.streamed += text
  return update
}
