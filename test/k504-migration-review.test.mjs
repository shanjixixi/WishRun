// @tier integration @area ops
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hashPassword } from '../src/auth.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { exportBundle, importBundle } from '../src/core/migration/bundle.mjs'
import { applyMapping, agentReport } from '../src/core/migration/mapping.mjs'
import { assertAgent, migrationState, prepareCandidate, releaseItem } from '../src/core/migration/safety.mjs'
import { createSkillLibrary } from '../src/core/skill-library.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const chief = 'agent-chief'
const config = { id:'first', harness:'kimi-acp', model:'local-a', authMode:'native' }
const catalog = 'catalog:kimi-acp:vendor/local-c:high'
const env = [{ id:config.harness, installed:true, authenticated:true, models:['local-a','local-b','vendor/local-c'] }]
const password = randomUUID()
const login = { username:'operator', sessionDays:7, passwordHash:await hashPassword(password) }
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

function seed(t, init) {
  const { root, defer } = tempDir(t, 'ic-k504-review-')
  const dataDir = join(root,'data')
  const db = openCoreDb({ dataDir })
  createSessionRuntime({ dataDir, adapters:{} }).close()
  let result
  try { result = init(db, root, dataDir) } finally { db.close() }
  const stage = () => {
    const dir = join(root,randomUUID())
    mkdirSync(dir)
    return {dataDir,dir,password}
  }
  async function restore(allowMissing = false) {
    const job = stage()
    await exportBundle({...job,allowMissing})
    const info = await importBundle(job)
    const dir = join(job.dir,'candidate')
    return { dir, info }
  }
  return {root,defer,dataDir,result,stage,restore}
}

test('#504 opaque catalog, review, cooldown and tool IDs round-trip including slashes',async t=>{
  const {dataDir,restore} = seed(t, db=>{
    db.createTopic({title:'direct'})
    db.db.prepare('UPDATE topics SET active_config_id=?').run(catalog)
    const project = db.createProject({name:'Offline',mode:'workspace'})
    db.createTodo({projectId:project.id,title:'review'})
    db.db.prepare('UPDATE todos SET review_active_config_id=?').run(catalog)
    db.db.prepare('INSERT INTO config_cooldowns(agent_id,config_id,failed_at,updated_at) VALUES(?,?,1,1)').run(chief,catalog)
  })
  const kernel = new DatabaseSync(join(dataDir,'kernel.sqlite'))
  try {
    kernel.prepare('INSERT INTO messages(id,session_id,role,tool_call_id,timestamp) VALUES(?,?,?,?,1)').run('msg','sid','tool','functions/read:1')
  } finally { kernel.close() }
  const {dir} = await restore()
  for (const [file,query,value] of [
    ['kernel','tool_call_id v FROM messages','functions/read:1'],
    ['infinite-code','active_config_id v FROM topics',catalog],
    ['infinite-code','review_active_config_id v FROM todos',catalog],
    ['infinite-code','config_id v FROM config_cooldowns',catalog],
  ]) {
    const db = new DatabaseSync(join(dir,file+'.sqlite'),{readOnly:true})
    try { assert.equal(db.prepare('SELECT '+query).get().v,value) } finally { db.close() }
  }
})

test('#504 path IDs remain single components and opaque IDs stay bounded and NUL-free',async t=>{
  const {stage,dataDir} = seed(t, db=>db.createTopic({title:'unsafe'}))
  for (const [id,key] of [['bad/path',''],['..',''],['bad\\path',''],['valid','x'.repeat(513)],['valid','a\0b']]) {
    const db = new DatabaseSync(join(dataDir,'infinite-code.sqlite'))
    try { db.prepare('UPDATE topics SET id=?,active_config_id=?').run(id,key) } finally { db.close() }
    await assert.rejects(exportBundle(stage()), /invalid/)
  }
})

test('#504 empty autoincrement table retains the deleted high-water mark',async t=>{
  const {restore,result} = seed(t, db=>{
    const topic = db.createTopic({title:'retention'})
    db.appendTopicMessage(topic.id,{content:'deleted'})
    db.db.exec('DELETE FROM topic_messages')
    return db.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='topic_messages'").get().seq
  })
  const db = openCoreDb({dataDir:(await restore()).dir})
  try {
    db.appendTopicMessage(db.listTopics()[0].id,{content:'new'})
    assert.equal(db.db.prepare('SELECT seq FROM topic_messages').get().seq,result+1)
  } finally { db.close() }
})

for (const stale of [true,false]) test('#504 skill metadata becomes pending when '+(stale?'edited':'missing'),async t=>{
  const text = '---\nname: local-test\ndescription: Offline example\n---\nnew text'
  const {restore} = seed(t, (db,root,dataDir)=>{
    const path = join(dataDir,'skills','local-test')
    mkdirSync(path,{recursive:true})
    writeFileSync(join(path,'SKILL.md'),text)
    if (stale) writeFileSync(join(path,'meta.json'),JSON.stringify({status:'approved',sha256:'old',approvedSha256:'old'}))
  })
  const {dir} = await restore()
  const meta = JSON.parse(readFileSync(join(dir,'skills','local-test','meta.json')))
  assert.equal(meta.sha256,createHash('sha256').update(text).digest('hex'))
  assert.equal(meta.status,'pending')
  assert.equal(meta.approvedSha256,'')
  const library = createSkillLibrary({dataDir:dir})
  assert.equal(library.listGlobalSkills()[0].status,'pending')
  assert.doesNotMatch(library.readIndex(),/local-test/)
})

test('#504 rebinding a custom route to a standard model clears only its custom flag',t=>{
  seed(t, (db,root,dataDir)=>{
    db.saveAgent({id:chief,modelConfigs:[
      {...config,customModel:true,model:'origin'},
      {...config,customModel:true,id:'other',model:'vendor/custom'},
    ]})
    applyMapping(db.db,{routes:[{agentId:chief,index:0,harness:config.harness,model:'local-a'}]},'posix',env,dataDir)
    const row = db.db.prepare('SELECT * FROM agents WHERE id=?').get(chief)
    const [standard,custom] = agentReport(row,env).configs
    assert.ok(!standard.issues.includes('custom'))
    assert.equal(row.custom_model,0)
    assert.ok(custom.issues.includes('custom'))
  })
})

function imageSource(t, timeline) {
  return seed(t,(db,root)=>{
    const repoPath = join(root,'repo')
    mkdirSync(join(repoPath,'evidence'),{recursive:true})
    const project = db.createProject({name:'Images',repoPath,mode:'workspace'})
    const url = '/api/repo-asset?projectId='+project.id+'&path=evidence/shot.png'
    writeFileSync(join(repoPath,'evidence','shot.png'),png)
    if (timeline) {
      const todo = db.createTodo({projectId:project.id,title:'evidence'})
      const events = ['\nNext line','"note"',String.fromCharCode(96),']','}'].map(end=>({text:url+end}))
      db.db.prepare('UPDATE todos SET timeline_json=? WHERE id=?').run(JSON.stringify(events),todo.id)
    } else {
      db.saveDocument({projectId:project.id,title:'images',content:url+'\n'+url.replace('shot','late')})
    }
    return {url,projectId:project.id}
  })
}

test('#504 escaped timeline strings archive only the actual repo image URL',async t=>{
  const {dir,info} = await imageSource(t,true).restore()
  assert.equal(info.images.length,1)
  assert.equal(info.missing,0)
  assert.deepEqual(readFileSync(join(dir,'migration-images',info.images[0])),png)
})

async function serve(core,defer) {
  const server = createStandaloneServer({core})
  defer(()=>server.close())
  const origin = 'http://127.0.0.1:'+(await server.listen(0)).port
  const call = (path,body,cookie='')=>fetch(origin+path,{
    headers:{origin,cookie,'content-type':'application/json'},
    ...(body && {method:'POST',body:JSON.stringify(body)}),
  })
  const res = await call('/api/login',{username:login.username,password})
  assert.equal(res.status,200)
  const cookie = res.headers.get('set-cookie').split(';')[0]
  return (path,body,anonymous=false)=>call(path,body,anonymous?'':cookie)
}

test('#504 missing or later removed archives fall through to the authenticated bound repository',async t=>{
  const {root,defer,restore,result} = imageSource(t,false)
  const {dir,info} = await restore(true)
  assert.equal(info.missing,1)
  prepareCandidate({dir,dataDir:root,info,env,input:{},id:randomUUID(),auth:login})
  const core = createCoreEngine({dataDir:dir,workspaceDir:join(root,'work')})
  defer(()=>core.dispose())
  const repo = join(root,'target')
  mkdirSync(join(repo,'evidence'),{recursive:true})
  for (const name of ['shot','late']) writeFileSync(join(repo,'evidence',name+'.png'),png)
  core.db.db.prepare('UPDATE projects SET repo_path=? WHERE id=?').run(repo,result.projectId)
  const get = await serve(core,defer)
  assert.equal((await get(result.url,null,true)).status,401)
  const checkImage = async url=>{
    const res = await get(url)
    assert.equal(res.status,200)
    assert.deepEqual(Buffer.from(await res.arrayBuffer()),png)
  }
  await checkImage(result.url.replace('shot','late'))
  assert.equal(info.images.length,1)
  unlinkSync(join(dir,'migration-images',info.images[0]))
  await checkImage(result.url)
  assert.notEqual((await get(result.url.replace('shot.png','../../outside.png'))).status,200)
})

// Real session queue + child process. No CLI lookup, credentials or live provider.
function migrated(t) {
  const { root,defer,dataDir,result } = seed(t,(db,root)=>{
    // prepareCandidate receives a projected database, including the optional remote-access table.
    db.db.exec('CREATE TABLE IF NOT EXISTS remote_access (id INTEGER PRIMARY KEY CHECK (id=1), config TEXT NOT NULL)')
    for (const agent of db.listAgents()) db.saveAgent({id:agent.id,modelConfigs:[config]})
    const held = db.saveAgent({name:'Held',modelConfigs:[config]})
    const project = db.createProject({name:'Needs binding',mode:'workspace',repoPath:join(root,'old')})
    const plain = db.createTopic({title:'plain'})
    const unbound = db.createTopic({title:'unbound',projectId:project.id})
    db.updateTopic(plain.id,{activeConfigId:catalog,modelState:{directConfig:{...config,id:catalog,baseUrl:'http://127.0.0.1:8000'}}})
    for (const title of ['first','second']) db.saveMemory({scope:'global',title,content:title,status:'approved'})
    return {plain:plain.id,unbound:unbound.id,project:project.id,held:held.id}
  })
  const id = randomUUID()
  prepareCandidate({dir:dataDir,dataDir:root,info:{paths:'posix',scope:'full',images:[]},env,input:{},id,auth:login})
  const workspaceDir = join(root,'workspace')
  mkdirSync(workspaceDir)
  const turns = [], sessions = new Map(), listeners = new Set()
  const adapter = {
    onUpdate(fn) { listeners.add(fn); return ()=>listeners.delete(fn) },
    async createSession(input) { sessions.set(input.sessionId,input) },
    async prompt(sessionId) {
      const session = sessions.get(sessionId)
      const {stdout} = await promisify(execFile)(process.execPath,['-p','process.cwd()'],{cwd:session.cwd})
      turns.push({...session,actual:stdout.trim()})
      for (const fn of listeners) fn({sessionId,type:'text.delta',text:session.sessionRole==='tidy'?'[]':'ok'})
      return {stopReason:'end_turn'}
    },
  }
  const log = {info(){},warn(){},error(){}}
  const runtime = createSessionRuntime({dataDir,adapter,log,emitPluginEvent:(type,data)=>core.handleRuntimeEvent({type,data})})
  defer(()=>runtime.close())
  const core = createCoreEngine({dataDir,workspaceDir,runtime,log,startupRecovery:false,drainOnStartup:false,harnessAutoProbe:false})
  defer(()=>core.dispose())
  const {db,dispatchRpc:rpc} = core
  const release = (kind,item)=>releaseItem(db,{job:id,kind,id:item,confirm:true,verified:true},env)
  const enable = ()=>{
    for (const a of db.listAgents()) release('agent',a.id)
    release('automatic')
    assert.equal(migrationState(db).paused,false)
  }
  const send = topicId=>rpc('send-topic-message',{topicId,content:'new turn'})
  const turn = async topicId=>{
    const count = turns.length
    await send(topicId)
    await waitUntil(()=>!db.getTopic(topicId).running,10000,'chief settled')
    assert.equal(turns.length,count+1)
    return turns.at(-1)
  }
  return {db,core,runtime,turns,defer,release,enable,rpc,send,turn,workspace:join(workspaceDir,'migration-'+id),...result}
}

test('#504 chief in plain and unbound topics has an existing private child cwd',async t=>{
  const f = migrated(t)
  f.enable()
  assert.equal(f.db.getProject(f.project).repoPath,'')
  assert.equal(f.core.orchestrator.workspaceDir,f.workspace)
  assert.ok(existsSync(f.workspace))
  assert.equal(f.db.db.prepare("SELECT repo_path FROM projects WHERE system_key='adhoc'").get().repo_path,f.workspace)
  for (const topic of [f.plain,f.unbound]) assert.equal((await f.turn(topic)).actual,f.workspace)
})

test('#504 tidy checks the held chief before creating a maintenance session',async t=>{
  const f = migrated(t)
  const create = t.mock.method(f.runtime,'createSession')
  for (const dryRun of [true,false]) await assert.rejects(f.rpc('tidy-memories',{dryRun,scope:'global'}),{status:409})
  assert.equal(create.mock.callCount(),0)
  assert.equal(f.turns.length,0)
})

test('#504 released chief runs both preview and normal memory maintenance',async t=>{
  const f = migrated(t)
  f.release('agent',chief)
  for (const dryRun of [true,false]) {
    const result = await f.rpc('tidy-memories',{dryRun,scope:'global'})
    assert.equal(result.ok,true)
    assert.equal(result.dryRun,dryRun)
  }
  assert.deepEqual(f.turns.map(s=>s.sessionRole),['tidy','tidy'])
})

test('#504 only a released chief and a target catalog selection can start a direct model',async t=>{
  const f = migrated(t)
  const {db,plain,unbound} = f
  assert.equal(db.getTopic(plain).activeConfigId,'')
  assert.equal(db.getTopic(plain).modelState,null)
  const choose = topicId=>f.rpc('set-topic-model',{topicId,source:'catalog',harness:config.harness,model:'vendor/local-c',effort:'high'})
  await choose(plain)
  await assert.rejects(f.send(plain),{status:409})
  assert.equal(f.turns.length,0)
  f.enable()
  await choose(unbound)
  const session = await f.turn(unbound)
  assert.equal(session.modelConfig.id,catalog)
  assert.equal(session.modelConfig.model,'vendor/local-c')
  assert.equal(session.actual,f.workspace)
  const selected = db.getTopic(unbound).modelState.directConfig
  for (const extra of [{baseUrl:'http://127.0.0.1:8000'},{model:'not-selected'}]) {
    db.updateTopic(unbound,{activeConfigId:catalog,modelState:{directConfig:{...selected,...extra}}})
    await assert.rejects(f.send(unbound),{status:409})
  }
  assert.throws(()=>f.runtime.run(session.sessionId,'untrusted',{modelConfig:selected}),{status:409})
  assert.equal(f.turns.length,1)
})

const editModel = id=>({id,modelConfigs:[{...config,model:'local-b'}]})
test('#504 authenticated save refreshes only an existing current release after automatic resume',async t=>{
  const f = migrated(t)
  const call = await serve(f.core,f.defer)
  const save = (id,anonymous)=>call('/api/rpc/save-agent',{input:editModel(id)},anonymous)
  // Model an imported, never-released ID that was absent during automatic resume.
  f.db.deleteAgent(f.held)
  f.enable()
  f.db.saveAgent({id:f.held,name:'Held',modelConfigs:[config]})
  assert.equal((await save(f.held)).status,200)
  assert.throws(()=>assertAgent(f.db,f.db.getAgent(f.held)),{status:409})
  assert.equal((await save(chief,true)).status,401)
  assert.equal((await save(chief)).status,200)
  assert.equal((await f.turn(f.plain)).modelConfig.model,'local-b')
  assert.deepEqual(f.db.getKv('migration:v1').allowed,migrationState(f.db).allowed)
})

test('#504 paused, unauthenticated or already stale config cannot acquire a release',async t=>{
  const f = migrated(t)
  const call = await serve(f.core,f.defer)
  f.release('agent',chief)
  assert.equal((await call('/api/rpc/save-agent',{input:editModel(chief)})).status,200)
  await assert.rejects(f.send(f.plain),{status:409})
  f.enable()
  await f.rpc('save-agent',{id:chief,modelConfigs:[config],authenticatedUser:true},{view:{authenticatedUser:true}})
  await assert.rejects(f.send(f.plain),{status:409})
  assert.equal((await call('/api/rpc/save-agent',{input:{id:chief,modelConfigs:[{...config,model:'vendor/local-c'}]}})).status,200)
  await assert.rejects(f.send(f.plain),{status:409})
  assert.equal(f.turns.length,0)
})
