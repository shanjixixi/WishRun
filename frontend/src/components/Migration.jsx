import React, { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArchiveRestore, ArrowDownToLine, ArrowUpFromLine, History, LockKeyhole, X } from 'lucide-react'
import { t } from '../lib/i18n/index.js'
import { AUTH_MODE_OPTIONS } from '../lib/api.js'
import useHoldPage from './useHoldPage.js'
import BusyButton from './BusyButton.jsx'

const tr = (key,args) => t('migration.'+key,args)
const tabs = { export:ArrowDownToLine, import:ArrowUpFromLine, manage:History }
const errors = {
  local:'Local', authorize:'Auth', expired:'Auth', rate:'Rate', busy:'Busy', conflict:'Changed',
  changed:'Changed', version:'Version', path:'Path', branch:'Path', missing:'Missing', credential:'Map',
  mapping:'Map', held:'Map', limit:'Limit', space:'Limit', password:'Password',
}

async function request(action,body={},grant='') {
  const upload = action==='upload'
  const response = await fetch('/api/migrations/'+action,{
    method:'POST', cache:'no-store',
    headers:{'X-WishRun-Migration':'1','X-WishRun-Grant':grant,'Content-Type':upload?'application/octet-stream':'application/json'},
    body:upload ? body : JSON.stringify(body),
  })
  if (response.ok && action==='download') return response.blob()
  const value = await response.json()
  if (!value.ok) throw value
  return value
}

function Field({label,value,set,type='text',...rest}) {
  return <label className="ic-mig-field">{tr(label)}
    <input type={type} value={value} onChange={e=>set(e.target.value)} autoComplete={type==='password'?'new-password':'off'} {...rest}/>
  </label>
}
function Check({label,value,set}) {
  return <label className="ic-mig-check"><input type="checkbox" checked={value} onChange={e=>set(e.target.checked)}/>{label}</label>
}
function Route({config:c}) {
  return <div className="ic-mig-route">
    <strong>{c.index+1} · {[c.harness,c.model,c.provider,c.profile,c.authMode,c.sandbox,c.effort,c.speedMode].filter(Boolean).join(' / ')}</strong>
    <span>{c.issues.length ? c.issues.map(i=>tr(i)).join(' · ') : tr('ready')}</span>
  </div>
}

function Mapping({report:r,finish,busy,login}) {
  const [paths,updatePaths] = useState(r.prefixes.map(from=>({from,to:''})))
  const [routes,updateRoutes] = useState({})
  const [replace,ack] = useState(false)
  const [strictAccepted,ackStrict] = useState(false)
  const [username,setName] = useState('')
  const [newPassword,setPassword] = useState('')
  const createLogin = !r.login && !login
  const strict = r.scope==='strict'
  return <>
    <div className="ic-mig-note">{tr(r.scope)} · {tr('summary',{...r,...r.counts})}</div>
    <div><h3>{tr('mapping')}</h3><p>{tr('mapHelp')}</p></div>
    {r.agents.map(a=><details key={a.id}>
      <summary>{a.name} · {a.configs.length} · {tr(a.configs.some(c=>c.state==='held') ? 'held' : a.configs.some(c=>c.state==='credentials') ? 'credentials' : 'ready')}</summary>
      {a.configs.map(c=>{
        const key = a.id+':'+c.index
        const selected = routes[key]
        const put = patch=>updateRoutes({...routes,[key]:patch ? {...selected,...patch}:undefined})
        return <div key={key} className="ic-mig-block">
          <Route config={c}/>
          {c.suggestion && <small>{tr('suggest',{name:c.suggestion})}</small>}
          <select aria-label={a.name+' '+(c.index+1)} value={selected?.harness || ''} onChange={e=>{
            put(e.target.value ? {agentId:a.id,index:c.index,harness:e.target.value,model:c.model,profile:c.profile,provider:c.provider,authMode:c.authMode,baseUrl:''}:null)
          }}>
            <option value="">{tr('keep')}</option>
            {r.choices.map(o=><option key={o.id} value={o.id}>{o.id}</option>)}
          </select>
          {selected && <div className="ic-mig-grid">
            <Field label="modelLabel" value={selected.model} set={model=>put({model})} list={key}/>
            <datalist id={key}>{r.choices.find(o=>o.id===selected.harness)?.models.map(m=><option value={m} key={m}/>)}</datalist>
            <Field label="profileLabel" value={selected.profile} set={profile=>put({profile})}/>
            <Field label="provider" value={selected.provider} set={provider=>put({provider})}/>
            <Field label="gateway" value={selected.baseUrl} set={baseUrl=>put({baseUrl})}/>
            <label className="ic-mig-field">{tr('authMode')}<select value={selected.authMode} onChange={e=>put({authMode:e.target.value})}>
              {AUTH_MODE_OPTIONS.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}
            </select></label>
          </div>}
        </div>
      })}
    </details>)}
    <div><h3>{tr('paths')}</h3><p>{tr('pathsHelp')}</p>
      {r.projects.map(p=><p key={p.id}>{p.name} · {p.source || tr('repo')}</p>)}</div>
    {paths.map((p,i)=><div className="ic-mig-grid" key={i}>{['from','to'].map(k=>
      <Field key={k} label={k} value={p[k]} set={value=>updatePaths(paths.map((row,j)=>i===j?{...row,[k]:value}:row))}/>
    )}</div>)}
    <button type="button" className="ic-btn sm" onClick={()=>updatePaths([...paths,{from:'',to:''}])}>{tr('add')}</button>
    {createLogin ? <div className="ic-mig-grid">
      <Field label="username" value={username} set={setName}/>
      <Field label="newPassword" value={newPassword} set={setPassword} type="password"/>
    </div> : <p>{tr(r.login?'sourceLogin':'targetLogin')}</p>}
    {strict && <Check label={tr('strictAck')} value={strictAccepted} set={ackStrict}/>}
    <Check label={tr('ack',r)} value={replace} set={ack}/>
    <BusyButton className="primary" busy={busy} disabled={!replace || strict && !strictAccepted || createLogin && (!username.trim() || newPassword.length<8)}
      label={tr('confirm')} busyLabel={tr('working')} onClick={()=>finish({username,newPassword,strictAccepted,replace,paths:paths.filter(p=>p.to),routes:Object.values(routes).filter(Boolean)})}/>
  </>
}

function Review({data,busy,act}) {
  const [picked,set] = useState('')
  const s = data.safety
  const item = (kind,id,label,detail,approved=false)=>{
    const key = kind+':'+id
    return <div key={key} className="ic-mig-block">
      <strong>{label}</strong>{detail}
      {approved ? <small>{tr('approved')}</small> : <>
        <Check label={tr(kind==='rollback'?'rollbackAck':kind==='discard'?'discardAck':'releaseAck')} value={key===picked} set={on=>set(on?key:'')}/>
        <BusyButton className="sm" busy={busy && picked===key} label={tr(kind)} disabled={picked!==key}
          onClick={()=>act(kind,id,()=>set(''))}/>
      </>}
    </div>
  }
  return <>
    {data.last && <div className="ic-mig-note">{tr(data.last.result)}</div>}
    {!s ? <p>{tr('none')}</p> : <>
      <p>{tr('review')}</p>
      {s.agents.map(a=>item('agent',a.id,a.name,<>
        {a.configs.map(c=><Route key={c.index} config={c}/>)}
        <details><summary>{tr('original')}</summary>{a.original?.map(c=><Route key={c.index} config={c}/>)}</details>
      </>,a.approved))}
      {s.tasks.map(task=>item('task',task.id,task.name,<p>{task.needsRepo?tr('repo'):task.branch}</p>))}
      {s.timers.map(timer=>item('timer',timer.id,timer.name,<p>{timer.timezone} · {new Date(timer.next).toLocaleString()}</p>))}
      {s.parked?.length>0 && <>
        <h3>{tr('parked')}</h3><p>{tr('parkedHelp')}</p>
        {s.parked.map(entry=><details key={entry.id}>
          <summary>{tr(entry.kind)} · {entry.name}</summary>
          <p>{entry.text}</p>
          {entry.canRestore && item('requeue',entry.id,tr('requeue'))}
          {item('discard',entry.id,tr('discard'))}
        </details>)}
      </>}
      {!s.connections && item('connections','',tr('connections'))}
      {s.paused && item('automatic','',tr('automatic'))}
    </>}
    {data.points.map(id=>item('rollback',id,tr('point'),<code>{id}</code>))}
  </>
}

function Wizard({initial,onClose}) {
  const ref = useRef()
  const [tab,select] = useState(initial)
  const [access,setAccess] = useState('')
  const [status,setStatus] = useState({})
  const [grant,setGrant] = useState('')
  const [busy,setBusy] = useState(false)
  const [scope,setScope] = useState('full')
  const [cloudflare,setCloudflare] = useState(false)
  const [password,setPassword] = useState('')
  const [repeat,setRepeat] = useState('')
  const [file,setFile] = useState(null)
  const [message,notify] = useState('')
  const [error,fail] = useState('')
  const [review,setReview] = useState(null)
  const [missing,showMissing] = useState([])
  const [allowMissing,accept] = useState(false)
  const [job,stage] = useState('')
  const [report,preflight] = useState(null)
  const pending = status.scheduled
  // Keep passwords and path edits solely in memory across a pending web build.
  useHoldPage('migration',Boolean(!pending && (busy || report || password || repeat || file || access)),'[data-testid=migration-dialog]')
  const close = () => { if (!busy && !report) onClose() }
  useEffect(()=>{
    const dialog = ref.current
    dialog.showModal()
    request('status').then(s=>{setStatus(s); if (s.imported && initial==='export') select('manage')})
      .catch(()=>fail(tr('errLocal')))
    return ()=>dialog.close()
  },[])
  const run = async fn=>{
    if (busy) return
    fail(''); notify(''); setBusy(true)
    try { await fn() } catch (e) {
      if (e.reason==='expired') setGrant('')
      if (e.missing) showMissing(e.missing)
      fail(tr('err'+(errors[e.reason]||'Invalid')))
    } finally { setBusy(false) }
  }
  const authorize = async ()=>{
    if (grant) return grant
    const s = await request('authorize',{password:access})
    setAccess(''); setGrant(s.grant); setStatus(s); stage(s.job || '')
    return s.grant
  }
  const proceed = ()=>run(async()=>{
    if (tab==='export' && (password!==repeat || password.length<10)) throw {reason:'password'}
    const g = await authorize()
    if (pending) {
      const data = await request('report',{},g)
      setStatus(await request('cancel',{job:data.job},g))
      stage('')
    } else if (tab==='export') {
      const published = await request('export',{password,scope,cloudflare,allowMissing},g)
      const blob = await request('download',{job:published.job},g)
      const link = document.createElement('a')
      link.href = URL.createObjectURL(blob)
      link.download = 'infinite-code-'+new Date().toISOString().slice(0,10)+'.wrbackup'
      link.click()
      setTimeout(()=>URL.revokeObjectURL(link.href),60000)
      setPassword(''); setRepeat(''); notify(tr('downloaded',published))
    } else if (tab==='import') {
      const upload = await request('upload',file,g)
      stage(upload.job)
      const result = await request('preflight',{job:upload.job,password},g)
      preflight(result.report); setPassword(''); ref.current.scrollTop=0
    } else setReview(await request('report',{},g))
  })
  const finish = body=>run(async()=>{
    setStatus(await request('confirm',{...body,job},await authorize()))
    preflight(null)
  })
  const act = (kind,id,done)=>run(async()=>{
    if (kind==='rollback') {
      const result = await request('rollback',{point:id,confirm:true},await authorize())
      stage(result.job); setStatus(result)
    } else {
      const result = await request('release',{job:review.safety.id,kind,id,verified:true,confirm:true},await authorize())
      setReview({...review,safety:result.safety})
    }
    done()
  })
  const cancel = ()=>run(async()=>{
    setStatus(await request('cancel',{job},await authorize()))
    stage('');preflight(null);setReview(null)
  })
  const auth = !grant && <div className="ic-mig-block">
    <strong><LockKeyhole size={14}/> {tr('auth')}</strong>
    {status.login===false && <><p>{tr('cliHint')}</p><code>node scripts/restore-migration.mjs --authorize --data-dir &lt;data-dir&gt;</code></>}
    <Field label={status.login===false?'authCode':'authLogin'} type="password" value={access} set={setAccess} maxLength={256}/>
  </div>
  return createPortal(<dialog className="ic-mig" data-testid="migration-dialog" aria-labelledby="ic-mig-title" ref={ref}
    onCancel={e=>{e.preventDefault();close()}} onKeyDown={e=>e.stopPropagation()}>
    <header><ArchiveRestore size={20}/><h2 id="ic-mig-title">{tr('title')}</h2>
      <button type="button" className="ic-btn ghost sm" disabled={busy || !!report} data-testid="migration-close" onClick={close} aria-label={tr('close')}><X size={16}/></button>
    </header>
    <div className="ic-mig-body">
      {pending ? <>
        <h3>{tr('restart')}</h3><p>{tr('steps')}</p><p>{tr('after')}</p>
        <button type="button" className="ic-btn primary" onClick={()=>location.reload()}>{tr('refresh')}</button>
        {auth}<BusyButton label={tr('cancel')} busy={busy} onClick={proceed}/>
      </> : report ? <>
        {auth}<Mapping report={report} busy={busy} login={status.login} finish={finish}/>
        <BusyButton data-testid="migration-cancel" busy={busy} label={tr('cancel')} onClick={cancel}/>
      </> : <>
        <nav>{Object.entries(tabs).map(([name,Icon])=><button type="button" key={name} data-testid={'migration-'+name} disabled={busy}
          aria-pressed={tab===name} onClick={()=>{select(name); fail(''); notify(''); setPassword('');setRepeat('');setReview(null)}}>
          <Icon size={15}/>{tr(name)}</button>)}</nav>
        {tab==='export' && <>
          <div className="ic-mig-options">{['full','redacted','strict'].map(s=><label key={s}>
            <input name="migration-scope" type="radio" checked={scope===s} onChange={()=>{setScope(s); setCloudflare(false);showMissing([]);accept(false)}}/>
            <span>{tr(s)}{scope===s && <small>{tr(s+'Help')}</small>}</span>
          </label>)}</div>
          {scope==='full' && <Check label={tr('cloudflare')} value={cloudflare} set={setCloudflare}/>}
          <p>{tr('note')}</p>
          {!!missing.length && <><details><summary>{tr('errMissing')} ({missing.length})</summary>{missing.map(p=><p key={p}>{p}</p>)}</details>
            <Check label={tr('missingAck')} value={allowMissing} set={accept}/></>}
        </>}
        {tab==='import' && <>
          <div><h3>{tr('importTitle')}</h3><p>{tr('importHelp')}</p></div>
          <label className="ic-mig-field">{tr('file')}<input data-testid="migration-file" type="file" accept=".wrbackup" onChange={e=>setFile(e.target.files[0])}/></label>
        </>}
        {tab!=='manage' && <div className="ic-mig-grid">
          <Field type="password" label="pass" value={password} set={setPassword} placeholder={tr('passHint')} maxLength={256}/>
          {tab==='export' && <Field type="password" label="repeat" value={repeat} set={setRepeat} maxLength={256}/>}
        </div>}
        {auth}
        {tab==='manage' && review ? <Review data={review} busy={busy} act={act}/> :
          <BusyButton data-testid="migration-submit" className="primary" label={tr(tab==='manage'?'inspect':tab==='export'?'exportGo':'check')}
            busy={busy} busyLabel={tr('working')} disabled={(!grant && !access) || tab==='import' && (!file || !password)} onClick={proceed}/>}
        {job && <BusyButton label={tr('cancel')} busy={busy} onClick={cancel}/>}
      </>}
      {message && <p role="status">{message}</p>}
    </div>
    {error && <p className="ic-mig-error" role="alert">{error}</p>}
  </dialog>,document.body)
}

export default function Migration({first=false}) {
  const [open,set] = useState(false)
  return <>
    <button type="button" className="ic-btn sm" data-testid={first?'migration-start':'migration-open'} onClick={()=>set(true)}>
      <ArchiveRestore size={14}/>{tr(first?'start':'open')}
    </button>
    {open && <Wizard initial={first?'import':'export'} onClose={()=>set(false)}/>}
  </>
}
