// @tier integration @area knowledge runtime
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BACKUP_DATABASES } from '../src/core/backup.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { projectDatabases, schemaHash } from '../src/core/migration/projection.mjs'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import { hasFts5 } from './helpers/fts5.mjs'
import { buildKnownMemoryMap, computeMemoryDelta } from '../src/core/memory-ops.mjs'

function setup(t) {
  const { root, defer } = tempDir(t, 'ic-k539-memory-')
  const f = { prompts: [], ops: () => [] }
  const adapter = {
    onUpdate(fn) { this.update = fn },
    async createSession() {},
    async prompt(sessionId, text) {
      f.prompts.push(text)
      const refs = [...text.matchAll(/^- (M\d+#[a-f\d]+) /gm)].map(m => m[1])
      const ops = await f.ops(refs, text)
      this.update({ sessionId, type: 'text.delta', text: typeof ops === 'string' ? ops : JSON.stringify(ops) })
      return { stopReason: 'end_turn' }
    },
  }
  function boot() {
    const runtime = createSessionRuntime({ dataDir: root, adapter, log: {} })
    const core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, startupRecovery: false })
    f.close = () => { core.dispose(); runtime.close() }
    Object.assign(f, { db: core.db, rpc: core.dispatchRpc, runtime })
  }
  boot()
  defer(() => f.close())
  f.reboot = () => { f.close(); boot() }
  f.projectId = f.db.createProject({ name: '观测' }).id
  f.other = f.db.createProject({ name: '独立项目' }).id
  f.save = (title, content, extra) => f.db.saveMemory({ scope: 'project', scopeId: f.projectId, title, content, ...extra })
  f.start = (extra = {}) => f.rpc('tidy-memories', { projectId: f.projectId, dryRun: true, ...extra })
  f.apply = (planId, extra = {}) => f.rpc('tidy-memories', { projectId: f.projectId, planId, ...extra })
  f.status = (args = {}, opts) => f.rpc('get-memory-tidy-status', { projectId: f.projectId, ...args }, opts)
  return f
}

test('默认当前项目，先选归属再取前 200 条。全局、角色和另一个项目各自隔离', async t => {
  const f = setup(t)
  f.save('项目旧记录', '项目原文')
  f.save('硬约束', '[keep] 只可预览')
  f.save('待审', '不进快照', { status: 'pending' })
  f.save('已归档', '不进快照', { archived: true })
  for (let i = 0; i < 203; i++) f.save('外部记录', '另一域原文 ' + i, { scopeId: f.other })
  for (const scope of ['agent', 'global']) {
    for (const n of [1, 2]) f.save(scope + n, scope + '正文', { scope, scopeId: scope === 'agent' ? 'agent-builder' : '' })
  }
  await assert.rejects(f.start({ projectId: '' }), { status: 400 })
  await assert.rejects(f.start({ scope: 'agent' }), { status: 400 })
  assert.equal(f.prompts.length, 0)
  const run = await f.start({ query: '外部', selectedIds: ['无效'] })
  assert.deepEqual(run.counts, { visible: 4, eligible: 2, checked: 2, protected: 1, uncheckedBudget: 0 })
  assert.equal(run.filters.search, false)
  assert.equal(run.filters.selection, false)
  assert.match(f.prompts[0], /项目原文/)
  assert.doesNotMatch(f.prompts[0], /另一域原文|不进快照|global正文|agent正文/)
  const other = await f.start({ projectId: f.other })
  assert.equal(other.truncated, true)
  assert.equal(other.counts.uncheckedBudget, 3)
  assert.equal(other.counts.checked, other.limit)
  for (const scope of ['global', 'agent']) {
    const r = await f.start({ scope, scopeId: scope === 'agent' ? 'agent-builder' : '' })
    assert.equal(r.counts.visible, 2)
    assert.match(f.prompts.at(-1), new RegExp(scope + '正文'))
    assert.doesNotMatch(f.prompts.at(-1), /项目原文|另一域原文/)
  }
  const status = await f.status({ history: true })
  assert.deepEqual(status.counts, run.counts)
  assert.deepEqual(status.history.map(r => r.runId), [run.runId])
})

const merge = (a, b) => ({ op: 'merge', refs: [a, b], keep: a, reason: 'duplicate', why: '两条相同。' })
const retire = (ref, reason = 'done', evidence) => ({ op: 'retire', ref, reason, why: '本次已办结。', evidence })

test('全文复核同前缀，定位 300 字后的权限、否定和版本差异，拒绝截断停用', async t => {
  const f = setup(t)
  const prefix = '甲'.repeat(300)
  f.save('导出', prefix + 'v2 只可预览')
  f.save('导出', prefix + 'v3 可执行')
  f.ops = ([a, b]) => [merge(a, b), retire(a)]
  const result = await f.start()
  assert.equal(result.outcome, 'empty')
  assert.equal(result.planId, '')
  assert.deepEqual(result.skipped.map(x => x.reason), ['full_text_conflict', 'truncated_source'])
  const { evidence } = result.skipped[0]
  assert.equal(evidence.code, 'duplicate')
  assert.equal(evidence.differences[0].start, 301)
  assert.deepEqual(evidence.checks.counterexamples, ['numbers', 'negation', 'version', 'permission'])
  assert.ok(evidence.sources.every(s => s.truncated && s.revision && s.range.end > 300))
  assert.equal(evidence.impact.scopeId, f.projectId)
  assert.equal(evidence.ruleVersion, result.policyVersion)
  assert.deepEqual((await f.status()).lastRun.skipped, result.skipped)
  assert.doesNotMatch(f.prompts[0], /v3 可执行/)
  for (const [i, row] of f.db.listMemories().entries()) {
    f.db.saveMemory({ id: row.id, content: prefix + (i ? '只可预览' : '可执行') })
  }
  const exact = await f.start()
  assert.equal(exact.skipped[0].reason, 'full_text_conflict')
  assert.equal(exact.skipped[0].evidence.differences[0].start, 300)
  assert.equal(exact.planId, '')
})

test('早于目标修订的反证、错误类型的原因码均不能支持停用', async t => {
  const f = setup(t)
  const earlier = f.save('旧勘误', '实测纠正观测说法，实际为丙')
  const target = f.save('观测说法', '乙方案')
  f.ops = (refs, text) => {
    const ref = title => text.split('\n').find(s => s.includes('] ' + title + ':')).match(/M\d+#[\da-f]+/)[0]
    return [retire(ref(target.title), 'wrong', { ref: ref(earlier.title), quote: earlier.content }),
      retire(ref(target.title), ['done'])]
  }
  const run = await f.start()
  assert.equal(run.outcome, 'empty')
  assert.deepEqual(run.skipped.map(s => s.reason), ['source_expired', 'invalid_reason'])
})

test('后台运行不能把上一个范围的预览、计数或计划带入轮询', async t => {
  const f = setup(t)
  duplicatePair(f)
  const prior = await f.start()
  assert.ok(prior.planId)
  for (let i = 0; i < 3; i++) f.save('独立', '独立正文', { scope: 'global', scopeId: '' })
  const pause = Promise.withResolvers()
  f.ops = () => pause.promise
  const job = await f.start({ scope: 'global', background: true })
  try {
    const status = await f.rpc('get-memory-tidy-status')
    assert.equal(status.runId, job.runId)
    assert.equal(status.counts.visible, 3)
    assert.equal(status.lastRun, null)
    assert.equal(status.planId, '')
    await assert.rejects(f.start(), { status: 409 })
  } finally {
    pause.resolve([])
    await f.rpc('cancel-memory-tidy', { runId: job.runId })
  }
})

test('四类停用理由均需可核实事实，记流水只给建议，冲突与无证据不占额度', async t => {
  const f = setup(t)
  const old = f.save('旧条款', '甲方案')
  const newer = f.save('替代', '即日起新条款替代旧条款')
  const bad = f.save('待核说法', '乙方案')
  const correction = f.save('勘误', '实测纠正待核说法，实际为丙')
  const done = f.save('春季观测', '春季观测已完成')
  const rule = f.save('持续要求', '春季观测已完成，今后必须复核')
  const nope = f.save('本轮', '未完成')
  const expired = f.save('已丢失出处', '已完成', { sourceTodoId: 'td-absent' })
  for (let i = 0; i < 4; i++) f.save('路标', String(i))
  const rows = f.db.listMemories({ scope: 'project', scopeId: f.projectId })
  f.ops = refs => {
    const r = m => refs[rows.findIndex(row => row.id === m.id)]
    return [
      retire(r(nope)), retire(r(rule)), retire(r(old), 'wrong'), retire(r(expired)),
      retire(r(old), 'stale', { ref: r(newer), quote: newer.content }),
      retire(r(done), 'not-a-lesson'), retire(r(done), 'bogus'),
      retire(r(old), 'stale', { ref: r(newer), quote: newer.content, condition: '即日起' }),
      retire(r(bad), 'wrong', { ref: r(correction), quote: correction.content }), retire(r(done)),
    ]
  }
  const result = await f.start()
  assert.deepEqual(result.skipped.map(o => o.reason), [
    'completion_unverified', 'persistent_constraint', 'missing_evidence', 'source_expired',
    'replacement_unverified', 'suggest_work_journal', 'invalid_reason',
  ])
  assert.deepEqual(result.accepted.map(o => o.reason), ['stale', 'wrong', 'done'])
  assert.equal(result.accepted[0].evidence.replacement.condition.start, 0)
  assert.equal(result.accepted[1].evidence.counterexample.id, correction.id)
  assert.ok(result.accepted[2].evidence.fact)
  assert.equal(result.comparison.verdict, 'manual_review')
})

test('未参与归档的快照行、保护依据或保留项来源关系变动，确认整批拒绝', async t => {
  const f = setup(t)
  for (let i = 0; i < 8; i++) f.save('相同', '相同内容')
  f.ops = ([a, b, c, d]) => [merge(a, b), merge(c, d)]
  for (const mutate of [
    () => f.save('相同', '相同内容'),
    id => f.db.db.prepare('UPDATE memories SET merged_from_json=? WHERE id=?')
      .run(JSON.stringify([f.db.listMemories().find(m => m.id !== id).id]), id),
    id => f.db.db.prepare("UPDATE memories SET review_note='[pin]' WHERE id=?").run(id),
  ]) {
    const run = await f.start()
    assert.equal(run.accepted.length, 2)
    mutate(run.accepted[1].keepId)
    const rev = f.db.getMemoryRevision()
    await assert.rejects(f.apply(run.planId), { status: 409 })
    assert.equal(f.db.getMemoryRevision(), rev)
    assert.equal(f.db.listMemories({ archived: 'only' }).length, 0)
    assert.equal((await f.status()).lastRun.outcome, 'rejected')
  }
})

test('新范围缺少可靠裁判时只提请人工复核，本地路由不作为供应商执行证明', async t => {
  const f = setup(t)
  f.save('观测备注', '记录已交付。')
  f.save('观测备注', '记录已交付。')
  f.ops = ([a, b]) => [merge(a, b)]
  t.mock.method(f.runtime, 'getSessionModelState', () => ({ actualModelId: 'local-route' }))
  const res = await f.start({ scope: 'project', dryRun: false })
  assert.equal(res.comparison.verdict, 'manual_review')
  assert.equal(res.outcome, 'preview')
  assert.equal(res.modified, false)
  assert.equal(f.db.listMemories().length, 2)
  const { lastRun } = await f.status()
  assert.equal(lastRun.modelEvidence, 'runtime_route')
  assert.equal(lastRun.actualModel, 'local-route')
  assert.equal((await f.apply(res.planId)).archivedCount, 1)
})

test('保留项原有来源与标题中的持续规则不会因合并或批次撤销丢失', async t => {
  const f = setup(t)
  const [first, second] = duplicatePair(f)
  const applied = await f.apply((await f.start()).planId)
  const { keepId, archivedIds } = applied.operations[0]
  const keep = f.db.getMemory(keepId)
  const extra = f.save('项目规范', first.content)
  const refFor = (refs, id) => refs[f.db.listMemories().findIndex(row => row.id === id)]
  f.ops = refs => [merge(refFor(refs, keepId), refFor(refs, extra.id))]
  const run = await f.start()
  await f.apply(run.planId)
  const view = await undo(f, run.batchId)
  assert.deepEqual(view.versions[0].sources, [...archivedIds, extra.id])
  assert.deepEqual(view.versions[0].restoreSources, archivedIds)
  await undo(f, run.batchId, view.rollbackPlanId)
  assert.deepEqual(f.db.getMemory(keepId), keep)
  assert.ok([first.id, second.id].includes(archivedIds[0]))
  f.db.saveMemory({ id: extra.id, title: '项目规范，今后持续复核' })
  const blocked = await f.start()
  assert.equal(blocked.comparison.verdict, 'regression')
  assert.deepEqual(blocked.comparison.lostConstraints, [extra.id])
  assert.equal(blocked.planId, '')
})

function duplicatePair(f) {
  const first = f.save('项目规范', '部署测试先预览，编号 ORBIT42。')
  const second = f.save(first.title, first.content)
  f.ops = ([a, b]) => [merge(a, b)]
  return [first, second]
}
const undo = (f, batchId, rollbackPlanId) => f.rpc('rollback-memory-tidy', {
  batchId, ...(rollbackPlanId && { confirm: true, rollbackPlanId }),
})

test('持久审计、原文复查、重启和逆序补偿，保留项的来源边与检索同时恢复', async t => {
  const f = setup(t)
  duplicatePair(f)
  const initial = f.db.listMemories()
  const delta = previousKnown => {
    const injected = f.db.listInjectableMemories({ projectId: f.projectId })
    return computeMemoryDelta({ previousKnown, injected })
  }
  const ftsCount = () => f.db.db.prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH 'orbit42'").get().n
  const run = await f.start()
  const [{ keepId, archiveIds: [memoryId] }] = run.accepted
  const evidence = () => f.rpc('get-memory-tidy-evidence', { runId: run.runId, memoryId })
  assert.equal((await evidence()).content, initial[0].content)
  assert.equal(run.comparison.verdict, 'no_regression')
  const result = await f.apply(run.planId)
  assert.equal(result.archivedCount, 1)
  assert.deepEqual(f.db.getMemory(keepId).mergedFrom, [memoryId])
  assert.equal(f.db.listMemories({ query: 'ORBIT42' }).length, 1)
  if (hasFts5()) assert.equal(ftsCount(), 1)
  const archived = delta(buildKnownMemoryMap(initial))
  assert.deepEqual(archived.removed, [memoryId])
  assert.equal((await evidence()).content, initial[0].content)
  f.reboot()
  const { history } = await f.status({ history: true, batchId: run.batchId })
  assert.deepEqual(history.map(r => r.outcome), ['applied', 'preview'])
  const [applied] = history
  assert.equal(applied.trigger, 'manual_preview')
  assert.equal(applied.initiator, 'user')
  assert.equal(applied.confirmedBy, 'user')
  assert.ok(applied.confirmedAt && applied.policyVersion && applied.templateVersion && applied.engine)
  assert.equal(applied.stopEvidence, 'local_terminal')
  assert.equal(applied.actualModel, null)
  assert.equal(applied.modelEvidence, 'unverified')
  assert.deepEqual(applied.timeline.map(e => e.phase), ['snapshot', 'waiting_engine', 'validating', 'preview', 'applied'])
  assert.equal(applied.changes.length, 2)
  for (const change of applied.changes) {
    assert.ok(change.historyId && change.changedAt && change.beforeRevision < change.afterRevision)
    assert.equal(change.actor, 'user')
  }
  const log = JSON.stringify(['memory_tidy_runs', 'memory_tidy_suggestions', 'memory_tidy_changes']
    .map(table => f.db.db.prepare('SELECT * FROM ' + table).all()))
  assert.doesNotMatch(log, /项目规范|ORBIT42|两条相同/)
  assert.ok(!log.includes(run.planId))
  const entries = await f.rpc('list-memory-history', { batchId: run.batchId })
  assert.deepEqual(entries.history.map(h => h.action), ['merge_keep', 'merge_archive'])
  await assert.rejects(f.apply(run.planId), { status: 409 })
  const view = await undo(f, run.batchId)
  assert.equal(view.modified, false)
  assert.deepEqual(view.versions.map(v => v.memoryId), [keepId, memoryId])
  assert.deepEqual(view.versions[0].sources, [memoryId])
  assert.deepEqual(view.versions[0].restoreSources, [])
  const done = await undo(f, run.batchId, view.rollbackPlanId)
  assert.equal(done.modified, true)
  assert.deepEqual(f.db.listMemories(), initial)
  assert.equal(f.db.listMemories({ query: 'ORBIT42' }).length, 2)
  if (hasFts5()) assert.equal(ftsCount(), 2)
  assert.deepEqual(delta(archived.nextKnown).added.map(m => m.id), [memoryId])
  const past = (await f.status({ history: true, batchId: run.batchId })).history
  assert.deepEqual(past.map(r => r.outcome), ['rolled_back', 'applied', 'preview'])
  assert.ok(past[1].changes.every(c => c.compensationBatchId === done.batchId))
  await assert.rejects(undo(f, run.batchId, view.rollbackPlanId), { status: 409 })
})

test('回滚预览后有编辑、脱敏、遗忘、权限变化或历史过期，整批拒绝并单列补偿提案', async t => {
  for (const reason of ['later_edit', 'redacted', 'missing', 'scope_changed', 'history_expired']) {
    const f = setup(t)
    duplicatePair(f)
    const run = await f.start()
    const { keepId, archiveIds: [id] } = run.accepted[0]
    const applied = await f.apply(run.planId)
    const view = await undo(f, run.batchId)
    if (reason === 'later_edit') f.db.saveMemory({ id, content: '后续编辑' })
    if (reason === 'missing') f.db.deleteMemory(id)
    if (reason === 'scope_changed') f.db.saveMemory({ id, scopeId: f.other })
    if (reason === 'redacted') f.db.db.prepare('UPDATE memory_history SET redacted=1 WHERE id=?').run(applied.applied[0].historyIds[0])
    if (reason === 'history_expired') f.db.db.prepare('DELETE FROM memory_history WHERE id=?').run(applied.applied[0].historyIds[0])
    const revision = f.db.getMemoryRevision()
    const blocked = await undo(f, run.batchId, view.rollbackPlanId)
    assert.equal(blocked.modified, false)
    assert.equal(blocked.blockers[0].reason, reason)
    assert.equal(blocked.blockers[0].memoryId, id)
    assert.ok(blocked.compensationProposalId)
    assert.equal((await f.status({ batchId: blocked.compensationProposalId })).lastRun.outcome, 'compensation_proposed')
    assert.equal(f.db.getMemoryRevision(), revision)
    assert.deepEqual(f.db.getMemory(keepId).mergedFrom, [id])
  }
})

test('绑定身份先于筛选、分页、统计与导出，每次查证都重验，客户端不能冒充确认人', async t => {
  const f = setup(t)
  const [a] = duplicatePair(f)
  const run = await f.start()
  const b = f.save('另一题', '另一项目唯一正文', { scopeId: f.other })
  f.save(b.title, b.content, { scopeId: f.other })
  const foreign = await f.start({ projectId: f.other })
  const card = f.db.createTodo({ projectId: f.projectId, title: '本项目', agentId: 'agent-builder' })
  f.db.updateTodo(card.id, { sessionId: 'bound-session' })
  const bound = { identity: { sessionId: 'bound-session' } }
  const call = (rpc, args) => f.rpc(rpc, { ...args, identity: { sessionId: 'chief' }, actor: 'user', readScope: null }, bound)
  const status = await call('get-memory-tidy-status', { history: true, limit: 1 })
  assert.equal(status.planId, '')
  assert.equal(status.history[0].runId, run.runId)
  assert.equal((await call('get-memory-governance', { projectId: f.other })).memories.length, 2)
  assert.deepEqual((await call('list-memory-history', { memoryId: b.id })).history, [])
  assert.equal((await call('list-memories', { limit: 1 })).memories[0].scopeId, f.projectId)
  assert.equal((await call('search-workspace', { query: '另一项目唯一正文' })).memories.length, 0)
  const exported = await call('export-memory-tidy', { limit: 1 })
  assert.deepEqual(exported.history.map(r => r.runId), [run.runId])
  assert.doesNotMatch(JSON.stringify(exported), /ORBIT42|项目规范|另一题|另一项目唯一正文|两条相同/)
  for (const runId of [foreign.runId, 'unknown']) {
    assert.deepEqual((await call('get-memory-tidy-status', { runId, history: true })).history, [])
    await assert.rejects(call('get-memory-tidy-evidence', { runId, memoryId: b.id }), { status: 404, message: '整理记录或证据不存在' })
  }
  const proof = { runId: run.runId, memoryId: a.id }
  assert.equal((await call('get-memory-tidy-evidence', proof)).content, a.content)
  await assert.rejects(call('tidy-memories', { projectId: f.projectId, planId: run.planId }), { status: 403 })
  await assert.rejects(call('rollback-memory-tidy', { batchId: run.batchId }), { status: 403 })
  f.db.updateTodo(card.id, { sessionId: 'different-session' })
  await assert.rejects(call('get-memory-tidy-evidence', proof), { status: 404 })
  assert.deepEqual((await call('export-memory-tidy', {})).history, [])
  f.db.saveMemory({ id: a.id, content: '更正内容' })
  await assert.rejects(f.rpc('get-memory-tidy-evidence', proof), { status: 404 })
  await assert.rejects(f.apply(run.planId), { status: 409 })
})

test('无计划仍可直写，exact 仍即时去重，旧回执不补造证据', async t => {
  const f = setup(t)
  const legacy = { runId: 'historic', outcome: 'empty', operations: [] }
  f.db.setKv('memory_tidy_runs', [legacy])
  assert.deepEqual((await f.rpc('get-memory-tidy-status')).lastRun, { ...legacy, evidenceStatus: '历史未记录' })
  assert.equal((await f.status()).lastRun, null)
  duplicatePair(f)
  const old = await f.rpc('tidy-memories', { projectId: f.projectId, dryRun: false })
  assert.equal(old.modified, true)
  assert.equal(old.archivedCount, 1)
  assert.equal(old.trigger, 'legacy_direct')
  const pair = [1, 2].map(() => f.save('现场', '记录'))
  const { digest } = await f.rpc('curate-memories', { exact: true })
  assert.equal(digest.archived.count, 1)
  assert.ok(pair.some(m => f.db.getMemory(m.id).archivedAt))
  assert.equal(f.prompts.length, 1)
})

test('原文过期或复查题失去唯一答案则弃权，拒绝理由和无变更按批次可追溯', async t => {
  const f = setup(t)
  const [first] = duplicatePair(f)
  f.ops = ([a, b]) => {
    f.db.saveMemory({ id: first.id, content: '新修订' })
    return [merge(a, b)]
  }
  const stale = await f.start()
  assert.equal(stale.outcome, 'empty')
  assert.equal(stale.skipped[0].reason, 'source_expired')
  const current = f.save('测试记录', '测试已完成')
  f.ops = (refs, text) => [retire(text.split('\n').find(s => s.includes(current.title)).match(/M\d+#[\da-f]+/)[0])]
  const declined = await f.start()
  assert.equal(declined.comparison.verdict, 'regression')
  assert.equal(declined.skipped[0].reason, 'recall_regression')
  assert.equal(declined.planId, '')
  const history = (await f.status({ history: true, batchId: declined.batchId, outcome: 'empty' })).history
  assert.equal(history.length, 1)
  assert.equal(history[0].skipped[0].reason, 'recall_regression')
})

test('旧计划不跨重启，录入中的运行记为失联，拒绝在审计中复制原文或模型错误', async t => {
  const f = setup(t)
  const [first] = duplicatePair(f)
  f.ops = ([a, b]) => [{ ...merge(a, b), why: first.content }, { op: first.content }]
  const preview = await f.start()
  const { runId } = preview
  const fake = { runId: 'old', batchId: 'old', scope: preview.scope, scopeId: preview.scopeId,
    outcome: 'running', timeline: [], startedAt: Date.now() }
  f.db.recordMemoryTidyRun(fake)
  f.reboot()
  const old = await f.status({ runId: 'old' })
  assert.equal(old.lastRun.outcome, 'stale')
  assert.equal(old.lastRun.stopEvidence, 'restart_unknown')
  assert.equal((await f.status({ runId })).planId, '')
  await assert.rejects(f.apply(preview.planId), { status: 409 })
  assert.equal(f.db.getMemory(first.id).archivedAt, 0)
  f.ops = () => { throw new Error(first.content) }
  const failed = await f.start()
  assert.equal(failed.outcome, 'failed')
  assert.equal((await f.status({ outcome: 'failed' })).lastRun.runId, failed.runId)
  assert.doesNotMatch(JSON.stringify(f.db.getKv('memory_tidy_runs')), /ORBIT42/)
  f.db.deleteMemory(first.id)
  assert.doesNotMatch(JSON.stringify(await f.rpc('export-memory-tidy', {})), /ORBIT42/)
  await assert.rejects(f.rpc('get-memory-tidy-evidence', { runId, memoryId: first.id }), { status: 404 })
})

test('旧无计划接口仍逐项报告漂移，新接口确认只接受整个建议且不重用计划', async t => {
  const f = setup(t)
  for (let i = 0; i < 8; i++) f.save('观测', '观测已结束')
  const [first, second] = f.db.listMemories()
  f.ops = ([a, b]) => {
    f.db.saveMemory({ id: first.id, content: '最新记录' })
    return [retire(a), retire(b)]
  }
  const direct = await f.rpc('tidy-memories', { projectId: f.projectId, dryRun: false })
  assert.equal(direct.driftedCount, 1)
  assert.equal(direct.archivedCount, 1)
  assert.deepEqual(direct.operations.map(op => op.id), [second.id])
  assert.equal(f.db.getMemory(first.id).archivedAt, 0)
  await f.rpc('undo-memory-history', { historyId: direct.operations[0].historyId })
  assert.equal(f.db.getMemory(second.id).archivedAt, 0)
  f.ops = ([, a, b, c, d]) => [merge(a, b), merge(c, d)]
  const run = await f.start()
  assert.equal(run.accepted.length, 2)
  await assert.rejects(f.apply(run.planId, { indices: [9] }), { status: 409 })
  const result = await f.apply(run.planId, { indices: [1] })
  assert.equal(result.archivedCount, 1)
  assert.equal(result.comparison.phase, 'transaction')
  assert.equal(result.skipped[0].reason, 'not_selected')
  assert.equal(result.applied[0].keepId, run.accepted[1].keepId)
  await assert.rejects(f.apply(run.planId), { status: 409 })
})

test('回滚写审计失败时，记忆、历史和来源边一起回退', async t => {
  const f = setup(t)
  duplicatePair(f)
  const run = await f.start()
  await f.apply(run.planId)
  const before = f.db.listMemories({ archived: 'include' })
  const revision = f.db.getMemoryRevision()
  const view = await undo(f, run.batchId)
  f.db.db.exec(`CREATE TEMP TRIGGER block_restore BEFORE INSERT ON memory_tidy_runs
    WHEN NEW.outcome='rolled_back' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END`)
  await assert.rejects(undo(f, run.batchId, view.rollbackPlanId), /audit unavailable/)
  assert.deepEqual(f.db.listMemories({ archived: 'include' }), before)
  assert.equal(f.db.getMemoryRevision(), revision)
  assert.deepEqual((await undo(f, run.batchId)).versions, view.versions)
})

test('导入审计表引入前的规范备份保留旧回执，拒绝仅缺部分表的库', async t => {
  const { root } = tempDir(t, 'ic-k539-legacy-')
  createSessionRuntime({ dataDir: root, adapters: {} }).close()
  const core = openCoreDb({ dataDir: root })
  core.setKv('memory_tidy_runs', [{ runId: 'historic', outcome: 'empty', operations: [] }])
  core.close()
  const filesAt = path => BACKUP_DATABASES.map(name => join(path, name))
  const previous = join(root, 'previous')
  const entries = projectDatabases({ dir: previous, files: filesAt(root), scope: 'full' })
  const files = filesAt(previous)
  const source = new DatabaseSync(files[1])
  try {
    source.exec('DROP TABLE memory_tidy_changes')
    entries[1].schema = schemaHash(source)
    assert.throws(() => projectDatabases({ dir: join(root, 'partial'), files, entries, scope: 'full' }))
    source.exec('DROP TABLE memory_tidy_suggestions; DROP TABLE memory_tidy_runs')
    entries[1].schema = schemaHash(source)
  } finally { source.close() }
  const dir = join(root, 'restored')
  projectDatabases({ dir, files, entries, scope: 'full' })
  const restored = openCoreDb({ dataDir: dir })
  try {
    const [legacy] = restored.listMemoryTidyRuns()
    assert.equal(legacy.runId, 'historic')
    assert.equal(legacy.evidenceStatus, '历史未记录')
    assert.equal(restored.listMemoryTidyRuns({ exporting: true }).length, 0)
  } finally { restored.close() }
})

test('跨项目确认保留原项目提示，跨域确认使用范围提示，均不消耗原计划', async t => {
  const f = setup(t)
  duplicatePair(f)
  const { planId } = await f.start()
  await assert.rejects(f.apply(planId, { projectId: f.other }), {
    status: 409, code: 'RPC_BAD_INPUT', message: '整理预览与当前项目不匹配，请重新扫描预览',
  })
  await assert.rejects(f.apply(planId, { scope: 'global' }), {
    status: 409, code: 'RPC_BAD_INPUT', message: '整理预览与当前范围不匹配，请重新扫描预览',
  })
  assert.equal(f.db.listMemories({ archived: 'only' }).length, 0)
  assert.equal((await f.apply(planId)).archivedCount, 1)
  assert.equal(f.prompts.length, 1)
})
