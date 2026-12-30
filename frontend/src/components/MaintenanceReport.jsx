import React, { useState } from 'react'
import { Check, RefreshCw } from 'lucide-react'
import { localeTag, t } from '../lib/i18n/index.js'
import { formatShanghaiTime, rpc } from '../lib/api.js'
import { formatBytes } from '../lib/storage-view.js'
import BusyButton from './BusyButton.jsx'

const num = value => value == null ? '—' : value.toLocaleString(localeTag())
const bytes = value => value == null ? '—' : formatBytes(value)
const time = value => formatShanghaiTime(value, { year: 'always' })
const counts = (source, keys) => Object.fromEntries(keys.split(' ').map(key => [key, num(source[key])]))

export function MaintenanceHeader({ daily, title }) {
  const sweep = daily?.hygiene
  const totals = sweep?.totals
  const dry = sweep?.dryRun
  const status = daily?.status || 'partial'
  return <>
    <div className="ic-retention-head">
      <span className="ic-set-row-title">{title}</span>
      <span className="ic-maintenance-status" data-status={status}>
        {status === 'ok' && <Check size={14} aria-hidden="true" />}
        {t(status === 'ok' ? 'maintenance.ok' : status === 'error' ? 'maintenance.error' : 'maintenance.partial')}
        {daily?.ms != null && t('maintenance.duration', { ms: num(daily.ms) })}
      </span>
    </div>
    {daily?.nextAt && <div>{t('maintenance.next', { time: time(daily.nextAt) })}</div>}
    {totals && <div className="ic-maintenance-total">
      <strong>{t(dry ? 'maintenance.planned' : 'maintenance.freed', {
        bytes: bytes(dry ? totals.bytesWouldFree : totals.bytesFreed),
      })}</strong>
      <span>{t(dry ? 'maintenance.planCounts' : 'maintenance.fileCounts', {
        count: num(dry ? totals.wouldRemove : totals.removed), skipped: num(totals.skipped), errors: num(totals.errors),
      })}</span>
    </div>}
  </>
}

const reasonLabels = {
  'active-pid': 'maintenance.live', 'live-kernel': 'maintenance.live', 'backup-in-flight': 'maintenance.backupBusy',
  'card-active': 'maintenance.active', 'worktree-being-prepared': 'maintenance.active',
  dirty: 'maintenance.dirty', ignored: 'maintenance.ignored', unmerged: 'maintenance.unmerged',
  'batch-limit': 'maintenance.limit', batch_limit: 'maintenance.limit', fresh: 'maintenance.fresh',
  referenced: 'maintenance.referenced', failed: 'maintenance.failed', 'scan-truncated': 'maintenance.incomplete',
  'protected-contains': 'maintenance.protected', 'protected-inside': 'maintenance.protected',
  'repository-inside': 'maintenance.protected', 'not-git-worktree': 'maintenance.notTree',
  'unconfirmed-claim': 'maintenance.unowned', 'unconfirmed-name': 'maintenance.unowned', 'name-not-allowed': 'maintenance.unowned',
  'scan-failed': 'maintenance.unreadable', 'stat-failed': 'maintenance.unreadable', 'git-error': 'maintenance.unreadable',
  'lock-unreadable': 'maintenance.lock', 'registry-unsafe': 'maintenance.registry', 'registry-unreadable': 'maintenance.registry',
  symlink: 'maintenance.link', 'outside-root': 'maintenance.outside', gone: 'maintenance.gone',
}

function skipText(skipped, reasons) {
  if (skipped == null) return '—'
  const entries = Object.entries(reasons || {})
  if (entries.length === 1 && entries[0][1] === skipped) return num(skipped) + ' · ' + t(reasonLabels[entries[0][0]] || 'maintenance.unsafe')
  return [num(skipped), ...entries.map(([code, n]) => t(reasonLabels[code] || 'maintenance.unsafe') + ' ' + num(n))].join(' · ')
}

function Step({ label, error, children }) {
  return <div className="ic-maintenance-step">
    <span>{label}</span>
    <span>{error && <strong className="ic-maintenance-error">{t('maintenance.failed')} · </strong>}{children}</span>
  </div>
}

function RetentionSteps({ result }) {
  return <>
    <Step label={t('maintenance.records')} error={result.error}>
      {t('maintenance.recordsResult', counts(result, 'archivedTodos cardsArchived wakeDeleted tokensDeleted'))}
    </Step>
    <Step label={t('maintenance.attachments')}>
      {t('maintenance.attachmentsResult', {
        ...counts(result, 'attachmentsDeleted orphanAttachmentFilesRemoved'),
        bytes: bytes(result.attachmentsBytesFreed), skipped: skipText(result.attachmentsSkipped, result.attachmentsSkippedReasons),
      })}
      {result.orphanScanSkipped && <div>{t('maintenance.noRows')}</div>}
    </Step>
  </>
}

export function ManualResult({ result }) {
  return <div className="ic-set-row is-stacked ic-retention" data-testid="manual-retention-result" role="status">
    <div className="ic-set-row-title">{t('maintenance.manual', { cutoff: time(result.cutoff) })}</div>
    <div className="ic-maintenance-steps">
      <Step label={t('maintenance.docs')}>
        {t('maintenance.docsResult', { ...counts(result, 'documentsDeleted documentsSkipped'), bytes: bytes(result.documentsBytesFreed) })}
      </Step>
      <RetentionSteps result={result} />
    </div>
  </div>
}

export function MaintenanceSteps({ daily }) {
  if (!daily) return null
  const { topicArchive: topic, retention, kernelRetention: kernel, memoryGovernance: memory, logs } = daily
  return <div className="ic-maintenance-steps" data-testid="maintenance-steps">
    <Step label={t('maintenance.topics')} error={topic.error}>
      {topic.enabled === false ? t('maintenance.off') : t('maintenance.archived', counts(topic, 'days archived'))}
      {topic.candidates > topic.archived && t('maintenance.running', { count: num(topic.candidates - topic.archived) })}
    </Step>
    <RetentionSteps result={retention} />
    <Step label={t('maintenance.rotation')} error={logs.error}>
      {t(daily.hygiene?.dryRun ? 'maintenance.wouldRotate' : 'maintenance.rotated', { ...counts(logs, 'rotated removed'), bytes: bytes(logs.bytes) })}
    </Step>
    <Step label={t('maintenance.kernel')} error={kernel.error}>
      {kernel.skipped ? t('maintenance.noRuntime') : t('maintenance.kernelResult', counts(kernel, 'runInputsCleared outboxDeleted outboxKept receiptsDeleted'))}
      {kernel.receiptsSkipped && <div>{t('maintenance.noReceipts')}</div>}
    </Step>
    <Step label={t('maintenance.memory')} error={memory.error}>
      {t('maintenance.memories', counts(memory, 'total approved pending archived'))}
      <div>{t('maintenance.candidates', counts(memory, 'duplicateGroups duplicateEntries staleCandidates invalidScopes staleDays'))}</div>
    </Step>
  </div>
}

const directories = {
  backups: 'maintenance.backups', worktrees: 'maintenance.worktrees', temp: 'maintenance.temp',
  workspace: 'maintenance.workspace', attachments: 'maintenance.attachments', logs: 'maintenance.logs',
  databases: 'maintenance.databases', releases: 'maintenance.releases',
}

export function MaintenanceSpace({ daily, disabled }) {
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const estimate = async () => {
    setBusy(true)
    setMessage('')
    try {
      const { preview: plan } = await rpc('get-retention-status', { preview: true })
      if (plan?.busy) setMessage(t('maintenance.busy'))
      else setPreview(plan)
    } catch {
      setMessage(t('maintenance.previewError'))
    } finally {
      setBusy(false)
    }
  }
  const sweep = preview || daily?.hygiene
  const dry = sweep?.dryRun
  const usage = sweep?.usage || {}
  const keys = Object.keys(directories).filter(key => usage[key] || (sweep?.[key] && key !== 'logs'))
  const details = ['adhoc', 'evidence', 'tmp'].filter(key => usage[key]).map(key => key + ' ' + bytes(usage[key].bytes))
  const attachments = (preview || daily)?.retention
  const amount = key => {
    if (key === 'attachments') return attachments?.attachmentsBytesFreed
    if (key === 'logs') return (preview || daily)?.logs?.bytes
    return sweep?.[key]?.[dry ? 'bytesWouldFree' : 'bytesFreed']
  }
  return <div className="ic-set-row is-stacked ic-retention" data-testid="maintenance-space">
    <div className="ic-retention-head">
      <span className="ic-set-row-title">{preview ? t('maintenance.estimateAt', { time: time(preview.at) }) : t('maintenance.space')}</span>
      <BusyButton className="ghost sm" busy={busy} disabled={!preview && disabled}
        icon={preview ? null : RefreshCw} data-testid={preview ? undefined : 'preview-maintenance'}
        label={preview ? t('maintenance.back') : t('maintenance.estimate')} busyLabel={preview ? undefined : t('maintenance.estimating')}
        onClick={preview ? () => setPreview(null) : estimate} />
    </div>
    {message && <span role="alert">{message}</span>}
    {sweep?.error || sweep?.usageError ? <span className="ic-maintenance-error">{t('maintenance.previewError')}</span> : null}
    {keys.length ? <>
      <table className="ic-maintenance-space">
        <thead><tr>
          <th>{t('maintenance.folder')}</th><th>{t('maintenance.used')}</th>
          <th>{t(dry ? 'maintenance.reclaim' : 'maintenance.released')}</th>
          <th>{t(dry ? 'maintenance.wouldRemove' : 'maintenance.removed')}</th><th>{t('maintenance.skips')}</th>
        </tr></thead>
        <tbody>{keys.map(key => {
          const part = sweep[key]
          const removed = key === 'logs' ? (preview || daily)?.logs?.removed
            : key === 'attachments' && attachments?.attachmentsDeleted != null && attachments.orphanAttachmentFilesRemoved != null
              ? attachments.attachmentsDeleted + attachments.orphanAttachmentFilesRemoved
              : part?.[dry ? 'wouldRemoveCount' : 'removedCount']
          const skipped = key === 'attachments' ? skipText(attachments?.attachmentsSkipped, attachments?.attachmentsSkippedReasons)
            : skipText(part?.skippedCount, part?.skippedReasons)
          return <tr key={key}>
            <th scope="row">{t(directories[key])}</th>
            <td>{usage[key]?.approx && '≈'}{bytes(usage[key]?.bytes)}</td>
            <td>{bytes(amount(key))}</td>
            <td>{num(removed)}</td>
            <td>{skipped}
              {(part?.error || part?.errorsCount > 0) && <span className="ic-maintenance-error"> · {t('maintenance.failed')} {num(part.errorsCount)}</span>}
            </td>
          </tr>
        })}</tbody>
      </table>
      {sweep?.backups?.kept > 0 && <span>{t('maintenance.kept', { count: num(sweep.backups.kept) })}</span>}
      {details.length > 0 && <span>{t('maintenance.includes', { details: details.join(' · ') })}</span>}
      <span>{preview ? t('maintenance.readOnly') : t('maintenance.snapshot')}</span>
    </> : <span>{t('maintenance.noSpace')}</span>}
  </div>
}
