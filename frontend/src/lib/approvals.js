import { t as translate } from './i18n/index.js'
import { topicDisplayTitle } from './topic-locator.js'
// Pure selector aggregating human-in-the-loop items waiting for approval across topics and todos.

const PRIORITY = Object.freeze({
  'todo-deploy': 0,
  'todo-unreviewed-merge': 1,
  'topic-waiting': 2,
  'todo-question': 3,
  'todo-plan': 4,
})

export function collectPendingApprovals(state = {}) {
  const items = []
  const projects = Array.isArray(state?.projects) ? state.projects : []
  const projectNameById = new Map(projects.map(p => [p.id, p.displayName || p.name || p.id]))

  for (const topic of Array.isArray(state?.topics) ? state.topics : []) {
    if (!topic || topic.archived) continue
    const w = topic.waiting
    if (!w || w.answeredAt) continue
    const proj = topic.projectId ? (projectNameById.get(topic.projectId) || '') : ''
    const detail = String(w.question || w.prompt || w.title || w.summary || '').trim()
    items.push({
      key: `topic-waiting:${topic.id}`,
      kind: 'topic-waiting',
      badge: translate('board.awaitingReply'),
      tone: 'warn',
      title: topicDisplayTitle(topic, translate('app.untitledTopic')),
      subtitle: detail || (proj ? translate('approvals.leadNeedsYourDecision', { proj }) : translate('approvals.leadNeedsYourDecision2')),
      topicId: topic.id,
      todoId: '',
      projectId: topic.projectId || '',
      at: Number(w.at || w.createdAt || topic.updatedAt || 0),
    })
  }

  for (const todo of Array.isArray(state?.todos) ? state.todos : []) {
    if (!todo || todo.phase === 'done' || todo.phase === 'closed') continue
    const proj = todo.projectId ? (projectNameById.get(todo.projectId) || '') : ''
    const title = todo.number != null ? `#${todo.number} ${todo.title || translate('approvals.untitledTask')}` : (todo.title || translate('approvals.untitledTask'))
    const at = Number(todo.updatedAt || todo.createdAt || 0)

    if (todo.kind === 'deploy' && todo.gateOwner === 'human' && !todo.deployApprovedAt) {
      items.push({
        key: `todo-deploy:${todo.id}`,
        kind: 'todo-deploy',
        badge: translate('approvals.approveDeployment'),
        tone: 'danger',
        title,
        subtitle: proj ? translate('approvals.manualDeploymentApprovalRequired', { proj }) : translate('approvals.manualDeploymentApprovalRequired2'),
        topicId: todo.topicId || '',
        todoId: todo.id,
        projectId: todo.projectId || '',
        at,
      })
    }
    if (todo.unreviewedMergeAskSha) {
      items.push({
        key: `todo-unreviewed-merge:${todo.id}`,
        kind: 'todo-unreviewed-merge',
        badge: translate('approvals.unreviewedMerge'),
        tone: 'danger',
        title,
        subtitle: proj ? translate('approvals.awaitingMergeApproval', { proj }) : translate('approvals.awaitingMergeApproval2'),
        topicId: todo.topicId || '',
        todoId: todo.id,
        projectId: todo.projectId || '',
        at,
      })
    }
    if (todo.phase === 'confirm' && todo.hasQuestion) {
      items.push({
        key: `todo-question:${todo.id}`,
        kind: 'todo-question',
        badge: translate('approvals.needsReply'),
        tone: 'warn',
        title,
        subtitle: proj ? translate('approvals.agentNeedsYourReply', { proj }) : translate('approvals.agentNeedsYourReply2'),
        topicId: todo.topicId || '',
        todoId: todo.id,
        projectId: todo.projectId || '',
        at,
      })
    } else if (todo.phase === 'confirm' && todo.hasPlan) {
      items.push({
        key: `todo-plan:${todo.id}`,
        kind: 'todo-plan',
        badge: translate('approvals.pendingPlan'),
        tone: 'accent',
        title,
        subtitle: proj ? translate('approvals.planAwaitingApproval', { proj }) : translate('approvals.planAwaitingApproval2'),
        topicId: todo.topicId || '',
        todoId: todo.id,
        projectId: todo.projectId || '',
        at,
      })
    }
  }

  items.sort((a, b) => {
    const p = (PRIORITY[a.kind] ?? 9) - (PRIORITY[b.kind] ?? 9)
    if (p !== 0) return p
    return b.at - a.at
  })
  return items
}
