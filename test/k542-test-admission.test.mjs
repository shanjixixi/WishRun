// @tier unit @area merge ops
import assert from 'node:assert/strict'
import { unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { cpuCounters, sampleCpu } from '../src/core/host-pressure.mjs'
import { createTestAdmission, gateSettings, gateWaitText, limitNodeTestArgs, testGateDirectory, testWorkerLimit } from '../src/core/test-admission.mjs'
import { fullRunRenderSlots, planTracks, runsInParallel } from '../scripts/test-tracks.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import { waitUntil } from './helpers/deterministic.mjs'

const counters = (total, idle) => ({ cores: 1, total, idle })
const defaults = gateSettings()

test('#542 机器全部 CPU 的累计时间取差；异常、中间区、时钟回拨和采样中断不拼接持续窗口', () => {
  const times = { idle: 5, user: 4, nice: 3, sys: 2, irq: 1 }
  assert.deepEqual(cpuCounters(() => [{ times }, { times }]), { cores: 2, total: 30, idle: 10 })
  for (const read of [() => [], () => [{ times: {} }], () => [{ times: { ...times, sys: -1 } }], () => { throw Error('no data') }]) {
    assert.equal(cpuCounters(read), null)
  }
  let cpu = sampleCpu(null, counters(100, 10), 0, defaults)
  for (let i = 1; i <= 9; i++) cpu = sampleCpu(cpu, counters(100 * (i + 1), 10), i * 1000, defaults)
  assert.equal(cpu.paused, false)
  const mid = sampleCpu(cpu, counters(1100, 40), 10_000, defaults)
  assert.deepEqual([mid.busy, mid.since, mid.paused], [70, null, false])
  for (const [sample, now] of [[null, 10_000], [counters(900, 5), 10_000], [counters(1100, 10), 7000],
    [counters(1100, 10), 16_000], [counters(1100, 200), 10_000]]) {
    const bad = sampleCpu({ ...cpu, paused: true }, sample, now, defaults)
    assert.deepEqual([bad.busy, bad.since, bad.paused], [null, null, true])
  }
})

test('#542 自适应按核数、内存和最大值取小值，配置覆盖受校验，与私有 TMPDIR 无关', () => {
  const limit = (cores, gib, settings = defaults) => testWorkerLimit(settings, { cores, memory: gib * 2 ** 30 })
  assert.deepEqual([limit(10, 24), limit(2, 1), limit(24, 12), limit(64, 128)], [7, 1, 4, 12])
  assert.equal(limit(8, 16, gateSettings({ cpuPercent: 50, memoryPerWorkerMiB: 8192 })), 2)
  assert.equal(limit(8, 16, gateSettings({ testWorkerBudget: 2 }, { IC_TEST_WORKER_BUDGET: '3' })), 3)
  assert.equal(gateSettings({}, { IC_TEST_PAUSE: '1' }).pauseNewTestGates, true)
  for (const bad of [{ cpuLowPercent: 85 }, { cpuHighMs: -1 }, { memoryPerWorkerMiB: 0 }, { testWorkerBudget: 1.5 }, { pauseNewTestGates: '0' }]) {
    assert.throws(() => gateSettings(bad), RangeError)
  }
  assert.equal(testGateDirectory({ TMPDIR: 'a' }), testGateDirectory({ TMPDIR: 'b' }))
})

const files = ['unit', 'integration', 'render'].flatMap(tier => Array.from({ length: 11 }, (_, i) => tier + i))
const tierOf = file => file.replace(/\d+$/, '')
const concurrency = track => Number(track.args.find(arg => arg.startsWith('--test-concurrency=')).split('=')[1])

test('#564 全量只在大核、准入七个进程且有三个自动槽时让一个单元进程给渲染', () => {
  const workers = ({ cores = 10, gib = 24, env = {}, fullSuite = true, budget } = {}) => {
    const memory = gib * 2 ** 30
    const limit = budget ?? testWorkerLimit(defaults, { cores, memory })
    const fullSlots = fullRunRenderSlots({ env, cpus: cores, memBytes: memory })
    return planTracks({ files, flags: [], fullSuite }, tierOf, { env, cores, limit, fullSlots }).map(concurrency)
  }
  assert.deepEqual(workers(), [1, 3, 3])
  assert.deepEqual(workers({ fullSuite: false }), [2, 3, 2])
  assert.deepEqual(workers({ cores: 2 }), [1, 1, 1])
  assert.deepEqual(workers({ cores: 8, budget: 7 }), [2, 3, 2])
  assert.deepEqual(workers({ gib: 18 }), [2, 3, 1])
  assert.deepEqual(workers({ budget: 5 }), [2, 2, 1])
  assert.deepEqual(workers({ budget: 8 }), [2, 4, 2])
  assert.deepEqual(workers({ env: { IC_RENDER_GLOBAL_SLOTS: '3' } }), [2, 4, 1])
  assert.deepEqual(workers({ env: { IC_RENDER_SLOTS: '1' } }), [2, 4, 1])
  assert.deepEqual(workers({ env: { IC_RENDER_SLOTS: '3' } }), [2, 3, 2])
  const plan = { files, flags: [], fullSuite: true }
  const options = { cores: 10, limit: 7, env: {} }
  assert.deepEqual(planTracks(plan, tierOf, options).map(concurrency), [2, 4, 1], '没有取得全量槽位')
  const few = files.filter(file => tierOf(file) !== 'render' || file === 'render0')
  assert.deepEqual(planTracks({ ...plan, files: few }, tierOf, { ...options, fullSlots: 3 }).map(concurrency), [2, 4, 1])
})

test('#542 三轨合计、退回单进程、显式并发与选项值均受总上限约束', () => {
  for (const cores of [2, 10, 32]) for (const limit of [1, 2, 3, 4, 7, 15]) {
    const tracks = planTracks({ files, flags: [] }, tierOf, { env: { IC_RENDER_SLOTS: '3' }, cores, limit })
    const workers = tracks.map(concurrency)
    assert.ok(workers.every(n => n >= 1))
    assert.ok((runsInParallel(cores, limit, tracks.length) ? workers.reduce((a, b) => a + b) : Math.max(...workers)) <= limit)
    assert.ok(workers[2] <= 4)
    assert.deepEqual(tracks.flatMap(track => track.files), files)
  }
  const clamp = (...flags) => limitNodeTestArgs(['--test', ...flags], 2).slice(1)
  assert.deepEqual(clamp('--test-concurrency=8', '*.mjs'), ['--test-concurrency=2', '*.mjs'])
  assert.deepEqual(clamp('--test-concurrency', '1'), ['--test-concurrency', '1'])
  assert.deepEqual(clamp('--test-concurrency', '10'), ['--test-concurrency', '2'])
  const values = ['--test-name-pattern', '--test-concurrency=88', '--', '--test-concurrency=99']
  assert.deepEqual(clamp(...values), ['--test-concurrency=2', ...values])
})

function fixture(t) {
  const { root } = tempDir(t, 'ic-k542-host-')
  const dir = join(root, 'budget')
  let now = 0
  let idle = 10
  let sample = counters(100, idle)
  const open = () => createTestAdmission({ env: {}, dir, clock: () => now, readCpu: () => sample, pollMs: 5 })
  const gate = open()
  const advance = busy => {
    now += 1000
    idle += 100 - busy
    sample = counters(100 + now / 10, idle)
    return gate.status()
  }
  return { gate, open, advance, dir }
}

test('#542 受控负载：在飞场继续，85% 满 10 秒停发，中间区保持，65% 满 20 秒才放行队首', async t => {
  const { gate, open, advance } = fixture(t)
  const current = await gate.acquire({ signal: t.signal })
  for (let i = 0; i < 9; i++) assert.equal(advance(85).paused, false)
  assert.equal(advance(85).paused, true)
  assert.ok(gate.status().active)
  const next = open().acquire({ signal: t.signal })
  await waitUntil(() => gate.status().waiting[0]?.reason === 'cpu')
  current.release()
  assert.equal(advance(75).paused, true)
  for (let i = 0; i < 19; i++) assert.equal(advance(65).paused, true)
  assert.equal(advance(70).paused, true)
  for (let i = 0; i < 19; i++) assert.equal(advance(65).paused, true)
  assert.equal(gate.status().active, null)
  assert.equal(advance(65).paused, false)
  const granted = await next
  current.release()
  assert.ok(gate.status().active)
  granted.release()
  assert.equal(gate.status().active, null)
})

test('#542 合入优先，同类有序；最后复核遇内存临界让出，保留队位，取消撤票', async t => {
  const { gate } = fixture(t)
  gate.save({ pauseNewTestGates: true, testWorkerBudget: 5 })
  const cancel = new AbortController()
  let held = false
  const enqueue = async (args, count) => {
    const run = gate.acquire({ signal: t.signal, ...args })
    await waitUntil(() => gate.status().waiting.length === count)
    return { run }
  }
  const first = await enqueue({ files: ['a'] }, 1)
  const removed = await enqueue({ signal: cancel.signal }, 2)
  let checked = 0
  const merge = await enqueue({ merge: true, memory: () => held, verify: () => { held = ++checked === 1 } }, 3)
  const second = await enqueue({ merge: true }, 4)
  assert.deepEqual(gate.status().waiting.map(item => item.merge), [true, true, false, false])
  cancel.abort()
  assert.equal(await removed.run, null)
  assert.equal(gate.status().waiting.length, 3)
  gate.save({ pauseNewTestGates: false })
  const ahead = await second.run
  assert.deepEqual(gate.status().waiting.map(item => item.reason), ['memory', 'running'])
  held = false
  await waitUntil(() => gate.status().waiting[0]?.reason === 'running')
  ahead.release()
  const resumed = await merge.run
  assert.equal(checked, 2)
  assert.equal(resumed.limit, 5)
  resumed.release()
  const last = await first.run
  assert.equal(last.limit, 1)
  last.release()
  assert.match(gateWaitText({ waitedMs: 600_000, position: 2, reason: 'running', busy: 90 }), /第 2 位.*600 秒.*在运行.*90%.*10 分钟/)
})

test('#542 预算库损坏时暂停，不覆盖原记录，不执行回调；复核失败也不遗留队首', async t => {
  const { gate, dir } = fixture(t)
  await assert.rejects(gate.acquire({ verify() { throw Error('changed') } }), /changed/)
  assert.equal(gate.status().waiting.length, 0)
  writeFileSync(join(dir, 'gate.sqlite'), 'bad record')
  const cancel = new AbortController()
  const result = await gate.acquire({ signal: cancel.signal, onWait(wait) {
    assert.equal(wait.reason, 'unknown')
    cancel.abort()
  }, verify() { assert.fail() } })
  assert.equal(result, null)
  assert.equal(gate.status().paused, true)
  unlinkSync(join(dir, 'gate.sqlite'))
  assert.equal(createTestAdmission({ env: {}, dir }).status().reason, 'unknown')
})

test('#542 同一平台命令的兄弟运行器不能各自花一整份预算，子调用不释放父授权', async t => {
  const { gate, dir } = fixture(t)
  const owner = await gate.acquire({ signal: t.signal })
  const nested = createTestAdmission({ env: owner.env, dir, pollMs: 5 })
  const first = await nested.acquire({ signal: t.signal, runner: true })
  let waiting = false
  const second = nested.acquire({ signal: t.signal, runner: true, onWait: wait => { waiting = wait.reason === 'running' } })
  await waitUntil(() => waiting)
  assert.ok(gate.status().active)
  first.release()
  const next = await second
  assert.equal(next.limit, owner.limit)
  next.release()
  assert.ok(gate.status().active)
  owner.release()
  assert.equal(gate.status().active, null)
})
