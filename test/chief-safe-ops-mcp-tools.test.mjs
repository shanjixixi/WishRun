// @tier integration @area topics todos cards runtime server engine
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCoreEngine, NATIVE_MCP_TOOL_NAMES } from '../src/core/index.mjs'
import { evaluatePermissionPolicy, READONLY_WORKER_MCP_TOOLS, REVIEWER_KERNEL_MCP_READ_TOOLS } from '../src/harness/acp/adapter.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createDeferredGate } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const OPS = ['resume_topic_queue', 'reopen_todo', 'close_todo']
const AUDIT = 'chief_safe_ops_audit'
const log = { info() {}, warn() {}, error() {}, debug() {} }

function fixture(t, runtime) {
  const { root, defer } = tempDir(t, 'ic-k490-ops-')
  const dataDir = join(root, 'data')
  if (!runtime) {
    runtime = createSessionRuntime({
      dataDir, log, adapter: { createSession() {}, onUpdate() { return () => {} }, async prompt() {} },
    })
    defer(() => runtime.close())
  }
  const events = []
  const engine = createCoreEngine({
    dataDir, workspaceDir: join(root, 'ws'), runtime, log, startupRecovery: false, drainOnStartup: false,
    emitEvent: (type, payload) => events.push([type, payload]),
  })
  defer(() => engine.dispose())
  const { db, tools, orchestrator } = engine
  const projectId = db.createProject({ name: 'chief ops', mode: 'repo' }).id
  const topicId = db.createTopic({ title: '总管', projectId, sessionId: 'chief', autopilot: false }).id
  const todo = (phase, extra) => db.createTodo({ projectId, topicId, title: phase, phase, kind: 'research', ...extra })
  const call = (name, args, sessionId = 'chief') => tools.get(name).execute(args, sessionId === null ? {} : { identity: { sessionId } })
  const audit = () => db.getKv(AUDIT, [])
  return { db, tools, orchestrator, runtime, projectId, topicId, todo, call, audit, events, defer }
}

async function connect({ tools, defer }) {
  const bridge = createMcpBridge({ tools, makeRun: identity => ({ identity }), log })
  await bridge.listen(0)
  defer(() => bridge.close())
  return async (sessionId, name, args) => {
    const token = sessionId === null ? 'unknown' : bridge.issueToken({ sessionId })
    const rpc = name ? { method: 'tools/call', params: { name, arguments: args } } : { method: 'tools/list' }
    const res = await fetch(bridge.urlFor(token), {
      method: 'POST', headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...rpc }),
    })
    assert.equal(res.status, 200)
    return res.json()
  }
}

test('仅追加三项总管写工具，清单和真实桥接均为 56 项，ACP 审查与只读会话全拒', async t => {
  const ctx = fixture(t)
  const { tools, call } = ctx
  assert.equal(NATIVE_MCP_TOOL_NAMES.length, 56)
  assert.equal(NATIVE_MCP_TOOL_NAMES[52], 'wait_for_external')
  assert.deepEqual(NATIVE_MCP_TOOL_NAMES.slice(-3), OPS)
  assert.equal(tools.size, 56)
  assert.deepEqual([...tools.keys()], NATIVE_MCP_TOOL_NAMES)
  for (const name of ['confirm_todo_stopped', 'confirm_topic_stopped', 'confirm_maintenance_stopped', 'clear_topic_queue']) {
    assert.equal(tools.has(name), false, name)
  }
  const post = await connect(ctx)
  const listed = (await post('chief')).result.tools
  assert.deepEqual(listed.map(tool => tool.name), NATIVE_MCP_TOOL_NAMES)
  for (const name of OPS) {
    const tool = tools.get(name)
    const key = name === 'resume_topic_queue' ? 'topic_id' : 'todo_id'
    assert.equal(tool.readOnly, false)
    assert.match(tool.description, /^仅总管。/)
    assert.deepEqual(Object.keys(tool.inputSchema.properties), [key])
    assert.equal(tool.inputSchema.properties[key].type, 'string')
    assert.deepEqual(tool.inputSchema.required, [key])
    assert.equal(listed.find(entry => entry.name === name).annotations?.readOnlyHint, undefined)
    for (const value of [undefined, '  ', 42]) {
      assert.match((await call(name, { [key]: value })).error, new RegExp('非空 ' + key))
    }
    assert.equal(REVIEWER_KERNEL_MCP_READ_TOOLS.includes(name), false)
    assert.equal(READONLY_WORKER_MCP_TOOLS.includes(name), false)
    const args = { [key]: 'example' }
    const mcpName = 'mcp__infinite-code__' + name
    for (const [engine, toolCall] of [
      ['claude-code', { kind: 'other', name: mcpName, title: 'infinite-code: ' + name, rawInput: args }],
      ['', { kind: 'other', title: mcpName }],
      ['antigravity', { kind: 'execute', name: 'call_mcp_tool', title: 'MCP Tool ' + name,
        rawInput: { Arguments: args, ServerName: 'infinite-code_0123abcd', ToolName: name } }],
    ]) {
      const gate = opts => evaluatePermissionPolicy({ policy: 'allow', engine, toolCall, ...opts }).effectivePolicy
      assert.equal(gate({ sessionRole: 'reviewer' }), 'reject', name)
      for (const sessionRole of ['reviewer', 'builder', 'executor']) {
        assert.equal(gate({ sessionRole, readOnly: true, allowWorkerTools: true }), 'reject', name)
      }
    }
  }
  assert.equal(evaluatePermissionPolicy({
    policy: 'allow', sessionRole: 'reviewer', toolCall: { kind: 'other', title: 'mcp__infinite-code__get_todo_detail' },
  }).effectivePolicy, 'allow')
})

test('非总管直调和经真实 MCP 桥接均被拒绝，队列、任务、流水与审计不变', async t => {
  const ctx = fixture(t)
  const { db, runtime, orchestrator, todo, call, audit, events } = ctx
  const post = await connect(ctx)
  const target = db.createTopic({ title: '待发送' }).id
  db.enqueueTopicMessage(target, '排队消息')
  db.updateTopic(target, { queuePaused: true })
  const open = todo('todo')
  const closed = todo('closed')
  todo('building', { sessionId: 'builder', reviewSessionId: 'reviewer' })
  const session = role => runtime.createSession({ role, projectId: ctx.projectId }).id
  const chief = session('chief')
  db.updateTopic(ctx.topicId, { sessionId: chief })
  const live = session('executor')
  for (const sid of [live, 'cold']) {
    db.startExecutorTurn(db.createTopic({ title: '执行话题' }).id, 'agent-builder', sid)
  }
  const old = todo('todo', { sessionId: 'retired' })
  await orchestrator.deleteTodoSafely({ todoId: old.id })
  assert.equal(orchestrator.isRetiredCardSession('retired'), true)
  const callers = ['builder', 'reviewer', live, 'cold', 'retired', session('builder'), session('reviewer'),
    session('custom'), session(''), 'unknown', '', '  ', null]
  const snapshot = () => ({
    topic: db.getTopic(target), queue: db.listTopicQueue(target), messages: db.listTopicMessages(target).messages,
    open: db.getTodo(open.id), closed: db.getTodo(closed.id), journal: db.listWorkJournal(), audit: audit(), events: events.length,
  })
  const before = snapshot()
  for (const [name, args] of [
    ['resume_topic_queue', { topic_id: target }], ['reopen_todo', { todo_id: closed.id }], ['close_todo', { todo_id: open.id }],
  ]) {
    for (const sid of callers) {
      const result = await call(name, args, sid)
      assert.equal(result.ok, false, name)
      assert.match(result.error, /权限不足|执行会话仅可写入本话题产物/)
      const rpc = await post(sid, name, args)
      if (sid === null) assert.equal(rpc.error.code, -32001)
      else {
        assert.equal(rpc.result.isError, true)
        assert.equal(rpc.result.content[0].text, result.error)
      }
    }
  }
  assert.deepEqual(snapshot(), before)
  for (const [name, args] of [
    ['resume_topic_queue', { topic_id: ctx.topicId }], ['reopen_todo', { todo_id: closed.id }], ['close_todo', { todo_id: open.id }],
  ]) {
    const { result } = await post(chief, name, args)
    assert.equal(result.isError, false, name)
    const receipt = JSON.parse(result.content[0].text)
    assert.equal(receipt.ok, true)
    assert.equal('audit' in receipt, false)
  }
  assert.deepEqual(audit().map(entry => entry.tool), OPS)
  for (const entry of audit()) {
    assert.ok(entry.at > 0)
    assert.equal(entry.actor, 'chief')
    assert.equal(entry.callerSessionId, chief)
  }
})

test('恢复暂停话题后按序发送，回执区分启动了回合与空队列', async t => {
  const runs = []
  let session
  const { db, orchestrator, call, events, audit } = fixture(t, {
    createSession(input) { return (session = { ...input, id: 'target' }) },
    getSession: () => session,
    messages: () => ({ messages: [] }),
    run(sessionId) {
      const run = { session_id: sessionId, run_id: 'run-' + runs.length }
      runs.push(run)
      return run
    },
  })
  const topicId = db.createTopic({ title: '队列' }).id
  for (const text of ['第一条', '第二条']) db.enqueueTopicMessage(topicId, text, { deferredChatLog: true })
  db.updateTopic(topicId, { queuePaused: true })
  const resume = () => call('resume_topic_queue', { topic_id: topicId })
  const result = await resume()
  assert.equal(result.ok, true, result.error)
  assert.deepEqual(JSON.parse(result.content), { ok: true, topicId, launched: true, queuePaused: false })
  assert.equal(audit()[0].topicId, topicId)
  assert.equal(audit()[0].launched, true)
  assert.equal(runs.length, 1)
  assert.deepEqual(db.listTopicQueue(topicId).map(row => row.text), ['第二条'])
  const finish = () => orchestrator.handleRuntimeEvent({ type: 'chat.run.completed', data: runs.at(-1) })
  await finish()
  assert.equal(runs.length, 2)
  await finish()
  assert.deepEqual(db.listTopicQueue(topicId), [])
  assert.deepEqual(db.listTopicMessages(topicId).messages.filter(m => m.role === 'user').map(m => m.content), ['第一条', '第二条'])

  db.updateTopic(topicId, { queuePaused: true })
  events.length = 0
  assert.deepEqual(JSON.parse((await resume()).content), { ok: true, topicId, launched: false, queuePaused: false })
  assert.equal(db.getTopic(topicId).queuePaused, false)
  assert.ok(events.some(([type, data]) => type === 'core.topic.updated' && data.topicId === topicId))
})

test('恢复队列保留运行中、归档、未确认停止、未结算 outbox 和停止中的拒绝路径', async t => {
  const gate = createDeferredGate()
  const runtime = { stop: () => gate.enter() }
  const { db, orchestrator, call, audit } = fixture(t, runtime)
  const topicId = db.createTopic({ title: '待恢复', sessionId: 'target' }).id
  const queued = db.enqueueTopicMessage(topicId, '保持暂停')
  const refused = async pattern => {
    const result = await call('resume_topic_queue', { topic_id: topicId })
    assert.equal(result.ok, false)
    assert.match(result.error, pattern)
    assert.equal(db.getTopic(topicId).queuePaused, true)
    assert.deepEqual(db.listTopicQueue(topicId), [queued])
    assert.deepEqual(audit(), [])
  }
  db.updateTopic(topicId, { queuePaused: true, running: true })
  await refused(/空闲或恢复归档/)
  db.updateTopic(topicId, { running: false, archived: true })
  await refused(/空闲或恢复归档/)
  db.updateTopic(topicId, { archived: false })
  runtime.pendingCancellation = sid => sid === 'target'
  await refused(/尚未确认停止/)
  runtime.pendingCancellation = () => false

  // A settlement without a matching session owner stays pending even after the flush.
  let flushed = false
  runtime.listPendingOutbox = () => [{ topicId, sessionId: 'unrelated', runId: 'pending' }]
  runtime.flushPendingCommits = () => { flushed = true }
  await refused(/待同步的回合结算/)
  assert.equal(flushed, true)
  runtime.listPendingOutbox = () => []
  const stopping = orchestrator.stopTopicRun(topicId)
  try {
    await gate.waitEntered()
    assert.equal(db.getTopic(topicId).running, false)
    await refused(/空闲或恢复归档/)
  } finally {
    gate.release()
    await stopping
  }
})

test('总管只能关闭 todo、queued、failed，拒绝真值 force，成功流水标记 chief', async t => {
  const { db, call, todo, audit, events, projectId, orchestrator } = fixture(t)
  for (const from of ['todo', 'queued', 'failed']) {
    const { id: todoId } = todo(from)
    if (from === 'queued') db.enqueueTodoBuild({ todoId, projectId })
    const args = { todo_id: todoId }
    for (const force of [true, 1, 'false']) {
      const refused = await call('close_todo', { ...args, force })
      assert.match(refused.error, /不支持 force/)
      assert.equal(db.getTodo(todoId).phase, from)
      assert.deepEqual(db.listWorkJournal({ todoId }), [])
    }
    const result = await call('close_todo', from === 'todo' ? { ...args, force: false } : args)
    assert.equal(result.ok, true, result.error)
    assert.deepEqual(JSON.parse(result.content), { ok: true, todoId, from, phase: 'closed' })
    if (from === 'queued') {
      assert.deepEqual(await orchestrator.drainTodoQueue(), [])
      assert.equal(db.getTodoQueueItem(todoId), null)
    }
    assert.equal(db.getTodo(todoId).phase, 'closed')
    assert.deepEqual(db.listWorkJournal({ todoId }).map(row => [row.actor, row.eventKind]), [['chief', 'closed']])
    assert.ok(events.some(([type, data]) => type === 'core.todo.updated' && data.todoId === todoId))
    assert.deepEqual(audit().at(-1), { at: result.data.audit.at, actor: 'chief', callerSessionId: 'chief', tool: 'close_todo', todoId, from, to: 'closed' })
  }
  assert.equal(audit().length, 3)
})

test('关闭白名单外的任务不改阶段、不替代决策卡、不写流水、不广播', async t => {
  const { db, call, todo, audit, events } = fixture(t)
  for (const phase of ['confirm', 'review', 'building', 'reviewing', 'merging', 'done', 'closed']) {
    const task = todo(phase)
    const todoId = task.id
    const card = db.createCard({ todoId, kind: 'decision', title: '仍需用户拍板' })
    const observations = db.listCardObservations(card.id)
    const result = await call('close_todo', { todo_id: todoId })
    assert.equal(result.ok, false, phase)
    assert.match(result.error, /todo.*queued.*failed/)
    assert.deepEqual(db.getTodo(todoId), task)
    assert.deepEqual(db.getCard(card.id), card)
    assert.deepEqual(db.listCardObservations(card.id), observations)
    assert.deepEqual(db.listWorkJournal({ todoId }), [])
  }
  assert.deepEqual(audit(), [])
  assert.deepEqual(events, [])
})

test('白名单内仍有会话在跑时保留 ITEM_HAS_OPEN_WORK', async t => {
  const { db, call, todo, audit, orchestrator } = fixture(t, { isRunning: sid => sid === 'busy' })
  const task = todo('failed', { sessionId: 'busy' })
  const todoId = task.id
  await assert.rejects(orchestrator.closeTodo({ todoId, caller: 'chief' }), { code: 'ITEM_HAS_OPEN_WORK', status: 409 })
  const refused = await call('close_todo', { todo_id: todoId, force: false })
  assert.match(refused.error, /ITEM_HAS_OPEN_WORK.*关联会话尚未确认退出/)
  assert.deepEqual(db.getTodo(todoId), task)
  assert.deepEqual(db.listWorkJournal({ todoId }), [])
  assert.deepEqual(audit(), [])
})

test('重开清空旧合入、审查和门禁，代码卡重新受 COMPLETE_REFUSED 保护', async t => {
  const { db, call, todo, orchestrator, events, audit } = fixture(t)
  const sha = 'a'.repeat(40)
  const { id: todoId } = todo('done', {
    kind: 'code', mergeCommitSha: 'b'.repeat(40), reviewSha: sha, review: { verdict: 'APPROVED' },
    testGate: { executed: true, exitCode: 0, headSha: sha },
  })
  const args = { todo_id: todoId }
  const result = await call('reopen_todo', args)
  assert.equal(result.ok, true, result.error)
  assert.deepEqual(JSON.parse(result.content), { ok: true, todoId, from: 'done', phase: 'todo' })
  const reopened = db.getTodo(todoId)
  assert.deepEqual([reopened.mergeCommitSha, reopened.reviewSha, reopened.review, reopened.testGate], ['', '', null, null])
  assert.equal(reopened.timeline.at(-1).event, '重新打开任务卡')
  assert.ok(events.some(([type, data]) => type === 'core.todo.updated' && data.todoId === todoId))
  assert.deepEqual([audit()[0].todoId, audit()[0].from, audit()[0].to], [todoId, 'done', 'todo'])
  assert.match((await call('reopen_todo', args)).error, /Transition REOPEN is not allowed from phase "todo"/)
  await assert.rejects(orchestrator.completeTodo({ todoId, caller: 'chief' }), { code: 'COMPLETE_REFUSED', status: 409 })
  assert.match((await call('complete_todo', args)).error, /COMPLETE_REFUSED.*代码卡尚未合入主分支/)
  assert.deepEqual(db.getTodo(todoId), reopened)
  assert.equal(audit().length, 1)
})

test('持久审计只保留最近 50 次，写入失败不改变已完成操作的结果', async t => {
  const { db, call, todo, audit } = fixture(t)
  const previous = Array.from({ length: 50 }, (_, at) => ({ at }))
  db.setKv(AUDIT, previous)
  const { id: todoId } = todo('failed')
  const reopened = await call('reopen_todo', { todo_id: todoId })
  assert.equal(reopened.ok, true, reopened.error)
  assert.deepEqual(audit(), [...previous.slice(1), reopened.data.audit])
  const setKv = db.setKv
  t.mock.method(db, 'setKv', (key, value) => {
    if (key === AUDIT) throw new Error('audit write failed')
    return setKv(key, value)
  })
  const closed = await call('close_todo', { todo_id: todoId })
  assert.equal(closed.ok, true, closed.error)
  assert.equal(db.getTodo(todoId).phase, 'closed')
  assert.deepEqual(audit().at(-1), reopened.data.audit)
})
