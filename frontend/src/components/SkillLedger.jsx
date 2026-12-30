import React, { useEffect, useState } from 'react'
import { ArrowRight, ChevronRight, Search } from 'lucide-react'
import { formatShanghaiTime, rpc } from '../lib/api.js'
import { t } from '../lib/i18n/index.js'
import { imeGuardProps } from '../lib/ime.js'
import { paginate } from '../lib/kb-governance.js'
import KbPager from './KbPager.jsx'
import { LoadFailed, LoadingState } from './LoadState.jsx'

function Coverage({ label, index }) {
  return <span className="ic-skill-coverage">
    <strong>{label} {index.listed.length}/{index.total}</strong>
    <span>{t('ledger.budget', { used: index.chars, budget: index.budget })}</span>
    {index.reason === 'max_chars' && <span className="ic-badge warn">{t('ledger.clipped', { count: index.omitted.length })}</span>}
  </span>
}

function Evidence({ sample }) {
  const stages = [
    ['eligible', t('ledger.eligible')], ['indexed', t('ledger.indexed')], ['read', t('ledger.read')],
    ['adopted', t('ledger.adopted')], ['verified', t('ledger.verified')],
  ]
  return <>
    <dl className="ic-skill-evidence" data-testid="skill-evidence">
      {stages.map(([key, label]) => {
        const { count, total, unknown } = sample[key]
        return <div key={key} data-stage={key}>
          <dt>{label}</dt>
          <dd><strong>{count ?? t('ledger.unknown')}</strong> / {total}</dd>
          <dd>{t('ledger.unknownCount', { count: unknown })}</dd>
        </div>
      })}
    </dl>
    <p className="ic-hint">{t('ledger.snapshot', { time: formatShanghaiTime(sample.sampledAt, { year: 'always', includeSeconds: true }) })}</p>
  </>
}

export function SkillHealth({ groups = [], onOpen }) {
  const teams = groups.filter(g => g.index?.total || g.scan?.error || g.scan?.missing?.length || g.scan?.unscanned)
  const link = id => <button type="button" className="ic-btn ghost sm" onClick={() => onOpen?.(id)} data-testid="open-skill-ledger">
    {t('ledger.open')} <ArrowRight size={14} />
  </button>
  if (!teams.length) return link(groups[0]?.projectId)
  return teams.map(g => <div className="ic-skill-health" key={g.projectId}>
    <div className="ic-skill-line">
      {g.index ? <Coverage label={`${g.projectName} · ${g.branch}`} index={g.index} />
        : <strong>{g.projectName} · {t('ledger.unknown')}</strong>}
      {link(g.projectId)}
    </div>
    {g.evidence && <Evidence sample={g.evidence} />}
    {g.scan?.unscanned > 0 && <span className="ic-hint">{t('ledger.scanLimit')}</span>}
    {(g.scan?.missing?.length > 0 || g.skills.some(s => s.parseFailed)) &&
      <span className="ic-hint">{t('ledger.issues', { invalid: g.skills.filter(s => s.parseFailed).length, missing: g.scan.missing.length })}</span>}
  </div>)
}

function SkillRow({ row, project, branch }) {
  const isGlobal = row.source === 'global'
  const source = isGlobal ? t('ledger.global') : row.source === 'worktree' ? t('ledger.worktree') : t('ledger.repository')
  const approved = !isGlobal || row.status === 'approved'
  const shadowed = row.shadowedBy?.length > 0
  const relations = [
    [t('ledger.aliases'), row.aliases], [t('ledger.replaces'), row.replaces], [t('ledger.replacedBy'), row.replacedBy],
    [t('ledger.shadowedBy'), row.shadowedBy],
  ]
  return <details className="ic-skill-row" data-testid="skill-row">
    <summary>
      <ChevronRight size={15} aria-hidden="true" />
      <span className="ic-skill-copy">
        <strong>{row.name}</strong>
        <span className="ic-muted">{source} · {row.directory}</span>
      </span>
      <span className="ic-skill-status">
        {row.parseFailed && <span className="ic-badge warn">{t('ledger.parseFailed')}</span>}
        {!approved && <span className="ic-badge warn">{row.modifiedSinceApproval ? t('ledger.modified') : t('ledger.unapproved')}</span>}
        {shadowed && <span className="ic-badge">{t('ledger.shadowed')}</span>}
        {row.shadows && <span className="ic-badge">{t('ledger.shadows')}</span>}
        {approved && !shadowed && <span className={`ic-badge ${row.indexed === false ? 'warn' : ''}`}>
          {row.indexed == null ? t('ledger.unknown') : row.indexed ? t('ledger.listed') : t('ledger.omitted')}
        </span>}
      </span>
    </summary>
    <div className="ic-skill-detail">
      {row.description && <p>{row.description}</p>}
      <dl>
        <dt>{t('ledger.location')}</dt>
        <dd>{isGlobal ? source : project} · {row.source === 'repository' && `${branch} · `}{row.directory}</dd>
        <dt>{t('ledger.sha')}</dt><dd>{isGlobal ? t('ledger.noGit') : row.sha || t('ledger.unknown')}</dd>
        <dt>{t('ledger.digest')}</dt><dd>{row.digest || t('ledger.unknown')}</dd>
        <dt>{t('ledger.origin')}</dt>
        <dd>{row.sourceCard ? `#${row.sourceCard}` : row.sourceTodoId || t('ledger.unknown')}{isGlobal && row.projectId && ` · ${row.projectId}`}</dd>
        {!isGlobal && <><dt>{t('ledger.introduced')}</dt><dd>{row.sourceSha || t('ledger.unknown')}</dd></>}
        {relations.map(([label, names]) => names?.length > 0 && <React.Fragment key={label}>
          <dt>{label}</dt><dd>{names.join(', ')}</dd>
        </React.Fragment>)}
      </dl>
    </div>
  </details>
}

function Inventory({ team, ledger, project }) {
  const [layer, setLayer] = useState('visible')
  const [query, setQuery] = useState('')
  const [omitted, setOmitted] = useState(false)
  const [page, setPage] = useState(1)
  const { index, evidence, localScan, globalScan, global, visible } = ledger
  const repository = (team?.skills || []).map(row => ({
    ...row, shadows: ledger.scope === 'default' && global.some(g => g.shadowedBy.includes(row.dir)),
  }))
  const layers = [
    ['repository', t('ledger.repository'), repository],
    ['global', t('ledger.global'), global],
    ['visible', t('ledger.visible'), visible],
  ]
  const term = query.trim().toLowerCase()
  const matches = row => [row.name, row.directory, row.description, row.sha, row.digest, row.sourceSha, ...row.aliases, ...row.replaces, ...row.replacedBy]
    .some(value => value?.toLowerCase().includes(term))
  const current = layers.find(([key]) => key === layer)[2]
  const rows = current.filter(row => {
    if (omitted && (row.indexed !== false || (row.source === 'global' && (row.status !== 'approved' || row.shadowedBy.length)))) return false
    return !term || matches(row)
  })
  const paged = paginate(rows, page)
  const partial = [team?.scan, localScan, globalScan].some(s => s?.unscanned)
  const absent = term && !partial && index && !team?.error && !team?.scan?.error &&
    ![...repository, ...global, ...visible].some(matches)
  const localLabel = ledger.scope === 'default' ? t('ledger.repository') : t('ledger.worktree')
  return <>
    {index && <section className="ic-skill-health" data-testid="ledger-health">
      <div className="ic-skill-line">
        {ledger.scope !== 'global' && <Coverage label={localLabel} index={index.local} />}
        <Coverage label={t('ledger.global')} index={index.global} />
      </div>
      <Evidence sample={evidence} />
      <p className="ic-hint">{t('ledger.denominators')}</p>
    </section>}
    {(!index || team?.error || team?.scan?.error) && <div role="alert" className="ic-hint">{t('ledger.incomplete')}</div>}
    {partial && <div className="ic-hint">{t('ledger.scanLimit')}</div>}
    <div className="ic-skill-line">
      <div className="ic-tab-group" role="group" aria-label={t('ledger.layers')}>
        {layers.map(([key, label, items]) => <button type="button" key={key} aria-pressed={layer === key}
          className={`ic-tab-btn ${layer === key ? 'active' : ''}`} data-testid={`skill-layer-${key}`}
          onClick={() => { setPage(1); setLayer(key) }}>
          {label} {key === 'visible' && !index ? '—' : items.length}
        </button>)}
      </div>
      <label className="ic-skill-filter">
        <input type="checkbox" checked={omitted} data-testid="skill-omitted-only"
          onChange={e => { setOmitted(e.target.checked); setPage(1) }} />
        {t('ledger.onlyOmitted')}
      </label>
    </div>
    {layer === 'repository' && ledger.scope !== 'default' && team?.index &&
      <Coverage label={t('ledger.branch', { branch: team.branch })} index={team.index} />}
    <label className="ic-kb-search">
      <Search size={14} aria-hidden="true" />
      <input type="search" value={query} onChange={e => { setQuery(e.target.value); setPage(1) }}
        placeholder={t('ledger.search')} aria-label={t('ledger.search')} data-testid="skill-query" {...imeGuardProps()} />
    </label>
    {[[t('ledger.repository'), team?.scan], [t('ledger.global'), globalScan],
      [t('ledger.worktree'), ledger.scope !== 'default' && localScan]].map(([label, scan]) =>
      scan?.missing?.length > 0 && <div key={label} className="ic-hint">{label} · {t('ledger.missing', { names: scan.missing.join(', ') })}</div>)}
    <div className="ic-skill-list">
      {paged.items.map(row => <SkillRow key={`${row.source}/${row.dir}`} row={row} project={project} branch={team?.branch} />)}
      {!paged.total && <div className="ic-inline-empty" role="status">{absent ? t('ledger.absent', { name: query.trim() })
        : !index && layer === 'visible' ? t('ledger.unknown') : t('ledger.noMatch')}</div>}
    </div>
    <KbPager paged={paged} onPage={setPage} label={t('ledger.items')} testId="skills-pager" />
  </>
}

export default function SkillLedger({ projects, initialProjectId, revision }) {
  const [selected, setSelected] = useState(initialProjectId)
  const project = projects.find(p => p.id === selected) || projects[0]
  const projectId = project?.id || ''
  const [todoId, setTodoId] = useState('')
  const [retry, setRetry] = useState(0)
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setError('')
    rpc('list-team-skills', { projectId, todoId, includeLedger: true }, { signal }).then(data => {
      if (signal.aborted) return
      if (!data.ledger) setError(t('ledger.incomplete'))
      else setResult({ ...data, projectId, revision, retry })
    }, err => { if (!signal.aborted) setError(err.message) })
    return () => controller.abort()
  }, [projectId, todoId, revision, retry])
  const team = projectId && result?.teamSkills[0]
  const options = result?.projectId === projectId ? result.ledger : null
  const ledger = options?.todoId === todoId && result.revision === revision && result.retry === retry ? options : null
  return <div className="ic-skill-ledger" data-testid="kb-skill-ledger">
    <div className="ic-skill-scope">
      {projects.length > 0 && <select className="ic-select" value={projectId} aria-label={t('ledger.project')}
        onChange={e => { setSelected(e.target.value); setTodoId('') }}>
        {projects.map(p => <option key={p.id} value={p.id}>{p.displayName || p.name}</option>)}
      </select>}
      <select className="ic-select" value={todoId} onChange={e => setTodoId(e.target.value)}
        aria-label={t('ledger.sample')} data-testid="skill-card">
        <option value="">{options?.scope === 'global' || !project ? t('ledger.global') : project.mode === 'workspace'
          ? t('ledger.worktree') : t('ledger.branch', { branch: project.defaultBranch })}</option>
        {options?.cards.map(c => <option key={c.id} value={c.id}>#{c.number} · {c.title}</option>)}
      </select>
    </div>
    {ledger?.moreCards && <div className="ic-hint">{t('ledger.recent')}</div>}
    {error ? <LoadFailed title={t('ledger.failed')} error={error} onRetry={() => setRetry(n => n + 1)} />
      : ledger ? <Inventory ledger={ledger} team={team} project={project && `${project.displayName || project.name} (${project.id})`} />
        : <LoadingState testId="skills-loading" />}
  </div>
}
