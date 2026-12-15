import { t as translate } from './i18n/index.js'
// #62 knowledge-base governance helpers: memory owner badges, owner filter options and list pagination.
// Pure functions (no JSX) so node --test can cover them directly.

export const PAGE_SIZES = Object.freeze([20, 50, 100])
export const DEFAULT_PAGE_SIZE = 20

export function normalizePageSize(size) {
  const n = Number(size)
  return PAGE_SIZES.includes(n) ? n : DEFAULT_PAGE_SIZE
}

/**
 * Slice one page. `page` is 1-based and clamped into [1, pageCount] so a shrinking list (search, delete,
 * archive) never leaves the view on an empty page past the end.
 */
export function paginate(list, page = 1, pageSize = DEFAULT_PAGE_SIZE) {
  const arr = Array.isArray(list) ? list : []
  const size = normalizePageSize(pageSize)
  const total = arr.length
  const pageCount = Math.max(1, Math.ceil(total / size))
  const p = Math.min(pageCount, Math.max(1, Math.floor(Number(page) || 1)))
  const start = (p - 1) * size
  const items = arr.slice(start, start + size)
  return { items, page: p, pageSize: size, pageCount, total, from: total ? start + 1 : 0, to: start + items.length }
}

/** Page buttons: first, last, current ±1, with '…' gaps. e.g. (5, 9) → [1, '…', 4, 5, 6, '…', 9]. */
export function pageWindow(page, pageCount) {
  const n = Math.max(1, Number(pageCount) || 1)
  const p = Math.min(n, Math.max(1, Number(page) || 1))
  const keep = new Set([1, n, p - 1, p, p + 1].filter(x => x >= 1 && x <= n))
  const out = []
  let prev = 0
  for (const x of [...keep].sort((a, b) => a - b)) {
    if (prev && x - prev === 2) out.push(prev + 1) // a one-page gap shows the page itself, not '…'
    else if (prev && x - prev > 2) out.push('…')
    out.push(x)
    prev = x
  }
  return out
}

/**
 * Skill ledger (diagnostics.teamSkills: [{ projectId, projectName, branch, skills: [...], error }]) flattened
 * into one row list for a single paged table; `query` matches skill name, description or project name.
 * Groups without skills (error / none yet) are returned separately so they still show one compact line each.
 */
export function flattenTeamSkills(groups = [], query = '') {
  const q = String(query || '').trim().toLowerCase()
  const rows = []
  const notes = []
  let total = 0
  for (const g of Array.isArray(groups) ? groups : []) {
    const skills = Array.isArray(g?.skills) ? g.skills : []
    total += skills.length
    if (g?.error || !skills.length) notes.push({ projectId: g?.projectId, projectName: g?.projectName, branch: g?.branch, error: g?.error || '' })
    for (const sk of skills) {
      const hay = `${sk.name || ''}\n${sk.description || ''}\n${g.projectName || ''}`.toLowerCase()
      if (!q || hay.includes(q)) rows.push({ key: `${g.projectId}:${sk.dir || sk.name}`, projectId: g.projectId, projectName: g.projectName, branch: g.branch, skill: sk })
    }
  }
  return { rows, notes, total }
}

/** Doctor checks split into the ones that must stay visible (warn / fail) and the passes that fold away. */
export function splitDoctorChecks(checks = []) {
  const list = Array.isArray(checks) ? checks : []
  const attention = list.filter(c => c?.status !== 'pass')
  const passed = list.filter(c => c?.status === 'pass')
  return { attention, passed, total: list.length, passCount: passed.length }
}

export function shortId(id) {
  const s = String(id || '')
  return s.length > 6 ? s.slice(-6) : s
}

/**
 * Who a memory belongs to, as shown on its card:
 *   项目 · <displayName> | Agent · <name> | 全局
 * An id that resolves to nothing shows its last 6 chars with warn tone; a legacy scope value (e.g. migrated
 * 'chief') is flagged too, because injection and MCP only understand global / project / agent.
 */
export function resolveMemoryOwner(m, projects = [], agents = []) {
  const scope = m?.scope
  const sid = String(m?.scopeId || '')
  if (scope === 'project' || scope === 'agent') {
    const kind = scope === 'project' ? translate('common.project') : 'Agent'
    if (!sid) return { kind: scope, label: translate('kbGovernance.unspecified', { kind }), warn: true, title: translate('kbGovernance.memoryHasNoOwnerIdAnd', { kind }) }
    const found = scope === 'project'
      ? (projects || []).find(p => p.id === sid)
      : (agents || []).find(a => a.id === sid)
    const name = found ? (scope === 'project' ? (found.displayName || found.name) : found.name) : ''
    if (name) return { kind: scope, label: `${kind} · ${name}`, warn: false, title: translate('kbGovernance.owner', { kind, name, sid }) }
    return { kind: scope, label: `${kind} · ${shortId(sid)}`, warn: true, title: translate('kbGovernance.idNotFoundItMayHave', { kind, sid }) }
  }
  if (!scope || scope === 'global') return { kind: 'global', label: translate('common.global'), warn: false, title: translate('kbGovernance.globalMemoryForEveryProjectAnd') }
  return { kind: 'legacy', label: translate('kbGovernance.globalLegacy', { scope }), warn: true, title: translate('kbGovernance.legacyScopeIsIgnoredByContext', { scope }) }
}

export function memoryOwnerKey(m) {
  const scope = m?.scope || 'global'
  return scope === 'project' || scope === 'agent' ? `${scope}:${m?.scopeId || ''}` : scope
}

/** Owner filter options for the memories present (with counts), most populated first. */
export function memoryOwnerOptions(memories = [], projects = [], agents = []) {
  const map = new Map()
  for (const m of memories || []) {
    const key = memoryOwnerKey(m)
    const cur = map.get(key)
    if (cur) cur.count += 1
    else map.set(key, { value: key, owner: resolveMemoryOwner(m, projects, agents), count: 1 })
  }
  const opts = [...map.values()]
    .sort((a, b) => b.count - a.count || a.owner.label.localeCompare(b.owner.label))
    .map(o => ({ value: o.value, label: translate('common.withDetail', { label: o.owner.label, detail: o.count }), warn: o.owner.warn }))
  return [{ value: '', label: translate('kbGovernance.allOwners'), warn: false }, ...opts]
}
