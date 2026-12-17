// Topic numbers and the topic fault snapshot (kernel side): permanent T-xx numbers with an idempotent startup
// migration and a monotonic counter, search by number, topics.last_error_json set on a failed / unstartable /
// stall-aborted turn and cleared by the next reply, and the number on fault events, kernel log lines and webhook bodies.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createCoreEngine, createOrchestrator } from '../src/core/index.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { formatTopicCode, parseTopicNumberQuery, topicLocatorFields } from '../src/shared/topic-code.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

test('topic code: T-01..T-99 two digits, T-100 up as is, nothing for non-positive / missing; number queries parse', () => {
  const cases = [[1, 'T-01'], [7, 'T-07'], [10, 'T-10'], [70, 'T-70'], [99, 'T-99'], [100, 'T-100'], [1234, 'T-1234'],
    [0, ''], [-3, ''], [undefined, ''], [null, ''], [NaN, ''], [1.5, ''], ['', ''], ['abc', '']]
  for (const [n, want] of cases) assert.equal(formatTopicCode(n), want, String(n))
  for (const q of ['T-70', 't-70', 'T70', 't70', '#70', '70', ' 70 ', 'T-070']) assert.equal(parseTopicNumberQuery(q), 70, q)
  for (const q of ['T-', 'T-7a', '70 topic', 'topic-70', '#', '', 'x70', '0', 'T-0']) assert.equal(parseTopicNumberQuery(q), 0, q)
  assert.deepEqual(topicLocatorFields({ number: 3 }), { topicNumber: 3, topicCode: 'T-03' })
  assert.deepEqual(topicLocatorFields(null), { topicNumber: 0, topicCode: '' })
  assert.deepEqual(topicLocatorFields({}), { topicNumber: 0, topicCode: '' })
})

test('topic numbers: an older database is backfilled 1..N by created_at, id (archived included), idempotently; numbers survive archive / rename and are never reused', t => {
  const { root } = tempDir(t, 'ic-topic-number-')
  const dataDir = join(root, 'data')
  let db = openCoreDb({ dataDir })
  const ids = []
  for (const title of ['c', 'a', 'b', 'd', 'e']) ids.push(db.createTopic({ title }).id)
  // created_at: e oldest, then two topics tied at 2000 (ordered by id), then the rest.
  const created = { [ids[4]]: 1000, [ids[0]]: 2000, [ids[1]]: 2000, [ids[2]]: 3000, [ids[3]]: 4000 }
  for (const [id, at] of Object.entries(created)) db.db.prepare('UPDATE topics SET created_at = ? WHERE id = ?').run(at, id)
  db.appendTopicMessage(ids[0], { role: 'user', content: 'hello' })
  db.setTopicArchived(ids[2], true)
  const before = {
    messages: db.db.prepare('SELECT COUNT(*) AS n FROM topic_messages').get().n,
    updated: Object.fromEntries(db.db.prepare('SELECT id, updated_at FROM topics').all().map(r => [r.id, r.updated_at])),
  }
  // Turn it into a database from before topic numbers: no index, no columns, no counter.
  db.db.exec('DROP INDEX IF EXISTS idx_topics_number')
  db.db.exec('ALTER TABLE topics DROP COLUMN number')
  db.db.exec('ALTER TABLE topics DROP COLUMN last_error_json')
  db.db.prepare("DELETE FROM kv_state WHERE key = 'topic_number_counter'").run()
  db.close()

  db = openCoreDb({ dataDir })
  try {
    const tied = [ids[0], ids[1]].sort()
    const expectOrder = [ids[4], tied[0], tied[1], ids[2], ids[3]]
    const byId = Object.fromEntries(db.listTopics({ includeArchived: true }).map(tp => [tp.id, tp.number]))
    assert.deepEqual(expectOrder.map(id => byId[id]), [1, 2, 3, 4, 5], 'created_at ASC, id ASC → 1..N')
    assert.equal(db.getTopic(ids[2]).archived, true)
    assert.equal(db.getTopic(ids[2]).lastError, null)
    assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM topic_messages').get().n, before.messages)
    for (const r of db.db.prepare('SELECT id, updated_at FROM topics').all()) assert.equal(r.updated_at, before.updated[r.id], 'the backfill never touches updated_at')
    assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_topics_number'").get().n, 1)
    assert.equal(db.getKv('topic_number_counter'), 5)
  } finally { db.close() }

  db = openCoreDb({ dataDir }) // idempotent
  try {
    assert.deepEqual(Object.fromEntries(db.listTopics({ includeArchived: true }).map(tp => [tp.id, tp.number])),
      Object.fromEntries([ids[4], ...[ids[0], ids[1]].sort(), ids[2], ids[3]].map((id, i) => [id, i + 1])))
    db.setTopicArchived(ids[2], false)
    db.updateTopic(ids[3], { title: 'renamed' })
    assert.equal(db.getTopic(ids[2]).number, 4)
    assert.equal(db.getTopic(ids[3]).number, 5)
    // Deleting the newest topic never frees its number.
    db.deleteTopic(ids[3])
    const six = db.createTopic({ title: 'six' })
    assert.equal(six.number, 6)
    db.deleteTopic(six.id)
    assert.equal(db.createTopic({ title: 'seven' }).number, 7)
    // A lost counter row is backed up by MAX(number).
    db.deleteKv('topic_number_counter')
    assert.equal(db.createTopic({ title: 'eight' }).number, 8)
    // A failed insert (duplicate id) hands no number out.
    assert.throws(() => db.createTopic({ id: ids[0], title: 'dup' }))
    assert.equal(db.createTopic({ title: 'nine' }).number, 9)
    assert.equal(db.getTopicByNumber(9)?.title, 'nine')
    assert.equal(db.getTopicByNumber(0), null)
    // A row written by another path without a number is numbered at the next start, after the counter.
    db.db.prepare("INSERT INTO topics (id, title, created_at, updated_at) VALUES ('topic-straggler', 'x', 1, 1)").run()
    assert.equal(db.getTopic('topic-straggler').number, 0)
  } finally { db.close() }
  db = openCoreDb({ dataDir })
  try {
    assert.equal(db.getTopic('topic-straggler').number, 10)
    assert.throws(() => db.db.prepare('UPDATE topics SET number = 1 WHERE id = ?').run(ids[2]), /UNIQUE/, 'partial unique index')
  } finally { db.close() }
})

test('search by number: T-70 / t-70 / T70 / #70 / 70 put that topic first (archived, other project included); title search unchanged', t => {
  const { root } = tempDir(t, 'ic-topic-search-')
  const db = openCoreDb({ dataDir: join(root, 'data') })
  try {
    const project = db.createProject({ name: 'p' })
    for (let i = 1; i <= 72; i++) db.createTopic({ title: i === 70 ? 'target topic' : `topic ${i}`, projectId: i === 70 ? '' : project.id })
    const t70 = db.listTopics().find(tp => tp.number === 70)
    assert.equal(t70.title, 'target topic')
    db.setTopicArchived(t70.id, true)
    for (const q of ['T-70', 't-70', 'T70', '#70', '70']) {
      const { topics } = db.searchWorkspace(q, { projectId: project.id })
      assert.equal(topics[0]?.id, t70.id, q)
      assert.equal(topics[0].archived, true)
      assert.equal(topics[0].number, 70)
    }
    const { topics: byTitle } = db.searchWorkspace('70', { projectId: project.id })
    assert.ok(byTitle.slice(1).every(tp => tp.title.includes('70') && tp.id !== t70.id), 'after the exact hit only title matches follow, without a duplicate')
    assert.deepEqual(db.searchWorkspace('T-999').topics, [])
    const plain = db.searchWorkspace('topic 1', { projectId: project.id }).topics
    assert.ok(plain.length > 0 && plain.every(tp => tp.projectId === project.id && tp.title.includes('topic 1')))
    assert.ok(db.searchWorkspace('70', { limit: 1 }).topics.length === 1)
  } finally { db.close() }
})

test('last_error_json: setTopicLastError normalises and mapTopic exposes it; clearTopicLastError empties it; bad JSON reads as null', t => {
  const { root } = tempDir(t, 'ic-topic-fault-')
  const db = openCoreDb({ dataDir: join(root, 'data') })
  try {
    const topic = db.createTopic({ title: 'x' })
    assert.equal(topic.lastError, null)
    const updatedAt = db.getTopic(topic.id).updatedAt
    db.setTopicLastError(topic.id, { error: 'boom\n'.repeat(400), errorCode: 'provider_http_500', runId: 'r1', sessionId: 's1', messageId: 'm1', at: 123, extra: 'dropped' })
    const le = db.getTopic(topic.id).lastError
    assert.equal(le.errorCode, 'provider_http_500')
    assert.ok(le.error.length <= 500)
    assert.deepEqual(Object.keys(le).sort(), ['at', 'error', 'errorCode', 'messageId', 'runId', 'sessionId'])
    assert.deepEqual([le.runId, le.sessionId, le.messageId, le.at], ['r1', 's1', 'm1', 123])
    assert.equal(db.getTopic(topic.id).updatedAt, updatedAt, 'updated_at is left alone')
    assert.equal(db.setTopicLastError(topic.id, { runId: 'only' }), null, 'nothing to record without an error or code')
    assert.equal(db.clearTopicLastError(topic.id), true)
    assert.equal(db.clearTopicLastError(topic.id), false)
    assert.equal(db.getTopic(topic.id).lastError, null)
    db.db.prepare("UPDATE topics SET last_error_json = '{bad' WHERE id = ?").run(topic.id)
    assert.equal(db.getTopic(topic.id).lastError, null)
  } finally { db.close() }
})

function manifest(id) {
  return { id, name: id, version: '0.0.0', _meta: { 'infinite-code': { engine: 'hermes', protocol: 'acp', capabilities: { compaction: true }, timeouts: { compactMs: 300000 } } } }
}

function fakeRuntime() {
  let seq = 0
  const sessions = new Map()
  const runs = []
  return {
    sessions,
    runs,
    createSession({ title, agent, cwd, modelConfig, role }) {
      const id = `sess-${++seq}`
      const s = { id, title, agent, cwd, role, modelConfig, is_running: false, activeRunId: '', messages: [] }
      sessions.set(id, s)
      return s
    },
    getSession(id) { return sessions.get(id) || null },
    hasLiveSession(id) { return sessions.has(id) },
    setSessionModelConfig(id, cfg) { const s = sessions.get(id); if (s) s.modelConfig = cfg },
    isRunning(id) { return Boolean(sessions.get(id)?.is_running) },
    run(id, prompt) {
      const s = sessions.get(id)
      const run_id = `run-${++seq}`
      if (s) { s.is_running = true; s.activeRunId = run_id; s.messages.push({ role: 'user', content: prompt }) }
      runs.push({ sessionId: id, runId: run_id, prompt })
      return { run_id }
    },
    async stop(id) { const s = sessions.get(id); if (s) { s.is_running = false; s.activeRunId = '' } return { ok: true } },
    messages(id) { const list = sessions.get(id)?.messages || []; return { messages: list, total: list.length } },
    remove(id) { sessions.delete(id) },
  }
}

function engineHarness(t, { compact = null } = {}) {
  const { root } = tempDir(t, 'ic-topic-locator-')
  const rt = fakeRuntime()
  const events = []
  const warns = []
  const registryItems = {}
  const adapter = compact ? { onUpdate: () => () => {}, compact } : null
  const engine = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime: rt,
    adapters: new Map(adapter ? [['hermes', adapter]] : []),
    registry: { get: id => registryItems[id] || null, list: () => Object.values(registryItems) },
    defaultHarness: 'hermes-acp',
    emitEvent: (type, payload) => events.push({ type, payload }),
    log: { ...quiet, warn: (msg, meta) => warns.push({ msg, meta }) },
    startupRecovery: false, drainOnStartup: false,
    quotaExhaustionProbe: async () => ({ exhausted: false, detail: '' }),
  })
  t.after(() => engine.dispose())
  // An older topic first, so the one under test is not T-01 by accident.
  engine.db.createTopic({ title: 'older' })
  const topic = engine.db.createTopic({ title: 'located topic' })
  const harness = engine.db.getAgent(topic.chiefAgentId)?.harness || 'hermes-acp'
  registryItems[harness] = manifest(harness)
  const finish = fn => async (...args) => {
    const run = rt.runs.at(-1)
    const s = rt.sessions.get(run.sessionId)
    s.is_running = false
    s.activeRunId = ''
    await fn(run, s, ...args)
    return run
  }
  return {
    engine, rt, events, warns, topic,
    send: content => engine.dispatchRpc('send-topic-message', { topicId: topic.id, content }),
    fail: finish((run, s, error = 'upstream exploded') => engine.handleRuntimeEvent({ type: 'chat.run.failed', data: { session_id: run.sessionId, run_id: run.runId, error } })),
    complete: finish((run, s) => {
      s.messages.push({ role: 'assistant', content: `reply to ${run.runId}` })
      return engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: run.sessionId, run_id: run.runId } })
    }),
  }
}
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)) }

test('run failure: last_error with runId / sessionId / messageId, run_failed meta, event and kernel log carry T-xx; sending keeps it, a reply clears it', async t => {
  const h = engineHarness(t)
  assert.equal(h.topic.number, 2)
  await h.send('first')
  const run = await h.fail('upstream exploded: HTTP 500')
  await settle()
  const topic = h.engine.db.getTopic(h.topic.id)
  assert.ok(topic.lastError, 'lastError recorded')
  assert.equal(topic.lastError.runId, run.runId)
  assert.equal(topic.lastError.sessionId, run.sessionId)
  assert.match(topic.lastError.error, /upstream exploded/)
  const failedMsg = h.engine.db.listTopicMessages(h.topic.id, { limit: 20 }).messages.find(m => m.meta?.kind === 'run_failed')
  assert.equal(topic.lastError.messageId, failedMsg.id)
  assert.equal(topic.lastError.errorCode, failedMsg.meta.errorCode)
  assert.equal(failedMsg.meta.runId, run.runId)
  assert.equal(failedMsg.meta.sessionId, run.sessionId)
  const ev = h.events.find(e => e.type === 'core.topic.run.failed')
  assert.equal(ev.payload.topicCode, 'T-02')
  assert.equal(ev.payload.topicNumber, 2)
  const line = h.warns.find(x => x.msg === '[core] topic.run.failed')
  assert.deepEqual([line?.meta?.topicId, line?.meta?.topicCode, line?.meta?.runId], [h.topic.id, 'T-02', run.runId], 'kernel log carries the topic code')
  const snap = await h.engine.dispatchRpc('get-state', {})
  const row = snap.topics.find(x => x.id === h.topic.id)
  assert.equal(row.number, 2)
  assert.equal(row.lastError.runId, run.runId)
  // Other events are untouched.
  assert.ok(h.events.filter(e => e.type === 'core.topic.message').every(e => e.payload.topicCode === undefined))

  await h.send('again')
  assert.ok(h.engine.db.getTopic(h.topic.id).lastError, 'sending never clears the fault')
  await h.complete()
  await settle()
  assert.equal(h.engine.db.getTopic(h.topic.id).lastError, null, 'a completed reply clears it')
})

test('state snapshot: archived (slim) rows carry number and lastError too', async t => {
  const h = engineHarness(t)
  await h.send('first')
  await h.fail('boom')
  await settle()
  h.engine.db.setTopicArchived(h.topic.id, true)
  const snap = await h.engine.dispatchRpc('get-state', { includeArchivedTopics: true, activeTopicId: '' })
  const row = snap.topics.find(x => x.id === h.topic.id)
  assert.equal(row.messagesWindow, 'none', 'the slim archived row')
  assert.equal(row.number, 2)
  assert.match(row.lastError.error, /boom/)
})

test('compaction failure: event and kernel log carry T-xx', async t => {
  const h = engineHarness(t, { compact: async () => { throw new Error('compact boom') } })
  await h.send('hi')
  await h.complete()
  await settle()
  await assert.rejects(h.engine.dispatchRpc('compact-topic-session', { topicId: h.topic.id }))
  const ev = h.events.find(e => e.type === 'core.topic.compact.failed')
  assert.equal(ev?.payload?.topicCode, 'T-02')
  assert.ok(h.warns.some(x => x.msg === '[core] topic.compact.failed' && x.meta?.topicCode === 'T-02'))
})

test('webhook: a topic event names T-xx in title and body; a card event adds its managing topic', async t => {
  const { createServer } = await import('node:http')
  const hits = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part
    hits.push(JSON.parse(body))
    res.end(JSON.stringify({ code: 0, message: '', data: {} }))
  })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const prev = process.env.INFINITE_CODE_SERVERCHAN_BASE
  process.env.INFINITE_CODE_SERVERCHAN_BASE = 'http://127.0.0.1:' + server.address().port
  const { root, defer } = tempDir(t, 'ic-topic-hook-')
  const core = createOrchestrator({ dataDir: join(root, 'data'), log: quiet, emitEvent: () => {}, notificationSleep: async () => {}, startupRecovery: false, drainOnStartup: false })
  defer(() => {
    core.dispose()
    server.closeAllConnections()
    server.close()
    if (prev === undefined) delete process.env.INFINITE_CODE_SERVERCHAN_BASE
    else process.env.INFINITE_CODE_SERVERCHAN_BASE = prev
  })
  await core.dispatchRpc('save-notifications', { serverchan: { key: 'SCT000000fakekey', enabled: true }, events: { ask_user: true }, minIntervalSec: 0 })
  core.db.createTopic({ title: 'first' })
  const topic = core.db.createTopic({ title: 'needs a decision' })
  await core.askUser({ topicId: topic.id, title: 'Choose' })
  const project = core.db.createProject({ name: 'local' })
  const { todo } = await core.createTodo({ projectId: project.id, title: 'Card', topicId: topic.id })
  await core.askUser({ todoId: todo.id, title: 'Approve?' })
  const end = Date.now() + 10000
  while (hits.length < 2 && Date.now() < end) await new Promise(r => setTimeout(r, 20))
  assert.equal(hits.length, 2)
  assert.equal(hits[0].title, '需你拍板 · T-02 needs a decision')
  assert.match(hits[0].desp, /\*\*话题\*\*：T-02 needs a decision/)
  assert.match(hits[1].title, /^需你拍板 · #\d+ Card$/, 'card events keep the card title')
  assert.match(hits[1].desp, /\*\*话题\*\*：T-02 needs a decision/, 'the managing topic is named with its number')
})

test('queue launch failure: the kept message pauses the queue and is recorded as the topic fault', async t => {
  const h = engineHarness(t)
  await h.send('A')
  assert.equal((await h.send('B')).queued, true)
  const run = h.rt.run
  h.rt.run = () => { throw new Error('engine unavailable') }
  await h.complete()
  await settle()
  h.rt.run = run
  const topic = h.engine.db.getTopic(h.topic.id)
  assert.equal(topic.queuePaused, true)
  assert.equal(topic.lastError?.errorCode, 'queue_launch_failed')
  assert.match(topic.lastError.error, /engine unavailable/)
  const note = h.engine.db.listTopicMessages(h.topic.id, { limit: 20 }).messages.find(m => m.meta?.kind === 'queue_launch_failed')
  assert.equal(topic.lastError.messageId, note.id)
})
