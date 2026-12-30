// @tier integration @area knowledge runtime engine
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createSessionRuntime, TERMINAL_PLUGIN_EVENTS } from '../src/session-runtime.mjs'
import { evaluatePermissionPolicy } from '../src/harness/acp/adapter.mjs'
import { createPiRpcAdapter } from '../src/harness/pi-rpc/adapter.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { createDeferredGate, waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const day = 86_400_000
const add = ref => ({ op: 'add', ref })
function setup(t, schedulePollMs = 0) {
  const { root, defer } = tempDir(t, 'ic-k550-proposals-')
  const f = { now: Date.now(), prompts: [], sessions: [], answer: () => [], events: [] }
  const adapter = f.adapter = {
    gatesAllTools: true,
    onUpdate(fn) { this.update = fn },
    async createSession(props) { f.sessions.push(props) },
    async prompt(sessionId, text) {
      f.prompts.push(text)
      const rows = text.startsWith('只对以下数据') ? JSON.parse(text.split('\n').at(-1)) : []
      const answer = await f.answer(rows)
      this.update({ sessionId, type: 'text.delta', text: typeof answer === 'string' ? answer : JSON.stringify(answer) })
      return { stopReason: 'end_turn', usage: f.usage }
    },
    async cancel() { f.onCancel?.() },
  }
  function boot() {
    const runtime = createSessionRuntime({ dataDir: root, adapter, log: {}, mcpUrlFor: () => 'http://example.invalid',
      emitPluginEvent: (name, data) => f.events.push({ name, data }) })
    const core = createCoreEngine({ dataDir: root, workspaceDir: root, runtime, clock: () => f.now,
      log: {}, stallStopTimeoutMs: 100, startupRecovery: false, schedulePollMs })
    Object.assign(f, { core, runtime, db: core.db, rpc: core.dispatchRpc, tick: core.orchestrator.tickMemoryProposals })
    f.close = () => { core.dispose(); runtime.close() }
  }
  boot()
  defer(() => f.close())
  f.reboot = () => { f.close(); boot() }
  const projectId = f.id = f.db.createProject({ name: '提案' }).id
  f.other = f.db.createProject({ name: '隔离' }).id
  const topicId = f.topic = f.db.createTopic({ projectId, title: '核实' }).id
  f.correct = (content, meta = {}) => f.db.appendTopicMessage(topicId, { content: '纠正：' + content, meta })
  f.save = (title, content, extra) => f.db.saveMemory({ title, content, scope: 'project', scopeId: projectId, ...extra },
    { actor: 'user', actorKind: 'user', source: 'ui' })
  f.status = (args = {}) => f.rpc('get-memory-proposals', { projectId, ...args })
  f.enable = (enabled = true) => f.rpc('set-memory-proposals', { projectId, enabled })
  f.review = (runId, action, extra) => f.rpc('review-memory-proposal', { projectId, runId, action, ...extra })
  f.undo = (batchId, rollbackPlanId) => f.rpc('rollback-memory-tidy', { projectId, batchId, rollbackPlanId, confirm: !!rollbackPlanId })
  f.round = async (advance = 0) => {
    f.now += advance
    await f.tick()
    f.now += 60_000
    return f.tick()
  }
  return f
}

test('默认关闭，严格布尔、项目和用户身份，空闲前不运行，未变化无调用，项目游标不串线', async t => {
  const f = setup(t)
  f.save('事实', '本地构建')
  assert.equal((await f.status()).enabled, false)
  await f.round()
  assert.deepEqual((await f.status()).history, [])
  await assert.rejects(f.enable('true'), { status: 400 })
  await assert.rejects(f.status({ scope: 'global' }), { status: 400 })
  const sid = f.runtime.createSession({ role: 'executor', projectId: f.id }).id
  for (const name of ['set-memory-proposals', 'get-memory-proposals', 'review-memory-proposal']) {
    await assert.rejects(f.rpc(name, { projectId: f.id, enabled: true, actor: 'user' }, { identity: { sessionId: sid } }), { status: 403 })
  }
  await f.enable()
  f.db.updateTopic(f.topic, { running: true })
  await f.round()
  f.db.updateTopic(f.topic, { running: false })
  await f.tick()
  f.now += 59_999
  await f.tick()
  assert.equal(f.prompts.length, 0)
  f.now++
  const first = await f.tick()
  assert.equal(first.outcome, 'empty')
  const status = await f.status()
  assert.deepEqual(status.missingUsage, [first.runId])
  assert.ok(status.lastSuccessRevision)
  f.save('无关', '不能触发', { scopeId: f.other })
  f.reboot()
  const second = await f.round(7 * day)
  assert.equal(second.outcome, 'unchanged')
  assert.equal(second.calls, 0)
  assert.equal((await f.status()).lastSuccessRevision, status.lastSuccessRevision)
  assert.equal(f.prompts.length, 1)
  assert.equal((await f.status({ projectId: f.other })).enabled, false)
  assert.equal(f.sessions[0].sessionRole, 'memory-proposal')
  assert.equal(f.sessions[0].readOnly, true)
  assert.deepEqual(f.sessions[0].mcpServers, [])
  assert.equal(f.sessions[0].modelConfig.disableMcp, true)
  for (const kind of ['read', 'execute', 'edit', 'other']) {
    assert.equal(evaluatePermissionPolicy({ sessionRole: 'memory-proposal', toolCall: { kind } }).effectivePolicy, 'reject')
  }
})

test('不可受限的模型、配额耗尽、失败与无效回包均不推进，成功后分批补齐、到期和撤回各一次', async t => {
  const f = setup(t)
  const fact = f.save('事实', '普通事实')
  await f.enable()
  f.adapter.gatesAllTools = false
  assert.equal((await f.round()).outcome, 'model_unavailable')
  f.adapter.gatesAllTools = true
  f.db.openQuotaPause({ agentId: 'agent-chief' })
  assert.equal((await f.round(day)).outcome, 'budget_exhausted')
  assert.equal(f.prompts.length, 0)
  f.db.closeQuotaPause('agent-chief')
  f.answer = () => { throw new Error('不得留在提案记录的原始错误') }
  assert.equal((await f.round(day)).outcome, 'failed')
  f.answer = () => 'NOT_JSON'
  assert.equal((await f.round(day)).outcome, 'invalid')
  const before = await f.status()
  assert.equal(before.lastSuccessRevision, '')
  assert.equal(before.pending.length, 1)
  assert.doesNotMatch(JSON.stringify(before), /原始错误|普通事实/)
  for (let i = 0; i < before.limits.items; i++) f.correct('选项' + String.fromCharCode(65 + i))
  f.answer = () => []
  f.usage = { inputTokens: 12, outputTokens: 3, isEstimated: false }
  const first = await f.round(day)
  assert.equal(first.calls, 1)
  assert.equal(first.batches, 1)
  assert.equal(first.usage.inputTokens, 12)
  assert.ok(first.inputChars <= first.budget.inputChars)
  assert.equal((await f.status()).pending.length, 1)
  assert.equal((await f.status()).lastSuccessRevision, '')
  const rest = await f.round(day)
  assert.equal(rest.delta.length, 1)
  assert.ok((await f.status()).lastSuccessRevision)
  f.save('事实', '改过的事实', { id: fact.id })
  assert.equal((await f.round(7 * day)).delta[0].event, 'changed')
  assert.equal((await f.round(90 * day)).delta[0].event, 'due')
  assert.equal((await f.round(7 * day)).outcome, 'unchanged')
  f.db.setMemoryArchived(fact.id, true)
  const removed = await f.round(7 * day)
  assert.equal(removed.delta[0].event, 'withdrawn')
  assert.equal(removed.calls, 0)
  assert.equal((await f.round(7 * day)).outcome, 'unchanged')
})

test('纠正原文保留数字否定和版本，草案重启可审、旧计划失效，事务审计、确认幂等与新增回滚', async t => {
  const f = setup(t)
  const msg = f.correct('自 v2 起不可发布，等待 30 分钟。')
  const before = f.db.getMemoryRevision()
  const chief = f.db.getAgent('agent-chief')
  f.answer = rows => [add(rows[0].ref)]
  await f.enable()
  const run = await f.round()
  assert.equal(run.outcome, 'pending')
  assert.equal(run.manualReview, true)
  assert.equal(f.db.getMemoryRevision(), before)
  assert.equal(f.db.listMemories().length, 0)
  assert.deepEqual(f.db.getAgent('agent-chief'), chief)
  assert.doesNotMatch(JSON.stringify(await f.status()), /不可发布/)
  assert.equal(run.operations[0].evidence.sources[0].id, msg.id)
  const preview = () => f.review(run.runId, 'preview')
  const accept = planId => f.review(run.runId, 'accept', { planId })
  const old = await preview()
  f.reboot()
  await assert.rejects(accept(old.planId), { status: 409 })
  const p = await preview()
  assert.equal(p.sources[0].content, msg.content)
  await assert.rejects(f.review(run.runId, 'accept', { planId: p.planId, projectId: f.other }), { status: 404 })
  const done = await accept(p.planId)
  assert.deepEqual(await accept(p.planId), done)
  const [memory] = f.db.listMemories()
  assert.equal(memory.content, msg.content)
  assert.equal(memory.sourceTopicId, msg.topicId)
  const [history] = f.db.listMemoryHistory({ batchId: done.batchId })
  assert.equal(history.actorKind, 'user')
  assert.equal(history.action, 'create')
  assert.equal((await f.status()).history[0].decision.action, 'accept')
  assert.equal((await f.round(7 * day)).outcome, 'unchanged', '不将自己的提炼再次送入模型')
  f.db.db.prepare('DELETE FROM topic_messages WHERE id=?').run(msg.id)
  const flagged = (await f.status({ runId: run.runId })).history[0]
  assert.equal(flagged.expiredSources[0].id, msg.id)
  assert.equal(f.db.getMemory(memory.id).content, msg.content)
  const undo = await f.undo(done.batchId)
  assert.equal(undo.versions[0].to, 0)
  assert.ok((await f.undo(done.batchId, undo.rollbackPlanId)).modified)
  assert.equal(f.db.getMemory(memory.id), undefined)
  assert.equal((await f.undo(done.batchId)).ok, false)
})

test('只捕获直接纠正和可验证结果，失败只作反例，秘密、外部、日志、整理器、跨项目、跳过门禁不入模', async t => {
  const f = setup(t)
  const marker = '不应入模的样本'
  for (const meta of [{ automatedWake: true }, { source: 'external' }, { untrusted: true }, { attachments: [{}] }]) f.correct(marker, meta)
  f.correct(marker + ' https://example.invalid')
  f.correct(marker + ' 密码=示例')
  f.correct(marker + ' "password": "示例"')
  f.correct(marker + '\n' + '日志'.repeat(500))
  f.db.appendTopicMessage(f.topic, { role: 'assistant', content: '更正：' + marker })
  f.db.appendTopicMessage(f.topic, { content: marker })
  f.save('长尾', '首'.repeat(280) + 'v2 不得写入')
  f.save('长尾', '首'.repeat(280) + 'v3 可写入')
  f.save('保护', marker, { reviewNote: '[keep]' })
  f.save('无关联', marker, { sourceTodoId: 'absent' })
  f.save('跨项目', marker, { scopeId: f.other })
  f.save('全局', marker, { scope: 'global', scopeId: '' })
  f.db.saveMemory({ title: '外部', content: marker, scope: 'project', scopeId: f.id }, { actorKind: 'external' })
  const gate = (phase, rc, executed = true, projectId = f.id) => f.db.createTodo({ projectId, phase, title: marker,
    testGate: { headSha: 'a'.repeat(40), executed, scope: 'affected', exitCode: rc, summary: marker, outputTail: marker } })
  gate('failed', 0)
  const failure = gate('failed', 1)
  gate('done', 0, false)
  const passed = gate('done', 0)
  const foreign = gate('done', 0, true, f.other)
  f.save('伪关联', marker, { sourceTodoId: foreign.id })
  const before = f.db.getMemoryRevision()
  f.correct('普通纠正')
  let received
  f.answer = rows => { received = rows; return rows.map(r => add(r.ref)) }
  await f.enable()
  const run = await f.round()
  assert.equal(run.outcome, 'pending')
  assert.equal(run.excluded.truncated_source, 2)
  assert.equal(run.excluded.protected_keep, 1)
  assert.deepEqual(received.map(r => r.kind), ['result', 'correction'])
  assert.match(received[0].content, /选测退出码为 0/)
  assert.doesNotMatch(f.prompts.join(''), /不应入模|首首|v3 可写入|v2 不得写入/)
  assert.deepEqual(run.operations.map(op => op.evidence.sources[0].kind), ['result', 'correction'])
  assert.ok(run.delta.some(c => c.key === 'counterexample:' + failure.id))
  assert.ok(run.delta.some(c => c.key === 'result:' + passed.id))
  const declined = await f.review(run.runId, 'reject', { reason: 'insufficient_evidence' })
  assert.equal(declined.reason, 'insufficient_evidence')
  assert.equal((await f.status()).history[0].outcome, 'declined')
  assert.equal((await f.round(7 * day)).outcome, 'unchanged')
  assert.equal(f.db.getMemoryRevision(), before)
  await assert.rejects(f.review(run.runId, 'preview'), { status: 409 })
})

test('确定性冲突隔离、精确去重零调用，组不可拆，审计故障整批回退，后续编辑阻止批次撤销', async t => {
  const f = setup(t)
  for (const content of ['允许部署', '不允许部署']) f.save('条件', content, { category: 'decision' })
  for (let i = 0; i < 2; i++) f.save('巡检', '相同记录')
  await f.enable()
  const run = await f.round()
  assert.equal(run.calls, 0)
  assert.equal(run.outcome, 'pending')
  assert.ok(run.skipped.some(s => s.reason === 'conflict'))
  const [op] = run.operations
  assert.equal(op.op, 'merge')
  assert.equal(op.evidence.sources.length, 2)
  assert.deepEqual(op.evidence.differences, [])
  const preview = () => f.review(run.runId, 'preview')
  const accept = planId => f.review(run.runId, 'accept', { planId })
  await assert.rejects(f.review(run.runId, 'preview', { indices: [0, 0] }), { status: 400 })
  const initial = await preview()
  assert.equal(initial.sources.length, 2)
  const rev = f.db.getMemoryRevision()
  f.db.db.exec(`CREATE TEMP TRIGGER fail_proposal BEFORE INSERT ON memory_tidy_runs
    BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;`)
  await assert.rejects(accept(initial.planId), /audit unavailable/)
  f.db.db.exec('DROP TRIGGER fail_proposal')
  assert.equal(f.db.getMemoryRevision(), rev)
  assert.equal((await f.status()).history[0].outcome, 'pending')
  assert.equal((await f.status()).history[0].lastRefusal.reason, 'commit_failed')
  const done = await accept((await preview()).planId)
  const view = await f.undo(done.batchId)
  assert.equal(view.versions.length, 2)
  f.save('人工编辑', '保留', { id: op.keepId })
  const conflict = await f.undo(done.batchId, view.rollbackPlanId)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.blockers[0].reason, 'later_edit')
  assert.ok(f.db.getMemory(op.archiveIds[0]).archivedAt)
})

test('越界、伪造新事实、数字否定版本差异、约束丢失和固定题命中减少一律拒绝', async t => {
  const f = setup(t)
  f.save('版本甲', 'v2 不可发布')
  f.save('版本乙', 'v3 可发布')
  f.save('旧条款', 'v2 已完成，仅预览')
  f.save('测试', '测试已完成')
  const before = f.db.getMemoryRevision()
  f.answer = rows => {
    const ref = title => rows.find(r => r.title === title).ref
    return [
      add('foreign'), { op: 'add', ref: ref('版本甲'), content: '伪造正文' }, add(ref('版本乙')),
      { op: 'merge', ref: ref('版本甲'), keep: ref('版本乙') },
      { op: 'retire', ref: ref('旧条款') }, { op: 'retire', ref: ref('测试') },
    ]
  }
  await f.enable()
  const run = await f.round()
  assert.equal(run.outcome, 'rejected')
  assert.equal(run.operations.length, 0)
  for (const code of ['out_of_scope', 'invalid_operation', 'invalid_evidence', 'constraint_loss', 'full_text_conflict', 'recall_regression']) {
    assert.ok(run.skipped.some(s => s.reason === code), code)
  }
  const markers = run.skipped.find(s => s.reason === 'full_text_conflict').evidence.checks.counterexamples
  for (const code of ['numbers', 'version', 'negation']) assert.ok(markers.includes(code))
  assert.equal(run.comparison.verdict, 'regression')
  assert.ok(run.comparison.results.some(r => r.lost))
  assert.equal(f.db.getMemoryRevision(), before)
  assert.doesNotMatch(JSON.stringify(await f.status()), /伪造正文|foreign/)
})

test('推理期间漂移不推进，预览后撤回原始纠正阻止接受，禁用使旧草案不可复活', async t => {
  const f = setup(t)
  const m = f.correct('原文不可遗漏')
  f.answer = () => {
    f.db.db.prepare('UPDATE topic_messages SET content=? WHERE id=?').run('更正：修订后原文', m.id)
    return [add('R1')]
  }
  await f.enable()
  const first = await f.round()
  assert.equal(first.rejection, 'source_expired')
  assert.equal((await f.status()).lastSuccessRevision, '')
  f.answer = () => [add('R1')]
  const run = await f.round(day)
  const plan = await f.review(run.runId, 'preview')
  assert.equal(plan.sources[0].content, '更正：修订后原文')
  f.db.db.prepare('DELETE FROM topic_messages WHERE id=?').run(m.id)
  assert.equal((await f.status()).history[0].expiredSources[0].id, m.id)
  await assert.rejects(f.review(run.runId, 'accept', { planId: plan.planId }), { status: 409 })
  f.reboot()
  assert.equal((await f.status()).history[0].rejection, 'source_expired')
  await assert.rejects(f.review(run.runId, 'preview'), { status: 409 })
  assert.equal(f.db.getMemoryRevision(), 0)
  f.correct('新的选择')
  const later = await f.round(7 * day)
  const view = await f.review(later.runId, 'preview')
  await f.enable(false)
  await f.enable()
  await assert.rejects(f.review(later.runId, 'accept', { planId: view.planId }), { status: 409 })
  assert.equal((await f.status()).history[0].outcome, 'disabled')
})

test('后台共用手动整理的互斥和停止通道，取消后迟到不能再生成草案或重复结算', async t => {
  const f = setup(t)
  f.correct('停止测试')
  const gate = createDeferredGate()
  f.answer = () => gate.enter()
  f.onCancel = () => gate.release([add('R1')])
  await f.enable()
  const pending = f.round()
  try {
    await gate.waitEntered()
    const { runId } = (await f.status()).history[0]
    const status = await f.rpc('get-memory-tidy-status', { projectId: f.id })
    assert.equal(status.runId, runId)
    assert.equal(status.canCancel, true)
    assert.throws(() => f.runtime.run(f.sessions[0].sessionId, '不能追加第二轮'), { status: 403 })
    await assert.rejects(f.rpc('tidy-memories', { scope: 'global', dryRun: true }), { status: 409 })
    await f.tick()
    assert.equal(f.prompts.length, 1)
    const cancelled = await f.rpc('cancel-memory-tidy', { runId })
    assert.equal(cancelled.cancelled, true)
    assert.equal((await pending).outcome, 'cancelled')
    assert.equal((await f.rpc('cancel-memory-tidy', { runId })).cancelled, false)
    const view = await f.status()
    assert.equal(view.history.length, 1)
    assert.equal(view.history[0].outcome, 'cancelled')
    assert.equal(view.lastSuccessRevision, '')
    assert.equal(f.events.filter(e => TERMINAL_PLUGIN_EVENTS.includes(e.name)).length, 1)
    assert.equal(f.db.getMemoryRevision(), 0)
  } finally { gate.release([]); await pending }
})

test('总时限走未确认停止屏障，重启重放不重复派发，只有原会话可解锁', async t => {
  const f = setup(t)
  const gate = createDeferredGate()
  f.correct('超时')
  f.answer = () => gate.enter()
  await f.enable()
  const pending = f.round()
  try {
    await gate.waitEntered()
    const sid = f.sessions[0].sessionId
    f.now += 90_001
    await f.rpc('get-memory-tidy-status')
    assert.equal((await pending).outcome, 'timeout')
    await waitUntil(() => !f.runtime.isRunning(sid))
    assert.equal(f.db.getKv('maintenance_turns').tidy.requiresConfirmation, true)
    f.reboot()
    await f.round(7 * day)
    assert.equal(f.prompts.length, 1)
    await assert.rejects(f.rpc('confirm-maintenance-stopped', { kind: 'tidy', sessionId: 'wrong' }), { status: 409 })
    await f.rpc('confirm-maintenance-stopped', { kind: 'tidy', sessionId: sid })
    f.answer = () => []
    assert.equal((await f.round()).outcome, 'empty')
    assert.deepEqual((await f.status()).history.map(r => r.outcome), ['empty', 'timeout'])
  } finally { gate.release([]); await pending }
})

test('真实回环 HTTP 从开关到确认和冲突回滚，所有新入口均未登记为 MCP 工具', async t => {
  const f = setup(t)
  const server = createStandaloneServer({ core: f.core, runtime: f.runtime, log: {} })
  const { port } = await server.listen(0)
  const base = 'http://127.0.0.1:' + port
  const call = async (name, args = {}) => {
    const response = await fetch(base + '/api/rpc/' + name, {
      method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { projectId: f.id, ...args } }), signal: AbortSignal.timeout(10_000),
    })
    const payload = await response.json()
    assert.equal(response.status, 200, payload.error)
    return payload.result
  }
  try {
    for (const name of ['set-memory-proposals', 'get-memory-proposals', 'review-memory-proposal']) {
      assert.equal(f.core.tools.has(name.replaceAll('-', '_')), false)
    }
    assert.equal((await call('get-memory-proposals')).enabled, false)
    f.correct('第一项核实')
    f.correct('第二项核实')
    f.answer = rows => rows.map(row => add(row.ref))
    await call('set-memory-proposals', { enabled: true })
    await f.round()
    const { history: [run] } = await call('get-memory-proposals')
    assert.equal(run.outcome, 'pending')
    const review = (action, args) => call('review-memory-proposal', { runId: run.runId, action, ...args })
    const { planId, sources } = await review('preview', { indices: [1] })
    assert.equal(sources.length, 1)
    const { batchId } = await review('accept', { planId })
    const { memories } = await call('list-memories', { scope: 'project', scopeId: f.id })
    assert.equal(memories.length, 1)
    assert.equal(memories[0].content, '纠正：第二项核实')
    const { rollbackPlanId } = await call('rollback-memory-tidy', { batchId })
    await call('save-memory', { id: memories[0].id, content: '用户已修订' })
    const result = await call('rollback-memory-tidy', { batchId, confirm: true, rollbackPlanId })
    assert.equal(result.blockers[0].reason, 'later_edit')
    assert.equal(f.db.getMemory(memories[0].id).content, '用户已修订')
  } finally { await server.close() }
})

test('崩溃时保存的运行仅结算一次，原引擎无停止证据时跨重启仍封锁', async t => {
  const f = setup(t)
  f.correct('崩溃前信号')
  await f.enable()
  const run = await f.round()
  const sid = f.runtime.createSession({ role: 'memory-proposal', agent: 'hermes' }).id
  // Simulate the persisted boundary immediately after prompt dispatch and before its terminal.
  f.db.db.prepare(`UPDATE kv_state SET value_json=json_set(value_json,'$.outcome','running')
    WHERE key GLOB 'memory-proposals.*.run.*'`).run()
  f.db.setKv('memory-proposals.running', { projectId: f.id, runId: run.runId })
  f.db.setKv('maintenance_turns', { tidy: { kind: 'tidy', sessionId: sid, via: 'runtime', startedAt: f.now, engine: 'hermes' } })
  f.reboot()
  f.reboot()
  const { history } = await f.status()
  assert.equal(history.length, 1)
  assert.equal(history[0].outcome, 'stale')
  assert.equal(history[0].stopEvidence, 'unconfirmed')
  assert.equal(history[0].timeline.filter(s => s.phase === 'stale').length, 1)
  await f.round(7 * day)
  await assert.rejects(f.rpc('tidy-memories', { dryRun: true, projectId: f.id }), { status: 409 })
  await f.rpc('confirm-maintenance-stopped', { kind: 'tidy', sessionId: sid })
  assert.equal(f.db.getKv('maintenance_turns'), null)
})

test('实际 Pi 适配器及工具扩展逐次拒绝，临时会话没有帧副本和遗留会话文件', async t => {
  const { root, defer } = tempDir(t, 'ic-k550-tools-')
  const manifest = structuredClone(createHarnessRegistry({ log: {} }).get('pi-rpc'))
  manifest.launch = { command: process.execPath, args: [fileURLToPath(new URL('./fixtures/fake-pi.mjs', import.meta.url))] }
  const frameLog = join(root, 'frames.jsonl')
  const adapter = createPiRpcAdapter({ manifest, cwd: root, log: {}, frameLog,
    env: { INFINITE_CODE_PI_BIN: '', FAKE_PI_DIR: root } })
  defer(() => adapter.dispose())
  await adapter.createSession({ sessionId: 'idle-test', cwd: root, sessionRole: 'memory-proposal' })
  assert.equal(adapter.gatesAllTools, true)
  const calls = [['read', { path: 'example' }], ['write', { path: 'example' }], ['bash', { command: 'echo blocked' }],
    ['mcp__infinite_code__manage_memory', {}]]
  await adapter.prompt('idle-test', 'fake:tools ' + JSON.stringify(calls))
  const log = readFileSync(join(root, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(log.filter(e => e.what === 'ran'), [])
  assert.deepEqual(log.filter(e => e.frame?.type === 'extension_ui_response').map(e => e.frame.confirmed), calls.map(() => false))
  await adapter.discardSession('idle-test')
  assert.equal(existsSync(frameLog), false)
  assert.deepEqual(readdirSync(join(root, 'sessions')), [])
})

test('单批按实际转义长度收缩，不截断原文，新增信号让位给待补队列', async t => {
  const f = setup(t)
  for (let i = 0; i < 20; i++) f.save('"'.repeat(90) + i, '"'.repeat(270) + i)
  await f.enable()
  const run = await f.round()
  assert.equal(run.outcome, 'empty')
  assert.ok(run.candidates < run.budget.items)
  assert.equal(run.pendingCount, 20 - run.candidates)
  const { pending, lastSuccessRevision } = await f.status()
  assert.equal(lastSuccessRevision, '')
  f.save('新到', '后处理')
  let next = await f.round(day)
  assert.equal(next.delta[0].key, pending[0].key)
  for (let i = 0; next.pendingCount && i < 20; i++) next = await f.round(day)
  assert.equal(next.pendingCount, 0)
  assert.ok((await f.status()).lastSuccessRevision)
  const visited = []
  for (const text of f.prompts) {
    assert.ok(text.length <= run.budget.inputChars)
    for (const row of JSON.parse(text.split('\n').at(-1))) {
      assert.ok(row.title === '新到' || row.content.startsWith('"'.repeat(270)))
      if (row.changed) visited.push(row.title)
    }
  }
  assert.equal(visited.length, 21)
  assert.equal(new Set(visited).size, 21)
})

test('已存在或撤回的相同事实不送模型，保护标记在确认前变化拒绝整组', async t => {
  const f = setup(t)
  const first = f.save('先例', '纠正：已有的事实')
  const second = f.save('先例', '纠正：已有的事实')
  const old = f.save('用户纠正', '纠正：已经撤回')
  f.db.setMemoryArchived(old.id, true)
  f.correct('已经撤回')
  f.correct('已有的事实')
  await f.enable()
  const run = await f.round()
  assert.equal(run.calls, 0)
  assert.equal(run.outcome, 'pending')
  assert.deepEqual(run.skipped.map(s => s.reason).sort(), ['duplicate_fact', 'withdrawn_fact'])
  const preview = await f.review(run.runId, 'preview')
  f.save(first.title, first.content, { id: first.id, reviewNote: '[keep]' })
  await assert.rejects(f.review(run.runId, 'accept', { planId: preview.planId }), { status: 409 })
  assert.equal((await f.status()).history[0].outcome, 'rejected')
  assert.ok(!f.db.getMemory(first.id).archivedAt && !f.db.getMemory(second.id).archivedAt)
})

test('关停在途提案禁止迟到写入，私有输入和模型输出不经消息及事件流传播', async t => {
  const f = setup(t)
  f.correct('私有输入')
  const gate = createDeferredGate()
  f.answer = () => gate.enter()
  f.onCancel = () => gate.release([add('R1')])
  await f.enable()
  const pending = f.round()
  try {
    await gate.waitEntered()
    const sid = f.sessions[0].sessionId
    assert.equal(f.runtime.messages(sid).total, 0)
    await f.enable(false)
    assert.equal((await pending).outcome, 'cancelled')
    assert.equal((await f.status()).lastSuccessRevision, '')
    assert.equal(f.db.getMemoryRevision(), 0)
  } finally { gate.release([]); await pending }
  await f.enable()
  f.answer = () => {
    f.adapter.update({ sessionId: f.sessions.at(-1).sessionId, type: 'tool.started', name: 'fake', input: '私有输入' })
    return '无效模型输出'
  }
  assert.equal((await f.round()).rejection, 'tool_call')
  assert.doesNotMatch(JSON.stringify(f.events), /私有输入|无效模型输出/)
})

test('现有定时轮询驱动空闲窗口，两次轮询间完成的用户回合也会重置等待', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const f = setup(t, 15_000)
  f.db.setKv('maintenance.daily', { at: f.now })
  await f.enable()
  f.correct('轮询')
  const poll = () => { f.now += 15_000; t.mock.timers.tick(15_000) }
  for (let i = 0; i < 4; i++) poll()
  const user = f.runtime.createSession({ role: 'custom' })
  await f.runtime.run(user.id, '普通回合', { wait: true })
  for (let i = 0; i < 4; i++) poll()
  assert.deepEqual((await f.status()).history, [])
  poll()
  await waitUntil(async () => (await f.status()).history[0]?.outcome === 'empty')
  assert.equal(f.prompts.length, 2)
})

test('不同来源的相反纠正隔离，编号合并与新增能在同一事务确认、逆序撤销', async t => {
  const f = setup(t)
  f.correct('允许上线')
  f.correct('不允许上线')
  f.correct('保留事实')
  const a = f.save('构建步骤', '本地构建')
  const b = f.save('构建方法', '本地构建')
  f.answer = rows => {
    assert.equal(rows.length, 3)
    const ref = title => rows.find(r => r.title === title).ref
    return [{ op: 'merge', keep: ref(a.title), ref: ref(b.title) }, add(ref('用户纠正'))]
  }
  await f.enable()
  const run = await f.round()
  assert.equal(run.outcome, 'pending')
  assert.ok(run.skipped.some(s => s.reason === 'conflict'))
  assert.doesNotMatch(f.prompts[0], /允许上线/)
  const view = await f.review(run.runId, 'preview')
  assert.equal(view.operations[0].evidence.differences[0].field, 'title')
  assert.equal(view.sources.length, 3)
  f.save('另一个事实', '修改后须再次核实', { category: 'preference' })
  await assert.rejects(f.review(run.runId, 'accept', { planId: view.planId }), { status: 409 })
  assert.equal((await f.status()).history[0].lastRefusal.reason, 'snapshot_changed')
  const before = f.db.listMemories()
  const { planId } = await f.review(run.runId, 'preview')
  const { batchId } = await f.review(run.runId, 'accept', { planId })
  assert.deepEqual(f.db.getMemory(a.id).mergedFrom, [b.id])
  assert.ok(f.db.getMemory(b.id).archivedAt)
  assert.equal(f.db.getMemory(view.operations[1].id).content, '纠正：保留事实')
  const undo = await f.undo(batchId)
  assert.equal(undo.versions.length, 3)
  assert.ok((await f.undo(batchId, undo.rollbackPlanId)).modified)
  assert.deepEqual(f.db.listMemories(), before)
  const { history } = await f.status()
  assert.ok(history[0].changes.every(c => c.compensationBatchId))
})

test('选中结果在接受前门禁变为失败时拒绝整批，反例阻止再次提炼', async t => {
  const f = setup(t)
  const gate = { executed: true, exitCode: 0, headSha: 'b'.repeat(40) }
  const todo = f.db.createTodo({ projectId: f.id, phase: 'done', title: '回执', testGate: gate })
  f.answer = () => [add('R1')]
  await f.enable()
  const run = await f.round()
  const { planId } = await f.review(run.runId, 'preview')
  f.db.updateTodo(todo.id, { testGate: { ...gate, exitCode: 1 } })
  await assert.rejects(f.review(run.runId, 'accept', { planId }), { status: 409 })
  const next = await f.round(7 * day)
  assert.ok(next.delta.some(c => c.key === 'result:' + todo.id && c.event === 'withdrawn'))
  assert.ok(next.delta.some(c => c.key === 'counterexample:' + todo.id && c.revision))
  assert.equal(next.calls, 0)
  assert.equal(f.db.getMemoryRevision(), 0)
})

function progress(f) {
  const row = f.db.db.prepare("SELECT value_json FROM kv_state WHERE key GLOB 'memory-proposals.*.progress'").get()
  return JSON.parse(row.value_json)
}

test('20 条已检查的普通记忆加 3 条完全重复，按项目基数整组提案，待审不写成功进度', async t => {
  const f = setup(t)
  for (let i = 0; i < 20; i++) f.save('记录' + i, '独立事实' + i)
  await f.enable()
  await f.round()
  await f.round(day)
  const before = progress(f)
  assert.equal(before.seen.length, 20)
  assert.ok(before.lastSuccessRevision)
  const ids = Array.from({ length: 3 }, () => f.save('巡检', '相同记录').id)
  const run = await f.round(7 * day)
  assert.equal(run.maxDelete, 5)
  assert.equal(run.calls, 0)
  assert.equal(run.outcome, 'pending')
  assert.deepEqual(run.skipped, [])
  assert.equal(run.operations.length, 1)
  const [op] = run.operations
  assert.equal(op.op, 'merge')
  assert.deepEqual(new Set([op.keepId, ...op.archiveIds]), new Set(ids))
  assert.equal(op.evidence.sources.length, 3)
  assert.deepEqual(progress(f).seen, before.seen)
  assert.equal(progress(f).lastSuccessRevision, before.lastSuccessRevision)
  assert.equal((await f.status()).pending.length, 3)
  f.reboot()
  await f.round(day)
  assert.equal((await f.status()).history.filter(r => r.outcome === 'pending').length, 1)
  const { planId, sources } = await f.review(run.runId, 'preview')
  assert.equal(sources.length, 3)
  await f.review(run.runId, 'accept', { planId })
  assert.equal((await f.status()).pending.length, 0)
  assert.equal(progress(f).lastSuccessRevision, run.revision)
  assert.deepEqual(f.db.getMemory(op.keepId).mergedFrom, op.archiveIds)
})

test('同一增量中两组各 2 条完全重复，项目生效 8 条允许同时提案和确认两组', async t => {
  const f = setup(t)
  for (let i = 0; i < 4; i++) f.save('记录' + i, '独立事实' + i)
  await f.enable()
  await f.round()
  for (const title of ['甲', '乙']) for (let i = 0; i < 2; i++) f.save(title, title + '记录')
  const run = await f.round(7 * day)
  assert.equal(run.maxDelete, 2)
  assert.equal(run.calls, 0)
  assert.deepEqual(run.skipped, [])
  assert.deepEqual(run.operations.map(o => [o.op, o.archiveIds.length]), [['merge', 1], ['merge', 1]])
  const { planId } = await f.review(run.runId, 'preview')
  await f.review(run.runId, 'accept', { planId })
  for (const op of run.operations) assert.ok(f.db.getMemory(op.archiveIds[0]).archivedAt)
})

test('真实超限的整组被拒后跨重启待补，项目容量足够时能重试同一组', async t => {
  const f = setup(t)
  const ids = Array.from({ length: 3 }, () => f.save('巡检', '同一记录').id)
  await f.enable()
  const run = await f.round()
  assert.equal(run.maxDelete, 1)
  assert.equal(run.outcome, 'rejected')
  assert.equal(run.skipped[0].reason, 'delete_cap_exceeded')
  assert.equal(run.pendingCount, 3)
  assert.deepEqual(progress(f).seen, [])
  assert.equal(progress(f).lastSuccessRevision, '')
  f.reboot()
  for (let i = 0; i < 5; i++) f.save('记录' + i, '普通事实' + i)
  const retry = await f.round(day)
  assert.equal(retry.outcome, 'pending')
  assert.equal(retry.maxDelete, 2)
  assert.deepEqual(new Set(retry.operations[0].evidence.sources.map(s => s.id)), new Set(ids))
  assert.equal(progress(f).lastSuccessRevision, '')
})

test('项目仅 4 条时保留 25% 上限，人工确认一组不吞掉同批超限组', async t => {
  const f = setup(t)
  for (const title of ['甲', '乙']) for (let i = 0; i < 2; i++) f.save(title, title + '记录')
  await f.enable()
  const run = await f.round()
  assert.equal(run.maxDelete, 1)
  assert.equal(run.outcome, 'pending')
  assert.equal(run.operations.length, 1)
  const skipped = run.skipped.find(s => s.reason === 'delete_cap_exceeded')
  const remaining = skipped.evidence.sources.map(s => s.id)
  assert.equal(remaining.length, 2)
  assert.equal(progress(f).pending.length, 4)
  assert.deepEqual(progress(f).seen, [])
  const { planId } = await f.review(run.runId, 'preview')
  await f.review(run.runId, 'accept', { planId })
  assert.deepEqual(new Set(progress(f).pending.map(c => c.key)), new Set(remaining.map(id => 'memory:' + id)))
  assert.equal(progress(f).lastSuccessRevision, '')
  const retry = await f.round(day)
  assert.equal(retry.calls, 0)
  assert.deepEqual(new Set(retry.operations[0].evidence.sources.map(s => s.id)), new Set(remaining))
})

test('未决来源不重复推理、不挤掉新信号，人工驳回后同修订不再提案', async t => {
  const f = setup(t)
  const m = f.correct('第一项')
  f.answer = () => [add('R1')]
  await f.enable()
  const run = await f.round()
  assert.equal(run.outcome, 'pending')
  assert.deepEqual(progress(f).seen, [])
  f.reboot()
  await f.round(day)
  assert.equal(f.prompts.length, 1)
  const other = f.correct('第二项')
  f.answer = () => []
  const next = await f.round(day)
  assert.deepEqual(next.delta.map(c => c.key), ['correction:' + other.id])
  assert.equal(progress(f).lastSuccessRevision, '')
  assert.deepEqual(progress(f).pending.map(c => c.key), ['correction:' + m.id])
  await f.review(run.runId, 'reject')
  assert.equal(progress(f).lastSuccessRevision, next.revision)
  assert.equal((await f.round(7 * day)).outcome, 'unchanged')
  assert.equal(f.prompts.length, 2)
})

test('混合提案的审计失败回退进度，随后只结算已选来源，未选与无可靠引用的拒绝项可重试', async t => {
  const f = setup(t)
  const [a, b, c] = ['甲项', '乙项', '丙项'].map(text => f.correct(text))
  f.answer = () => [add('R1'), add('R2'), { ...add('R3'), content: '不能生成正文' }]
  await f.enable()
  const run = await f.round()
  assert.equal(run.outcome, 'pending')
  assert.equal(run.skipped[0].reason, 'invalid_operation')
  const before = progress(f)
  const acceptOne = async () => {
    const { planId } = await f.review(run.runId, 'preview', { indices: [0] })
    return f.review(run.runId, 'accept', { planId })
  }
  f.db.db.exec(`CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON memory_tidy_runs
    BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;`)
  await assert.rejects(acceptOne(), /audit unavailable/)
  assert.deepEqual(progress(f), before)
  f.db.db.exec('DROP TRIGGER fail_receipt')
  await acceptOne()
  assert.deepEqual(progress(f).seen.map(([key]) => key), ['correction:' + a.id])
  assert.equal(progress(f).lastSuccessRevision, '')
  const remaining = [b, c].map(m => 'correction:' + m.id)
  assert.deepEqual(progress(f).pending.map(item => item.key), remaining)
  f.answer = () => []
  const retry = await f.round(day)
  assert.deepEqual(retry.delta.map(item => item.key), remaining)
  assert.equal(progress(f).lastSuccessRevision, retry.revision)
})
