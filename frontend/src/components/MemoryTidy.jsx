import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CircleAlert, LoaderCircle, Square, X } from 'lucide-react'
import { t } from '../lib/i18n/index.js'
import { rpc } from '../lib/api.js'
import { memoryOwnerKey } from '../lib/kb-governance.js'
import { OrbitSparkIcon } from './Icons.jsx'
import BusyButton from './BusyButton.jsx'
import MaintenanceStopNotice from './MaintenanceStopNotice.jsx'
import TidyHistory from './MemoryTidyHistory.jsx'
import { InboxButton } from './MemoryProposals.jsx'
import { Operations, RunInfo, runTitle, scopeLabel } from './MemoryTidyRun.jsx'

function Result({ run, state, domain, planId, submit, action, disabled, dismiss, onOpenMemories }) {
  const [excluded, setExcluded] = useState([])
  const [expired, setExpired] = useState(false)
  const expire = useCallback(() => setExpired(true), [])
  const preview = run.outcome === 'preview'
  const valid = preview && !!planId && !expired
  const selected = run.operations.filter(op => !excluded.includes(op.index))
  const selection = valid && !onOpenMemories ? {
    disabled: !!action,
    includes: index => !excluded.includes(index),
    toggle: index => setExcluded(old => old.includes(index) ? old.filter(i => i !== index) : [...old, index]),
  } : null
  return (
    <section className="ic-kb-gov-panel ic-tidy" data-testid={valid ? 'tidy-preview-panel' : 'tidy-result'}>
      <div className="ic-kb-gov-head">
        <strong role={run.ok || run.outcome === 'cancelled' ? 'status' : 'alert'}>
          {preview && !valid ? t('tidy.expired') : runTitle(run)}
        </strong>
        <button type="button" className="ic-btn ghost sm" disabled={!!action} onClick={dismiss} aria-label={t('tidy.dismiss')}>
          {valid ? t('tidy.discard') : <X size={15} />}
        </button>
      </div>
      <RunInfo run={run} state={state} />
      {!onOpenMemories && <Operations domain={domain} run={run} state={state} selection={selection} onExpired={expire} />}
      {selection && <div className="ic-kb-gov-head">
        <span className="ic-hint">{t('tidy.snapshot', { count: selected.length, total: run.operations.length })}</span>
        <BusyButton className="primary sm" busy={action === 'apply'} disabled={disabled || !selected.length}
          label={t('knowledge.confirmArchive')} data-testid="tidy-apply"
          onClick={() => submit('apply', selected.map(op => op.index))} />
      </div>}
      {((preview && !valid) || run.outcome === 'rejected') && <button type="button" className="ic-btn sm"
        disabled={disabled || !!action} onClick={() => submit('preview')}>{t('tidy.retryPreview')}</button>}
    </section>
  )
}

// Scope is independent of the injection estimate, library search and list selection.
// There is no unscoped fallback when the active project or the chosen role disappears.
export function useMemoryTidy({ state, activeProject, tidyScope, enabled = true, disabled, onApplied, onStateUpdated, notify, testId, onOpenMemories, inbox }) {
  const options = [
    ...(activeProject ? [activeProject] : state.projects || []).map(p => ({ scope: 'project', scopeId: p.id })),
    { scope: 'global' },
    ...(state.agents || []).map(agent => ({ scope: 'agent', scopeId: agent.id })),
  ]
  const choice = tidyScope.choice ?? (activeProject ? 'project:' + activeProject.id : '')
  const owner = options.find(item => memoryOwnerKey(item) === choice)
  const scopeKey = owner ? choice : ''
  const domain = useMemo(() => {
    if (!owner) return null
    return owner.scopeId ? { scope: owner.scope, scopeId: owner.scopeId } : { scope: owner.scope }
  }, [owner?.scope, owner?.scopeId])
  const [snapshot, setSnapshot] = useState(null)
  const [action, setAction] = useState('')
  const [error, setError] = useState('')
  const [pollError, setPollError] = useState('')
  const [visible, setVisible] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [spent, setSpent] = useState('')
  const panel = useRef(null)
  const request = useRef(null)
  const busy = useRef(null)
  const tracking = useRef('')
  const uncertain = useRef(null)
  const running = snapshot?.scope && snapshot.status !== 'idle' && memoryOwnerKey(snapshot) === scopeKey
  const held = snapshot?.held ?? (state.maintenanceStopUnconfirmed || []).filter(item => item.kind === 'tidy')
  const last = snapshot?.lastRun?.scope && memoryOwnerKey(snapshot.lastRun) === scopeKey ? snapshot.lastRun : null
  const result = visible ? last : null
  const planId = result && snapshot.planId !== spent ? snapshot.planId : ''
  const blocked = disabled || !domain || held.length > 0

  useEffect(() => {
    tracking.current = ''
    uncertain.current = null
    setSnapshot(null)
    setVisible(false)
    setError('')
    setPollError('')
    setAction('')
    return () => { busy.current = null }
  }, [enabled, domain])

  useEffect(() => {
    if (!enabled || !domain || action) return
    let timer, closed = false
    const poll = async () => {
      if (busy.current) return
      const controller = new AbortController()
      request.current = controller
      try {
        const data = await rpc('get-memory-tidy-status', {
          ...domain, ...(tracking.current && { runId: tracking.current }),
        }, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]) })
        if (closed || controller.signal.aborted) return
        const receipt = data.lastRun
        if (uncertain.current && receipt?.runId === uncertain.current.runId && receipt.outcome !== 'preview') {
          if (receipt.modified) uncertain.current.refresh()
          uncertain.current = null
          setError('')
        }
        tracking.current = data.runId || uncertain.current?.runId
        setPollError('')
        setSnapshot(data)
        if (data.status !== 'idle' || data.planId) setVisible(true)
        if (data.status !== 'idle' || data.held.length) timer = setTimeout(poll, 1000)
      } catch (err) {
        if (closed || controller.signal.aborted) return
        setPollError(err.message)
        timer = setTimeout(poll, 3000)
      }
    }
    void poll()
    return () => { closed = true; clearTimeout(timer); request.current?.abort() }
  }, [enabled, domain, refresh, action])

  const focus = () => {
    panel.current?.focus({ preventScroll: true })
    panel.current?.scrollIntoView({ block: 'nearest' })
  }
  async function submit(kind, indices) {
    if (busy.current || (kind === 'preview' && running)) return focus()
    if (kind === 'cancel' ? !running || !snapshot.canCancel : blocked) return
    // The legacy write path without a plan applies immediately. Never fall back to it, even on a lost response.
    if (kind === 'apply' && (!planId || result.outcome !== 'preview' || !indices?.length || running)) return
    const operation = {}
    busy.current = operation
    request.current?.abort()
    uncertain.current = null
    setError('')
    setAction(kind)
    try {
      const data = kind === 'cancel'
        ? await rpc('cancel-memory-tidy', { runId: snapshot.runId }, { signal: AbortSignal.timeout(10000) })
        : await rpc('tidy-memories', kind === 'preview' ? { ...domain, dryRun: true, background: true }
          : { ...domain, dryRun: false, planId, indices }, { signal: AbortSignal.timeout(10000) })
      if (busy.current !== operation) return
      // A late cancel can return the unscoped status of the *next* job. Fetch our own receipt instead.
      if (kind === 'cancel' && !data.cancelled) return
      tracking.current = data.runId || data.lastRun?.runId
      setSnapshot(data.status ? data : { status: 'idle', lastRun: data, planId: data.planId })
      setPollError('')
      setVisible(true)
      if (data.modified) onApplied()
    } catch (err) {
      if (busy.current !== operation) return
      if (kind === 'apply') {
        setSpent(planId)
        tracking.current = result.runId
        if (!err.status) uncertain.current = { runId: result.runId, refresh: onApplied }
      }
      setError(kind === 'apply' && !err.status ? t('tidy.applyUnknown') : err.message)
    } finally {
      if (busy.current === operation) {
        busy.current = null
        setAction('')
        setRefresh(n => n + 1)
      }
    }
  }

  const progress = running || action === 'preview'
  const phase = action === 'cancel' ? 'stopping' : running ? snapshot.status : 'preparing'
  const label = progress ? t('tidy.progress') : t('knowledge.cleanUp')
  const button = (
    <button type="button" className={onOpenMemories ? 'ic-btn sm' : 'ic-btn secondary'} data-testid={testId}
      disabled={!progress && (blocked || !!action)}
      title={progress ? label : t('knowledge.findDuplicateOrOutdatedMemoriesWithout')} onClick={() => submit('preview')}>
      <OrbitSparkIcon size={14} />{label}
    </button>
  )
  return {
    button, domain, scopeKey, isolated: !!(progress || result || tidyScope.choice || error),
    hint: t('memory.tidyHint'),
    bar: (
      <div className="ic-tidy-bar ic-tidy-line">
        <label htmlFor="tidy-scope">{t('tidy.scope')}</label>
        <select className="ic-select sm" id="tidy-scope" aria-label={t('tidy.scope')} data-testid="tidy-scope"
          value={scopeKey} disabled={!!action || disabled} onChange={e => tidyScope.select(e.target.value)}>
          {!scopeKey && <option value="" disabled>{t('tidy.choose')}</option>}
          {options.map(item => <option key={memoryOwnerKey(item)} value={memoryOwnerKey(item)}>{scopeLabel(item, state)}</option>)}
        </select>
        <span className="ic-hint">{t('tidy.separate')}</span>
        {inbox && <InboxButton {...inbox} />}
        {last && !progress && !result && last.trigger !== 'rollback' && <button type="button" className="ic-btn sm ghost"
          data-testid="tidy-last" onClick={() => setVisible(true)}>{t('tidy.last')}</button>}
        {tidyScope.choice && !inbox?.open && !progress && !result && <button type="button" className="ic-btn sm ghost"
          disabled={disabled} onClick={() => tidyScope.select(null)}>{t('tidy.return')}</button>}
        {onOpenMemories && <>{button}
          <button className="ic-btn sm" type="button" data-testid="tidy-open-center" disabled={disabled} onClick={() => onOpenMemories()}>
            {t('tidy.openCenter')}
          </button>
        </>}
      </div>
    ),
    history: <TidyHistory key={scopeKey} domain={domain} state={state} revision={last && last.runId + last.outcome}
      disabled={blocked || progress || !!action} onSettled={receipt => {
        if (receipt.modified) onApplied()
        setVisible(false)
        setRefresh(n => n + 1)
      }} />,
    panel: (
      <>
        <MaintenanceStopNotice items={held} onStateUpdated={next => { onStateUpdated?.(next); setRefresh(n => n + 1) }} notify={notify} />
        {(error || pollError) && <div className="ic-tidy-line ic-memory-alert" role="alert">
          <CircleAlert size={15} />{error || pollError}
          <button className="ic-btn sm" type="button" onClick={() => { setError(''); setRefresh(n => n + 1) }}>{t('tidy.refresh')}</button>
        </div>}
        {progress ? (
          <section ref={panel} tabIndex={-1} className="ic-kb-gov-panel ic-tidy" data-testid="tidy-progress">
            <div className="ic-kb-gov-head">
              <div className="ic-tidy-line">
                <LoaderCircle size={16} className="ic-spin" aria-hidden="true" />
                <strong role="status">{t(`tidy.phase.${phase}`)}</strong>
                {running && <span className="ic-badge">{t('tidy.candidates', { count: snapshot.candidates })}</span>}
              </div>
              <BusyButton className="sm danger" icon={Square} busy={phase === 'stopping'} disabled={!snapshot?.canCancel && phase !== 'stopping'}
                label={t('tidy.stop')} busyLabel={t('tidy.phase.stopping')} data-testid="tidy-cancel" onClick={() => submit('cancel')} />
            </div>
            {running && <RunInfo run={snapshot} state={state} />}
            {running && <div className="ic-hint">{t('tidy.wait', { seconds: Math.round(snapshot.timeoutMs / 1000) })}</div>}
          </section>
        ) : result && (
          <Result key={result.runId + result.outcome} run={result} state={state} domain={domain} planId={planId}
            submit={submit} action={action} disabled={blocked} dismiss={() => setVisible(false)} onOpenMemories={onOpenMemories} />
        )}
      </>
    ),
  }
}
