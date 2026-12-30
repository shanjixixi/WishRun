// @tier integration @area runtime
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import {
  createSessionRuntime, CONNECT_EVENTS, PLUGIN_EVENTS, TERMINAL_CONNECT_EVENTS, TERMINAL_PLUGIN_EVENTS,
} from '../src/session-runtime.mjs'
import { createDeferredGate, waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

function setup(t) {
  const { root: dataDir, defer } = tempDir(t, 'ic-k518-runtime-')
  const gate = createDeferredGate()
  const calls = [], frames = [], events = []
  const adapter = {
    onUpdate() { return () => {} },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt(_, text) {
      calls.push(text)
      if (text === 'first') await gate.enter()
      return { stopReason: 'end_turn' }
    },
    async cancel() { gate.release() },
  }
  const rt = createSessionRuntime({
    dataDir, adapter, defaultCwd: dataDir,
    emitPluginEvent(type, data) { if (TERMINAL_PLUGIN_EVENTS.includes(type)) events.push({ type, ...data }) },
  })
  defer(() => assert.equal(rt.close(), true))
  const writer = new DatabaseSync(join(dataDir, 'kernel.sqlite'))
  defer(() => writer.close())
  const { id } = rt.createSession({})
  const handle = rt.connect(id, frame => { if (TERMINAL_CONNECT_EVENTS.includes(frame.event)) frames.push(frame) })
  defer(() => handle.close())
  defer(() => gate.release())
  const rows = () => writer.prepare('SELECT id, status, error, started_at, ended_at FROM runs ORDER BY rowid').all()
  function terminal(runId, status) {
    assert.deepEqual(frames.filter(f => f.run_id === runId).map(f => f.event), [CONNECT_EVENTS[status]])
    assert.deepEqual(events.filter(e => e.run_id === runId).map(e => e.type), [PLUGIN_EVENTS[status]])
  }
  return { rt, id, writer, gate, calls, rows, terminal }
}

test('A08: a writer between admission and startup cannot strand or replay the failed run', async t => {
  const { rt, id, writer, calls, rows, terminal } = setup(t)
  const first = rt.run(id, 'locked', { settlement: { topicId: 'topic-start' } })
  assert.equal(first.status, 'accepted')
  writer.exec('BEGIN IMMEDIATE')
  try {
    await tick() // run() scheduled its pump first. Keep the runtime's real busy timeout.
  } finally { writer.exec('ROLLBACK') }
  assert.equal(rt.isRunning(id), false)
  assert.deepEqual(calls, [])
  const second = rt.run(id, 'second')
  assert.equal(second.status, 'accepted', 'an immediate retry must not queue behind the failed start')
  await tick()
  const [failed] = rows()
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /database is locked/)
  assert.ok(failed.ended_at)
  assert.equal(rt.getOutboxEntry(first.run_id).terminalKind, 'failed')
  assert.equal((await rt.stop(id)).stopped, false)
  const third = await rt.run(id, 'third', { wait: true })
  assert.deepEqual(calls, ['second', 'third'])
  assert.deepEqual(rows().map(r => r.status), ['failed', 'completed', 'completed'])
  terminal(first.run_id, 'failed')
  terminal(second.run_id, 'completed')
  terminal(third.run_id, 'completed')
})

test('A08: an already queued successor drains after unlock without another request or a manual flush', async t => {
  const { rt, id, writer, calls, rows, terminal } = setup(t)
  const first = rt.run(id, 'locked', { wait: true })
  const second = rt.run(id, 'second', { wait: true })
  writer.exec('BEGIN IMMEDIATE')
  try {
    await tick()
    assert.equal(rt.isRunning(id), false)
    assert.equal((await first).status, 'failed')
    assert.deepEqual(calls, [])
  } finally { writer.exec('ROLLBACK') }
  await waitUntil(() => rows()[1].status === 'completed', 'queued successor after failed start')
  assert.deepEqual(rows().map(r => r.status), ['failed', 'completed'])
  assert.deepEqual(calls, ['second'])
  terminal((await first).run_id, 'failed')
  terminal((await second).run_id, 'completed')
})

test('A08: preparing the user message can fail without a partial start or a stuck waiter', async t => {
  const { rt, id, writer, calls, rows, terminal } = setup(t)
  writer.exec(`CREATE TRIGGER reject_message BEFORE INSERT ON messages WHEN NEW.content = 'reject'
    BEGIN SELECT RAISE(ABORT, 'message rejected'); END`)
  const failed = rt.run(id, 'reject', { wait: true })
  const next = rt.run(id, 'next', { wait: true })
  await tick()
  assert.equal(rt.isRunning(id), false)
  assert.equal((await failed).status, 'failed')
  assert.match(rows()[0].error, /message rejected/)
  assert.equal(rows()[0].started_at, null)
  assert.equal((await next).status, 'completed')
  assert.deepEqual(calls, ['next'])
  terminal((await failed).run_id, 'failed')
})

test('A08: stop cannot replace a failed start while its terminal write is also rejected', async t => {
  const { rt, id, writer, calls, rows, terminal } = setup(t)
  writer.exec(`CREATE TRIGGER reject_status BEFORE UPDATE OF status ON runs
    BEGIN SELECT RAISE(ABORT, 'status rejected'); END`)
  const first = rt.run(id, 'rejected')
  await tick()
  writer.exec('DROP TRIGGER reject_status')
  assert.equal(rt.isRunning(id), false)
  assert.equal((await rt.stop(id)).stopped, false)
  assert.equal(rows()[0].status, 'failed')
  assert.match(rows()[0].error, /status rejected/)
  const next = await rt.run(id, 'next', { wait: true })
  assert.deepEqual(calls, ['next'])
  terminal(first.run_id, 'failed')
  terminal(next.run_id, 'completed')
})

test('A09: locked stop fences exactly the old queue even when cancel immediately releases the active prompt', async t => {
  const { rt, id, writer, gate, calls, rows, terminal } = setup(t)
  const first = rt.run(id, 'first', { wait: true })
  await gate.waitEntered()
  const pending = rt.run(id, 'pending', { wait: true, settlement: { todoId: 'todo-pending' } })
  const queued = rt.run(id, 'pending-2', { wait: true })
  writer.exec('BEGIN IMMEDIATE')
  let stopping
  try { stopping = rt.stop(id) } finally { writer.exec('ROLLBACK') }
  const later = rt.run(id, 'later', { wait: true }) // admitted before the cancellation retry
  const receipt = await stopping
  const atReceipt = rows().slice(1, 3).map(r => r.status)
  const results = await Promise.all([first, pending, queued, later])
  assert.deepEqual(calls, ['first', 'later'])
  if (receipt.stopped) assert.deepEqual(atReceipt, ['stopped', 'stopped'])
  else assert.equal(receipt.deferred, true)
  const expected = ['stopped', 'stopped', 'stopped', 'completed']
  assert.deepEqual(results.map(r => r.status), expected)
  assert.deepEqual(rows().map(r => r.status), expected)
  assert.equal(rt.getOutboxEntry(results[1].run_id).terminalKind, 'stopped')
  assert.equal((await rt.stop(id)).stopped, false)
  results.forEach((r, i) => terminal(r.run_id, expected[i]))
})

test('A09: stopping before the first pump reports a deferred write and retries without an active turn', async t => {
  const { rt, id, writer, calls, rows, terminal } = setup(t)
  const pending = rt.run(id, 'pending', { wait: true, settlement: { topicId: 'topic-stop' } })
  const timeout = () => rt.db.prepare('PRAGMA busy_timeout').get().timeout
  const originalTimeout = timeout()
  writer.exec('BEGIN IMMEDIATE')
  let receipt
  try {
    receipt = await rt.stop(id, { stopIntent: true })
    await rt.pump(id)
    assert.equal(rt.isRunning(id), false)
    assert.equal(rows()[0].status, 'queued')
    assert.equal(timeout(), originalTimeout)
  } finally { writer.exec('ROLLBACK') }
  assert.equal(receipt.ok, false)
  assert.equal(receipt.stopped, false)
  assert.equal(receipt.deferred, true)
  const result = await pending
  assert.equal(result.status, 'stopped')
  assert.equal(rows()[0].status, 'stopped')
  assert.deepEqual(calls, [])
  assert.equal(rt.getOutboxEntry(result.run_id).payload.stopIntent, true)
  assert.equal(timeout(), originalTimeout)
  assert.equal((await rt.stop(id)).stopped, false)
  const later = await rt.run(id, 'later', { wait: true })
  assert.equal(rt.getRun(later.run_id).stopIntent, false)
  assert.deepEqual(calls, ['later'])
  terminal(result.run_id, 'stopped')
})

test('ordinary messages run one at a time in FIFO order', async t => {
  const { rt, id, gate, calls, rows, terminal } = setup(t)
  const first = rt.run(id, 'first', { wait: true })
  await gate.waitEntered()
  const second = rt.run(id, 'second', { wait: true })
  const third = rt.run(id, 'third', { wait: true })
  await rt.pump(id)
  assert.deepEqual(calls, ['first'])
  assert.deepEqual(rows().map(r => r.status), ['running', 'queued', 'queued'])
  gate.release()
  const results = await Promise.all([first, second, third])
  assert.deepEqual(calls, ['first', 'second', 'third'])
  assert.equal(rt.isRunning(id), false)
  for (const r of results) terminal(r.run_id, 'completed')
})
