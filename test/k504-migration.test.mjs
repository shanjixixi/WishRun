// @tier integration @area ops
import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { tempDir } from './helpers/temp-dir.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { storeAttachment } from '../src/attachments.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { exportBundle, importBundle } from '../src/core/migration/bundle.mjs'
import { bounded, readManifest, unseal } from '../src/core/migration/archive.mjs'
import { canonical } from '../src/core/migration/assets.mjs'
import { credentials } from '../src/core/remote-access/common.mjs'

const password = randomUUID()
const setup = t => {
  const { root } = tempDir(t,'ic-k504-data-')
  const dataDir = join(root,'source')
  const src = openCoreDb({ dataDir })
  createSessionRuntime({ dataDir, adapters: {} }).close()
  const secret = randomUUID()
  src.db.prepare('UPDATE settings SET auth_secret=?,auth_password_hash=?,notifications_json=?').run(randomUUID(), secret, JSON.stringify({serverchan:{key: secret},feishu:{secret}}))
  src.db.prepare('INSERT INTO quota_providers(id,provider,api_key,created_at,updated_at) VALUES(?,?,?,1,1)').run('quota-id','example', secret)
  src.db.prepare('UPDATE agents SET system_prompt=? WHERE id=?').run('prompt ' + secret, 'agent-chief')
  src.createTopic({ title:'first' })
  const att = storeAttachment({ db: src, dataDir, originalName: 'sample.txt', buffer: Buffer.from('hello ' + secret) })
  credentials(dataDir).write(secret,true)
  src.close()
  const stage = () => {
    const dir = join(root,randomUUID())
    mkdirSync(dir)
    return dir
  }
  return { dataDir, stage, secret, att }
}

test('#504 scopes project live snapshots and exclude file bytes and free text in strict mode', async t => {
  const { stage, dataDir, secret } = setup(t)
  for (const scope of ['full','redacted','strict']) {
    const dir = stage()
    const cloudflare = scope === 'full'
    const result = await exportBundle({ dataDir, dir, scope, password, cloudflare })
    const file = join(dir,'backup.wrbackup')
    assert.ok(!readFileSync(file).includes(secret))
    const {manifest,files} = await unseal(file,password,stage())
    assert.equal(!!manifest.private, cloudflare)
    assert.equal(manifest.options.credentials, cloudflare)
    assert.equal(result.files, scope === 'strict' ? 0 : 1)
    const all = [Buffer.from(JSON.stringify(manifest)), ...[...files.values()].map(p=>readFileSync(p))]
    assert.equal(all.some(b=>b.includes(secret)), scope !== 'strict')
    if (scope === 'strict') for (const b of all) {
      assert.ok(!b.includes(Buffer.from(secret, 'utf16le')))
      assert.ok(!b.includes(Buffer.from(secret).toString('base64')))
    }
    const core = new DatabaseSync(files.get(manifest.databases[1]), {readOnly:true})
    try {
      assert.equal(core.prepare('SELECT auth_secret FROM settings').get().auth_secret, '')
      assert.equal(core.prepare('SELECT auth_password_hash h FROM settings').get().h, cloudflare ? secret : '')
      assert.equal(core.prepare('SELECT api_key k FROM quota_providers').get()?.k || '', cloudflare ? secret : '')
      assert.equal(core.prepare('SELECT notifications_json n FROM settings').get().n.includes(secret),cloudflare)
    } finally { core.close() }
    const recovered = await importBundle({dir,password})
    assert.equal(recovered.counts.topics,scope === 'strict' ? 0 : 1)
    assert.equal(credentials(join(dir,'candidate')).read(), cloudflare ? secret : '')
    for (const bad of [{formatVersion:2},{source:{...manifest.source,version:'100.0.0'}},{databases:manifest.databases.map(d=>({...d,userVersion:99}))}]) {
      assert.throws(()=>readManifest(Buffer.from(JSON.stringify({...manifest,...bad}))), /version/)
    }
  }
})

test('#504 authentication precedes parsing and supplied file names cannot escape', async t => {
  const { stage, dataDir } = setup(t)
  const dir = stage()
  await exportBundle({dataDir,dir,password})
  const file = join(dir,'backup.wrbackup')
  for (const corrupt of [false,true]) {
    const bad = stage()
    const copy = join(bad,'backup.wrbackup')
    copyFileSync(file,copy)
    if (corrupt) {
      const data = readFileSync(copy)
      data[data.length-1] ^= 1
      writeFileSync(copy,data)
    }
    await assert.rejects(importBundle({dir:bad,password:corrupt ? password : randomUUID()}))
    assert.throws(()=>readFileSync(join(bad,'candidate','infinite-code.sqlite')), { code:'ENOENT' })
  }
  for (const p of ['..','x/../y','/etc/hosts','x\\y','x/','a//b','D:/foo','com1.txt','a/b.','a:z','nul']) assert.throws(()=>canonical(p))
  assert.equal(canonical('A/e\u0301'),canonical('a/é'))
  assert.throws(()=>readManifest(Buffer.from('{"a":1,"a":2}')))
  await assert.rejects(async () => { for await (const _ of bounded(2)(Readable.from([Buffer.alloc(2),Buffer.alloc(1)]))) {} }, /limit/)
  if (process.platform !== 'win32') {
    const skills = join(dataDir,'skills')
    symlinkSync(dir,skills,'dir')
    await assert.rejects(exportBundle({dataDir,dir:stage(),password}))
  }
})

import { mapPrefix, agentReport } from '../src/core/migration/mapping.mjs'
import { hashPassword } from '../src/auth.mjs'
import { prepareCandidate, migrationState } from '../src/core/migration/safety.mjs'
import { jobDir, candidateHash, handoff, startMigration, rollbackCandidate, migrationStatus } from '../src/core/migration/restore.mjs'
import { assertNoPendingRestore, migrationTrial } from '../src/core/restore-marker.mjs'

test('#504 path components, Windows input, model fallback and gateway risk', t => {
  const {root} = tempDir(t,'ic-k504-map-')
  const rules = [{from:'C:\\Code',to:root},{from:'C:\\Code\\sub',to:join(root,'nested')}]
  assert.equal(mapPrefix('C:\\Code\\sub\\a',rules,'win32'),join(root,'nested','a'))
  assert.equal(mapPrefix('C:\\Code2\\a',rules,'win32'),'')
  assert.equal(mapPrefix('C:\\Code\\..\\a',rules,'win32'),'')
  assert.throws(()=>mapPrefix('C:\\Code\\a',[...rules,{from:'C:\\Code',to:join(root,'other')}],'win32'))
  const row = {model_configs_json:JSON.stringify([
    {harness:'none',model:'pinned',baseUrl:'http://127.0.0.1:8808',profile:'missing'},
    {harness:'installed',model:'other'},
  ])}
  const result = agentReport(row,[{id:'installed',installed:true,models:['pinned']}])
  assert.equal(result.configs[0].suggestion,'installed')
  for (const issue of ['cli','profile','loopback']) assert.ok(result.configs[0].issues.includes(issue))
  assert.ok(result.configs[1].issues.includes('model'))
})

test('#504 a cut between DBs, an interrupted trial, normal startup and explicit rollback restore a complete generation',async t=>{
  const {dataDir,att} = setup(t)
  const login = {username:'operator',sessionDays:7,passwordHash:await hashPassword(password)}
  const stage = async () => {
    const id = randomUUID()
    const dir = jobDir(dataDir,id)
    mkdirSync(dir)
    await exportBundle({dataDir,dir,password})
    const info = await importBundle({dir,password})
    prepareCandidate({dir:join(dir,'candidate'),dataDir,info,env:[],input:{},auth:login,id})
    return id
  }
  const schedule = (id,rollback=false)=>handoff(dataDir,{id,rollback,hash:candidateHash(dataDir,id),expires:Date.now()+120000})
  const live = att.attachment.localPath
  const original = readFileSync(live)
  const first = await stage()
  writeFileSync(live,'prior')
  schedule(first)
  let injected = false
  await startMigration(dataDir,{onStep(name){ if (name==='kernel.sqlite') {injected = true; throw Error()} }})
  assert.ok(injected)
  assert.equal(migrationStatus(dataDir).last.result,'recovered')
  assert.equal(readFileSync(live,'utf8'),'prior')
  writeFileSync(live,original)
  const second = await stage()
  writeFileSync(live,'prior')
  schedule(second)
  assert.ok(await startMigration(dataDir))
  migrationTrial(dataDir,false)
  assert.throws(()=>assertNoPendingRestore(dataDir))
  await startMigration(dataDir)
  assert.equal(readFileSync(live,'utf8'),'prior')
  writeFileSync(live,original)
  const third = await stage()
  writeFileSync(live,'prior')
  schedule(third)
  await (await startMigration(dataDir)).healthy()
  assert.deepEqual(readFileSync(live),original)
  let db = openCoreDb({dataDir})
  assert.equal(migrationState(db).id,third)
  assert.equal(db.getAuthConfig().username,'operator')
  db.close()
  const rollback = randomUUID()
  rollbackCandidate(dataDir,rollback,third)
  schedule(rollback,true)
  await (await startMigration(dataDir)).healthy()
  assert.equal(migrationStatus(dataDir).last.result,'rolledBack')
  assert.equal(readFileSync(live,'utf8'),'prior')
  db = openCoreDb({dataDir})
  assert.equal(migrationState(db),null)
  db.close()
})


import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { issueCode } from '../src/core/migration/restore.mjs'
test('#504 local migration requires reauthorization, no anonymous downloads, single use and cancel',async t=>{
  const {root,defer} = tempDir(t,'ic-k504-api-')
  const dataDir = join(root,'data')
  const core = createCoreEngine({dataDir,workspaceDir:join(root,'workspace')})
  defer(()=>core.dispose())
  createSessionRuntime({dataDir,adapters:{}}).close()
  const server = createStandaloneServer({core})
  defer(()=>server.close())
  const origin = 'http://127.0.0.1:' + (await server.listen(0)).port
  const headers = {origin,'x-wishrun-migration':'1','content-type':'application/json'}
  const call = async (action,body={},h=headers)=>fetch(origin+'/api/migrations/'+ action,{method:'POST',headers:h,body:JSON.stringify(body)})
  assert.equal((await call('export',{password})).status,403)
  assert.equal((await call('status',{}, {origin})).status,403)
  const code = issueCode(dataDir)
  const authorize = await (await call('authorize',{password:code})).json()
  assert.ok(authorize.grant)
  assert.equal((await call('authorize',{password:code})).status,403)
  headers['x-wishrun-grant'] = authorize.grant
  // Keep the compressed archive larger than one file stream chunk.
  storeAttachment({db:core.db,dataDir,originalName:'sample.txt',buffer:Buffer.from(randomBytes(160*1024).toString('base64'))})
  const exported = await (await call('export',{password,scope:'full'})).json()
  assert.ok(exported.job,exported.reason)
  // Observe cleanup at the server's finish event, before network scheduling
  // can hide a race between the completed download and the next request.
  const staging = jobDir(dataDir,exported.job)
  const expected = readFileSync(join(staging,'backup.wrbackup'))
  const finished = Promise.withResolvers()
  server.server.on('request',(req,res)=>{
    if (req.url === '/api/migrations/download') res.once('finish',()=>finished.resolve(existsSync(staging)))
  })
  const file = await call('download',{job:exported.job})
  assert.equal(file.status,200)
  assert.equal(Number(file.headers.get('content-length')),exported.bytes)
  const received = Buffer.from(await file.arrayBuffer())
  assert.equal(received.byteLength,exported.bytes)
  assert.ok(received.equals(expected))
  assert.equal(await finished.promise,false,'staging must be gone when the download finishes')
  const repeated = await call('download',{job:exported.job})
  assert.equal(repeated.status,409)
  assert.equal((await repeated.json()).reason,'conflict')
  const upload = await call('upload',{bad:1})
  assert.equal(upload.status,200)
  const uploaded = await upload.json()
  assert.ok(uploaded.job)
  const preflight = await call('preflight',{job:uploaded.job,password})
  assert.equal(preflight.status,400)
  const error = await preflight.json()
  assert.equal(error.ok,false)
  assert.equal(error.reason,'invalid')
  assert.equal(existsSync(jobDir(dataDir,uploaded.job)),false)
  assert.ok(!JSON.stringify(error).includes(password))
  assert.equal((await call('cancel')).status,200)
  assert.equal(migrationStatus(dataDir).pending,false)
})


import { createArtifactService } from '../src/core/artifacts.mjs'
import { createSkillLibrary } from '../src/core/skill-library.mjs'
import { saveProjectAvatar } from '../src/project-avatars.mjs'
import { releaseItem, assertAgent, safetyReport } from '../src/core/migration/safety.mjs'
import { unlinkSync } from 'node:fs'

test('#504 source inventory includes avatar, both artifact versions and skills, requires waiver for absent files',async t=>{
  const {stage,dataDir,att}=setup(t)
  const db=openCoreDb({dataDir})
  const project=db.createProject({name:'Picture'})
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
  saveProjectAvatar({db,dataDir,projectId:project.id,buffer:png,originalName:'avatar.png'})
  const avatar=db.db.prepare('SELECT avatar_file FROM projects WHERE id=?').get(project.id).avatar_file
  const skills=createSkillLibrary({dataDir})
  skills.writeGlobalSkill({name:'probe',description:'sample',content:'notes'})
  skills.reviewGlobalSkill({name:'probe',status:'approved'})
  const inbox='skills/.inbox/td-demo/inbox'
  mkdirSync(join(dataDir,inbox),{recursive:true})
  writeFileSync(join(dataDir,inbox,'SKILL.md'),'pending')
  const artifacts=createArtifactService({db,dataDir})
  const sourceDir=stage()
  writeFileSync(join(sourceDir,'index.html'),'first')
  const {id}=await artifacts.publish({sourceDir,title:'Preview'})
  writeFileSync(join(sourceDir,'index.html'),'second')
  await artifacts.publish({sourceDir,title:'Preview',artifactId:id})
  db.close()
  unlinkSync(att.attachment.localPath)
  await assert.rejects(exportBundle({dir:stage(),dataDir,password}),e=>e.migrationReason==='missing' && e.missing.length===1)
  const dir=stage()
  await exportBundle({dir,dataDir,password,allowMissing:true})
  const report=await importBundle({dir,password})
  assert.equal(report.missing,1)
  const dst=join(dir,'candidate')
  assert.deepEqual(readFileSync(join(dst,'project-avatars',avatar)),png)
  assert.equal(readFileSync(join(dst,inbox,'SKILL.md'),'utf8'),'pending')
  assert.equal(createSkillLibrary({dataDir:dst}).listGlobalSkills()[0].status,'pending')
  for(const n of ['1','2']) for(const rel of ['files/index.html','archive.zip']){
    const path=join('artifacts',id,n,rel)
    assert.deepEqual(readFileSync(join(dst,path)),readFileSync(join(dataDir,path)))
  }
})

test('#504 release requires the full route and future schedule, route changes revoke approval',async t=>{
  const {stage,dataDir}=setup(t)
  const src=openCoreDb({dataDir})
  const agent=src.saveAgent({name:'Test',harness:'kimi-acp',model:'missing'})
  const topic=src.createTopic({title:'Timer'})
  src.setTopicExecutor(topic.id,agent.id)
  src.enqueueTopicMessage(topic.id,'queued user request',{role:'executor',agentId:agent.id,deferredChatLog:true})
  src.appendWakeLog({topicId:topic.id,status:'pending',wakeKey:'example',summary:'old wake'})
  const rule=src.saveSchedule({target:'topic',topicId:topic.id,agentId:agent.id,frequency:'daily',enabled:true})
  const expired=src.saveSchedule({target:'topic',topicId:topic.id,agentId:agent.id,frequency:'once',runAtIso:'2000-01-01T00:00:00Z',enabled:true})
  const off=src.saveSchedule({target:'topic',topicId:topic.id,agentId:agent.id,frequency:'daily',enabled:false})
  src.close()
  const dir=stage(), id=randomUUID()
  await exportBundle({dir,dataDir,password})
  const info=await importBundle({dir,password})
  const env=[{id:'kimi-acp',installed:true,models:['present']}]
  const auth={username:'demo',passwordHash:await hashPassword(password),sessionDays:7}
  const candidate=join(dir,'candidate')
  prepareCandidate({dir:candidate,dataDir,info,env,auth,id,input:{}})
  const db=openCoreDb({dataDir:candidate})
  try {
    const release=(kind,item,models=[])=>releaseItem(db,{kind,id:item,confirm:true,verified:true,job:id},[{...env[0],models}])
    assert.throws(()=>assertAgent(db,db.getAgent(agent.id)),{status:409})
    assert.throws(()=>release('agent',agent.id),/mapping/)
    assert.throws(()=>release('timer',rule.id))
    const report=safetyReport(db,env)
    assert.equal(report.timers.length,2)
    assert.equal(db.listTopicQueue(topic.id).length,0)
    assert.equal(db.listWakeLog()[0].status,'held')
    const message=report.parked.find(x=>x.kind==='topic_queue')
    const wake=report.parked.find(x=>x.kind==='wake_log')
    assert.throws(()=>release('requeue',message.id))
    assert.throws(()=>release('requeue',wake.id))
    release('discard',wake.id)
    release('agent',agent.id,['missing'])
    assertAgent(db,db.getAgent(agent.id))
    release('requeue',message.id)
    assert.throws(()=>release('requeue',message.id))
    assert.equal(db.listTopicQueue(topic.id).length,1)
    assert.equal(db.getTopic(topic.id).queuePaused,true)
    release('timer',rule.id)
    assert.ok(db.getSchedule(rule.id).nextRunAt>Date.now())
    assert.throws(()=>release('timer',expired.id),/expired/)
    assert.throws(()=>release('timer',off.id))
    assert.ok(!db.getSchedule(off.id).enabled && !db.getSchedule(expired.id).enabled)
    db.saveAgent({id:agent.id,modelConfigs:[{harness:'kimi-acp',model:'different'}]})
    assert.throws(()=>assertAgent(db,db.getAgent(agent.id)),{status:409})
  } finally {db.close()}
})
