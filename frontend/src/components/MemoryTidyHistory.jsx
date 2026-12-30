import React, { useEffect, useRef, useState } from 'react'
import { RotateCcw } from 'lucide-react'
import { t } from '../lib/i18n/index.js'
import { formatShanghaiTime, rpc } from '../lib/api.js'
import { memoryOwnerKey } from '../lib/kb-governance.js'
import BusyButton from './BusyButton.jsx'
import { missing, Operations, outcomeLabel, reasonLabel, runTitle, RunInfo } from './MemoryTidyRun.jsx'

const pageSize = 10
const outcomes = ['preview', 'empty', 'applied', 'rejected', 'failed', 'invalid', 'timeout', 'cancelled', 'stale', 'rolled_back', 'compensation_proposed']
const sources = rows => rows.join(' · ') || t('tidy.noSources')

function Blockers({ result }) {
  return (
    <div className="ic-tidy-warn" role="alert" data-testid="tidy-blockers">
      <strong>{t('tidy.blockers')}</strong>
      {result.blockers.map((row, i) => <div key={i}>
        {row.memoryId || row.batchId} · {reasonLabel(row.reason)} ({row.reason})
      </div>)}
      <div>{t('tidy.compensate', { id: result.compensationProposalId || result.batchId })}</div>
    </div>
  )
}

export function Rollback({ domain, run, disabled, onSettled }) {
  const [view, setView] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const request = useRef(null)
  useEffect(() => () => request.current?.abort(), [])
  async function submit(confirm) {
    if (request.current || disabled || (confirm && !view?.rollbackPlanId)) return
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setError('')
    try {
      const result = await rpc('rollback-memory-tidy', {
        ...domain, batchId: run.batchId, ...(confirm && { confirm: true, rollbackPlanId: view.rollbackPlanId }),
      }, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) })
      if (controller.signal.aborted) return
      if (!result.ok || result.blockers?.length) {
        setView(result)
        onSettled(result)
      } else if (confirm && result.modified) {
        setView(null)
        onSettled(result)
      } else if (!confirm && !result.modified && result.rollbackPlanId && result.versions?.length) {
        setView(result)
      } else {
        setView(null)
        setError(t('tidy.rollbackUnknown'))
      }
    } catch (err) {
      if (controller.signal.aborted) return
      setView(null)
      setError(confirm && !err.status ? t('tidy.rollbackUnknown') : err.message)
    } finally {
      request.current = null
      if (!controller.signal.aborted) setBusy(false)
    }
  }
  if (run.changes?.some(row => row.compensationBatchId)) return <div>{t('tidy.alreadyRestored')}</div>
  const ready = !!view?.ok && !view.modified && !!view.rollbackPlanId
  const titles = new Map()
  if (ready) for (const op of run.operations) {
    if (op.id) titles.set(op.id, op.title)
    if (op.keepId) titles.set(op.keepId, op.keepTitle)
    op.archivedIds?.forEach((id, index) => titles.set(id, op.archiveTitles?.[index]))
  }
  return (
    <div className="ic-tidy-rollback">
      {error && <div role="alert">{error}</div>}
      {view?.blockers?.length > 0 && <Blockers result={view} />}
      {ready && <div data-testid="tidy-versions">
        <strong>{t('tidy.versions')}</strong>
        <ol>
          {view.versions.map(v => <li key={v.historyId}>
            <strong>{titles.get(v.memoryId)} {v.memoryId}　#{v.from} → #{v.to}</strong> · {t(v.action === 'create' ? 'proposal.undoAdd' : v.archived ? 'tidy.wasArchived' : 'tidy.wasActive')}
            <div>{t('tidy.currentSources')}　{sources(v.sources)}</div>
            <div>{t('tidy.restoreSources')}　{sources(v.restoreSources)}</div>
          </li>)}
        </ol>
      </div>}
      <div className="ic-tidy-line">
        <BusyButton icon={RotateCcw} className={ready ? 'sm danger' : 'sm'} disabled={disabled} busy={busy}
          data-testid={ready ? 'tidy-rollback-confirm' : 'tidy-rollback'}
          label={t(ready ? 'tidy.confirmRollback' : 'tidy.previewRollback')} busyLabel={t('tidy.rolling')}
          onClick={() => submit(ready)} />
        {ready && <button className="ic-btn sm ghost" type="button" disabled={busy} onClick={() => setView(null)}>
          {t('tidy.cancelRollback')}
        </button>}
      </div>
    </div>
  )
}

// Old receipts have no reliable owner. Only an explicit request reads the compatibility view.
// Project it to safe identifiers and terminal states before it reaches component state.
function LegacyReceipts() {
  const [rows, setRows] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    rpc('get-memory-tidy-status', { history: true, limit: 100 }, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
    }).then(data => {
      if (!controller.signal.aborted) setRows(data.history.filter(run => run.evidenceStatus || run.scope === 'legacy')
        .map(({ runId, outcome, finishedAt }) => ({ runId, outcome, finishedAt })))
    }).catch(err => { if (!controller.signal.aborted) setError(err.message) })
    return () => controller.abort()
  }, [])
  if (error) return <div role="alert">{error}</div>
  if (!rows) return <div role="status">{t('tidy.loadingHistory')}</div>
  return <div data-testid="tidy-legacy">
    {rows.length === 0 && t('tidy.noHistory')}
    {rows.map((run, i) => <div key={i}>
      {run.finishedAt && formatShanghaiTime(run.finishedAt)} {run.runId} · {outcomeLabel(run.outcome)} · {missing()}
    </div>)}
  </div>
}

export default function TidyHistory({ state, domain, revision, disabled, onSettled }) {
  const [open, setOpen] = useState(false)
  const [outcome, setOutcome] = useState('')
  const [batch, setBatch] = useState('')
  const [offset, setOffset] = useState(0)
  const [rows, setRows] = useState(null)
  const [reload, setReload] = useState(0)
  const [error, setError] = useState('')
  const [receipt, setReceipt] = useState(null)
  const legacy = outcome === 'legacy'
  useEffect(() => {
    if (!open || legacy || !domain) return
    const controller = new AbortController()
    setError('')
    setRows(null)
    rpc('get-memory-tidy-status', {
      ...domain, history: true, offset, limit: pageSize + 1, outcome, batchId: batch,
    }, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) }).then(data => {
      if (!controller.signal.aborted) setRows(data.history.filter(row => row.scope && memoryOwnerKey(row) === memoryOwnerKey(domain)))
    }).catch(err => { if (!controller.signal.aborted) setError(err.message) })
    return () => controller.abort()
  }, [domain, open, revision, outcome, offset, batch, reload])

  function filter(value, id = '') {
    setOutcome(value)
    setBatch(id)
    setOffset(0)
    setReceipt(null)
  }

  function settled(result) {
    setReceipt(result)
    setReload(n => n + 1)
    onSettled(result)
  }

  return (
    <details className="ic-memory-history ic-tidy-history" data-testid="tidy-history" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary>{t('tidy.history')}</summary>
      {open && <>
        <div className="ic-tidy-line">
          <select className="ic-select sm" value={outcome} aria-label={t('tidy.outcomes')} data-testid="tidy-outcome"
            onChange={e => filter(e.target.value)}>
            <option value="">{t('tidy.outcomes')}</option>
            {outcomes.map(value => <option key={value} value={value}>{outcomeLabel(value)}</option>)}
            <option value="legacy">{t('tidy.legacy')}</option>
          </select>
          {batch && <button className="ic-btn sm ghost" type="button" onClick={() => filter('')}>{t('tidy.allBatches')}</button>}
          {!legacy && <button className="ic-btn sm" type="button" onClick={() => setReload(n => n + 1)}>{t('tidy.refreshHistory')}</button>}
        </div>
        {batch && <div className="ic-hint">{t('tidy.filterBatch', { batch })}</div>}
        {receipt?.blockers?.length > 0 && <Blockers result={receipt} />}
        {receipt?.ok && receipt.modified && <div role="status" data-testid="tidy-rolled-back">{t('tidy.rollbackReceipt', { batch: receipt.batchId })}</div>}
        {legacy ? <LegacyReceipts /> : !domain ? <div>{t('tidy.chooseHistory')}</div> : error ? <div role="alert">{error}</div>
          : !rows ? <div role="status">{t('tidy.loadingHistory')}</div> : <>
            {!rows.length && <div className="ic-hint">{t('tidy.noHistory')}</div>}
            {rows.slice(0, pageSize).map(run => (
              <details key={run.runId + run.outcome} data-outcome={run.outcome} data-batch={run.batchId}>
                <summary>{formatShanghaiTime(run.finishedAt, { includeSeconds: true })} · {runTitle(run, true)}</summary>
                <div className="ic-tidy-record">
                  <div className="ic-tidy-line">
                    <span className="ic-mono">{run.batchId}</span>
                    {!batch && <button className="ic-btn ghost sm" type="button" data-testid="tidy-batch"
                      onClick={() => filter('', run.parentBatchId || run.batchId)}>{t('tidy.viewBatch')}</button>}
                  </div>
                  <RunInfo run={run} state={state} />
                  <Operations domain={domain} run={run} state={state} />
                  {run.blockers?.length > 0 && <Blockers result={run} />}
                  {run.outcome === 'applied' && run.modified && <Rollback domain={domain} run={run} disabled={disabled} onSettled={settled} />}
                </div>
              </details>
            ))}
            {(offset > 0 || rows.length > pageSize) && <div className="ic-tidy-line">
              <button type="button" className="ic-btn sm" disabled={!offset} onClick={() => setOffset(offset - pageSize)}>{t('tidy.newer')}</button>
              <button type="button" className="ic-btn sm" disabled={rows.length <= pageSize} onClick={() => setOffset(offset + pageSize)}>{t('tidy.older')}</button>
            </div>}
          </>}
      </>}
    </details>
  )
}
