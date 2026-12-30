// @tier unit @area server board topics
// #481 连接层与快照同步的确定性测试：假 EventSource + 可控时钟，直接驱动 api.js / live-stream.js / state-sync.js。
// 1. 半开的死连接（readyState 恒为 OPEN、不再有帧）：页面回来、网络恢复、久无声响时关旧建新，旧连接迟到的回调不起作用。
// 2. 心跳帧只在传输层消费，一次都不派给业务监听器。
// 3. 重试：可见时 400/800/1000 ms，隐藏时低频，回到可见立即重连，连稳后复位。
// 4. 内核换实例只报一次；页面离开的长短决定全量还是增量。
// 5. 全量快照：唤醒时顶替在途请求，先发后到的旧回答不生效。
// 6. 新前端构建：没有未保存输入才刷新，每个构建只刷新一次。哪些算未保存、怎样才算了结，逐项列在 UNSAVED。
// 7. 聊天发送：正文只在页面里的每一段时间（请求在途、丢失后补查、已应答但快照未到）都占住页面，内核有了或草稿还回来才放开。
// 真内核重启与真页面见 test/k481-resume-freshness-render.test.mjs。
import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, test } from 'node:test'
import {
  hasWritesInFlight, openSessionStream, openWorkbenchStream, rpc, subscribeWorkbenchRefresh, workbenchStreamDisconnected,
} from '../frontend/src/lib/api.js'
import { draftAfterReject, readComposerDraft, writeComposerDraft } from '../frontend/src/lib/composer-draft.js'
import {
  CONNECT_TIMEOUT_MS, HIDDEN_RETRY_MS, LONG_OUTAGE_MS, LONG_OUTAGE_RETRY_MS, SILENT_MS, VISIBLE_RETRY_MS, WAKE_CONNECT_MS, WAKE_SILENT_MS,
  createLiveStream, workbenchRetryDelay,
} from '../frontend/src/lib/live-stream.js'
import { acceptSend, addSend, createLocalSend, dropSend, sendHolds, unsettledSends } from '../frontend/src/lib/local-sends.js'
import {
  followWebBuild, hasUnsavedInput, holdPage, keepPlace, takePlace, takeResume, watchEdits,
} from '../frontend/src/lib/page-build.js'
import { STATE_SYNC_RECONCILE_MS, STATE_SYNC_REPEAT_MS, STATE_SYNC_STUCK_MS, createStateSync } from '../frontend/src/lib/state-sync.js'
import { SSE_HEARTBEAT_MS, WB_HEARTBEAT_TYPE } from '../src/shared/stream-heartbeat.mjs'

const MINUTE = 60_000
const flush = async () => { for (let i = 0; i < 6; i += 1) await new Promise(resolve => setImmediate(resolve)) }

class Source {
  static all = []
  static of = url => Source.all.filter(s => s.url === `${url}?hb=data`)
  readyState = 0
  constructor(url) { this.url = url; this.at = Date.now(); Source.all.push(this) }
  close() { this.readyState = 2 }
  open() { this.readyState = 1; this.onopen?.(); return this }
  say(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); return this }
  beat(instanceId = 'kernel-1', webBuild = 'aa') { return this.say({ type: WB_HEARTBEAT_TYPE, at: Date.now(), instanceId, webBuild }) }
  fail() { this.onerror?.() }
}
const last = () => Source.all.at(-1)

const globals = ['window', 'document', 'EventSource', 'fetch']
const saved = {}
const closing = []
let stopped

beforeEach(() => {
  for (const name of globals) saved[name] = Object.getOwnPropertyDescriptor(globalThis, name)
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_800_000_000_000 })
  Source.all = []
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' })
  for (const [name, value] of Object.entries({ window: new EventTarget(), document: doc, EventSource: Source, fetch: async () => { throw new Error('offline') } })) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
  }
  stopped = false
})
afterEach(() => {
  for (const close of closing.splice(0)) close()
  mock.timers.reset()
  for (const name of globals) {
    if (saved[name]) Object.defineProperty(globalThis, name, saved[name])
    else delete globalThis[name]
  }
})

const emit = (target, type) => target.dispatchEvent(new Event(type))
const pass = ms => mock.timers.tick(ms)
/** The device sleeps: the wall clock goes on, no timer runs. */
const sleepFor = ms => mock.timers.setTime(Date.now() + ms)
const hide = () => { document.visibilityState = 'hidden'; emit(document, 'visibilitychange') }
const show = () => { document.visibilityState = 'visible'; emit(document, 'visibilitychange') }

function workbench() {
  const seen = { frames: [], status: [], refresh: [] }
  closing.push(subscribeWorkbenchRefresh(e => seen.refresh.push(e.covered ? `${e.reason}, covered` : e.reason)))
  closing.push(openWorkbenchStream(frame => seen.frames.push(frame), status => seen.status.push(status)))
  return seen
}

const RETURNS = {
  visibilitychange: { go: hide, back: show },
  'pageshow（bfcache）': { go: () => emit(window, 'pagehide'), back: () => emit(window, 'pageshow') },
  focus: { go() {}, back: () => emit(window, 'focus') },
  online: { go: () => emit(window, 'offline'), back: () => emit(window, 'online') },
}
for (const [name, { go, back }] of Object.entries(RETURNS)) {
  test(`#481 半开死连接：${name} 时立即关旧建新，旧连接迟到的回调不影响新连接`, () => {
    const seen = workbench()
    const dead = last().open().beat()
    go()
    sleepFor(3 * MINUTE)
    assert.equal(dead.readyState, 1, 'the browser still calls it open')
    back()
    assert.equal(dead.readyState, 2, 'the dead one is closed')
    assert.equal(Source.all.length, 2, 'and replaced at once, without a timer')
    assert.deepEqual(seen.status, ['connected', 'reconnecting'], 'the page does not claim to be online meanwhile')

    // One return sends several events. The connection that was just opened is left alone.
    emit(window, 'focus')
    show()
    assert.equal(Source.all.length, 2)

    // Neither does the browser say so when it uses an idle connection from before for the new one.
    pass(WAKE_CONNECT_MS)
    assert.equal(Source.all.length, 3)
    pass(WAKE_CONNECT_MS)
    assert.equal(Source.all.length, 3, 'the next one gets the usual time')

    const live = last().open().beat()
    dead.fail()
    dead.say({ type: 'core.todo.updated', data: { todoId: 'late' } })
    pass(5000)
    assert.equal(live.readyState, 1, 'a late error of the old one does not close the new one')
    assert.equal(Source.all.length, 3, 'nor schedule another')
    assert.deepEqual(seen.frames, [])
    assert.deepEqual(seen.status, ['connected', 'reconnecting', 'reconnecting', 'connected'])
    live.say({ type: 'core.todo.updated', data: { todoId: 'x' } })
    assert.equal(seen.frames.length, 1)
  })
}

test('#481 一直可见：有心跳就不动，断了心跳 2.5 个周期后自己重连；连不上也不死等', () => {
  const seen = workbench()
  last().open().beat()
  for (let t = 0; t < 10 * MINUTE; t += SSE_HEARTBEAT_MS) {
    pass(SSE_HEARTBEAT_MS)
    last().beat()
  }
  assert.equal(Source.all.length, 1, 'ten quiet minutes, one connection')
  pass(SILENT_MS - 1)
  assert.equal(Source.all.length, 1)
  pass(1)
  assert.equal(Source.all.length, 2, 'silent for too long')
  assert.equal(seen.status.at(-1), 'reconnecting')
  pass(CONNECT_TIMEOUT_MS)
  assert.equal(Source.all.length, 3, 'an attempt that neither opens nor fails is given up')
  last().open()
  assert.equal(seen.status.at(-1), 'connected')

  // A kernel from before the heartbeat frames says nothing at all: its silence means nothing.
  pass(10 * MINUTE)
  assert.equal(Source.all.length, 3)
})

test('#481 唤醒只取一次全量：紧接着连上的流只需补增量；中间失败过、或与唤醒无关的断线仍取全量', () => {
  const seen = workbench()
  last().open().beat()
  hide()
  sleepFor(3 * MINUTE)
  show()
  assert.deepEqual(seen.refresh, ['wake'], 'asked before the stream is back')
  last().open().beat()
  assert.deepEqual(seen.refresh, ['wake', 'reconnected, covered'])

  hide()
  sleepFor(3 * MINUTE)
  show()
  last().fail()
  pass(400)
  last().open().beat()
  assert.deepEqual(seen.refresh.slice(2), ['wake', 'reconnected'], 'the request of that moment may have failed, too')

  hide()
  sleepFor(3 * MINUTE)
  show()
  pass(WAKE_CONNECT_MS)
  last().open().beat()
  assert.deepEqual(seen.refresh.slice(4), ['wake', 'reconnected'], 'or got no answer, like the stream')

  // Hidden, but heard from all the time: read again when it comes back, although the stream never broke.
  hide()
  for (let i = 0; i < 6; i += 1) { pass(SSE_HEARTBEAT_MS); last().beat() }
  show()
  const n = Source.all.length
  last().beat()
  pass(SILENT_MS)
  assert.equal(Source.all.length, n + 1)
  last().open().beat()
  assert.deepEqual(seen.refresh.slice(6), ['wake', 'reconnected'])
})

test('#481 短暂离开：连接保留，但一个心跳周期内必须有动静；只要增量，不要全量', () => {
  const seen = workbench()
  const first = last().open().beat()
  hide()
  sleepFor(8000)
  show()
  assert.equal(first.readyState, 1)
  assert.deepEqual(seen.refresh, ['glance'])
  pass(WAKE_SILENT_MS - 8000)
  assert.equal(Source.all.length, 2, 'it never proved that it is alive')

  const second = last().open().beat()
  hide()
  sleepFor(8000)
  show()
  pass(10_000)
  second.beat()
  pass(WAKE_SILENT_MS)
  assert.equal(Source.all.length, 2, 'this one did: the usual limit applies again')
})

test('#481 心跳不进业务：100 个心跳帧，监听器收到 0 个，不触发任何快照请求', () => {
  const requests = []
  const sync = createStateSync({ fetchState: async input => { requests.push(input); return {} }, apply() {} })
  closing.push(() => sync.stop())
  let heard = 0
  closing.push(openWorkbenchStream(frame => { heard += 1; sync.noteEvent(frame) }))
  const refresh = []
  closing.push(subscribeWorkbenchRefresh(e => refresh.push(e)))
  last().open()
  for (let i = 0; i < 100; i += 1) {
    last().beat()
    pass(SSE_HEARTBEAT_MS)
  }
  assert.deepEqual([heard, sync.stats.events, requests.length, refresh.length, Source.all.length], [0, 0, 0, 0, 1])
  last().say({ type: 'core.todo.updated', data: {} })
  assert.deepEqual([heard, sync.stats.events], [1, 1], 'a real frame still gets through')
})

test('#481 内核重启：可见时 400 → 800 → 1000 ms 快速重试，连稳后复位', () => {
  const seen = workbench()
  last().open().beat()
  pass(MINUTE / 6)
  const gaps = []
  const failAndWait = () => {
    const from = Date.now()
    const n = Source.all.length
    last().fail()
    while (Source.all.length === n) pass(1)
    gaps.push(last().at - from)
  }
  for (let i = 0; i < 5; i += 1) failAndWait()
  assert.deepEqual(gaps, [400, 800, 1000, 1000, 1000], 'a kernel that answers again is found within a second')
  last().open().beat('kernel-1')
  assert.deepEqual(seen.refresh, ['reconnected'], 'the same kernel: a lost connection, not a restart')
  pass(MINUTE / 6)
  gaps.length = 0
  failAndWait()
  assert.deepEqual(gaps, [400], 'starts over after a connection that lasted')

  last().open().beat('kernel-2')
  last().beat('kernel-2')
  assert.deepEqual(seen.refresh, ['reconnected', 'reconnected', 'restarted'], 'another process is reported once')
  failAndWait()
  assert.deepEqual(gaps, [400, 800], 'a connection that breaks at once does not reset the delay')
  last().open().beat('kernel-1')
})

test('#481 隐藏时低频重试，回到可见立即连；很久连不上就放慢', () => {
  workbench()
  last().open().beat()
  hide()
  pass(10_000)
  last().beat()
  last().fail()
  pass(HIDDEN_RETRY_MS[0] - 1)
  assert.equal(Source.all.length, 1)
  pass(1)
  assert.equal(Source.all.length, 2)
  for (let i = 0; i < 20; i += 1) {
    last().fail()
    pass(HIDDEN_RETRY_MS.at(-1))
  }
  assert.ok(Source.all.length <= 22, 'never faster than the hidden delays')
  last().fail()
  const n = Source.all.length
  show()
  assert.equal(Source.all.length, n + 1, 'no waiting for the pending retry')
  pass(MINUTE)
  assert.ok(Source.all.length - n <= 1 + MINUTE / CONNECT_TIMEOUT_MS, 'the pending retry was cancelled, not doubled')
  assert.deepEqual([0, 1, 9].map(i => workbenchRetryDelay(i)), [VISIBLE_RETRY_MS[0], VISIBLE_RETRY_MS[1], 1000])
  assert.equal(workbenchRetryDelay(500, { downMs: LONG_OUTAGE_MS + 1 }), LONG_OUTAGE_RETRY_MS)
})

test('#481 会话流：假死后唤醒立即重连并报断线，全局流恢复时不等自己的退避', () => {
  workbench()
  const wb = last().open().beat()
  const events = []
  const url = '/api/sessions/s-1/stream'
  let runId = 'r-1'
  closing.push(openSessionStream('s-1', (evt, request) => events.push([evt.event, request?.runId]), { getRunId: () => runId }))
  const dead = last().open().say({ event: 'resumed', isWorking: true }).beat()
  assert.deepEqual(events, [['resumed', 'r-1']], 'its heartbeat is not an event either')
  hide()
  sleepFor(10 * MINUTE)
  runId = 'r-2'
  show()
  assert.equal(dead.readyState, 2)
  assert.equal(Source.of(url).length, 2)
  assert.deepEqual(events.slice(1), [['stream.error', undefined]], 'the run block says that it is catching up')
  Source.of(url)[1].open().say({ event: 'resumed', isWorking: true })
  dead.say({ event: 'run.completed' })
  dead.fail()
  assert.deepEqual(events.slice(2), [['resumed', 'r-2']], 'only the new connection is heard')

  // The kernel goes away for both. The session stream has reached its 8 s delay when the workbench stream is back.
  for (let i = 0; i < 4; i += 1) {
    Source.of(url).at(-1).fail()
    pass([1000, 2000, 4000, 8000][i])
  }
  Source.of(url).at(-1).fail()
  const n = Source.of(url).length
  assert.equal(wb.readyState, 2)
  Source.of('/api/messages').at(-1).open()
  assert.equal(Source.of(url).length, n + 1, 'the kernel is known to be back')
})

test('#481 全部退订后不留连接、定时器和窗口监听', () => {
  workbench()
  last().open().beat()
  last().fail()
  assert.equal(workbenchStreamDisconnected(), true)
  for (const close of closing.splice(0)) close()
  pass(10 * MINUTE)
  hide()
  show()
  emit(window, 'online')
  assert.equal(Source.all.length, 1)
})

// ---- The state snapshot -------------------------------------------------------------------------------------------

function syncing() {
  const calls = []
  const applied = []
  const errors = []
  const sync = createStateSync({
    fetchState: (input, { signal }) => {
      const call = { ...Promise.withResolvers(), input, signal }
      calls.push(call)
      return call.promise
    },
    apply: snap => { applied.push(snap.name); sync.accept(snap) },
    onError: err => errors.push(err.message),
  })
  closing.push(() => sync.stop())
  return { sync, calls, applied, errors, snap: name => ({ name, todos: [], topics: [] }) }
}

test('#481 乱序全量：唤醒时的请求顶替在途请求，先发后到的旧回答不覆盖新快照', async () => {
  const { sync, calls, applied, errors, snap } = syncing()
  const done = []
  sync.requestFull('boot').then(() => done.push('boot'))
  sync.requestFull('wake', { overtaking: true }).then(() => done.push('wake'))
  assert.equal(calls.length, 2, 'it does not queue behind a request that may never be answered')
  assert.deepEqual(calls.map(c => c.signal.aborted), [true, false])
  calls[1].resolve(snap('new'))
  await flush()
  assert.deepEqual(done.sort(), ['boot', 'wake'], 'whoever waited for the old one got the new one')
  calls[0].resolve(snap('old'))
  await flush()
  assert.deepEqual(applied, ['new'])
  assert.equal(sync.base().name, 'new')

  // The other way round, and an overtaken request that fails: neither its answer nor its error counts.
  sync.requestFull('a')
  sync.requestFull('b', { overtaking: true })
  calls[2].reject(new Error('aborted'))
  await flush()
  assert.deepEqual([applied, errors], [['new'], []])
  calls[3].resolve(snap('newer'))
  await flush()
  assert.deepEqual(applied, ['new', 'newer'])
  sync.requestFull('c')
  assert.equal(calls.length, 5, 'and the controller goes on as usual')
  calls[4].resolve(snap('c'))
  await flush()

  // Sent over an idle connection that died with the rest: asked once more, without waiting for an event.
  sync.requestFull('wake', { overtaking: true })
  pass(STATE_SYNC_REPEAT_MS)
  assert.equal(calls.length, 6)
  pass(1)
  assert.equal(calls.length, 7)
  assert.equal(calls[5].signal.aborted, true)
  pass(STATE_SYNC_STUCK_MS * 3)
  assert.equal(calls.length, 7, 'once: a slow network gets the time it needs')
})

test('#481 每条连接的地址都声明 hb=data，重连的也是；已有的查询参数不变', () => {
  workbench()
  closing.push(openSessionStream('chat 1', () => {}, { EventSourceImpl: Source }))
  const stream = createLiveStream({ url: '/api/messages?after=7', EventSourceImpl: Source })
  closing.push(() => stream.close())
  const urls = ['/api/messages?hb=data', '/api/sessions/chat%201/stream?hb=data', '/api/messages?after=7&hb=data']
  assert.deepEqual(Source.all.map(s => s.url), urls)
  for (const source of [...Source.all]) source.fail()
  pass(MINUTE)
  assert.deepEqual([...new Set(Source.all.slice(3).map(s => s.url))].sort(), [...urls].sort())
})

test('#481 普通全量仍然排队；在途请求超过 10 秒没有回答时才顶替', async () => {
  const { sync, calls, applied, snap } = syncing()
  sync.requestFull('first')
  sleepFor(STATE_SYNC_STUCK_MS)
  sync.requestFull('second')
  assert.equal(calls.length, 1, 'slow, but it may still come')
  calls[0].resolve(snap('one'))
  await flush()
  assert.equal(calls.length, 2)
  sleepFor(STATE_SYNC_STUCK_MS + 1)
  sync.requestFull('third')
  assert.equal(calls.length, 3, 'lost on a dead connection')
  calls[2].resolve(snap('three'))
  calls[1].resolve(snap('two'))
  await flush()
  assert.deepEqual(applied, ['one', 'three'])
})

test('#481 请求丢在死连接上且没有后续事件：对账时重新取全量', async () => {
  const { sync, calls, applied, snap } = syncing()
  sync.start()
  sync.requestFull('first')
  pass(STATE_SYNC_RECONCILE_MS)
  assert.equal(calls.length, 2)
  assert.deepEqual([calls[0].signal.aborted, calls[1].input], [true, {}])
  calls[1].resolve(snap('again'))
  await flush()
  assert.deepEqual(applied, ['again'])
})

test('#481 短暂离开后的一次增量；停止后不再请求', async () => {
  const { sync, calls, snap } = syncing()
  sync.accept(snap('held'))
  sync.requestDelta()
  sync.requestDelta()
  pass(180)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].input.delta)
  calls[0].resolve(snap('full'))
  await flush()
  sync.stop()
  sync.requestDelta()
  pass(1000)
  assert.equal(calls.length, 1)
})

// ---- A new frontend build -----------------------------------------------------------------------------------------

const storage = () => {
  const map = new Map()
  return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) }
}

test('#481 新前端构建：同一构建不动；没有未保存输入立即刷新；有就等它清空；同一构建不刷第二次', () => {
  workbench()
  last().open().beat('kernel-1', 'aa')
  const store = storage()
  const log = []
  let unsaved = true
  const follow = () => {
    const stop = followWebBuild({
      build: 'aa', storage: store, unsaved: () => unsaved, resume: () => ({ view: 'agents' }),
      onWait: () => log.push('wait'), reload: () => log.push('reload'),
    })
    closing.push(stop)
    return stop
  }
  const restart = (id, build) => {
    last().fail()
    pass(1000)
    last().open().beat(id, build)
  }
  let stop = follow()
  restart('kernel-2', 'aa')
  pass(MINUTE / 6)
  assert.deepEqual(log, [], 'only the kernel was restarted')

  restart('kernel-3', 'bb')
  pass(MINUTE / 6)
  assert.deepEqual(log, ['wait'], 'said once, and nothing is taken away')
  unsaved = false
  pass(1000)
  assert.deepEqual(log, ['wait', 'reload'])
  assert.equal(takeResume(store).view, 'agents')
  assert.deepEqual(takeResume(store), {}, 'once')

  // Still the old page after the reload (a cache, a proxy): it stays instead of loading for ever.
  stop()
  stop = follow()
  pass(MINUTE / 6)
  assert.deepEqual(log, ['wait', 'reload'])
  restart('kernel-4', 'cc')
  assert.deepEqual(log, ['wait', 'reload', 'reload'], 'the next build gets its own reload, at once')
  sleepFor(2 * MINUTE)
  assert.deepEqual(takeResume(store), {}, 'too old to be where the user left off')

  // A kernel or a page without a build name says nothing about versions.
  restart('kernel-5', '')
  pass(MINUTE / 6)
  assert.equal(log.length, 3)
  stop()
})

test('#481 正在提交的写请求算未完成，读请求不算', async () => {
  const answers = []
  globalThis.fetch = () => new Promise(resolve => answers.push(resolve))
  const reply = { ok: true, status: 200, json: async () => ({ ok: true, result: {} }) }
  const read = rpc('get-state', {})
  assert.equal(hasWritesInFlight(), false)
  const write = rpc('save-memory', {})
  assert.equal(hasWritesInFlight(), true)
  for (const answer of answers) answer(reply)
  await Promise.all([read, write])
  assert.equal(hasWritesInFlight(), false)
  globalThis.fetch = async () => { throw new Error('offline') }
  await assert.rejects(rpc('save-memory', {}))
  assert.equal(hasWritesInFlight(), false)
})

test('#481 草稿各按各的名字占住页面；释放时连同它输入框里留下的文字一起放开，不会一直卡着不换版', t => {
  // As much of a field and its page as page-build looks at.
  class Field {
    isConnected = true
    constructor(place, value) { Object.assign(this, { place, value }) }
    matches() { return true }
    closest(selector) { return selector === this.place ? this : null }
  }
  globalThis.Element = Field
  t.after(() => { delete globalThis.Element })
  let typed
  const doc = { addEventListener: (_, fn) => { typed = target => fn({ target }) }, removeEventListener() {}, querySelector: () => null }
  t.after(watchEdits(doc))
  const unsaved = () => hasUnsavedInput(doc)
  assert.equal(unsaved(), false)

  // The note of a drawer: its field goes away with the tab, the text stays.
  const note = new Field('.note', '未提交备注')
  typed(note)
  holdPage('drawer-note:td-1', true, { settles: '.note' })
  note.isConnected = false
  assert.equal(unsaved(), true)
  assert.equal(unsaved(), true, 'however often it is asked')
  holdPage('drawer-note:td-2', false, { settles: '.note' })
  assert.equal(unsaved(), true, 'another card has nothing to do with it')
  holdPage('drawer-note:td-1', false, { settles: '.note' })
  assert.equal(unsaved(), false)

  // Saved, but the fields are still on the screen with their text (the editor is closing).
  const title = new Field('.editor', '观测手册')
  const other = new Field('.elsewhere', '别处写的')
  typed(title)
  typed(other)
  holdPage('doc-editor:new', true, { settles: '.editor' })
  holdPage('doc-editor:new', false, { settles: '.editor' })
  assert.equal(unsaved(), true, 'what was typed elsewhere is still unsaved')
  other.value = ''
  assert.equal(unsaved(), false, 'the editor left nothing behind')
})

// What holds the page: { what: [there, ends] }. `there(page)` puts it on the page, each of `ends` takes it away again.
// `false` for `ends`: nothing would be lost, the page does not wait at all.
const field = (page, props) => page.type({ text: true, value: '写到一半', ...props })
const clear = el => { el.value = '' }
const close = el => { el.isConnected = false }
const hold = (name, on) => holdPage(name, on, { settles: '.editor' })
const hidden = page => { close(field(page, { editor: true })); hold('draft', true) }
const UNSAVED = {
  '输入框里的文字': [field, { 清空: clear, '提交或关闭表单': close }],
  '只剩空格的输入框': [page => field(page, { value: '  ' }), false],
  '可编辑区域里的文字': [page => field(page, { value: undefined, textContent: '写到一半' }), { 清空: el => { el.textContent = '' } }],
  '弹窗里的勾选': [page => page.type({ dialog: true, value: 'on' }), { '关闭弹窗': close }],
  '弹窗外的勾选（改了就已保存）': [page => page.type({ value: 'on' }), false],
  '正在输入的搜索词': [page => (page.activeElement = field(page, { type: 'search' })), { '离开搜索框': (el, page) => { page.activeElement = null } }],
  '搜过之后留下的搜索词': [page => field(page, { type: 'search' }), false],
  '输入框已收起的草稿': [hidden, { '提交、清空或放弃': () => hold('draft', false) }],
  '输入框还在、草稿也登记了': [page => { const el = field(page, { editor: true }); hold('draft', true); return el }, { '保存后随草稿一起放开': () => hold('draft', false) }],
  '两份收起的草稿': [page => { hidden(page); hold('other', true) }, {
    '两份都了结': () => { hold('draft', false); assert.equal(hasUnsavedInput(), true, 'one of two'); hold('other', false) },
  }],
  '聊天框里的文字': [page => { page.composer.value = '写到一半' }, { '清空或发出': (_, page) => clear(page.composer) }],
  '聊天框上的附件或引用': [page => { page.chip = {} }, { '发出或移除': (_, page) => { page.chip = null } }],
  '在途的写请求': [page => { globalThis.fetch = () => new Promise(resolve => { page.answer = resolve }); page.sent = rpc('save-memory', {}) }, {
    '应答到达': async (_, page) => { page.answer({ ok: true, status: 200, json: async () => ({ ok: true, result: {} }) }); await page.sent },
  }],
}
for (const [what, [there, ends]] of Object.entries(UNSAVED)) {
  for (const [end, finish] of Object.entries(ends || { '不用等': null })) {
    test(`#481 换版前逐秒查看：${what}，${end}`, async t => {
      class Field {
        isConnected = true
        constructor(props) { Object.assign(this, props) }
        matches() { return Boolean(this.text) }
        closest(selector) { return (selector === '.editor' ? this.editor : selector.includes('role="dialog"') && this.dialog) ? this : null }
      }
      globalThis.Element = Field
      t.after(() => { delete globalThis.Element })
      const composer = { value: '' }
      let note
      const page = Object.assign(document, {
        composer, activeElement: null, chip: null,
        querySelector: selector => (selector.includes('chat-composer-input') ? composer : page.chip),
        addEventListener: (_, fn) => { note = fn }, removeEventListener() {},
        type(props) { const target = new Field(props); note({ target }); return target },
      })
      workbench()
      last().open().beat('kernel-1', 'aa')
      t.after(watchEdits())
      const log = []
      closing.push(followWebBuild({ build: 'aa', storage: storage(), onWait: () => log.push('wait'), reload: () => log.push('reload') }))
      const draft = there(page)
      last().beat('kernel-2', 'bb')
      if (finish) {
        for (let look = 0; look < 5; look += 1) {
          pass(1000)
          assert.deepEqual(log, ['wait'], `look ${look + 1}`)
        }
        await finish(draft, page)
        assert.deepEqual(log, ['wait'], 'not before the next look')
        pass(1000)
      }
      assert.deepEqual(log, finish ? ['wait', 'reload'] : ['reload'])
      pass(10_000)
      assert.equal(log.filter(entry => entry === 'reload').length, 1, 'once')
      if (draft) close(draft)
      assert.equal(hasUnsavedInput(), false, 'nothing is left for the next one')
    })
  }
}

/** A tab with one composer, its stored draft and the list useLocalSends keeps, open on topic A, before a new build. */
function chatTab() {
  const store = storage()
  const shown = { value: '' }
  const doc = { querySelector: s => (s.includes('chat-composer-input') ? shown : null) }
  const hold = sendHolds()
  let sends = []
  const tab = {
    open: 'A', reloads: 0, waits: 0, store,
    composer: shown,
    unsaved: () => hasUnsavedInput(doc),
    update(change) { sends = change(sends); hold(sends, tab.open) },
    show(topicId) { tab.open = topicId; hold(sends, topicId) },
    snapshot(topics, at) { tab.update(list => unsettledSends(list, topics, at)) },
    /** Send is pressed: the echo is there, the composer and its stored draft are empty, the request leaves. */
    press(id, text, topicId = tab.open) {
      writeComposerDraft(topicId, { text }, store)
      tab.update(list => addSend(list, createLocalSend({ id, topicId, content: text, at: 100, createdAt: 1 })))
      shown.value = ''
      writeComposerDraft(topicId, { text: '' }, store)
      return rpc('send-topic-message', { topicId, content: text, meta: { clientSendId: id } })
    },
    accept(id, at = 200) { tab.update(list => acceptSend(list, id, { at })) },
    /** Not delivered: the text goes back into the draft, then the echo goes. */
    refuse(id, text, topicId = 'A') {
      const draft = draftAfterReject(readComposerDraft(topicId, store), { text, cards: [], attachments: [] })
      writeComposerDraft(topicId, draft, store)
      if (tab.open === topicId) shown.value = draft.text
      tab.update(list => dropSend(list, id))
    },
    draft: (topicId = 'A') => readComposerDraft(topicId, store).text,
  }
  workbench()
  last().open().beat('kernel-1', 'aa')
  closing.push(followWebBuild({ build: 'aa', storage: store, unsaved: tab.unsaved, onWait: () => { tab.waits += 1 }, reload: () => { tab.reloads += 1 } }))
  closing.push(() => { sends = []; hold([], '') })
  return tab
}
const newBuild = () => { last().beat('kernel-2', 'bb'); pass(10_000) }
const A = (rows = []) => [{ id: 'A', messagesWindow: 'tail', messages: rows.map(id => ({ id: `kernel-${id}`, meta: { clientSendId: id } })), queue: [] }]

const ENDS = {
  '内核其实已收到：放开并换版': [A(['s1']), (tab, topics) => {
    assert.deepEqual(unsettledSends([createLocalSend({ id: 's1', topicId: 'A', at: 0 })], topics), [])
    tab.accept('s1')
    tab.snapshot(topics)
    assert.equal(tab.unsaved(), false)
    pass(1000)
    assert.equal(tab.reloads, 1)
    assert.equal(tab.draft(), '', 'nothing to send twice')
  }],
  '没有送达：正文先回到草稿再放开，之后换版也不丢': [A(), tab => {
    tab.refuse('s1', '只在页面里的一句')
    assert.equal(tab.composer.value, '只在页面里的一句')
    pass(10_000)
    assert.equal(tab.reloads, 0, 'it is in the composer')
    tab.composer.value = '' // another view: the composer is gone, its draft is stored
    pass(1000)
    assert.equal(tab.reloads, 1)
    assert.equal(tab.draft(), '只在页面里的一句')
  }],
}
for (const [end, [topics, finish]] of Object.entries(ENDS)) {
  test(`#481 发送请求丢失、补查挂起时收到新构建：不刷新；${end}`, async () => {
    const tab = chatTab()
    let answer
    globalThis.fetch = url => (url.endsWith('/get-state') ? new Promise(resolve => { answer = resolve }) : Promise.reject(new TypeError('Failed to fetch')))
    const lost = await tab.press('s1', '只在页面里的一句').catch(err => err)
    assert.equal(lost.status, undefined, 'the answer got lost, that is not a refusal')
    const check = rpc('get-state', { activeTopicId: 'A' })
    assert.deepEqual([hasWritesInFlight(), tab.composer.value, tab.draft()], [false, '', ''], 'nothing else knows of the text')
    assert.equal(tab.unsaved(), true)
    newBuild()
    assert.deepEqual([tab.reloads, tab.waits], [0, 1])

    answer({ ok: true, status: 200, json: async () => ({ ok: true, result: { topics } }) })
    finish(tab, (await check).topics)
  })
}

test('#481 已应答但快照还没有这条消息：同样不刷新；快照带回来才换版', async () => {
  const tab = chatTab()
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, result: {} }) })
  await tab.press('s1', '等快照的一句')
  tab.accept('s1')
  tab.snapshot(A())
  assert.deepEqual([hasWritesInFlight(), tab.unsaved()], [false, true])
  newBuild()
  assert.equal(tab.reloads, 0)
  tab.snapshot(A(['s1']))
  pass(1000)
  assert.equal(tab.reloads, 1)
})

test('#481 发送的占位按条、按实例释放：别的话题里已存进内核的不会一直卡住换版，还没下落的仍然占住', () => {
  const tab = chatTab()
  globalThis.fetch = () => new Promise(() => {})
  const sent = (id, topicId) => { tab.update(list => addSend(list, createLocalSend({ id, topicId, content: id, at: 100, createdAt: 1 }))) }
  sent('s1', 'A')
  sent('s2', 'A')
  tab.accept('s1')
  tab.show('B')
  assert.equal(tab.unsaved(), true, 's2 may still come back')
  tab.show('A')
  tab.accept('s2')
  assert.equal(tab.unsaved(), true, 'open: waits for the snapshot')
  tab.show('B')
  assert.equal(tab.unsaved(), false, 'stored, and nobody asks for that topic any more')

  // The view is opened a second time while a request of the first one is still out.
  const first = sendHolds()
  const second = sendHolds()
  const send = (id, extra) => ({ ...createLocalSend({ id, topicId: 'A', at: 100 }), ...extra })
  first([send('old')], '')
  second([send('new')], 'A')
  second([], 'A')
  assert.equal(tab.unsaved(), true, 'the second instance lets go of its own only')
  first([send('old', { acceptedAt: 300 })], '')
  assert.equal(tab.unsaved(), false)
})

test('#481 换版时各视图留下自己的位置：下一页各取一次，过期、已离开的视图都不作数', () => {
  const store = storage()
  const reload = () => {
    workbench()
    last().open().beat('kernel-1', 'bb')
    followWebBuild({ build: 'aa', storage: store, unsaved: () => false, resume: () => ({ view: 'workbench' }), reload() {} })()
    store.removeItem('infinite-code:reloaded-for-build')
  }
  let tab = 'overview'
  closing.push(keepPlace('drawer', () => ({ tab })), keepPlace('chat', () => null))
  keepPlace('closed', () => 'gone')()
  tab = 'run'
  reload()
  assert.equal(takePlace('drawer'), null, 'nothing before the next page has asked where the user was')
  assert.equal(takeResume(store).view, 'workbench')
  assert.deepEqual(takePlace('drawer'), { tab: 'run' })
  assert.deepEqual(['drawer', 'chat', 'closed'].map(takePlace), [null, null, null])

  reload()
  takeResume(store)
  sleepFor(2 * MINUTE)
  assert.equal(takePlace('drawer'), null, 'the view was opened long after')
})
