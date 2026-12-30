import React, { useEffect, useRef, useState } from 'react'
import { t } from '../lib/i18n/index.js'
import { rpc } from '../lib/api.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import BusyButton from './BusyButton.jsx'
import { Rollback } from './MemoryTidyHistory.jsx'
import { Evidence, RunInfo, label, reasonLabel, time } from './MemoryTidyRun.jsx'

const reasons = ['keep', 'insufficient_evidence', 'incorrect']
const numbers = indices => indices.map(i => '#' + (i + 1)).join(' · ')
const target = op => op.op === 'merge'
  ? t('proposal.mergeTarget', { keep: op.keepId, ids: op.archiveIds.join(' · ') }) : op.id

function Decision({ run }) {
  const { decision, lastRefusal, expiredSources, rejection, appliedComparison } = run
  const restored = run.changes?.find(c => c.compensationBatchId)
  return <>
    {decision && <div className="ic-proposal-decision" role="status" data-testid="proposal-decision">
      <strong>{t(decision.action === 'accept' ? 'proposal.accepted' : 'proposal.declined')}</strong>
      {' · '}{decision.actor} · {time(decision.at)} · {decision.indices ? numbers(decision.indices) : reasonLabel(decision.reason)}
      {appliedComparison && <div>{t('proposal.postCheck')} · {label('comparison', appliedComparison.verdict)}</div>}
      {restored && <div>{t('proposal.restored', { id: restored.compensationBatchId })}</div>}
    </div>}
    {rejection && <div className="ic-tidy-warn">{reasonLabel(rejection)} · {rejection}
      {run.rejectedAt && ' · ' + time(run.rejectedAt)}
      {rejection === 'source_expired' && ' · ' + t('proposal.stale')}
    </div>}
    {expiredSources?.map((s, i) => <div key={i} className="ic-tidy-warn">
      {t('proposal.expired', { index: s.index + 1, id: s.id, revision: s.revision })}
    </div>)}
    {lastRefusal && <div className="ic-tidy-warn">
      {t('proposal.lastRefusal')} · {time(lastRefusal.at)} · {numbers(lastRefusal.indices)} · {reasonLabel(lastRefusal.reason)}
    </div>}
  </>
}

// A preview must represent exactly the selected groups and include every revision for inspection.
function previewRows(plan, run, indices) {
  if (!plan?.planId || plan.runId !== run.runId || plan.operations?.length !== indices.length || !Array.isArray(plan.sources)) return null
  const rows = []
  for (const index of indices) {
    const item = plan.operations.find(op => op.index === index)
    const expected = run.operations.find(op => op.index === index)
    if (!item?.evidence?.sources.length || item.op !== expected?.op || item.id !== expected.id || item.keepId !== expected.keepId
      || JSON.stringify(item.archiveIds) !== JSON.stringify(expected.archiveIds)) return null
    const originals = item.evidence.sources.map(ref => plan.sources.find(s =>
      s.id === ref.id && s.revision === ref.revision && s.fingerprint === ref.fingerprint))
    if (originals.some(s => typeof s?.content !== 'string' || typeof s.title !== 'string')) return null
    rows.push({ item, originals })
  }
  return rows
}

export default function ProposalReview({ run, state, domain, reviewable, disabled, onRead, onApplied }) {
  const [indices, setIndices] = useState([])
  const [inspection, setInspection] = useState(null)
  const [preview, setPreview] = useState(null)
  const [decline, setDecline] = useState(false)
  const [reason, setReason] = useState(reasons[0])
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [uncertain, setUncertain] = useState(false)
  const request = useRef(null)
  const confirmation = useRef(null)
  const confirming = !!preview || decline
  const locked = disabled || !!busy || uncertain
  const { projectId, runId, operations = [], skipped = [] } = run
  const cancel = () => { setPreview(null); setDecline(false) }
  useBackLayer(confirming, LAYER.desk, () => { if (!busy) cancel() })
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    if (confirming) confirmation.current?.focus()
  }, [confirming])

  // Writes are never replayed, even if the acknowledgement is lost. Query the same run.
  async function submit(action, inspect) {
    if (request.current || disabled || uncertain) return
    const selected = inspect ? [inspect.index] : indices
    if (action !== 'read' && (!reviewable || (action === 'accept' && !preview?.planId)
      || (action === 'preview' && !selected.length) || (action === 'reject' && !decline))) return
    const controller = new AbortController()
    request.current = controller
    const options = () => ({ signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]) })
    setBusy(inspect ? 'inspect-' + inspect.index : action)
    setInspection(null)
    setError('')
    try {
      if (action !== 'read') {
        const selection = action === 'preview' ? { indices: selected } : action === 'accept' ? { planId: preview.planId } : { reason }
        try {
          const result = await rpc('review-memory-proposal', { projectId, runId, action, ...selection }, options())
          if (controller.signal.aborted) return
          if (action === 'preview') {
            const rows = previewRows(result, run, selected)
            if (!rows) setError(t('proposal.incomplete'))
            else if (inspect) {
              // A single-item lookup never arms the confirmation button.
              if (inspect.details.open) setInspection(rows[0])
            } else setPreview({ planId: result.planId, rows, comparison: result.comparison })
            return
          }
        } catch (err) {
          if (controller.signal.aborted) return
          setError(err.status === 409 ? t('proposal.conflict') : err.message)
        }
      }
      cancel()
      setIndices([])
      const data = await rpc('get-memory-proposals', { projectId, runId }, options())
      if (controller.signal.aborted) return
      const latest = data.history[0]
      if (latest?.runId !== runId || latest.scope !== 'project' || latest.scopeId !== projectId || latest.projectId !== projectId) {
        throw new Error(t('proposal.incomplete'))
      }
      onRead(data)
      if (latest.modified) onApplied()
    } catch {
      if (controller.signal.aborted) return
      setUncertain(true)
      setError(t('proposal.unknown'))
    } finally {
      request.current = null
      if (!controller.signal.aborted) setBusy('')
    }
  }

  return (
    <div className="ic-tidy-record ic-proposal-review" data-testid="proposal-review">
      <RunInfo run={run} state={state} />
      <Decision run={run} />
      {operations.length > 0 && <div className="ic-tidy-info">
        {run.shadow && <strong>{t('proposal.shadow', { count: operations.length })}</strong>}
        {run.maxDelete != null && <span>{t('proposal.archiveLimit', { count: run.maxDelete })}</span>}
        {reviewable && !confirming && <span>{t('proposal.groupHint')}</span>}
      </div>}
      {!preview && operations.map(item => (
        <article key={item.index} className="ic-tidy-op" data-op={item.op}>
          <label className="ic-tidy-line">
            {reviewable && <input type="checkbox" checked={indices.includes(item.index)} disabled={locked || decline}
              aria-label={t('proposal.select', { index: item.index + 1 })}
              onChange={e => setIndices(e.target.checked ? [...indices, item.index] : indices.filter(i => i !== item.index))} />}
            <strong>#{item.index + 1} {t('proposal.op.' + item.op)}</strong>
            <span className="ic-mono">{target(item)}</span>
            {run.decision && <span className="ic-badge">{run.decision.action === 'reject' ? reasonLabel(run.decision.reason)
              : run.decision.indices.includes(item.index) ? t('proposal.chosen') : reasonLabel('not_selected')}</span>}
          </label>
          <details onToggle={e => {
            if (!e.currentTarget.open && inspection?.item.index === item.index) setInspection(null)
          }}>
            <summary>{t('proposal.proof')} · {reasonLabel(item.evidence.code)}</summary>
            <Evidence proposal item={item} state={state} originals={inspection?.item.index === item.index ? inspection.originals : null} />
            {reviewable && !confirming && <BusyButton className="sm" data-testid="proposal-read"
              busy={busy === 'inspect-' + item.index} disabled={disabled || uncertain || (!!busy && busy !== 'inspect-' + item.index)}
              label={t(inspection?.item.index === item.index ? 'proposal.hide' : 'proposal.read')}
              onClick={e => inspection?.item.index === item.index ? setInspection(null)
                : submit('preview', { index: item.index, details: e.currentTarget.closest('details') })} />}
          </details>
        </article>
      ))}
      {!confirming && skipped.map((item, i) => (
        <details key={i} className="ic-tidy-op" data-testid="proposal-skipped">
          <summary>{t('proposal.blocked')} · {reasonLabel(item.reason)} · {item.reason}</summary>
          <Evidence proposal item={item} state={state} skipped />
        </details>
      ))}
      {error && <div role="alert">{error}</div>}
      {reviewable && !confirming && <div className="ic-kb-gov-head">
        <button type="button" className="ic-btn sm danger" disabled={locked} data-testid="proposal-reject"
          onClick={() => { setError(''); setDecline(true) }}>{t('proposal.reject')}</button>
        <BusyButton className="sm primary" busy={busy === 'preview'} disabled={disabled || uncertain || !indices.length || busy.startsWith('inspect-')}
          label={t('proposal.preview', { count: indices.length })} data-testid="proposal-preview" onClick={() => submit('preview')} />
      </div>}
      {reviewable && confirming && <div className="ic-tidy-record ic-proposal-confirm" data-testid="proposal-confirm" tabIndex={-1} ref={confirmation}>
        {decline ? <>
          <strong>{t('proposal.rejectHint', { count: operations.length })}</strong>
          <label className="ic-tidy-line">{t('proposal.reason')}
            <select className="ic-select sm" value={reason} disabled={locked} onChange={e => setReason(e.target.value)}>
              {reasons.map(code => <option key={code} value={code}>{reasonLabel(code)}</option>)}
            </select>
          </label>
        </> : <>
          <strong>{t('proposal.check', { count: indices.length, total: operations.length })}</strong>
          {preview.comparison && <span className="ic-hint">{label('comparison', preview.comparison.verdict)}</span>}
          {preview.rows.map(({ item, originals }) => <article className="ic-tidy-op" key={item.index}>
            <strong>#{item.index + 1} {t('proposal.op.' + item.op)} · {target(item)}</strong>
            <Evidence proposal item={item} state={state} originals={originals} />
          </article>)}
        </>}
        <div className="ic-kb-gov-head">
          <button type="button" className="ic-btn sm" disabled={locked} onClick={cancel}>{t('proposal.back')}</button>
          <BusyButton className={decline ? 'sm danger' : 'sm primary'} busy={!!busy} disabled={disabled || uncertain}
            label={t(decline ? 'proposal.confirmReject' : 'proposal.confirmAccept', { count: indices.length })}
            data-testid={decline ? 'proposal-confirm-reject' : 'proposal-accept'} onClick={() => submit(decline ? 'reject' : 'accept')} />
        </div>
      </div>}
      {run.outcome === 'accepted' && run.changes?.length > 0 && <Rollback domain={domain} run={run} disabled={locked}
        onSettled={result => { if (result.modified) void submit('read') }} />}
    </div>
  )
}
