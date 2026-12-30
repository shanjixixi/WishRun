// Settings receives counts and known reason codes, never file names, paths, SQL errors or memory contents.
// Keep an absent measurement distinct from a successful pass with zero matches, including pre-upgrade records.
import { logSummary } from './hygiene.mjs'

export const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
export const timestamp = value => count(value) && value <= 8.64e15 ? value : null
const counts = (source, fields) => Object.fromEntries(fields.split(' ').map(key => [key, count(source?.[key])]))
const reasons = (source, known) => Object.fromEntries(Object.entries(counts(source, known)).filter(([, n]) => n > 0))
const categories = ['backups', 'worktrees', 'temp', 'workspace']
const skips = [
  'active-pid card-active fresh live-kernel protected-contains protected-inside backup-in-flight',
  'dirty ignored unmerged worktree-being-prepared not-git-worktree repository-inside git-error',
  'batch-limit unconfirmed-claim unconfirmed-name name-not-allowed unsafe symlink outside-root',
  'scan-failed scan-truncated lock-unreadable registry-unsafe registry-unreadable stat-failed realpath-failed gone not-directory not-file',
].join(' ')

// The daily snapshot must survive a later startup/manual sweep overwriting hygiene.last.
export function hygieneSummary(sweep) {
  if (!sweep) return null
  const result = {
    dryRun: sweep.dryRun === true, error: !!sweep.error, usageError: !!sweep.usageError, ms: count(sweep.ms),
    totals: counts(sweep.totals, 'bytesFreed bytesWouldFree removed wouldRemove skipped errors'),
    usage: {},
  }
  for (const key of ['databases', 'attachments', 'logs', 'releases', 'adhoc', 'evidence', 'tmp', ...categories]) {
    const size = sweep.usage?.[key]
    if (count(size?.bytes) != null) result.usage[key] = { bytes: size.bytes, approx: size.approx === true }
  }
  for (const key of categories) {
    const part = sweep[key]
    if (!part) continue
    result[key] = {
      ...counts(part, 'removedCount wouldRemoveCount skippedCount errorsCount bytesFreed bytesWouldFree kept managed'),
      skippedReasons: reasons(part.skippedReasons, skips), error: !!part.error,
    }
  }
  return result
}

export function dailySummary(report, interval) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) return null
  const { topicArchive: topic, retention, kernelRetention: kernel, memoryGovernance: memory, logs } = report
  const at = timestamp(report.at)
  const hygiene = hygieneSummary(report.hygiene)
  const rotation = logs?.summary || logSummary(logs)
  const steps = {
    topicArchive: {
      ...counts(topic, 'days candidates archived'), enabled: typeof topic?.enabled === 'boolean' ? topic.enabled : null,
      error: !!topic?.error,
    },
    retention: {
      ...counts(retention, 'archivedTodos cardsArchived wakeDeleted tokensDeleted attachmentsDeleted orphanAttachmentFilesRemoved attachmentsBytesFreed attachmentsSkipped'),
      attachmentsSkippedReasons: reasons(retention?.attachmentsSkippedReasons, 'referenced unsafe failed batch_limit'),
      orphanScanSkipped: retention?.orphanScanSkipped === true, error: !!(retention?.error || retention?.attachmentsSkippedReasons?.failed),
    },
    logs: { ...counts(rotation, 'rotated removed bytes errors'), error: !!(logs?.error || logs?.skipped || rotation?.errors || logs?.cap?.overCap) },
    kernelRetention: {
      ...counts(kernel, 'runInputsCleared outboxDeleted outboxKept receiptsDeleted'),
      skipped: kernel?.skipped === 'no-runtime', receiptsSkipped: !!kernel?.receiptsSkipped,
      error: !!(kernel?.error || kernel?.receiptsSkipped || Object.keys(kernel?.errors || {}).length),
    },
    memoryGovernance: {
      ...counts(memory, 'total approved pending archived duplicateGroups duplicateEntries staleCandidates invalidScopes staleDays'),
      error: !!memory?.error,
    },
  }
  const failed = Object.values(steps).some(s => s.error) || hygiene?.error || hygiene?.usageError || hygiene?.totals.errors
    || categories.some(k => hygiene?.[k]?.error || hygiene?.[k]?.errorsCount)
  const complete = at && count(report.ms) != null && count(topic?.archived) != null && count(retention?.documentsDeleted) != null
    && count(memory?.total) != null && count(hygiene?.totals.removed) != null && rotation && kernel
  return {
    at, ms: count(report.ms), nextAt: at ? timestamp(at + interval) : null,
    status: failed ? 'error' : complete ? 'ok' : 'partial', ...steps, hygiene,
  }
}
