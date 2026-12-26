// @tier integration @area topics todos runtime server
// Chief-only rescue / troubleshooting MCP tools (54–60):
//   confirm_todo_stopped / confirm_topic_stopped / confirm_maintenance_stopped / resume_topic_queue /
//   clear_topic_queue / reopen_todo / close_todo.
//   A. registration, schemas and red lines: 60 tools; no deploy approval, forced or unreviewed merge, or forced close
//      exposed; none of the 7 is in the reviewer read-only set or the read-only worker set, and the ACP gate rejects
//      them for reviewer and read-only sessions of every shape.
//   B. permissions over the real MCP bridge and by direct call: builder / reviewer / executor (live and cold) /
//      retired / unbound / custom / unknown / anonymous callers are refused with nothing changed; the chief passes.
//      Missing verification_note and calls outside an unconfirmed stop are refused. Queue resume / clear and card
//      reopen / close succeed for the chief and keep the state machine's refusals.
//   C–E. real unconfirmed stops (fake Hermes gateway process, kernel crash and reboot) on a card, on a topic and on a
//      memory tidy-up: refused while the guard says no, released by the chief with a note, and the note is on record.
//   F. what the bridge sends the model: a long cleared queue stays within the receipt budget, a refusal keeps its reason.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HERMES_ACP_MANIFEST } from '../src/adapters/hermes-acp.mjs'
import { createCoreEngine, NATIVE_MCP_TOOL_NAMES } from '../src/core/index.mjs'
import { createAcpAdapter, evaluatePermissionPolicy, READONLY_WORKER_MCP_TOOLS, REVIEWER_KERNEL_MCP_READ_TOOLS } from '../src/harness/acp/adapter.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createRuntimeEventForwarder } from './helpers/runtime-event-forwarder.mjs'
import { waitFor } from './helpers/real-render.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const log = { info() {}, warn() {}, error() {}, debug() {} }
const FAKE_AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const SAFE_OPS = Object.freeze([
  'confirm_todo_stopped', 'confirm_topic_stopped', 'confirm_maintenance_stopped',
  'resume_topic_queue', 'clear_topic_queue', 'reopen_todo', 'close_todo',
])
const CONFIRMS = SAFE_OPS.slice(0, 3)
const NOTE = '已在网关会话列表核实：该会话零在途、零排队回合（测试）'
const AUDIT_KV = 'chief_safe_ops_audit'
const chiefRun = sessionId => ({ identity: { sessionId } })
const auditOf = db => db.getKv(AUDIT_KV, [])

function argsFor(tool, { todoId = 'td-missing', topicId = 'topic-missing' } = {}) {
  if (tool === 'confirm_maintenance_stopped') return { kind: 'tidy', session_id: 'kernel-missing', verification_note: NOTE }
  if (tool === 'confirm_todo_stopped') return { todo_id: todoId, verification_note: NOTE }
  if (tool === 'confirm_topic_stopped') return { topic_id: topicId, verification_note: NOTE }
  if (tool === 'resume_topic_queue' || tool === 'clear_topic_queue') return { topic_id: topicId }
  return { todo_id: todoId }
}

async function mcpPost(url, method, params = {}, id = 1) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
  assert.equal(res.status, 200)
  return res.json()
}

// ── A ───────────────────────────────────────────────────────────────────────────────────────────────────────────
test('A 注册与红线：60 个工具、7 个总管救卡工具的 schema，未暴露部署放行 / 强制或未审合入 / 强制关闭，只读集合与权限门全拒', async t => {
  const { root } = tempDir(t, 'ic-chief-ops-reg-')
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), adapters: new Map(), log })
  t.after(() => engine.dispose())
  assert.equal(NATIVE_MCP_TOOL_NAMES.length, 60)
  assert.ok(Object.isFrozen(NATIVE_MCP_TOOL_NAMES))
  assert.deepEqual(NATIVE_MCP_TOOL_NAMES.slice(-7), SAFE_OPS, 'appended last, in order')
  assert.equal(NATIVE_MCP_TOOL_NAMES[52], 'wait_for_external')
  assert.equal(new Set(NATIVE_MCP_TOOL_NAMES).size, 60)
  assert.equal(engine.tools.size, 60)
  assert.deepEqual([...engine.tools.keys()], [...NATIVE_MCP_TOOL_NAMES])

  for (const name of SAFE_OPS) {
    const tool = engine.tools.get(name)
    assert.ok(tool, name)
    assert.equal(tool.readOnly, false, `${name} is a write tool`)
    assert.match(tool.description, /^仅总管。/, name)
    const props = Object.keys(tool.inputSchema.properties)
    for (const key of props) assert.doesNotMatch(key, /force|unreviewed|approve|human|deploy|skip/i, `${name}.${key}`)
    if (CONFIRMS.includes(name)) {
      assert.ok(tool.inputSchema.required.includes('verification_note'), `${name} requires verification_note`)
      assert.equal(tool.inputSchema.properties.verification_note.type, 'string')
    } else {
      assert.equal(props.includes('verification_note'), false, name)
    }
  }
  assert.deepEqual(engine.tools.get('confirm_maintenance_stopped').inputSchema.required, ['kind', 'session_id', 'verification_note'])

  // Red lines: no deploy approval, no forced / unreviewed merge, no forced completion or close via MCP.
  for (const name of NATIVE_MCP_TOOL_NAMES) assert.doesNotMatch(name, /deploy|approve|force|unreviewed/i, name)
  assert.equal(engine.tools.has('approve_deploy'), false)
  assert.equal(typeof engine.orchestrator.approveDeploy, 'function', 'the orchestrator still has it, only for the user RPC')
  assert.deepEqual(Object.keys(engine.tools.get('merge_build').inputSchema.properties), ['todo_id', 'commit_message', 'acceptance_results'])
  assert.deepEqual(Object.keys(engine.tools.get('complete_todo').inputSchema.properties), ['todo_id', 'acceptance_results'])
  assert.deepEqual(Object.keys(engine.tools.get('close_todo').inputSchema.properties), ['todo_id'])

  // Read-only lock and reviewer gate: never on an allow list, rejected for every caller shape.
  for (const name of SAFE_OPS) {
    assert.equal(REVIEWER_KERNEL_MCP_READ_TOOLS.includes(name), false, name)
    assert.equal(READONLY_WORKER_MCP_TOOLS.includes(name), false, name)
    const claudeShape = { kind: 'other', name: `mcp__infinite-code__${name}`, title: `infinite-code: ${name}`, rawInput: { todo_id: 't' } }
    const kimiShape = { kind: 'other', title: `mcp__infinite-code__${name}` }
    const antigravityShape = {
      name: 'call_mcp_tool', kind: 'execute', title: `MCP Tool ${name}`,
      rawInput: { Arguments: { todo_id: 't' }, ServerName: 'infinite-code_0123abcd', ToolName: name },
    }
    for (const [engineName, call] of [['claude-code', claudeShape], ['', kimiShape], ['antigravity', antigravityShape]]) {
      const gate = o => evaluatePermissionPolicy({ policy: 'allow', engine: engineName, toolCall: call, ...o }).effectivePolicy
      assert.equal(gate({ sessionRole: 'reviewer' }), 'reject', `${name} reviewer ${engineName}`)
      for (const sessionRole of ['reviewer', 'builder', 'executor']) {
        assert.equal(gate({ sessionRole, readOnly: true, allowWorkerTools: true }), 'reject', `${name} read-only ${sessionRole} ${engineName}`)
      }
    }
  }
  // Positive control: the same shapes still let a genuine read-only tool through (the assertions above are not vacuous).
  const readShape = { kind: 'other', name: 'mcp__infinite-code__get_todo_detail', title: 'infinite-code: get_todo_detail', rawInput: { todo_id: 't' } }
  assert.equal(evaluatePermissionPolicy({ policy: 'allow', engine: 'claude-code', sessionRole: 'reviewer', toolCall: readShape }).effectivePolicy, 'allow')

  // The real MCP bridge lists 60 tools; the 7 carry no readOnlyHint.
  const topic = engine.db.createTopic({ title: 'chief ops reg' })
  engine.db.updateTopic(topic.id, { sessionId: 'chief-ops-reg' })
  const bridge = createMcpBridge({ tools: engine.tools, makeRun: identity => ({ identity }), log })
  await bridge.listen(0)
  t.after(() => bridge.close())
  const listed = (await mcpPost(bridge.urlFor(bridge.issueToken({ sessionId: 'chief-ops-reg' })), 'tools/list')).result.tools
  assert.equal(listed.length, 60)
  for (const name of SAFE_OPS) assert.equal(listed.find(x => x.name === name)?.annotations?.readOnlyHint, undefined, name)
})

// ── B ───────────────────────────────────────────────────────────────────────────────────────────────────────────
test('B 权限隔离与参数：非总管调用方全部拒绝且零改动；缺 verification_note / 非未确认停止态拒绝；队列恢复清空、重开关闭卡成功路径', async t => {
  const { root } = tempDir(t, 'ic-chief-ops-acl-')
  const runtime = createSessionRuntime({
    dataDir: join(root, 'data'),
    adapter: { createSession() {}, onUpdate() { return () => {} }, async prompt() {} },
    log,
  })
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, log })
  t.after(() => { engine.dispose(); runtime.close() })
  const { db, tools, orchestrator: o } = engine
  const project = db.createProject({ name: 'acl', ownerAgentId: 'agent-builder', reviewerAgentId: 'agent-reviewer' })
  const topic = db.createTopic({ title: '总管话题', projectId: project.id })
  const chiefSid = runtime.createSession({ role: 'chief' }).id
  db.updateTopic(topic.id, { sessionId: chiefSid })
  const target = db.createTopic({ title: '目标话题', projectId: project.id })
  db.enqueueTopicMessage(target.id, '排队一')
  db.enqueueTopicMessage(target.id, '排队二')
  db.updateTopic(target.id, { queuePaused: true })
  const card = db.createTodo({ projectId: project.id, topicId: topic.id, title: '研究卡', kind: 'research' })
  const workerCard = db.createTodo({ projectId: project.id, topicId: topic.id, title: '执行卡', kind: 'code' })
  db.updateTodo(workerCard.id, { sessionId: 'sess-builder', reviewSessionId: 'sess-reviewer' })
  const execTopic = db.createTopic({ title: '执行话题', projectId: '' })
  const execLive = runtime.createSession({ role: 'executor', agentId: 'agent-builder', projectId: '' }).id
  db.startExecutorTurn(execTopic.id, 'agent-builder', execLive)
  const coldTopic = db.createTopic({ title: '冷执行话题', projectId: '' })
  db.startExecutorTurn(coldTopic.id, 'agent-builder', 'sess-exec-cold')
  const unboundBuilder = runtime.createSession({ role: 'builder', agentId: 'agent-builder', projectId: project.id }).id
  const unboundReviewer = runtime.createSession({ role: 'reviewer', agentId: 'agent-reviewer', projectId: project.id }).id
  const custom = runtime.createSession({ role: 'custom', agentId: 'agent-builder', projectId: project.id }).id
  const doomed = db.createTodo({ projectId: project.id, topicId: topic.id, title: '旧卡', kind: 'research' })
  db.updateTodo(doomed.id, { sessionId: 'sess-retired' })
  await o.deleteTodoSafely({ todoId: doomed.id })
  assert.equal(o.isRetiredCardSession('sess-retired'), true)

  const snapshot = () => ({
    queue: db.listTopicQueue(target.id).map(q => q.text),
    paused: db.getTopic(target.id).queuePaused,
    card: db.getTodo(card.id).phase,
    timeline: db.getTodo(card.id).timeline.length,
    audit: auditOf(db).length,
  })
  const before = snapshot()
  const callers = {
    'builder (card session)': chiefRun('sess-builder'),
    'reviewer (card review session)': chiefRun('sess-reviewer'),
    'executor (live)': chiefRun(execLive),
    'executor (cold)': chiefRun('sess-exec-cold'),
    retired: chiefRun('sess-retired'),
    'unbound builder': chiefRun(unboundBuilder),
    'unbound reviewer': chiefRun(unboundReviewer),
    custom: chiefRun(custom),
    unknown: chiefRun('sess-unknown'),
    'anonymous ({})': {},
    'anonymous (blank id)': chiefRun('   '),
  }
  for (const name of SAFE_OPS) {
    for (const [who, run] of Object.entries(callers)) {
      const res = await tools.get(name).execute(argsFor(name, { todoId: card.id, topicId: target.id }), run)
      assert.equal(res.ok, false, `${name} by ${who}`)
      assert.match(res.error, /权限不足|执行会话仅可写入本话题产物/, `${name} by ${who}`)
    }
  }
  assert.deepEqual(snapshot(), before, 'nothing changed for any refused caller')

  // Over the real MCP bridge: builder and reviewer are refused, the chief reaches the tool.
  const bridge = createMcpBridge({ tools, makeRun: identity => ({ identity }), log })
  await bridge.listen(0)
  t.after(() => bridge.close())
  const overBridge = async (sessionId, name, args) => {
    const url = bridge.urlFor(bridge.issueToken({ sessionId }))
    return (await mcpPost(url, 'tools/call', { name, arguments: args })).result
  }
  for (const sid of ['sess-builder', 'sess-reviewer', unboundReviewer]) {
    const res = await overBridge(sid, 'clear_topic_queue', { topic_id: target.id })
    assert.equal(res.isError, true, sid)
    assert.match(res.content[0].text, /权限不足/)
  }
  assert.deepEqual(snapshot(), before)

  // Chief: verification_note is mandatory on the three confirmations, before anything is looked up.
  const chief = (name, args) => tools.get(name).execute(args, chiefRun(chiefSid))
  for (const name of CONFIRMS) {
    for (const note of [undefined, '', '   ', 42]) {
      const args = { ...argsFor(name, { todoId: card.id, topicId: target.id }), verification_note: note }
      if (note === undefined) delete args.verification_note
      const res = await chief(name, args)
      assert.equal(res.ok, false, `${name} note=${JSON.stringify(note)}`)
      assert.match(res.error, /verification_note/)
    }
  }
  // Chief outside an unconfirmed stop: the native guards refuse, nothing is written.
  assert.match((await chief('confirm_todo_stopped', argsFor('confirm_todo_stopped', { todoId: card.id }))).error, /没有需要人工确认的停止/)
  assert.match((await chief('confirm_topic_stopped', argsFor('confirm_topic_stopped', { topicId: target.id }))).error, /没有需要人工确认的停止/)
  const noMaint = await chief('confirm_maintenance_stopped', argsFor('confirm_maintenance_stopped'))
  assert.equal(noMaint.ok, false)
  assert.match(noMaint.error, /没有需要人工确认的维护会话/)
  assert.deepEqual(noMaint.data, { maintenanceStopUnconfirmed: [] })
  assert.match((await chief('confirm_todo_stopped', { todo_id: 'td-missing', verification_note: NOTE })).error, /Todo not found/)
  assert.match((await chief('reopen_todo', { todo_id: '  ' })).error, /非空 todo_id/)
  assert.match((await chief('resume_topic_queue', {})).error, /非空 topic_id/)
  const forced = await chief('close_todo', { todo_id: card.id, force: true })
  assert.equal(forced.ok, false)
  assert.match(forced.error, /不支持 force/)
  assert.deepEqual(snapshot(), before, 'refused chief calls change nothing')

  // Chief success paths: clear a paused queue, resume an empty paused queue, close and reopen a card.
  const cleared = await chief('clear_topic_queue', { topic_id: target.id })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.data.removedCount, 2)
  assert.deepEqual(cleared.data.removed.map(r => r.text), ['排队一', '排队二'])
  assert.deepEqual(db.listTopicQueue(target.id), [])
  assert.equal(db.getTopic(target.id).queuePaused, false)
  db.updateTopic(target.id, { queuePaused: true })
  const resumed = await chief('resume_topic_queue', { topic_id: target.id })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.data.queuePaused, false)
  assert.equal(resumed.data.launched, false)
  assert.equal(db.getTopic(target.id).queuePaused, false)
  db.updateTopic(target.id, { archived: true })
  assert.match((await chief('resume_topic_queue', { topic_id: target.id })).error, /空闲或恢复归档/)

  assert.match((await chief('reopen_todo', { todo_id: card.id })).error, /Transition REOPEN is not allowed from phase "todo"/, 'reopen of an open card is refused by the state machine')
  const closed = await chief('close_todo', { todo_id: card.id })
  assert.equal(closed.ok, true)
  assert.deepEqual([closed.data.from, closed.data.phase], ['todo', 'closed'])
  assert.equal(db.getTodo(card.id).phase, 'closed')
  const journal = db.db.prepare("SELECT actor FROM work_journal WHERE todo_id = ? AND event_kind = 'closed'").all(card.id)
  assert.deepEqual(journal.map(r => r.actor), ['chief'], 'recorded as the chief, never as the user')
  const reopened = await chief('reopen_todo', { todo_id: card.id })
  assert.equal(reopened.ok, true)
  assert.deepEqual([reopened.data.from, reopened.data.phase], ['closed', 'todo'])
  assert.deepEqual(auditOf(db).map(a => [a.tool, a.actor, a.callerSessionId]), [
    ['clear_topic_queue', 'chief', chiefSid], ['resume_topic_queue', 'chief', chiefSid],
    ['close_todo', 'chief', chiefSid], ['reopen_todo', 'chief', chiefSid],
  ])
})

// ── C–E: real unconfirmed stops on a fake Hermes gateway ─────────────────────────────────────────────────────────
async function openCore(root, adapter) {
  const dataDir = join(root, 'data'), workspaceDir = join(root, 'workspace')
  const forwarder = createRuntimeEventForwarder(() => core)
  const runtime = createSessionRuntime({ dataDir, adapter, log, emitPluginEvent: forwarder.emit })
  const core = createCoreEngine({ dataDir, runtime, workspaceDir, log })
  await core.startupRecovery
  return { core, runtime, forwarder, close() { core.dispose(); runtime.close() } }
}

async function gatewayFixture(t, { git = false, env = {} } = {}) {
  const { root, defer } = tempDir(t, 'ic-chief-ops-gw-')
  const busyFile = join(root, 'busy')
  const frames = join(root, 'frames.jsonl')
  const manifest = structuredClone(HERMES_ACP_MANIFEST)
  manifest.launch = { command: process.execPath, args: [FAKE_AGENT] }
  Object.assign(manifest._meta['infinite-code'].timeouts, { cancelMs: 80, exitGraceMs: 100, reattachRetries: 2, reattachRetryMs: 20 })
  const agentEnv = { FAKE_ACP_LOG: frames, FAKE_ACP_BUSY_FILE: busyFile, FAKE_ACP_IGNORE_CANCEL: 'always', FAKE_ACP_GATEWAY: '1', ...env }
  const boot = async () => {
    const adapter = createAcpAdapter({ manifest, log, cwd: root, env: agentEnv })
    const live = await openCore(root, adapter)
    let closed = false
    const close = async () => {
      if (closed) return
      closed = true
      live.core.beginShutdown()
      await live.runtime.shutdown()
      await live.forwarder.drain()
      live.close()
      await adapter.dispose()
    }
    const crash = async () => {
      closed = true
      const pid = adapter.pid
      live.close()
      if (pid) {
        process.kill(pid, 'SIGKILL')
        await waitFor(() => adapter.pid === null, 4000, 'agent process gone with the kernel')
      }
      await adapter.dispose()
    }
    defer(close)
    // A chief topic of this kernel whose session calls the tools (the held topic's own chief cannot run meanwhile).
    const chiefTopic = live.core.db.createTopic({ title: '大总管' })
    const chiefSid = live.runtime.createSession({ role: 'chief' }).id
    live.core.db.updateTopic(chiefTopic.id, { sessionId: chiefSid })
    const call = (name, args, run = chiefRun(chiefSid)) => live.core.tools.get(name).execute(args, run)
    return { adapter, ...live, close, crash, chiefSid, call }
  }
  const first = await boot()
  const repoPath = join(root, 'project')
  if (git) {
    mkdirSync(repoPath)
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoPath })
    execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base', '--allow-empty'], { cwd: repoPath })
  }
  const read = () => readFileSync(frames, 'utf8').trim().split('\n').map(JSON.parse)
  return { first, boot, busyFile, read, repoPath, root }
}

test('C 任务卡真实未确认停止（内核崩溃重启）：构建会话与缺依据被拒、close_todo 被拒，总管附依据 confirm_todo_stopped 解锁并记入时间线', { timeout: 30000 }, async t => {
  const { first, boot, busyFile, read, repoPath } = await gatewayFixture(t, { git: true })
  const project = first.core.db.createProject({ name: 'stuck-card', repoPath, mode: 'repo' })
  const { id: todoId } = first.core.db.createTodo({ projectId: project.id, title: 'hang', kind: 'code' })
  const { sessionId } = await first.core.orchestrator.startBuild({ todoId })
  await waitFor(() => existsSync(busyFile), 4000, 'gateway busy')
  await first.crash()
  const next = await boot()
  const { db } = next.core
  assert.ok(next.runtime.pendingCancellation(sessionId), 'the stop is held after the crash')
  const { todo: detail } = await next.core.orchestrator.getTodoDetail({ todoId })
  assert.equal(detail.stopUnconfirmed.acknowledgeable, true)
  const timelineLen = () => db.getTodo(todoId).timeline.length
  const len0 = timelineLen()

  // The card's own build session may not release its own stop; neither may the chief without a note.
  const self = await next.call('confirm_todo_stopped', { todo_id: todoId, verification_note: NOTE }, chiefRun(sessionId))
  assert.equal(self.ok, false)
  assert.match(self.error, /权限不足/)
  const noNote = await next.call('confirm_todo_stopped', { todo_id: todoId })
  assert.match(noNote.error, /verification_note/)
  // Closing the card around the held stop is refused (native guard, no force over MCP).
  const close = await next.call('close_todo', { todo_id: todoId })
  assert.equal(close.ok, false)
  assert.match(close.error, /拒绝直接关闭（请先 cancel_build 并等待会话退出）/)
  assert.equal(db.getTodo(todoId).phase, 'building')
  assert.ok(next.runtime.pendingCancellation(sessionId), 'still held')
  assert.equal(timelineLen(), len0)
  assert.equal(read().filter(f => f.method === 'session/prompt').length, 1)

  writeFileSync(busyFile, '')
  const frames = read().length
  const res = await next.call('confirm_todo_stopped', { todo_id: todoId, verification_note: `  ${NOTE}  ` })
  assert.equal(res.ok, true, res.error)
  assert.equal(read().length, frames, 'the confirmation itself sends the engine nothing')
  assert.deepEqual(JSON.parse(res.content), { ok: true, todoId, released: [sessionId], phase: res.data.phase }, 'the note is not echoed to the model')
  assert.deepEqual(res.data.released, [sessionId])
  assert.equal(res.data.audit.verificationNote, NOTE)
  assert.equal(next.runtime.pendingCancellation(sessionId), null)
  const events = db.getTodo(todoId).timeline.map(e => e.event)
  const nativeAt = events.findIndex(e => /^用户确认原回合已在引擎侧结束（人工确认，不是引擎回报），已解除停止占位/.test(e))
  assert.ok(nativeAt >= len0, 'the native confirmation entry is written')
  assert.equal(events.at(-1), `总管经 MCP 工具 confirm_todo_stopped 代为确认停止（本次「用户确认原回合已在引擎侧结束」的人工确认由总管发起，不是引擎回报）；核实依据：${NOTE}`)
  assert.ok(nativeAt < events.length - 1)
  assert.deepEqual(auditOf(db).map(a => [a.tool, a.todoId, a.verificationNote]), [['confirm_todo_stopped', todoId, NOTE]])
  const again = await next.call('confirm_todo_stopped', { todo_id: todoId, verification_note: NOTE })
  assert.match(again.error, /没有需要人工确认的停止/, 'outside an unconfirmed stop it is refused')
  assert.equal(auditOf(db).length, 1)
  assert.deepEqual(next.forwarder.failures, [])
})

test('D 话题真实未确认停止：resume_topic_queue 被拒、执行会话与缺依据被拒，总管附依据 confirm_topic_stopped 后排队消息照常发出', { timeout: 30000 }, async t => {
  const { first, boot, busyFile, read } = await gatewayFixture(t)
  const topicId = first.core.db.createTopic({ title: 'hold' }).id
  await first.core.orchestrator.sendTopicMessage({ topicId, content: 'hang 话题回合' })
  await waitFor(() => existsSync(busyFile), 4000, 'gateway busy')
  const sid = first.core.db.getTopic(topicId).sessionId
  await first.crash()
  const next = await boot()
  const { db, orchestrator: o } = next.core
  assert.deepEqual(next.runtime.stopStatus(sid).held.map(h => h.reason), ['kernel-crash'])
  assert.equal((await o.sendTopicMessage({ topicId, content: '重启后的消息' })).queued, true)

  const resume = await next.call('resume_topic_queue', { topic_id: topicId })
  assert.equal(resume.ok, false)
  assert.match(resume.error, /确认已停止/, 'the native unconfirmed-stop guard holds over MCP')
  const execTopic = db.createTopic({ title: '执行话题', projectId: '' })
  const execSid = next.runtime.createSession({ role: 'executor', agentId: 'agent-builder', projectId: '' }).id
  db.startExecutorTurn(execTopic.id, 'agent-builder', execSid)
  assert.equal((await next.call('confirm_topic_stopped', { topic_id: topicId, verification_note: NOTE }, chiefRun(execSid))).ok, false)
  assert.match((await next.call('confirm_topic_stopped', { topic_id: topicId, verification_note: ' ' })).error, /verification_note/)
  assert.ok(next.runtime.pendingCancellation(sid))
  assert.deepEqual(db.listTopicQueue(topicId).map(q => q.text), ['重启后的消息'])
  assert.equal(read().filter(f => f.method === 'session/prompt').length, 1)

  writeFileSync(busyFile, '')
  const res = await next.call('confirm_topic_stopped', { topic_id: topicId, verification_note: NOTE })
  assert.equal(res.ok, true, res.error)
  assert.deepEqual(res.data.released, [sid])
  await waitFor(() => read().filter(f => f.method === 'session/prompt').length === 2, 4000, 'queued message sent after the confirmation')
  assert.match(read().filter(f => f.method === 'session/prompt').at(-1).params.prompt[0].text, /重启后的消息/)
  const notes = db.listTopicMessages(topicId).messages.filter(m => m.meta?.kind === 'stop_confirmed_by_chief')
  assert.equal(notes.length, 1)
  assert.match(notes[0].content, new RegExp(`核实依据：${NOTE}$`))
  assert.ok(db.listTopicMessages(topicId).messages.some(m => m.meta?.kind === 'stop_confirmed'), 'the native confirmation message is kept')
  assert.match((await next.call('confirm_topic_stopped', { topic_id: topicId, verification_note: NOTE })).error, /没有需要人工确认的停止/)
  assert.deepEqual(next.forwarder.failures, [])
})

test('E 记忆整理真实未确认停止：会话 ID 不一致被拒并附待确认清单、构建会话与缺依据被拒，总管按精确会话确认后才放行下一次整理', { timeout: 30000 }, async t => {
  const hangFile = join(tempDir(t, 'ic-chief-ops-hang-').root, 'hang')
  writeFileSync(hangFile, '1')
  const { first, boot, busyFile, read } = await gatewayFixture(t, { env: { FAKE_ACP_HANG_FILE: hangFile } })
  for (const title of ['甲', '乙']) first.core.db.saveMemory({ scope: 'global', title, content: title + '测试条目' })
  const tidy = first.core.orchestrator.tidyMemories({ dryRun: true, timeoutMs: 3000 })
  tidy.catch(() => {})
  await waitFor(() => existsSync(busyFile) && readFileSync(busyFile, 'utf8'), 4000, 'tidy turn in the gateway')
  const sid = first.core.db.getKv('maintenance_turns', {}).tidy.sessionId
  await first.crash()
  await tidy.catch(() => {})
  rmSync(hangFile)
  const next = await boot()
  const record = () => next.core.db.getKv('maintenance_turns', {})?.tidy || null
  const prompts = () => read().filter(f => f.method === 'session/prompt').length
  assert.equal(record().sessionId, sid)
  const before = prompts()

  const wrong = await next.call('confirm_maintenance_stopped', { kind: 'tidy', session_id: `${sid}x`, verification_note: NOTE })
  assert.equal(wrong.ok, false)
  assert.match(wrong.error, /不一致/)
  assert.deepEqual(wrong.data.maintenanceStopUnconfirmed.map(v => [v.kind, v.sessionId, v.acknowledgeable]), [['tidy', sid, true]])
  assert.deepEqual(JSON.parse(wrong.content), { error: wrong.error, ...wrong.data }, 'the model gets the reason and the list')
  assert.match((await next.call('confirm_maintenance_stopped', { kind: 'tidy', session_id: sid })).error, /verification_note/)
  assert.match((await next.call('confirm_maintenance_stopped', { kind: '', session_id: sid, verification_note: NOTE })).error, /非空 kind/)
  const builderSid = next.runtime.createSession({ role: 'builder', agentId: 'agent-builder', projectId: '' }).id
  assert.match((await next.call('confirm_maintenance_stopped', { kind: 'tidy', session_id: sid, verification_note: NOTE }, chiefRun(builderSid))).error, /权限不足/)
  assert.equal(record().sessionId, sid, 'nothing released by a refused call')
  assert.ok(next.runtime.pendingCancellation(sid))
  await assert.rejects(next.core.orchestrator.tidyMemories({ dryRun: true, timeoutMs: 4000 }), /尚未确认停止/)
  assert.equal(prompts(), before)

  writeFileSync(busyFile, '')
  const res = await next.call('confirm_maintenance_stopped', { kind: 'tidy', session_id: sid, verification_note: NOTE })
  assert.equal(res.ok, true, res.error)
  assert.deepEqual([res.data.kind, res.data.sessionId], ['tidy', sid])
  assert.equal(record(), null)
  assert.equal(next.runtime.pendingCancellation(sid), null)
  assert.deepEqual(auditOf(next.core.db).map(a => [a.tool, a.kind, a.sessionId, a.verificationNote]), [['confirm_maintenance_stopped', 'tidy', sid, NOTE]])
  await next.core.orchestrator.tidyMemories({ dryRun: true, timeoutMs: 4000 })
  assert.equal(prompts(), before + 1, 'the next tidy-up runs only now')
})

// ── F ───────────────────────────────────────────────────────────────────────────────────────────────────────────
test('F 发给模型的回执：清空长队列不超过 8000 字符并写明未列出的条数，data 仍完整；维护确认被拒时原因与清单都在', async t => {
  const { root } = tempDir(t, 'ic-chief-ops-receipt-')
  const engine = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), adapters: new Map(), log })
  t.after(() => engine.dispose())
  const { db, tools } = engine
  const topic = db.createTopic({ title: '总管话题' })
  db.updateTopic(topic.id, { sessionId: 'chief-receipt' })
  const bridge = createMcpBridge({ tools, makeRun: identity => ({ identity }), log })
  await bridge.listen(0)
  t.after(() => bridge.close())
  const url = bridge.urlFor(bridge.issueToken({ sessionId: 'chief-receipt' }))
  const send = async (name, args) => {
    const { isError, content } = (await mcpPost(url, 'tools/call', { name, arguments: args })).result
    return { isError, text: content[0].text }
  }
  const queueOf = texts => {
    const { id } = db.createTopic({ title: '目标话题' })
    for (const text of texts) db.enqueueTopicMessage(id, text)
    return id
  }

  // Plain text, then text JSON escaping makes six times as long.
  for (const filler of ['请先核对门禁，再继续下一步。', '\u0001']) {
    const texts = Array.from({ length: 120 }, (_, i) => `第 ${i} 条 ${filler.repeat(5000 / filler.length)}`)
    const sent = await send('clear_topic_queue', { topic_id: queueOf(texts) })
    assert.equal(sent.isError, false, sent.text)
    assert.ok(sent.text.length <= 8000, `${sent.text.length} characters`)
    const receipt = JSON.parse(sent.text)
    assert.deepEqual([receipt.ok, receipt.removedCount, receipt.removed.length], [true, 120, 20])
    assert.match(receipt.omitted, /另有 100 条被清消息未列出/)
    for (const [i, item] of receipt.removed.entries()) {
      assert.ok(item.text.startsWith(`第 ${i} 条 `), 'in queue order')
      assert.equal(item.textChars, texts[i].length)
    }
    const whole = await tools.get('clear_topic_queue').execute({ topic_id: queueOf(texts) }, chiefRun('chief-receipt'))
    assert.deepEqual(whole.data.removed.map(item => item.text), texts, 'data keeps every text')
    assert.equal(whole.data.audit.removedCount, 120)
  }

  const short = JSON.parse((await send('clear_topic_queue', { topic_id: queueOf(['排队一', '排队二']) })).text)
  assert.deepEqual(short.removed.map(({ id, ...item }) => item), [{ text: '排队一' }, { text: '排队二' }])
  assert.equal('omitted' in short, false)

  const refused = await send('confirm_maintenance_stopped', { kind: 'tidy', session_id: 'kernel-missing', verification_note: NOTE })
  assert.equal(refused.isError, true)
  assert.deepEqual(JSON.parse(refused.text), { error: '没有需要人工确认的维护会话', maintenanceStopUnconfirmed: [] })
})
