// @tier integration @area topics runtime
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DB_FILENAME } from '../src/core/db.mjs'
import { createOrchestrator } from '../src/core/orchestrator.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { cleanKernelEnv } from './helpers/spawn-env.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const note = 'manual-note-k522\n第二行'
const topicId = 'topic-handoff'
const exits = {
  beforeRun: 76, afterRun: 77, afterDelete: 78, afterHistory: 79,
  committed: 80, executing: 81, settled: 82, executor: 83,
}

function openPair(root, point) {
  let core, update, noteRunId
  const runtime = createSessionRuntime({
    dataDir: root, log: {},
    adapter: {
      onUpdate(fn) { update = fn; return () => {} },
      async createSession({ sessionId }) { return { sessionId } },
      async prompt(sessionId, text) {
        // Count actual adapter calls across process death, independently of runs and cold-start history.
        const { id } = runtime.db.prepare("SELECT id FROM runs WHERE session_id = ? AND status = 'running'").get(sessionId)
        appendFileSync(join(root, 'calls'), id + '\n')
        if (text.includes(note)) {
          noteRunId = id
          if (point === 'executing') process.exit(exits.executing)
        }
        update({ type: 'text.delta', sessionId, text: '回执 ' + id })
        return { stopReason: 'end_turn' }
      },
    },
    emitPluginEvent(type, data) {
      if (point === 'settled' && type === 'chat.run.completed' && data.run_id === noteRunId) {
        process.exit(exits.settled)
      }
      return core.handleRuntimeEvent({ type, data })
    },
  })
  core = createOrchestrator({
    dataDir: root, workspaceDir: root, runtime, log: {},
    emitEvent(type, { message }) {
      if (point === 'committed' && type === 'core.topic.message' && message?.content === note) process.exit(exits.committed)
    },
  })
  return { core, db: core.db, runtime, close() { core.dispose(); runtime.close() } }
}

// Arm only after the first turn has been accepted and the manual note queued. Run the real
// statement before exiting, even when there are more writes left in the same transaction.
function crashAtStatement(db, pattern, point) {
  const prepare = db.prepare.bind(db)
  db.prepare = sql => {
    const stmt = prepare(sql)
    if (pattern.test(sql)) {
      const run = stmt.run.bind(stmt)
      stmt.run = (...args) => {
        if (point === 'afterHistory' && !args.includes(note)) return run(...args)
        if (point === 'beforeRun') process.exit(exits[point])
        assert.equal(run(...args).changes, 1)
        process.exit(exits[point])
      }
    }
    return stmt
  }
}

async function crash(root, point) {
  const { core, db, runtime } = openPair(root, point)
  await core.startupRecovery
  db.createTopic({ id: topicId, title: '队列交接', autopilot: false })
  await core.sendTopicMessage({ topicId, content: 'a' })
  // Admission into a new executor session can precede its binding in the core database.
  if (point === 'executor') db.setTopicExecutor(topicId, 'agent-assistant')
  const pending = await core.sendTopicMessage({ topicId, content: note, meta: { source: 'manual' } })
  assert.equal(pending.queued, true)
  if (['beforeRun', 'afterRun', 'executor'].includes(point)) crashAtStatement(runtime.db, /INSERT INTO runs /, point)
  if (point === 'afterDelete') crashAtStatement(db.db, /DELETE FROM topic_queue WHERE id/, point)
  if (point === 'afterHistory') crashAtStatement(db.db, /INSERT INTO topic_messages /, point)
  if (point === 'executing' || point === 'settled') {
    // Core write fails, but the accepted turn reaches the adapter and may even commit its outbox.
    db.db.exec(`CREATE TEMP TRIGGER reject_history BEFORE INSERT ON topic_messages WHEN NEW.role = 'user'
      BEGIN SELECT RAISE(ABORT, 'injected history failure'); END`)
  }
  await waitUntil(() => !db.getTopic(topicId).running, { label: 'crash at ' + point })
  assert.fail('missed crash at ' + point)
}

const calls = root => readFileSync(join(root, 'calls'), 'utf8').trim().split('\n')
const history = db => db.listTopicMessages(topicId).messages.filter(m => m.role === 'user')
const runs = runtime => runtime.db.prepare('SELECT id, status FROM runs ORDER BY rowid').all()

if (process.argv[2] === '--handoff-child') {
  await crash(process.argv[3], process.argv[4])
} else {
  for (const [point, exit] of Object.entries(exits)) {
    test(`#522 ${point} (exit ${exit}) preserves the instruction without resending an accepted turn`, async t => {
      const { root, defer } = tempDir(t, 'ic-k522-')
      const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--handoff-child', root, point], {
        env: cleanKernelEnv({ HOME: root, INFINITE_CODE_HOME: root }), encoding: 'utf8', timeout: 30_000,
      })
      assert.ifError(child.error)
      assert.equal(child.status, exit, child.stderr)

      // Inspect the durable core state before recovery can repair or mask a non-atomic write.
      const raw = new DatabaseSync(join(root, DB_FILENAME), { readOnly: true })
      const committed = point === 'committed'
      try {
        const queued = raw.prepare('SELECT text FROM topic_queue').all()
        const logged = raw.prepare("SELECT content FROM topic_messages WHERE role = 'user' ORDER BY seq").all()
        assert.deepEqual(queued.map(q => q.text), committed ? [] : [note])
        assert.deepEqual(logged.map(m => m.content), committed ? ['a', note] : ['a'])
      } finally { raw.close() }

      const { core, db, runtime, close } = openPair(root)
      defer(close)
      const report = await core.startupRecovery
      assert.deepEqual(report.errors, [])
      const accepted = point !== 'beforeRun'
      const executed = point === 'executing' || point === 'settled'
      const status = point === 'settled' ? 'completed' : executed ? 'interrupted' : 'abandoned'
      const before = runs(runtime)
      assert.deepEqual(before.map(r => r.status), accepted ? ['completed', status] : ['completed'])
      assert.equal(runtime.reconciledOnBoot.abandoned, Number(accepted && !executed))
      assert.deepEqual(db.listTopicQueue(topicId).map(q => q.text), accepted ? [] : [note])
      assert.deepEqual(history(db).map(m => m.content), accepted ? ['a', note] : ['a'])
      assert.equal(db.getTopic(topicId).running, false)
      assert.equal(calls(root).length, executed ? 2 : 1)

      await core.drainTopicQueue(topicId)
      await waitUntil(() => !db.getTopic(topicId).running)
      await core.drainTopicQueue(topicId)
      const after = runs(runtime)
      assert.equal(after.length, 2)
      const [first, second] = after
      assert.equal(second.status, accepted ? status : 'completed')
      assert.deepEqual(calls(root), executed || !accepted ? [first.id, second.id] : [first.id])
      assert.deepEqual(db.listTopicQueue(topicId), [])
      assert.deepEqual(history(db).map(m => m.content), ['a', note])
      const message = history(db)[1]
      if (point === 'executor') {
        assert.equal(message.meta.agentId, 'agent-assistant')
        assert.equal(message.meta.role, 'executor')
        assert.deepEqual(db.topicHistory(topicId).filter(m => m.role === 'user').map(m => m.content), ['a'])
      } else assert.deepEqual(message.meta, { source: 'manual' })
      assert.equal(runtime.getRun(second.id).meta.messageId, message.id)
      assert.equal(message.runId, second.id)
      const messages = db.listTopicMessages(topicId).messages
      if (point === 'settled') {
        assert.deepEqual(report.outboxReplayed.map(r => r.runId), [second.id])
        assert.ok(db.hasAppliedSettlement(second.id))
        assert.deepEqual(messages.slice(-2).map(m => m.content), [note, '回执 ' + second.id])
      }
      const notices = messages.filter(m => m.meta.kind === 'run_interrupted')
      assert.deepEqual(notices.map(m => m.meta.previousRunId), accepted && status !== 'completed' ? [second.id] : [])
      assert.equal(db.getKv('topic_queue_handoffs'), null)
    })
  }

  test('#522 distinct queued instructions including identical text keep FIFO order and individual receipts', async t => {
    const { root, defer } = tempDir(t, 'ic-k522-')
    const { core, db, runtime, close } = openPair(root)
    defer(close)
    await core.startupRecovery
    db.createTopic({ id: topicId, title: '顺序', autopilot: false })
    const texts = ['a', note, note, 'c']
    for (const [i, content] of texts.entries()) {
      const sent = await core.sendTopicMessage({ topicId, content, meta: { i } })
      assert.equal(sent.queued, i > 0)
    }
    assert.deepEqual(history(db).map(m => m.content), ['a'])
    await waitUntil(() => !db.getTopic(topicId).running && !db.listTopicQueue(topicId).length)
    const messages = history(db)
    assert.deepEqual(messages.map(m => [m.meta.i, m.content]), [...texts.entries()])
    assert.deepEqual(calls(root), runs(runtime).map(r => r.id))
    assert.deepEqual(runs(runtime).map(r => runtime.getRun(r.id).meta.messageId), messages.map(m => m.id))
  })

  test('#522 failed admission preserves the same queued row and a manual resume delivers it once', async t => {
    const { root, defer } = tempDir(t, 'ic-k522-')
    const { core, db, runtime, close } = openPair(root)
    defer(close)
    await core.startupRecovery
    db.createTopic({ id: topicId, title: '启动失败', autopilot: false })
    await core.sendTopicMessage({ topicId, content: 'a' })
    const { queueItem } = await core.sendTopicMessage({ topicId, content: note })
    runtime.db.exec(`CREATE TEMP TRIGGER reject_run BEFORE INSERT ON runs
      BEGIN SELECT RAISE(ABORT, 'injected admission failure'); END`)
    await waitUntil(() => db.getTopic(topicId).queuePaused)
    assert.deepEqual(db.listTopicQueue(topicId), [queueItem])
    assert.deepEqual(history(db).map(m => m.content), ['a'])
    assert.equal(db.getKv('topic_queue_handoffs'), null)
    runtime.db.exec('DROP TRIGGER reject_run')
    await core.resumeTopicQueue(topicId)
    await waitUntil(() => !db.getTopic(topicId).running)
    assert.deepEqual(history(db).map(m => m.content), ['a', note])
    assert.deepEqual(calls(root), runs(runtime).map(r => r.id))
    assert.equal(calls(root).length, 2)
  })

  test('#522 a rolled-back history write cannot cause a second launch on the next live drain', async t => {
    const { root, defer } = tempDir(t, 'ic-k522-')
    const { core, db, runtime, close } = openPair(root)
    defer(close)
    await core.startupRecovery
    db.createTopic({ id: topicId, title: '出队回滚', autopilot: false })
    const item = db.enqueueTopicMessage(topicId, note, { deferredChatLog: true })
    db.db.exec(`CREATE TEMP TRIGGER reject_history BEFORE INSERT ON topic_messages WHEN NEW.role = 'user'
      BEGIN SELECT RAISE(ABORT, 'injected history failure'); END`)
    await assert.rejects(core.drainTopicQueue(topicId), /injected history failure/)
    assert.deepEqual(db.listTopicQueue(topicId), [item])
    db.db.exec('DROP TRIGGER reject_history')
    await waitUntil(() => !db.getTopic(topicId).running && !db.listTopicQueue(topicId).length)
    assert.deepEqual(history(db).map(m => m.content), [note])
    assert.deepEqual(calls(root), [history(db)[0].runId])
    assert.equal(runs(runtime).length, 1)
    assert.equal(db.getKv('topic_queue_handoffs'), null)
  })
}
