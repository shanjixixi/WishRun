// JSON-lines reader for stream-json CLIs (#65). Zero dependencies, pure, push-based.
//
// Same idea as src/acp/client.mjs handleLine (one frame per line, blank lines skipped, an unparsable line logged and
// dropped instead of failing the stream), plus what a CLI's stdout really does and the ACP agents never did:
//   • a chunk boundary can cut a line anywhere, even inside a multi-byte UTF-8 character (half line) → bytes are
//     buffered and decoded only once the newline arrives;
//   • the last line may have no newline before the process exits (trailing line) → `end()` flushes it;
//   • log lines are mixed in (`npm warn …`, `Reconnecting…`) → handed to onText, never parsed as events;
//   • `\r\n` line endings;
//   • a single giant line (a tool result with a whole file) → past maxLineBytes the line is dropped as a whole and
//     reported through onOversize, so one runaway line cannot grow the buffer without bound.

export const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024

const NL = 0x0a

/**
 * @param {{
 *   onEvent: (obj: object, raw: string) => void,
 *   onText?: (line: string) => void,
 *   onOversize?: (bytes: number) => void,
 *   maxLineBytes?: number,
 * }} o
 */
export function createJsonLineReader({ onEvent, onText = () => {}, onOversize = () => {}, maxLineBytes = DEFAULT_MAX_LINE_BYTES } = {}) {
  let parts = [] // Buffers of the current (incomplete) line
  let size = 0
  let skipping = false // inside an oversize line: drop bytes until the next newline
  let skipped = 0
  const counts = { events: 0, text: 0, blank: 0, oversize: 0 }

  function emitLine(buf) {
    let line = buf.toString('utf8')
    if (line.endsWith('\r')) line = line.slice(0, -1)
    if (!line.trim()) { counts.blank++; return }
    const t = line.trim()
    if (t[0] === '{') {
      let obj
      try { obj = JSON.parse(t) } catch { obj = undefined }
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        counts.events++
        onEvent(obj, t)
        return
      }
    }
    counts.text++
    onText(line)
  }

  function overflow(extra) {
    skipping = true
    skipped = size + extra
    parts = []
    size = 0
  }

  return {
    counts,
    /** Feed one stdout chunk (Buffer or string). */
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      let start = 0
      for (;;) {
        const nl = buf.indexOf(NL, start)
        if (nl === -1) {
          const rest = buf.subarray(start)
          if (!rest.length) return
          if (skipping) { skipped += rest.length; return }
          if (size + rest.length > maxLineBytes) { overflow(rest.length); return }
          parts.push(Buffer.from(rest))
          size += rest.length
          return
        }
        const piece = buf.subarray(start, nl)
        start = nl + 1
        if (skipping) {
          counts.oversize++
          onOversize(skipped + piece.length)
          skipping = false
          skipped = 0
          continue
        }
        if (size + piece.length > maxLineBytes) {
          counts.oversize++
          onOversize(size + piece.length)
          parts = []
          size = 0
          continue
        }
        const line = parts.length ? Buffer.concat([...parts, piece]) : piece
        parts = []
        size = 0
        emitLine(line)
      }
    },
    /** Stream closed: flush a trailing line that never got its newline. */
    end() {
      if (skipping) {
        counts.oversize++
        onOversize(skipped)
        skipping = false
        skipped = 0
        return
      }
      if (!size) return
      const line = Buffer.concat(parts)
      parts = []
      size = 0
      emitLine(line)
    },
  }
}
