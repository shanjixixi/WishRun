import React, { useEffect, useState } from 'react'
import { t } from '../lib/i18n/index.js'
import zh from '../lib/i18n/zh.js'
import { kernelText } from '../lib/i18n/kernel.js'
import { formatShanghaiTime, rpc } from '../lib/api.js'

export const missing = () => t('tidy.unrecorded')
export const time = at => at ? formatShanghaiTime(at, { includeSeconds: true, year: 'auto' }) : missing()
const seconds = ms => Math.floor(ms / 1000)
const ids = list => list?.join(' · ') || t('tidy.none')

// Unknown codes stay readable, including codes introduced by a newer kernel.
export function label(group, value) {
  if (!value) return missing()
  const key = 'tidy.' + group + '.' + value.replaceAll('-', '_')
  return Object.hasOwn(zh, key) ? t(key) : value
}

export const outcomeLabel = outcome => label('outcome', outcome)
export const reasonLabel = reason => label('reason', reason)
export function scopeLabel(domain, state) {
  if (domain.scope === 'global') return t('tidy.global')
  const project = domain.scope === 'project'
  const row = (project ? state.projects : state.agents)?.find(item => item.id === domain.scopeId)
  return t(project ? 'tidy.project' : 'tidy.agent', { name: row?.displayName || row?.name || domain.scopeId })
}

export function runTitle(run, history = false) {
  switch (run.outcome) {
    case 'applied': return run.modified ? t('tidy.applied', { count: run.archivedCount }) : t('tidy.drifted')
    case 'preview': return t(history ? 'tidy.proposed' : 'tidy.preview', { count: run.operations.reduce((n, op) => n + (op.archiveIds?.length || 1), 0) })
    case 'cancelled': return t('tidy.cancelled')
    case 'stale': return t('tidy.stale')
    case 'timeout': return t('tidy.timeout', { seconds: Math.round(run.timeoutMs / 1000) })
    case 'invalid': return t('tidy.invalid')
    case 'empty': return run.skippedCount ? t('tidy.noneValid') : t('tidy.empty', { message: kernelText(run.message) || outcomeLabel(run.outcome) })
    case 'rejected': return t('tidy.rejected')
    case 'failed': return t('tidy.failed')
    case 'rolled_back': return t('tidy.restored')
    case 'compensation_proposed': return t('tidy.blocked')
    default: return kernelText(run.error || run.message) || t('knowledge.cleanupIncomplete')
  }
}

function Coverage({ run }) {
  const { counts, filters } = run
  if (!counts) return null
  return (
    <div className="ic-tidy-coverage" data-testid="tidy-coverage">
      <dl>
        {['visible', 'eligible', 'checked', 'protected', 'uncheckedBudget'].map(key => (
          <div key={key} data-count={key}>
            <dt>{t('tidy.count.' + key)}</dt>
            <dd>{counts[key] ?? missing()}</dd>
          </div>
        ))}
      </dl>
      <div className="ic-hint">
        {t('tidy.coverage', { checked: counts.checked, eligible: counts.eligible, limit: run.limit })} {' '}
        {filters && t('tidy.filters', { search: t(filters.search ? 'tidy.used' : 'tidy.ignored'),
          selection: t(filters.selection ? 'tidy.used' : 'tidy.ignored') })}
      </div>
      {run.truncated && <div className="ic-tidy-warn">{t('tidy.limit', { count: counts.uncheckedBudget })}</div>}
    </div>
  )
}

export function RunInfo({ run, state }) {
  const { budget, comparison } = run
  const idle = run.trigger === 'idle_proposal'
  const elapsed = run.elapsedMs ?? (run.finishedAt && run.finishedAt - run.startedAt)
  return (
    <>
      <div className="ic-tidy-info">
        <span>{scopeLabel(run, state)}</span>
        {run.agentId && <span>{run.agentName} <span className="ic-mono">({run.agentId})</span></span>}
        {idle ? <>
          {!run.agentId && <span>{t('proposal.noAgent')}</span>}
          <span>{t('proposal.route', { requested: run.requestedModel || t('proposal.unverified'),
            actual: run.actualModel || t('proposal.unverified') })}</span>
        </> : run.harness && <span>{run.harness} / {run.model || t('tidy.defaultModel')} · {t('tidy.effort', { value: run.effort || t('tidy.defaultEffort') })}</span>}
        <span>{time(run.startedAt)} {Number.isFinite(elapsed) && '· ' + t('tidy.elapsed', { seconds: seconds(elapsed) })}</span>
      </div>
      <Coverage run={run} />
      {comparison && <div className={comparison.verdict === 'no_regression' ? 'ic-hint' : 'ic-tidy-warn'}>
        {label('comparison', comparison.verdict)}
      </div>}
      <details className="ic-tidy-audit" data-testid="tidy-audit">
        <summary>{t('tidy.audit')}</summary>
        <div>{t('tidy.trigger', { trigger: label('trigger', run.trigger), actor: run.initiator || missing() })}</div>
        <div>{t('tidy.batch')} <span className="ic-mono">{run.batchId}</span> · {t('tidy.run')} <span className="ic-mono">{run.runId}</span></div>
        {run.parentBatchId && <div>{t('tidy.parent')} {run.parentBatchId}</div>}
        {run.confirmedAt && <div>{t('tidy.confirmed', { actor: run.confirmedBy, time: time(run.confirmedAt) })}</div>}
        {idle ? <>
          <div>{[run.harness, run.engine, run.routeReason, label('model', run.modelEvidence || 'unverified')].filter(Boolean).join(' · ')}</div>
          <div>{t('tidy.budget')}　{budget ? t('proposal.spent', { calls: run.calls, batches: run.batches,
            items: run.candidates, chars: run.inputChars, maxCalls: budget.calls, maxBatches: budget.batches,
            maxItems: budget.items, maxChars: budget.inputChars, seconds: budget.timeoutMs / 1000 }) : missing()}</div>
          {!!run.calls && <div>{run.usage ? t('proposal.usage', run.usage) : t('proposal.noUsage')} {run.usage?.isEstimated && t('proposal.estimate')}</div>}
        </> : run.trigger !== 'rollback' && <>
          <div>{t('tidy.models', { engine: run.engine || missing(), requested: run.requestedModel || t('tidy.defaultModel'),
            actual: run.actualModel || t('tidy.unknownModel') })} · {label('model', run.modelEvidence)}</div>
          <div>{t('tidy.budget')}　{budget ? t('tidy.budgetInfo', {
            limit: budget.limit, seconds: budget.timeoutMs / 1000, stop: budget.stopTimeoutMs / 1000,
            title: budget.titleChars, body: budget.bodyChars, ratio: budget.maxDeleteRatio * 100,
          }) : missing()}</div>
        </>}
        <div>{t('tidy.rules')}　{run.policyVersion || missing()} {run.templateVersion}</div>
        <div>{t('tidy.stopEvidence')}　{label('stopEvidence', run.stopEvidence)}</div>
        <ol className="ic-tidy-timeline">
          {run.timeline?.map(({ at, phase }, i) => <li key={i}>{time(at)}　{Object.hasOwn(zh, 'tidy.outcome.' + phase) ? outcomeLabel(phase) : label('phase', phase)}</li>)}
        </ol>
        {run.outcome && run.outcome !== 'running' && <div>{t('tidy.final')}　{outcomeLabel(run.outcome)} · {time(run.decision?.at || run.rejectedAt || run.finishedAt)}</div>}
        {run.changes?.map(c => <div key={c.historyId} className="ic-mono">
          {c.memoryId}　#{c.beforeRevision} → #{c.afterRevision} · {c.actor} · {time(c.changedAt)} {c.compensationBatchId}
          {idle && <> · {c.historyId}</>}
        </div>)}
        {comparison && <div>{comparison.version} · {t('tidy.probes', {
          lost: comparison.results.reduce((sum, row) => sum + row.lost, 0),
          constraints: comparison.constraints, lostConstraints: comparison.lostConstraints.length,
        })}</div>}
      </details>
    </>
  )
}

const range = (start, end) => '[' + start + ', ' + end + ')'

function locations(evidence) {
  const marks = []
  for (const diff of evidence.differences || []) {
    marks.push({ ...diff, kind: 'difference' })
    if (diff.keepId) marks.push({ ...diff, kind: 'difference', id: diff.keepId, end: diff.keepEnd })
  }
  for (const kind of ['fact', 'replacement', 'counterexample']) {
    const part = evidence[kind]
    if (part) marks.push({ id: evidence.sources[0]?.id, ...part, kind })
    if (part?.condition) marks.push({ id: part.id, ...part.condition, kind: 'condition' })
  }
  return marks
}

// The verifier's offsets are UTF-16, the same units as String.slice. Keep the entire source,
// including unchanged suffixes, zero-length insertions and overlapping comparison ranges.
function highlighted(text, marks) {
  let cursor = 0
  const parts = []
  for (const { start, end } of marks.sort((a, b) => a.start - b.start)) {
    if (start > cursor) parts.push(text.slice(cursor, start))
    if (end > cursor || start === end) {
      parts.push(<mark key={parts.length}>{start === end ? '∅' : text.slice(Math.max(cursor, start), end)}</mark>)
    }
    cursor = Math.max(cursor, end)
  }
  return [...parts, text.slice(cursor)]
}

function Originals({ domain, runId, item, marks, onExpired }) {
  const [rows, setRows] = useState(null)
  const [error, setError] = useState('')
  const { index, evidence } = item
  useEffect(() => {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])
    Promise.all(evidence.sources.map(({ id }) =>
      rpc('get-memory-tidy-evidence', { ...domain, runId, index, memoryId: id }, { signal })
    )).then(result => {
      if (!controller.signal.aborted) setRows(result)
    }).catch(err => {
      if (controller.signal.aborted) return
      setError(err.status === 404 ? t('tidy.evidenceExpired') : err.message)
      if (err.status === 404) onExpired?.()
    })
    return () => controller.abort()
  }, [domain, runId, index, evidence, onExpired])
  if (error) return <div role="alert">{error}</div>
  if (!rows) return <span role="status">{t('tidy.reading')}</span>
  return <SourceRows rows={rows} marks={marks} />
}

function SourceRows({ rows, marks }) {
  return (
    <div className="ic-tidy-originals" data-testid="tidy-originals">
      {rows.map(row => {
        const matches = marks.filter(m => m.id === row.id)
        const tail = matches.find(m => m.field === 'content' && m.start > 80)
        return (
          <article key={row.id}>
            <div className="ic-hint">{row.id} · #{row.revision}</div>
            <strong>{highlighted(row.title, matches.filter(m => m.field === 'title'))}</strong>
            {tail && <div className="ic-tidy-excerpt">
              {t('tidy.at', { start: tail.start })}　…{row.content.slice(tail.start - 24, tail.start)}
              <mark>{row.content.slice(tail.start, Math.min(tail.end, tail.start + 80)) || '∅'}</mark>
              {row.content.slice(tail.end, tail.end + 24)}
            </div>}
            <div className="ic-tidy-body">{highlighted(row.content, matches.filter(m => m.field === 'content'))}</div>
          </article>
        )
      })}
    </div>
  )
}

// Proposal originals come only from review-memory-proposal's selected snapshot.
// Manual tidy has a separate, per-memory evidence endpoint.
export function Evidence({ domain, runId, state, item, skipped, onExpired, proposal = false, originals }) {
  const [open, setOpen] = useState(false)
  const e = item.evidence
  if (!e) return <div className="ic-hint">{item.ruleVersion && item.ruleVersion + ' · '}{missing()}</div>
  const marks = locations(e)
  const checks = names => names.map(name => label('check', name)).join(' / ') || t('tidy.none')
  return (
    <div className="ic-tidy-evidence">
      {e.explanation && e.explanation !== item.why && <div>{kernelText(e.explanation)}</div>}
      <div>{t('tidy.rules')}　{e.ruleVersion || item.ruleVersion || missing()} · {e.code}</div>
      <div>{t('tidy.sources')}　{!e.sources.length && missing()}
        {e.sources.map((s, i) => <span key={i} className="ic-mono">
          {s.kind && label('source', s.kind) + ' '}{s.id} #{s.revision} {s.protected && t('tidy.count.protected')} {s.truncated && t('tidy.truncated')}　</span>)}
      </div>
      <div>{t('tidy.checks')}　{e.checks ? t('tidy.checked', {
        compared: checks(e.checks.compared), found: checks(e.checks.counterexamples),
      }) : missing()}</div>
      {e.keepId && <div>{t('tidy.keep')}　{e.keepId}</div>}
      {e.impact && <div>{t(skipped ? 'tidy.skippedImpact' : 'tidy.impact')}　{scopeLabel(e.impact, state)} · {e.impact.addId
        ? t('proposal.addTarget', { id: e.impact.addId }) : <>{t('tidy.archive')} {ids(e.impact.archiveIds)}</>}</div>}
      {marks.length > 0 && <div className="ic-hint">{t('tidy.offset')}</div>}
      {marks.map((m, i) => <div key={i}>
        {label('location', m.kind)} · {m.id} · {label('field', m.field)} {range(m.start, m.end)}
      </div>)}
      {e.code === 'duplicate' && e.checks?.fullText && !marks.length && <div>{t('tidy.identical')}</div>}
      {proposal && !marks.length && !e.checks?.fullText && <div>{t('proposal.noDifference')}</div>}
      {originals && <SourceRows rows={originals} marks={item.op === 'add'
        ? marks.map(m => ({ ...m, id: e.sources[0].id })) : marks} />}
      {!proposal && e.sources.length > 0 && <details onToggle={event => setOpen(event.currentTarget.open)} data-testid="tidy-full-text">
        <summary>{t('tidy.fullText')}</summary>
        {open && <Originals domain={domain} runId={runId} item={item} marks={marks} onExpired={onExpired} />}
      </details>}
    </div>
  )
}

// Closing a suggestion also discards the source text. Reopening it revalidates the revisions.
function Proof({ item, skipped = false, ...props }) {
  const [open, setOpen] = useState(false)
  return (
    <details className={skipped ? 'ic-tidy-op' : undefined} data-testid={skipped ? 'tidy-skipped' : 'tidy-proof'}
      onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>{skipped ? <>{item.index >= 0 && '#' + (item.index + 1) + ' · '}{reasonLabel(item.reason)}</> : t('tidy.proof')} · {item.reason}</summary>
      {open && <Evidence {...props} item={item} skipped={skipped} />}
    </details>
  )
}

export function Operations({ domain, run, state, selection, onExpired }) {
  const proof = { domain, runId: run.runId, state, onExpired }
  return (
    <>
      {run.operations?.length > 0 && <div className="ic-tidy-ops">
        {run.operations.map(op => {
          const merge = op.op === 'merge'
          const targets = merge ? op.archiveIds || op.archivedIds : [op.id]
          return (
            <article className="ic-tidy-op" key={op.index}>
              <div className="ic-tidy-line">
                {selection && <input type="checkbox" disabled={selection.disabled} checked={selection.includes(op.index)}
                  aria-label={t('tidy.select', { index: op.index + 1 })} onChange={() => selection.toggle(op.index)} />}
                <span className="ic-badge">{merge ? t('knowledge.mergeArchive') : t('tidy.retire')}</span>
                <strong>{reasonLabel(op.reason)}</strong>
                <span>{op.why ? kernelText(op.why) : op.evidence ? t('tidy.noWhy') : missing()}</span>
              </div>
              {merge && <div>{t('tidy.keep')}　{op.keepTitle} <span className="ic-mono">{op.keepId}</span></div>}
              {targets.map((id, i) => <div key={id}>{t('tidy.archive')}　{merge ? op.archiveTitles?.[i] : op.title} <span className="ic-mono">{id}</span></div>)}
              <Proof {...proof} item={op} />
            </article>
          )
        })}
      </div>}
      {run.skippedCount > 0 && <div className="ic-hint">{t('tidy.skipped', { count: run.skippedCount })}</div>}
      {run.skipped?.map(item => <Proof key={item.index} {...proof} item={item} skipped />)}
      {run.driftedCount > 0 && <div className="ic-hint">{t('tidy.drift', { count: run.driftedCount })}</div>}
    </>
  )
}
