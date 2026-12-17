// Pure helpers for the task drawer diff viewer (no React, so `node --test` can import them).
// Splits a per-file unified diff into the raw git header (diff --git / index / --- / +++, shown folded) and body
// rows with old / new line numbers and a separate +/- sign column, so an added "- item" line never reads as "+-".

export const DIFF_WRAP_KEY = 'infinite-code:diff-wrap'

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/
// Appended by src/core/diff-budget.mjs clampDiffEntry when a file diff is cut to the budget.
const TRUNCATED_RE = /^\.\.\. \(\d+ more lines truncated\)$/

/** Long-line wrapping preference: on unless the user switched it off ('0'). Storage errors fall back to on. */
export function readDiffWrap(storage = globalThis.localStorage) {
  try {
    return storage?.getItem(DIFF_WRAP_KEY) !== '0'
  } catch {
    return true
  }
}

export function writeDiffWrap(on, storage = globalThis.localStorage) {
  try {
    storage?.setItem(DIFF_WRAP_KEY, on ? '1' : '0')
  } catch {}
  return Boolean(on)
}

/**
 * hunk text -> { meta: string[], rows: [{ kind, sign, text, oldNo, newNo }], maxLineNo }
 * kind: 'hunk' (@@ locator, kept in the body) | 'add' | 'del' | 'ctx' | 'note' ("\ No newline…" or the truncation
 * marker) | 'meta' (a header line of a later file section). Text without any @@ (a raw snippet) is all body, without
 * line numbers.
 */
export function parseDiffLines(hunk) {
  const lines = String(hunk || '').replace(/\r\n/g, '\n').split('\n')
  while (lines.length && lines[lines.length - 1] === '') lines.pop()
  const hasHunk = lines.some(line => HUNK_RE.test(line))
  const meta = []
  const rows = []
  let inBody = !hasHunk
  let seenBody = false
  let oldNo = null
  let newNo = null
  let maxLineNo = 0
  const bump = n => { if (n > maxLineNo) maxLineNo = n }
  for (const line of lines) {
    const m = HUNK_RE.exec(line)
    if (m) {
      inBody = true
      seenBody = true
      oldNo = Number(m[1])
      newNo = Number(m[2])
      rows.push({ kind: 'hunk', sign: '', text: line, oldNo: null, newNo: null })
      continue
    }
    if (hasHunk && line.startsWith('diff --git ')) inBody = false
    if (!inBody) {
      if (seenBody) rows.push({ kind: 'meta', sign: '', text: line, oldNo: null, newNo: null })
      else meta.push(line)
      continue
    }
    if (line.startsWith('\\') || TRUNCATED_RE.test(line)) {
      rows.push({ kind: 'note', sign: '', text: line, oldNo: null, newNo: null })
    } else if (line.startsWith('+')) {
      rows.push({ kind: 'add', sign: '+', text: line.slice(1), oldNo: null, newNo })
      if (newNo !== null) bump(newNo++)
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'del', sign: '-', text: line.slice(1), oldNo, newNo: null })
      if (oldNo !== null) bump(oldNo++)
    } else {
      rows.push({ kind: 'ctx', sign: '', text: line.startsWith(' ') ? line.slice(1) : line, oldNo, newNo })
      if (oldNo !== null) bump(oldNo++)
      if (newNo !== null) bump(newNo++)
    }
  }
  return { meta, rows, maxLineNo }
}
