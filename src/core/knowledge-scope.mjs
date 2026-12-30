import { isAccountId } from './accounts.mjs'

// #140 / #154. Resolve from the host's session binding, never from tool or RPC arguments.
// A null read scope means unrestricted (chief). readOnly is not an access grant.
// #578 Shared memories of another account are not shared with this caller.
export function memoryInScope(mem, { projectId = '', agentId = '', accountId = '' } = {}) {
  return (mem.scope === 'global' && (isAccountId(mem.scopeId) ? mem.scopeId === accountId : !accountId))
    || (mem.scope === 'project' && Boolean(projectId) && mem.scopeId === projectId)
    || (mem.scope === 'agent' && Boolean(agentId) && mem.scopeId === agentId)
}

export function knowledgeReadScopes(core, sid) {
  const retired = Boolean(sid && core.isRetiredCardSession?.(sid))
  const card = sid ? core.db.getTodoBySessionId(sid) : null
  const ctx = sid && !card ? core.sessionContext?.(sid) : null
  const role = String(ctx?.role || '')
  const topic = sid && !card && (!role || role === 'chief') ? core.db.getTopicBySessionId(sid) : null
  const chief = !card && (role === 'chief' || Boolean(topic))
  const review = Boolean(card && card.reviewSessionId === sid)
  const memoryReadScope = retired ? { projectId: '', agentId: '' } : chief ? null : {
    projectId: (card ? card.projectId : role && ctx.projectId) || '',
    agentId: (card ? (review ? card.reviewerAgentId : card.agentId) : role && ctx.agentId) || '',
  }
  // #578 A Chief reads everything of its own account. Undefined while the workbench has one account.
  const accountId = core.db.accounts?.any() ? core.db.accounts.ownerOf(card || {
    projectId: ctx?.projectId, topicId: topic?.id || ctx?.topicId || (role === 'executor' && core.db.getExecutorTopic(sid)?.id), agentId: ctx?.agentId,
  }) : undefined
  if (memoryReadScope && accountId) memoryReadScope.accountId = accountId
  let documentReadScope = { role: 'none' }
  if (!retired) {
    if (card) {
      documentReadScope = { role: 'card', projectId: card.projectId || '', todoId: card.id, topicId: card.topicId || '' }
    } else if (role === 'executor') {
      documentReadScope = { role: 'executor', topicId: core.db.getExecutorTopic(sid)?.id || '' }
    } else if (chief) {
      documentReadScope = null
    } else if (role && role !== 'builder' && role !== 'reviewer' && ctx.projectId) {
      documentReadScope = { role: 'project', projectId: ctx.projectId }
    }
  }
  return { card, topic, retired, review, chief, role, accountId, memoryReadScope, documentReadScope }
}
