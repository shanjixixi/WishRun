// Opt-in end-to-end acceptance in an ephemeral, non-root, loopback-only
// Linux unit. Never included in npm test. No user instance or CLI required.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openCoreDb } from '../src/core/db.mjs'
import { setPasswordInDb } from '../src/auth.mjs'
import { storeAttachment } from '../src/attachments.mjs'
import { waitUntil } from '../test/helpers/deterministic.mjs'
import { makeTempRoot, removeTempRoot } from '../test/helpers/temp-dir.mjs'

function instance(root,name,port) {
  const base = join(root,name)
  const dataDir = join(base,'data')
  const bin = join(base,'bin')
  const workspace = join(base,'workspace')
  const frames = join(base,'frames')
  const answer = join(base,'answer')
  for (const dir of [dataDir,bin,workspace]) mkdirSync(dir,{recursive:true})
  symlinkSync(process.execPath,join(bin,'node'))
  const origin = 'http://127.0.0.1:'+port
  let proc, exit, cookie='', grant=''
  function install() {
    const models = {currentModelId:'local-a',availableModels:[{modelId:'local-a',name:'Alpha'},{modelId:'local-b',name:'Beta'},{modelId:'vendor/local-c',name:'Gamma'}]}
    const script = [
      '#!/bin/sh','export FAKE_ACP_LIST=1 FAKE_ACP_PICKER=1',
      'export FAKE_ACP_CAPS=\'{"mcpCapabilities":{"http":true}}\'',
      "export FAKE_ACP_MODELS='"+JSON.stringify(models)+"'",
      "export FAKE_ACP_LOG='"+frames+"'",
      "export FAKE_ACP_PROMPT_ANSWER_FILE='"+answer+"'",
      "exec node '"+resolve('test/fixtures/fake-acp-agent.mjs')+"'",
    ]
    writeFileSync(join(bin,'kimi'),script.join('\n')+'\n',{mode:0o700})
    writeFileSync(join(dataDir,'model-catalog-cache.json'),JSON.stringify({version:3,entries:{
      'kimi-acp':{state:'available',models:models.availableModels.map(m=>({id:m.modelId,name:m.name})),checkedAt:Date.now()},
    }}))
  }
  async function boot(noEngine=false) {
    grant=''
    cookie=''
    const args = ['main.mjs','--port',String(port),'--mcp-port',String(port+1),'--workspace',workspace,'--data-dir',dataDir,'--no-build-web']
    if (noEngine) args.push('--no-engine')
    proc = spawn(process.execPath,args,{stdio:['ignore','pipe','pipe'],env:{
      HOME:base,PATH:bin,LANG:'C.UTF-8',USERPROFILE:base,TMPDIR:root,INFINITE_CODE_HOME:base,
      INFINITE_CODE_DATA_DIR:dataDir,NODE_TEST_CONTEXT:'child-v8',INFINITE_CODE_HOST:'127.0.0.1',
    }})
    const codes = new Set()
    for (const pipe of [proc.stdout,proc.stderr]) pipe.on('data',chunk=>{
      for (const code of String(chunk).match(/\b[A-Z]+_[A-Z_]+\b|\b[A-Z]\w*Error\b|\bE[A-Z]{3,}\b/g) || []) codes.add(code)
    })
    exit = new Promise(resolve=>proc.once('exit',resolve))
    await waitUntil(async()=>{
      if (proc.exitCode!==null) return true
      try { return (await fetch(origin+'/up',{signal:AbortSignal.timeout(1000)})).ok } catch { return false }
    },15000,'HTTP startup')
    assert.equal(proc.exitCode,null,'startup '+[...codes].join(','))
  }
  async function stop() {
    if (!proc || proc.exitCode!==null) return
    proc.kill('SIGTERM')
    assert.equal(await exit,0,'normal shutdown')
  }
  const call = (url,data,session=cookie)=>fetch(origin+'/api/'+url,{
    ...(data===undefined?{}:{method:'POST',body:Buffer.isBuffer(data)?data:JSON.stringify(data)}),
    headers:{origin,cookie:session,'content-type':Buffer.isBuffer(data)?'application/octet-stream':'application/json',
      'x-wishrun-migration':'1','x-wishrun-grant':grant},
    signal:AbortSignal.timeout(30000),
  })
  async function json(path,body) {
    const response = await call(path,body)
    const value = await response.json()
    assert.ok(response.ok && value.ok,[path,response.status,value.reason,value.code].join(' '))
    return value
  }
  const step = (action,input={})=>json('migrations/'+action,input)
  async function login(password,username='operator') {
    const response = await call('login',{username,password})
    assert.equal(response.status,200,'login')
    cookie = response.headers.get('set-cookie').split(';')[0]
    grant = (await step('authorize',{password})).grant
    return cookie
  }
  function query(sql,...args) {
    const db = new DatabaseSync(join(dataDir,'infinite-code.sqlite'),{readOnly:true})
    try { return db.prepare(sql).all(...args) } finally { db.close() }
  }
  const trace = ()=>!existsSync(frames)?[]:readFileSync(frames,'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))
  const prompts = ()=>trace().filter(f=>f.method==='session/prompt').map(f=>f.params.prompt.map(p=>p.text).join(''))
  const respond = text=>writeFileSync(answer,'text:'+text,{flag:'wx'})
  return {boot,stop,query,call,login,step,dataDir,install,prompts,trace,respond,base,rpc:async(name,input)=>(await json('rpc/'+name,{input})).result}
}

test('WishRun migration between two real kernels on an isolated host',{timeout:110000},async t=>{
  assert.equal(process.platform,'linux')
  assert.notEqual(process.getuid(),0)
  assert.deepEqual(readdirSync('/sys/class/net'),['lo'])
  assert.ok(process.env.TMPDIR?.includes('ic-k504-') && process.env.HOME?.includes('ic-k504-'))
  const root = makeTempRoot('ic-k504-accept-')
  const src = instance(root,'source',43120), dst = instance(root,'target',43130)
  t.after(async()=>{try {await Promise.all([src.stop(),dst.stop()])} finally {removeTempRoot(root)}})
  const password = randomUUID(), prior = randomUUID(), pack = randomUUID()
  const db = openCoreDb({dataDir:src.dataDir})
  await setPasswordInDb(db,{username:'operator',password,enable:true})
  const old = openCoreDb({dataDir:dst.dataDir})
  await setPasswordInDb(old,{username:'old',password:prior,enable:true})
  const sentinel = old.createTopic({title:'before'})
  old.close()
  const rootA = join(src.base,'repositories'), rootB = join(dst.base,'repos')
  for (const dir of [rootA,rootB]) mkdirSync(join(dir,'example'),{recursive:true})
  db.updateSettings({onboardingCompleted:true,memoryEnabled:true,defaultCloneRoot:rootA})
  const setup = [
    {id:'primary',harness:'hermes-acp',profile:'missing',model:'origin-a',authMode:'custom',provider:'custom:example',baseUrl:'http://127.0.0.1:8844'},
    {id:'second',harness:'kimi-acp',model:'origin-b',authMode:'native'},
  ]
  const a = db.saveAgent({name:'Author',systemPrompt:'AUTHOR_MARK'+ '原始指令'.repeat(768),modelConfigs:setup})
  const b = db.saveAgent({name:'Other',systemPrompt:'OTHER_MARK'+ '其他指令'.repeat(711),modelConfigs:[...setup].reverse()})
  const chief = db.saveAgent({id:db.getSettings().chiefAgentId,modelConfigs:[{id:'chief-local',harness:'kimi-acp',model:'local-a',authMode:'native'}]})
  const plain = db.createTopic({title:'chief without project'})
  const missing = db.createProject({name:'Bind later',mode:'workspace',repoPath:join(src.base,'other-root')})
  const unbound = db.createTopic({title:'chief without binding',projectId:missing.id})
  const direct = {source:'catalog',harness:'kimi-acp',model:'vendor/local-c'}
  const catalog = 'catalog:'+direct.harness+':'+direct.model
  const project = db.createProject({name:'Offline',mode:'workspace',repoPath:join(rootA,'example'),ownerAgentId:a.id})
  const topic = db.createTopic({title:'original',projectId:project.id})
  const other = db.createTopic({title:'archive'})
  db.setTopicExecutor(topic.id,a.id)
  for(let i=1;i<=95;i++){
    db.appendTopicMessage(other.id,{content:'archive-'+i})
    const owner = i===93?null:i===94?b:a
    db.appendTopicMessage(topic.id,{id:'history-'+i,role:i%2?'user':'assistant',
      content:(owner===a?'mine-':owner?'private-other-':'private-chief-')+i,
      meta:owner?{role:'executor',agentId:owner.id,agentName:owner.name}:{}})
  }
  db.setTopicArchived(other.id,true)
  const history=db.listTopicMessages(topic.id,{limit:100}).messages
  for (const [scope,scopeId,title,status] of [['agent',a.id,'ALLOWED_MEMORY','approved'],['agent',b.id,'UNRELATED_MEMORY','approved'],
    ['project',project.id,'PROJECT_MEMORY','approved'],['project',project.id,'PROJECT_MEMORY_2','approved'],['agent',a.id,'PENDING_MEMORY','pending']]) {
    db.saveMemory({scope,scopeId,title,status,content:title+' body'})
  }
  const records = db.db.prepare('SELECT id,scope,scope_id,title,content,status FROM memories ORDER BY id').all()
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
  const image = storeAttachment({db,dataDir:src.dataDir,originalName:'proof.png',buffer:png}).attachment
  writeFileSync(join(rootA,'example','image.png'),png)
  const link = '/api/repo-asset?projectId='+project.id+'&path=image.png'
  const doc = db.saveDocument({topicId:topic.id,title:'ARTIFACT_INDEX',kind:'artifact',content:'Saved document\n![attached]('+image.url+')'})
  const knowledge = db.saveDocument({projectId:project.id,title:'PROJECT_INDEX',content:'Knowledge\n![reference]('+link+')'})
  const todos = ['building','reviewing','queued','done'].map(phase=>{
    const row=db.createTodo({projectId:project.id,agentId:a.id,title:'task-'+phase})
    db.db.prepare('UPDATE todos SET phase=?,worktree_path=? WHERE id=?').run(phase,join(rootA,'old-tree'),row.id)
    return row
  })
  const timer=db.saveSchedule({target:'topic',topicId:topic.id,agentId:a.id,frequency:'daily',hour:9,minute:45,enabled:true,nextRunAt:Date.now()+600000})
  db.close()
  dst.install()
  await src.boot(true)
  await dst.boot(true)
  const sourceCookie=await src.login(password)
  const oldCookie=await dst.login(prior,'old')
  await src.rpc('set-topic-model',{topicId:plain.id,...direct})
  assert.equal(src.query('SELECT active_config_id FROM topics WHERE id=?',plain.id)[0].active_config_id,catalog)
  // Seed in-flight rows after startup reconciliation, so the snapshot really
  // contains running work. This writer touches only the temporary source.
  const live = new DatabaseSync(join(src.dataDir,'infinite-code.sqlite'))
  try {
    live.prepare('INSERT INTO config_cooldowns(agent_id,config_id,failed_at,updated_at) VALUES(?,?,?,?)').run(chief.id,catalog,Date.now(),Date.now())
    const update=live.prepare('UPDATE todos SET phase=?,worktree_path=? WHERE id=?')
    for(const [i,phase] of ['building','reviewing','queued'].entries()) update.run(phase,join(rootA,'old-tree'),todos[i].id)
    live.prepare("INSERT INTO topic_queue(id,topic_id,text,meta_json,position,status,created_at) VALUES(?,?,?,'{}',1,'queued',?)").run('tq-held',topic.id,'PARKED_MESSAGE',Date.now())
    live.prepare("INSERT INTO wake_log(id,topic_id,trigger,status,summary,created_at) VALUES(?,?,'test','pending','held wake',?)").run('wake-held',topic.id,Date.now())
  } finally { live.close() }
  assert.deepEqual(todos.map(row=>src.query('SELECT phase FROM todos WHERE id=?',row.id)[0].phase),['building','reviewing','queued','done'])
  const exp=await src.step('export',{scope:'full',password:pack})
  const file=Buffer.from(await (await src.call('migrations/download',{job:exp.job})).arrayBuffer())
  assert.equal(file.length,exp.bytes)
  assert.ok(exp.files>=2)
  assert.ok(!file.includes(password) && !file.includes(pack))
  t.diagnostic('source archive encrypted, two managed files and independent authenticated instances')
  for(const corrupt of [false,true]){
    const buf=Buffer.from(file)
    if(corrupt) buf[buf.length-1]^=1
    const {job}=await dst.step('upload',buf)
    const rejected=await dst.call('migrations/preflight',{job,password:corrupt?pack:randomUUID()})
    assert.equal(rejected.status,400)
    assert.equal(dst.query('SELECT id FROM topics WHERE id=?',sentinel.id).length,1)
  }
  t.diagnostic('wrong password and altered tag rejected, original target intact')
  const {job}=await dst.step('upload',file)
  const {report:r}=await dst.step('preflight',{job,password:pack})
  const staged = new DatabaseSync(join(dst.dataDir,'.migration','work-'+job,'candidate','infinite-code.sqlite'),{readOnly:true})
  try {
    assert.equal(staged.prepare('SELECT active_config_id FROM topics WHERE id=?').get(plain.id).active_config_id,catalog)
    assert.equal(staged.prepare('SELECT config_id FROM config_cooldowns WHERE agent_id=?').get(chief.id).config_id,catalog)
  } finally { staged.close() }
  t.diagnostic('slash-bearing catalog choice and cooldown preserved in imported candidate')
  const [first,next]=r.agents.find(v=>v.id===a.id).configs
  t.diagnostic('preflight issues '+first.issues.join(',')+' / '+next.issues.join(','))
  for(const issue of ['cli','profile','loopback','custom']) assert.ok(first.issues.includes(issue),issue)
  assert.ok(next.issues.includes('model'),'absent model')
  assert.ok(r.choices.some(h=>h.id==='kimi-acp'))
  assert.equal(r.timers,1)
  assert.equal(r.pending,3)
  const routes=['local-a','local-b'].map((model,index)=>({agentId:a.id,index,harness:'kimi-acp',model,profile:'',provider:'',authMode:'native',baseUrl:''}))
  await dst.step('confirm',{job,replace:true,routes,paths:[{from:rootA,to:rootB}]})
  assert.equal(dst.query('SELECT id FROM topics WHERE id=?',sentinel.id).length,1)
  await dst.stop()
  for (let pass=0;pass<2;pass++){
    await dst.boot()
    for (const cookie of [sourceCookie,oldCookie]) assert.equal((await dst.call('rpc/get-state',{input:{}},cookie)).status,401)
    await dst.login(password)
    const {safety,last,points}=await dst.step('report')
    assert.equal(last.result,'restored')
    assert.ok(safety.paused && !safety.connections && points.includes(job))
    assert.ok(safety.agents.every(x=>!x.approved))
    assert.equal(safety.timers.length,1)
    assert.equal(safety.tasks.length,3)
    assert.ok(safety.parked.some(q=>q.kind==='topic_queue' && q.text==='PARKED_MESSAGE'))
    assert.equal(dst.query("SELECT 1 FROM wake_log WHERE status='held'").length,1)
    assert.equal(dst.query('SELECT 1 FROM topic_queue').length,0)
    assert.equal(dst.prompts().length,0)
    assert.equal(dst.query('SELECT enabled FROM schedules WHERE id=?',timer.id)[0].enabled,0)
    assert.equal(dst.query('SELECT count(*) n FROM schedule_runs')[0].n,0)
    assert.deepEqual(todos.map(row=>dst.query('SELECT phase FROM todos WHERE id=?',row.id)[0].phase),['todo','review','todo','done'])
    assert.equal(dst.query("SELECT 1 FROM todos WHERE worktree_path<>''").length,0)
    assert.equal(dst.query('SELECT repo_path FROM projects WHERE id=?',project.id)[0].repo_path,join(rootB,'example'))
    assert.equal(dst.query('SELECT default_clone_root FROM settings')[0].default_clone_root,rootB)
    assert.equal(dst.query('SELECT repo_path FROM projects WHERE id=?',missing.id)[0].repo_path,'')
    assert.equal(dst.query('SELECT active_config_id FROM topics WHERE id=?',plain.id)[0].active_config_id,'')
    assert.equal(dst.query('SELECT 1 FROM config_cooldowns WHERE agent_id=?',chief.id).length,0)
    assert.ok(existsSync(join(dst.base,'workspace','migration-'+job)))
    if(!pass) await dst.stop()
  }
  t.diagnostic('two cold boots, old cookies rejected, paths rebound, three tasks, one schedule, a queued message and a wake held, zero prompts')
  const readAgent=id=>dst.query('SELECT * FROM agents WHERE id=?',id)[0]
  for (const agent of [a,b]) assert.ok(readAgent(agent.id).system_prompt===agent.systemPrompt)
  assert.deepEqual(JSON.parse(readAgent(a.id).model_configs_json).map(c=>c.model),['local-a','local-b'])
  assert.deepEqual(JSON.parse(readAgent(b.id).model_configs_json),b.modelConfigs)
  let restored=[],pages=0
  do {
    const {messages}=await dst.rpc('list-topic-messages',{topicId:topic.id,limit:40,beforeSeq:restored[0]?.seq||0})
    restored=messages.concat(restored)
    assert.ok(++pages<=3)
  }while(restored.length<95)
  assert.ok(JSON.stringify(restored)===JSON.stringify(history),'all messages with metadata')
  assert.equal(dst.query('SELECT archived FROM topics WHERE id=?',other.id)[0].archived,1)
  assert.equal(dst.query('SELECT count(*) n FROM topic_messages WHERE topic_id=?',other.id)[0].n,95)
  assert.deepEqual(dst.query('SELECT id,scope,scope_id,title,content,status FROM memories ORDER BY id'),records)
  for(const d of [doc,knowledge]) assert.equal(dst.query('SELECT content FROM documents WHERE id=?',d.id)[0].content,d.content)
  for (const path of [link,image.url]) {
    const res=await dst.call(path.slice(5))
    assert.equal(res.status,200)
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(png))
  }
  t.diagnostic('95 messages in three pages plus 95 archived, two full prompts, ordered fallbacks, scoped memories, docs and image bytes')
  const release=(kind,id)=>({job,kind,id,verified:true,confirm:true})
  assert.equal((await dst.call('migrations/release',release('agent',b.id))).status,400)
  await dst.step('release',release('agent',a.id))
  const newQuestion='UNIQUE_QUESTION'
  await dst.rpc('send-topic-message',{topicId:topic.id,executorAgentId:a.id,content:newQuestion})
  await waitUntil(()=>dst.prompts().length>0,18000,'new engine prompt')
  const requests=dst.prompts()
  assert.equal(requests.length,1)
  const actual=requests[0]
  for(const s of [a.systemPrompt,'mine-95','ALLOWED_MEMORY','ARTIFACT_INDEX']) assert.ok(actual.includes(s),'missing '+s.slice(0,18))
  for(const s of ['private-chief-','private-other-','PARKED_MESSAGE','OTHER_MARK','PROJECT_MEMORY','PENDING_MEMORY','UNRELATED_MEMORY','PROJECT_INDEX']) assert.ok(!actual.includes(s),'leak '+s)
  assert.equal(actual.split(newQuestion).length,2)
  await waitUntil(()=>dst.query('SELECT running FROM topics WHERE id=?',topic.id)[0].running===0,18000,'settled')
  t.diagnostic('actual new ACP input has original instructions, permitted memory, artifact index and own history, no private crossover, one question')
  for (const dryRun of [true,false]) {
    assert.equal((await dst.call('rpc/tidy-memories',{input:{dryRun,projectId:project.id}})).status,409)
  }
  await dst.rpc('set-topic-model',{...direct,topicId:unbound.id})
  assert.equal((await dst.call('rpc/send-topic-message',{input:{topicId:unbound.id,content:'DENIED_CHIEF'}})).status,409)
  assert.equal(dst.prompts().length,1)
  await dst.step('release',release('agent',chief.id))
  for (const dryRun of [true,false]) {
    dst.respond('[]')
    const tidy = await dst.rpc('tidy-memories',{dryRun,projectId:project.id})
    assert.ok(tidy.ok && tidy.dryRun===dryRun && tidy.candidates>=2 && tidy.archivedCount===0)
  }
  assert.equal(dst.prompts().length,3)
  t.diagnostic('held chief rejected tidy preview, apply and direct turn with 409, released chief ran both tidy modes')
  const cwd = join(dst.base,'workspace','migration-'+job)
  for (const [topicId,content] of [[plain.id,'CHIEF_NO_PROJECT'],[unbound.id,'CHIEF_DIRECT_UNBOUND']]) {
    const start = dst.trace().length
    dst.respond('received-'+content)
    await dst.rpc('send-topic-message',{topicId,content})
    await waitUntil(()=>dst.query('SELECT running FROM topics WHERE id=?',topicId)[0].running===0,18000,'chief settled')
    const trace = dst.trace().slice(start)
    assert.ok(trace.some(f=>f.method==='session/new' && f.params.cwd===cwd),'chief uses migration cwd')
    assert.ok(dst.prompts().at(-1).includes(content),'new chief input')
    assert.equal(dst.query("SELECT content FROM topic_messages WHERE topic_id=? AND role='assistant' ORDER BY seq DESC LIMIT 1",topicId)[0]?.content,'received-'+content)
    if (topicId===unbound.id) {
      assert.equal(dst.query('SELECT active_config_id FROM topics WHERE id=?',topicId)[0].active_config_id,catalog)
      assert.ok(trace.some(f=>f.method==='session/set_config_option' && f.params.configId==='model' && f.params.value===direct.model),'ACP selected catalog model')
    }
  }
  assert.equal(dst.prompts().length,5)
  t.diagnostic('chief replied in private cwd for plain and unbound topics, target catalog model confirmed in ACP frames')
  const {agent:extra}=await dst.rpc('save-agent',{name:'Target',harness:'kimi-acp',model:'local-a',systemPrompt:'new-role'})
  await dst.rpc('save-agent',{id:extra.id,name:'Edited'})
  await dst.stop()
  await dst.boot()
  await dst.login(password)
  assert.equal(readAgent(extra.id).name,'Edited')
  assert.equal(readAgent(extra.id).system_prompt,'new-role')
  assert.equal(dst.query('SELECT content FROM documents WHERE id=?',doc.id)[0].content,doc.content)
  assert.ok(dst.query('SELECT count(*) n FROM topic_messages WHERE topic_id=?',topic.id)[0].n>=97)
  await dst.step('rollback',{point:job,confirm:true})
  await dst.stop()
  await dst.boot(true)
  await dst.login(prior,'old')
  assert.equal((await dst.step('report')).last.result,'rolledBack')
  assert.equal(dst.query('SELECT id FROM topics WHERE id=?',sentinel.id).length,1)
  assert.equal(dst.query('SELECT id FROM topics WHERE id=?',topic.id).length,0)
  t.diagnostic('new agent persisted after reboot, original topic and document readable, rollback restored target sign-in and history')
})
