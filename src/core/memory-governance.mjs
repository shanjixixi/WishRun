import { collapseText, isProtectedMemoryForTidy, memoryWordSimilarity, tokenizeMemoryText } from './memory-ops.mjs'

export function similarMemories(memory, candidates) {
  const body = tokenizeMemoryText(memory.content)
  const all = tokenizeMemoryText(memory.title + ' ' + memory.content)
  const hits = []
  for (const m of candidates) {
    if (m.id === memory.id || m.scope !== memory.scope || m.scopeId !== memory.scopeId) continue
    const score = Math.max(
      memoryWordSimilarity(all, m.title + ' ' + m.content),
      memoryWordSimilarity(body, m.content),
      Number(memory.content === m.content),
    )
    if (score >= 0.8) hits.push({ id: m.id, score, message: `已有相似条目 ${m.id}，建议核对后合并` })
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, 5)
}

// Advisory only. Group by owner and category before comparing polarity or single-valued settings.
const negative = /(?:禁止|严禁|不得|不可|不要|不能|无需|不允许|不应|不使用|不启用|关闭|禁用|停用|避免|\b(?:never|not|disallow|forbid|disable[d]?|off|false)\b)/gi
const positive = /(?:允许|必须|应该|需要|可以|开启|打开|启用|使用|\b(?:allow|must|should|always|enable[d]?|on|true)\b)/gi

// Index comparable claims once. Two different values in a bucket give each entry
// a counterexample without constructing all pairs of a large set of duplicates.
export function memoryConflicts(rows) {
  const buckets = new Map()
  const conflicts = new Map()
  for (const m of rows) {
    if (m.archivedAt || m.status !== 'approved' || !['decision', 'pitfall'].includes(m.category)) continue
    const add = (kind, subject, value) => {
      if (!subject) return
      const key = JSON.stringify([m.scope, m.scopeId, m.category, kind, subject])
      if (!buckets.has(key)) buckets.set(key, [])
      buckets.get(key).push({ id: m.id, value })
    }
    const body = collapseText(m.content).toLowerCase()
    const rawTitle = collapseText(m.title).toLowerCase()
    const title = rawTitle.replace(/\s+/g, '')
    const stripped = body.replace(negative, '')
    const subject = stripped.replace(positive, '').replace(/[\s，。.!！]/g, '')
    const denied = stripped !== body
    add('polarity', title, denied)
    add('subject', subject, denied)
    // Strip direction words before spaces so English word boundaries still match.
    const topic = rawTitle.replace(negative, '')
    add('title', topic.replace(positive, '').replace(/\s+/g, ''), topic !== rawTitle)
    const assignment = body.match(/^(.{1,32}?)(?:应为|改为|设为|使用|采用|为|是|[:：=]|\bis\b)\s*([\w./-]+)[。.]?$/i)
    if (assignment) add('assignment', assignment[1], assignment[2])
    if (/^[\w./-]+$/.test(body)) add('value', title, body)
    if (/\d/.test(body)) add('number', [title, body.replace(/\d+/g, '#')], body)
  }
  for (const bucket of buckets.values()) {
    const first = bucket[0]
    const other = bucket.find(item => item.value !== first.value)
    if (!other) continue
    for (const item of bucket) {
      const pair = [item.id, item.value === first.value ? other.id : first.id].sort()
      conflicts.set(JSON.stringify(pair), pair)
    }
  }
  return [...conflicts.values()]
}

export function duplicateGroups(rows) {
  const groups = new Map()
  for (const m of rows) {
    if (m.archivedAt || m.status !== 'approved' || isProtectedMemoryForTidy(m)) continue
    // Preserve case and whitespace: they may be significant in code.
    const key = JSON.stringify([m.scope, m.scopeId, m.category, m.title, m.content])
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(m.id)
  }
  return [...groups.values()].filter(ids => ids.length > 1).map(ids => ({ sourceIds: ids, keepId: ids[0] }))
}

export function staleCandidates(rows, now = Date.now()) {
  return rows.filter(m => m.updatedAt < now - 90 * 86400000 && !isProtectedMemoryForTidy(m))
    .sort((a, b) => a.updatedAt - b.updatedAt).slice(0, 5).map(m => m.id)
}
