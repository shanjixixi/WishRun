import { t as translate } from './i18n/index.js'
// Knowledge base list helpers: plain-text row summaries plus memory filters and sorting.
// Pure functions so they can be unit-tested with node --test (no JSX).

export const MEMORY_CATEGORY_LABEL = {
  get general() { return translate('knowledge.guidelines') },
  get architecture() { return translate('knowledge.architecture') },
  get pitfall() { return translate('knowledge.lessonsLearned') },
  get convention() { return translate('knowledge.codingConventions') },
  get preference() { return translate('memory.preference') },
  get decision() { return translate('knowledge.decision') },
}

export function workerMemory(m) {
  return ['builder', 'reviewer', 'custom', 'worker'].includes(m.authorRole) || (m.authorRole === 'legacy' && Boolean(m.sourceTodoId))
}

export function memoryConflictMap(pairs) {
  const conflicts = new Map()
  const link = (id, peer) => {
    if (!conflicts.has(id)) conflicts.set(id, new Set())
    conflicts.get(id).add(peer)
  }
  for (const [a, b] of pairs) {
    link(a, b)
    link(b, a)
  }
  return conflicts
}

export function memoryWarning(warnings) {
  return warnings?.length ? translate('memory.similar', { ids: warnings.map(w => w.id).join(', ') }) : ''
}

export const MEMORY_SCOPE_FILTERS = [
  { value: '', get label() { return translate('knowledge.allScopes') } },
  { value: 'global', get label() { return translate('common.global') } },
  { value: 'project', get label() { return translate('common.project') } },
  { value: 'agent', label: 'Agent' },
]

export const KB_SORTS = [
  { value: 'updated-desc', get label() { return translate('knowledge.newestFirst') } },
  { value: 'updated-asc', get label() { return translate('knowledge.oldestFirst') } },
]

/** global | project | agent (anything else counts as global, matching scopeLabel). */
export function memoryScopeKey(m) {
  return m?.scope === 'project' || m?.scope === 'agent' ? m.scope : 'global'
}

function stripLeadingTitle(text, title) {
  const t = String(title || '').trim()
  if (!t || t.length < 2) return text
  if (!text.startsWith(t)) return text
  return text.slice(t.length).replace(/^[\s:：、,，.。;；|—–-]+/, '')
}

/**
 * Plain-text summary for list rows: strips Markdown markup so a 2-line clamp shows words.
 * Only paired emphasis (**x**, *x*, `x`, ~~x~~) and line-leading markers are removed. Underscores are
 * never touched, so identifiers such as scope_id / acceptance_results / HERMES_HOME stay intact.
 * When `title` is given and the body opens with it (e.g. "# 标题"), that echo is dropped.
 */
export function summarize(md = '', max = 200, { title = '' } = {}) {
  let text = String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^[\s|:-]*-{3,}[\s|:-]*$/gm, ' ')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/^\s*\[[ xX]\]\s+/gm, '')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*(?=\S)([^\n]*?\S)\*\*/g, '$1')
    .replace(/~~(?=\S)([^\n]*?\S)~~/g, '$1')
    .replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?![*\w])/g, '$1$2')
    .replace(/`+/g, '')
    .replace(/\|/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/([。！？；：，、])\s+/g, '$1')
    .trim()
  text = stripLeadingTitle(text, title)
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function hay(item) {
  return `${item.title || ''}\n${item.content || ''}\n${item.kind || ''}\n${item.category || ''}`.toLowerCase()
}

export function sortByUpdated(list, sort = 'updated-desc') {
  const dir = sort === 'updated-asc' ? 1 : -1
  return [...(list || [])].sort((a, b) => dir * ((Number(a?.updatedAt) || 0) - (Number(b?.updatedAt) || 0)))
}

/** Apply status / category / scope / keyword filters, then sort by updatedAt. */
export function filterMemories(memories, { status = '', category = '', scope = '', query = '', sort = 'updated-desc' } = {}) {
  const q = String(query || '').trim().toLowerCase()
  const out = (memories || []).filter(m => (
    (!status || m.status === status)
    && (!category || (m.category || 'general') === category)
    && (!scope || memoryScopeKey(m) === scope)
    && (!q || hay(m).includes(q))
  ))
  return sortByUpdated(out, sort)
}

export function filterDocuments(documents, { query = '', sort = 'updated-desc' } = {}) {
  const q = String(query || '').trim().toLowerCase()
  return sortByUpdated((documents || []).filter(d => !q || hay(d).includes(q)), sort)
}

/** Category filter options: the known categories plus any unknown value present in the data. */
export function memoryCategoryOptions(memories) {
  const present = new Set((memories || []).map(m => m.category || 'general'))
  const known = Object.keys(MEMORY_CATEGORY_LABEL)
  const values = [...known.filter(v => present.has(v)), ...[...present].filter(v => !known.includes(v)).sort()]
  return [{ value: '', label: translate('knowledge.allCategories') }, ...values.map(v => ({ value: v, label: MEMORY_CATEGORY_LABEL[v] || v }))]
}
