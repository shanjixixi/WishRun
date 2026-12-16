// #56: `compact-topic-session` RPC — manual compaction of a Chief topic's engine session through adapter.compact().
// Paths pinned here: success (before/after figures + duration), unsupported (static + engine-reported + no-engine),
// timeout (ACP_TIMEOUT → COMPACT_TIMEOUT, guard released), re-entry (one compaction per session at a time),
// busy topic, missing session, and "no fresh usage → after is unknown, never 0". On the pre-#56 tree the RPC does not
// exist (RPC_NOT_FOUND), so every test here is red there.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createCoreEngine } from '../src/core/index.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function manifest(id, { engine = 'hermes', compaction = true, protocol = 'acp', compactMs = 300000 } = {}) {
  return {
    id,
    name: id,
    version: '0.0.0',
    _meta: { 'infinite-code': { engine, protocol, capabilities: { compaction }, timeouts: { compactMs } } },
  }
}

function fakeAdapter(compactImpl) {
  const listeners = new Set()
  const calls = []
  return {
    calls,
    listeners,
    emit(ev) { for (const fn of listeners) fn(ev) },
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async compact(sessionId, opts) {
      calls.push({ sessionId, opts })
      return compactImpl(sessionId, opts, this)
    },
  }
}

function setup({ adapter = null, noEngine = false, manifestOpts = {}, running = new Set() } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'k56-compact-'))
  const registryItems = {}
  const runtime = {
    getSession: () => ({ agent: manifestOpts.engine || 'hermes' }),
    isRunning: sid => running.has(String(sid)),
  }
  const events = []
  const engine = createCoreEngine({
    dataDir: join(root, 'data'),
    workspaceDir: join(root, 'ws'),
    runtime,
    adapters: noEngine ? null : new Map(adapter ? [[manifestOpts.engine || 'hermes', adapter]] : []),
    registry: { get: id => registryItems[id] || null, list: () => Object.values(registryItems) },
    defaultHarness: 'hermes-acp',
    emitEvent: (type, payload) => events.push({ type, payload }),
    log: quiet,
    startupRecovery: false,
    drainOnStartup: false,
  })
  const topic = engine.db.createTopic({ title: 'k56 压缩' })
  const harness = engine.db.getAgent(topic.chiefAgentId)?.harness || 'hermes-acp'
  registryItems[harness] = manifest(harness, manifestOpts)
  return {
    engine,
    events,
    topic,
    withSession(sessionId = 'sess-k56', modelState = { actualModelId: 'm-200k', contextWindow: 200000, contextUsed: 170000 }) {
      return engine.db.updateTopic(topic.id, { sessionId, modelState })
    },
    close() { engine.dispose(); rmSync(root, { recursive: true, force: true }) },
  }
}

async function rejects(promise, code) {
  try {
    await promise
  } catch (err) {
    assert.equal(err.code, code, `expected ${code}, got ${err.code}: ${err.message}`)
    return err
  }
  assert.fail(`expected ${code}, the call resolved`)
}

test('#56 success: adapter.compact runs once, before/after figures come from the topic modelState + the usage_update of the compaction turn', async () => {
  const adapter = fakeAdapter(async (sid, _opts, self) => {
    self.emit({ sessionId: 'other-session', type: 'usage', usage: { contextUsed: 1, contextSize: 200000 } })
    self.emit({ sessionId: sid, type: 'usage', usage: { contextUsed: 20000, contextSize: 200000 } })
    return { command: '/compress', stopReason: 'end_turn', usage: { inputTokens: 999999 } }
  })
  const h = setup({ adapter })
  try {
    h.withSession()
    const res = await h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id })
    assert.equal(adapter.calls.length, 1)
    assert.equal(adapter.calls[0].sessionId, 'sess-k56')
    assert.equal(res.ok, true)
    assert.equal(res.command, '/compress')
    assert.equal(res.before.contextUsed, 170000)
    assert.equal(res.before.percent, 85)
    assert.equal(res.after.contextUsed, 20000, 'after = usage_update of this session, not prompt inputTokens')
    assert.equal(res.after.percent, 10)
    assert.equal(res.after.reported, true)
    assert.equal(typeof res.durationMs, 'number')
    assert.ok(res.durationMs >= 0)
    assert.equal(res.compactMs, 300000)
    const stored = h.engine.db.getTopic(h.topic.id)
    assert.equal(stored.modelState.contextUsed, 20000)
    assert.equal(stored.modelState.lastCompaction.command, '/compress')
    assert.equal(adapter.listeners.size, 0, 'usage listener is removed after the compaction')
    const snapTopic = res.state.topics.find(t => t.id === h.topic.id)
    assert.equal(snapTopic.modelState.contextAlert.percent, 10)
    const note = h.engine.db.listTopicMessages(h.topic.id, { limit: 10 }).messages.find(m => m.meta?.kind === 'context.compacted')
    assert.ok(note, 'a system note records the compaction')
    assert.match(note.content, /85% → 10%/)
    assert.deepEqual(h.events.filter(e => e.type.startsWith('core.topic.compact')).map(e => e.type),
      ['core.topic.compact.started', 'core.topic.compact.completed'])
  } finally { h.close() }
})

test('#56 success without a fresh usage_update: the stale reading is dropped (unknown), never shown as current or 0', async () => {
  const adapter = fakeAdapter(async () => ({ command: '/compact', stopReason: 'end_turn' }))
  const h = setup({ adapter })
  try {
    h.withSession()
    const res = await h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id })
    assert.equal(res.after.reported, false)
    assert.equal(res.after.contextUsed, null)
    assert.equal(res.after.percent, null)
    assert.equal(res.after.contextWindow, 200000)
    assert.equal(h.engine.db.getTopic(h.topic.id).modelState.contextUsed, undefined)
  } finally { h.close() }
})

test('#56 a reported 0 (usage_update{used:0} heartbeat of some engine routes) is "unknown", before and after', async () => {
  const adapter = fakeAdapter(async (sid, _opts, self) => {
    self.emit({ sessionId: sid, type: 'usage', usage: { contextUsed: 0, contextSize: 1000000 } })
    return { command: '/compress', stopReason: 'end_turn' }
  })
  const h = setup({ adapter })
  try {
    h.withSession('sess-k56', { actualModelId: 'm-1m', contextWindow: 1000000, contextUsed: 0 })
    const res = await h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id })
    assert.equal(res.before.contextUsed, null)
    assert.equal(res.before.percent, null)
    assert.equal(res.after.reported, false)
    assert.equal(res.after.percent, null)
  } finally { h.close() }
})

test('#56 unsupported: manifest compaction=false, engine-reported unsupported, and --no-engine all return COMPACT_UNSUPPORTED', async () => {
  const never = fakeAdapter(async () => { throw new Error('must not be called') })
  const a = setup({ adapter: never, manifestOpts: { compaction: false } })
  try {
    a.withSession()
    const dry = await a.engine.dispatchRpc('compact-topic-session', { topicId: a.topic.id, dryRun: true })
    assert.equal(dry.supported, false)
    assert.match(dry.reason, /compaction=false/)
    const err = await rejects(a.engine.dispatchRpc('compact-topic-session', { topicId: a.topic.id }), 'COMPACT_UNSUPPORTED')
    assert.equal(err.status, 409)
    assert.equal(never.calls.length, 0)
  } finally { a.close() }

  const said = fakeAdapter(async () => ({ command: '', unsupported: true, reason: 'x: session advertised no compact/compress command' }))
  const b = setup({ adapter: said })
  try {
    b.withSession()
    const err = await rejects(b.engine.dispatchRpc('compact-topic-session', { topicId: b.topic.id }), 'COMPACT_UNSUPPORTED')
    assert.match(err.message, /advertised no compact/)
    assert.equal(b.engine.db.getTopic(b.topic.id).modelState.contextUsed, 170000, 'a refused compaction changes nothing')
  } finally { b.close() }

  const c = setup({ noEngine: true })
  try {
    c.withSession()
    const dry = await c.engine.dispatchRpc('compact-topic-session', { topicId: c.topic.id, dryRun: true })
    assert.equal(dry.supported, false)
    await rejects(c.engine.dispatchRpc('compact-topic-session', { topicId: c.topic.id }), 'COMPACT_UNSUPPORTED')
  } finally { c.close() }

  const d = setup({ adapter: never, manifestOpts: { protocol: 'stream-json' } })
  try {
    d.withSession()
    await rejects(d.engine.dispatchRpc('compact-topic-session', { topicId: d.topic.id }), 'COMPACT_UNSUPPORTED')
  } finally { d.close() }
})

test('#116 手动压缩取消或异常结束时不写成功消息，不覆盖旧用量', async () => {
  for (const stopReason of ['cancelled', 'refusal', 'max_tokens', 'max_turn_requests']) {
    const adapter = fakeAdapter(async (sessionId, _opts, self) => {
      self.emit({ sessionId, type: 'usage', usage: { contextUsed: 1234, contextSize: 200000 } })
      return { command: '/compress', stopReason }
    })
    const h = setup({ adapter })
    try {
      const before = h.withSession().modelState
      const err = await rejects(h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id }), 'COMPACT_FAILED')
      assert.equal(err.stopReason, stopReason)
      assert.deepEqual(h.engine.db.getTopic(h.topic.id).modelState, before)
      assert.equal(h.engine.db.listTopicMessages(h.topic.id).total, 0)
      assert.deepEqual(h.events.filter(e => e.type.startsWith('core.topic.compact')).map(e => e.type),
        ['core.topic.compact.started', 'core.topic.compact.failed'])
      assert.equal(h.events.find(e => e.type === 'core.topic.compact.failed').payload.stopReason, stopReason)
      assert.equal(adapter.listeners.size, 0)
    } finally { h.close() }
  }
})

test('#56 timeout: ACP_TIMEOUT from adapter.compact → COMPACT_TIMEOUT (504) naming compactMs; the session guard is released', async () => {
  let mode = 'timeout'
  const adapter = fakeAdapter(async () => {
    if (mode === 'timeout') throw Object.assign(new Error('ACP request session/prompt timed out after 300000ms'), { code: 'ACP_TIMEOUT' })
    return { command: '/compress', stopReason: 'end_turn' }
  })
  const h = setup({ adapter })
  try {
    h.withSession()
    const err = await rejects(h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id }), 'COMPACT_TIMEOUT')
    assert.equal(err.status, 504)
    assert.match(err.message, /compactMs=300000/)
    assert.doesNotMatch(err.message, /进程已被结束|重新拉起会话/)
    assert.equal(h.engine.db.getTopic(h.topic.id).modelState.contextUsed, 170000, 'a failed compaction is not reported as done')
    assert.equal(adapter.listeners.size, 0)
    mode = 'ok'
    const res = await h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id })
    assert.equal(res.ok, true, 'a timed-out compaction does not leave the session locked')

    mode = 'boom'
    adapter.compact = async () => { throw new Error('upstream 500: model overloaded') }
    const failed = await rejects(h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id }), 'COMPACT_FAILED')
    assert.match(failed.message, /model overloaded/)
  } finally { h.close() }
})

test('#56 re-entry: a second compaction of the same session while one is in flight → COMPACT_IN_PROGRESS', async () => {
  let release
  const gate = new Promise(r => { release = r })
  const adapter = fakeAdapter(async () => { await gate; return { command: '/compress', stopReason: 'end_turn' } })
  const h = setup({ adapter })
  try {
    h.withSession()
    const first = h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id })
    await new Promise(r => setImmediate(r))
    const dry = await h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id, dryRun: true })
    assert.equal(dry.compacting, true)
    const err = await rejects(h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id }), 'COMPACT_IN_PROGRESS')
    assert.equal(err.status, 409)
    assert.equal(adapter.calls.length, 1, 'the refused call never reached the engine')
    release()
    assert.equal((await first).ok, true)
    const again = await h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id })
    assert.equal(again.ok, true)
    assert.equal(adapter.calls.length, 2)
  } finally { h.close() }
})

test('#56 guards: a running topic → COMPACT_TOPIC_BUSY; a topic without a session → COMPACT_NO_SESSION; unknown topic → 404', async () => {
  const running = new Set(['sess-k56'])
  const adapter = fakeAdapter(async () => ({ command: '/compress' }))
  const h = setup({ adapter, running })
  try {
    await rejects(h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id }), 'COMPACT_NO_SESSION')
    h.withSession()
    await rejects(h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id }), 'COMPACT_TOPIC_BUSY')
    assert.equal(adapter.calls.length, 0)
    const missing = await rejects(h.engine.dispatchRpc('compact-topic-session', { topicId: 'topic-nope' }), 'RPC_BAD_INPUT')
    assert.equal(missing.status, 404)
    adapter.compact = async () => { throw new Error('ACP session not created: sess-k56') }
    running.clear()
    await rejects(h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id }), 'COMPACT_NO_SESSION')
  } finally { h.close() }
})
