import { t as translate } from './i18n/index.js'
// Topic ownership in the chat header: new topics start independent, the header pill shows and changes the project,
// and the board follows the active topic once it gets a project. Pure helpers without JSX or DOM for node --test.

/** Payload of every 「new topic」 entry: an independent topic, never the project that happens to be selected. */
export function newTopicPayload() {
  return { projectId: '' }
}

/**
 * Should the board follow the active topic's project? Only while the same topic stays active and its ownership
 * moved to a non-empty project (the lead's set_topic_project, or a change from the pill / sidebar). Switching
 * topics, the first snapshot and un-assigning never move the board.
 */
export function shouldFollowTopicProject(prev = {}, next = {}) {
  const prevTopic = String(prev?.topicId || '')
  const nextTopic = String(next?.topicId || '')
  const nextProject = String(next?.projectId || '')
  if (!prevTopic || prevTopic !== nextTopic || !nextProject) return false
  return nextProject !== String(prev?.projectId || '')
}

/** Display name of a project for the pill and its menu (display name, then name, then id). */
export function topicProjectName(project) {
  if (!project) return ''
  return String(project.displayName || project.name || project.id || '').trim()
}

/**
 * Header pill model. kind: 'project' | 'unassigned' | 'missing' | 'none' (nothing to show: no topic, or an
 * unassigned topic while no project exists). `label` is the full text, `compactLabel` the text for narrow headers
 * (same as label unless it differs), `title` the tooltip.
 */
export function formatTopicOwnershipBadge(topic, projects) {
  const none = { kind: 'none', projectId: '', project: null, label: '', compactLabel: '', title: '' }
  if (!topic) return none
  const list = (Array.isArray(projects) ? projects : []).filter(p => p && p.id)
  const pid = String(topic.projectId || '')
  if (!pid) {
    if (!list.length) return none
    return {
      kind: 'unassigned',
      projectId: '',
      project: null,
      label: translate('topicOwnership.unassignedAuto'),
      compactLabel: translate('topicOwnership.unassigned'),
      title: translate('topicOwnership.unassignedTitle'),
    }
  }
  const project = list.find(p => p.id === pid)
  if (!project) {
    return {
      kind: 'missing',
      projectId: pid,
      project: null,
      label: translate('topicOwnership.missing'),
      compactLabel: translate('topicOwnership.missing'),
      title: translate('topicOwnership.missingTitle', { id: pid }),
    }
  }
  const name = topicProjectName(project)
  return { kind: 'project', projectId: pid, project, label: name, compactLabel: name, title: translate('topicOwnership.projectTitle', { name }) }
}

/** Menu entries: every project (the current one checked), then 「keep independent」 (checked while unassigned). */
export function topicOwnershipOptions(topic, projects) {
  const current = String(topic?.projectId || '')
  const list = (Array.isArray(projects) ? projects : []).filter(p => p && p.id).map(p => ({
    projectId: p.id,
    project: p,
    label: topicProjectName(p),
    current: p.id === current,
    independent: false,
  }))
  return [...list, { projectId: '', project: null, label: translate('topicOwnership.keepIndependent'), current: !current, independent: true }]
}

/**
 * Fixed-position menu under the pill, clamped into the viewport (the chat pane clips overflow, so the menu is
 * portaled to <body> and placed in viewport coordinates).
 */
export function ownershipMenuPosition(rect, { width: vw = 0, height: vh = 0 } = {}, { menuWidth = 264, gap = 4, margin = 8, maxHeight = 320, minHeight = 120 } = {}) {
  const width = Math.max(160, Math.min(menuWidth, vw - margin * 2))
  const left = Math.max(margin, Math.min(Math.round(Number(rect?.left) || 0), vw - width - margin))
  const top = Math.round((Number(rect?.bottom) || 0) + gap)
  const room = Math.max(minHeight, Math.min(maxHeight, vh - top - margin))
  return { left: Math.round(left), top, width: Math.round(width), maxHeight: Math.round(room) }
}
