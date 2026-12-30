// @tier integration @area todos projects topics schedules
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createCoreEngine, gitExec } from '../src/core/index.mjs'
import { createMcpBridge } from '../src/mcp-bridge.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

async function fixture(t) {
  const { root, defer } = tempDir(t, 'ic-k523-mcp-')
  const dataDir = join(root, 'data')
  const runtime = createSessionRuntime({ dataDir, adapter: { onUpdate() { return () => {} }, async createSession() {} } })
  defer(() => runtime.close())
  const core = createCoreEngine({ dataDir, runtime, workspaceDir: root, startupRecovery: false, drainOnStartup: false })
  defer(() => core.dispose())
  const bridge = createMcpBridge({ tools: core.tools, makeRun: identity => ({ identity }) })
  defer(() => bridge.close())
  await bridge.listen(0)
  const client = sessionId => {
    const url = bridge.urlFor(bridge.issueToken({ sessionId }))
    return async (name, args = {}) => {
      const res = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10_000),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      })
      assert.equal(res.status, 200)
      const { result } = await res.json()
      const text = result.content[0].text
      return result.isError ? { error: text } : JSON.parse(text)
    }
  }
  const { db, orchestrator } = core
  const project = async name => {
    const repoPath = join(root, name)
    await gitExec(['init', '-b', 'main', repoPath], { cwd: root })
    await gitExec(['-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', name], { cwd: repoPath })
    return db.createProject({ name, repoPath, testCommand: `test-${name}` })
  }
  const a = await project('A')
  const b = await project('B')
  writeFileSync(join(b.repoPath, 'pending.txt'), 'MARK-DIFF\n')
  const topic = db.createTopic({ title: 'topic A', projectId: a.id })
  const otherTopic = db.createTopic({ title: 'topic B', projectId: b.id })
  const session = (role, extra) => runtime.createSession({ role, ...extra }).id
  const chief = session('chief')
  db.updateTopic(topic.id, { sessionId: chief })
  // The executor follows its topic, even if the session's cached project disagrees.
  const executor = session('executor', { agentId: 'agent-builder', projectId: b.id })
  db.startExecutorTurn(topic.id, 'agent-builder', executor)
  const insert = runtime.db.prepare('INSERT INTO messages (session_id,id,role,content,timestamp) VALUES (?,?,?,?,?)')
  function card(projectId, title, extra) {
    const sessionId = session('builder')
    const reviewSessionId = session('reviewer', { readOnly: true })
    insert.run(sessionId, `build-${title}`, 'assistant', `chat-${title}`, Date.now())
    insert.run(reviewSessionId, `review-${title}`, 'assistant', `verdict-${title}`, Date.now())
    return db.createTodo({ projectId, title, sessionId, reviewSessionId, spec: `spec-${title}`, ...extra })
  }
  const other = card(b.id, 'other', { topicId: otherTopic.id, worktreePath: b.repoPath })
  const peer = card(a.id, 'peer')
  const own = card(a.id, 'own', { topicId: topic.id, phase: 'building', dependsOn: [peer.id, other.id] })
  for (const todo of [own, other]) db.saveSchedule({ projectId: todo.projectId, todoId: todo.id, frequency: 'daily' })
  const roles = {
    builder: own.sessionId, reviewer: own.reviewSessionId, executor, chief,
    tidy: session('tidy', { projectId: a.id }), custom: session('custom', { projectId: a.id, agentId: 'agent-builder' }),
  }
  return { client, session, db, orchestrator, a, b, topic, otherTopic, own, peer, other, roles }
}

const ids = rows => rows.map(row => row.id).sort()
const emptyPage = { todos: [], hasMore: false, nextCursor: '' }
const reads = [
  ['get_todo_detail', 'getTodoDetail', { include: ['all'] }],
  ['get_todo_conversation', 'getTodoConversation', {}],
  ['get_todo_diff', 'refreshTodoDiff', { include_hunks: true }],
]

for (const role of ['builder', 'reviewer', 'executor', 'tidy', 'custom', 'chief']) {
  test(`#523 MCP ${role} 读取本卡、同项目其他卡和跨项目卡`, async t => {
    const { client, db, orchestrator, a, b, topic, otherTopic, own, peer, other, roles } = await fixture(t)
    const call = client(roles[role])
    const chief = role === 'chief'
    if (role === 'builder') {
      const doc = db.saveDocument({ projectId: b.id, title: 'doc B', content: 'MARK-DOC', kind: 'report' })
      assert.deepEqual(await call('get_document', { document_id: doc.id }), { error: `Document not found: ${doc.id}` })
      assert.ok((await call('get_delivery_snapshot', { todo_id: other.id })).error)
    }
    for (const [name, method, args] of reads) {
      await t.test(name, async t => {
        const downstream = t.mock.method(orchestrator, method)
        const read = id => call(name, { todo_id: id, ...args })
        for (const todo of [own, peer, other]) {
          if (!chief && todo === other) {
            const before = downstream.mock.callCount()
            const denied = await read(todo.id)
            assert.deepEqual(db.getTodo(other.id).diffStat, {})
            assert.deepEqual(db.getTodo(other.id).diffs, [])
            assert.equal(downstream.mock.callCount(), before, '拒绝必须早于详情、消息或工作树采集')
            assert.deepEqual(denied, { error: `Todo not found: ${todo.id}` })
            continue
          }
          const result = await read(todo.id)
          assert.equal(result.todoId, todo.id, result.error)
          if (name === 'get_todo_detail') assert.equal(result.todo.spec, todo.spec)
          if (name === 'get_todo_conversation') {
            assert.equal(result.messages[0].content, `chat-${todo.title}`)
            assert.equal(result.reviewMessages[0].content, `verdict-${todo.title}`)
          }
          if (name === 'get_todo_diff' && todo === other) {
            assert.match(result.diffs[0].hunk, /MARK-DIFF/)
            assert.equal(db.getTodo(other.id).diffStat.files, 1, '总管可刷新同一份真实差异')
          }
        }
        assert.deepEqual(await read('missing'), { error: 'Todo not found: missing' })
      })
    }

    await t.test('list_todos 的筛选与翻页均受项目范围约束', async () => {
      const list = args => call('list_todos', args)
      const local = ids([own, peer])
      const visible = chief ? ids([own, peer, other]) : local
      assert.deepEqual(ids((await list({})).todos), local)
      assert.deepEqual(ids((await list({ project_id: a.id })).todos), local)
      assert.deepEqual(ids((await list({ topic_id: topic.id })).todos), [own.id])
      for (const args of [{ project_id: b.id }, { project_id: b.id, all_projects: true }, { topic_id: otherTopic.id }]) {
        const result = await list(args)
        if (chief) assert.deepEqual(ids(result.todos), [other.id])
        else assert.deepEqual(result, emptyPage)
      }
      const first = await list({ all_projects: true, limit: 1 })
      assert.equal(first.hasMore, true)
      assert.ok(first.nextCursor)
      const last = await list({ all_projects: true, cursor: first.nextCursor })
      assert.deepEqual(ids([...first.todos, ...last.todos]), visible)
      assert.deepEqual([last.hasMore, last.nextCursor], [false, ''])
    })

    await t.test('列表、摘要和全文的依赖只含可见卡', async () => {
      const expected = chief ? [peer.id, other.id] : [peer.id]
      const listed = (await call('list_todos', { project_id: a.id })).todos.find(row => row.id === own.id)
      const detail = include => call('get_todo_detail', { todo_id: own.id, include })
      for (const row of [listed, (await detail([])).todo, (await detail(['all'])).todo]) {
        assert.deepEqual(row.dependsOn, expected)
        assert.deepEqual(row.blockedBy.map(dep => dep.id), expected)
      }
    })

    await t.test('list_projects / list_schedules / inspect_project_repo', async t => {
      const inspect = t.mock.method(orchestrator, 'inspectProjectRepo')
      const projects = await call('list_projects')
      assert.deepEqual(ids(projects.projects), chief ? ids([a, b]) : [a.id])
      assert.equal((await call('list_projects', { project_id: a.id })).projects[0].testCommand, a.testCommand)
      const schedules = args => call('list_schedules', args)
      assert.deepEqual((await schedules()).schedules.map(row => row.todoId).sort(), chief ? ids([own, other]) : [own.id])
      for (const args of [{ project_id: b.id }, { todo_id: other.id }]) {
        assert.deepEqual((await schedules(args)).schedules.map(row => row.todoId), chief ? [other.id] : [])
      }
      assert.equal((await call('inspect_project_repo', { project_id: a.id })).isGitRepo, true)
      const project = await call('list_projects', { project_id: b.id })
      const repo = await call('inspect_project_repo', { project_id: b.id })
      if (chief) {
        assert.equal(project.projects[0].testCommand, b.testCommand)
        assert.equal(repo.dirtyCount, 1)
      } else {
        assert.deepEqual(project, { error: `Project not found: ${b.id}` })
        assert.equal(inspect.mock.callCount(), 1)
        assert.deepEqual(repo, await client(roles.chief)('inspect_project_repo', { project_id: 'missing' }))
        assert.ok(repo.error)
      }
    })
  })
}

test('#523 持有桥接令牌的空、未绑定、已退役和无项目会话不能获得总管视野', async t => {
  const { client, session, db, orchestrator, a, own, roles, topic } = await fixture(t)
  const retired = db.createTodo({ title: 'retired', projectId: a.id, sessionId: 'old-session' })
  await orchestrator.deleteTodoSafely({ todoId: retired.id })
  assert.equal(orchestrator.isRetiredCardSession(retired.sessionId), true)
  const unassigned = db.createTopic({ title: 'unassigned' })
  const executor = session('executor', { agentId: 'agent-builder', projectId: a.id })
  db.startExecutorTurn(unassigned.id, 'agent-builder', executor)
  const unbound = ['unknown', 'builder', 'reviewer', 'executor'].map(role => session(role, { projectId: a.id }))
  for (const sid of ['', 'chief', retired.sessionId, session(''), ...unbound, session('tidy'), executor]) {
    const call = client(sid)
    for (const [name] of reads) assert.deepEqual(await call(name, { todo_id: own.id }), { error: `Todo not found: ${own.id}` })
    assert.deepEqual(await call('list_todos', { project_id: a.id, all_projects: true }), emptyPage)
    assert.deepEqual(await call('list_projects'), { projects: [] })
    assert.deepEqual(await call('list_schedules'), { schedules: [] })
    assert.ok((await call('inspect_project_repo', { project_id: a.id })).error)
  }
  const call = client(roles.executor)
  assert.equal((await call('get_todo_detail', { todo_id: own.id })).todoId, own.id)
  db.updateTopic(topic.id, { projectId: '' })
  assert.deepEqual(await call('list_todos'), emptyPage, '同一会话下次读取采用话题当前归属')
})

test('#523 list_schedules 核对当前目标、管理话题和改绑前的运行记录', async t => {
  const { client, db, a, b, roles, topic, own, other } = await fixture(t)
  const rule = db.saveSchedule({ target: 'topic', projectId: a.id, topicId: topic.id, frequency: 'daily' })
  const card = db.listSchedules({ todoId: own.id })[0]
  for (const todo of [other, own]) {
    db.appendScheduleRun({ scheduleId: card.id, target: 'card', targetId: todo.id, kind: 'trigger', result: 'started' })
  }
  const builder = client(roles.builder)
  const find = async (call, id) => (await call('list_schedules')).schedules.find(row => row.id === id)
  assert.equal((await find(builder, rule.id)).targetName, topic.title)
  assert.equal((await find(builder, card.id)).targetTopicName, topic.title)
  db.updateTopic(topic.id, { projectId: b.id, title: 'moved' })
  assert.equal(await find(builder, rule.id), undefined)
  const local = await find(builder, card.id)
  assert.equal(local.targetTopicName, '')
  assert.deepEqual(local.recentRuns.map(run => run.targetId), [own.id])
  const chief = client(roles.chief)
  assert.equal((await find(chief, rule.id)).targetName, 'moved')
  assert.equal((await find(chief, card.id)).recentRuns.length, 2)
})
