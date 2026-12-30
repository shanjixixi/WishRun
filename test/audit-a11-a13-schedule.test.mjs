// @tier integration @area schedules topics
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openCoreDb } from '../src/core/db.mjs'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createDeferredGate, waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const due = Date.parse('2026-12-28T09:00:00+08:00')
const once = { target: 'topic', frequency: 'once', runAtIso: new Date(due).toISOString() }

function fixture(t, options = {}) {
  const { root, defer } = tempDir(t, 'ic-k519-schedule-')
  const sessions = new Map()
  const runs = []
  const runtime = {
    createSession(args) {
      const session = { ...args, id: 'session-' + sessions.size }
      sessions.set(session.id, session)
      return session
    },
    getSession: id => sessions.get(id),
    messages: () => ({ messages: [] }),
    run(session_id, _prompt, { settlement }) {
      const run = { session_id, run_id: 'run-' + runs.length, settlement }
      runs.push(run)
      return run
    },
  }
  const core = createOrchestrator({
    dataDir: root, workspaceDir: root, log: {}, runtime, startupRecovery: false,
    wrappedFailureProbe: { probe: async () => null }, ...options,
  })
  defer(() => core.dispose())
  const { db } = core
  const { id: topicId } = db.createTopic({ title: '定时推进', autopilot: true })
  const finish = (kind = 'completed') => core.handleRuntimeEvent({
    type: 'chat.run.' + kind,
    data: { ...runs.at(-1), ...(kind === 'failed' ? { error: 'internal failure' } : {}) },
  })
  return { core, db, topicId, runs, finish }
}

for (const change of ['暂停', '删除', '暂停第二条', '改投第二条', '同毫秒暂停再启用第二条']) {
  test('A11 构建等待期间' + change + '，已确认的写入不被旧批次覆盖', async t => {
    t.mock.method(Date, 'now', () => due - 90_000)
    const gate = createDeferredGate()
    const { core, db, topicId } = fixture(t, {
      readHostPressure: async () => { await gate.enter(); return { level: 'normal' } },
    })
    const project = db.createProject({ name: '调度', ownerAgentId: db.listAgents().find(a => a.role === 'builder').id })
    const { todo } = await core.createTodo({ projectId: project.id, title: '构建', kind: 'research', spec: '调度' })
    const first = core.saveSchedule({ todoId: todo.id, frequency: 'daily', hour: 8, minute: 59 })
    const sibling = change.endsWith('第二条')
    const rule = sibling ? core.saveSchedule({ ...once, topicId }) : first
    const poll = core.tickSchedules(due)
    let saved
    try {
      await gate.waitEntered()
      if (change === '删除') await core.dispatchRpc('delete-schedule', { id: rule.id })
      else if (change === '改投第二条') {
        const other = db.createTopic({ title: '新目标', autopilot: true })
        await core.dispatchRpc('save-schedule', { id: rule.id, topicId: other.id })
      } else {
        await core.dispatchRpc('save-schedule', { id: rule.id, enabled: false })
        if (change.includes('再启用')) await core.dispatchRpc('save-schedule', { id: rule.id, enabled: true })
      }
      saved = db.getSchedule(rule.id)
    } finally {
      gate.release()
    }
    const results = await poll
    assert.deepEqual(db.getSchedule(rule.id), saved)
    assert.equal(db.listWakeLog().length, 0)
    assert.ok(!results.some(r => r.schedule?.id === rule.id && r.status === 'triggered'))
    if (sibling && saved.enabled) {
      assert.equal((await core.tickSchedules(due))[0].status, 'triggered')
      assert.deepEqual(db.listWakeLog().map(w => w.topicId), [saved.topicId])
    }
  })
}

for (const recovered of [true, false]) {
  test('A11 探测中暂停，迟到的额度结果不得派发或重排重试，recovered=' + recovered, async t => {
    const gate = createDeferredGate()
    const { core, db, topicId, runs } = fixture(t, {
      quotaProbe: async () => { await gate.enter(); return { recovered } },
    })
    const chief = db.getAgent(db.getSettings().chiefAgentId)
    for (const config of chief.modelConfigs) {
      db.recordConfigCooldown({ agentId: chief.id, configId: config.id, category: 'quota_spent', failedAt: due })
    }
    const rule = db.saveSchedule({ target: 'topic', topicId, retryAt: due, retryAfter: 'quota-recovered' })
    const poll = core.tickSchedules(due)
    try {
      await gate.waitEntered()
      await core.dispatchRpc('save-schedule', { id: rule.id, enabled: false })
    } finally {
      gate.release()
    }
    const saved = db.getSchedule(rule.id)
    await poll
    assert.deepEqual(db.getSchedule(rule.id), saved)
    assert.deepEqual(db.listWakeLog(), [])
    assert.equal(runs.length, 0)
  })
}

test('A11 手动触发暂停规则仍有效，且保持暂停', async t => {
  const { core, topicId, runs } = fixture(t)
  const rule = core.saveSchedule({ ...once, topicId, enabled: false })
  assert.deepEqual(await core.tickSchedules(due), [])
  const manual = await core.triggerSchedule(rule.id, due)
  assert.equal(manual.status, 'triggered')
  assert.equal(manual.schedule.enabled, false)
  assert.equal(runs.length, 1)
})

test('A11 已登记唤醒、尚未发送时暂停，待发项撤销且不会被补发', async t => {
  const { core, db, topicId, runs } = fixture(t, {
    emitEvent(type, event) {
      if (type === 'core.wake') core.saveSchedule({ id: event.scheduleId, enabled: false })
    },
  })
  const rule = core.saveSchedule({ target: 'topic', topicId, frequency: 'daily' })
  const [result] = await core.tickSchedules(rule.nextRunAt)
  assert.equal(result.status, 'skipped')
  await core.tickAutonomy(rule.nextRunAt + 180_000)
  assert.equal(db.getSchedule(rule.id).enabled, false)
  assert.deepEqual(db.listWakeLog().map(w => w.status), ['dropped'])
  assert.deepEqual(db.listScheduleRuns().map(r => r.result), ['skipped'])
  assert.equal(runs.length, 0)
})

test('A11/A12 旧库原行及审计保留，重复开库后过期写入不覆盖、不插入', t => {
  const { root } = tempDir(t, 'ic-k519-upgrade-')
  const open = () => openCoreDb({ dataDir: root, workspaceDir: root })
  const db = open()
  const rule = db.saveSchedule({ todoId: 'card', nextRunAt: due })
  db.appendScheduleRun({ scheduleId: rule.id, at: due, result: 'started' })
  db.close()
  const raw = new DatabaseSync(join(root, 'infinite-code.sqlite'))
  try {
    raw.exec(`DROP INDEX idx_schedule_runs_wake;
      ALTER TABLE schedule_runs DROP COLUMN wake_id;
      ALTER TABLE schedule_runs DROP COLUMN run_id;
      ALTER TABLE schedules DROP COLUMN revision;`)
  } finally {
    raw.close()
  }
  for (let i = 0; i < 2; i++) {
    const reopened = open()
    try {
      const original = reopened.getSchedule(rule.id)
      assert.deepEqual(original, rule)
      assert.deepEqual(reopened.listScheduleRuns().map(r => r.result), ['started'])
      if (!i) continue
      const saved = reopened.saveSchedule({ id: rule.id, note: '已修改' })
      assert.ok(!reopened.updateScheduleState(original, { lastRunAt: due }))
      assert.deepEqual(reopened.getSchedule(rule.id), saved)
      reopened.deleteSchedule(rule.id)
      assert.ok(!reopened.updateScheduleState(saved, { enabled: true }))
      assert.deepEqual(reopened.listSchedules(), [])
    } finally {
      reopened.close()
    }
  }
})

test('A12 审计写失败会回滚到期推进、唤醒账本和消息，且尚未派发', async t => {
  const { core, db, topicId, runs } = fixture(t)
  const rule = core.saveSchedule({ ...once, topicId })
  db.db.exec("CREATE TEMP TRIGGER reject_audit BEFORE INSERT ON schedule_runs BEGIN SELECT RAISE(ABORT, 'audit fault'); END")
  await assert.rejects(core.tickSchedules(due + 1000), /audit fault/)
  assert.deepEqual(db.getSchedule(rule.id), rule)
  assert.deepEqual(db.listWakeLog(), [])
  assert.equal(db.listTopicMessages(topicId).messages.length, 0)
  assert.equal(runs.length, 0)
  db.db.exec('DROP TRIGGER reject_audit')
  await core.tickSchedules(due + 2000)
  assert.equal(runs.length, 1)
})

test('A12 到期键已结算，即使旧库未推进 once 也不另建投递', async t => {
  const { core, db, topicId, runs } = fixture(t)
  const rule = core.saveSchedule({ ...once, topicId })
  const wake = db.appendWakeLog({ topicId, trigger: 'schedule', status: 'settled', wakeKey: `schedule:${rule.id}:${due}` })
  await core.tickSchedules(due + 1000)
  assert.equal(runs.length, 0)
  assert.equal(db.getSchedule(rule.id).enabled, false)
  assert.equal(db.getSchedule(rule.id).lastWakeId, wake.id)
  assert.deepEqual(db.listWakeLog().map(w => w.id), [wake.id])
  assert.deepEqual(db.listScheduleRuns().map(r => r.result), ['duplicate'])
})

test('A12 规则条件写入未命中，已准备的本地提醒与账本一起回滚', async t => {
  const { core, db, topicId } = fixture(t)
  db.updateTopic(topicId, { autopilot: false })
  const rule = core.saveSchedule({ ...once, topicId })
  db.db.exec('CREATE TEMP TRIGGER ignore_claim BEFORE UPDATE ON schedules BEGIN SELECT RAISE(IGNORE); END')
  const [result] = await core.tickSchedules(due)
  assert.equal(result.status, 'skipped')
  assert.deepEqual(db.getSchedule(rule.id), rule)
  assert.deepEqual(db.listWakeLog(), [])
  assert.deepEqual(db.listScheduleRuns(), [])
  assert.deepEqual(db.listTopicMessages(topicId).messages, [])
})

// Both processes open the real runtime and core stores. The adapter records actual prompt calls across restarts.
async function boot(dataDir, crashAt = '') {
  let core
  let now = due + 8000
  const crash = point => { if (crashAt === point) process.exit(77) }
  const runtime = createSessionRuntime({
    dataDir, log: {},
    adapter: {
      onUpdate() { return () => {} },
      async createSession({ sessionId }) { return { sessionId } },
      async prompt() {
        appendFileSync(join(dataDir, 'calls'), '1')
        crash('prompt')
        if (crashAt === 'failed') throw new Error('internal failure')
        return { stopReason: 'end_turn' }
      },
    },
    emitPluginEvent(type, data) {
      if (type === 'chat.run.completed') crash('outbox')
      if (type === 'chat.run.failed') crash('failed')
      return core.handleRuntimeEvent({ type, data })
    },
  })
  core = createOrchestrator({
    dataDir, workspaceDir: dataDir, runtime, clock: () => now, log: {}, drainOnStartup: true,
    emitEvent(type, data) {
      if (type === 'core.wake') crash('wake')
      if (type === 'core.topic.message' && data.message.meta?.trigger === 'schedule') {
        crash(data.message.meta.queued ? 'offline' : 'message')
      }
    },
  })
  await core.startupRecovery
  return { core, runtime, advance: ms => (now += ms) }
}

if (process.argv[2] === '--crash-schedule') {
  const [, , , root, point] = process.argv
  const { core } = await boot(root, point)
  core.saveAutonomy({ enabled: true, wakeLedger: true })
  const { id: topicId } = core.db.createTopic({ title: '单次', autopilot: point !== 'offline' })
  core.saveSchedule({ ...once, topicId })
  await core.tickSchedules(due + 3000)
  await waitUntil(() => !core.db.getTopic(topicId).running)
  throw new Error('未命中中断点 ' + point)
}

for (const [point, resendFirst, limit] of [
  ['message', false], ['message', true], ['offline', false], ['wake', true], ['prompt', true], ['outbox', false],
  ['failed', true, 1], ['failed', true],
]) {
  test(`A12 once 在 ${point} 退出 77，重启先${resendFirst ? '补发' : '轮询'}${limit ? '（限一次）' : ''}，只有一次到期、一次审计`, async t => {
    const { root, defer } = tempDir(t, 'ic-k519-crash-')
    const child = spawnSync(process.execPath, [import.meta.filename, '--crash-schedule', root, point], { timeout: 30_000, encoding: 'utf8' })
    assert.equal(child.status, 77, child.error?.message || child.stderr)
    const { core, runtime, advance } = await boot(root)
    defer(() => runtime.close())
    defer(() => core.dispose())
    const { db } = core
    const [rule] = db.listSchedules()
    const [original] = db.listWakeLog()
    if (point === 'failed') assert.equal(original.status, 'pending')
    if (limit) core.saveAutonomy({ wakeMaxAttempts: limit })
    const triggers = () => db.listScheduleRuns({ scheduleId: rule.id }).filter(r => r.kind === 'trigger')
    const atBoot = { enabled: rule.enabled, next: rule.nextRunAt, logs: triggers().length }
    const idle = () => waitUntil(() => !db.getTopic(rule.topicId).running)
    for (const resend of [resendFirst, !resendFirst, true, false]) {
      if (resend) await core.tickAutonomy(advance(180_000))
      else await core.tickSchedules(advance(1000))
      await idle()
    }
    const rows = runtime.db.prepare('SELECT status, settlement_meta_json FROM runs ORDER BY rowid').all()
    if (point === 'offline') {
      assert.equal(db.listTopicMessages(rule.topicId).messages.filter(m => m.meta.kind === 'schedule_wake').length, 1)
      assert.equal(rows.length, 0)
    } else {
      // A confirmed failure permits a new attempt under the original wake, never a second due trigger.
      const retried = point === 'failed' && !limit
      assert.equal(readFileSync(join(root, 'calls'), 'utf8'), retried ? '11' : '1', JSON.stringify(rows.map(r => r.status)))
      const terminal = point === 'prompt' ? 'interrupted' : point === 'failed' ? 'failed' : 'completed'
      const expected = point === 'message' ? ['abandoned', terminal] : [terminal]
      if (retried) expected.push('completed')
      assert.deepEqual(rows.map(r => r.status), expected)
      for (const row of rows) assert.deepEqual(JSON.parse(row.settlement_meta_json).wakeIds, [original.id])
      if (retried) {
        assert.equal(db.getSchedule(rule.id).failCount, 0)
        assert.equal(db.getWakeLog(original.id).status, 'settled')
        assert.equal(db.getWakeLog(original.id).attempts, 2)
      } else if (point === 'failed') {
        assert.equal(db.getSchedule(rule.id).failCount, 1)
        assert.equal(db.getWakeLog(original.id).status, 'dropped')
      }
    }
    const messages = db.listTopicMessages(rule.topicId).messages.filter(m => m.meta.wakeId === original.id)
    assert.equal(messages.length, 1)
    assert.deepEqual(atBoot, { enabled: false, next: 0, logs: 1 })
    assert.equal(rule.lastWakeId, original.id)
    assert.deepEqual(db.listWakeLog().map(w => w.id), [original.id])
    assert.equal(original.wakeKey, `schedule:${rule.id}:${due}`)
    assert.equal(triggers().length, 1)
    if (point !== 'offline') {
      const link = db.db.prepare('SELECT wake_id, run_id FROM schedule_runs WHERE id = ?').get(triggers()[0].id)
      const lastRun = runtime.db.prepare('SELECT id FROM runs ORDER BY rowid DESC LIMIT 1').get()
      assert.deepEqual([link.wake_id, link.run_id], [original.id, lastRun.id])
    }
  })
}

test('A13 未找到承载运行，未结算唤醒不能认领人工失败', async t => {
  t.mock.method(Date, 'now', () => due)
  const { core, db, topicId, finish } = fixture(t)
  const wake = db.appendWakeLog({ topicId, trigger: 'schedule', status: 'pending', wakeKey: 'legacy' })
  const rule = db.saveSchedule({ target: 'topic', topicId, checkAt: due, lastWakeId: wake.id, failLimit: 1 })
  await core.sendTopicMessage({ topicId, content: '手动运行' })
  await finish('failed')
  await core.tickSchedules(due + 1)
  assert.deepEqual(db.getSchedule(rule.id), rule)
  assert.deepEqual(db.listScheduleRuns(), [])
})

test('A12/A13 限一次尝试，首轮失败后由补发检查放弃，调度仍能认领本轮失败', async t => {
  const { core, db, topicId, runs, finish } = fixture(t)
  core.saveAutonomy({ wakeMaxAttempts: 1 })
  const rule = core.saveSchedule({ ...once, topicId, failLimit: 1 })
  await core.tickSchedules(due)
  const id = db.getSchedule(rule.id).lastWakeId
  await finish('failed')
  assert.equal(db.getWakeLog(id).status, 'pending')
  await core.tickAutonomy(due + 180_000)
  assert.equal(db.getWakeLog(id).status, 'dropped')
  await core.tickSchedules(due + 180_001)
  assert.equal(runs.length, 1)
  assert.equal(db.getSchedule(rule.id).failCount, 1)
})

for (const terminal of ['completed', 'failed']) {
  test(`A12/A13 默认补发复用唤醒与消息，按新承载轮次 ${terminal} 结算`, async t => {
    const { core, db, topicId, runs, finish } = fixture(t, { clock: () => due })
    const rule = core.saveSchedule({ ...once, topicId, failLimit: 1 })
    await core.tickSchedules(due)
    const id = db.getSchedule(rule.id).lastWakeId
    const messages = () => db.listTopicMessages(topicId).messages.filter(m => m.meta.wakeId === id).map(m => m.id)
    const original = messages()
    assert.equal(original.length, 1)
    await finish('failed')
    assert.equal(db.getWakeLog(id).status, 'pending')
    await core.tickAutonomy(due + 180_000)
    assert.deepEqual(db.listWakeLog().map(w => [w.id, w.attempts, w.status]), [[id, 2, 'delivered']])
    assert.deepEqual(runs.map(r => r.settlement.wakeIds), [[id], [id]])
    assert.deepEqual(messages(), original)
    await core.tickSchedules(due + 180_001)
    assert.ok(db.getSchedule(rule.id).checkAt > 0)
    assert.equal(db.getSchedule(rule.id).failCount, 0)
    await finish(terminal)
    await core.tickSchedules(due + 180_002)
    await core.tickSchedules(due + 180_003)
    assert.equal(db.getSchedule(rule.id).failCount, terminal === 'failed' ? 1 : 0)
    const audit = db.listScheduleRuns({ scheduleId: rule.id })
    assert.equal(audit.filter(r => r.kind === 'trigger').length, 1)
    assert.deepEqual(audit.filter(r => r.kind === 'outcome').map(r => r.result),
      [terminal === 'failed' ? 'failed-disabled' : 'succeeded'])
  })
}

for (const failed of ['前一轮', '后一轮', '本轮', '合并唤醒']) {
  test('A13 ' + failed + '失败，只对承载该唤醒的运行结算', async t => {
    t.mock.method(Date, 'now', () => due)
    const { core, db, topicId, runs, finish } = fixture(t)
    const send = () => core.sendTopicMessage({ topicId, content: '普通人工消息' })
    const rules = []
    await send()
    for (let i = 0; i < (failed === '合并唤醒' ? 2 : 1); i++) {
      const rule = core.saveSchedule({ target: 'topic', topicId, frequency: 'daily', hour: 10, failLimit: 1 })
      rules.push((await core.triggerSchedule(rule.id, due)).schedule)
    }
    await finish(failed === '前一轮' ? 'failed' : 'completed')
    assert.deepEqual(runs.map(r => r.settlement.wakeIds), [[], rules.map(r => r.lastWakeId)])
    if (failed === '前一轮') {
      await core.tickSchedules(due + 1)
      assert.ok(db.getSchedule(rules[0].id).checkAt > 0)
    }
    const ownFailure = failed === '本轮' || failed === '合并唤醒'
    await finish(ownFailure ? 'failed' : 'completed')
    if (failed === '后一轮') { await send(); await finish('failed') }
    if (failed === '合并唤醒') {
      for (let i = 0; i < 41; i++) db.appendTopicMessage(topicId, { role: 'system', content: '后续消息' })
    }
    await core.tickSchedules(due + 2)
    await core.tickSchedules(due + 3)
    for (const rule of rules) {
      const current = db.getSchedule(rule.id)
      assert.equal(current.enabled, !ownFailure)
      assert.equal(current.failCount, ownFailure ? 1 : 0)
      assert.equal(current.checkAt, 0)
      const outcomes = db.listScheduleRuns({ scheduleId: rule.id }).filter(r => r.kind === 'outcome')
      assert.deepEqual(outcomes.map(r => r.result), [ownFailure ? 'failed-disabled' : 'succeeded'])
    }
  })
}
