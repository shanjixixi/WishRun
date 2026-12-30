// Single operator, one bounded staging job. All requests including downloads
// require a same-origin POST. A grant belongs to this process and login only.
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pipeline } from 'node:stream/promises'
import { assertPasswordAcceptable, createLoginLimiter, hashPassword, normalizeUsername, verifyPassword } from './auth.mjs'
import { check, digest, bounded, LIMITS } from './core/migration/archive.mjs'
import { requireSpace } from './core/migration/bundle.mjs'
import { localEnvironment, preflight } from './core/migration/mapping.mjs'
import { migrationState, prepareCandidate, releaseItem, safetyReport } from './core/migration/safety.mjs'
import { candidateHash, consumeCode, discard, handoff, jobDir, migrationStatus, rollbackCandidate } from './core/migration/restore.mjs'

const lifetime = 30 * 60 * 1000
function run(job,input) {
  return new Promise((resolve,reject) => {
    const {SystemRoot,USERNAME} = process.env
    const child = fork(new URL('./core/migration/worker.mjs',import.meta.url),[],{
      execArgv:['--max-old-space-size=384'], stdio:['ignore','ignore','ignore','ipc'],
      env:{ SystemRoot, USERNAME, HOME:input.dir, USERPROFILE:input.dir, TMPDIR:input.dir, TEMP:input.dir },
      timeout:20 * 60 * 1000, windowsHide:true,
    })
    let result
    child.on('message',x=>{ result=x })
    child.once('error',reject)
    child.once('exit',code=>{
      if (code === 0 && result?.value) resolve(result.value)
      else reject({missing:result?.missing,assetMessage:result?.assetMessage,migrationReason:result?.reason || 'invalid'})
    })
    child.send({job,input})
  })
}

function requireLocal(req) {
  check(req.headers.origin,'local')
  const origin = new URL(req.headers.origin)
  const loop = ['127.0.0.1','localhost','[::1]'].includes(origin.hostname) &&
    ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
  check(req.method==='POST' && origin.host === req.headers.host && origin.origin === req.headers.origin &&
    (loop || req.socket.encrypted && origin.protocol==='https:') && req.headers['x-wishrun-migration']==='1','local')
}

export function createMigrationRoutes({core,dataDir,sendJson,readJsonBody}) {
  const db = core.db
  const limiter = createLoginLimiter()
  let busy = false, grant, job, timer, closing = false
  const binder = req => digest(JSON.stringify([req.headers.cookie,db.getAuthConfig(),req.headers.origin]))
  const isGranted = req => grant && grant.expires > Date.now() && grant.key === req.headers['x-wishrun-grant'] && grant.owner === binder(req)
  const revision = () => digest(JSON.stringify(db.db.prepare('SELECT total_changes() AS n,(SELECT data_version FROM pragma_data_version) AS v').get()))
  function idle() {
    const work = core.orchestrator?.inFlightWork?.()
    check(!work?.cards && !work?.topics && !db.db.prepare('SELECT 1 FROM todo_queue UNION ALL SELECT 1 FROM topic_queue LIMIT 1').get(),'busy')
  }
  async function clear() {
    clearTimeout(timer)
    const previous = job
    job = null
    if (previous?.ready) core.orchestrator?.prepareReplacement?.(false)
    if (previous) await discard(dataDir,previous.id)
  }
  function ready() {
    job.ready = true
    job.expires = Date.now()+lifetime
    expire()
    core.orchestrator?.prepareReplacement?.(true)
    return {scheduled:true,job:job.id}
  }
  function expire() {
    clearTimeout(timer)
    if (!job) return
    timer = setTimeout(()=>{
      if (busy) return expire()
      void clear().catch(()=>{})
    }, Math.max(1000,job.expires-Date.now()))
    timer.unref()
  }
  function make() {
    check(!job,'conflict')
    const id = randomUUID()
    const dir = jobDir(dataDir,id)
    job = {id,dir,file:join(dir,'backup.wrbackup'),expires:Date.now()+lifetime}
    expire()
    return job
  }

  async function act(req,res,action) {
    requireLocal(req)
    const auth = db.getAuthConfig()
    const status = () => ({login:auth.enabled, scheduled:!!job?.ready, imported:!!migrationState(db), last:migrationStatus(dataDir).last?.result})
    if (action==='status') return status()
    if (action!=='authorize') check(isGranted(req),'expired')
    const body = action==='upload' ? {} : await readJsonBody(req)
    if (action==='authorize') {
      check(!limiter.check('access').locked,'rate')
      limiter.begin('access')
      const owner = binder(req)
      const valid = typeof body.password==='string' && body.password.length <= 256 &&
        (auth.enabled ? await verifyPassword(body.password,auth.passwordHash) : consumeCode(dataDir,body.password))
      if (!valid) { limiter.fail('access'); check(false,'authorize') }
      limiter.succeed('access')
      check(owner===binder(req),'expired')
      grant = {owner,key:randomUUID(),expires:Date.now()+lifetime}
      return {...status(),grant:grant.key,job:job?.id}
    }
    check(isGranted(req),'expired')
    if (action==='cancel') { check(!job || job.id===body.job,'conflict'); await clear(); return status() }
    if (action==='report') {
      const {last,points} = migrationStatus(dataDir)
      return {safety:safetyReport(db,localEnvironment(core)),last,points,job:job?.id}
    }
    check(!job?.ready,'conflict')
    if (action==='release') {
      releaseItem(db,body,localEnvironment(core))
      return {safety:safetyReport(db,localEnvironment(core))}
    }
    if (action==='export' || action==='upload' || action==='rollback') {
      const {dir,file,id} = make()
      try {
        if (action==='rollback') {
          check(body.confirm === true && migrationStatus(dataDir).points.includes(body.point),'conflict')
          idle()
          rollbackCandidate(dataDir,id,body.point)
          job.rollback = true
          job.hash = candidateHash(dataDir,id)
          return {...status(),...ready()}
        }
        mkdirSync(dir,{mode:0o700})
        if (action==='upload') {
          const size = Number(req.headers['content-length'])
          check(Number.isSafeInteger(size) && size>0 && size<=LIMITS.upload,'limit')
          requireSpace(dir,size)
          await pipeline(req,bounded(size),createWriteStream(file,{flags:'wx',mode:0o600}))
          check(statSync(file).size === size && isGranted(req),'expired')
          job.uploaded = true
          return {job:id}
        }
        const {password,scope,cloudflare,allowMissing} = body
        const report = await run('export',{dir,dataDir,password,scope,cloudflare:cloudflare===true,allowMissing:allowMissing===true})
        check(isGranted(req),'expired')
        job.download = true
        return {...report,job:id}
      } catch (err) { await clear(); throw err }
    }
    check(job && body.job===job.id && job.expires>Date.now(),'conflict')
    const {dir,file,id} = job
    if (action==='download' && job.download) {
      // With Content-Length the client can finish before res.end(). Hold one
      // chunk until discard completes so the next request cannot race cleanup.
      let last
      try {
        res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="backup.wrbackup"','Content-Length':statSync(file).size})
        await pipeline(createReadStream(file),async function* (chunks) {
          for await (const chunk of chunks) {
            if (last) yield last
            last = chunk
          }
        },res,{end:false})
      } finally { await clear() }
      res.end(last)
      return null
    }
    if (action==='preflight' && job.uploaded && !job.info) {
      try {
        const info = await run('import',{dir,password:body.password})
        unlinkSync(file)
        check(isGranted(req),'expired')
        const staged = new DatabaseSync(join(dir,'candidate','infinite-code.sqlite'),{readOnly:true})
        try {
          const report = preflight(staged,localEnvironment(core),info)
          Object.assign(job,{info,report,hash:candidateHash(dataDir,id),revision:revision()})
          return {job:id,report}
        } finally { staged.close() }
      } catch (err) { await clear(); throw err }
    }
    if (action==='confirm' && job.report) {
      const {info,report} = job
      check(body.replace===true && (info.scope!=='strict' || body.strictAccepted===true),'conflict')
      const login = auth.enabled || report.login ? auth : {
        username:normalizeUsername(body.username),passwordHash:await hashPassword(assertPasswordAcceptable(body.newPassword)),sessionDays:7,
      }
      check(isGranted(req),'expired')
      const env = localEnvironment(core)
      idle()
      check(job.revision===revision() && job.hash === candidateHash(dataDir,id) && report.environment === digest(JSON.stringify(env)),'changed')
      try {
        prepareCandidate({dir:join(dir,'candidate'),info,env,input:body,dataDir,auth:login,id})
        job.hash = candidateHash(dataDir,id)
        return {...status(),...ready()}
      } catch (err) { await clear(); throw err }
    }
    check(false,'conflict')
  }

  return {
    get pending() { return !!job?.ready },
    async handle(req,res,path) {
      res.setHeader('Cache-Control','no-store')
      if (busy || closing) return sendJson(res,409,{ok:false,reason:'busy'})
      busy = true
      try {
        const result = await act(req,res,path.slice('/api/migrations/'.length))
        if (result) sendJson(res,200,{ok:true,...result})
      } catch (err) {
        if (res.headersSent || res.destroyed) return res.destroy()
        const reason = err?.migrationReason || (err?.code==='ENOSPC'?'space':'invalid')
        const code = ['local','authorize','expired'].includes(reason) ? 403 : reason==='rate' ? 429 :
          ['busy','changed','conflict','held'].includes(reason) ? 409 : reason==='limit' ? 413 : reason==='space' ? 507 : 400
        sendJson(res,code,{ok:false,reason,missing:err?.missing,message:err?.assetMessage})
      } finally { busy = false }
    },
    async close() {
      closing = true
      clearTimeout(timer)
      if (!job?.ready) await clear()
    },
    handoff() { if (closing && job?.ready) handoff(dataDir,job) },
  }
}
