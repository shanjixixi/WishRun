// Pure topic title auto-naming helpers for infinite-code (zero external dependencies, inspired by the legacy plugin).

const DEFAULT_TOPIC_TITLE_RE = /^新话题(?:\s+\d+)?$/

const LEADING_POLITE_RE = /^(?:(?:你好|您好|嗨|hi|hello|hey|麻烦|请帮我|帮我|请问|请|我想|我需要|能不能|能否|可以帮我|帮忙|顺便|现在|先|直接|麻烦你)[，,：:\s]*)+/i

export function isDefaultTopicTitle(title) {
  const s = String(title || '').trim()
  return !s || DEFAULT_TOPIC_TITLE_RE.test(s)
}

/**
 * Synchronously distill a concise, human-readable provisional topic title (<= maxChars) from the
 * first human message. Strips code fences, URLs, markdown syntax, and polite lead-ins.
 */
export function distillProvisionalTitle(rawText, { maxChars = 18 } = {}) {
  const limit = Math.max(6, Math.min(40, Math.floor(Number(maxChars) || 18)))
  let text = String(rawText || '')
  if (!text.trim()) return ''

  // Drop fenced code blocks, images, markdown links (keep link text), inline code backticks, URLs,
  // attachment references (attachment://id, /api/attachments/id, bare att-<hex> ids), @mentions.
  text = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/attachment:\/\/\S*|\/api\/attachments\/\S*|(?<![A-Za-z0-9_-])att-[0-9a-f]{12}(?![A-Za-z0-9_-])/gi, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^[#>*\-\d.、]+\s*/gm, '')
    .replace(/(?:^|\s)@[\w\u4e00-\u9fa5.-]+/g, ' ')

  // Take the first non-empty line, then first clause before hard sentence break.
  const firstLine = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(Boolean) || ''
  if (!firstLine) return ''

  let cleaned = firstLine.replace(/\s+/g, ' ').trim()
  cleaned = cleaned.replace(LEADING_POLITE_RE, '').trim()
  if (!cleaned) cleaned = firstLine.replace(/\s+/g, ' ').trim()

  // Prefer the first sentence/clause if long.
  const clause = cleaned.split(/[。！？!?\n]/).map(s => s.trim()).find(Boolean) || cleaned
  const trimmed = clause.replace(/^[，,：:；;、\-—\s]+|[，,：:；;、\-—.。！？!?\s]+$/g, '').trim()
  if (!trimmed) return ''

  const chars = [...trimmed]
  if (chars.length <= limit) return trimmed
  return `${chars.slice(0, limit - 1).join('').trim()}…`
}
