import { DatabaseSync } from 'node:sqlite'
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { iterateRows } from '../../shared/sqlite-rows.mjs'
import { generateAuthSecret, parsePasswordHash } from '../../auth.mjs'
import { computeNextRunAt } from '../schedule-engine.mjs'
import { check, digest } from './archive.mjs'
import { applyMapping, agentReport, checkBranch, localEnvironment } from './mapping.mjs'

export const STATE = 'migration:v1'
const stash = 'migration:held:'
const isolated = ['todo_queue','topic_queue','todo_watches','external_waits','config_cooldowns','quota_pauses','work_journal_pending','remote_access']
const selected = {
  todos:'id,phase,worktree_path,session_id,review_session_id,active_config_id,review_active_config_id,model_state_json,review_model_state_json,deliverable_json,question_json,build_intent_json',
  topics:'id,session_id,executor_sessions_json,active_config_id,model_state_json,running,waiting_json,autopilot,queue_paused',
  schedules:'*',settings:'notifications_json,allowed_hosts', quota_providers:'id,credential_path,base_url,enabled',
}
const store = (db,key,v) => db.prepare('INSERT OR REPLACE INTO kv_state(key,value_json,updated_at) VALUES(?,?,?)').run(key, JSON.stringify(v), Date.now())
export function prepareCandidate({ dir, info, input, env, dataDir, auth, id }) {
  const db = new DatabaseSync(join(dir,'infinite-code.sqlite'))
  const kernel = new DatabaseSync(join(dir,'kernel.sqlite'))
  try {
    db.exec('BEGIN IMMEDIATE')
    kernel.exec('BEGIN IMMEDIATE')
    const settings = db.prepare('SELECT * FROM settings').get()
    const useSource = info.scope === 'full' && settings.auth_enabled && parsePasswordHash(settings.auth_password_hash)
    const login = useSource ? { username:settings.auth_username, passwordHash:settings.auth_password_hash, sessionDays:settings.auth_session_days } : auth
    check(login?.username && parsePasswordHash(login.passwordHash) && login.sessionDays >= 1 && login.sessionDays <= 365, 'login')
    // Keep historical records (including outstanding results) out of all
    // operational queries. A new import never inherits an earlier unlock.
    const parked = []
    const keep = (table, row) => {
      const item = table + ':' + seq++
      store(db, stash + id + ':' + item,row)
      if (['topic_queue','todo_queue','todo_watches','wake_log','external_waits'].includes(table)) parked.push(item)
    }
    let seq = 0
    const oldKv = db.prepare("SELECT * FROM kv_state WHERE key NOT LIKE 'migration:held:%' AND key <> 'topic_number_counter'").all()
    for (const item of oldKv) {
      db.prepare('DELETE FROM kv_state WHERE key=?').run(item.key)
      keep('kv',item)
    }
    for (const r of iterateRows(db.prepare("SELECT * FROM wake_log WHERE status IN ('pending','delivered')"))) keep('wake_log',r)
    for (const name of isolated) {
      const order = name==='topic_queue' ? ' ORDER BY topic_id,position,created_at' : name==='todo_queue' ? ' ORDER BY priority DESC,created_at' : ''
      for (const r of iterateRows(db.prepare('SELECT * FROM ' + name + order))) keep(name,r)
      db.exec('DELETE FROM ' + name)
    }
    for (const [name,fields] of Object.entries(selected)) {
      for (const row of iterateRows(db.prepare('SELECT ' + fields + ' FROM ' + name))) keep(name,row)
    }
    for (const row of iterateRows(kernel.prepare('SELECT * FROM settlement_outbox WHERE applied_at IS NULL'))) keep('settlement',row)
    for (const row of iterateRows(kernel.prepare('SELECT id,cwd,model_config_json,model_state_json FROM sessions'))) keep('session',row)
    kernel.exec("DELETE FROM settlement_outbox WHERE applied_at IS NULL; UPDATE sessions SET cwd='',model_config_json=NULL,model_state_json=NULL,pending_acp_stop=NULL,inflight_acp_prompt=NULL; UPDATE runs SET status='stopped',stop_intent=1 WHERE status IN ('running','queued')")
    const { before,projects,original,rules } = applyMapping(db,input,info.paths,env,dataDir)
    for (const row of before) store(db,stash + id + ':agent:' + row.id,row)
    for (const row of projects) keep('project',row)
    // Preserve a negative catalog match across the first restart. The old target's
    // catalog cache is machine state and will not be installed with this generation.
    const blockedModels = []
    for (const row of iterateRows(db.prepare('SELECT * FROM agents'))) {
      for (const c of agentReport(row,env).configs) {
        if (c.issues.includes('model')) blockedModels.push([row.id,c.harness,c.model])
      }
    }
    const state = {
      id, version:1, parked, blockedModels, images:info.images, sourceRoot:original, rules, at:Date.now(),
      agents:before.map(a=>a.id), allowed:[], projects:projects.filter(p=>!p.system_key).map(p=>p.id),
      tasks:db.prepare("SELECT id FROM todos WHERE phase NOT IN ('done','closed')").all().map(r=>r.id),
      timers:db.prepare('SELECT id FROM schedules WHERE enabled=1').all().map(r=>r.id),
      paused:true, released:[], connections:false, cloudflare:info.cloudflare,
    }
    // No historical waiting/merge or UI approval is executable on this host.
    db.exec("UPDATE cards SET status='resolved' WHERE status IN ('open','put_aside'); DELETE FROM memory_tokens")
    db.exec("UPDATE topics SET session_id='',executor_sessions_json='{}',running=0,active_run_id='',instructions_key='',active_work_key='',autopilot=0,queue_paused=0,waiting_json=NULL,active_config_id='',model_state_json=NULL,known_memory_json='',known_documents_json=''")
    db.exec("UPDATE todos SET session_id='',review_session_id='',worktree_path='',build_intent_json=NULL,question_json=NULL,model_state_json=NULL,review_model_state_json=NULL,active_config_id='',review_active_config_id='',deploy_approved_at=0,ui_confirmed_at=0,ui_confirmed_sha='',unreviewed_merge_ask_sha='',quota_blocked_at=0,lane_entered_at=0,deliverable_json=json_remove(coalesce(nullif(deliverable_json,''),'{}'),'$.workspaceDir')")
    db.exec("UPDATE todos SET phase=CASE WHEN phase IN ('reviewing','merging','review') THEN 'review' ELSE 'todo' END,progress='从另一台机器迁入，请确认仓库与环境后继续',test_gate_json=NULL WHERE phase NOT IN ('done','closed')")
    db.exec("UPDATE schedules SET enabled=0,next_run_at=0,retry_at=0,check_at=0; UPDATE wake_log SET status='held' WHERE status IN ('pending','delivered'); UPDATE quota_providers SET enabled=0,credential_path='',status_json='{}',last_checked_at=0")
    // Keep channel credentials usable in their original channel. Never reuse
    // the source board URL or enable outbound traffic during first startup.
    const channels = JSON.parse(settings.notifications_json || '{}') || {}
    const notifications = { ...channels, boardOrigin:'', feishu:{...channels.feishu,enabled:false}, serverchan:{...channels.serverchan,enabled:false} }
    db.prepare("UPDATE settings SET allowed_hosts='',auth_enabled=1,auth_username=?,auth_password_hash=?,auth_session_days=?,auth_secret=?,notifications_json=?,update_check_enabled=0,topic_auto_archive=0,quota_auto_resume=0,quota_auto_refresh_min=0,new_topic_autopilot_default=0")
      .run(login.username,login.passwordHash,login.sessionDays,generateAuthSecret(),JSON.stringify(notifications))
    store(db,STATE,state)
    kernel.exec('COMMIT')
    db.exec('COMMIT')
    for (const d of [db,kernel]) {
      check(!d.prepare('PRAGMA foreign_key_check').get())
      check(d.prepare('PRAGMA quick_check(1)').get().quick_check === 'ok')
    }
  } finally { db.close(); kernel.close() }
}

const active = new WeakMap()
export function migrationState(db) {
  if (!db || typeof db.getKv !== 'function') return null
  if (!active.has(db)) {
    const saved = db.getKv(STATE,null)
    if (saved || db.db?.prepare?.('SELECT 1 FROM kv_state WHERE key=?')?.get(STATE)) {
      check(saved?.version === 1 && /^[a-f0-9-]{36}$/.test(saved.id) && Array.isArray(saved.agents) && Array.isArray(saved.allowed), 'recovery')
    }
    active.set(db,saved)
  }
  return active.get(db)
}

const configFields = c => [c.harness,c.model,c.provider,c.profile,c.authMode,c.baseUrl,c.sandbox,c.effort,c.speedMode,!!c.customModel].map(v => v || '')
const signature = a => digest(JSON.stringify([a.role,a.approvalPolicy,a.modelConfigs.map(configFields)]))
const unavailable = () => { throw Object.assign(new Error('迁移后已暂停，请在设置的备份与迁移中核对环境并恢复。'), {status:409}) }
// Only set-topic-model can attest to a new selection. The importer parks old
// KV entries. A modelState patch or a caller choosing a catalog: prefix cannot.
const catalogKey = (state,topicId) => 'migration:catalog:' + state.id + ':' + topicId
const catalogHash = (agent,config) => digest(JSON.stringify([agent.id,config]))
export function recordCatalogChoice(db, topicId, agent, config) {
  const key = catalogKey(migrationState(db),topicId)
  if (config) db.setKv(key,catalogHash(agent,config))
  else db.deleteKv(key)
}

export function assertAgent(db, agent, config, catalogTopic = '') {
  const state = migrationState(db)
  if (!state) return
  if (!agent) unavailable()
  if (!state.agents.includes(agent.id)) return
  if (!state.allowed.some(a=>a.id === agent.id && a.hash === signature(agent))) unavailable()
  if (catalogTopic) {
    if (!config?.id?.startsWith('catalog:') || config.baseUrl ||
        db.getKv(catalogKey(state,catalogTopic)) !== catalogHash(agent,config)) unavailable()
    return
  }
  if (config && !agent.modelConfigs.some(c=>JSON.stringify(configFields(c)) === JSON.stringify(configFields(config)))) unavailable()
}

// Called only for a signed-in user's settings edit. Never mint an approval, or
// refresh a stale one. Publish the cached state only after both writes commit.
export function saveReleasedAgent(db, input) {
  const state = migrationState(db)
  const agent = state?.paused === false && input.id && db.getAgent(input.id)
  if (!agent || !state.agents.includes(agent.id)) return db.saveAgent(input)
  const index = state.allowed.findIndex(a=>a.id === agent.id && a.hash === signature(agent))
  if (index < 0) return db.saveAgent(input)
  const next = structuredClone(state)
  const saved = db.withTransaction('migration_agent_edit',()=>{
    const updated = db.saveAgent(input)
    next.allowed[index].hash = signature(updated)
    db.setKv(STATE,next)
    return updated
  })
  active.set(db,next)
  return saved
}
export function assertTask(db, todo) {
  const state = migrationState(db)
  if (!state || !todo) return
  if (state.tasks.includes(todo.id) || state.projects.includes(todo.projectId) && !db.getProject(todo.projectId)?.repoPath) unavailable()
}

function currentReport(row,env,state) {
  const report = agentReport(row,env)
  for (const c of report.configs) {
    if (c.issues.includes('unknown') && state.blockedModels?.some(([id,h,m])=>id===row.id && h===c.harness && m===c.model)) {
      c.issues.push('model')
      c.state = 'held'
    }
  }
  return report
}

// Old approvals, wake IDs, sessions and launch options never re-enter a queue.
// Only a user-authored instruction can be put back, with a fresh local identity.
function parkedItem(db,state,id) {
  const kind = id.split(':')[0]
  const row = db.getKv(stash + state.id + ':' + id)
  const todo = row.todo_id && db.getTodo(row.todo_id)
  const topic = row.topic_id && db.getTopic(row.topic_id)
  const item = {id,kind,name:todo?.title || topic?.title || kind, text:row.summary || row.reason || ''}
  if (kind==='topic_queue') {
    const meta = JSON.parse(row.meta_json||'{}')
    item.text = row.text
    item.canRestore = !!(topic && !meta.automatedWake && !meta.trigger && !meta.scheduleId && !meta.attachments?.length && row.text)
  } else if (kind==='todo_queue') {
    const resume = JSON.parse(row.resume_json||'{}') || {}
    item.text = [resume.prompt,...(resume.followUps||[]),...JSON.parse(row.start_notes_json||'[]')].filter(Boolean).join('\n')
    item.canRestore = !!(todo && row.status==='queued' && !row.resume_json)
  } else if (kind==='todo_watches') item.canRestore=!!(todo && topic)
  return {item,row,topic,todo}
}

// #578 A card can name an agent that is gone, such as one of a removed account. The owner of its project takes over.
const agentFor = (db,todo,project) => db.getAgent(todo.agentId) || db.getAgent(project.ownerAgentId)

function requeue(db,state,id) {
  const {item,row,topic,todo} = parkedItem(db,state,id)
  check(item.canRestore,'held')
  if (item.kind==='topic_queue') {
    const old = JSON.parse(row.meta_json||'{}')
    const agentId = old.role==='executor' ? old.agentId : ''
    check(!topic.running && !topic.archived && topic.executorAgentId===agentId,'held')
    const recipient = db.getAgent(agentId || topic.chiefAgentId || db.getSettings().chiefAgentId)
    assertAgent(db,recipient)
    const meta = agentId ? {role:'executor',agentId,agentName:recipient.name} : {}
    db.enqueueTopicMessage(topic.id,row.text,{...meta,deferredChatLog:true})
    db.updateTopic(topic.id,{queuePaused:true})
    return
  }
  assertTask(db,todo)
  if (item.kind==='todo_watches') {
    assertAgent(db,db.getAgent(topic.chiefAgentId || db.getSettings().chiefAgentId))
    db.setTodoWatch({todoId:todo.id,topicId:topic.id,reason:row.reason})
    return
  }
  const project = db.getProject(todo.projectId)
  check(todo.phase==='todo' && !db.getTodoQueueItem(todo.id) && project?.repoPath,'held')
  if (project.mode!=='workspace') checkBranch(project.repoPath,todo)
  const agent = agentFor(db,todo,project)
  assertAgent(db,agent)
  check(!row.config_id || agent.modelConfigs.some(c=>c.id===row.config_id),'mapping')
  db.enqueueTodoBuild({todoId:todo.id,projectId:project.id,priority:row.priority,configId:row.config_id,
    withPlan:!!row.with_plan,fresh:true,startNotes:JSON.parse(row.start_notes_json||'[]')})
  db.updateTodo(todo.id,{phase:'queued'})
}

export function safetyReport(db,env) {
  const s = migrationState(db)
  if (!s) return null
  const agents = []
  for (const id of s.agents) {
    const row = db.db.prepare('SELECT * FROM agents WHERE id=?').get(id)
    if (!row) continue
    const original = db.getKv(stash + s.id + ':agent:' + id)
    const approved = s.allowed.some(a=>a.id === id && a.hash === signature(db.getAgent(id)))
    agents.push({ ...currentReport(row,env,s), approved, original:original && agentReport(original,env).configs })
  }
  return { id:s.id, at:s.at, agents, connections:s.connections, paused:s.paused, cloudflare:s.cloudflare,
    parked:(s.parked||[]).map(id=>parkedItem(db,s,id).item),
    tasks:s.tasks.map(id=>db.getTodo(id)).filter(Boolean).map(t=>({id:t.id,name:t.title,branch:t.branchName,needsRepo:!db.getProject(t.projectId)?.repoPath})),
    timers:s.timers.map(id=>db.getSchedule(id)).filter(Boolean).map(t=>({id:t.id,name:t.note || t.id,frequency:t.frequency,timezone:t.timezone,next:computeNextRunAt({...t,enabled:true})})),
  }
}

export function releaseItem(db, action, env = localEnvironment()) {
  const state = migrationState(db)
  check(state && action.job === state.id && action.confirm === true, 'conflict')
  const next = structuredClone(state)
  const {kind,id} = action
  const projectFor = t => {
    const project = db.getProject(t.projectId)
    check(project?.repoPath && existsSync(project.repoPath),'path')
    if (project.mode !== 'workspace') checkBranch(realpathSync(project.repoPath),t)
    return project
  }
  db.withTransaction('migration_release', () => {
    if (kind === 'agent') {
      check(state.agents.includes(id))
      const row = db.db.prepare('SELECT * FROM agents WHERE id=?').get(id)
      const report = currentReport(row,env,state)
      for (const c of report.configs) {
        check(!c.issues.some(i=>['cli','profile','unsafe','model'].includes(i)) && !env.find(e=>e.id===c.harness)?.needsAuth, 'mapping')
        if (c.issues.length) check(action.verified === true,'credential')
      }
      const agent = db.getAgent(id)
      next.allowed = next.allowed.filter(x=>x.id!==id).concat({id,hash:signature(agent)})
    } else if (kind === 'task') {
      check(state.tasks.includes(id))
      const todo = db.getTodo(id)
      const project = projectFor(todo)
      assertAgent(db,agentFor(db,todo,project))
      next.tasks = next.tasks.filter(x=>x!==id)
      // A review from another host has no bound worktree on this machine.
      // Re-enter through preparation and the normal test/review gates.
      if (project.mode !== 'workspace' && todo.phase === 'review' && !todo.worktreePath) {
        db.db.prepare("UPDATE todos SET phase='todo' WHERE id=?").run(id)
      }
      db.db.prepare("UPDATE todos SET progress='' WHERE id=?").run(id)
    } else if (kind === 'timer') {
      check(state.timers.includes(id))
      const rule = db.getSchedule(id)
      check(rule && !rule.enabled)
      if (rule.todoId) {
        const todo = db.getTodo(rule.todoId)
        check(todo && !state.tasks.includes(todo.id),'held')
        projectFor(todo)
      }
      const topic = rule.topicId && db.getTopic(rule.topicId)
      assertAgent(db,db.getAgent(rule.agentId || topic?.executorAgentId || topic?.chiefAgentId || db.getSettings().chiefAgentId))
      const at = computeNextRunAt({...rule,enabled:true})
      check(at > Date.now(),'expired')
      db.db.prepare('UPDATE schedules SET enabled=1,next_run_at=?,disabled_reason=?,fail_count=0,probe_checks=0 WHERE id=?').run(at,'',id)
      next.timers = next.timers.filter(x=>x!==id)
    } else if (kind === 'requeue' || kind === 'discard') {
      check(state.parked?.includes(id),'held')
      if (kind==='requeue') requeue(db,state,id)
      next.parked = next.parked.filter(k=>k!==id)
    } else if (kind === 'connections') {
      next.connections = true
    } else if (kind === 'automatic') {
      check(!state.tasks.some(id=>db.getTodo(id)) && state.agents.every(id=>!db.getAgent(id) ||
        state.allowed.some(a=>a.id===id && a.hash===signature(db.getAgent(id)))), 'held')
      next.paused = false
    } else check(false)
    next.released.push({kind,id,at:Date.now()})
    db.setKv(STATE,next)
  })
  active.set(db,next)
}
