// Only for an explicitly named, existing instance. No implicit production fallback.
import { parseArgs } from 'node:util'
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { acquireDataDirLock, readLockFile, LOCK_FILENAME } from '../src/lock.mjs'
import { assertNoPendingRestore } from '../src/core/restore-marker.mjs'
import { migrationStatus, issueCode, rollbackCandidate, candidateHash, handoff, startMigration } from '../src/core/migration/restore.mjs'

let lock
try {
  const { values:v } = parseArgs({options:{
    'data-dir':{type:'string'}, authorize:{type:'boolean'}, status:{type:'boolean'}, resume:{type:'boolean'}, rollback:{type:'string'},
  }})
  if (!v['data-dir'] || [v.authorize,v.status,v.resume,v.rollback].filter(Boolean).length !== 1) throw Error()
  const root = realpathSync(v['data-dir'])
  if (v.authorize) {
    assertNoPendingRestore(root)
    if (!existsSync(join(root,'infinite-code.sqlite')) || !process.stdout.isTTY) throw Error()
    console.log(issueCode(root))
  } else if (v.status) {
    console.log(JSON.stringify(migrationStatus(root)))
  } else {
    const file = join(root,LOCK_FILENAME)
    if (existsSync(file) && !(Number(readLockFile(file)?.pid)>0)) throw Error()
    lock = acquireDataDirLock(root)
    const status = migrationStatus(root)
    if (v.rollback) {
      assertNoPendingRestore(root)
      if (status.scheduled || !status.points.includes(v.rollback)) throw Error()
      const id = randomUUID()
      rollbackCandidate(root,id,v.rollback)
      handoff(root,{id,hash:candidateHash(root,id),rollback:true,expires:Date.now()+1800000})
      console.log('回滚已安排。请使用原启动命令启动内核。')
    } else {
      if (!status.pending) throw Error()
      await startMigration(root)
      console.log(JSON.stringify(migrationStatus(root)))
    }
  }
} catch {
  console.error('请核对数据目录、恢复状态和内核锁。用法 --data-dir <目录> --status | --authorize（交互终端）| --resume（中断后停机）| --rollback <恢复点编号>（停机）')
  process.exitCode = 2
} finally { lock?.release() }
