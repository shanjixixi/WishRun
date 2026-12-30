import React, { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ChevronDown, Inbox, RefreshCw } from 'lucide-react'
import { t } from '../lib/i18n/index.js'
import { rpc } from '../lib/api.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import useLiveRefresh from './useLiveRefresh.js'
import { outcomeLabel, scopeLabel, time } from './MemoryTidyRun.jsx'
import ProposalReview from './MemoryProposalReview.jsx'

const pageSize = 10

export function InboxButton({ open, onClick }) {
  return (
    <button type="button" className="ic-btn sm" data-testid="proposal-open"
      aria-expanded={open} onClick={onClick}>
      {open ? <ArrowLeft size={15} /> : <Inbox size={15} />}{t(open ? 'proposal.list' : 'proposal.inbox')}
    </button>
  )
}

function Policy({ status, Switch, toggle, disabled, paused, busy, onOpen, owner }) {
  const { enabled, idleMs, limits } = status
  return <>
    <div className="ic-kb-gov-head">
      <strong>{t('proposal.policy')}</strong>
      <Switch checked={enabled} onChange={toggle} disabled={disabled || busy || (paused && !enabled)}
        label={t('proposal.policy') + ' · ' + owner} testId="proposal-switch" />
    </div>
    <div className="ic-tidy-info">
      <strong>{owner}</strong>
      {t('proposal.policyHint', { seconds: idleMs / 1000 })}
    </div>
    <div className="ic-hint" data-testid="proposal-limits">{t('proposal.limits', { ...limits, seconds: limits.timeoutMs / 1000 })}</div>
    {enabled && <div className="ic-hint">{t('proposal.stopHint')}</div>}
    <div className="ic-kb-gov-head">
      <span className="ic-hint" role="status">{busy ? t('proposal.saving') : paused ? t('proposal.paused') : policyStatus(status)}</span>
      <button type="button" className="ic-btn sm" disabled={disabled || busy} onClick={onOpen} data-testid="proposal-center">
        <Inbox size={14} />{t('proposal.inbox')}
      </button>
    </div>
  </>
}

function policyStatus(status) {
  if (!status.enabled) return t('proposal.off')
  return status.nextAt ? t('proposal.schedule', { time: time(status.nextAt), count: status.pending.length }) : t('proposal.enabled')
}

function Batch({ run, open, toggle, children }) {
  const restored = run.changes?.find(c => c.compensationBatchId)
  const tone = run.outcome === 'pending' ? 'accent' : restored || run.outcome === 'accepted' ? 'success'
    : run.rejection || ['failed', 'model_unavailable', 'budget_exhausted', 'timeout'].includes(run.outcome) ? 'warn' : ''
  return (
    <article className="ic-proposal-batch" data-outcome={run.outcome} data-batch={run.batchId}>
      <button type="button" className="ic-proposal-row" aria-expanded={open} onClick={toggle}>
        <span className={'ic-badge ' + tone}>{restored ? outcomeLabel('rolled_back') : outcomeLabel(run.outcome)}</span>
        <span>
          <strong>{time(run.startedAt)}</strong>
          <span className="ic-tidy-info">{run.batchId}</span>
        </span>
        <span className="ic-tidy-info">
          {run.operations?.length > 0 && <span>{t('proposal.count', { count: run.operations.length })}</span>}
          {run.skipped?.length > 0 && <span>{t('proposal.skipped', { count: run.skipped.length })}</span>}
          {run.deferred > 0 && <span>{t('proposal.deferred', { count: run.deferred })}</span>}
          <span>{run.calls ? run.agentName || run.agentId : t('proposal.noCall')}</span>
        </span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {open && children}
    </article>
  )
}

// Both entry points key this component by the tidy owner. No cursor, plan or original survives a scope change.
export default function MemoryProposals({ domain, state, disabled, Switch, onOpen, onApplied, revision }) {
  const project = domain?.scope === 'project' && state.projects?.find(p => p.id === domain.scopeId && !p.systemKey)
  const projectId = project?.id
  const owner = domain && scopeLabel(domain, state)
  const paused = state.settings?.memoryEnabled === false
  const [status, setStatus] = useState(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [offset, setOffset] = useState(0)
  const [reload, setReload] = useState(0)
  const [open, setOpen] = useState('')
  const write = useRef(null)
  const refresh = () => { setStatus(null); setReload(n => n + 1) }
  useBackLayer(open, LAYER.sheet, () => setOpen(''))
  useLiveRefresh(() => { if (!write.current) refresh() })
  useEffect(() => () => write.current?.abort(), [])

  useEffect(() => {
    if (!projectId) return
    const controller = new AbortController()
    const { signal } = controller
    setError('')
    rpc('get-memory-proposals', { projectId, offset, limit: Switch ? 1 : pageSize + 1 },
      { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]) }).then(data => {
      if (!signal.aborted) setStatus(data)
    }).catch(err => { if (!signal.aborted) setError(err.message) })
    return () => controller.abort()
  }, [projectId, offset, reload, revision, Switch, paused])

  const running = status?.history.find(row => row.outcome === 'running')
  useEffect(() => {
    if (Switch || !running || (open && open !== running.runId)) return
    const timer = setTimeout(() => setReload(n => n + 1), 2000)
    return () => clearTimeout(timer)
  }, [Switch, running, open])

  async function toggle(enabled) {
    if (write.current || disabled || !projectId) return
    const controller = new AbortController()
    write.current = controller
    setSaving(true)
    try {
      const result = await rpc('set-memory-proposals', { projectId, enabled },
        { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) })
      if (!controller.signal.aborted) setStatus(result)
    } catch (err) {
      if (!controller.signal.aborted) setError(err.message)
    } finally {
      if (!controller.signal.aborted) setSaving(false)
      write.current = null
    }
  }

  const rows = status?.history.slice(0, pageSize).filter(run =>
    run.projectId === projectId && run.scope === 'project' && run.scopeId === projectId)
  const page = next => { setOpen(''); setStatus(null); setOffset(next) }
  return (
    <section className="ic-kb-gov-panel ic-tidy ic-proposals" data-testid={Switch ? 'proposal-policy' : 'proposal-inbox'}>
      {!Switch && <div className="ic-kb-gov-head">
        <div className="ic-tidy-line">
          <strong>{t('proposal.inbox')}</strong>
          <span>{owner}</span>
        </div>
        {projectId && <button type="button" className="ic-btn ghost sm" onClick={refresh} data-testid="proposal-refresh">
          <RefreshCw size={14} />{t('proposal.refresh')}
        </button>}
      </div>}
      {!projectId ? <div className="ic-hint" data-testid="proposal-scope">
        {Switch && <strong>{t('proposal.policy')} · {owner} </strong>}{t('proposal.onlyProject')}
      </div> : error ? <div className="ic-tidy-line" role="alert">{error}
        <button type="button" className="ic-btn sm" onClick={refresh}>{t('proposal.refresh')}</button>
      </div> : !status ? <div role="status">{t('proposal.loading')}</div>
        : Switch ? <Policy {...{ Switch, status, owner, paused, disabled, onOpen, toggle }} busy={saving} /> : <>
          <div className="ic-tidy-info">
            <span>{paused ? t('proposal.paused') : policyStatus(status)}</span>
            <span>{t('proposal.shadowHint')}</span>
          </div>
          {!rows.length && <div className="ic-inline-empty" data-testid="proposal-empty">
            {t(status.enabled ? 'proposal.empty' : 'proposal.enableHint')}
          </div>}
          {rows.map(run => (
            <Batch key={run.runId} run={run} open={open === run.runId} toggle={() => setOpen(open === run.runId ? '' : run.runId)}>
              <ProposalReview key={run.outcome + ':' + revision + ':' + paused} run={run} state={state} domain={domain} onApplied={onApplied}
                disabled={disabled} reviewable={status.enabled && !paused && run.outcome === 'pending'}
                onRead={next => setStatus(current => current && ({ ...next,
                  history: current.history.map(r => r.runId === run.runId ? next.history[0] : r) }))} />
            </Batch>
          ))}
          {(offset > 0 || status.history.length > pageSize) && <div className="ic-tidy-line">
            <button className="ic-btn sm" type="button" disabled={!offset} onClick={() => page(offset - pageSize)}>{t('proposal.newer')}</button>
            <button className="ic-btn sm" type="button" disabled={status.history.length <= pageSize} onClick={() => page(offset + pageSize)}>{t('proposal.older')}</button>
          </div>}
        </>}
    </section>
  )
}
