// Topic faults that need attention, and the topic code in the Chief prompt:
//   ① 'core.topic.auto_compact.failed' (automatic compaction) is a topic fault event: its payload and the kernel log
//      line carry the topic number (topicNumber / topicCode) and the failure code, like the other fault events.
//   ② A topic showing the red fault mark joins the sidebar's needs-a-look filter and count (unread ∪ pending ∪ faulted);
//      a running topic keeps its pulse dot and stays out, like the mark itself.
//   ③ The Chief prompt's 「## 当前话题」 line leads with T-xx; without a number it is unchanged (never undefined / T-00),
//      and the number stays out of the rules key.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import * as L from '../frontend/src/lib/topic-locator.js'
import { createCoreEngine, createOrchestrator } from '../src/core/index.mjs'
import { buildChiefInstructions, computeChiefInstructionsKey } from '../src/core/prompts.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot, tempDir } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const read = rel => readFileSync(join(repo, rel), 'utf8')
const has = (src, re, msg) => assert.ok(re.test(src), msg || `missing ${re}`)
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const settle = async (n = 20) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)) }

// ---------------------------------------------------------------- kernel (① ③)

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

// An in-process kernel with automatic compaction on (as main.mjs does with INFINITE_CODE_AUTO_COMPACT=1). An older
// topic comes first, so the topic under test is T-02.
function kernel(t, { compact = null } = {}) {
  const { root } = tempDir(t, 'ic-topic-fault-')
  const rt = fakeRuntime()
  const events = []
  const warns = []
  const registryItems = {}
  const engine = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime: rt,
    adapters: new Map(compact ? [['hermes', { onUpdate: () => () => {}, compact }]] : []),
    registry: { get: id => registryItems[id] || null, list: () => Object.values(registryItems) },
    defaultHarness: 'hermes-acp',
    emitEvent: (type, payload) => events.push({ type, payload }),
    log: { ...quiet, warn: (msg, meta) => warns.push({ msg, meta }) },
    startupRecovery: false, drainOnStartup: false, autoCompact: true,
  })
  t.after(() => engine.dispose())
  engine.db.createTopic({ title: 'older' })
  const topic = engine.db.createTopic({ title: 'located topic' })
  const harness = engine.db.getAgent(topic.chiefAgentId)?.harness || 'hermes-acp'
  registryItems[harness] = manifest(harness)
  return {
    engine, rt, events, warns, topic,
    send: content => engine.dispatchRpc('send-topic-message', { topicId: topic.id, content }),
    // Finish the latest run with a reply; `used` is the context reading the turn left on the topic.
    async complete({ used } = {}) {
      const run = rt.runs.at(-1)
      if (used !== undefined) {
        const cur = engine.db.getTopic(topic.id)
        engine.db.updateTopic(topic.id, { modelState: { ...(cur.modelState || {}), contextWindow: 200000, contextUsed: used } })
      }
      const s = rt.sessions.get(run.sessionId)
      s.is_running = false
      s.activeRunId = ''
      s.messages.push({ role: 'assistant', content: `reply to ${run.runId}` })
      await engine.handleRuntimeEvent({ type: 'chat.run.completed', data: { session_id: run.sessionId, run_id: run.runId } })
      return run
    },
  }
}

test('① auto_compact.failed is a topic fault event: payload and kernel log carry T-xx and the code; the other auto-compact events are unchanged', async t => {
  const h = kernel(t, { compact: async () => { throw new Error('upstream 500: model overloaded') } })
  assert.equal(h.topic.number, 2)
  await h.send('hi')
  await h.complete({ used: 170000 }) // 85% >= the 80% threshold: compaction runs in the background and fails
  await settle()
  const failed = h.events.filter(e => e.type === 'core.topic.auto_compact.failed')
  assert.equal(failed.length, 1)
  const { payload } = failed[0]
  assert.deepEqual([payload.topicId, payload.topicNumber, payload.topicCode, payload.code], [h.topic.id, 2, 'T-02', 'COMPACT_FAILED'])
  assert.match(payload.error, /upstream 500/)
  const line = h.warns.find(x => x.msg === '[core] topic.auto_compact.failed')
  assert.ok(line, 'kernel log line for the fault event')
  assert.deepEqual([line.meta.topicId, line.meta.topicNumber, line.meta.topicCode, line.meta.sessionId, line.meta.errorCode],
    [h.topic.id, 2, 'T-02', payload.sessionId, 'COMPACT_FAILED'])
  assert.ok(h.warns.some(x => x.msg === '[core] topic auto-compact failed' && x.meta?.code === 'COMPACT_FAILED'), 'the auto-compact warn line is kept')
  const triggered = h.events.find(e => e.type === 'core.topic.auto_compact.triggered')
  assert.ok(triggered, 'triggered')
  assert.equal(triggered.payload.topicCode, undefined, 'only fault events gain the number')
  // A background compaction failure is not a failed turn: lastError only records failed / unstartable / stall-aborted
  // turns, so the topic's fault snapshot is left alone: no red mark and no 「话题运行失败」 toast.
  assert.equal(h.engine.db.getTopic(h.topic.id).lastError, null)
})

test('① only failures change: a successful automatic compaction emits no fault line and its events gain no number', async t => {
  const h = kernel(t, { compact: async () => ({ command: '/compress', stopReason: 'end_turn' }) })
  await h.send('hi')
  await h.complete({ used: 170000 })
  await settle()
  assert.equal(h.events.filter(e => e.type === 'core.topic.auto_compact.failed').length, 0)
  const done = h.events.find(e => e.type === 'core.topic.auto_compact.completed')
  assert.ok(done && done.payload.topicCode === undefined)
  assert.equal(h.warns.filter(x => x.msg.startsWith('[core] topic.')).length, 0, 'no fault line without a fault')
})

test('③ Chief prompt: 「## 当前话题」 leads with T-xx; without a usable number the line is unchanged; the rules key ignores the number', () => {
  const base = { chief: { name: '大总管' }, settings: {}, projects: [], agents: [] }
  const line = topic => buildChiefInstructions({ ...base, topic }).split('\n').find(l => l.startsWith('## 当前话题'))
  assert.equal(line({ id: 'topic-a', title: '标题', number: 7, autopilot: false }), '## 当前话题: T-07 标题 (topic-a) [AUTO 自动唤醒=关]')
  assert.equal(line({ id: 'topic-b', title: 'x', number: 123, autopilot: true }), '## 当前话题: T-123 x (topic-b) [AUTO 自动唤醒=开]')
  for (const number of [undefined, null, 0, -1, 1.5, '', 'abc', NaN]) {
    assert.equal(line({ id: 'topic-a', title: '标题', number, autopilot: false }), '## 当前话题: 标题 (topic-a) [AUTO 自动唤醒=关]', String(number))
  }
  const without = buildChiefInstructions({ ...base, topic: { id: 'topic-a', title: '标题' } })
  assert.doesNotMatch(without, /T-undefined|T-null|T-NaN|T-00|T-0\b/)
  assert.equal(
    computeChiefInstructionsKey({ ...base, topic: { id: 'topic-a', title: '标题', number: 7 } }),
    computeChiefInstructionsKey({ ...base, topic: { id: 'topic-a', title: '标题' } }),
    'numbering never pushes a rules update to every topic',
  )
})

test("③ first turn: the kernel's own topic number reaches the Chief prompt", async t => {
  const h = kernel(t)
  await h.send('hello')
  const prompt = h.rt.runs[0]?.prompt || ''
  const line = prompt.split('\n').find(l => l.startsWith('## 当前话题'))
  const auto = h.engine.db.getTopic(h.topic.id).autopilot ? '开' : '关'
  assert.equal(line, `## 当前话题: T-02 located topic (${h.topic.id}) [AUTO 自动唤醒=${auto}]`)
})

// ---------------------------------------------------------------- sidebar (②)

test('② fold: faulted topics join needs-a-look once; pending / unread ones are not counted twice; running and archived stay out; base untouched', () => {
  const le = { error: 'HTTP 500', errorCode: 'provider_http_500', messageId: 'm', at: 1 }
  const topics = [
    { id: 'plain' },
    { id: 'fault', lastError: le },
    { id: 'pending', waiting: { question: 'q' } },
    { id: 'fault+pending', lastError: le, waiting: { question: 'q' } },
    { id: 'fault+unread', lastError: le },
    { id: 'fault+running', lastError: le, running: true },
    { id: 'fault+archived', lastError: le, archived: true },
    // a kernel without lastError: the trailing failed system message is the fault (the locator's fallback)
    { id: 'legacy', messages: [{ id: 'f', role: 'system', createdAt: 1, meta: { kind: 'run_failed', error: 'boom' } }] },
    null,
  ]
  const unread = new Set(['fault+unread'])
  const attended = tp => unread.has(tp.id) || Boolean(tp.waiting)
  const base = Object.freeze({ unread: 1, waiting: 2, attention: 3 })
  const out = L.foldTopicErrorsIntoAttention(base, topics, { faulted: tp => L.showsTopicErrorMark(tp), attended })
  assert.deepEqual(out, { unread: 1, waiting: 2, attention: 5, error: 4 }, 'fault + legacy are new; fault+pending / fault+unread were counted')
  assert.deepEqual(base, { unread: 1, waiting: 2, attention: 3 })
  // The caller's running state wins over topic.running (the sidebar passes isTopicRunning with the card stats).
  assert.equal(L.foldTopicErrorsIntoAttention({ attention: 0 }, [{ id: 'x', lastError: le }], { faulted: tp => L.showsTopicErrorMark(tp, { running: true }) }).error, 0)
  // Defaults: the red-mark rule on topic.running, nothing attended.
  assert.deepEqual(L.foldTopicErrorsIntoAttention({ unread: 0, waiting: 0, attention: 0 }, topics), { unread: 0, waiting: 0, attention: 4, error: 4 })
  assert.deepEqual(L.foldTopicErrorsIntoAttention(null, null), { error: 0, attention: 0 })
  assert.deepEqual(L.foldTopicErrorsIntoAttention({ unread: 2, waiting: 0, attention: 2 }, [{ id: 'ok' }]), { unread: 2, waiting: 0, attention: 2, error: 0 })
})

test('② wiring: the sidebar filter and count take faulted topics through the red-mark rule, the chip title names them; the fault-mark / unread-dot slot is kept', () => {
  const sb = read('frontend/src/components/Sidebar.jsx')
  has(sb, /import \{ foldTopicErrorsIntoAttention, [^}\n]*\bshowsTopicErrorMark\b[^}\n]*\} from '\.\.\/lib\/topic-locator\.js'/)
  has(sb, /const faultedOf = tp => showsTopicErrorMark\(tp, \{ running: isTopicRunning\(tp, statsByTopic\.get\(tp\.id\)\) \}\)/)
  has(sb, /const attention = foldTopicErrorsIntoAttention\(topicAttentionCounts\(liveTopics, unreadOf\), liveTopics, \{\s*faulted: faultedOf,\s*attended: tp => unreadOf\(tp\) \|\| isTopicWaiting\(tp\),\s*\}\)/)
  has(sb, /\|\| unreadOf\(r\.topic\) \|\| isTopicWaiting\(r\.topic\) \|\| faultedOf\(r\.topic\)\)/)
  has(sb, /translate\(attention\.error > 0 \? 'topicUnread\.filterTitleOnWithErrors' : 'topicUnread\.filterTitleOn', attention\)/)
  has(sb, /translate\(attention\.error > 0 \? 'topicUnread\.filterTitleOffWithErrors' : 'topicUnread\.filterTitleOff', attention\)/)
  has(sb, /\{errMark && <span className="ic-topic-err-mark"/, 'fault mark')
  has(sb, /\{!errMark && unread && <span className="ic-unread-dot"/, 'unread dot after the mark')
  const params = s => (s.match(/\{\w+\}/g) || []).sort()
  for (const [key, want] of [
    ['topicUnread.filterTitleOffWithErrors', ['{attention}', '{error}', '{unread}', '{waiting}']],
    ['topicUnread.filterTitleOnWithErrors', ['{error}', '{unread}', '{waiting}']],
  ]) {
    assert.deepEqual(params(zh[key] || ''), want, `zh ${key}`)
    assert.deepEqual(params(en[key] || ''), want, `en ${key}`)
    assert.doesNotMatch(en[key], /\p{Script=Han}/u, key)
  }
  assert.match(zh['topicUnread.filterTitleOffWithErrors'], /故障 \{error\}/)
})

// ---------------------------------------------------------------- ② real Chromium on an in-process kernel

const binary = findChromium()

renderTest('② real page: faulted topics join the needs-a-look count, filter and chip title; a running fault stays out; clearing a fault takes it out again', {
  skip: !binary && 'Chromium or Chrome not found', timeout: 120000,
}, async signal => {
  const root = makeTempRoot('ic-topic-fault-ui-')
  let web, core, runtime, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    // No engine turn ever runs: faults are written the way the kernel records them, followed by its event.
    const adapter = { onUpdate: () => () => {}, createSession: async ({ sessionId }) => ({ sessionId }), prompt: () => new Promise(() => {}), cancel: async () => {} }
    runtime = createSessionRuntime({ dataDir: root, adapter, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }) })
    core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent: (type, data) => web?.broadcast({ type, data }) })
    web = createStandaloneServer({ core, runtime })
    core.db.updateSettings({ onboardingCompleted: true })
    const make = title => {
      const tp = core.db.createTopic({ title })
      core.db.appendTopicMessage(tp.id, { role: 'user', content: 'Question' })
      core.db.appendTopicMessage(tp.id, { role: 'assistant', content: 'Answer' })
      return tp.id
    }
    const ids = { plain: make('Plain topic'), fault: make('Faulted topic'), pending: make('Pending topic'), both: make('Faulted and pending'), running: make('Running with a fault') }
    const fault = { error: 'HTTP 500 upstream', errorCode: 'provider_http_500', runId: 'run-x', sessionId: 'sess-x', messageId: 'm-x', at: Date.now() }
    for (const id of [ids.fault, ids.both, ids.running]) core.db.setTopicLastError(id, fault)
    for (const id of [ids.pending, ids.both]) core.db.updateTopic(id, { waiting: { question: 'Ship it?', askedAt: Date.now() } })
    core.db.updateTopic(ids.running, { running: true })
    const { port } = await web.listen(0)
    const [debugPort] = await freePorts(1)
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "window.__errors = []; addEventListener('error', e => window.__errors.push(String(e.message || e))); addEventListener('unhandledrejection', e => window.__errors.push(String(e.reason?.message || e.reason)))" })
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })

    const chip = '[data-testid=topic-attention-filter]'
    const rows = () => evaluate("[...document.querySelectorAll('.ic-topic-row')].map(r => r.dataset.testid.slice('topic-row-'.length))")
    const chipState = () => evaluate(`(() => { const b = document.querySelector('${chip}')
      return { count: document.querySelector('[data-testid=topic-attention-count]')?.textContent || '', title: b.title, pressed: b.ariaPressed, disabled: b.disabled } })()`)
    const fill = (key, vars) => String(zh[key] ?? `<missing ${key}>`).replace(/\{(\w+)\}/g, (_, k) => String(vars[k]))
    const touch = id => web.broadcast({ type: 'core.topic.updated', data: { topicId: id } })

    // The open topic is the pending one, so the filtered list is exactly the topics that need a look.
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=light&welcome=0&topic=${ids.pending}` })
    await waitFor(() => evaluate("Boolean(document.querySelector('.ic-sidebar'))"), 'app')
    await evaluate("localStorage.setItem('infinite-code:locale', 'zh'); localStorage.setItem('infinite-code:sidebar-rail', '0'); true")
    await send('Page.reload', {})
    await waitFor(() => evaluate(`document.querySelectorAll('.ic-topic-row').length >= 5 && Boolean(document.querySelector('[data-testid="topic-error-${ids.fault}"]'))`), 'rows and fault marks')
    assert.equal(await evaluate(`Boolean(document.querySelector('[data-testid="topic-running-${ids.running}"]')) && !document.querySelector('[data-testid="topic-error-${ids.running}"]')`), true, 'a running fault keeps its pulse dot')

    // fault + pending + (fault and pending) = 3; the running fault and the plain topic stay out; nothing is unread.
    const first = await chipState()
    assert.deepEqual([first.count, first.pressed, first.disabled], ['3', 'false', false])
    assert.equal(first.title, fill('topicUnread.filterTitleOffWithErrors', { attention: 3, unread: 0, waiting: 2, error: 2 }))
    await evaluate(`document.querySelector('${chip}').click(); true`)
    await waitFor(async () => (await rows()).length === 3, 'filtered rows')
    assert.deepEqual(new Set(await rows()), new Set([ids.fault, ids.pending, ids.both]))
    assert.equal((await chipState()).title, fill('topicUnread.filterTitleOnWithErrors', { unread: 0, waiting: 2, error: 2 }))

    // The kernel clears a fault on the next reply: the topic leaves the filter and the count.
    core.db.clearTopicLastError(ids.fault)
    touch(ids.fault)
    await waitFor(async () => (await rows()).length === 2, 'fault cleared')
    assert.deepEqual(new Set(await rows()), new Set([ids.pending, ids.both]))
    assert.equal((await chipState()).count, '2')
    // The last fault gone: the chip falls back to its original wording.
    core.db.clearTopicLastError(ids.both)
    touch(ids.both)
    await waitFor(async () => (await chipState()).title === fill('topicUnread.filterTitleOn', { unread: 0, waiting: 2 }), 'original chip title')
    assert.deepEqual(await evaluate('window.__errors'), [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await web?.close()
    core?.dispose()
    runtime?.close()
    removeTempRoot(root)
  }
})
