import { doctorText, kernelText } from '../lib/i18n/kernel.js'
import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Database,
  RefreshCw,
  Search,
  ShieldAlert,
} from 'lucide-react'
import { formatShanghaiTime, rpc } from '../lib/api.js'
import { imeGuardProps } from '../lib/ime.js'
import { DEFAULT_PAGE_SIZE, flattenTeamSkills, normalizePageSize, paginate, splitDoctorChecks } from '../lib/kb-governance.js'
import KbPager from './KbPager.jsx'

// #78: the quota half (providers, refresh, pause gate, token usage) moved to QuotaView.jsx (primary nav 额度与用量).
// This view keeps the runtime diagnostics only and is embedded in Settings → 运行环境.
export default function DiagnosticsView({ notify, embedded = false }) {
  const [diag, setDiag] = useState(null)
  const [loading, setLoading] = useState(false)

  const loadAll = useCallback(async () => {
    setLoading(true)
    try {
      setDiag(await rpc('get-diagnostics', {}))
    } catch (err) {
      notify?.(String(err?.message || err), 'error')
    } finally {
      setLoading(false)
    }
  }, [notify])

  useEffect(() => {
    loadAll()
  }, [loadAll])

  const doctorChecks = Array.isArray(diag?.doctor?.checks) ? diag.doctor.checks : []
  // #62: the doctor report is one summary line; only warn/fail items are always shown, passes fold away.
  const doctor = splitDoctorChecks(doctorChecks)
  const [doctorOpen, setDoctorOpen] = useState(false)
  // #62: the skill ledger is one flat, searchable, paged table instead of one full table per project.
  const [skillQuery, setSkillQuery] = useState('')
  const [skillPage, setSkillPage] = useState(1)
  const [skillPageSize, setSkillPageSize] = useState(DEFAULT_PAGE_SIZE)
  const skillLedger = useMemo(() => flattenTeamSkills(diag?.teamSkills, skillQuery), [localeTag(), diag?.teamSkills, skillQuery])
  const skillPaged = paginate(skillLedger.rows, skillPage, skillPageSize)
  useEffect(() => { setSkillPage(1) }, [skillQuery])

  const body = (
    <div className={embedded ? 'ic-embedded-diag' : 'ic-page-inner'} data-testid="diagnostics-view">
      <div className="ic-between">
        <div>
          {embedded ? (
            <h2 className="ic-section-title">{translate('diagnostics.systemDiagnostics')}</h2>
          ) : (
            <>
              <div className="ic-eyebrow">RUNTIME TELEMETRY</div>
              <h1 className="ic-page-title">{translate('diagnostics.systemDiagnostics')}</h1>
              <div className="ic-hint">
                {translate('diagnostics.engineChecksDoctorSqliteMcpSkills')}
              </div>
            </>
          )}
        </div>
        <div className="ic-row">
          <button type="button" className="ic-btn" onClick={loadAll} disabled={loading}>
            <RefreshCw size={14} />
            {translate('diagnostics.refreshDiagnostics')}
          </button>
        </div>
      </div>

        {/* Overview KPI Grid */}
        <div className="ic-grid-3">
          <div className={embedded ? 'ic-stat-box' : 'ic-stat-box highlight'}>
            <span className="ic-stat-label">{translate('diagnostics.workbenchVersion')}</span>
            <span className="ic-stat-value ic-mono">v{diag?.version || '—'}</span>
            <span className="ic-hint">{diag?.brand || 'WishRun'}</span>
          </div>
          <div className="ic-stat-box">
            <span className="ic-stat-label">{translate('diagnostics.nativeMcpTools')}</span>
            <span className="ic-stat-value">{diag?.mcpToolsCount ?? 0}</span>
            <span className="ic-hint">{translate('diagnostics.service')}{diag?.mcpServerName || 'infinite-code'}</span>
          </div>
          <div className="ic-stat-box">
            <span className="ic-stat-label">{translate('diagnostics.registeredHarnesses')}</span>
            <span className="ic-stat-value">{diag?.harnesses?.length ?? 0}</span>
            <span className="ic-hint">{translate('diagnostics.activeBuilds')} {diag?.activeBuilds ?? 0} {translate('diagnostics.reviews')} {diag?.activeReviews ?? 0}</span>
          </div>
        </div>

        {/* Storage & Harnesses Card */}
        <div className="ic-grid-2">
          <div className="ic-card">
            <div className="ic-card-title">
              <Database size={16} style={{ color: 'var(--ic-accent)' }} />
              {translate('diagnostics.runtimeStorage')}
            </div>
            <div className="ic-field">
              <span className="ic-label">{translate('diagnostics.sqliteDatabasePath')}</span>
              <code className="ic-code-pre" style={{ padding: '7px 10px', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{diag?.dbPath || '—'}</code>
            </div>
            <div className="ic-row">
              <span className="ic-badge">{translate('diagnostics.tables')}{diag?.tables?.length || 0} {translate('diagnostics.total')}</span>
              <span className="ic-badge">{translate('diagnostics.activeTopics')}{diag?.activeTopicRuns ?? 0}</span>
              {diag?.bridgePort && <span className="ic-badge ic-mono">MCP Bridge :{diag.bridgePort}</span>}
            </div>
          </div>

          <div className="ic-card">
            <div className="ic-card-title">
              <Cpu size={16} style={{ color: 'var(--ic-accent)' }} />
              {translate('diagnostics.connectedAcpEnginesHarnesses')}
            </div>
            {!diag?.harnesses?.length ? (
              <div className="ic-hint">{translate('diagnostics.noExternalHarnessesRegisteredMountHarnesses')}</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                {diag.harnesses.map(h => (
                  <div key={h.id} className="ic-queue-item">
                    <span className="ic-row">
                      <strong className="ic-mono">{h.id}</strong>
                      <span className="ic-hint">{h.name}</span>
                    </span>
                    <span className="ic-badge ic-mono">engine: {h.engine}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Doctor checks */}
        <div className="ic-card">
          <div className="ic-card-head">
            <div className="ic-card-title">
              <Activity size={16} style={{ color: 'var(--ic-accent)' }} />
              {translate('diagnostics.environmentCheckDoctor')}
            </div>
            {diag?.doctor && (
              <span className={`ic-badge ${diag.doctor.ok ? 'success' : 'warn'}`}>
                {diag.doctor.ok ? translate('diagnostics.allPassed') : translate('diagnostics.warningsOrFailures')}
              </span>
            )}
          </div>
          {doctorChecks.length === 0 ? (
            <div className="ic-hint">
              {translate('diagnostics.theDoctorProbeIsUnavailableOr')} <code className="ic-mono">npm run doctor</code> {translate('diagnostics.inATerminalForFullDiagnostics')}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }} data-testid="doctor-checks">
              <div className="ic-diag-doctor-summary" data-testid="doctor-summary">
                <span className="ic-diag-doctor-count">{doctor.passCount}/{doctor.total} {translate('common.passed')}</span>
                {!doctorOpen && doctor.passed.map(chk => (
                  <span key={chk.id} className="ic-diag-doctor-chip" title={doctorText(chk.summary)}>
                    <CheckCircle2 size={12} aria-hidden="true" />
                    {kernelText(chk.title) || chk.id}
                  </span>
                ))}
                <button
                  type="button"
                  className="ic-btn sm ghost ic-diag-doctor-toggle"
                  onClick={() => setDoctorOpen(v => !v)}
                  aria-expanded={doctorOpen}
                  data-testid="doctor-toggle"
                >
                  {doctorOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  {doctorOpen ? translate('diagnostics.hideDetails') : translate('diagnostics.showDetails')}
                </button>
              </div>
              {(doctorOpen ? doctorChecks : doctor.attention).map(chk => (
                <div key={chk.id} className="ic-queue-item" style={{ flexDirection: 'column', alignItems: 'stretch', gap: '4px', padding: '9px 12px' }}>
                  <div className="ic-between">
                    <span className="ic-row">
                      {chk.status === 'pass' ? (
                        <CheckCircle2 size={15} style={{ color: 'var(--ic-success)' }} />
                      ) : chk.status === 'warn' ? (
                        <AlertTriangle size={15} style={{ color: 'var(--ic-warn)' }} />
                      ) : (
                        <ShieldAlert size={15} style={{ color: 'var(--ic-danger)' }} />
                      )}
                      <strong>{kernelText(chk.title) || chk.id}</strong>
                    </span>
                    <span className={`ic-badge ${chk.status === 'pass' ? 'success' : chk.status === 'warn' ? 'warn' : 'danger'}`}>
                      {chk.status}
                    </span>
                  </div>
                  {/* Long data-dir paths have no break points; let them wrap instead of widening the page on phones. */}
                  <div style={{ fontSize: '12.5px', color: 'var(--ic-text-secondary)', overflowWrap: 'anywhere' }}>{doctorText(chk.summary)}</div>
                  {chk.fix && <div className="ic-hint ic-mono" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{translate('diagnostics.suggestedFix')}{doctorText(chk.fix)}</div>}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Team Skills Ledger (.agents/skills) */}
        <div className="ic-card">
          <div className="ic-card-head">
            <div className="ic-card-title">
              <Cpu size={16} style={{ color: 'var(--ic-accent)' }} />
              {translate('diagnostics.teamSkillsAgentsSkills')}
            </div>
            <span className="ic-badge">
              {translate('diagnostics.total2')} {skillLedger.total} {translate('diagnostics.skills')}
            </span>
          </div>
          {!diag?.teamSkills?.length ? (
            <div className="ic-hint">
              {translate('diagnostics.noProjectHasALocalRepository')} <code className="ic-md-inline-code">.agents/skills/&lt;name&gt;/SKILL.md</code> {translate('diagnostics.onTheDefaultBranchForAutomatic')}
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }} data-testid="skill-ledger">
              {skillLedger.total > 0 && (
                <label className="ic-kb-search ic-diag-skill-search">
                  <Search size={14} aria-hidden="true" />
                  <input
                    type="search"
                    value={skillQuery}
                    onChange={e => setSkillQuery(e.target.value)}
                    placeholder={translate('diagnostics.searchSkillNamesDescriptionsOrProjects')}
                    aria-label={translate('diagnostics.searchTeamSkills')}
                    data-testid="skill-ledger-search"
                    {...imeGuardProps()}
                  />
                </label>
              )}
              {skillLedger.notes.length > 0 && (
                <div className="ic-diag-skill-notes">
                  {skillLedger.notes.map(n => (
                    <span key={n.projectId} className={`ic-badge ${n.error ? 'warn' : ''}`} title={kernelText(n.error) || translate('diagnostics.noAgentsSkillsSkillMdOn')}>
                      {n.projectName} · {n.error ? translate('diagnostics.readFailed') : translate('diagnostics.noSkills')}
                    </span>
                  ))}
                </div>
              )}
              {skillLedger.total > 0 && (skillPaged.total === 0 ? (
                <div className="ic-hint">{translate('diagnostics.noMatchingSkills')}</div>
              ) : (
                <>
                  <table className="ic-table" data-testid="skill-ledger-table">
                    <thead>
                      <tr>
                        <th>{translate('diagnostics.skill')}</th>
                        <th>{translate('common.description')}</th>
                        <th>{translate('common.project')}</th>
                        <th>{translate('diagnostics.sourceCardCommit')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {skillPaged.items.map(({ key, projectName, branch, skill: sk }) => (
                        <tr key={key}>
                          <td className="ic-mono">{sk.name}</td>
                          <td>{sk.description || '—'}</td>
                          <td title={branch}>{projectName}</td>
                          <td className="ic-mono">
                            {sk.sourceCard ? `#${sk.sourceCard}` : '—'}
                            {sk.sourceCommit ? ` (${sk.sourceCommit.slice(0, 8)})` : ''}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <KbPager
                    paged={skillPaged}
                    onPage={setSkillPage}
                    onPageSize={n => { setSkillPageSize(normalizePageSize(n)); setSkillPage(1) }}
                    label={translate('diagnostics.items')}
                    testId="skill-ledger-pager"
                  />
                </>
              ))}
            </div>
          )}
        </div>

        {/* Wake Log */}
          <div className="ic-card">
            <div className="ic-card-title">{translate('diagnostics.recentWakeLog')}</div>
            {!diag?.recentWakes?.length ? (
              <div className="ic-hint">{translate('diagnostics.noAutomaticWakesYet')}</div>
            ) : (
              <table className="ic-table">
                <thead>
                  <tr>
                    <th>{translate('diagnostics.trigger')}</th>
                    <th>{translate('diagnostics.summary')}</th>
                    <th>{translate('diagnostics.timeBeijing')}</th>
                  </tr>
                </thead>
                <tbody>
                  {diag.recentWakes.slice(0, 10).map(w => (
                    <tr key={w.id}>
                      <td className="ic-mono">{w.trigger}</td>
                      <td>{kernelText(w.summary)}</td>
                      <td className="ic-mono">{formatShanghaiTime(w.createdAt, { includeSeconds: true })}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

        {/* #73: Chief reply length vs. the configured ceiling (soft limit) */}
        <div className="ic-card" data-testid="chief-reply-stats">
          <div className="ic-card-title">{translate('diagnostics.leadReplyLength')}</div>
          {!diag?.chiefReplies?.sampled ? (
            <div className="ic-hint">{translate('diagnostics.noLeadRepliesYet')}</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div className="ic-row">
                <span className="ic-badge">{translate('diagnostics.limit')}{diag.chiefReplies.threshold} {translate('chat.chars')}</span>
                <span className="ic-badge">{translate('diagnostics.last', { count: diag.chiefReplies.sampled })}</span>
                <span className={`ic-badge ${diag.chiefReplies.overLengthCount ? 'warn' : 'success'}`} data-testid="chief-reply-over-count">
                  {translate('diagnostics.overLimit')} {diag.chiefReplies.overLengthCount} {translate('diagnostics.times')}
                </span>
                <span className="ic-badge">{translate('diagnostics.documentReferences', { count: diag.chiefReplies.withDocRefs })}</span>
                <span className="ic-badge">{translate('diagnostics.longest')} {diag.chiefReplies.maxChars} {translate('chat.chars')}</span>
                <span className="ic-badge">{translate('diagnostics.average')} {diag.chiefReplies.avgChars} {translate('chat.chars')}</span>
              </div>
              <table className="ic-table">
                <thead>
                  <tr>
                    <th>{translate('diagnostics.timeBeijing')}</th>
                    <th>{translate('diagnostics.characters')}</th>
                    <th>{translate('common.status')}</th>
                  </tr>
                </thead>
                <tbody>
                  {diag.chiefReplies.recent.slice(0, 10).map(r => (
                    <tr key={r.id}>
                      <td className="ic-mono">{formatShanghaiTime(r.createdAt, { includeSeconds: true })}</td>
                      <td className="ic-mono">{r.charCount}</td>
                      <td>
                        {r.overLength
                          ? <span className="ic-badge warn">{translate('diagnostics.overLimitMax')} {r.replyLimit}{translate('punctuation.close')}</span>
                          : <span className="ic-badge success">{translate('diagnostics.withinLimit')}</span>}
                        {r.docRefs > 0 && <span className="ic-badge" style={{ marginLeft: '4px' }}>{translate('diagnostics.documents')} {r.docRefs}</span>}
                        {!r.measured && <span className="ic-hint" style={{ marginLeft: '4px' }}>{translate('diagnostics.olderEntriesCountBodyText')}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

    </div>
  )

  if (embedded) return body
  return <div className="ic-page-scroll">{body}</div>
}
