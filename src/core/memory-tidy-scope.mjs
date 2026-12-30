import { isAccountId } from './accounts.mjs'
import { memoryInScope } from './knowledge-scope.mjs'
import { isProtectedMemoryForTidy, sha256Hex } from './memory-ops.mjs'
import { isValidMemoryScope } from './memory-governance.mjs'

export const SCAN_LIMIT = 200
export const sameDomain = (a, b) => a.scope === b.scope && a.scopeId === b.scopeId
export const readable = (domain, access) => !access.readScope || memoryInScope(domain, access.readScope)
/** #578 Whether a domain belongs to the account that asks. Undefined asks for every account. */
export const ownDomain = (db, { scope, scopeId }, { accountId }) => accountId === undefined
  || accountId === (scope === 'global' ? scopeId : db.accounts.ownerOf({ [`${scope}Id`]: scopeId }))

// agentId selects the existing chief route. scopeId selects the memory owner.
export function tidyDomain(input, badInput) {
  const projectId = String(input.projectId || '').trim()
  const scope = input.scope ?? 'project'
  const scopeId = String(input.scopeId || (scope === 'project' && projectId) || '').trim()
  if (!isValidMemoryScope(scope) || (scope === 'global' ? scopeId && !isAccountId(scopeId) : !scopeId)
    || (scope === 'project' && projectId && projectId !== scopeId)) {
    throw badInput('请选择当前项目，或单独选择全局或角色记忆范围')
  }
  return { scope, scopeId, projectId: scope === 'project' ? scopeId : '' }
}

export function scopeExists(db, domain) {
  return domain.scope === 'project' ? Boolean(db.getProject(domain.scopeId))
    : domain.scope === 'agent' ? Boolean(db.getAgent(domain.scopeId)) : domain.scope === 'global'
}

// A legacy direct run can span owners. It never participates in scoped status/history.
export function scanMemories(db, domain, access) {
  const { scope, scopeId, projectId } = domain
  const rows = db.tidyRows({ scope, scopeId, projectId }, access.readScope)
  const active = rows.filter(m => m.status === 'approved' && !m.archivedAt)
  const checked = active.slice(0, SCAN_LIMIT)
  const counts = {
    visible: rows.length, eligible: active.length, checked: checked.length,
    protected: active.filter(isProtectedMemoryForTidy).length, uncheckedBudget: active.length - checked.length,
  }
  const snapshot = sha256Hex(JSON.stringify([domain, rows]))
  return {
    snapshot, active, rows: checked,
    coverage: {
      counts, limit: SCAN_LIMIT, truncated: counts.uncheckedBudget > 0,
      filters: { search: false, selection: false, status: 'approved', archived: 'exclude' },
      separateScopes: scope !== 'legacy',
    },
  }
}
