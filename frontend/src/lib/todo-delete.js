import { t as translate } from './i18n/index.js'
// Task-card deletion wording (#45). The text mirrors what the backend todo-action delete really does
// (orchestrator deleteTodoSafely + db.deleteTodoCascade); keep both in step.

export const TODO_ACTIVE_PHASES = Object.freeze(['queued', 'building', 'reviewing', 'merging'])

const PHASE_WORD = Object.freeze({ get queued() { return translate('phase.queued') }, get building() { return translate('phase.building') }, get reviewing() { return translate('phase.reviewing') }, get merging() { return translate('phase.merging') } })

/** Lines for the confirm dialog, before the user agrees. */
export function todoDeleteConfirmLines(todo = {}) {
  const lines = []
  if (TODO_ACTIVE_PHASES.includes(todo.phase)) {
    lines.push(todo.phase === 'merging'
      ? translate('todoDelete.mergeInProgressDeletionIsBlocked')
      : translate('todoDelete.thisCardIsDeletionStopsThe', { value: PHASE_WORD[todo.phase] }))
  }
  if (todo.worktreePath || todo.branchName) {
    lines.push(translate('todoDelete.thisWorkbenchsIsolatedWorktreeAndUncommitted'))
    lines.push(translate('todoDelete.externalWorktreesAndTheirBranchesWill'))
  }
  lines.push(translate('todoDelete.thisAlsoDeletesQueueEntriesSchedules'))
  lines.push(translate('todoDelete.documentsWillStayAndBeUnlinked'))
  return lines
}

/** One-line toast after the delete succeeded, built from the backend report (todoDelete). */
export function summarizeTodoDelete(report) {
  if (!report || typeof report !== 'object') return translate('schedule.cardDeleted')
  const parts = []
  const stopped = Array.isArray(report.stopped) ? report.stopped : []
  const stoppedOk = stopped.filter(s => s && s.ok).length
  if (stoppedOk) parts.push(translate('todoDelete.stoppedRuns', { stoppedOk }))
  if (stopped.length > stoppedOk) parts.push(translate('todoDelete.stopsUnconfirmed', { count: stopped.length - stoppedOk }))
  const wt = report.worktrees || {}
  const removed = Array.isArray(wt.removed) ? wt.removed : []
  if (removed.length) parts.push(translate('todoDelete.removedWorktrees', { count: removed.length }))
  const branchesDeleted = removed.filter(r => r && r.branchDeleted).length
  if (branchesDeleted) parts.push(translate('todoDelete.deletedBranches', { branchesDeleted }))
  if (Array.isArray(wt.skipped) && wt.skipped.length) parts.push(translate('todoDelete.keptExternalWorktrees', { count: wt.skipped.length }))
  if (Array.isArray(wt.keptBranches) && wt.keptBranches.length) parts.push(translate('todoDelete.keptBranch', { value: wt.keptBranches.join(translate('punctuation.list')) }))
  if (Array.isArray(wt.failed) && wt.failed.length) parts.push(translate('todoDelete.failedToCleanWorktrees', { count: wt.failed.length }))
  const rows = Object.values(report.cascade || {}).reduce((n, v) => n + (Number(v) || 0), 0)
  if (rows) parts.push(translate('todoDelete.removedRelatedRecords', { rows }))
  const keptDocs = Number(report.detached?.documents) || 0
  if (keptDocs) parts.push(translate('todoDelete.keptDocumentsAndUnlinkedThem', { keptDocs }))
  return parts.length ? translate('todoDelete.cardDeleted', { value: parts.join(translate('punctuation.comma')) }) : translate('schedule.cardDeleted')
}

/** Toast tone: the card is gone either way; anything not cleaned as promised drops from success to info. */
export function todoDeleteTone(report) {
  const failedStop = (report?.stopped || []).some(s => s && !s.ok)
  const failedWt = (report?.worktrees?.failed || []).length > 0
  const failedAtt = (report?.attachments?.failed || []).length > 0
  return failedStop || failedWt || failedAtt ? 'info' : 'success'
}
