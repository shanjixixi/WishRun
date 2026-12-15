import { t as translate } from './i18n/index.js'
/**
 * #69 Topic brief display limits, pure helpers (unit-tested by test/k69-topic-brief.test.mjs).
 *
 * The brief card sits above the conversation. Its fields can hold up to 2000 chars each (db contract in
 * src/core/diff-budget.mjs), so the card is folded to a one-line summary by default, capped in height when
 * expanded, and each long field shows a structure-safe head with 「展开全文」. Display only: brief_json is
 * never rewritten.
 */

export const BRIEF_EXPANDED_KEY = 'infinite-code:brief-expanded'

/** Fields in display order: what needs the user first, then what is stuck, then the ledger. */
export const BRIEF_FIELDS = [
  { key: 'waitingOnYou', get label() { return translate('topicBrief.decision') }, tone: 'warn' },
  { key: 'blocked', get label() { return translate('topicBrief.blocker') }, tone: 'danger' },
  { key: 'goal', get label() { return translate('topicBrief.goal') }, tone: '' },
  { key: 'progress', get label() { return translate('topicBrief.progress') }, tone: '' },
  { key: 'next', get label() { return translate('topicBrief.next') }, tone: '' },
]

/** Summary-row priority on the folded card: 待决策 > 阻塞 > 进展 > 目标 (下一步 only as a last resort). */
export const BRIEF_SUMMARY_PRIORITY = ['waitingOnYou', 'blocked', 'progress', 'goal', 'next']

/** A field longer than this (code points) shows a head plus 「展开全文」. */
export const BRIEF_FIELD_LIMIT = 240

/** When a long field's first block is smaller than this, the next block is cut into rather than dropped. */
const MIN_PARTIAL_BUDGET = 60

function fieldText(brief, key) {
  const v = brief?.[key]
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim()
}

export function charCount(text) {
  return Array.from(String(text || '')).length
}

/** Fields that have content, in BRIEF_FIELDS order, as { key, label, tone, text }. */
export function briefRows(brief) {
  return BRIEF_FIELDS.map(f => ({ ...f, text: fieldText(brief, f.key) })).filter(r => r.text)
}

export function hasBriefContent(brief) {
  return briefRows(brief).length > 0
}

export function briefTotalChars(brief) {
  return briefRows(brief).reduce((n, r) => n + charCount(r.text), 0)
}

/** Markdown → one plain line for the folded summary (no fences, list markers, emphasis or link syntax). */
export function plainSummaryText(text, maxChars = 200) {
  const out = String(text || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter(line => !/^\s*```/.test(line))
    .map(line => line
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/^\s*>\s?/, '')
      .replace(/^\s*(?:[-*+]|\d+\.)\s+(?:\[[ xX]\]\s+)?/, ''))
    .join(' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt) => (alt ? translate('topicBrief.image', { alt }) : translate('topicBrief.image2')))
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~)(.+?)\1/g, '$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(out)
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : out
}

/** The row the folded card shows: { key, label, tone, text, summary } or null when the brief is empty. */
export function pickBriefSummary(brief) {
  for (const key of BRIEF_SUMMARY_PRIORITY) {
    const text = fieldText(brief, key)
    if (text) {
      const field = BRIEF_FIELDS.find(f => f.key === key)
      return { ...field, text, summary: plainSummaryText(text) }
    }
  }
  return null
}

export function readBriefExpanded(storage = globalThis.localStorage) {
  try {
    return storage?.getItem(BRIEF_EXPANDED_KEY) === '1'
  } catch {
    return false
  }
}

export function writeBriefExpanded(value, storage = globalThis.localStorage) {
  const next = Boolean(value)
  try {
    storage?.setItem(BRIEF_EXPANDED_KEY, next ? '1' : '0')
  } catch {
    // Private mode / quota: the choice still applies for this page.
  }
  return next
}

/**
 * Whether the card opens expanded. Default folded; a stored choice applies; a pending decision
 * (waitingOnYou) always opens it so the decision is never hidden behind the fold.
 */
export function briefStartsExpanded({ waitingOnYou = '', stored = false } = {}) {
  if (String(waitingOnYou || '').trim()) return true
  return stored === true
}

// ---------------------------------------------------------------------------------------------
// Structure-safe truncation
// ---------------------------------------------------------------------------------------------

const FENCE_OPEN = /^```([^\s`]*)\s*$/
const FENCE_CLOSE = /^```\s*$/
const LIST_ITEM = /^\s*(?:[-*+]|\d+\.)\s+/

/**
 * Split a field into segments that may be kept or dropped whole: a fenced code block, one list item,
 * a paragraph, or a blank-line run. Each segment keeps its original lines so the head is a prefix of
 * the source text (only the cut point changes).
 */
export function splitBriefSegments(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n')
  const segs = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      const start = i
      while (i < lines.length && !lines[i].trim()) i++
      segs.push({ kind: 'blank', lines: lines.slice(start, i) })
      continue
    }
    if (FENCE_OPEN.test(line)) {
      const start = i
      i++
      while (i < lines.length && !FENCE_CLOSE.test(lines[i])) i++
      const closed = i < lines.length
      if (closed) i++
      segs.push({ kind: 'code', lines: lines.slice(start, i), closed })
      continue
    }
    if (LIST_ITEM.test(line)) {
      segs.push({ kind: 'li', lines: [line] })
      i++
      continue
    }
    const start = i
    i++
    while (i < lines.length && lines[i].trim() && !FENCE_OPEN.test(lines[i]) && !/^```/.test(lines[i]) && !LIST_ITEM.test(lines[i])) i++
    segs.push({ kind: 'para', lines: lines.slice(start, i) })
  }
  return segs
}

/** Cut prose to `budget` code points without leaving an open `code`, **bold** or [link]( behind. */
export function cutProse(text, budget) {
  const chars = Array.from(String(text || ''))
  if (chars.length <= budget) return chars.join('')
  let head = chars.slice(0, Math.max(1, budget)).join('')
  for (let guard = 0; guard < 8; guard++) {
    let changed = false
    const ticks = (head.match(/`/g) || []).length
    if (ticks % 2 === 1) {
      head = head.slice(0, head.lastIndexOf('`'))
      changed = true
    }
    for (const mark of ['**', '__', '~~']) {
      const n = head.split(mark).length - 1
      if (n % 2 === 1) {
        head = head.slice(0, head.lastIndexOf(mark))
        changed = true
      }
    }
    const lb = head.lastIndexOf('[')
    if (lb >= 0) {
      const tail = head.slice(lb)
      if (!/^\[[^\]]*\]\([^)]*\)/.test(tail) && !/^\[[^\]]*\](?!\()/.test(tail)) {
        head = head.slice(0, lb)
        changed = true
      }
    }
    if (!changed) break
  }
  return `${head.replace(/\s+$/, '')}…`
}

function partialSegment(seg, budget) {
  if (seg.kind === 'code') {
    // Keep whole lines inside the fence and close it again so the head still parses as one code block.
    const [open, ...rest] = seg.lines
    const body = seg.closed ? rest.slice(0, -1) : rest
    const kept = []
    let used = charCount(open) + 4
    for (const line of body) {
      const n = charCount(line) + 1
      if (kept.length > 0 && used + n > budget) break
      kept.push(line)
      used += n
    }
    if (kept.length < body.length) kept.push('…')
    return [open, ...kept, '```'].join('\n')
  }
  if (seg.kind === 'li') {
    const line = seg.lines[0]
    const marker = LIST_ITEM.exec(line)[0]
    return marker + cutProse(line.slice(marker.length), Math.max(1, budget - charCount(marker)))
  }
  return cutProse(seg.lines.join('\n'), budget)
}

/**
 * Head of a long field: { truncated, head, total }. Under the limit the head is the full text.
 * Over it, whole segments are kept while they fit; the first segment that does not fit is cut at a line
 * (code) or with a balanced prose cut (paragraph / list item), never in a way that opens a structure it
 * cannot close. The result therefore parses into a prefix of the full text's blocks.
 */
export function truncateBriefField(text, limit = BRIEF_FIELD_LIMIT) {
  const src = String(text || '')
  const total = charCount(src)
  if (total <= limit) return { truncated: false, head: src, total }
  const segs = splitBriefSegments(src)
  const parts = []
  let used = 0
  for (const seg of segs) {
    const segText = seg.lines.join('\n')
    const n = charCount(segText) + (parts.length ? 1 : 0)
    if (used + n <= limit) {
      parts.push(segText)
      used += n
      continue
    }
    if (seg.kind === 'blank') break
    const remaining = limit - used
    const hasContent = parts.some(p => p.trim())
    if (!hasContent || remaining >= MIN_PARTIAL_BUDGET) parts.push(partialSegment(seg, Math.max(MIN_PARTIAL_BUDGET, remaining)))
    break
  }
  const head = parts.join('\n').replace(/\s+$/, '')
  return { truncated: true, head, total }
}
