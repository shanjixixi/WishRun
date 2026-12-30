// @tier integration @area merge ops todos settings
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createTestAdmission, manifestDigest } from '../src/core/test-admission.mjs'
import { runDeterministicTestGate } from '../src/core/gate-runner.mjs'
import { runWithTempCli } from '../scripts/run-with-temp.mjs'
import { runsInParallel } from '../scripts/test-tracks.mjs'
import { createFileGate, waitUntil } from './helpers/deterministic.mjs'
import { git, head, setup } from './helpers/merge-kernel.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const runner = new URL('../scripts/run-tests.mjs', import.meta.url).href
const deterministic = new URL('./helpers/deterministic.mjs', import.meta.url).href
const driver = `import { runTestSuite } from ${JSON.stringify(runner)}
process.exitCode = await runTestSuite(process.argv.slice(1), { repoRoot: process.cwd() })`
const clean = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(NODE_TEST|IC_|INFINITE_CODE_|GIT_)/.test(key)))

function host(t, options = {}) {
  const { root, defer } = tempDir(t, 'ic-k542-test-')
  const env = { ...clean(), IC_GATE_DIRECTORY: join(root, 'budget'), INFINITE_CODE_HOST_PRESSURE_GUARD: '0' }
  const open = () => createTestAdmission({ env, pollMs: 10, ...options })
  const gate = open()
  gate.save({ testWorkerBudget: 3 })
  return { root, defer, env, open, gate }
}

function childRunner(cwd, env, args) {
  const proc = spawn(process.execPath, ['--input-type=module', '-e', driver, ...args], {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  proc.stdout.on('data', line => { out += line })
  proc.stderr.on('data', line => { out += line })
  return { proc, closed: once(proc, 'close'), output: () => out }
}

test('#542 主程定向入口限制原生 --test 的并发，子文件沿用本场，结束退票', { timeout: 25_000 }, async t => {
  const { gate, root, env, defer } = host(t)
  gate.save({ testWorkerBudget: 1 })
  const hold = createFileGate(root, 'native')
  const files = ['one', 'two', 'three'].map(name => {
    const file = join(root, name + '.test.mjs')
    writeFileSync(file, `import { test } from 'node:test'
import { appendFileSync, existsSync, mkdirSync, rmdirSync, writeFileSync } from 'node:fs'
import { waitUntil } from ${JSON.stringify(deterministic)}
test('native', async () => {
  mkdirSync('only-one')
  try {
    if (process.env.IC_GATE_WORKER !== '1') throw Error('missing authorization')
    appendFileSync('sessions', process.env.IC_GATE_SESSION + '\\n')
    writeFileSync('native.ready', 'ready')
    await waitUntil(() => existsSync('native.release'))
  } finally { rmdirSync('only-one') }
})
`)
    return file
  })
  const running = runWithTempCli(['--card', '542', '--', process.execPath, '--test', '--test-concurrency=30', ...files],
    { env, cwd: root, tempBase: root, stdio: 'ignore' })
  defer(async () => { hold.release(); await running })
  await hold.waitReady()
  assert.equal(gate.status().active.limit, 1)
  assert.equal(gate.status().active.groups, 1)
  hold.release()
  assert.equal(await running, 0)
  const ids = readFileSync(join(root, 'sessions'), 'utf8').trim().split('\n')
  assert.equal(ids.length, 3)
  assert.match(ids[0], /^[a-f0-9-]{36}$/)
  assert.equal(new Set(ids).size, 1)
  assert.equal(gate.status().active, null)
  const admission = await gate.acquire({ signal: t.signal })
  try {
    const result = await runDeterministicTestGate({
      command: 'node --test --test-concurrency=30 one.test.mjs two.test.mjs three.test.mjs',
      cwd: root, env, admission, tempBase: root, signal: t.signal,
    })
    assert.equal(result.exitCode, 0, result.outputTail)
    assert.deepEqual(readFileSync(join(root, 'sessions'), 'utf8').trim().split('\n').slice(3), Array(3).fill(admission.env.IC_GATE_SESSION))
  } finally { admission.release() }
})

test('#542 实跑三轨六个文件，同时在场的进程组与文件数均不超预算', { timeout: 30_000 }, async t => {
  const { gate, root, env, defer } = host(t)
  const parallel = runsInParallel()
  const limit = parallel ? 3 : 1
  gate.save({ testWorkerBudget: limit })
  const tiers = ['unit', 'integration', 'render']
  const gates = tiers.map(tier => createFileGate(root, tier))
  const files = tiers.flatMap(tier => [1, 2].map(index => {
    const file = tier + index + '.test.mjs'
    writeFileSync(join(root, file), `// @tier ${tier}
import { test } from 'node:test'
import { existsSync, mkdirSync, rmdirSync, writeFileSync } from 'node:fs'
import { waitUntil } from ${JSON.stringify(deterministic)}
test('slot', async () => {
  const tier = process.env.IC_TEST_TIER
  if (tier !== '${tier}') throw Error('wrong tier')
  mkdirSync(tier + '.lock')
  try {
    writeFileSync(tier + '.ready', String(process.pid))
    await waitUntil(() => existsSync(tier + '.release'), { timeoutMs: 18_000 })
  } finally { rmdirSync(tier + '.lock') }
})
`)
    return file
  }))
  const run = childRunner(root, env, files)
  defer(async () => { for (const handle of gates) handle.release(); await run.closed })
  const live = gates.slice(0, limit)
  await Promise.all(live.map(handle => handle.waitReady({ signal: t.signal })))
  assert.equal(new Set(live.map(handle => handle.readReady())).size, limit)
  assert.equal(gate.status().active.groups, limit)
  for (const handle of gates) handle.release()
  assert.equal((await run.closed)[0], 0, run.output())
  assert.ok(gates.every(handle => handle.isReady()))
  assert.equal(gate.status().active, null)
})

test('#542 两个真实工作树使用不同 TMPDIR；在飞运行器死亡后保留孤儿组，组退出后重启者才放行', {
  skip: process.platform === 'win32' && 'POSIX process groups', timeout: 45_000,
}, async t => {
  const { root, defer, env, open, gate } = host(t)
  const repo = join(root, 'a')
  const other = join(root, 'b')
  mkdirSync(join(repo, 'test/contracts'), { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  const file = 'test/worker.test.mjs'
  const hold = createFileGate(root, 'held')
  hold.nodeWaitCommand({ maxMs: 25_000 })
  const started = join(root, 'started')
  writeFileSync(join(repo, file), `// @tier integration
import { writeFileSync } from 'node:fs'
import { test } from 'node:test'
test('worker', async () => {
  if (process.env.HOLD) await import(process.env.HOLD)
  else writeFileSync(process.env.STARTED, 'ran')
})
`)
  writeFileSync(join(repo, 'test/other.test.mjs'), '// @tier integration\n')
  git(repo, 'add', '.')
  git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
  git(repo, 'worktree', 'add', '-q', other)
  const runs = []
  defer(async () => {
    hold.release()
    for (const { proc } of runs) if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGTERM')
    await Promise.all(runs.map(run => run.closed))
  })
  const start = (cwd, name, extra) => {
    const tmp = join(root, name)
    mkdirSync(tmp)
    const run = childRunner(cwd, { ...env, TMPDIR: tmp, ...extra }, [file])
    runs.push(run)
    return run
  }
  const a = start(repo, 'tmp-a', { HOLD: join(root, 'held-wait.cjs') })
  await hold.waitReady()
  assert.equal(gate.status().active.groups, 1)
  const b = start(other, 'tmp-b', { STARTED: started })
  await waitUntil(() => b.output().includes('测试排队第 1 位'), { label: 'different working tree queued' })
  const died = once(a.proc, 'exit')
  a.proc.kill('SIGKILL')
  await died
  const reboot = open()
  assert.equal(reboot.status().waiting[0].reason, 'running')
  assert.equal(existsSync(started), false)
  hold.release()
  assert.equal((await b.closed)[0], 0, b.output())
  assert.equal(readFileSync(started, 'utf8'), 'ran')
  await waitUntil(() => reboot.status().active === null)
  assert.deepEqual(reboot.status().waiting, [])
})

test('#542 真实运行器拒绝预选扩大，嵌套复用已核实的授权，父级归还不抢后继', { timeout: 20_000 }, async t => {
  const { gate, root, env, defer } = host(t)
  const file = join(root, 'one.test.mjs')
  const another = join(root, 'two.test.mjs')
  const didRun = join(root, 'ran')
  writeFileSync(file, "import { writeFileSync } from 'node:fs'\nimport { test } from 'node:test'\ntest('one', () => writeFileSync(process.env.RAN, 'ran'))\n")
  writeFileSync(another, "throw new Error('must not run')\n")
  const current = await gate.acquire({ files: [file], signal: t.signal })
  defer(current.release)
  gate.save({ pauseNewTestGates: true })
  const run = (...args) => childRunner(root, {
    ...env, ...current.env, IC_GATE_MANIFEST: manifestDigest(['one.test.mjs']), RAN: didRun,
  }, args)
  const expanded = run(file, another)
  assert.equal((await expanded.closed)[0], 2, expanded.output())
  assert.equal(existsSync(didRun), false)
  const nested = run(file)
  assert.equal((await nested.closed)[0], 0, nested.output())
  assert.equal(existsSync(didRun), true)
  assert.equal(gate.status().active.limit, 1)
  current.release()
  gate.save({ pauseNewTestGates: false })
  const next = await gate.acquire({ signal: t.signal })
  current.release()
  assert.equal(gate.status().active.limit, 3)
  next.release()
})

test('#542 重启的内核在旧合入组退出前不能清理原候选工作树，其他内核不受影响', { timeout: 20_000 }, async t => {
  const { gate, open, root, env, defer } = host(t)
  const admission = await gate.acquire({ merge: true, mergeRoot: root, signal: t.signal })
  const hold = createFileGate(root, 'candidate')
  const running = runDeterministicTestGate({
    command: hold.nodeWaitCommand({ maxMs: 15_000 }), env, admission, cwd: root, tempBase: root, signal: t.signal,
  })
  defer(async () => { hold.release(); await running; admission.release() })
  await hold.waitReady()
  admission.release()
  const reboot = open()
  let swept = false
  const sweep = reboot.waitForMergeCleanup(root, t.signal).then(() => { swept = true })
  await reboot.waitForMergeCleanup(join(root, 'other'), t.signal)
  assert.equal(swept, false)
  assert.equal(reboot.status().active.draining, true)
  hold.release()
  assert.equal((await running).exitCode, 0)
  await sweep
  assert.equal(reboot.status().active, null)
})

test('#542 平台按预选清单一次申请，rc=2 回退先归还，全量重新领票，正常收尾只释放一次', async t => {
  const { gate } = host(t)
  const steps = []
  const admission = { ...gate, async acquire(options) {
    assert.equal(gate.status().active, null, 'no retained reservation across retry')
    const lease = await gate.acquire(options)
    steps.push(['start', lease.limit])
    return { ...lease, release() { steps.push(['release', gate.status().active.groups]); lease.release() } }
  } }
  const env = await setup(t, { autoMerge: false, coreOptions: { testAdmission: admission } })
  env.ctl.set('affected.rc', 2)
  const built = await env.build('fallback')
  assert.deepEqual(steps, [['start', 1], ['release', 0], ['start', 3], ['release', 0]])
  assert.deepEqual([built.testGate.scope, built.testGate.executed, built.testGate.exitCode], ['full', true, 0])
  assert.equal(gate.status().active, null)
})

test('#542 设置与卡片共用状态，暂停等待超出执行时限再恢复，实际全量只跑一次', { timeout: 35_000 }, async t => {
  let now = 1
  const { gate, open } = host(t, { clock: () => now })
  const env = await setup(t, { autoMerge: false, coreOptions: { testAdmission: gate } })
  const card = await env.approved('pause')
  const executionMs = 1500
  await env.restart({ testGateTimeoutMs: executionMs, drainOnStartup: false })
  await env.core.startupRecovery
  const rpc = (name, patch) => env.core.dispatchRpc(name, patch)
  const saved = await rpc('save-test-gate-settings', { pauseNewTestGates: true, testWorkerBudget: 2, cpuHighPercent: 90 })
  assert.equal(saved.testGate.reason, 'manual')
  assert.equal(open().status().limit, 2)
  assert.equal(open().status().settings.cpuHighPercent, 90)
  await assert.rejects(rpc('save-test-gate-settings', { cpuLowPercent: 95 }), /无效/)
  const merging = env.o.mergeBuild({ todoId: card.id })
  await waitUntil(() => env.todo(card.id).progress.includes('测试排队第 1 位'))
  const queued = performance.now()
  now += 2401_000
  await waitUntil(() => env.todo(card.id).progress.includes('10 分钟'))
  await waitUntil(() => performance.now() - queued > executionMs, { label: 'queued longer than the execution timeout' })
  assert.match(env.todo(card.id).progress, /2401 秒.*暂停/)
  const status = (await rpc('get-test-gate-status')).testGate
  assert.deepEqual(status.waiting.map(row => [row.merge, row.reason, row.position]), [[true, 'manual', 1]])
  assert.equal(env.ctl.fullRuns(), 0)
  await rpc('save-test-gate-settings', { pauseNewTestGates: false })
  await merging
  assert.equal(env.ctl.fullRuns(), 1)
  assert.equal(env.todo(card.id).phase, 'done')
  assert.equal(env.todo(card.id).progress, '')
  assert.equal(gate.status().active, null)
})

test('#542 整趟列车共用一张合入票，乘客同见进展，只对最终合并提交跑一次全量', { timeout: 45_000 }, async t => {
  const { gate } = host(t)
  const env = await setup(t, { autoMerge: false, coreOptions: { testAdmission: gate } })
  const cards = [await env.approved('lead'), await env.approved('rider')]
  gate.save({ pauseNewTestGates: true })
  const train = Promise.all(cards.map(card => env.o.mergeBuild({ todoId: card.id })))
  try {
    await waitUntil(() => cards.every(card => env.todo(card.id).progress.includes('测试排队第 1 位')), { signal: t.signal })
    assert.deepEqual(gate.status().waiting.map(row => row.merge), [true])
    assert.equal(env.ctl.fullRuns(), 0)
  } finally { gate.save({ pauseNewTestGates: false }) }
  await train
  const landed = head(env.repo)
  assert.deepEqual(env.ctl.runs().filter(line => line.startsWith('full ')), ['full ' + landed])
  for (const { id } of cards) {
    const { phase, reviewSha, testGate } = env.todo(id)
    assert.deepEqual([phase, testGate.headSha, testGate.merge.sha, testGate.exitCode], ['done', reviewSha, landed, 0])
  }
})

for (const action of ['取消', '提交改变', '工作树变脏']) {
  test('#542 放行前' + action + '撤票，合入拒绝，测试命令没有启动', async t => {
    const { gate } = host(t)
    const env = await setup(t, { autoMerge: false, coreOptions: { testAdmission: gate } })
    const card = await env.approved('verify')
    const before = head(env.repo)
    gate.save({ pauseNewTestGates: true })
    const merging = env.o.mergeBuild({ todoId: card.id }).catch(error => error)
    await waitUntil(() => gate.status().waiting.length === 1)
    if (action === '取消') await env.o.cancelBuild({ todoId: card.id })
    else {
      if (action === '提交改变') env.commit(card.worktreePath, 'changed.txt')
      else writeFileSync(join(card.worktreePath, 'dirty.txt'), 'changed')
      gate.save({ pauseNewTestGates: false })
    }
    const failure = await merging
    assert.ok(failure instanceof Error)
    if (action !== '取消') assert.match(failure.message, /工作树 HEAD/)
    assert.equal(env.ctl.fullRuns(), 0)
    assert.equal(head(env.repo), before)
    assert.equal(gate.status().waiting.length, 0)
    assert.equal(gate.status().active, null)
  })
}

test('#542 门禁超时清理后才能转移授权；重复释放无效', { timeout: 20_000 }, async t => {
  const { gate, root, env } = host(t)
  const admission = await gate.acquire({ signal: t.signal })
  const hold = createFileGate(root, 'timeout')
  try {
    const running = runDeterministicTestGate({
      command: hold.nodeWaitCommand(), admission, env, cwd: root, tempBase: root, timeoutMs: 1500, signal: t.signal,
    })
    await hold.waitReady()
    assert.equal(gate.status().active.groups, 1)
    assert.equal((await running).exitCode, 124)
    assert.equal(gate.status().active.groups, 0)
  } finally {
    hold.release()
    admission.release()
  }
  assert.equal(gate.status().active, null)
})
