import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { createAcpClient } from '../src/acp/client.mjs'
import { HERMES_ACP_MANIFEST } from '../src/adapters/hermes-acp.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { ensureWorktree } from '../src/core/git-engine.mjs'
import { isWorktreeRegistered } from './helpers/git-worktree.mjs'
import { snapshotMemoriesForTidy } from '../src/core/memory-ops.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createSessionRuntime, TERMINAL_CONNECT_EVENTS, TERMINAL_PLUGIN_EVENTS } from '../src/session-runtime.mjs'
import { createRuntimeEventForwarder } from './helpers/runtime-event-forwarder.mjs'
import { exited, waitFor } from './helpers/real-render.mjs'
import { spawnTestKernel, stopTestKernel } from './helpers/spawn-env.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const log = { info() {}, warn() {}, error() {}, debug() {} }

async function heldPrompts(t, { engine = 'fake', mcpListed, open, configOptions, cleanup = false, onCleanup, logger = log, cancelMs = 100, mockTimers = true } = {}) {
  const wire = [], requests = new Map(), calls = [], abandoned = []
  let seq = 0, hooks
  const adapter = createAcpAdapter({
    log: logger, mcpListed,
    manifest: {
      id: 'fake-acp', launch: { command: 'fake' },
      _meta: { 'infinite-code': { engine, mcp: { transport: 'http' }, permission: 'allow', timeouts: { cancelMs }, capabilities: { resumeSession: true } } },
    },
    clientFactory(opts) {
      hooks = opts
      return {
        pid: 123,
        async start() {},
        async initialize() {
          const sessionCapabilities = cleanup ? { resume: {}, close: {}, delete: {} } : { resume: {} }
          return { agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities } }
        },
        request(method, { sessionId, prompt }) {
          if (method === 'session/close' || method === 'session/delete') {
            wire.push([method, sessionId])
            return onCleanup?.(method, sessionId) ?? Promise.resolve({})
          }
          if (method === 'session/new') {
            const id = 'acp-' + ++seq
            return open?.(id) ?? Promise.resolve({ sessionId: id, configOptions })
          }
          calls.push({ method, sessionId, text: prompt?.[0]?.text })
          const req = Promise.withResolvers()
          requests.set(sessionId, req)
          return req.promise
        },
        abandonPrompt(id, onReply) {
          abandoned.push(id)
          const req = requests.get(id)
          if (req) { req.onLateReply = onReply; req.reject(new Error('abandoned')) }
        },
        notify(method, { sessionId }) { wire.push([method, sessionId]) },
        async dispose() { wire.push(['dispose']) },
      }
    },
  })
  for (const id of ['a', 'b', 'idle']) await adapter.createSession({ sessionId: id })
  if (mockTimers) t.mock.timers.enable({ apis: ['setTimeout'] })
  const tick = async ms => {
    t.mock.timers.tick(ms)
    await new Promise(resolve => setImmediate(resolve))
  }
  return { adapter, wire, tick, requests, hooks, calls, abandoned }
}

for (const method of ['prompt', 'compact']) {
  test(`${method} 首次等待时取消，不得发出新的 session/prompt`, async t => {
    const { adapter, calls, tick } = await heldPrompts(t)
    const started = method === 'prompt' ? adapter.prompt('a', 'wait') : adapter.compact('a')
    await adapter.cancel('a')
    await tick(200)
    assert.deepEqual(calls, [])
    assert.equal((await started).stopReason, 'cancelled')
    assert.equal(adapter.pendingCancellation('a'), null)
    await adapter.dispose()
  })
}

test('取消宽限按 manifest 执行，期间接收工具更新，迟到的 cancelled 撤销回收', async t => {
  const { adapter, wire, tick, requests, hooks } = await heldPrompts(t)
  const updates = []
  adapter.onUpdate(e => updates.push(e))
  const prompt = adapter.prompt('a', 'wait')
  const rejected = assert.rejects(prompt, /ACP cancel grace expired/)
  await tick(0)
  await adapter.cancel('a')
  await tick(99)
  hooks.onNotification('session/update', { sessionId: 'acp-1', update: {
    sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed',
  } })
  assert.equal(updates.at(-1).sessionId, 'a')
  assert.equal(updates.at(-1).type, 'tool.completed')
  assert.equal(adapter.hasSession('a'), true)
  await tick(1)
  assert.equal(adapter.hasSession('a'), false)
  await rejected
  assert.equal(adapter.pid, 123)
  assert.equal(adapter.hasSession('idle'), true)
  const reopen = adapter.createSession({ sessionId: 'a' })
  await tick(0)
  assert.equal(adapter.hasSession('a'), false, 'the next run must wait for the old wire request')
  requests.get('acp-1').resolve({ stopReason: 'cancelled' })
  assert.equal((await reopen).sessionId, 'acp-4')
  await tick(1000)
  assert.deepEqual(wire, [['session/cancel', 'acp-1']])
  await adapter.dispose()
})

for (const discardFirst of [true, false]) {
  test(`宽限过期后${discardFirst ? '先退役' : '先回包'}，只关闭已确认结束的旧会话`, async t => {
    const { adapter, wire, tick, requests } = await heldPrompts(t, { cleanup: true })
    const expired = assert.rejects(adapter.prompt('a', 'wait'), /ACP cancel grace expired/)
    await tick(0)
    await adapter.cancel('a')
    await tick(100)
    await expired
    assert.equal(adapter.hasSession('a'), false)
    if (discardFirst) await adapter.discardSession('a', { probe: true })
    assert.deepEqual(wire, [['session/cancel', 'acp-1']])
    const confirmed = adapter.pendingCancellation('a')
    requests.get('acp-1').resolve({ stopReason: 'cancelled' })
    await confirmed
    await adapter.discardSession('a')
    assert.equal(adapter.hasSession('a'), false)
    assert.deepEqual(wire.slice(1), discardFirst
      ? [['session/close', 'acp-1'], ['session/delete', 'acp-1']]
      : [['session/close', 'acp-1']])
    await adapter.dispose()
  })
}

for (const code of [null, -32603, -32002]) {
  test(`延迟关闭 ${code} 和探测删除均完成后才确认停止`, async t => {
    const close = Promise.withResolvers(), remove = Promise.withResolvers()
    const events = [], warnings = []
    const { adapter, tick, requests, wire } = await heldPrompts(t, {
      cleanup: true, logger: { ...log, warn: (...args) => warnings.push(args) },
      onCleanup: method => method === 'session/close' ? close.promise : remove.promise,
    })
    warnings.length = 0 // Exclude manifest diagnostics from initialize.
    const expired = assert.rejects(adapter.prompt('a', 'wait'), /ACP cancel grace expired/)
    await tick(0)
    await adapter.cancel('a')
    await tick(100)
    await expired
    await adapter.discardSession('a', { probe: true })
    const pending = adapter.pendingCancellation('a')
    const watch = promise => promise.then(value => { events.push(value); return value })
    const before = [watch(pending), watch(adapter.waitForCancellation('a'))]
    requests.get('acp-1').resolve({ stopReason: 'cancelled' })
    await tick(0)
    assert.deepEqual(events, [])
    assert.equal(adapter.pendingCancellation('a'), pending)
    const during = watch(adapter.waitForCancellation('a'))
    if (code) close.reject(Object.assign(new Error('private details'), { code }))
    else close.resolve({})
    await tick(0)
    assert.deepEqual(events, [])
    assert.equal(adapter.pendingCancellation('a'), pending)
    assert.deepEqual(wire.slice(1), [['session/close', 'acp-1'], ['session/delete', 'acp-1']])
    remove.resolve({})
    assert.deepEqual(await Promise.all([...before, during]), ['replied', 'replied', 'replied'])
    assert.equal(adapter.pendingCancellation('a'), null)
    assert.deepEqual(warnings, code === -32603 ? [['[acp] session/close failed', { code }]] : [])
    await adapter.dispose()
  })
}

test('多个旧 ACP ID 交错迟到和关闭，各自确认且重复回包不重复清理', async t => {
  const gates = new Map(['acp-1', 'acp-2'].map(id => [id, Promise.withResolvers()]))
  const { adapter, tick, requests, wire } = await heldPrompts(t, {
    cleanup: true, onCleanup: (_, id) => gates.get(id).promise,
  })
  const ids = ['a', 'b']
  const expired = ids.map(id => assert.rejects(adapter.prompt(id, 'wait'), /ACP cancel grace expired/))
  const busy = adapter.prompt('idle', 'busy')
  await tick(0)
  for (const id of ids) await adapter.cancel(id)
  await tick(100)
  await Promise.all(expired)
  await tick(100)
  const completed = []
  const waits = ids.map(id => {
    const pending = adapter.pendingCancellation(id)
    const late = requests.get(id === 'a' ? 'acp-1' : 'acp-2').onLateReply
    late()
    late()
    return Promise.all([pending, adapter.waitForCancellation(id)]).then(result => {
      completed.push(id)
      return result
    })
  })
  await tick(0)
  assert.deepEqual(completed, [])
  gates.get('acp-2').resolve({})
  assert.deepEqual(await waits[1], ['replied', 'replied'])
  assert.deepEqual(completed, ['b'])
  assert.ok(adapter.pendingCancellation('a'))
  assert.equal(adapter.pendingCancellation('b'), null)
  gates.get('acp-1').resolve({})
  assert.deepEqual(await waits[0], ['replied', 'replied'])
  assert.deepEqual(wire.filter(([m]) => m === 'session/close').map(([, id]) => id), ['acp-1', 'acp-2'])
  requests.get('acp-3').resolve({ stopReason: 'end_turn' })
  await busy
  await adapter.dispose()
})

test('旧客户端退出后迟到的原始回复不能关闭同一内核 ID 的替代会话', async t => {
  const { adapter, wire, tick, requests, hooks } = await heldPrompts(t, { cleanup: true })
  const expired = assert.rejects(adapter.prompt('a', 'wait'), /ACP cancel grace expired/)
  await tick(0)
  await adapter.cancel('a')
  await tick(100)
  await expired
  assert.equal(await adapter.discardSession('a'), true)
  const old = requests.get('acp-1')
  hooks.onExit(new Error('old client exited'))
  assert.equal((await adapter.createSession({ sessionId: 'a' })).sessionId, 'acp-4')
  old.resolve({ stopReason: 'cancelled' })
  await tick(0)
  assert.deepEqual(wire, [['session/cancel', 'acp-1']])
  assert.equal(adapter.hasSession('a'), true)
  await adapter.discardSession('a')
  assert.deepEqual(wire.slice(1), [['session/cancel', 'acp-4'], ['session/close', 'acp-4']])
  await adapter.dispose()
})

test('第二次宽限后迟到应答只清理旧 ACP ID，重复回调不影响替代会话', async t => {
  const { adapter, wire, tick, requests } = await heldPrompts(t, { cleanup: true })
  const expired = assert.rejects(adapter.prompt('a', 'wait'), /ACP cancel grace expired/)
  const other = adapter.prompt('b', 'busy')
  await tick(0)
  await adapter.cancel('a')
  await tick(100)
  await expired
  await adapter.discardSession('a')
  await tick(100)
  const late = requests.get('acp-1').onLateReply
  assert.ok(adapter.pendingCancellation('a'))
  assert.ok(wire.every(([method]) => method === 'session/cancel'))
  late()
  assert.equal((await adapter.createSession({ sessionId: 'a' })).sessionId, 'acp-4')
  late()
  await tick(0)
  assert.deepEqual(wire.filter(([method]) => method === 'session/close'), [['session/close', 'acp-1']])
  assert.equal(adapter.hasSession('a'), true)
  requests.get('acp-2').resolve({ stopReason: 'end_turn' })
  await other
  await adapter.dispose()
})

async function disposeUnconfirmed(adapter, tick) {
  const disposing = adapter.dispose()
  await tick(99)
  assert.equal(adapter.pid, 123)
  await tick(1)
  await disposing
  assert.equal(adapter.pid, null)
}

test('无响应的取消不能中断共享进程中的另一个回合，直接 dispose 仅剩未确认停止也等待宽限', async t => {
  const { adapter, wire, tick, requests, abandoned } = await heldPrompts(t)
  const first = assert.rejects(adapter.prompt('a', 'wait'), /ACP cancel grace expired/)
  const other = adapter.prompt('b', 'other')
  await tick(0)
  await adapter.cancel('a')
  await tick(100)
  assert.equal(adapter.hasSession('a'), false)
  await first
  await tick(1000)
  assert.equal(adapter.pid, 123)
  assert.equal(adapter.hasSession('idle'), true)
  assert.ok(wire.every(([method, id]) => method === 'session/cancel' && id === 'acp-1'))
  assert.deepEqual(abandoned, ['acp-1'])
  requests.get('acp-2').resolve({ stopReason: 'end_turn' })
  assert.equal((await other).stopReason, 'end_turn')
  const before = wire.length
  await disposeUnconfirmed(adapter, tick)
  assert.deepEqual(wire.slice(before), [['session/cancel', 'acp-1'], ['dispose']])
})

test('运行本地停止后仍保留改派占位，直到第二次超时处置底层请求', async t => {
  const { root, defer } = tempDir(t, 'ic-acp-retire-')
  const { adapter, tick, wire } = await heldPrompts(t)
  const runtime = createSessionRuntime({ dataDir: root, adapter, log })
  defer(() => runtime.close())
  const { id } = runtime.createSession()
  const run = runtime.run(id, 'wait', { wait: true })
  await tick(0)
  await runtime.stop(id)
  let settled = false
  const done = runtime.waitForStop(id).then(ok => { settled = ok })
  await tick(100)
  assert.equal((await run).status, 'stopped')
  await tick(99)
  assert.equal(settled, false)
  await tick(1)
  await done
  assert.equal(settled, true)
  assert.deepEqual(wire, [['session/cancel', 'acp-4'], ['session/cancel', 'acp-4'], ['dispose']])
  await adapter.dispose()
})

for (const method of ['session/set_model', 'session/set_config_option']) {
  test(`取消超时期间保护共享进程中另一个会话的 ${method}`, async t => {
    const configOptions = method === 'session/set_model' ? [] : [{ id: 'model', currentValue: 'old' }]
    const { adapter, calls, tick, requests, abandoned } = await heldPrompts(t, { configOptions })
    const first = assert.rejects(adapter.prompt('a', 'wait'), /ACP cancel grace expired/)
    const change = adapter.setModel('b', { model: 'new' })
    await tick(0)
    assert.equal(calls.at(-1).method, method)
    await adapter.cancel('a')
    await tick(100)
    await first
    await tick(100)
    assert.equal(adapter.pid, 123)
    assert.deepEqual(abandoned, ['acp-1'])
    requests.get('acp-2').resolve({})
    assert.equal((await change).currentModelId, 'new')
    await disposeUnconfirmed(adapter, tick)
  })
}

test('第二个宽限期内只有通知活动也保留共享进程，清理底层挂起请求', async t => {
  const { adapter, tick, hooks, abandoned } = await heldPrompts(t)
  const first = assert.rejects(adapter.prompt('a', 'wait'), /ACP cancel grace expired/)
  await tick(0)
  await adapter.cancel('a')
  await tick(100)
  await first
  hooks.onNotification('session/update', { sessionId: 'acp-2', update: { sessionUpdate: 'available_commands_update', availableCommands: [] } })
  await tick(100)
  assert.equal(adapter.pid, 123)
  assert.deepEqual(abandoned, ['acp-1'])
  await disposeUnconfirmed(adapter, tick)
})

test('另一个会话已收到 session/new 应答但仍在等待 MCP 自检时不重启', async t => {
  const list = Promise.withResolvers()
  const { adapter, tick, abandoned } = await heldPrompts(t, { mcpListed: () => list.promise })
  const first = assert.rejects(adapter.prompt('a', 'wait'), /ACP cancel grace expired/)
  const opening = adapter.createSession({ sessionId: 'c', mcpServers: [{ name: 'fake', type: 'http', url: 'http://127.0.0.1:1/mcp', headers: [] }] })
  await tick(0)
  await adapter.cancel('a')
  await tick(100)
  await first
  await tick(100)
  assert.equal(adapter.pid, 123)
  assert.deepEqual(abandoned, ['acp-1'])
  list.resolve(true)
  assert.equal((await opening).sessionId, 'acp-4')
  await disposeUnconfirmed(adapter, tick)
})

test('另一会话切模型收到 JSON-RPC 错误也证明进程仍有活动', async t => {
  const { adapter, tick, requests, abandoned } = await heldPrompts(t)
  const first = assert.rejects(adapter.prompt('a', 'wait'), /ACP cancel grace expired/)
  await tick(0)
  await adapter.cancel('a')
  await tick(100)
  await first
  const change = adapter.setModel('b', { model: 'invalid' })
  await tick(0)
  requests.get('acp-2').reject(Object.assign(new Error('invalid params'), { code: -32602 }))
  assert.equal((await change).rejected, true)
  await tick(100)
  assert.equal(adapter.pid, 123)
  assert.equal(adapter.hasSession('idle'), true)
  assert.deepEqual(abandoned, ['acp-1'])
  await disposeUnconfirmed(adapter, tick)
})

test('本地超时不计为进程应答，持续无活动的取消等进程退出才确认', async t => {
  const { adapter, tick, requests } = await heldPrompts(t)
  const first = assert.rejects(adapter.prompt('a', 'wait'), /ACP cancel grace expired/)
  await tick(0)
  await adapter.cancel('a')
  const done = adapter.waitForCancellation('a')
  await tick(100)
  await first
  const change = adapter.setModel('b', { model: 'next' })
  await tick(0)
  requests.get('acp-2').reject(Object.assign(new Error('timeout'), { code: 'ACP_TIMEOUT' }))
  assert.equal((await change).ok, false)
  await tick(100)
  assert.equal(await done, 'exited')
  assert.equal(adapter.pid, null)
  await adapter.dispose()
})

for (const shutdown of [false, true]) {
  test(`${shutdown ? '关停' : '取消'}宽限期间权限请求直接取消`, async t => {
    const { adapter, tick, hooks, requests } = await heldPrompts(t)
    const prompt = adapter.prompt('a', 'wait')
    await tick(0)
    const permission = () => hooks.onRequest('session/request_permission', {
      sessionId: 'acp-1', toolCall: { toolCallId: 'read', kind: 'read', title: 'Read' },
      options: [{ kind: 'allow_once', optionId: 'allow' }],
    })
    assert.equal((await permission()).outcome.outcome, 'selected')
    const done = shutdown ? adapter.cancelActivePrompts() : await adapter.cancel('a')
    assert.deepEqual(await permission(), { outcome: { outcome: 'cancelled' } })
    requests.get('acp-1').resolve({ stopReason: 'cancelled' })
    await Promise.all([done, prompt])
    await adapter.dispose()
  })
}

for (const stopReason of ['cancelled', 'end_turn']) {
  test(`Hermes 内部切换取消与 ${stopReason} 交错后不发 /model 回读或后续配置`, async t => {
    const { adapter, calls, tick, requests } = await heldPrompts(t, { engine: 'hermes' })
    const change = adapter.setModel('a', { model: 'next', effort: 'high' })
    await tick(0)
    await adapter.cancel('a')
    const done = adapter.waitForCancellation('a')
    requests.get('acp-1').resolve({ stopReason })
    await tick(0)
    assert.deepEqual(calls.map(c => c.text), ['/model next'])
    assert.equal(await done, 'replied')
    assert.equal((await change).ok, false)
    await adapter.dispose()
  })
}

for (const unsupported of [false, true]) {
  test(`取消配置后不再发送${unsupported ? '兼容切换请求' : '推理强度配置'}`, async t => {
    const configOptions = [{ id: 'model', currentValue: 'old' }, { id: 'reasoning_effort', currentValue: 'low' }]
    const { adapter, calls, tick, requests } = await heldPrompts(t, { configOptions })
    const change = adapter.setModel('a', { model: 'next', effort: 'high' })
    await tick(0)
    await adapter.cancel('a')
    const rpc = requests.get('acp-1')
    if (unsupported) rpc.reject(Object.assign(new Error('method not found'), { code: -32601 }))
    else rpc.resolve({})
    await tick(0)
    assert.deepEqual(calls.map(c => c.method), ['session/set_config_option'])
    assert.equal((await change).ok, false)
    await adapter.dispose()
  })
}

test('底层 abandonPrompt 只拒绝指定会话，迟到应答不影响另一个请求', async t => {
  const { root, defer } = tempDir(t, 'ic-acp-abandon-')
  const client = createAcpClient({
    command: process.execPath, args: [fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))],
    cwd: root, log, inheritEnv: false,
  })
  defer(() => client.dispose())
  await client.start()
  await client.initialize()
  const ids = await Promise.all(['a', 'b'].map(() => client.request('session/new', { cwd: root, mcpServers: [] }).then(r => r.sessionId)))
  const [a, b] = ids.map(sessionId => client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'hang' }] }, { timeoutMs: 3000 }))
  const rejected = assert.rejects(a, /abandoned/)
  const late = Promise.withResolvers()
  client.abandonPrompt(ids[0], late.resolve)
  await rejected
  for (const sessionId of ids) client.notify('session/cancel', { sessionId })
  assert.equal((await b).stopReason, 'cancelled')
  await late.promise
})

test('直接 dispose 并行取消普通与压缩回合，等待两者返回后才关闭进程', async t => {
  const { adapter, wire, tick, requests } = await heldPrompts(t)
  const prompt = adapter.prompt('a', 'wait')
  const compact = adapter.compact('b')
  await tick(0)
  const disposed = adapter.dispose()
  const cancels = [['session/cancel', 'acp-1'], ['session/cancel', 'acp-2']]
  assert.deepEqual(wire, cancels)
  requests.get('acp-2').resolve({ stopReason: 'cancelled' })
  assert.equal((await compact).stopReason, 'cancelled')
  await tick(99)
  assert.deepEqual(wire, cancels)
  requests.get('acp-1').resolve({ stopReason: 'cancelled' })
  assert.equal((await prompt).stopReason, 'cancelled')
  await disposed
  assert.deepEqual(wire, [...cancels, ['dispose']])
})

test('关停等待上限是一个取消宽限期，队列不再派发，超时也只结算一次', async t => {
  const { root, defer } = tempDir(t, 'ic-acp-grace-')
  const { adapter, wire, tick, requests } = await heldPrompts(t)
  const events = []
  const runtime = createSessionRuntime({
    dataDir: root, adapter, log,
    emitPluginEvent(type, data) { if (TERMINAL_PLUGIN_EVENTS.includes(type)) events.push({ type, ...data }) },
  })
  defer(() => runtime.close())
  const ids = [runtime.createSession().id, runtime.createSession().id]
  const runs = ids.map(id => runtime.run(id, 'wait', { wait: true }))
  await tick(0)
  assert.equal(requests.size, 2)
  runs.push(runtime.run(ids[0], 'queued', { wait: true }))
  const pendingId = runtime.createSession().id
  runs.push(runtime.run(pendingId, 'pending', { wait: true }))
  let drained = false
  const done = runtime.shutdown().then(() => { drained = true })
  assert.deepEqual(wire, [['session/cancel', 'acp-4'], ['session/cancel', 'acp-5']])
  assert.throws(() => runtime.run(ids[0], 'late'), /shutting down/)
  await tick(99)
  assert.equal(drained, false)
  await tick(1)
  assert.equal(drained, true)
  await done
  for (const { run_id, status } of await Promise.all(runs)) {
    assert.equal(status, 'stopped')
    assert.deepEqual(events.filter(e => e.run_id === run_id).map(e => e.type), ['chat.run.stopped'])
  }
  assert.equal(requests.size, 2)
  assert.equal(runtime.db.prepare("SELECT count(*) AS n FROM runs WHERE status = 'stopped'").get().n, 4)
  await adapter.dispose()
  await tick(1000)
  assert.deepEqual(wire.map(([method]) => method), ['session/cancel', 'session/cancel', 'dispose'])
})

test('初始化期间停止，迟到的 session/new 仍归运行时所有但不算已注入上下文', async t => {
  const { root, defer } = tempDir(t, 'ic-acp-remove-')
  const opening = Promise.withResolvers()
  const { adapter, tick, calls } = await heldPrompts(t, { open: id => id === 'acp-4' ? opening.promise : null })
  const runtime = createSessionRuntime({ dataDir: root, adapter, log })
  defer(() => runtime.close())
  const { id } = runtime.createSession()
  const run = runtime.run(id, 'pending', { wait: true })
  await tick(0)
  assert.equal(runtime.isRunning(id), true)
  await runtime.stop(id)
  opening.resolve({ sessionId: 'acp-4' })
  assert.equal((await run).status, 'stopped')
  assert.equal(runtime.hasLiveSession(id), false)
  assert.equal(adapter.hasSession(id), true)
  runtime.remove(id)
  assert.equal(adapter.hasSession(id), false)
  assert.deepEqual(calls, [])
  await adapter.dispose()
})

test('关停时已进入 session/new 的运行统一结算，迟到应答不会重发终态或提交 prompt', async t => {
  const { root, defer } = tempDir(t, 'ic-acp-init-')
  const opening = Promise.withResolvers()
  let entered = false
  const { adapter, tick, calls } = await heldPrompts(t, { open(id) {
    if (id === 'acp-4') { entered = true; return opening.promise }
  } })
  const events = [], frames = []
  const runtime = createSessionRuntime({
    dataDir: root, adapter, log,
    emitPluginEvent(type, data) { if (TERMINAL_PLUGIN_EVENTS.includes(type)) events.push({ type, ...data }) },
  })
  const { id } = runtime.createSession()
  runtime.connect(id, frame => { if (TERMINAL_CONNECT_EVENTS.includes(frame.event)) frames.push(frame) })
  const waiting = runtime.run(id, 'pending', { wait: true })
  await tick(0)
  assert.equal(entered, true)
  assert.equal(runtime.isRunning(id), true)
  await runtime.shutdown()
  const run = await waiting
  assert.equal(run.status, 'stopped')
  assert.equal(runtime.isRunning(id), false)
  assert.equal(runtime.db.prepare('SELECT status FROM runs WHERE id = ?').get(run.run_id).status, 'stopped')
  runtime.close()
  opening.resolve({ sessionId: 'acp-4' })
  await tick(1000)
  assert.deepEqual(calls, [])
  assert.deepEqual(events.map(e => [e.type, e.run_id]), [['chat.run.stopped', run.run_id]])
  assert.deepEqual(frames.map(e => [e.event, e.run_id]), [['abort.completed', run.run_id]])
  await adapter.dispose()
  const reopened = createSessionRuntime({ dataDir: root, adapters: new Map(), log })
  defer(() => reopened.close())
  assert.equal(reopened.reconciledOnBoot.interrupted, 0)
})

test('真实内核收到 SIGTERM 后先取消并等到原 prompt 应答，再关闭 HTTP 等待者和数据库', { timeout: 25000 }, async t => {
  const { root, defer } = tempDir(t, 'ic-acp-signal-')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace)
  const dataDir = join(root, 'data')
  const seed = createSessionRuntime({ dataDir, adapters: new Map(), defaultCwd: workspace, log })
  const { id } = seed.createSession()
  seed.close()
  // The Hermes manifest passes "acp --accept-hooks". Run the local ACP fixture as "node acp" instead.
  const fixture = new URL('./fixtures/fake-acp-agent.mjs', import.meta.url)
  writeFileSync(join(workspace, 'acp'), `import(${JSON.stringify(fixture.href)})\n`)
  const child = spawnTestKernel([
    fileURLToPath(new URL('../main.mjs', import.meta.url)), '--port', '0', '--no-build-web',
    '--data-dir', dataDir, '--workspace', workspace,
  ], {
    env: {
      HOME: root, PATH: root, INFINITE_CODE_HOME: root, INFINITE_CODE_HERMES_BIN: process.execPath,
      FAKE_ACP_LIST: '1', FAKE_ACP_CANCEL_DELAY_MS: '100',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  defer(async () => { if (child.exitCode === null) child.kill('SIGKILL'); await exited(child) })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { output += chunk })
  const url = await waitFor(() => output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1], 10000, '内核监听')
  const frames = () => readFileSync(join(root, 'logs', 'acp-frames.jsonl'), 'utf8').trim()
    .split('\n').map(line => JSON.parse(line).frame)
  const result = fetch(url + '/api/sessions/' + id + '/run', {
    method: 'POST', body: JSON.stringify({ input: 'hang', options: { wait: true } }),
    headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(10000),
  }).then(res => res.json())
  const prompt = await waitFor(() => frames().find(f => f.method === 'session/prompt'), 5000, '在途回合')
  stopTestKernel(child)
  assert.equal((await result).status, 'stopped')
  await exited(child)
  assert.equal(child.exitCode, 0)
  const trace = frames()
  const cancel = trace.findIndex(f => f.method === 'session/cancel' && f.params.sessionId === prompt.params.sessionId)
  const reply = trace.findIndex(f => f.id === prompt.id && f.result?.stopReason === 'cancelled')
  assert.ok(cancel >= 0 && reply > cancel)
  const db = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'), { readOnly: true })
  defer(() => db.close())
  const usage = db.prepare('SELECT input_tokens, output_tokens FROM usage_records WHERE session_id = ?').all(id)
  assert.deepEqual(usage.map(row => [row.input_tokens, row.output_tokens]), [[11, 3]])
  const reopened = createSessionRuntime({ dataDir, adapters: new Map(), log })
  defer(() => reopened.close())
  assert.equal(reopened.db.prepare('SELECT status FROM runs WHERE session_id = ?').get(id).status, 'stopped')
  assert.equal(reopened.messages(id).messages.at(-1).finish_reason, 'cancelled')
})

test('ACP stopReason 决定唯一终态，保留部分输出和用量，显式取消优先', async t => {
  const { root, defer } = tempDir(t, 'ic-acp-end-')
  const events = [], frames = []
  const adapter = {
    onUpdate(fn) { this.emit = fn },
    async createSession() {},
    async prompt(sessionId, stopReason) {
      this.emit({ sessionId, type: 'text.delta', text: '部分输出' })
      if (stopReason === 'stop') await runtime.stop(sessionId)
      return { stopReason: stopReason === 'stop' ? 'refusal' : stopReason, usage: { outputTokens: 7 } }
    },
    async cancel() {},
  }
  const runtime = createSessionRuntime({
    dataDir: root, adapter, log,
    emitPluginEvent(type, data) { if (TERMINAL_PLUGIN_EVENTS.includes(type)) events.push({ type, ...data }) },
  })
  defer(() => runtime.close())
  const { id } = runtime.createSession()
  runtime.connect(id, frame => { if (TERMINAL_CONNECT_EVENTS.includes(frame.event)) frames.push(frame) })
  for (const [reason, status] of [
    ['end_turn', 'completed'], ['cancelled', 'stopped'], ['stop', 'stopped'],
    ['refusal', 'failed'], ['max_tokens', 'failed'], ['max_turn_requests', 'failed'],
  ]) {
    const run = await runtime.run(id, reason, { wait: true })
    assert.equal(run.status, status, reason)
    assert.equal(run.usage.outputTokens, 7)
    const terminal = events.filter(e => e.run_id === run.run_id)
    const live = frames.filter(f => f.run_id === run.run_id)
    assert.deepEqual(terminal.map(e => e.type), ['chat.run.' + status])
    assert.deepEqual(live.map(f => f.event), [status === 'stopped' ? 'abort.completed' : 'run.' + status])
    if (status !== 'failed') continue
    const row = runtime.db.prepare('SELECT status, error FROM runs WHERE id = ?').get(run.run_id)
    assert.equal(row.status, 'failed')
    assert.equal(row.error, run.error)
    assert.ok(row.error.includes(reason))
    assert.equal(terminal[0].stop_reason, reason)
    assert.equal(live[0].stop_reason, reason)
    const reply = runtime.messages(id).messages.at(-1)
    assert.equal(reply.content, '部分输出')
    assert.equal(reply.finish_reason, 'error')
  }
})

async function openCore(root, adapter, options = {}) {
  const dataDir = join(root, 'data'), workspaceDir = join(root, 'workspace')
  const forwarder = createRuntimeEventForwarder(() => core)
  const runtime = createSessionRuntime({ dataDir, adapter, log, emitPluginEvent: forwarder.emit })
  const core = createCoreEngine({ dataDir, runtime, workspaceDir, log, ...options })
  await core.startupRecovery
  return { core, runtime, forwarder, close() { core.dispose(); runtime.close() } }
}

for (const shutdown of [false, true]) {
  test(`真实 stdio 的压缩和内部 /model 在${shutdown ? '关停' : '取消'}后由取消宽限接管原 RPC 超时`, async t => {
    const { root, defer } = tempDir(t, 'ic-acp-deadline-')
    const frameLog = join(root, 'frames.jsonl')
    const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
    const adapter = createAcpAdapter({
      log, cwd: root, frameLog,
      env: { FAKE_ACP_CANCEL_DELAY_MS: '370', FAKE_ACP_HANG_COMPACT: '1' },
      manifest: {
        id: 'fake-acp', launch: { command: process.execPath, args: [fixture] },
        _meta: { 'infinite-code': {
          engine: 'hermes', permission: 'allow', mcp: { transport: 'http' },
          timeouts: { compactMs: 220, sessionNewMs: 220, cancelMs: 900 },
        } },
      },
    })
    defer(() => adapter.dispose())
    const ids = ['compact', 'slash', 'model', 'idle']
    for (const sessionId of ids) await adapter.createSession({ sessionId })
    const pid = adapter.pid
    const results = Promise.allSettled([
      adapter.compact('compact'), adapter.prompt('slash', '/compact'), adapter.setModel('model', { model: 'hang' }),
    ])
    await new Promise(resolve => setTimeout(resolve, 100))
    if (shutdown) await adapter.cancelActivePrompts()
    else await Promise.all(ids.slice(0, 3).map(id => adapter.cancel(id)))
    const [compact, slash, model] = await results
    assert.equal(compact.value?.stopReason, 'cancelled', compact.reason?.message)
    assert.equal(slash.value?.stopReason, 'cancelled', slash.reason?.message)
    assert.match(model.value?.reason, /cancelled/)
    assert.equal(adapter.pid, pid)
    assert.equal(adapter.hasSession('idle'), true)
    const frames = readFileSync(frameLog, 'utf8').trim().split('\n').map(line => JSON.parse(line).frame)
    const prompts = frames.filter(f => f.method === 'session/prompt')
    assert.equal(prompts.length, 3)
    for (const prompt of prompts) assert.ok(frames.some(f => f.id === prompt.id && f.result?.stopReason === 'cancelled'))
  })
}

test('关停前进入额度探测的定时任务恢复后不再派发，保留待重试记录', async t => {
  const { root, defer } = tempDir(t, 'ic-acp-poll-')
  const probe = Promise.withResolvers()
  let probing = false
  const { core, close, runtime } = await openCore(root, {}, {
    quotaProbe() { probing = true; return probe.promise },
  })
  defer(close)
  const { db } = core
  const topic = db.createTopic({ title: '暂停轮询', autopilot: true })
  const chief = db.getAgent(topic.chiefAgentId)
  const now = Date.now()
  for (const cfg of chief.modelConfigs) {
    db.recordConfigCooldown({ agentId: chief.id, configId: cfg.id, category: 'quota_spent', failedAt: now - 1000 })
  }
  const schedule = db.saveSchedule({ target: 'topic', topicId: topic.id, retryAt: now - 1, nextRunAt: now + 60000 })
  const pending = core.tickSchedules(now)
  assert.equal(probing, true)
  core.beginShutdown()
  await runtime.shutdown()
  probe.resolve({ recovered: true })
  assert.deepEqual(await pending, [])
  assert.deepEqual(db.getSchedule(schedule.id), schedule)
  assert.equal(db.listWakeLog().length, 0)
  assert.equal(db.getTopic(topic.id).sessionId, '')
})

for (const watchdogInFlight of [false, true]) {
  test(`关停时${watchdogInFlight ? '已挂起的看门狗恢复' : '两会话跨过轮询周期'}不触发冷却，重启仍能续跑`, async t => {
    const { root, defer } = tempDir(t, 'ic-acp-drain-')
    t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.now() })
    const { adapter, requests, calls, tick, wire } = await heldPrompts(t, { cancelMs: 5000, mockTimers: false })
    const live = await openCore(root, adapter, { schedulePollMs: 1000, firstResponseTimeoutMs: 200 })
    const { db, orchestrator: o } = live.core
    const dir = join(root, 'project')
    mkdirSync(dir)
    const { project } = await live.core.dispatchRpc('import-github-project', { mode: 'workspace', repoPath: dir })
    const { todo } = await o.createTodo({ projectId: project.id, title: '重启后续跑', kind: 'code' })
    const build = await o.startBuild({ todoId: todo.id })
    const second = live.runtime.createSession()
    live.runtime.run(second.id, 'still running')
    await live.forwarder.drain()
    assert.equal(calls.length, 2)
    const polling = watchdogInFlight ? live.core.tickWatchdog(Date.now() + 1000) : null
    await tick(0)
    assert.equal(wire.length, watchdogInFlight ? 1 : 0)
    live.core.beginShutdown()
    const shutdown = live.runtime.shutdown()
    requests.get(calls[0].sessionId).resolve({ stopReason: 'cancelled', usage: { inputTokens: 3 } })
    await tick(1500)
    await polling
    await live.forwarder.drain()
    assert.equal(live.runtime.isRunning(build.sessionId), false)
    assert.equal(live.runtime.isRunning(second.id), true)
    assert.equal((await o.tickWatchdog()).checked, 0)
    assert.equal((await o.tickAutonomy()).ran, false)
    assert.deepEqual(await o.drainTodoQueue(), [])
    assert.deepEqual(await o.tickSchedules(), [])
    assert.equal(db.getTodo(todo.id).phase, 'building')
    assert.deepEqual(db.listCooldownsForAgent(build.todo.agentId), [])
    assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM usage_records WHERE session_id=?').get(build.sessionId).n, 1)
    requests.get(calls[1].sessionId).resolve({ stopReason: 'cancelled' })
    await shutdown
    await live.forwarder.drain()
    assert.deepEqual(live.forwarder.failures, [])
    live.close()
    await adapter.dispose()
    const fresh = await heldPrompts(t, { mockTimers: false })
    const restarted = await openCore(root, fresh.adapter)
    defer(restarted.close)
    const report = await restarted.core.startupRecovery
    assert.equal(report.autonomy.resumesScheduled, 1)
    await restarted.core.orchestrator.tickAutonomy(Date.now() + 61000)
    await restarted.forwarder.drain()
    assert.equal(fresh.calls.length, 1)
    assert.match(fresh.calls[0].text, /自动续跑/)
    assert.equal(restarted.core.db.getTodo(todo.id).sessionId, build.sessionId)
    fresh.requests.get(fresh.calls[0].sessionId).resolve({ stopReason: 'cancelled' })
    await restarted.forwarder.drain()
    await fresh.adapter.dispose()
  })
}

test('G13 Hermes 网关探测有总时限，过期应答不能解除新探测的占位', async t => {
  const { adapter, requests, tick, calls } = await heldPrompts(t, { engine: 'hermes' })
  const rejected = assert.rejects(adapter.prompt('a', 'wait'), /ACP cancel grace expired/)
  await tick(0)
  await adapter.cancel('a')
  const first = adapter.waitForCancellation('a')
  await tick(100)
  await rejected
  await tick(100)
  assert.equal(calls.at(-1).method, 'session/resume')
  const late = requests.get('acp-1')
  await tick(1000)
  assert.equal(await first, 'abandoned')
  const retry = adapter.waitForCancellation('a')
  await tick(0)
  late.resolve({})
  await tick(0)
  assert.ok(adapter.pendingCancellation('a'))
  assert.equal(adapter.hasSession('a'), false)
  requests.get('acp-1').resolve({})
  assert.equal(await retry, 'verified')
  assert.equal(adapter.hasSession('a'), true)
  await adapter.dispose()
})

for (const busy of [true, false]) {
  test(`G13 Hermes 跨进程停止，网关${busy ? '持续忙时保留卡片和工作树' : '恢复空闲后才允许复用会话'}`, { timeout: 15000 }, async t => {
    const { root, defer } = tempDir(t, 'ic-gateway-stop-')
    const busyFile = join(root, 'busy')
    const frames = join(root, 'agent.jsonl')
    const manifest = structuredClone(HERMES_ACP_MANIFEST)
    manifest.launch = { command: process.execPath, args: [fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))] }
    Object.assign(manifest._meta['infinite-code'].timeouts, { cancelMs: 80, exitGraceMs: 100, reattachRetries: 6, reattachRetryMs: 80 })
    const adapter = createAcpAdapter({ manifest, log, cwd: root, env: {
      FAKE_ACP_LOG: frames, FAKE_ACP_BUSY_FILE: busyFile, FAKE_ACP_IGNORE_CANCEL: busy ? 'always' : 'owner',
    } })
    defer(() => adapter.dispose())
    const { core, runtime, forwarder, close } = await openCore(root, adapter)
    defer(close)
    const { db, orchestrator: o } = core
    const project = db.createProject({ name: 'G13', repoPath: join(root, 'project'), mode: 'workspace' })
    const { id: todoId } = db.createTodo({ projectId: project.id, title: 'hang', kind: 'code' })
    const { sessionId } = await o.startBuild({ todoId })
    await waitFor(() => existsSync(busyFile), 4000, 'gateway busy')
    const original = readFileSync(busyFile, 'utf8')
    const pid = adapter.pid
    await runtime.stop(sessionId)
    assert.equal(await runtime.waitForStop(sessionId), !busy)
    await forwarder.drain()
    const reads = () => readFileSync(frames, 'utf8').trim().split('\n').map(JSON.parse)
    const next = reads().filter(f => f.pid !== pid && f.method?.startsWith('session/'))
    assert.equal(next[0]?.method, 'session/cancel')
    assert.ok(next.filter(f => f.method === 'session/resume').length >= 2)
    assert.ok(next.every(f => f.params.sessionId === original))
    if (busy) {
      assert.equal(db.getTodo(todoId).phase, 'building')
      assert.ok(runtime.pendingCancellation(sessionId))
      await assert.rejects(o.cancelBuild({ todoId, discard: true }), /停止超时/)
      assert.equal((await o.startBuild({ todoId, fresh: true })).alreadyRunning, true)
      await assert.rejects(adapter.createSession({ sessionId }), /未确认停止/)
      assert.equal(reads().filter(f => f.method === 'session/prompt').length, 1)
      writeFileSync(busyFile, '')
      assert.equal(await runtime.waitForStop(sessionId), true)
      await forwarder.drain()
    } else assert.equal(existsSync(busyFile), false)
    assert.equal(db.getTodo(todoId).phase, 'todo')
    assert.equal(runtime.pendingCancellation(sessionId), null)
    assert.equal((await runtime.run(sessionId, 'next', { wait: true })).status, 'completed')
    assert.equal(reads().filter(f => f.method === 'session/new').length, 1)
    assert.deepEqual(forwarder.failures, [])
  })
}

async function gatewayFixture(t, { git = false } = {}) {
  const { root, defer } = tempDir(t, 'ic-gateway-boot-')
  const busyFile = join(root, 'busy')
  const frames = join(root, 'frames.jsonl')
  const manifest = structuredClone(HERMES_ACP_MANIFEST)
  manifest.launch = { command: process.execPath, args: [fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))] }
  Object.assign(manifest._meta['infinite-code'].timeouts, { cancelMs: 80, exitGraceMs: 100, reattachRetries: 2, reattachRetryMs: 20 })
  const boot = async () => {
    const adapter = createAcpAdapter({ manifest, log, cwd: root, env: {
      FAKE_ACP_LOG: frames, FAKE_ACP_BUSY_FILE: busyFile, FAKE_ACP_IGNORE_CANCEL: 'always',
    } })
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
    defer(close)
    return { adapter, ...live, close }
  }
  const first = await boot()
  const repoPath = join(root, 'project')
  if (git) {
    mkdirSync(repoPath)
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoPath })
    execFileSync('git', ['-c', 'user.name=Example', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base', '--allow-empty'], { cwd: repoPath })
  }
  const project = first.core.db.createProject({ name: 'G13', repoPath, mode: git ? 'repo' : 'workspace' })
  const { id: todoId } = first.core.db.createTodo({ projectId: project.id, title: 'hang', kind: 'code' })
  const read = () => readFileSync(frames, 'utf8').trim().split('\n').map(JSON.parse)
  return { first, todoId, boot, busyFile, read, repoPath, root }
}

for (const busy of [true, false]) {
  test(`第六轮 G13 关停超时后跨内核确认原网关会话，${busy ? '仍忙时禁止新回合和清理' : '已空闲才重新安排续跑'}`, { timeout: 15000 }, async t => {
    const { first, todoId, boot, busyFile, read } = await gatewayFixture(t)
    const { sessionId } = await first.core.orchestrator.startBuild({ todoId })
    await waitFor(() => existsSync(busyFile), 4000, 'gateway busy')
    const original = readFileSync(busyFile, 'utf8')
    const pid = first.adapter.pid
    await first.close()
    if (!busy) writeFileSync(busyFile, '')
    const next = await boot()
    const o = next.core.orchestrator
    const report = await next.core.startupRecovery
    assert.equal(report.autonomy.resumesScheduled, busy ? 0 : 1)
    if (busy) await o.tickAutonomy(Date.now() + 61000)
    await next.forwarder.drain()
    const after = read().filter(f => f.pid !== pid && f.method?.startsWith('session/'))
    assert.equal(read().filter(f => f.method === 'session/prompt').length, 1)
    assert.equal(after[0]?.method, 'session/cancel')
    assert.ok(after.some(f => f.method === 'session/resume'))
    assert.ok(after.every(f => f.params.sessionId === original))
    assert.equal(next.core.db.getTodo(todoId).sessionId, sessionId)
    if (!busy) {
      assert.equal(next.runtime.pendingCancellation(sessionId), null)
      return
    }
    assert.ok(next.runtime.pendingCancellation(sessionId))
    assert.equal((await o.startBuild({ todoId, fresh: true })).alreadyRunning, true)
    await assert.rejects(o.cancelBuild({ todoId, discard: true }), /停止/)
    assert.equal(read().filter(f => f.method === 'session/new').length, 1)
    writeFileSync(busyFile, '')
    await o.cancelBuild({ todoId })
    assert.equal(next.core.db.getTodo(todoId).phase, 'todo')
    assert.equal(next.runtime.pendingCancellation(sessionId), null)
  })
}

async function askedWorktree(t, review = false) {
  const { first, todoId, busyFile, read, repoPath, root } = await gatewayFixture(t, { git: true })
  const { db, orchestrator: o } = first.core
  if (review) {
    const branchName = 'review-test'
    const wt = await ensureWorktree({ repoPath, worktreePath: join(root, 'data', 'worktrees', 'review'), branchName })
    db.updateTodo(todoId, { phase: 'review', worktreePath: wt.worktreePath, branchName, baseSha: wt.baseSha })
    await o.runIndependentReview({ todoId })
  } else await o.startBuild({ todoId })
  await waitFor(() => existsSync(busyFile), 4000, 'gateway busy')
  const field = review ? 'reviewSessionId' : 'sessionId'
  const { worktreePath, [field]: sid } = db.getTodo(todoId)
  assert.ok(worktreePath && await isWorktreeRegistered(repoPath, worktreePath))
  const draft = join(worktreePath, 'draft')
  writeFileSync(draft, '未提交')
  await o.askUser({ todoId, title: '请确认' })
  assert.equal(first.runtime.isRunning(sid), true)
  assert.equal(first.runtime.pendingCancellation(sid), null)
  async function preserved() {
    await first.forwarder.drain()
    assert.equal(readFileSync(draft, 'utf8'), '未提交')
    assert.ok(await isWorktreeRegistered(repoPath, worktreePath))
    assert.equal(db.getTodo(todoId).worktreePath, worktreePath)
    assert.equal(db.getTodo(todoId)[field], sid)
    assert.equal(db.getTodo(todoId).phase, 'confirm')
    assert.equal(read().filter(f => f.method === 'session/prompt').length, 1)
  }
  return { first, todoId, o, sid, preserved, read }
}

for (const action of ['直接丢弃', '直接删除', '全新启动', '自动构建准备期间并发停止旧会话']) {
  test(`第九轮 提问后${action}保留真实工作树及原会话`, { timeout: 15000 }, async t => {
    const { first, todoId, o, sid, preserved, read } = await askedWorktree(t)
    if (action === '直接丢弃' || action === '直接删除') {
      const operation = action === '直接丢弃' ? o.cancelBuild({ todoId, discard: true }) : o.deleteTodoSafely({ todoId })
      await assert.rejects(operation, /停止/)
      assert.ok(read().some(f => f.method === 'session/cancel'))
      assert.ok(first.runtime.pendingCancellation(sid))
    } else if (action === '全新启动') {
      assert.equal((await o.startBuild({ todoId, fresh: true })).alreadyRunning, true)
    } else {
      // Simulate the admission snapshot just before the runtime starts pumping the old prompt.
      const snapshot = t.mock.method(first.runtime, 'isRunning', () => false)
      const starting = o.startBuild({ todoId, auto: true })
      snapshot.mock.restore()
      assert.equal(first.core.db.getTodoQueueItem(todoId)?.status, 'preparing')
      await first.runtime.stop(sid)
      assert.ok(first.runtime.pendingCancellation(sid))
      await assert.rejects(starting, /停止/)
      assert.equal(first.core.db.getTodoQueueItem(todoId), null)
    }
    await preserved()
  })
}

for (const review of [false, true]) {
  test(`第八轮 原内核提问后${review ? '审查' : '构建'}取消超时，禁止替换和清理`, { timeout: 15000 }, async t => {
    const { first, todoId, o, sid, preserved } = await askedWorktree(t, review)
    await first.runtime.stop(sid)
    await waitFor(() => !first.runtime.isRunning(sid), 4000, '本地停止')
    await first.forwarder.drain()
    assert.ok(first.runtime.pendingCancellation(sid))
    assert.equal((await o.startBuild({ todoId, auto: true })).alreadyRunning, true)
    await assert.rejects(o.answerQuestion({ todoId, optionId: 'continue' }), /停止/)
    await assert.rejects(o.cancelBuild({ todoId, discard: true }), /停止/)
    await assert.rejects(o.deleteTodoSafely({ todoId }), /停止/)
    await preserved()
  })
}

test('第八轮 关闭自动续跑后跨内核重复停止释放唯一名额', { timeout: 15000 }, async t => {
  const { first, todoId, boot, busyFile } = await gatewayFixture(t)
  first.core.db.updateSettings({ maxConcurrentBuilds: 1 })
  first.core.orchestrator.saveAutonomy({ restartResume: false })
  const { sessionId } = await first.core.orchestrator.startBuild({ todoId })
  await waitFor(() => existsSync(busyFile), 4000, 'gateway busy')
  await first.close()
  const next = await boot()
  const { db, orchestrator: o } = next.core
  assert.ok(next.runtime.pendingCancellation(sessionId))
  const other = db.createTodo({ projectId: db.getTodo(todoId).projectId, title: 'hang other', kind: 'code' })
  assert.equal((await o.startBuild({ todoId: other.id })).queued, true)
  writeFileSync(busyFile, '')
  await next.runtime.stop(sessionId)
  await next.forwarder.drain()
  assert.equal(next.runtime.pendingCancellation(sessionId), null)
  assert.equal(db.getTodo(todoId).phase, 'failed')
  await waitFor(() => db.getTodo(other.id).phase === 'building', 4000, '释放名额')
})

for (const action of ['自动派发', '答复', '丢弃']) {
  test(`第七轮 提问后跨内核等待网关停止，禁止${action}`, { timeout: 15000 }, async t => {
    const { first, todoId, boot, busyFile, read } = await gatewayFixture(t)
    const { sessionId } = await first.core.orchestrator.startBuild({ todoId })
    await waitFor(() => existsSync(busyFile), 4000, 'gateway busy')
    const original = readFileSync(busyFile, 'utf8')
    await first.core.orchestrator.askUser({ todoId, title: '请确认', options: ['继续'] })
    assert.equal(first.core.db.getTodo(todoId).phase, 'confirm')
    await first.close()
    const next = await boot()
    const { db, orchestrator: o } = next.core
    assert.ok(next.runtime.pendingCancellation(sessionId))
    if (action === '自动派发') {
      assert.equal((await o.startBuild({ todoId, auto: true })).alreadyRunning, true)
    } else if (action === '答复') {
      await assert.rejects(o.answerQuestion({ todoId, optionId: 'opt-1' }), /停止/)
      await assert.rejects(o.requestChanges({ todoId }), /停止/)
      await assert.rejects(o.confirmPlan({ todoId }), /停止/)
    } else {
      await assert.rejects(o.cancelBuild({ todoId, discard: true }), /停止/)
      await assert.rejects(o.deleteTodoSafely({ todoId }), /停止/)
    }
    await next.forwarder.drain()
    assert.equal(db.getTodo(todoId).phase, 'confirm')
    assert.equal(db.getTodo(todoId).question.answeredAt, 0)
    assert.equal(db.getTodoQueueItem(todoId), null)
    assert.equal(readFileSync(busyFile, 'utf8'), original)
    assert.equal(read().filter(f => f.method === 'session/new').length, 1)
    assert.equal(read().filter(f => f.method === 'session/prompt').length, 1)
    writeFileSync(busyFile, '')
    await o.tickAutonomy(Date.now() + 61000)
    assert.equal(next.runtime.pendingCancellation(sessionId), null)
    assert.equal(db.getTodo(todoId).phase, 'confirm')
    assert.equal((await o.answerQuestion({ todoId, optionId: 'opt-1' })).ok, true)
    await waitFor(() => read().some(f => f.method === 'session/prompt' && f.params.prompt[0].text.includes('opt-1')), 4000, '答复送达')
    assert.equal(read().filter(f => f.method === 'session/prompt').length, 2)
    assert.deepEqual(next.forwarder.failures, [])
  })
}

test('第七轮 审查等待网关确认时补充，停止后先续审', { timeout: 15000 }, async t => {
  const { first, todoId, boot, busyFile, read } = await gatewayFixture(t)
  first.core.db.updateTodo(todoId, { phase: 'review' })
  await first.core.orchestrator.runIndependentReview({ todoId })
  await waitFor(() => existsSync(busyFile), 4000, 'gateway busy')
  const before = first.core.db.getTodo(todoId)
  const dispatchId = before.timeline.findLast(e => e.reviewDispatchId).reviewDispatchId
  await first.close()
  const next = await boot()
  const { db, orchestrator: o } = next.core
  assert.ok(next.runtime.pendingCancellation(before.reviewSessionId))
  await assert.rejects(o.runIndependentReview({ todoId }), /停止/)
  await o.messageTodo({ todoId, note: '等待确认停止时补充' })
  const queued = db.getTodoQueueItem(todoId)
  writeFileSync(busyFile, '')
  for (const offset of [61000, 122000]) {
    await o.tickAutonomy(Date.now() + offset)
    await o.drainTodoQueue()
    await next.forwarder.drain()
  }
  const prompts = () => read().filter(f => f.method === 'session/prompt')
  await waitFor(() => prompts().length >= 2, 4000, '续审送达')
  assert.equal(db.getTodo(todoId).phase, 'reviewing')
  assert.equal(queued.dispatchId, dispatchId)
  assert.equal(prompts().length, 2)
  assert.match(prompts()[1].params.prompt[0].text, /VERDICT/)
  assert.doesNotMatch(prompts()[1].params.prompt[0].text, /等待确认停止时补充/)
  const held = db.getTodoQueueItem(todoId)
  assert.equal(held.status, 'held')
  assert.deepEqual(held.startNotes, ['等待确认停止时补充'])
  assert.deepEqual(next.forwarder.failures, [])
})

async function buildFixture(t, options) {
  const { root, defer } = tempDir(t, 'ic-acp-build-')
  const acp = await heldPrompts(t, options)
  const live = await openCore(root, acp.adapter)
  const dir = join(root, 'project')
  mkdirSync(dir)
  const { project } = await live.core.dispatchRpc('import-github-project', { mode: 'workspace', repoPath: dir })
  const { orchestrator: o, db } = live.core
  const { todo } = await o.createTodo({ projectId: project.id, title: '构建约束', kind: 'code', spec: '保留原任务规格' })
  return { root, defer, ...acp, ...live, o, db, todoId: todo.id, projectId: project.id }
}

for (const repeat of [false, true]) {
  test(`第六轮 共享进程空闲后${repeat ? '重复取消' : '自动观察'}回收无响应会话，释放构建名额`, async t => {
    const ctx = await buildFixture(t)
    ctx.defer(ctx.close)
    const { adapter, runtime, o, todoId, tick, wire, hooks, calls, requests, forwarder, db } = ctx
    const { sessionId } = await o.startBuild({ todoId })
    await forwarder.drain()
    const old = calls[0].sessionId
    const other = adapter.prompt('b', 'other')
    await tick(0)
    await runtime.stop(sessionId)
    await tick(100)
    await tick(100)
    await forwarder.drain()
    assert.ok(runtime.pendingCancellation(sessionId))
    assert.equal(adapter.pid, 123)
    assert.equal((await o.startBuild({ todoId, fresh: true })).alreadyRunning, true)
    requests.get('acp-2').resolve({ stopReason: 'end_turn' })
    assert.equal((await other).stopReason, 'end_turn')
    if (repeat) {
      hooks.onNotification('session/update', { sessionId: old, update: { sessionUpdate: 'tool_call_update', toolCallId: 'late', status: 'in_progress' } })
      await runtime.stop(sessionId)
    }
    await tick(99)
    assert.equal(adapter.pid, 123)
    await tick(1)
    await forwarder.drain()
    assert.deepEqual(wire.slice(-2), [['session/cancel', old], ['dispose']])
    assert.equal(runtime.pendingCancellation(sessionId), null)
    assert.equal(db.getTodo(todoId).phase, 'todo')
    const next = await o.startBuild({ todoId, fresh: true })
    await forwarder.drain()
    assert.ok(next.runId)
    requests.get(calls.at(-1).sessionId).resolve({ stopReason: 'cancelled' })
    await forwarder.drain()
    await adapter.dispose()
  })
}

test('第七轮 Hermes 首次探测超时，重复停止合并探测并释放名额', async t => {
  const ctx = await buildFixture(t, { engine: 'hermes' })
  ctx.defer(ctx.close)
  const { adapter, runtime, o, todoId, tick, calls, requests, forwarder, db } = ctx
  const { sessionId } = await o.startBuild({ todoId })
  await forwarder.drain()
  const old = calls[0].sessionId
  const other = adapter.prompt('b', 'other')
  await tick(0)
  await runtime.stop(sessionId)
  await tick(100)
  await tick(100)
  await forwarder.drain()
  requests.get('acp-2').resolve({ stopReason: 'end_turn' })
  assert.equal((await other).stopReason, 'end_turn')
  await tick(100)
  const probes = () => calls.filter(c => c.method === 'session/resume').map(c => c.sessionId)
  assert.deepEqual(probes(), [old])
  const expired = requests.get(old)
  await tick(1000)
  assert.ok(runtime.pendingCancellation(sessionId))
  await Promise.all([runtime.stop(sessionId), runtime.stop(sessionId)])
  await tick(0)
  await o.tickWatchdog(Date.now() + 3600000)
  await o.tickAutonomy(Date.now() + 3600000)
  assert.deepEqual(probes(), [old, old])
  expired.resolve({})
  await tick(0)
  assert.ok(runtime.pendingCancellation(sessionId))
  assert.equal(db.getTodo(todoId).phase, 'building')
  requests.get(old).resolve({})
  await tick(0)
  await forwarder.drain()
  assert.equal(runtime.pendingCancellation(sessionId), null)
  assert.equal(db.getTodo(todoId).phase, 'todo')
  assert.deepEqual(forwarder.failures, [])
  await adapter.dispose()
})

function replyReview(ctx, verdict = 'CHANGES_REQUESTED') {
  const { sessionId } = ctx.calls.at(-1)
  ctx.hooks.onNotification('session/update', { sessionId, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '需要补充单测\nVERDICT: ' + verdict },
  } })
  ctx.requests.get(sessionId).resolve({ stopReason: 'end_turn' })
  return ctx.forwarder.drain()
}

for (const nudged of [false, true]) for (const hasSession of [false, true]) {
  const stage = nudged ? '第七轮 审查自动追问中断' : '第六轮 中断审查'
  test(`${stage}先续审再接受明确返工，${hasSession ? '有' : '无'}原构建会话`, async t => {
    const ctx = await buildFixture(t)
    const { db, todoId, o, runtime, core, forwarder } = ctx
    db.updateTodo(todoId, { phase: 'review', sessionId: hasSession ? runtime.createSession().id : '' })
    await o.runIndependentReview({ todoId })
    await forwarder.drain()
    await o.messageTodo({ todoId, note: '审查中未送达' })
    const original = db.getTodoQueueItem(todoId)
    if (nudged) {
      const { sessionId } = ctx.calls[0]
      ctx.hooks.onNotification('session/update', { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '还需进一步确认。' },
      } })
      ctx.requests.get(sessionId).resolve({ stopReason: 'end_turn' })
      await forwarder.drain()
      await ctx.tick(0)
      await forwarder.drain()
      assert.equal(ctx.calls.length, 2)
      assert.match(ctx.calls[1].text, /上一条审查回复/)
    }
    core.beginShutdown()
    const shutdown = runtime.shutdown()
    ctx.requests.get(ctx.calls[0].sessionId).resolve({ stopReason: 'cancelled' })
    await shutdown
    await forwarder.drain()
    ctx.close()
    await ctx.adapter.dispose()
    const acp = await heldPrompts(t, { mockTimers: false })
    const next = await openCore(ctx.root, acp.adapter)
    ctx.defer(next.close)
    const { orchestrator, db: restored } = next.core
    await next.forwarder.drain()
    assert.equal(acp.calls.length, 0)
    assert.equal(restored.getTodoQueueItem(todoId).status, 'held')
    assert.equal(restored.getTodoQueueItem(todoId).dispatchId, original.dispatchId)
    await orchestrator.tickAutonomy(Date.now() + 61000)
    await next.forwarder.drain()
    assert.equal(restored.getTodo(todoId).phase, 'reviewing')
    assert.equal(acp.calls.length, 1)
    assert.match(acp.calls[0].text, /VERDICT/)
    assert.doesNotMatch(acp.calls[0].text, /审查中未送达/)
    await replyReview({ ...acp, ...next })
    assert.equal(restored.getTodo(todoId).phase, 'review')
    await orchestrator.requestChanges({ todoId, note: '审后明确返工' })
    await next.forwarder.drain()
    assert.equal(acp.calls.length, 2)
    assert.match(acp.calls[1].text, /审查中未送达[\s\S]*审后明确返工/)
    acp.requests.get(acp.calls[1].sessionId).resolve({ stopReason: 'cancelled' })
    await next.forwarder.drain()
    await acp.adapter.dispose()
  })
}

for (const change of ['none', 'removed', 'agent', 'config', 'schedule', 'retry']) {
  const paused = !['none', 'removed'].includes(change)
  const title = ['schedule', 'retry'].includes(change) ? `第八轮 恢复指派不可被 ${change} 覆盖`
    : paused ? `第七轮 恢复排队期间删除 ${change}，冻结原派发`
    : `第六轮 preparing 恢复指定主程，${change === 'removed' ? '已删除时停止派发' : '保留 ag-alt 和原配置及借调理由'}`
  test(title, async t => {
    const ctx = await buildFixture(t)
    const { db, todoId, o, core } = ctx
    if (!paused) db.updateProject(ctx.projectId, { ownerAgentId: 'agent-builder' })
    const alt = db.saveAgent({ id: 'ag-alt', name: '备用主程', systemPrompt: '备用主程的专用指令', role: 'builder', harness: 'hermes-acp',
      modelConfigs: [{ id: 'alt-primary', harness: 'hermes-acp' }, { id: 'alt-extra', harness: 'hermes-acp' }] })
    const configId = alt.modelConfigs[1].id
    const start = o.startBuild({ todoId, agentId: alt.id, caller: 'chief', allowAgentOverride: true,
      overrideReason: '本卡借调专项主程', configId, explicitConfig: true, withPlan: true, extraPrompt: '保留借调要求' })
    core.beginShutdown()
    await Promise.all([start, ctx.runtime.shutdown()])
    const prepared = db.getTodoQueueItem(todoId)
    assert.equal(prepared.status, 'preparing')
    if (change === 'removed') db.deleteAgent(alt.id)
    if (paused) {
      for (const c of alt.modelConfigs) db.recordConfigCooldown({ agentId: alt.id, configId: c.id, category: 'quota_spent' })
    }
    ctx.close()
    await ctx.adapter.dispose()
    const fresh = await heldPrompts(t, { mockTimers: false })
    const next = await openCore(ctx.root, fresh.adapter)
    ctx.defer(next.close)
    await next.forwarder.drain()
    if (paused) {
      assert.equal(next.core.db.getTodoQueueItem(todoId).status, 'queued')
      assert.equal(fresh.calls.length, 0)
      if (change === 'schedule') {
        await next.core.orchestrator.startBuild({ todoId, auto: true })
        assert.equal(next.core.db.getTodoQueueItem(todoId).dispatchId, prepared.dispatchId)
        assert.equal(next.core.db.getTodoQueueItem(todoId).configId, configId)
      }
      if (change !== 'config') await next.core.dispatchRpc('delete-agent', { id: alt.id })
      else await next.core.dispatchRpc('save-agent', { id: alt.id, modelConfigs: [alt.modelConfigs[0]] })
      await next.core.dispatchRpc('clear-agent-cooldowns', { agentId: alt.id })
      await next.core.orchestrator.drainTodoQueue()
      if (change === 'retry') await assert.rejects(next.core.orchestrator.startBuild({ todoId }), /重新选择/)
      await next.forwarder.drain()
    }
    const todo = next.core.db.getTodo(todoId)
    if (change !== 'none') {
      assert.equal(fresh.calls.length, 0)
      assert.equal(todo.phase, 'failed')
      assert.match(todo.lastError, /ag-alt.*alt-extra/)
      if (!paused) assert.ok(todo.timeline.some(e => e.event.includes('本卡借调专项主程')))
      assert.ok(todo.timeline.some(e => e.event === todo.lastError))
      assert.equal(todo.agentId, alt.id)
      const held = next.core.db.getTodoQueueItem(todoId)
      assert.equal(held.status, 'held')
      assert.equal(held.dispatchId, prepared.dispatchId)
      assert.equal(held.configId, configId)
      assert.equal(held.withPlan, true)
      assert.deepEqual(held.startNotes, ['保留借调要求'])
    } else {
      assert.equal(todo.agentId, 'ag-alt')
      assert.equal(todo.activeConfigId, configId)
      assert.ok(todo.timeline.some(e => e.event.includes('本卡借调专项主程')))
      assert.equal(fresh.calls.length, 1)
      assert.ok(fresh.calls[0].text.includes('备用主程的专用指令'))
      fresh.requests.get(fresh.calls[0].sessionId).resolve({ stopReason: 'cancelled' })
      await next.forwarder.drain()
    }
    await fresh.adapter.dispose()
  })
}

for (const hasSession of [true, false]) {
  test(`第八轮 人工接管冻结审查中补充指令，${hasSession ? '有' : '无'}原构建会话`, async t => {
    const ctx = await buildFixture(t)
    const { db, o, todoId, runtime, forwarder } = ctx
    db.updateSettings({ maxAutoReworks: 1 })
    db.updateTodo(todoId, { phase: 'review', reworkCount: 1, sessionId: hasSession ? runtime.createSession().id : '' })
    await o.runIndependentReview({ todoId })
    await forwarder.drain()
    await o.messageTodo({ todoId, note: '等待人工返工' })
    const original = db.getTodoQueueItem(todoId)
    await replyReview(ctx)
    await o.answerQuestion({ todoId, optionId: 'review' })
    await o.drainTodoQueue()
    await forwarder.drain()
    assert.equal(ctx.calls.length, 1)
    ctx.close()
    await ctx.adapter.dispose()
    const fresh = await heldPrompts(t, { mockTimers: false })
    const next = await openCore(ctx.root, fresh.adapter)
    ctx.defer(next.close)
    await next.forwarder.drain()
    const held = next.core.db.getTodoQueueItem(todoId)
    assert.equal(held.status, 'held')
    assert.equal(held.dispatchId, original.dispatchId)
    assert.deepEqual(held.startNotes, ['等待人工返工'])
    assert.equal(fresh.calls.length, 0)
    await fresh.adapter.dispose()
  })
}

async function reworkLimitFixture(t) {
  const ctx = await buildFixture(t)
  const { o, db, todoId, calls, requests, forwarder } = ctx
  db.updateSettings({ maxAutoReworks: 1 })
  db.updateTodo(todoId, { reworkCount: 1 })
  await o.startBuild({ todoId, withPlan: true, extraPrompt: '首次额外要求' })
  await forwarder.drain()
  await o.messageTodo({ todoId, note: '后续补充要求' })
  requests.get(calls[0].sessionId).resolve({ stopReason: 'max_tokens' })
  await forwarder.drain()
  const held = db.getTodoQueueItem(todoId)
  assert.equal(held.status, 'held')
  await o.runIndependentReview({ todoId })
  await forwarder.drain()
  await replyReview(ctx)
  assert.equal(db.getTodo(todoId).phase, 'confirm')
  assert.equal(db.getTodoQueueItem(todoId).status, 'held')
  return { ...ctx, held }
}

test('第六轮 max_tokens 后审查达返工上限，confirm 选择 continue 恢复 held 方案', async t => {
  const ctx = await reworkLimitFixture(t)
  ctx.defer(ctx.close)
  const { o, db, todoId, calls, forwarder, held } = ctx
  await o.answerQuestion({ todoId, optionId: 'continue', note: '确认继续返工' })
  await forwarder.drain()
  assert.equal(calls.length, 3)
  assert.match(calls[2].text, /确认继续返工/)
  assert.equal(db.getTodo(todoId).phase, 'building')
  assert.equal(db.getTodoQueueItem(todoId), null)
  assert.notEqual(db.getBuildIntent(todoId).dispatchId, held.dispatchId)
  await finishPlan(ctx)
  await ctx.adapter.dispose()
})

for (const optionId of ['review', 'continue']) {
  test(`第七轮 达返工上限选择 ${optionId} 后重启，尊重人工决定`, async t => {
    const ctx = await reworkLimitFixture(t)
    const { o, db, todoId, calls, requests, forwarder, held } = ctx
    const resume = optionId === 'continue'
    const note = resume ? '确认继续返工' : '人工接手，暂不返工'
    await o.answerQuestion({ todoId, optionId, note })
    await forwarder.drain()
    const answered = db.getTodo(todoId)
    assert.equal(calls.length, resume ? 3 : 2)
    let legacy
    if (resume) {
      assert.match(calls[2].text, /确认继续返工/)
      assert.notEqual(db.getBuildIntent(todoId).dispatchId, held.dispatchId)
    } else {
      // Older kernels also saved manual takeover as queued + held.
      legacy = db.createTodo({ projectId: ctx.projectId, title: '旧版人工接管', phase: 'queued',
        question: answered.question, review: answered.review })
      db.enqueueTodoBuild({ ...held, todoId: legacy.id })
    }
    ctx.core.beginShutdown()
    const shutdown = ctx.runtime.shutdown()
    if (resume) requests.get(calls[2].sessionId).resolve({ stopReason: 'cancelled' })
    await shutdown
    await forwarder.drain()
    ctx.close()
    await ctx.adapter.dispose()
    const acp = await heldPrompts(t, { mockTimers: false })
    const next = await openCore(ctx.root, acp.adapter)
    ctx.defer(next.close)
    const { db: restored, orchestrator } = next.core
    await orchestrator.tickAutonomy(Date.now() + 61000)
    await next.forwarder.drain()
    assert.equal(acp.calls.length, resume ? 1 : 0)
    if (resume) {
      assert.equal(answered.phase, 'building')
      assert.equal(acp.calls[0].text.split(note).length, 2)
      await finishPlan({ ...acp, db: restored, todoId, forwarder: next.forwarder })
    } else {
      assert.equal(answered.phase, 'review')
      assert.equal(restored.getTodo(todoId).phase, 'review')
      assert.equal(restored.getTodo(todoId).question.answeredOptionId, 'review')
      assert.deepEqual(restored.getTodoQueueItem(todoId), held)
      assert.equal(restored.getTodo(legacy.id).phase, 'review')
      assert.equal(restored.getTodoQueueItem(legacy.id).status, 'held')
    }
    assert.deepEqual(next.forwarder.failures, [])
    await acp.adapter.dispose()
  })
}

async function finishPlan({ db, requests, calls, hooks, forwarder, todoId }) {
  const { text, sessionId } = calls.at(-1)
  assert.match(text, /保留原任务规格/)
  assert.match(text, /实施方案.*等待确认/)
  assert.equal(text.split('首次额外要求').length, 2)
  assert.equal(text.split('后续补充要求').length, 2)
  hooks.onNotification('session/update', { sessionId, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '实施方案正文' },
  } })
  requests.get(sessionId).resolve({ stopReason: 'end_turn' })
  await forwarder.drain()
  assert.deepEqual(forwarder.failures, [])
  assert.equal(db.getTodo(todoId).phase, 'confirm')
  assert.equal(db.getTodo(todoId).plan.text, '实施方案正文')
  assert.equal(db.getTodoQueueItem(todoId), null)
}

test('直接启动准备期关停，重启只派发一次且保留方案和两次要求', async t => {
  const ctx = await buildFixture(t)
  const { todoId, core, runtime, o, db, calls } = ctx
  const starting = o.startBuild({ todoId, withPlan: true, fresh: true, extraPrompt: '首次额外要求' })
  const note = o.messageTodo({ todoId, note: '后续补充要求' })
  core.beginShutdown()
  await Promise.all([starting, note, runtime.shutdown()])
  assert.equal(calls.length, 0)
  const pending = db.getTodoQueueItem(todoId)
  assert.equal(pending?.withPlan, true)
  assert.ok(pending.dispatchId)
  ctx.close()
  await ctx.adapter.dispose()
  const fresh = await heldPrompts(t, { mockTimers: false })
  const next = await openCore(ctx.root, fresh.adapter)
  ctx.defer(next.close)
  await next.core.orchestrator.tickAutonomy(Date.now() + 61000)
  await next.forwarder.drain()
  assert.equal(fresh.calls.length, 1)
  assert.equal(next.core.db.getBuildIntent(todoId).dispatchId, pending.dispatchId)
  await finishPlan({ ...fresh, todoId, db: next.core.db, forwarder: next.forwarder })
  await fresh.adapter.dispose()
})

for (const stopReason of ['refusal', 'max_tokens', 'max_turn_requests']) {
  test(`审查 ${stopReason} 冻结未送达要求，明确重试前不启动构建`, async t => {
    const ctx = await buildFixture(t)
    ctx.defer(ctx.close)
    const { db, o, runtime, calls, requests, forwarder, todoId } = ctx
    db.updateTodo(todoId, { phase: 'review', sessionId: stopReason === 'refusal' ? '' : runtime.createSession().id })
    await o.runIndependentReview({ todoId })
    await forwarder.drain()
    await o.messageTodo({ todoId, note: '等审查后再做' })
    await o.messageTodo({ todoId, note: '第二条审查补充' })
    const before = db.getTodoQueueItem(todoId)
    requests.get(calls[0].sessionId).resolve({ stopReason })
    await forwarder.drain()
    await o.drainTodoQueue()
    assert.equal(db.getTodo(todoId).phase, 'failed')
    assert.equal(calls.length, 1)
    const held = db.getTodoQueueItem(todoId)
    assert.equal(held.status, 'held')
    assert.ok(before.dispatchId)
    assert.equal(held.dispatchId, before.dispatchId)
    await o.startBuild({ todoId })
    await forwarder.drain()
    assert.equal(calls[1].text.split('等审查后再做').length, 2)
    assert.ok(calls[1].text.indexOf('第二条审查补充') > calls[1].text.indexOf('等审查后再做'))
    requests.get(calls[1].sessionId).resolve({ stopReason: 'cancelled' })
    await forwarder.drain()
    assert.deepEqual(forwarder.failures, [])
    await ctx.adapter.dispose()
  })
}

test('构建截断后直接审查再返工，原冻结记录连同新指令一起恢复派发', async t => {
  const ctx = await buildFixture(t)
  ctx.defer(ctx.close)
  const { o, db, todoId, calls, requests, forwarder, tick } = ctx
  await o.startBuild({ todoId, withPlan: true, extraPrompt: '首次额外要求' })
  await forwarder.drain()
  await o.messageTodo({ todoId, note: '后续补充要求' })
  requests.get(calls[0].sessionId).resolve({ stopReason: 'max_tokens' })
  await forwarder.drain()
  assert.equal(db.getTodoQueueItem(todoId).status, 'held')
  await o.runIndependentReview({ todoId })
  await forwarder.drain()
  const change = o.requestChanges({ todoId, note: '返工要求' })
  await tick(0)
  requests.get(calls[1].sessionId).resolve({ stopReason: 'cancelled' })
  await change
  await forwarder.drain()
  assert.equal(db.getTodo(todoId).phase, 'building')
  assert.equal(calls.length, 3)
  assert.match(calls[2].text, /返工要求/)
  await finishPlan(ctx)
  await ctx.adapter.dispose()
})

for (const deleting of [false, true]) {
  test(`${deleting ? '删除项目' : '手动停止话题'}超时保留归属，迟到确认仅清理一次自动唤醒并暂停人工队列`, async t => {
    const { root, defer } = tempDir(t, 'ic-acp-topic-stop-')
    const { adapter, calls, requests, hooks, tick } = await heldPrompts(t)
    const events = []
    const { core, runtime, forwarder, close } = await openCore(root, adapter, {
      emitEvent(type, data) { if (type === 'core.topic.run.stopped') events.push(data) },
    })
    defer(close)
    const { db, orchestrator: o } = core
    const projectId = db.createProject({ name: '等退出', mode: 'workspace', repoPath: root }).id
    const topicId = db.createTopic({ title: '队列', projectId, autopilot: true }).id
    const send = (content, meta) => o.sendTopicMessage({ topicId, content, meta })
    const { sessionId } = await send('初始指令')
    await forwarder.drain()
    await send('先到达')
    const wake = db.appendWakeLog({ topicId, trigger: 'schedule', status: 'pending', wakeKey: 'pending', summary: '提醒' })
    await send('自动提醒', { automatedWake: true, trigger: 'schedule', wakeId: wake.id })
    const stopping = assert.rejects(deleting
      ? core.dispatchRpc('delete-project', { projectId })
      : o.stopTopicRun(topicId), /未确认停止|停止超时/)
    await tick(0)
    await tick(100)
    const id = calls[0].sessionId
    hooks.onNotification('session/update', { sessionId: id, update: { sessionUpdate: 'tool_call_update', toolCallId: 'old', status: 'in_progress' } })
    await tick(100)
    await stopping
    assert.ok(db.getProject(projectId))
    assert.equal(db.getTopic(topicId).running, true)
    assert.ok(runtime.pendingCancellation(sessionId))
    assert.equal(events.length, 0)
    requests.get(id).onLateReply()
    await tick(0)
    await forwarder.drain()
    assert.equal(db.getTopic(topicId).queuePaused, true)
    assert.equal(db.getWakeLog(wake.id).status, 'dropped')
    assert.equal((await send('后到达')).queued, true)
    assert.deepEqual(db.listTopicQueue(topicId).map(row => row.text), ['先到达', '后到达'])
    assert.equal(calls.length, 1)
    assert.equal(events.length, 1)
    assert.equal(events[0].queuePaused, true)
    await adapter.dispose()
  })
}

for (const stopReason of ['refusal', 'max_tokens', 'max_turn_requests']) {
  test(`方案回合 ${stopReason} 后暂停排队补充，明确重试沿用规格和方案确认`, async t => {
    const ctx = await buildFixture(t)
    const { o, db, todoId, calls, requests, forwarder } = ctx
    ctx.defer(ctx.close)
    await o.startBuild({ todoId, withPlan: true, extraPrompt: '首次额外要求' })
    await forwarder.drain()
    assert.equal((await o.messageTodo({ todoId, note: '后续补充要求' })).queued, true)
    requests.get(calls[0].sessionId).resolve({ stopReason })
    await forwarder.drain()
    await o.drainTodoQueue()
    assert.equal(db.getTodo(todoId).phase, 'failed')
    assert.equal(calls.length, 1)
    assert.equal(db.getTodoQueueItem(todoId).withPlan, true)
    await assert.rejects(o.startBuild({ todoId, auto: true }), /明确重试/)
    assert.equal((await o.messageTodo({ todoId, note: '重试之前的要求' })).queued, true)
    assert.equal(db.getTodo(todoId).phase, 'failed')
    await o.startBuild({ todoId, fresh: stopReason === 'refusal' })
    await forwarder.drain()
    assert.equal(calls.length, 2)
    assert.match(calls[1].text, /重试之前的要求/)
    await finishPlan(ctx)
    await ctx.adapter.dispose()
  })
}

test('直接启动的方案模式连续两次关停恢复不累积自动续跑提示', async t => {
  const initial = await buildFixture(t)
  const { root, todoId, o } = initial
  await o.startBuild({ todoId, withPlan: true, extraPrompt: '首次额外要求和后续补充要求' })
  let ctx = initial
  for (let attempt = 1; attempt <= 2; attempt++) {
    await ctx.forwarder.drain()
    ctx.core.beginShutdown()
    const shutdown = ctx.runtime.shutdown()
    ctx.requests.get(ctx.calls[0].sessionId).resolve({ stopReason: 'cancelled' })
    await shutdown
    await ctx.forwarder.drain()
    ctx.close()
    await ctx.adapter.dispose()
    const acp = await heldPrompts(t, { mockTimers: false })
    ctx = { ...acp, ...await openCore(root, acp.adapter) }
    await ctx.core.orchestrator.tickAutonomy(Date.now() + attempt * 61000)
    await ctx.forwarder.drain()
    assert.equal(ctx.calls.length, 1)
    assert.equal(ctx.calls[0].text.split('[自动续跑]').length, 2)
  }
  initial.defer(ctx.close)
  await finishPlan({ ...ctx, db: ctx.core.db, todoId })
  await ctx.adapter.dispose()
})

for (const preparing of [true, false]) {
  test(`方案任务在${preparing ? '出队准备中' : '运行中'}关停，恢复后原要求仅发送一次并停在确认阶段`, async t => {
    const ctx = await buildFixture(t)
    const { o, db, todoId, projectId, calls, requests, forwarder, core, runtime } = ctx
    db.updateTodo(todoId, { phase: 'queued' })
    db.enqueueTodoBuild({ todoId, projectId, fresh: true, withPlan: true })
    db.appendTodoQueueStartNote(todoId, '首次额外要求')
    const drain = o.drainTodoQueue()
    if (!preparing) {
      await drain
      await forwarder.drain()
      assert.equal(calls.length, 1)
      assert.equal(db.getTodoQueueItem(todoId), null)
    }
    const note = o.messageTodo({ todoId, note: '后续补充要求' })
    core.beginShutdown()
    const shutdown = runtime.shutdown()
    if (!preparing) requests.get(calls[0].sessionId).resolve({ stopReason: 'cancelled' })
    await Promise.all([drain, note, shutdown])
    await forwarder.drain()
    if (preparing) {
      assert.equal(calls.length, 0)
      const row = db.getTodoQueueItem(todoId)
      assert.equal(row?.fresh, true)
      assert.equal(row.withPlan, true)
      assert.deepEqual(row.startNotes, ['首次额外要求', '后续补充要求'])
    }
    ctx.close()
    await ctx.adapter.dispose()
    const fresh = await heldPrompts(t, { mockTimers: false })
    const restarted = await openCore(ctx.root, fresh.adapter)
    ctx.defer(restarted.close)
    await restarted.core.orchestrator.tickAutonomy(Date.now() + 61000)
    await restarted.forwarder.drain()
    assert.equal(fresh.calls.length, 1)
    await finishPlan({ ...fresh, db: restarted.core.db, forwarder: restarted.forwarder, todoId })
    await fresh.adapter.dispose()
  })
}

for (const direct of [true, false]) {
  test(`${direct ? '直接停止会话' : '取消卡片'}后旧回合仍有活动，本地放弃不释放卡片或清理工作树`, async t => {
    const ctx = await buildFixture(t)
    const { o, db, runtime, todoId, calls, requests, forwarder, adapter, tick, hooks, abandoned } = ctx
    ctx.defer(ctx.close)
    const build = await o.startBuild({ todoId })
    await forwarder.drain()
    const id = calls[0].sessionId
    const stop = direct ? await runtime.stop(build.sessionId) : assert.rejects(o.cancelBuild({ todoId }), /停止超时/)
    await tick(0)
    await tick(100)
    assert.equal(db.getTodo(todoId).phase, 'building')
    assert.equal((await o.startBuild({ todoId, fresh: true })).alreadyRunning, true)
    hooks.onNotification('session/update', { sessionId: id, update: {
      sessionUpdate: 'tool_call_update', toolCallId: 'old', status: 'in_progress',
    } })
    await tick(100)
    await stop
    await forwarder.drain()
    assert.deepEqual(abandoned, [id])
    assert.equal(adapter.pid, 123)
    assert.equal(await runtime.waitForStop(build.sessionId), false)
    await assert.rejects(o.cancelBuild({ todoId, discard: true }), /停止超时/)
    await assert.rejects(o.deleteTodoSafely({ todoId }), /未确认/)
    assert.equal((await o.startBuild({ todoId, fresh: true })).alreadyRunning, true)
    assert.equal(calls.length, 1)
    if (direct) requests.get(id).onLateReply()
    else hooks.onExit(new Error('process exited'))
    await tick(0)
    await forwarder.drain()
    assert.equal(await runtime.waitForStop(build.sessionId), true)
    assert.equal(db.getTodo(todoId).phase, 'todo')
    await adapter.dispose()
  })
}

test('延迟取消期间同卡立即重新构建不能通过新会话绕开旧回合', async t => {
  const { root, defer } = tempDir(t, 'ic-acp-rerun-')
  const { adapter, requests, calls, wire } = await heldPrompts(t, { cancelMs: 20000, mockTimers: false })
  const { core, close, forwarder } = await openCore(root, adapter)
  defer(close)
  const dir = join(root, 'project')
  mkdirSync(dir)
  const { project } = await core.dispatchRpc('import-github-project', { mode: 'workspace', repoPath: dir })
  const o = core.orchestrator
  const { todo } = await o.createTodo({ projectId: project.id, title: '延迟取消', kind: 'code' })
  const todoId = todo.id
  await o.startBuild({ todoId })
  await forwarder.drain()
  assert.equal(calls.length, 1)
  const first = calls[0].sessionId
  const stopping = o.cancelBuild({ todoId })
  await new Promise(resolve => setTimeout(resolve, 550))
  assert.deepEqual(wire, [['session/cancel', first]])
  assert.equal((await o.startBuild({ todoId, fresh: true })).alreadyRunning, true)
  await forwarder.drain()
  assert.equal(calls.length, 1)
  requests.get(first).resolve({ stopReason: 'cancelled' })
  await stopping
  await o.startBuild({ todoId, fresh: true })
  await forwarder.drain()
  assert.equal(calls.length, 2)
  assert.notEqual(calls[1].sessionId, first)
  requests.get(calls[1].sessionId).resolve({ stopReason: 'cancelled' })
  await forwarder.drain()
  assert.deepEqual(forwarder.failures, [])
  await adapter.dispose()
})

test('记忆整理经 runtime 删除临时会话，取消后关闭且不删历史', async t => {
  const { root, defer } = tempDir(t, 'ic-acp-tidy-close-')
  const { adapter, hooks, requests, calls, wire, tick } = await heldPrompts(t, { cleanup: true })
  const { core, close, forwarder } = await openCore(root, adapter)
  defer(close)
  for (const title of ['甲', '乙']) core.db.saveMemory({ scope: 'global', title, content: title + '测试条目' })
  const tidy = core.orchestrator.tidyMemories({ dryRun: true })
  await tick(0)
  const { sessionId } = calls.at(-1)
  hooks.onNotification('session/update', { sessionId, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[]' },
  } })
  requests.get(sessionId).resolve({ stopReason: 'end_turn' })
  assert.equal((await tidy).ok, true)
  await forwarder.drain()
  assert.deepEqual(wire, [['session/cancel', sessionId], ['session/close', sessionId]])
  assert.deepEqual(forwarder.failures, [])
  await adapter.dispose()
})

test('记忆整理只接受 completed 的操作，即使失败或关停前已有完整可执行 JSON', async t => {
  const { root, defer } = tempDir(t, 'ic-acp-tidy-')
  const ready = Promise.withResolvers(), pending = Promise.withResolvers()
  let reason, reply
  const adapter = {
    onUpdate(fn) { this.emit = fn },
    async createSession() {},
    async prompt(sessionId) {
      this.emit({ sessionId, type: 'text.delta', text: reply })
      if (reason === 'shutdown') { ready.resolve(); return pending.promise }
      return { stopReason: reason }
    },
    async cancel() { pending.resolve({ stopReason: 'cancelled' }) },
  }
  const { core, runtime, close, forwarder } = await openCore(root, adapter)
  defer(close)
  const { db, orchestrator } = core
  const rows = ['保留', '重复'].map(title => db.saveMemory({ scope: 'global', title, content: title + '测试条目' }))
  const snapshots = snapshotMemoriesForTidy(db.listMemories({ status: 'approved', archived: 'exclude' }))
  const refs = rows.map(row => snapshots.find(s => s.id === row.id).ref)
  reply = JSON.stringify([{ op: 'merge', refs, keep: refs[0], reason: 'duplicate' }])
  reason = 'end_turn'
  const preview = await orchestrator.tidyMemories({ dryRun: true })
  assert.equal(preview.accepted.length, 1)
  for (reason of ['refusal', 'max_tokens', 'max_turn_requests', 'shutdown']) {
    const tidy = orchestrator.tidyMemories({})
    if (reason === 'shutdown') { await ready.promise; await runtime.shutdown() }
    const result = await tidy
    assert.equal(result.ok, false, reason)
    assert.equal(result.archivedCount, 0)
    assert.deepEqual(result.accepted, [])
    assert.equal(db.getMemory(rows[1].id).archivedAt, 0)
  }
  await forwarder.drain()
  assert.deepEqual(forwarder.failures, [])
})

for (const executor of [false, true]) for (const restart of [false, true]) {
  test(`${executor ? '执行者' : '总管'}拒答保留可见记录，${restart ? '重启后' : '直接续聊'}实际 prompt 排除被拒请求并保留正常历史`, async t => {
    const { root, defer } = tempDir(t, 'ic-acp-history-')
    const prompts = []
    const refused = '拒答样例A927'
    const adapter = {
      onUpdate(fn) { this.emit = fn },
      async createSession() {},
      async prompt(sessionId, text) {
        prompts.push(text)
        const rejected = text.includes(refused)
        this.emit({ sessionId, type: 'text.delta', text: rejected ? '被拒的部分输出' : '可保留的正常回复' })
        return { stopReason: rejected ? 'refusal' : 'end_turn' }
      },
    }
    const initial = await openCore(root, adapter)
    const { db, orchestrator } = initial.core
    const original = db.createTopic({ title: '新话题 7', isUserNamed: false })
    const topicId = original.id
    if (executor) db.setTopicExecutor(topicId, 'agent-builder')
    const agent = db.getAgent(executor ? 'agent-builder' : 'agent-chief')
    db.saveAgent({ ...agent, systemPrompt: 'ROLE_CONTEXT_RESTORE' })
    db.saveMemory({ scope: 'global', title: '同步样例', content: 'MEMORY_CONTEXT_RESTORE' })
    const meta = executor ? { role: 'executor', agentId: 'agent-builder' } : {}
    db.appendTopicMessage(topicId, { role: 'user', content: '保留的上一轮', meta })
    db.appendTopicMessage(topicId, { role: 'assistant', content: '可保留的正常回复', meta })
    await orchestrator.sendTopicMessage({ topicId, content: refused })
    await initial.forwarder.drain()
    assert.ok(prompts[0].includes(refused))
    const user = db.listTopicMessages(topicId).messages.find(m => m.content === refused)
    assert.equal(user.content, refused)
    assert.equal(user.meta.stopReason, 'refusal')
    const after = db.getTopic(topicId)
    assert.equal(after.title, original.title)
    assert.equal(after.instructionsKey, original.instructionsKey)
    assert.deepEqual(after.knownMemory, original.knownMemory)
    assert.equal(after.activeWorkKey, original.activeWorkKey)
    assert.deepEqual(initial.forwarder.failures, [])
    if (restart) initial.close()
    const next = restart ? await openCore(root, adapter) : initial
    defer(next.close)
    await next.core.orchestrator.sendTopicMessage({ topicId, content: '重启后续聊' })
    await next.forwarder.drain()
    assert.deepEqual(next.forwarder.failures, [])
    assert.equal(prompts.length, 2)
    assert.match(prompts.at(-1), /ROLE_CONTEXT_RESTORE/)
    assert.match(prompts.at(-1), /MEMORY_CONTEXT_RESTORE/)
    assert.match(prompts.at(-1), /重启后续聊/)
    assert.match(prompts.at(-1), /保留的上一轮/)
    assert.match(prompts.at(-1), /可保留的正常回复/)
    assert.doesNotMatch(prompts.at(-1), /拒答样例A927|被拒的部分输出/)
    assert.ok(next.core.db.listTopicMessages(topicId).messages.some(m => m.content === refused))
  })
}

test('排队消息的拒答仅回退自己生成且未被修改的标题', async t => {
  const { root, defer } = tempDir(t, 'ic-acp-queued-title-')
  const { adapter, calls, requests } = await heldPrompts(t, { mockTimers: false })
  const { core, close, forwarder } = await openCore(root, adapter)
  defer(close)
  for (const renamed of [false, true]) {
    const { id } = core.db.createTopic({ title: '新话题 3', isUserNamed: false })
    core.db.updateTopic(id, { queuePaused: true })
    const queued = await core.orchestrator.sendTopicMessage({ topicId: id, content: '初始请求' })
    assert.ok(queued.queued)
    assert.equal(core.db.getTopic(id).title, '初始请求')
    await core.orchestrator.resumeTopicQueue(id)
    await forwarder.drain()
    if (renamed) core.db.updateTopic(id, { title: '用户指定标题', isUserNamed: true })
    requests.get(calls.at(-1).sessionId).resolve({ stopReason: 'refusal' })
    await forwarder.drain()
    assert.equal(core.db.getTopic(id).title, renamed ? '用户指定标题' : '新话题 3')
  }
  assert.deepEqual(forwarder.failures, [])
  await adapter.dispose()
})

test('后续拒答与正常消息同首句或同截断前缀，不回退之前的标题和已接收的上下文', async t => {
  const { root, defer } = tempDir(t, 'ic-acp-title-')
  const prompts = []
  const adapter = {
    onUpdate() {}, async createSession() {},
    async prompt(_id, prompt) {
      prompts.push(prompt)
      return { stopReason: prompt.includes('另一个被拒绝的请求') ? 'refusal' : 'end_turn' }
    },
  }
  const { core, close, forwarder } = await openCore(root, adapter)
  defer(close)
  for (const prefix of ['分析报表。', '分析过去三个季度不同省份所有业务线收入趋势']) {
    const { id } = core.db.createTopic({ title: '新话题' })
    const send = async content => {
      await core.orchestrator.sendTopicMessage({ topicId: id, content })
      await forwarder.drain()
    }
    await send(prefix + '上季度的问题')
    const prior = core.db.getTopic(id)
    assert.notEqual(prior.title, '新话题')
    const chief = core.db.getAgent('agent-chief')
    core.db.saveAgent({ ...chief, systemPrompt: '新规则' + id })
    await send(prefix + '另一个被拒绝的请求')
    assert.equal(core.db.getTopic(id).title, prior.title)
    assert.equal(core.db.getTopic(id).instructionsKey, prior.instructionsKey)
    await send('继续')
    assert.ok(prompts.at(-1).includes('新规则' + id))
    assert.doesNotMatch(prompts.at(-1), /上季度的问题|另一个被拒绝的请求/)
  }
  assert.deepEqual(forwarder.failures, [])
})

test('审查改派未获停止确认时，原审查的在途失败事件仍然结算', async t => {
  const { root, defer } = tempDir(t, 'ic-acp-review-failure-')
  const { adapter, calls, requests, tick } = await heldPrompts(t)
  const { core, close, forwarder, runtime } = await openCore(root, adapter)
  defer(close)
  const { db, orchestrator: o } = core
  const project = db.createProject({ name: 'review', repoPath: root, mode: 'workspace' })
  const { id: todoId } = db.createTodo({ projectId: project.id, title: '拒绝改派', kind: 'research' })
  db.updateTodo(todoId, { phase: 'review' })
  await o.runIndependentReview({ todoId })
  await forwarder.drain()
  const stop = Promise.withResolvers()
  runtime.stop = () => stop.promise
  const change = assert.rejects(o.requestChanges({ todoId }), /停止未确认/)
  requests.get(calls[0].sessionId).resolve({ stopReason: 'max_tokens' })
  await tick(0)
  assert.equal(db.getTodo(todoId).phase, 'reviewing')
  stop.resolve({ ok: false, error: '停止未确认' })
  await change
  await forwarder.drain()
  const { todo } = await core.dispatchRpc('get-todo-detail', { todoId })
  assert.equal(todo.phase, 'failed')
  assert.equal(todo.lastErrorCode, 'acp_max_tokens')
  assert.equal(calls.length, 1)
  assert.deepEqual(forwarder.failures, [])
  await adapter.dispose()
})

for (const rework of [true, false]) {
  test(`${rework ? '要求返工' : '重新审查'}等待原审查的取消应答后才能发新 prompt`, async t => {
    const { root, defer } = tempDir(t, 'ic-acp-review-')
    const { adapter, calls, requests, tick, wire } = await heldPrompts(t, { cleanup: true })
    const { core, close, forwarder, runtime } = await openCore(root, adapter)
    defer(close)
    const dir = join(root, 'project')
    mkdirSync(dir)
    const { project } = await core.dispatchRpc('import-github-project', { mode: 'workspace', repoPath: dir })
    const { db, orchestrator: o } = core
    const { todo } = await o.createTodo({ projectId: project.id, title: '审查改派', kind: 'code' })
    const todoId = todo.id
    db.updateTodo(todoId, { phase: 'review', sessionId: runtime.createSession({ cwd: dir }).id })
    const review = await o.runIndependentReview({ todoId })
    await forwarder.drain()
    const first = calls[0].sessionId
    const changed = rework ? o.requestChanges({ todoId, note: '继续返工' }) : o.runIndependentReview({ todoId })
    await tick(50)
    assert.equal(calls.length, 1)
    assert.deepEqual(wire, [['session/cancel', first]])
    assert.equal(db.getTodo(todoId).reviewSessionId, review.sessionId)
    assert.equal(db.getTodo(todoId).phase, 'reviewing')
    await assert.rejects(o.runIndependentReview({ todoId }), err => err.status === 409)
    requests.get(first).resolve({ stopReason: 'cancelled' })
    await changed
    await forwarder.drain()
    assert.equal(calls.length, 2)
    assert.equal(db.getTodo(todoId).phase, rework ? 'building' : 'reviewing')
    if (!rework) {
      assert.equal(o.isRetiredCardSession(review.sessionId), true)
      assert.deepEqual(wire.slice(1), [['session/cancel', first], ['session/close', first]])
    }
    requests.get(calls[1].sessionId).resolve({ stopReason: 'cancelled' })
    await forwarder.drain()
    assert.deepEqual(forwarder.failures, [])
    await adapter.dispose()
  })
}

test('拒答与截断进入代码卡失败时间线，构建不进门禁，审查不采纳残缺的通过结论', async t => {
  const { root, defer } = tempDir(t, 'ic-acp-card-')
  const dir = join(root, 'project')
  mkdirSync(dir)
  let reason
  const adapter = {
    onUpdate(fn) { this.emit = fn },
    async createSession() {},
    async prompt(sessionId) {
      if (reason !== 'refusal') this.emit({ sessionId, type: 'text.delta', text: 'VERDICT: APPROVED' })
      return { stopReason: reason }
    },
  }
  const { core, close, forwarder } = await openCore(root, adapter)
  defer(close)
  const { db, orchestrator } = core
  const { project } = await core.dispatchRpc('import-github-project', {
    mode: 'workspace', repoPath: dir, testCommand: 'node -e "process.exit(3)"',
  })
  for (reason of ['refusal', 'max_tokens', 'max_turn_requests']) {
    const { todo } = await orchestrator.createTodo({ projectId: project.id, title: reason, kind: 'code' })
    if (reason === 'max_turn_requests') {
      db.updateTodo(todo.id, { phase: 'review' })
      await orchestrator.runIndependentReview({ todoId: todo.id, reviewerAgentId: 'agent-reviewer' })
    } else {
      await orchestrator.startBuild({ todoId: todo.id })
    }
    await forwarder.drain()
    assert.deepEqual(forwarder.failures, [])
    const { todo: detail } = await core.dispatchRpc('get-todo-detail', { todoId: todo.id })
    assert.equal(detail.phase, 'failed', detail.lastError)
    assert.ok(!detail.testGate?.executed)
    const failures = detail.timeline.filter(item => item.kind === 'run.failed')
    assert.equal(failures.length, 1)
    assert.ok(failures[0].event.includes(reason))
    assert.equal(detail.lastErrorCode, 'acp_' + reason)
    if (reason === 'refusal') assert.match(detail.lastError, /拒绝.*不会.*下一轮/)
  }
})
