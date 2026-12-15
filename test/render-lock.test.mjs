// Keep these checks in the npm test glob, using private locks for the probes.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { acquireRenderLock, waitFor } from './helpers/real-render.mjs'

const helper = new URL('./helpers/real-render.mjs', import.meta.url)

test('render-lock 每个启动 Chromium 的用例都须通过 renderTest 注册', () => {
  const dir = new URL('.', import.meta.url)
  for (const file of readdirSync(dir).filter(name => name.endsWith('.test.mjs'))) {
    const source = readFileSync(new URL(file, dir), 'utf8')
    // Check the registration preceding each launch, including mixed test files.
    let registration
    for (const call of source.matchAll(/^\s*(renderTest|test(?:\.\w+)?)\s*\(|\blaunchChromium\s*\(/gm)) {
      if (call[1]) registration = call[1]
      else assert.equal(registration, 'renderTest', `test/${file} 启动 Chromium 的用例必须由 renderTest 注册`)
    }
  }
})

function isolatedLock(t) {
  const root = mkdtempSync(join(tmpdir(), 'ic-lock-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return join(root, 'render.lock')
}

test('render-lock 互斥等待可取消，超时包含持有者，迟到释放不误删继任者', async t => {
  const dir = isolatedLock(t)
  const release = await acquireRenderLock({ dir })
  const [owner] = readdirSync(dir)
  await assert.rejects(acquireRenderLock({ dir, timeoutMs: 20 }), err => {
    t.diagnostic(err.message)
    return err.message.includes('20ms') && err.message.includes(owner) && err.message.includes(dir)
  })
  await assert.rejects(acquireRenderLock({ dir, signal: AbortSignal.abort() }), { name: 'AbortError' })
  release()
  const next = await acquireRenderLock({ dir })
  const [successor] = readdirSync(dir)
  release()
  assert.deepEqual(readdirSync(dir), [successor])
  next()
  assert.equal(existsSync(dir), false)
})

test('render-lock 进程退出释放锁，SIGKILL 后按死亡 PID 接管', async t => {
  const dir = isolatedLock(t)
  const run = code => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { acquireRenderLock } from '${helper}'
    await acquireRenderLock({ dir: process.argv[1] })
    ${code}
  `, dir], { timeout: 5000 })
  assert.equal(run('process.exit(17)').status, 17)
  assert.equal(existsSync(dir), false)
  const killed = run("process.kill(process.pid, 'SIGKILL')")
  if (process.platform === 'win32') assert.notEqual(killed.status, 0, 'TerminateProcess exits without a POSIX signal')
  else assert.equal(killed.signal, 'SIGKILL')
  assert.ok(readdirSync(dir)[0].startsWith(killed.pid + '-'))
  const release = await acquireRenderLock({ dir, timeoutMs: 1000 })
  release()
  assert.equal(existsSync(dir), false)
})

test('render-lock 持有者 PID 仍在使用也能接管过期锁', async t => {
  const dir = isolatedLock(t)
  mkdirSync(join(dir, `${process.pid}-${Date.now() - 180_000}-expired`), { recursive: true })
  const release = await acquireRenderLock({ dir, timeoutMs: 1000 })
  release()
  assert.equal(existsSync(dir), false)
})

test('render-lock waitFor 超时报告最后的假值或异常，致命错误立即抛出', async t => {
  for (const [fn, expected] of [
    [() => false, 'last result=false'],
    [() => null, 'last result=null'],
    [() => undefined, 'last result=undefined'],
    [() => { throw new Error('page disappeared') }, 'last error=Error: page disappeared'],
  ]) {
    await assert.rejects(waitFor(fn, 0, 'probe'), err => {
      t.diagnostic(err.message.split('\n')[0])
      return err.message.includes('probe') && err.message.includes(expected)
    })
  }
  const fatal = Object.assign(new Error('fatal'), { fatal: true })
  await assert.rejects(waitFor(() => { throw fatal }, 'fatal'), err => err === fatal)
  assert.equal(await waitFor(() => 'ready', 'page'), 'ready')
})

test('render-lock waitFor 取消后中断求值与轮询，不再调用条件', { timeout: 2000 }, async () => {
  const controller = new AbortController()
  const reason = new Error('render cancelled')
  const pending = waitFor(() => new Promise(() => {}), 'pending evaluation', controller.signal)
  controller.abort(reason)
  await assert.rejects(pending, err => err === reason)
  let calls = 0
  await assert.rejects(waitFor(() => ++calls, 5000, 'already cancelled', controller.signal), err => err === reason)
  assert.equal(calls, 0)

  const polling = new AbortController()
  const waiting = waitFor(() => { ++calls; return false }, 'polling', polling.signal)
  process.nextTick(() => polling.abort(reason))
  await assert.rejects(waiting, err => err === reason)
  assert.equal(calls, 1)
})

test('render-lock IC_RENDER_LOCK_WAIT_MS 覆盖排队上限并拒绝无效值', async t => {
  const dir = isolatedLock(t)
  const original = process.env.IC_RENDER_LOCK_WAIT_MS
  const release = await acquireRenderLock({ dir })
  try {
    process.env.IC_RENDER_LOCK_WAIT_MS = '15'
    await assert.rejects(acquireRenderLock({ dir }), /after 15ms waiting for render lock/)
    for (const value of ['0', '-1', '1.5', 'NaN', '2147483647']) {
      process.env.IC_RENDER_LOCK_WAIT_MS = value
      await assert.rejects(acquireRenderLock({ dir }), /IC_RENDER_LOCK_WAIT_MS/)
    }
  } finally {
    release()
    if (original === undefined) delete process.env.IC_RENDER_LOCK_WAIT_MS
    else process.env.IC_RENDER_LOCK_WAIT_MS = original
  }
})

test('render-lock renderTest 透传 only 和 todo 选项', t => {
  const env = { ...process.env, TMPDIR: isolatedLock(t) }
  mkdirSync(env.TMPDIR)
  if (process.platform === 'win32') env.TEMP = env.TMPDIR
  delete env.NODE_TEST_CONTEXT
  const result = spawnSync(process.execPath, ['--test-reporter=tap', '--test-only', '--input-type=module', '-e', `
    import { renderTest } from '${helper}'
    renderTest('selected', { only: true, todo: 'option forwarded' }, async () => {})
    renderTest('unselected', {}, () => { throw new Error('only ignored') })
  `], { env, encoding: 'utf8', timeout: 5000 })
  assert.equal(result.status, 0, result.stderr + result.stdout)
  assert.match(result.stdout, /selected # TODO option forwarded/)
  assert.doesNotMatch(result.stdout, /unselected/)
})
