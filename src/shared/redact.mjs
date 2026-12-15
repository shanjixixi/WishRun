// Credential redaction shared by everything that writes harness traffic to disk: the ACP frame log, harness
// stderr lines, and scripts/redact-evidence.mjs (which adds per-file labels on top of the same patterns).
//
// Patterns:
//   MCP_TOKEN_RE  MCP bridge session token, full (36 hex) or already truncated (6..35 hex, optional `…`)
//   MEMORY_TOKEN_RE  memory token  mat./mct./mrt.<8+ chars>
//   BEARER_RE     Authorization: Bearer <value>
// The token can never be reconstructed from the output: the whole hex run is replaced, no prefix is kept.

export const MCP_TOKEN_RE = /\bmcp_[0-9a-f]{6,36}(?![0-9A-Za-z_])…?/g
export const MEMORY_TOKEN_RE = /\b(mat|mct|mrt)\.(?!<redacted>)[A-Za-z0-9._-]{8,}/g
export const BEARER_RE = /Bearer ([A-Za-z0-9._~+/=-]+)/g

export const REDACTED_MCP = 'mcp_<redacted>'

/**
 * Validate and compile per-harness redaction patterns into global RegExp instances.
 * Throws an Error with `{ reason: 'not-array' | 'not-string' | 'invalid-regex', index }` on invalid input.
 * @param {unknown} patterns
 * @param {{ stringsOnly?: boolean }} [opts]
 * @returns {RegExp[]}
 */
export function compileRedactPatterns(patterns, { stringsOnly = false } = {}) {
  if (patterns === undefined || (patterns === null && !stringsOnly)) return []
  if (!Array.isArray(patterns)) {
    throw Object.assign(new TypeError('redact patterns must be an array'), { reason: 'not-array', index: -1 })
  }
  const compiled = []
  for (let i = 0; i < patterns.length; i++) {
    const pat = patterns[i]
    if (!stringsOnly && pat instanceof RegExp) {
      compiled.push(pat.global ? pat : new RegExp(pat.source, `${pat.flags}g`))
      continue
    }
    if (typeof pat !== 'string') {
      throw Object.assign(new TypeError(`redact pattern [${i}] must be a string`), { reason: 'not-string', index: i })
    }
    try {
      compiled.push(new RegExp(pat, 'g'))
    } catch (err) {
      throw Object.assign(new SyntaxError(err.message), { reason: 'invalid-regex', index: i, cause: err })
    }
  }
  return compiled
}

/** Redact every credential pattern in a string (plus optional per-harness regexes). Non-strings are returned unchanged. */
export function redactText(text, extraPatterns = null) {
  if (typeof text !== 'string' || !text) return text
  let out = text
    .replace(MCP_TOKEN_RE, REDACTED_MCP)
    .replace(MEMORY_TOKEN_RE, '$1.<redacted>')
    .replace(BEARER_RE, 'Bearer <redacted>')
  if (Array.isArray(extraPatterns) && extraPatterns.length) {
    for (const pat of extraPatterns) {
      let re
      if (pat instanceof RegExp) {
        re = pat.global ? pat : new RegExp(pat.source, `${pat.flags}g`)
        // Defensive reset for callers that also use .test()/.exec() on the shared RegExp
        // (String.prototype.replace with /g also resets lastIndex on its own).
        re.lastIndex = 0
      } else {
        re = new RegExp(String(pat), 'g')
      }
      out = out.replace(re, '<redacted>')
      if (pat instanceof RegExp && pat.global) re.lastIndex = 0
    }
  }
  return out
}

/** True when `text` still holds anything redactText would change. */
export function hasSecret(text, extraPatterns = null) {
  return typeof text === 'string' && redactText(text, extraPatterns) !== text
}
