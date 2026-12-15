import { t as translate } from './i18n/index.js'
// #59 capacity view (设置 → 运行环境 → 容量与负载): labels + formatting for get-storage-stats.

export const STORAGE_TABLE_LABELS = Object.freeze({
  get todos() { return translate('storage.cards') },
  get topic_messages() { return translate('storage.topicMessages') },
  get topics() { return translate('storage.topics') },
  get documents() { return translate('diagnostics.documents') },
  get memories() { return translate('knowledge.memories2') },
  get attachments() { return translate('storage.attachmentRecords') },
  get wake_log() { return translate('storage.wakeLog') },
  get usage_records() { return translate('storage.usageRecords') },
  get topic_queue() { return translate('storage.queuedMessages') },
  get todo_queue() { return translate('storage.buildQueue') },
  get schedules() { return translate('storage.schedules') },
  get schedule_runs() { return translate('storage.scheduleRuns') },
  get memory_tokens() { return translate('storage.memoryTokens') },
  get quota_pauses() { return translate('storage.quotaPauses') },
  get topic_archive_log() { return translate('storage.topicArchiveAudit') },
})

export function formatBytes(n) {
  const v = Number(n)
  if (!Number.isFinite(v) || v < 0) return '—'
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  if (v < 1024 * 1024 * 1024) return `${(v / 1048576).toFixed(1)} MB`
  return `${(v / 1073741824).toFixed(2)} GB`
}

/** Table rows sorted by bytes (largest first); bytes null (no dbstat) sort by rows. */
export function storageRows(storage) {
  const list = Array.isArray(storage?.tables) ? storage.tables : []
  return list
    .map(t => ({ name: t.name, label: STORAGE_TABLE_LABELS[t.name] || t.name, rows: Number(t.rows || 0), bytes: t.bytes == null ? null : Number(t.bytes) }))
    .sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1) || b.rows - a.rows)
}

/** One-line summary of the in-memory tables (only non-empty ones are listed). */
export function loadMapsSummary(load) {
  const maps = load?.maps || {}
  const parts = Object.entries(maps).filter(([, n]) => Number(n) > 0).map(([k, n]) => `${k} ${n}`)
  return parts.length ? parts.join(' · ') : translate('storage.allEmpty')
}

/** Log files for the capacity table: largest first, at most `limit` rows (the rest folded into one line). */
export function logFileRows(logs, limit = 12) {
  const files = Array.isArray(logs?.files) ? [...logs.files].sort((a, b) => Number(b.bytes || 0) - Number(a.bytes || 0)) : []
  if (files.length <= limit) return files
  const rest = files.slice(limit - 1)
  return [...files.slice(0, limit - 1), { name: translate('storage.otherFiles', { count: rest.length }), bytes: rest.reduce((n, f) => n + Number(f.bytes || 0), 0), mtime: 0 }]
}
