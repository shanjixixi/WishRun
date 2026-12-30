// @tier integration
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Worker } from 'node:worker_threads'
import { acquireFullRunLock, FullRunBusyError } from '../scripts/run-tests.mjs'
import { acquireDataDirLock, readLockFile } from '../src/lock.mjs'
import { createFileGate } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

// Only the child pauses, immediately before the real unlink or with the full-run
// heartbeat stopped. The parent and every other contender keep running.
const peer = `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { acquireDataDirLock } from '${new URL('../src/lock.mjs', import.meta.url).href}'
import { acquireFullRunLock } from '${new URL('../scripts/run-tests.mjs', import.meta.url).href}'
import { createFileGate } from '${new URL('./helpers/deterministic.mjs', import.meta.url).href}'
const [root, name] = process.argv.slice(1)
const dir = join(root, 'locks')
const pause = createFileGate(root, 'pause')
const result = createFileGate(root, name)
function block(gate) {
  const until = performance.now() + 90_000
  const word = new Int32Array(new SharedArrayBuffer(4))
  while (!gate.isReleased()) {
    if (performance.now() >= until || !fs.existsSync(root)) throw Error('gate timeout: ' + gate.releasePath)
    Atomics.wait(word, 0, 0, 5)
  }
}
if (name === 'first' || name === 'crash') {
  const unlink = fs.unlinkSync
  fs.unlinkSync = path => {
    if (path === join(dir, 'kernel.lock') && !pause.isReady()) {
      pause.markReady()
      block(pause)
      if (name === 'crash') process.exit(71)
    }
    return unlink(path)
  }
  syncBuiltinESMExports()
}
let release
try {
  if (name === 'full') {
    release = await acquireFullRunLock({ dir })
    pause.markReady()
    block(pause)
  } else {
    release = acquireDataDirLock(dir).release
  }
  result.markReady('held')
  await result.waitReleased({ timeoutMs: 30_000 })
} catch (err) {
  if (err.code !== 'KERNEL_DATADIR_LOCKED') throw err
  result.markReady(err.code)
} finally { release?.() }
`

function setup(t) {
  const { root, defer } = tempDir(t, 'ic-k521-lock-')
  const dir = join(root, 'locks')
  const pause = createFileGate(root, 'pause')
  const start = name => {
    const result = createFileGate(root, name)
    const child = spawn(process.execPath, ['--input-type=module', '-e', peer, root, name], { stdio: 'inherit' })
    const exit = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })))
    defer(async () => {
      pause.release()
      result.release()
      await exit
    })
    return { child, result, exit }
  }
  return { dir, pause, start }
}

function deadPid() {
  const child = spawnSync(process.execPath, ['-e', ''])
  assert.equal(child.status, 0)
  return child.pid
}

for (const reason of ['corrupt', 'dead-pid']) {
  test(`#521 A07 并发接管 ${reason} 锁只有一个赢家，第三方不能进入`, async t => {
    const { dir, pause, start } = setup(t)
    const path = join(dir, 'kernel.lock')
    const seed = acquireDataDirLock(dir, { pid: deadPid() })
    if (reason === 'corrupt') writeFileSync(path, '{')
    const first = start('first')
    await pause.waitReady()
    const second = start('second')
    await second.result.waitReady()
    pause.release()
    await first.result.waitReady()
    const peers = [first, second]
    assert.deepEqual(peers.map(p => p.result.readReady()).sort(), ['KERNEL_DATADIR_LOCKED', 'held'])
    const winner = peers.find(p => p.result.readReady() === 'held')
    const owner = readLockFile(path)
    assert.equal(owner.pid, winner.child.pid)
    seed.release()
    assert.deepEqual(readLockFile(path), owner, '旧持有者释放不能清掉新锁')
    assert.throws(() => acquireDataDirLock(dir), { code: 'KERNEL_DATADIR_LOCKED', holderPid: owner.pid })
    winner.result.release()
    for (const p of peers) assert.equal((await p.exit).code, 0)
    assert.deepEqual(readdirSync(dir), [])
  })
}

test('#521 A07 接管进程在删除截断锁前退出，下一进程仍能接管', async t => {
  const { dir, pause, start } = setup(t)
  mkdirSync(dir)
  writeFileSync(join(dir, 'kernel.lock'), '{')
  const crashed = start('crash')
  await pause.waitReady()
  pause.release()
  assert.equal((await crashed.exit).code, 71)
  const lock = acquireDataDirLock(dir)
  try { assert.equal(lock.recoveredStale.reason, 'corrupt') } finally { lock.release() }
  assert.deepEqual(readdirSync(dir), [])
})

test('#521 A16 默认参数下暂停持有者仍有系统文件锁，第二进程不能进入', async t => {
  const { dir, pause, start } = setup(t)
  const holder = start('full')
  await pause.waitReady()
  const owner = readLockFile(join(dir, 'full-test.lock'))
  const probe = new DatabaseSync(join(dir, owner.lease), { readOnly: true })
  try {
    assert.throws(() => probe.exec('PRAGMA schema_version'), err => (err.errcode & 255) === 5)
  } finally { probe.close() }
  await assert.rejects(acquireFullRunLock({ dir, timeoutMs: 0 }), FullRunBusyError)
  assert.equal(readLockFile(join(dir, 'full-test.lock')).token, owner.token)
  pause.release()
  holder.result.release()
  assert.equal((await holder.exit).code, 0)
  assert.equal(existsSync(dir), false)
})

test('#521 A16 暂停超过 60 次观察，恢复后仍独占，退出后等待者接管', async t => {
  const { dir, pause, start } = setup(t)
  const holder = start('full')
  await pause.waitReady()
  const path = join(dir, 'full-test.lock')
  const owner = readLockFile(path)
  assert.equal(owner.pid, holder.child.pid)
  let polls = 0
  let resumed = false
  const release = await acquireFullRunLock({
    dir, pollMs: 5, timeoutMs: 30_000,
    onWait({ holderPid }) {
      if (resumed) return
      assert.equal(holderPid, holder.child.pid)
      assert.deepEqual(readLockFile(path), owner)
      if (++polls === 62) pause.release()
      if (holder.result.isReady()) {
        resumed = true
        holder.result.release()
      }
    },
  })
  try {
    assert.ok(resumed, `未等持有者恢复和释放就接管了锁，轮询 ${polls} 次`)
    assert.equal((await holder.exit).code, 0)
    assert.equal(readLockFile(path).pid, process.pid)
  } finally { release() }
  assert.equal(existsSync(dir), false)
})

test('#521 A16 持锁线程退出而 PID 仍存活，旧实例的票不阻塞接管', async t => {
  const { root, defer } = tempDir(t, 'ic-k521-thread-')
  const dir = join(root, 'locks')
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads')
    import(workerData.runner).then(async ({ acquireFullRunLock }) => {
      await acquireFullRunLock({ dir: workerData.dir })
      parentPort.postMessage(process.pid)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    })
  `, { eval: true, workerData: { dir, runner: new URL('../scripts/run-tests.mjs', import.meta.url).href } })
  defer(() => worker.terminate())
  assert.deepEqual(await once(worker, 'message'), [process.pid])
  await worker.terminate()
  const path = join(dir, 'full-test.lock')
  const previous = readLockFile(path)
  assert.equal(previous.pid, process.pid)
  const release = await acquireFullRunLock({ dir, pollMs: 5, stalledPolls: 3, timeoutMs: 10_000 })
  try { assert.notEqual(readLockFile(path).token, previous.token) } finally { release() }
  assert.equal(existsSync(dir), false)
})
