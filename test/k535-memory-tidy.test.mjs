// @tier integration @area knowledge runtime
import assert from 'node:assert/strict'
import test from 'node:test'
import { createOrchestrator, openCoreDb } from '../src/core/index.mjs'
import { buildTidyUpPrompt, snapshotMemoriesForTidy, validateTidyUpOps } from '../src/core/memory-ops.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { DEFAULT_MEMORY_TIDY_TIMEOUT_MS, RUN_TIMEOUT_MS } from '../src/shared/limits.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import { createDeferredGate, waitUntil } from './helpers/deterministic.mjs'

const preview = { scope: 'global', dryRun: true, background: true }
function setup(t, { init = false, stuck = false } = {}) {
  const originalTimeout = process.env.INFINITE_CODE_MEMORY_TIDY_TIMEOUT_MS
  delete process.env.INFINITE_CODE_MEMORY_TIDY_TIMEOUT_MS
  t.after(() => {
    if (originalTimeout === undefined) delete process.env.INFINITE_CODE_MEMORY_TIDY_TIMEOUT_MS
    else process.env.INFINITE_CODE_MEMORY_TIDY_TIMEOUT_MS = originalTimeout
  })
  const { root, defer } = tempDir(t, 'ic-k535-tidy-')
  const ready = createDeferredGate({ open: !init })
  const reply = createDeferredGate()
  const cancellation = createDeferredGate({ open: !stuck })
  let now = Date.now()
  const adapter = {
    onUpdate(fn) { this.update = fn },
    async createSession() { await ready.enter() },
    async prompt(sessionId, text) {
      this.text = text
      const response = await reply.enter()
      if (response) this.update({ sessionId, type: 'text.delta', text: response })
      return { stopReason: response ? 'end_turn' : 'cancelled' }
    },
    async cancel() { await cancellation.enter(); reply.releaseOne() },
  }
  const runtime = createSessionRuntime({ dataDir: root, adapter, log: {} })
  defer(() => runtime.close())
  const core = createOrchestrator({
    dataDir: root, workspaceDir: root, runtime, clock: () => now, log: {}, startupRecovery: false,
  })
  defer(() => core.dispose())
  defer(() => { ready.release(); cancellation.release(); reply.release() })
  const { db, dispatchRpc: rpc } = core
  db.saveAgent({ id: 'agent-chief', name: '星图总管', modelConfigs: [{ harness: 'hermes-acp', model: 'atlas-flash', effort: 'high' }] })
  for (let i = 0; i < 8; i++) db.saveMemory({ title: '同一排期', content: '快照正文，排期已完成。', scope: 'global' })
  const snapshots = snapshotMemoriesForTidy(db.listMemories({ status: 'approved', archived: 'exclude' }))
  const status = () => rpc('get-memory-tidy-status')
  const start = (opts = {}) => rpc('tidy-memories', { ...preview, ...opts })
  const idle = () => waitUntil(async () => (await status()).status === 'idle', { label: 'tidy released' })
  return { db, root, runtime, rpc, start, status, idle, ready, cancellation, reply, adapter, snapshots, advance(ms) { now += ms } }
}

test('重复预览取得同一进度，初始化和分析分阶段，取消不误停下一轮', async t => {
  const f = setup(t, { init: true })
  const { runId, status, startedAt } = await f.start()
  assert.equal(status, 'preparing')
  await f.ready.waitEntered()
  assert.equal((await f.status()).status, 'waiting_engine')
  f.ready.release()
  await f.reply.waitEntered()
  f.advance(3500)
  const active = await f.start()
  assert.equal(active.inProgress, true)
  assert.equal(active.runId, runId)
  assert.equal(active.startedAt, startedAt)
  assert.equal(active.elapsedMs, 3500)
  assert.equal(active.status, 'analyzing')
  assert.equal(active.candidates, 8)
  assert.equal(active.canCancel, true)
  assert.equal(active.timeoutMs, DEFAULT_MEMORY_TIDY_TIMEOUT_MS)
  assert.deepEqual([active.agentId, active.agentName, active.harness, active.model, active.effort],
    ['agent-chief', '星图总管', 'hermes-acp', 'atlas-flash', 'high'])
  assert.equal(f.reply.enteredCount, 1)
  const res = await f.rpc('cancel-memory-tidy', { runId })
  assert.equal(res.status, 'idle')
  assert.equal(res.cancelled, true)
  assert.equal(res.lastRun.outcome, 'cancelled')
  assert.equal(res.lastRun.modified, false)
  assert.deepEqual(res.held, [])
  assert.equal(f.db.getKv('maintenance_turns'), null)
  const next = await f.start()
  assert.notEqual(next.runId, runId)
  assert.equal((await f.rpc('cancel-memory-tidy', { runId })).cancelled, false)
  await f.reply.waitEntered(2)
  f.reply.release('[]')
  await f.idle()
  assert.equal((await f.status()).lastRun.outcome, 'empty')
})

test('整理分析可越过 120 秒工具句柄边界，到 3 分钟才超时且不写入', async t => {
  const f = setup(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.equal(RUN_TIMEOUT_MS, 120_000)
  assert.equal(DEFAULT_MEMORY_TIDY_TIMEOUT_MS, 3 * 60_000)
  const done = f.start({ background: false })
  await f.reply.waitEntered()
  for (const ms of [RUN_TIMEOUT_MS, DEFAULT_MEMORY_TIDY_TIMEOUT_MS - RUN_TIMEOUT_MS - 1]) {
    f.advance(ms)
    t.mock.timers.tick(ms)
    assert.equal((await f.status()).status, 'analyzing')
  }
  f.advance(1)
  t.mock.timers.tick(1)
  const result = await done
  assert.equal(result.outcome, 'timeout')
  assert.equal(result.modified, false)
  assert.equal(result.elapsedMs, DEFAULT_MEMORY_TIDY_TIMEOUT_MS)
  assert.equal((await f.status()).status, 'idle')
})

test('环境配置和单次参数只覆盖整理时限，非法配置回退到默认值', async t => {
  const f = setup(t)
  for (const [value, options, expected] of [
    ['240000', {}, 240_000],
    ['240000', { timeoutMs: 750 }, 750],
    ['invalid', {}, DEFAULT_MEMORY_TIDY_TIMEOUT_MS],
  ]) {
    process.env.INFINITE_CODE_MEMORY_TIDY_TIMEOUT_MS = value
    const run = await f.start(options)
    assert.equal(run.timeoutMs, expected)
    assert.equal((await f.rpc('cancel-memory-tidy', { runId: run.runId })).cancelled, true)
  }
})

for (const hang of ['stop', 'waitForStop']) test(`${hang} 永不返回，停止共用 5 秒，未确认期间仍拒绝重开`, async t => {
  const f = setup(t, { stuck: hang === 'stop' })
  const gate = hang === 'stop' ? f.cancellation : createDeferredGate()
  if (hang === 'waitForStop') {
    t.mock.method(f.runtime, 'stop', async () => ({ ok: true }))
    t.mock.method(f.runtime, 'waitForStop', () => gate.enter())
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { runId } = await f.start({ timeoutMs: 600 })
  await f.reply.waitEntered()
  if (hang === 'waitForStop') t.mock.timers.tick(600)
  const stopping = f.rpc('cancel-memory-tidy', { runId })
  await gate.waitEntered()
  const state = await f.status()
  assert.equal(state.status, 'stopping')
  assert.equal(state.canCancel, false)
  t.mock.timers.tick(5000)
  const { lastRun, held, status } = await stopping
  assert.equal(status, 'idle')
  assert.equal(lastRun.outcome, hang === 'stop' ? 'cancelled' : 'timeout')
  assert.equal(lastRun.stopUnconfirmed, true)
  assert.equal(lastRun.stopEvidence, 'unconfirmed')
  assert.match(lastRun.message, /未修改任何记忆.*确认已停止/)
  const sid = held[0].sessionId
  assert.ok(f.runtime.getSession(sid))
  assert.equal(held[0].acknowledgeable, true)
  await assert.rejects(f.start(), { status: 409 })
  await assert.rejects(f.rpc('confirm-maintenance-stopped', { kind: 'tidy', sessionId: 'wrong' }), { status: 409 })
  assert.equal(f.reply.enteredCount, 1)
  await f.rpc('confirm-maintenance-stopped', { kind: 'tidy', sessionId: sid })
  assert.equal(f.runtime.getSession(sid), null)
  assert.equal(f.db.getKv('maintenance_turns'), null)
  gate.release()
  const next = f.start({ background: false })
  await f.reply.waitEntered(2)
  f.reply.release('[]')
  assert.equal((await next).ok, true)
})

test('无会话/记录、无在跑回合的陈旧占位可释放，旧回包不能覆盖新预览', async t => {
  const f = setup(t)
  const lost = Promise.withResolvers()
  const run = t.mock.method(f.runtime, 'run', () => lost.promise)
  const first = f.start({ background: false })
  const sid = f.db.getKv('maintenance_turns').tidy.sessionId
  f.runtime.remove(sid)
  f.db.deleteKv('maintenance_turns')
  run.mock.restore()
  const current = await f.start()
  assert.equal((await first).outcome, 'stale')
  assert.equal(current.lastRun.modified, false)
  assert.equal(current.lastRun.outcome, 'stale')
  await f.reply.waitEntered()
  f.db.deleteKv('maintenance_turns')
  lost.resolve({ status: 'completed' })
  assert.equal((await f.start()).runId, current.runId, 'a missing record alone cannot evict a live turn')
  assert.ok(f.db.getKv('maintenance_turns').tidy)
  f.advance(current.timeoutMs + 1)
  assert.equal((await f.status()).status, 'stopping')
  await f.idle()
  assert.equal((await f.status()).lastRun.outcome, 'timeout')
  assert.equal(f.reply.enteredCount, 1)
})

test('引擎异常和格式错误释放占位，保留脱敏失败信息', async t => {
  const f = setup(t)
  const create = t.mock.method(f.runtime, 'createSession', () => { throw new Error('offline') })
  const failure = await f.start()
  assert.equal(failure.ok, false)
  assert.match(failure.message, /offline/)
  assert.equal((await f.status()).status, 'idle')
  create.mock.restore()
  const retry = f.start({ background: false })
  await f.reply.waitEntered()
  f.reply.release('not JSON')
  const bad = await retry
  assert.equal(bad.outcome, 'invalid')
  assert.equal(bad.modified, false)
  assert.equal((await f.status()).lastRun.outcome, 'invalid')
  assert.equal(f.db.getKv('maintenance_turns'), null)
})

test('交互预览逐条验证 why 与枚举，脱敏后连同执行者和原文标题入库，应用不二次调用引擎', async t => {
  const f = setup(t)
  const [a, b, c] = f.snapshots
  const why = '该次排期已完成。'
  const retire = { op: 'retire', ref: a.ref, reason: 'done', why }
  const merge = { op: 'merge', refs: [b.ref, c.ref], keep: b.ref, reason: 'duplicate', why: '两条说明相同。' }
  assert.match(buildTidyUpPrompt(f.snapshots), /why.*120.*快照.*不得新增事实/)
  const invalid = [{ ...retire, why: null }, { ...retire, why: ' ' }, { ...retire, why: '长'.repeat(121) },
    { ...retire, why: undefined }, { ...merge, reason: 'other' }]
  const check = validateTidyUpOps(invalid, f.snapshots, { requireWhy: true })
  assert.equal(check.skipped.length, invalid.length)
  assert.deepEqual(check.accepted, [])
  const secret = 'sk-' + 'x'.repeat(24)
  const { runId } = await f.start()
  await f.reply.waitEntered()
  f.reply.release(JSON.stringify([...invalid, retire, { ...merge, why: merge.why + '\n' + secret }]))
  await f.idle()
  const { lastRun, planId } = await f.status()
  assert.equal(lastRun.outcome, 'preview')
  assert.equal(lastRun.requestedModel, 'atlas-flash')
  assert.equal(lastRun.skippedCount, invalid.length)
  assert.equal(lastRun.runId, runId)
  assert.notEqual(planId, runId)
  assert.equal(lastRun.modified, false)
  assert.equal(lastRun.operations[0].why, why)
  assert.equal(lastRun.operations[1].why, merge.why + ' <redacted>')
  assert.equal(lastRun.operations[1].keepTitle, b.title)
  assert.equal(f.db.getMemory(a.id).archivedAt, 0)
  const result = await f.rpc('tidy-memories', { scope: 'global', dryRun: false, planId })
  assert.equal(result.modified, true)
  assert.equal(result.archivedCount, 2)
  assert.equal(result.applied[0].why, why)
  assert.equal(result.applied[1].reason, 'duplicate')
  assert.deepEqual(result.applied[1].archivedIds, [c.id])
  assert.equal(f.reply.enteredCount, 1)
  await assert.rejects(f.rpc('tidy-memories', { scope: 'global', dryRun: false, planId }), { status: 409 })
  const reopened = openCoreDb({ dataDir: f.root })
  try {
    const runs = reopened.listMemoryTidyRuns()
    assert.deepEqual(runs.map(r => r.outcome), ['applied', 'preview'])
    assert.equal(runs[0].operations[0].title, a.title)
    assert.equal(runs[0].operations[1].why, lastRun.operations[1].why)
    assert.equal(runs[0].agentName, '星图总管')
    assert.equal(runs[0].model, 'atlas-flash')
    for (const value of [secret, planId, '快照正文']) assert.equal(JSON.stringify(runs).includes(value), false)
  } finally { reopened.close() }
})

test('确认只记录实际归档，预览后变化的条目不误报为已执行', async t => {
  const f = setup(t)
  const [a, b] = f.snapshots
  await f.start()
  await f.reply.waitEntered()
  f.reply.releaseOne(JSON.stringify([a, b].map(row => ({ op: 'retire', ref: row.ref, reason: 'done', why: '排期已完成。' }))))
  await f.idle()
  f.db.saveMemory({ id: a.id, content: '更新后的排期' })
  const { planId } = await f.status()
  // #539 旧的逐项漂移处理仍由无计划接口测试覆盖。新确认必须先拒绝整批，再重新扫描。
  await assert.rejects(f.rpc('tidy-memories', { scope: 'global', planId, dryRun: false }), { status: 409 })
  assert.equal(f.db.getMemory(b.id).archivedAt, 0)
  assert.equal((await f.status()).lastRun.outcome, 'rejected')
  const retry = f.start({ background: false })
  await f.reply.waitEntered(2)
  const fresh = snapshotMemoriesForTidy(f.db.listMemories()).find(row => row.id === b.id)
  f.reply.release(JSON.stringify([{ op: 'retire', ref: fresh.ref, reason: 'done', why: '排期已完成。' }]))
  const result = await f.rpc('tidy-memories', { scope: 'global', planId: (await retry).planId, dryRun: false })
  assert.equal(result.driftedCount, 0)
  assert.equal(result.archivedCount, 1)
  assert.deepEqual((await f.status()).lastRun.operations.map(op => op.id), [b.id])
  assert.equal(f.db.getMemory(a.id).archivedAt, 0)
  assert.ok(f.db.getMemory(b.id).archivedAt)
  await f.rpc('undo-memory-history', { historyId: result.operations[0].historyId })
  assert.equal(f.db.getMemory(b.id).archivedAt, 0)
})

test('整理执行记录写失败时，归档与修订必须一起回滚', async t => {
  const f = setup(t)
  const [row] = f.snapshots
  await f.start()
  await f.reply.waitEntered()
  f.reply.release(JSON.stringify([{ op: 'retire', ref: row.ref, reason: 'done', why: '排期已完成。' }]))
  await f.idle()
  const { planId } = await f.status()
  const rev = f.db.getMemoryRevision()
  f.db.db.exec(`CREATE TEMP TRIGGER reject_audit BEFORE UPDATE ON kv_state
    WHEN NEW.key = 'memory_tidy_runs' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`)
  await assert.rejects(f.rpc('tidy-memories', { scope: 'global', planId, dryRun: false }), /audit unavailable/)
  assert.equal(f.db.getMemory(row.id).archivedAt, 0)
  assert.equal(f.db.getMemoryRevision(), rev)
  assert.equal((await f.status()).status, 'idle')
})

test('前台 RPC 也跳过缺少 why 的建议，客户端不能关闭校验', async t => {
  const f = setup(t)
  const [row] = f.snapshots
  const task = f.rpc('tidy-memories', { dryRun: false, requireWhy: false })
  await f.reply.waitEntered()
  f.reply.release(JSON.stringify([{ op: 'retire', ref: row.ref, reason: 'stale' }]))
  const result = await task
  assert.equal(result.modified, false)
  assert.equal(result.skipped[0].reason, 'invalid_why')
  assert.equal(f.db.getMemory(row.id).archivedAt, 0)
})
