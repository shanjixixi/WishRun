// @tier integration @area topics schedules
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAutonomyLoops } from '../src/core/entry-loops.mjs'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import { createTopicQueue } from '../src/core/topic-queue.mjs'
import { createDeferredGate } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const now = 1_900_000_000_000
function fixture(t) {
  const { root, defer } = tempDir(t, 'ic-k520-')
  const sessions = new Map()
  const runs = []
  const runtime = {
    createSession(args) {
      const s = { ...args, id: 'session-' + sessions.size }
      sessions.set(s.id, s)
      return s
    },
    getSession: id => sessions.get(id),
    messages: () => ({ messages: [] }),
    run(session_id, prompt, { settlement }) {
      const run = { session_id, run_id: 'run-' + runs.length, settlement, prompt }
      runs.push(run)
      return run
    },
  }
  const boot = () => {
    const core = createOrchestrator({
      dataDir: root, workspaceDir: root, clock: () => now, runtime, log: {},
      startupRecovery: false, drainOnStartup: true, wrappedFailureProbe: { probe: async () => null },
    })
    defer(() => core.dispose())
    return core
  }
  const o = boot()
  const { db } = o
  const { wakeResendMs } = o.saveAutonomy({
    enabled: true, wakeLedger: true, gateResweep: false, stallResweep: false,
    healReopen: false, restartResume: false, detachedLaunch: false,
  })
  const topicId = db.createTopic({ title: '待补发', autopilot: true }).id
  const send = (content, meta) => o.sendTopicMessage({ topicId, content, meta })
  const finish = (kind = 'completed') => o.handleRuntimeEvent({
    type: 'chat.run.' + kind, data: { ...runs.at(-1), ...(kind === 'failed' ? { error: 'internal failure' } : {}) },
  })
  const disable = async () => {
    const { topic } = await o.dispatchRpc('set-topic-autopilot', { topicId, autopilot: false })
    assert.equal(topic.autopilot, false)
  }
  return { o, db, topicId, runs, send, finish, disable, boot, at: now - wakeResendMs - 1000 }
}

// Use the real RPC, SQLite ledger and topic sender. The loop factory lets us hold just the drift read.
function cardResend({ o, db, topicId, at }, { readTodoBaseDrift, sendTopicMessage = o.sendTopicMessage }) {
  const todo = db.createTodo({ projectId: 'p', title: '待合入', topicId, phase: 'review' })
  const wake = db.appendWakeLog({
    topicId, todoId: todo.id, trigger: 'review_approved', phase: todo.phase, status: 'pending', wakeKey: 'resume', at,
  })
  const loops = createAutonomyLoops({
    db, clock: () => now, isStopping: () => false, confirmInterruptedStops() {},
    activeTopicRuns: new Map(), stoppingTopics: new Map(), topicStopPending: () => false,
    topicCompacting: () => false, hasPendingTopicOutbox: () => false, pickAgentByRole: () => null,
    wakeCarrier: () => '', cancelQueuedWakeCopy() {}, readTodoBaseDrift, sendTopicMessage,
  })
  return { wake, tick: loops.tickAutonomy() }
}

for (const [label, change] of [
  ['关闭 AUTO', ctx => ctx.disable()],
  ['归档', async ({ o, topicId }) => assert.equal((await o.dispatchRpc('archive-topic', { topicId })).topic.archived, true)],
  ['已结算', ({ db }, id) => db.updateWakeLog(id, { status: 'settled' })],
  ['账本行删除', ({ db }, id) => db.db.prepare('DELETE FROM wake_log WHERE id = ?').run(id)],
  ['唤醒键变化', ({ db }, id) => db.db.prepare('UPDATE wake_log SET wake_key = ? WHERE id = ?').run('other', id)],
  ['所属话题变化', ({ db }, id) => db.db.prepare('UPDATE wake_log SET topic_id = ? WHERE id = ?').run('other', id)],
  ['所属卡片变化', ({ db }, id) => db.db.prepare('UPDATE wake_log SET todo_id = ? WHERE id = ?').run('other', id)],
  ['卡片关联清空', ({ db }, id) => db.db.prepare('UPDATE wake_log SET todo_id = ? WHERE id = ?').run('', id)],
]) {
  test(`#520 漂移读取期间${label}，直接补发不启动、不消耗尝试次数`, async t => {
    const ctx = fixture(t)
    const { db, topicId, runs } = ctx
    const gate = createDeferredGate()
    const { wake, tick } = cardResend(ctx, { readTodoBaseDrift: () => gate.enter() })
    let before
    try {
      await gate.waitEntered()
      await change(ctx, wake.id)
      before = db.getWakeLog(wake.id)
      assert.equal(runs.length, 0)
    } finally {
      gate.release()
    }
    const result = await tick
    assert.deepEqual([result.wakeLedger.resent, runs.length, db.countTopicMessages(topicId)], [0, 0, 0])
    assert.deepEqual(db.listTopicQueue(topicId), [])
    assert.deepEqual(db.getWakeLog(wake.id), before)
    assert.ok(!db.getTodo(wake.todoId).timeline.some(e => e.kind === 'autonomy.wake.resent'))
  })
}

test('#520 补发等待 outbox 期间关闭 AUTO，恢复后不再入队，人工消息照常直接发送和出队', async t => {
  const ctx = fixture(t)
  const { db, topicId, runs, send, finish } = ctx
  const gate = createDeferredGate()
  const queue = createTopicQueue({
    db, activeTopicRuns: new Map(), stoppingTopics: new Map(), resolveMessageAttachments: () => [],
    hasPendingTopicOutbox: () => !gate.isOpen, flushPendingTopicOutbox: () => gate.enter(),
    topicCompacting: () => false, topicStopPending: () => false,
  })
  const { wake, tick } = cardResend(ctx, { readTodoBaseDrift: async () => null, sendTopicMessage: queue.sendTopicMessage })
  try {
    await gate.waitEntered()
    await ctx.disable()
    assert.equal((await send('人工甲')).queued, false)
    assert.equal((await send('人工乙')).queued, true)
  } finally {
    gate.release()
  }
  assert.equal((await tick).wakeLedger.resent, 0)
  assert.deepEqual(db.getWakeLog(wake.id), wake)
  assert.deepEqual(db.listTopicQueue(topicId).map(q => q.text), ['人工乙'])
  await finish()
  assert.equal(runs.length, 2)
  assert.match(runs[1].prompt, /人工乙/)
  await finish()
  assert.deepEqual(db.listTopicQueue(topicId), [])
})

for (const disableAuto of [false, true]) {
  test(`#520 ${disableAuto ? '关 AUTO 清队列' : '合并出队'}只处理仍匹配的 pending 项`, async t => {
    const ctx = fixture(t)
    const { db, topicId, send, finish, runs } = ctx
    const gate = createDeferredGate()
    const { wake, tick } = cardResend(ctx, { readTodoBaseDrift: () => gate.enter() })
    try {
      await gate.waitEntered()
      await send('占用话题')
    } finally {
      gate.release()
    }
    assert.equal((await tick).wakeLedger.resent, 1)
    assert.equal(db.getWakeLog(wake.id).status, 'pending')
    const enqueue = async wakeKey => {
      const row = db.appendWakeLog({ topicId, wakeKey, trigger: 'schedule', status: 'pending' })
      await send(wakeKey, { automatedWake: true, wakeId: row.id, wakeKey, trigger: row.trigger })
      return row.id
    }
    const stale = await enqueue('失配提醒')
    const delivered = await enqueue('已送提醒')
    assert.deepEqual(db.listTopicQueue(topicId)[0].meta.wakeIds, [wake.id, stale, delivered])
    db.db.prepare('UPDATE wake_log SET wake_key = ? WHERE id = ?').run('changed', stale)
    db.updateWakeLog(delivered, { status: 'delivered' })
    if (disableAuto) await ctx.disable()
    await finish()
    assert.equal(runs.length, disableAuto ? 1 : 2)
    if (!disableAuto) {
      assert.deepEqual(runs[1].settlement.wakeIds, [wake.id])
      assert.doesNotMatch(runs[1].prompt, /失配提醒|已送提醒/)
      await finish()
    }
    assert.deepEqual(db.listTopicQueue(topicId), [])
    assert.deepEqual([stale, delivered, wake.id].map(id => db.getWakeLog(id).status),
      ['pending', 'delivered', disableAuto ? 'dropped' : 'settled'])
  })
}

for (const count of [198, 199, 200, 201]) {
  test(`#520 忙碌话题阻塞 ${count} 条，旧唤醒在有限轮次内只补发一次`, async t => {
    const { o, db, topicId, runs, at, finish } = fixture(t)
    const old = o.saveSchedule({ target: 'topic', topicId, frequency: 'daily' })
    await o.triggerSchedule(old.id, at)
    const id = db.getSchedule(old.id).lastWakeId
    await finish('failed')
    assert.equal(db.getWakeLog(id).status, 'pending')
    const busy = db.createTopic({ title: '忙碌', autopilot: true })
    const later = o.saveSchedule({ target: 'topic', topicId: busy.id, frequency: 'daily' })
    await o.sendTopicMessage({ topicId: busy.id, content: '保持运行' })
    for (let i = 1; i <= count; i++) await o.triggerSchedule(later.id, at + i)
    assert.equal(db.listWakeLog(500, { status: 'pending' }).length, count + 1)
    const sent = []
    for (let i = 0; i < 3; i++) sent.push((await o.tickAutonomy()).wakeLedger.resent)
    assert.deepEqual(sent, count < 200 ? [1, 0, 0] : [0, 1, 0])
    const row = db.getWakeLog(id)
    assert.deepEqual([row.attempts, row.status, runs.length], [2, 'delivered', 3])
    assert.deepEqual(runs.at(-1).settlement.wakeIds, [id])
  })
}

test('#520 重开同一账本后从页首轮转，不遗漏原游标之后的唤醒', async t => {
  const { o, db, topicId, at, boot } = fixture(t)
  const busy = db.createTopic({ title: '暂停', autopilot: true })
  db.updateTopic(busy.id, { queuePaused: true })
  const old = db.appendWakeLog({ topicId, status: 'pending', wakeKey: 'old', at })
  for (let i = 1; i <= 200; i++) {
    db.appendWakeLog({ topicId: busy.id, status: 'pending', wakeKey: 'busy-' + i, at: at + i })
  }
  assert.equal((await o.tickAutonomy()).wakeLedger.resent, 0)
  o.dispose()
  const next = boot()
  assert.equal((await next.tickAutonomy()).wakeLedger.resent, 0)
  assert.equal((await next.tickAutonomy()).wakeLedger.resent, 1)
  assert.equal(next.db.getWakeLog(old.id).status, 'delivered')
})

test('#520 同毫秒跨页，页首新增、游标行移除后仍能扫到末行，扫完回到新页首', async t => {
  const { o, db, topicId, at } = fixture(t)
  const busy = db.createTopic({ title: '暂停', autopilot: true })
  db.updateTopic(busy.id, { queuePaused: true })
  const insert = db.db.prepare(`INSERT INTO wake_log (id, topic_id, trigger, status, created_at, wake_key)
    VALUES (?, ?, 'schedule', 'pending', ?, ?)`)
  for (let i = 400; i >= 0; i--) {
    const id = 'wake-' + String(i).padStart(3, '0')
    insert.run(id, i ? busy.id : topicId, at, id)
  }
  const scan = async () => (await o.tickAutonomy()).wakeLedger.resent
  assert.equal(await scan(), 0)
  db.updateWakeLog('wake-201', { status: 'dropped' })
  const head = db.createTopic({ title: '新到', autopilot: true })
  const fresh = db.appendWakeLog({ topicId: head.id, status: 'pending', wakeKey: 'head', at: at + 1 })
  assert.equal(await scan(), 0)
  assert.equal(await scan(), 1)
  assert.equal(db.getWakeLog('wake-000').status, 'delivered')
  assert.equal(db.getWakeLog(fresh.id).status, 'pending')
  assert.equal(await scan(), 1)
  assert.equal(db.getWakeLog(fresh.id).status, 'delivered')
})

test('#520 多话题同时可发时每轮最多尝试 8 次，下一轮从未检查的行继续', async t => {
  const { o, db, at, runs } = fixture(t)
  const add = i => {
    const topicId = db.createTopic({ title: '提醒 ' + i, autopilot: true }).id
    return db.appendWakeLog({ topicId, status: 'pending', trigger: 'schedule', wakeKey: 'ready-' + i, at: at + i }).id
  }
  const ids = Array.from({ length: 17 }, (_, i) => add(i)).reverse()
  const scan = async () => (await o.tickAutonomy()).wakeLedger.resent
  assert.equal(await scan(), 8)
  const newest = add(18)
  assert.deepEqual([await scan(), await scan(), await scan()], [8, 1, 1])
  assert.deepEqual(runs.flatMap(r => r.settlement.wakeIds), [...ids, newest])
})
