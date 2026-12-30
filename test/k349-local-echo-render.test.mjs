// @tier render @area topics board
// #349 Real render of a message on its way: on screen before the kernel answers, one copy whatever happens to the
// answer, given back when refused, confirmed without a full snapshot unless both event streams are silent, and no
// board card rendered for it. Order is asserted, never milliseconds: requests are held at a gate.
// #481 The same lost requests while the kernel comes back with another frontend: the page does not load it over a message
// that is nowhere but in this tab.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { join } from 'node:path'
import { storeAttachment } from '../src/attachments.mjs'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { COMPOSER_DRAFT_STORAGE_KEY, writeComposerDraft } from '../frontend/src/lib/composer-draft.js'
import { renderSteps } from './helpers/render-steps.mjs'
import { buildCountedFrontend } from './helpers/counted-frontend.mjs'
import { createDeferredGate, settleFrames, waitUntil } from './helpers/deterministic.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const options = { skip: !binary && '未找到 Chromium 或 Chrome', timeout: 90_000 }
const q = JSON.stringify
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')

const COUNT_CARDS = { 'KanbanBoard.jsx': { component: 'TodoCard', code: 'globalThis.cardRenders = (globalThis.cardRenders || 0) + 1' } }

const PAGE = `
  localStorage.setItem('infinite-code:locale', 'zh')
  window.pageErrors = []
  addEventListener('error', e => pageErrors.push(String(e.message)))
  addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason?.message || e.reason)))
  // While muted, both event streams stay open and deliver nothing.
  window.EventSource = class extends EventSource {
    constructor(url) {
      super(url)
      if (url.startsWith('/api/messages')) window.globalStream = this
    }
    set onmessage(fn) { super.onmessage = evt => { if (!window.muted) fn(evt) } }
  }
  // 'request': the send never leaves. 'answer': the kernel takes it, its answer is lost.
  const realFetch = window.fetch
  window.fetch = async (url, init) => {
    if (window.sessionDown && String(url).includes('/api/sessions/')) throw new TypeError('Failed to fetch')
    const losing = String(url).endsWith('/send-topic-message') && window.lose
    if (losing === 'request') throw new TypeError('Failed to fetch')
    const res = await realFetch(url, init)
    if (losing === 'answer') throw new TypeError('Failed to fetch')
    return res
  }
  // The wait for a confirmation is the only timer of this length in the app.
  window.confirmTimers = new Set()
  const { setTimeout: set, clearTimeout: clear } = window
  window.setTimeout = (fn, ms, ...args) => {
    const id = set(() => { confirmTimers.delete(id); fn(...args) }, ms)
    if (ms > 1000 && ms <= 1500) confirmTimers.add(id)
    return id
  }
  window.clearTimeout = id => { confirmTimers.delete(id); clear(id) }
  window.byId = id => document.querySelector('[data-testid="' + id + '"]')
  window.input = () => byId('chat-composer-input')
  const having = (selector, text) => [...document.querySelectorAll(selector)].filter(el => el.innerText.includes(text))
  window.bubbles = text => having('.ic-msg.user', text)
  window.queued = text => having('.ic-queue-item', text)
  // The reply is on screen and the question asked after it stands below.
  window.below = (reply, question) => {
    const answer = having('.ic-msg.assistant', reply)[0]
    return Boolean(answer && bubbles(question)[0]?.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_PRECEDING)
  }
  window.pending = () => document.querySelectorAll('[data-sending]').length
  window.toasts = () => document.querySelector('.ic-toasts')?.innerText || ''
  // Every commit from now on: the most copies of a text ever on screen, and whether it was ever gone again.
  // "landed" is how far the conversation was from its end in the commit that first drew the text.
  window.watch = text => {
    window.watched?.disconnect()
    window.copies = { most: 0, gone: 0 }
    window.landed = null
    window.watched = new MutationObserver(() => {
      const n = bubbles(text).length + queued(text).length
      if (!n && copies.most) copies.gone += 1
      copies.most = Math.max(copies.most, n)
      const el = byId('chat-messages')
      if (n && landed === null) landed = el.scrollHeight - el.scrollTop - el.clientHeight
    })
    watched.observe(document.body, { childList: true, subtree: true, characterData: true })
  }
`

// Each case launches Chromium inside withWorkbench, so each one is registered through renderTest (render lock).
function workbenchTest(title, setup, body) {
  renderTest(title, options, (signal, t) => withWorkbench(signal, t, setup, body))
}

/**
 * #481 The line between the page and the kernel. `line.lose`: a send does not arrive ('request'), or the kernel takes it
 * and its answer gets lost ('answer'). `line.hold()` keeps every snapshot waiting until the function it returns is called.
 */
async function lossyLine(port) {
  const waiting = new Set()
  let held = null
  const line = {
    lose: '',
    get waiting() { return waiting.size },
    hold() {
      const gate = held = Promise.withResolvers()
      return () => { gate.resolve(); if (held === gate) held = null }
    },
  }
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const losing = req.url.endsWith('/send-topic-message') && line.lose
    if (losing === 'request') return req.socket.destroy()
    if (req.url.endsWith('/get-state') && held) {
      waiting.add(req)
      await held.promise
      waiting.delete(req)
    }
    const onward = request({ port, host: '127.0.0.1', method: req.method, path: req.url, headers: { ...req.headers, connection: 'close' } }, answer => {
      if (losing) { answer.resume(); return req.socket.destroy() }
      // One connection per request: the browser sends nothing again by itself.
      res.writeHead(answer.statusCode, { ...answer.headers, connection: 'close' })
      res.flushHeaders()
      answer.on('error', () => res.destroy())
      answer.pipe(res)
    })
    onward.on('error', () => res.destroy())
    res.on('close', () => onward.destroy())
    onward.end(Buffer.concat(chunks))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return Object.assign(line, {
    port: server.address().port,
    close() {
      held?.resolve()
      server.closeAllConnections()
      return new Promise(resolve => server.close(resolve))
    },
  })
}

async function withWorkbench(signal, t, { seed, storage = () => ({}), lossy = false }, body) {
  const root = makeTempRoot('ic-k349-')
  let web, browser, page, line
  const { mark: step, failure } = renderSteps()
  const turns = []
  const handlers = new Set()
  const runtime = createSessionRuntime({
    dataDir: root, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
    adapter: {
      onUpdate(fn) { handlers.add(fn); return () => handlers.delete(fn) },
      async createSession({ sessionId }) { return { sessionId } },
      prompt() { const turn = Promise.withResolvers(); turns.push(turn); return turn.promise },
      async cancel() { turns.at(-1)?.resolve({ stopReason: 'cancelled' }) },
    },
  })
  const core = createOrchestrator({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
  // Sends wait at `gate` before the kernel sees them, and are refused with `refuse`; snapshots wait at `stateGate`.
  // `asked` keeps the order of sends and full snapshots.
  const net = { gate: null, stateGate: null, refuse: '', asked: [] }
  const dispatch = core.dispatchRpc
  core.dispatchRpc = async (name, input, opts) => {
    if (name === 'send-topic-message') {
      net.asked.push('send')
      if (net.gate) await net.gate.enter()
      if (net.refuse) throw Object.assign(new Error(net.refuse), { status: 409, code: 'CONFLICT' })
    }
    if (name === 'get-state' && net.stateGate) await net.stateGate.enter()
    const res = await dispatch(name, input, opts)
    if (name === 'send-topic-message' && net.answerGate) await net.answerGate.enter()
    if (name === 'get-state' && !res?.delta) net.asked.push('full')
    return res
  }
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })
    const seeded = seed(core.db, root)
    const dist = join(root, 'dist')
    await buildCountedFrontend(dist, COUNT_CARDS)
    web = createStandaloneServer({ core, runtime, webDistDir: dist })
    const { port } = await web.listen(0)
    if (lossy) line = await lossyLine(port)
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { evaluate, send } = page
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 })
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: `${PAGE}\nfor (const [k, v] of Object.entries(${q(storage(seeded))})) localStorage.setItem(k, v)`,
    })
    const wait = (expr, what = expr) => waitFor(() => evaluate(expr), what)
    const fulls = () => net.asked.filter(x => x === 'full').length
    // Opening a page or a topic asks for full snapshots of its own. Count only after they are through.
    const quiet = async () => {
      let last = -1
      let since = 0
      await waitUntil(() => {
        if (fulls() !== last) { last = fulls(); since = performance.now(); return false }
        return performance.now() - since >= 400
      }, { label: 'full snapshots settled' })
      net.asked.length = 0
    }
    const ui = {
      step, wait, quiet, fulls, evaluate,
      async open(topicId) {
        await send('Page.navigate', { url: `http://127.0.0.1:${line?.port || port}/?theme=light&welcome=0&topic=${topicId}` })
        await wait("!!document.querySelector('[data-ic-ready=true]') && !!input()", 'workbench ready')
        await quiet()
      },
      async type(text) {
        await evaluate('input().focus()')
        for (const ch of text) await send('Input.insertText', { text: ch })
      },
      async pressEnter() {
        for (const type of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
      },
      async prepareSend(text) {
        await ui.type(text)
        await wait(`input().value.endsWith(${q(text)})`)
        await evaluate(`watch(${q(text)})`)
      },
      async say(text) {
        await ui.prepareSend(text)
        await ui.pressEnter()
      },
      async switchTo(topic) {
        await evaluate(`byId('topic-row-${topic.id}').click()`)
        await wait(`byId('chat-header').innerText.includes(${q(topic.title)})`)
      },
      settled: () => wait('pending() === 0', 'the kernel shows the message'),
      stream(topicId, text) {
        for (const fn of handlers) fn({ sessionId: core.db.getTopic(topicId).sessionId, type: 'text.delta', text })
      },
      async endTurn(topicId) {
        const { length } = turns
        turns.at(-1).resolve({ stopReason: 'end_turn' })
        await waitFor(() => turns.length > length || !core.db.getTopic(topicId).running, 'turn over')
      },
      /** #481 The kernel's server comes back on the same port with this frontend. The page has heard of it afterwards. */
      async newBuild(build) {
        await evaluate('window.samePage = true')
        const index = join(dist, 'index.html')
        const html = readFileSync(index, 'utf8').replace(/(name="infinite-code:web-build" content=")[0-9a-f]+/, `$1${build}`)
        assert.match(html, new RegExp(`content="${build}"`))
        writeFileSync(index, html)
        const closing = web.close()
        web.server.closeAllConnections()
        await closing
        web = createStandaloneServer({ core, runtime, webDistDir: dist })
        await web.listen(port)
        await wait("window.samePage === undefined || toasts().includes('有未发送或未保存的内容。发送、保存或清空后，页面会自动刷新。')", 'the page has heard of the new frontend')
      },
      /** Longer than the page takes to look again at what is unsaved. */
      async stays(what) {
        await evaluate('new Promise(resolve => setTimeout(resolve, 1300))').catch(() => {})
        assert.equal(await evaluate('window.samePage'), true, what)
      },
      loads: build => wait(`window.samePage === undefined && !!document.querySelector('[data-ic-ready=true]')
        && document.querySelector('meta[name="infinite-code:web-build"]').content === ${q(build)}`, `the page loaded ${build}`),
    }
    step('打开话题·等待初始快照')
    await body({ t, ui, net, line, core, turns, ...seeded })
    assert.deepEqual(await evaluate('pageErrors'), [])
  } catch (err) {
    throw await failure(err, async () => ({
      turns: turns.length, requests: net.asked.slice(-6), waiting: line?.waiting,
      page: await page?.evaluate(`({
        pending: pending(), copies: window.copies, timers: confirmTimers.size,
        draftLength: input()?.value.length, live: !!byId('live-run-block'), errors: pageErrors,
        queue: document.querySelectorAll('.ic-queue-item').length, landed: window.landed,
        samePage: window.samePage, stream: window.globalStream?.readyState,
      })`),
    }))
  } finally {
    net.gate?.release()
    net.answerGate?.release()
    net.stateGate?.release()
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await line?.close()
    await web?.close()
    core.dispose()
    runtime.close()
    removeTempRoot(root)
  }
}

function seedBoard(db) {
  const project = db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
  const topic = db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
  const other = db.createTopic({ projectId: project.id, title: '潮汐表', autopilot: false })
  db.appendTopicMessage(topic.id, { role: 'user', content: '先导入观测点' })
  db.appendTopicMessage(topic.id, { role: 'assistant', content: '已经导入。' })
  // No running card: its clock renders it every second.
  const cards = ['导入观测点', '校对图例', '绘制等高线', '确认坐标系']
    .map(title => db.createTodo({ projectId: project.id, topicId: topic.id, title, kind: 'research' }).id)
  db.updateTodo(cards[0], { phase: 'done' })
  return { project, topic, other, cards }
}
const messagesOf = (core, topicId) => core.db.listTopicMessages(topicId).messages.filter(m => m.role === 'user')

workbenchTest('#349 真渲染：气泡先于应答上屏并由内核那一行接管，到回合结束不拉全量，打字和发送不重渲染看板卡片；正忙时直接进排队条', { seed: seedBoard }, async ({ ui, net, core, turns, topic, cards }) => {
  const { evaluate, wait } = ui
  await ui.open(topic.id)
  assert.equal(await evaluate(`${q(cards)}.filter(id => byId('todo-card-' + id)).length`), 4, 'the board is on screen')

  ui.step('回显·打字与发送')
  // ── Typing and sending leave the board alone.
  const drawn = await evaluate('cardRenders')
  assert.ok(drawn >= 4, 'the counter counts')
  net.gate = createDeferredGate()
  const first = '整理观测点清单'
  await ui.say(first)

  ui.step('回显·应答前释放输入框')
  // ── The request is held before the kernel has seen it: the bubble is there, the composer is free.
  await net.gate.waitEntered()
  await wait(`bubbles(${q(first)}).length === 1 && input().value === ''`)
  assert.equal(messagesOf(core, topic.id).length, 1, 'the kernel knows nothing yet')
  assert.equal(await evaluate("__icRpcLog.some(r => r.name === 'send-topic-message')"), false, 'no answer yet')
  assert.match(await evaluate(`bubbles(${q(first)})[0].innerText`), /发送中…/)
  await evaluate(`void (window.echo = bubbles(${q(first)})[0])`)

  ui.step('回显·后发消息不得抢先')
  // The next message can be written, and does not overtake the one that may still be refused.
  await ui.type('接着写')
  await ui.pressEnter()
  await settleFrames(evaluate)
  assert.deepEqual([await evaluate('input().value'), net.asked], ['接着写', ['send']])

  ui.step('接收·原气泡接管且不重绘看板')
  // ── The kernel's message takes over the same element. No full snapshot, no second copy, no blink.
  net.gate.release()
  net.gate = null
  await ui.settled()
  assert.equal(await evaluate(`bubbles(${q(first)})[0] === echo && echo.isConnected`), true, 'same element')
  assert.deepEqual(await evaluate('copies'), { most: 1, gone: 0 })
  assert.doesNotMatch(await evaluate('echo.innerText'), /发送中/)
  assert.equal(messagesOf(core, topic.id).at(-1).meta.clientSendId, await evaluate('echo.dataset.chatId'))
  assert.equal(await evaluate('input().value'), '接着写')
  await waitFor(() => turns.length === 1, 'turn started')
  ui.stream(topic.id, '正在核对第一批。')
  await wait("byId('live-run-block')?.innerText.includes('正在核对第一批')")
  assert.equal(await evaluate("Boolean(echo.compareDocumentPosition(byId('live-run-block')) & Node.DOCUMENT_POSITION_FOLLOWING)"), true, 'the reply runs below the question')
  assert.deepEqual(net.asked, ['send'], 'no full snapshot from the send to the running turn')
  assert.equal(await evaluate('cardRenders'), drawn, 'no board card rendered for typing, sending or the running turn')

  ui.step('回显·忙时排队条')
  // ── Busy: the next one starts in the queue strip and never shows in the conversation.
  net.gate = createDeferredGate()
  await evaluate("input().select(); document.execCommand('delete')")
  const second = '再核对一遍图例'
  await ui.say(second)
  await net.gate.waitEntered()
  await wait(`queued(${q(second)}).length === 1 && input().value === ''`)
  assert.equal(await evaluate(`bubbles(${q(second)}).length`), 0)
  assert.match(await evaluate(`queued(${q(second)})[0].innerText`), /发送中…/)
  await evaluate(`void (window.echo = queued(${q(second)})[0])`)
  net.gate.release()
  net.gate = null
  await ui.settled()
  assert.equal(await evaluate(`queued(${q(second)})[0] === echo && bubbles(${q(second)}).length === 0`), true, 'same row in the strip')
  assert.deepEqual(await evaluate('copies'), { most: 1, gone: 0 })
  assert.equal(await evaluate("echo.querySelectorAll('button').length > 0"), true, 'the row can be withdrawn now')

  ui.step('交接·出队仅一份')
  // The turn ends, the queue moves on: the message is in the conversation once.
  await ui.endTurn(topic.id)
  await waitFor(() => turns.length === 2, 'queued turn started')
  await wait(`queued(${q(second)}).length === 0 && bubbles(${q(second)}).length === 1`)
  await ui.endTurn(topic.id)
  await wait("!byId('live-run-block')")
  assert.equal(await evaluate(`bubbles(${q(first)}).length + bubbles(${q(second)}).length`), 2)
})

workbenchTest('#349 真渲染：被拒撤回气泡并还回草稿，不盖掉新输入；应答丢失仍只有一份；切走话题不串气泡也不留定时器', { seed: seedBoard }, async ({ ui, net, core, turns, topic, other }) => {
  const { evaluate, wait } = ui
  await ui.open(topic.id)
  const refusal = '话题正在归档，暂不接收'

  ui.step('拒收·撤回气泡保留新输入')
  // ── Refused while the next sentence is being written: both are kept, the caret stays behind the new one.
  net.gate = createDeferredGate()
  net.refuse = refusal
  await ui.say('清空旧底图')
  await net.gate.waitEntered()
  await wait("bubbles('清空旧底图').length === 1 && input().value === ''")
  await ui.type('另外补一句')
  net.gate.release()
  await wait("bubbles('清空旧底图').length === 0 && pending() === 0")
  await wait("input().value === '清空旧底图\\n另外补一句'")
  assert.equal(await evaluate('input().selectionStart === input().value.length && document.activeElement === input()'), true)
  await wait(`toasts().includes(${q(refusal)})`)
  assert.equal(messagesOf(core, topic.id).length, 1)
  await evaluate("input().select(); document.execCommand('delete')")

  ui.step('切话题·清空在途气泡和计时器')
  // ── Leaving the topic while the request is out: nothing of it shows elsewhere, and its wait is over.
  net.gate = createDeferredGate()
  await ui.say('只属于离线地图')
  await net.gate.waitEntered()
  await wait("bubbles('只属于离线地图').length === 1 && confirmTimers.size === 1")
  await ui.switchTo(other)
  assert.deepEqual(await evaluate("[bubbles('只属于离线地图').length, pending(), confirmTimers.size]"), [0, 0, 0])
  await ui.type('潮汐表的草稿')
  await wait("!byId('btn-send-chat').disabled", 'the open topic can send')
  await ui.switchTo(topic)
  await wait("bubbles('只属于离线地图').length === 1 && pending() === 1 && input().value === ''", 'still on its way in its own topic')
  await ui.switchTo(other)
  ui.step('切话题·拒收只恢复原草稿')
  net.gate.release()
  await waitFor(() => evaluate("__icRpcLog.filter(r => r.name === 'send-topic-message').length === 2"), 'second refusal')
  await settleFrames(evaluate)
  assert.equal(await evaluate('input().value'), '潮汐表的草稿', 'the open topic keeps its own draft')
  await ui.switchTo(topic)
  await wait("input().value === '只属于离线地图' && pending() === 0", 'the refused text waits in its own topic')
  assert.equal(await evaluate("bubbles('只属于离线地图').length"), 0)
  await evaluate("input().select(); document.execCommand('delete')")
  net.gate = null
  net.refuse = ''

  ui.step('撤回·请求未发出')
  // ── The request never left: that is a failure like any other, the text comes back.
  await evaluate("window.lose = 'request'")
  await ui.say('没能发出去')
  await wait("input().value === '没能发出去' && bubbles('没能发出去').length === 0")
  await evaluate("input().select(); document.execCommand('delete')")

  ui.step('补查·应答丢失且双流静默')
  // ── The kernel took it but the answer is lost, and the streams say nothing: one bubble, no draft to send twice.
  await evaluate("window.lose = 'answer'; window.muted = true")
  await ui.say('应答会丢的一条')
  await waitFor(() => messagesOf(core, topic.id).length === 2, 'the kernel has it')
  await ui.settled()
  await evaluate("window.lose = ''; window.muted = false")
  await waitFor(() => turns.length === 1, 'turn started')
  await ui.endTurn(topic.id)
  await wait("!byId('live-run-block')")
  assert.deepEqual(await evaluate("[bubbles('应答会丢的一条').length, input().value]"), [1, ''])
  assert.deepEqual(await evaluate('copies'), { most: 1, gone: 0 })
  assert.equal(messagesOf(core, topic.id).length, 2)
})

workbenchTest('#349 真渲染：两条事件流都静默时，等不到确认才补一次全量并落定；附件、引用卡片和执行者从回显到落定展示不变', {
  seed(db, root) {
    const seeded = seedBoard(db)
    db.updateTopic(seeded.other.id, { queuePaused: true })
    const rich = db.createTopic({ projectId: seeded.project.id, title: '图例核对', autopilot: false })
    db.setTopicExecutor(rich.id, 'agent-builder')
    const { attachment } = storeAttachment({ db, dataDir: root, buffer: PNG, originalName: '图例.png', claimedMime: 'image/png', scope: 'message' })
    return { ...seeded, rich, attachment, card: db.getTodo(seeded.cards[1]) }
  },
  storage({ rich, attachment, card }) {
    const saved = {}
    writeComposerDraft(rich.id, {
      text: '', cards: [card],
      attachments: [{ localId: 'l1', status: 'ready', kind: 'image', name: '图例.png', size: attachment.size, attachment }],
    }, { getItem: k => saved[k] ?? null, setItem(k, v) { saved[k] = v }, removeItem(k) { delete saved[k] } })
    assert.ok(saved[COMPOSER_DRAFT_STORAGE_KEY])
    return saved
  },
}, async ({ t, ui, net, core, turns, topic, other, rich, card, attachment }) => {
  const { evaluate, wait } = ui
  const waited = "(log => log.findLast(r => r.name === 'get-state').at - log.findLast(r => r.name === 'send-topic-message').at)(__icRpcLog)"

  ui.step('补查·暂停队列仅一次全量')
  // ── A paused queue has no session to poll: only the wait of the echo itself can bring the confirmation.
  await ui.open(other.id)
  await evaluate('window.muted = true')
  await ui.say('等不到事件的一条')
  await wait("queued('等不到事件的一条').length === 1")
  await ui.settled()
  assert.deepEqual(net.asked, ['send', 'full'], 'one full snapshot, after the send')
  assert.deepEqual(await evaluate('copies'), { most: 1, gone: 0 })
  assert.equal(await evaluate('confirmTimers.size'), 0, 'nothing left to wait for')
  t.diagnostic(`静默（无会话，1.5 秒兜底）：应答后 ${await evaluate(waited)}ms 由全量快照落定`)

  ui.step('补查·已启动回合双流静默')
  // ── The same with a turn that started: both streams are silent, the message is still confirmed once.
  await evaluate('window.muted = false')
  await ui.switchTo(topic)
  await ui.quiet()
  await evaluate('window.muted = true')
  await ui.say('静默中开始的一轮')
  await ui.settled()
  assert.deepEqual(await evaluate('copies'), { most: 1, gone: 0 })
  assert.equal(net.asked[0], 'send')
  assert.ok(ui.fulls() >= 1)
  t.diagnostic(`静默（回合已开始）：应答后 ${await evaluate(waited)}ms 由全量快照落定`)
  await evaluate('window.muted = false')
  await waitFor(() => turns.length === 1, 'turn started')
  await ui.endTurn(topic.id)

  ui.step('回显·附件引用和执行者')
  // ── Picture, referenced card and executor look the same before and after the kernel's row takes over.
  await ui.switchTo(rich)
  await ui.quiet()
  await wait("!!byId('composer-ref-cards') && document.querySelectorAll('.ic-composer img, [data-testid=\"composer-ref-cards\"]').length > 0")
  net.gate = createDeferredGate()
  await ui.say('按这张图核对')
  await net.gate.waitEntered()
  await wait("bubbles('按这张图核对').length === 1 && !byId('composer-ref-cards')")
  await evaluate("void (window.echo = bubbles('按这张图核对')[0])")
  const look = () => evaluate(`({
    bubble: echo.querySelector('.ic-msg-bubble').innerHTML,
    sender: [...echo.querySelectorAll('.ic-msg-meta > span')].slice(0, 2).map(el => el.innerText),
  })`)
  await wait(`!!echo.querySelector('img[src*=${q(attachment.id)}]')`)
  const before = await look()
  assert.ok(before.bubble.includes(card.title), 'the referenced card is named')
  assert.equal(before.sender[1], `→ ${core.db.getAgent('agent-builder').name}`)
  ui.step('接收·附件原位接管')
  net.gate.release()
  net.gate = null
  await ui.settled()
  assert.equal(await evaluate("bubbles('按这张图核对')[0] === echo"), true)
  assert.deepEqual(await look(), before)
  assert.deepEqual(await evaluate('copies'), { most: 1, gone: 0 })
  const { meta } = messagesOf(core, rich.id).at(-1)
  assert.deepEqual([meta.agentId, meta.attachments[0].id, meta.referencedCards[0].id], ['agent-builder', attachment.id, card.id])
})

workbenchTest('#349 真渲染：上一轮刚结束、回复还没进快照时发送，气泡始终在那条回复下面，也只有一份', {
  seed(db) {
    const seeded = seedBoard(db)
    for (let n = 1; n <= 16; n += 1) db.appendTopicMessage(seeded.topic.id, { role: 'assistant', content: `第 ${n} 批已经核对。` })
    return seeded
  },
}, async ({ ui, net, core, turns, topic }) => {
  const { evaluate, wait } = ui
  await ui.open(topic.id)
  ui.step('接收·第一问')
  await ui.say('第一问')
  await ui.settled()
  await waitFor(() => turns.length === 1, 'first turn')
  ui.stream(topic.id, '第一答，核对完了。')
  await wait("byId('live-run-block')?.innerText.includes('第一答')")

  ui.step('交接·旧答回填前续发')
  // ── The turn is over but no snapshot has brought the saved reply. For someone reading further up, the page keeps
  // that reply on screen below the list until then.
  await evaluate("byId('chat-messages').scrollTop = 0")
  await wait("!!byId('jump-to-bottom')", 'reading further up')
  net.stateGate = createDeferredGate()
  await ui.endTurn(topic.id)
  await wait("!byId('live-run-block') && document.querySelector('.ic-msg.assistant:last-of-type')?.innerText.includes('第一答')", 'the page saw the end and keeps the reply')
  net.gate = createDeferredGate()
  await ui.say('第二问')
  await net.gate.waitEntered()
  await wait("bubbles('第二问').length === 1 && queued('第二问').length === 0")
  assert.equal(await evaluate("below('第一答', '第二问')"), true)
  const reply = core.db.listTopicMessages(topic.id).messages.findLast(m => m.role === 'assistant')
  ui.step('回填·第二问仍在第一答下方')
  net.stateGate.release()
  net.stateGate = null
  await wait(`!!document.querySelector('[data-testid="assistant-msg"][data-chat-id=${q(reply.runId)}]')`, 'the saved reply')
  assert.deepEqual(await evaluate("[pending(), below('第一答', '第二问')]"), [1, true])
  net.gate.release()
  net.gate = null
  await ui.settled()
  assert.equal(await evaluate("below('第一答', '第二问')"), true)
  assert.deepEqual(await evaluate('copies'), { most: 1, gone: 0 })

  ui.step('交接·预期排队却立即开轮')
  // ── The page has not heard of the end: it expects the queue, the kernel starts the turn at once.
  await waitFor(() => turns.length === 2, 'second turn')
  ui.stream(topic.id, '第二答，也核对完了。')
  await wait("byId('live-run-block')?.innerText.includes('第二答')")
  net.stateGate = createDeferredGate()
  await evaluate('window.muted = window.sessionDown = true')
  await ui.endTurn(topic.id)
  await ui.say('第三问')
  await wait("bubbles('第三问').length === 1 && queued('第三问').length === 0", 'moved to the conversation')
  assert.equal(await evaluate("byId('live-run-block').innerText.includes('第二答')"), true, 'still drawn as the running turn')
  assert.deepEqual(await evaluate("[pending(), below('第二答', '第三问')]"), [1, true])
  await evaluate('window.muted = window.sessionDown = false')
  net.stateGate.release()
  net.stateGate = null
  await ui.settled()
  await wait("below('第二答', '第三问')")
  assert.deepEqual(await evaluate('copies'), { most: 1, gone: 0 })
  await waitFor(() => turns.length === 3, 'third turn')
  await ui.endTurn(topic.id)
})

workbenchTest('#349 真渲染：回显与撤回、上翻共存——没等到应答或快照也能撤回；满窗口接管不改变列表高度；自己的回复先结束也不跑到问题上面', {
  seed(db) {
    const seeded = seedBoard(db)
    for (let n = 1; n <= 48; n += 1) db.appendTopicMessage(seeded.topic.id, { role: n === 30 ? 'user' : 'assistant', content: `第 ${n} 批已经核对。` })
    return seeded
  },
}, async ({ ui, net, core, turns, topic }) => {
  const { evaluate, wait } = ui
  const chat = "byId('chat-messages')"
  const place = async () => {
    await settleFrames(evaluate, 2)
    return evaluate(`(({ scrollTop, scrollHeight, clientHeight }) => ({ scrollTop, scrollHeight, gap: scrollHeight - scrollTop - clientHeight }))(${chat})`)
  }
  await ui.open(topic.id)

  ui.step('锚点·满窗口回显接管')
  // ── The window is full. The snapshot is held, so the running turn is on screen while the question is still an echo.
  net.stateGate = createDeferredGate()
  await ui.say('满窗口里的一问')
  await waitFor(() => turns.length === 1, 'turn started')
  await wait("!!byId('live-run-block') && pending() === 1 && !byId('send-pending')", 'running, not in a snapshot yet')
  // At the end at once, not on the way there: what is left of a smooth scroll would be added to the reader's own next one.
  assert.ok(await evaluate('landed <= 1'), `the message landed ${await evaluate('landed')}px above the end`)
  await wait(`(({ scrollTop, scrollHeight, clientHeight }) => scrollHeight - scrollTop - clientHeight <= 1)(${chat})`, 'the running turn is followed')
  await evaluate(`${chat}.scrollTop -= 30`)
  const rows = () => evaluate(`[...${chat}.querySelectorAll('.ic-msg:not(.ic-live-run)')].map(el => el.innerText)`)
  const before = await place()
  const said = await rows()
  assert.equal(before.gap, 30)
  net.stateGate.release()
  net.stateGate = null
  await ui.settled()
  assert.deepEqual(await place(), before, 'the kernel message takes over and nothing moves')
  assert.deepEqual(await rows(), said, 'and no row reads differently')

  ui.step('撤回·应答前追加草稿')
  // ── Withdrawn before the kernel has answered: it goes behind what was typed since, the running turn goes on.
  const withdraw = text => evaluate(`queued(${q(text)})[0].querySelector('[aria-label="撤回排队消息"]').click()`)
  const queue = () => core.db.listTopicQueue(topic.id)
  net.gate = createDeferredGate()
  await ui.say('还没应答就撤回')
  await net.gate.waitEntered()
  await wait("queued('还没应答就撤回').length === 1 && pending() === 1")
  await withdraw('还没应答就撤回')
  await ui.type('先补一句')
  net.gate.release()
  net.gate = null
  await wait("input().value === '先补一句\\n还没应答就撤回' && queued('还没应答就撤回').length === 0")
  assert.deepEqual([queue().length, turns.length, core.db.getTopic(topic.id).running], [0, 1, true])
  await ui.settled()
  await evaluate("input().select(); document.execCommand('delete')")

  ui.step('撤回·应答后快照前')
  // ── Answered, but no snapshot has shown the row: it can be withdrawn all the same.
  net.stateGate = createDeferredGate()
  await ui.say('应答后马上撤回')
  await wait("queued('应答后马上撤回').length === 1 && pending() === 1 && !byId('send-pending')")
  assert.equal(queue().length, 1)
  await withdraw('应答后马上撤回')
  await wait("input().value === '应答后马上撤回' && queued('应答后马上撤回').length === 0")
  assert.deepEqual([queue().length, turns.length], [0, 1])
  net.stateGate.release()
  net.stateGate = null
  await ui.settled()
  await evaluate("input().select(); document.execCommand('delete')")

  ui.step('撤回·快照先到双击')
  // ── The snapshot gets there before the HTTP answer. Withdraw once, even on a double click, while the answer
  // is still held. Its eventual arrival must not resurrect the withdrawn message or touch the draft a second time.
  net.gate = createDeferredGate()
  net.answerGate = createDeferredGate()
  await ui.say('排队快照先到')
  await net.gate.waitEntered()
  const cancels = "__icRpcLog.filter(r => r.name === 'cancel-topic-queue-item').length"
  const previous = await evaluate(cancels)
  await withdraw('排队快照先到')
  await withdraw('排队快照先到')
  net.gate.release()
  net.gate = null
  await net.answerGate.waitEntered()
  await wait("input().value === '排队快照先到' && !queued('排队快照先到').length")
  assert.deepEqual([queue().length, turns.length, await evaluate(cancels)], [0, 1, previous + 1])
  const sent = "__icRpcLog.filter(r => r.name === 'send-topic-message').length"
  const answers = await evaluate(sent)
  ui.step('撤回·迟到应答不复活')
  net.answerGate.release()
  net.answerGate = null
  await wait(`${sent} > ${answers}`)
  await settleFrames(evaluate)
  assert.deepEqual(await evaluate("[input().value, queued('排队快照先到').length]"), ['排队快照先到', 0])
  await evaluate("input().select(); document.execCommand('delete')")
  await ui.endTurn(topic.id)
  await wait("!byId('live-run-block')")
  await ui.quiet()

  ui.step('锚点·先结束再回填')
  // ── The reply ends before any snapshot has shown the question. The reader is further up and stays there; the
  // question stays above its answer.
  net.stateGate = createDeferredGate()
  await ui.say('先结束的一问')
  await waitFor(() => turns.length === 2, 'second turn')
  await wait("!!byId('live-run-block')")
  ui.stream(topic.id, '先结束的一答\n' + '核对记录\n'.repeat(80))
  await wait("byId('live-run-block')?.innerText.includes('先结束的一答')")
  await place()
  await evaluate(`${chat}.scrollTop -= 345`)
  await wait("!!byId('jump-to-bottom')")
  assert.equal((await place()).gap, 345)
  await ui.endTurn(topic.id)
  await wait("!byId('live-run-block')")
  const order = "[...document.querySelector('.ic-chat-history').children].slice(-2).map(el => el.innerText.includes('先结束的一问') ? 'question' : el.innerText.includes('先结束的一答') ? 'reply' : 'other')"
  assert.deepEqual(await evaluate(order), ['question', 'reply'])
  assert.equal((await place()).gap, 345)
  net.stateGate.release()
  net.stateGate = null
  await ui.settled()
  await wait("[...document.querySelectorAll('[data-testid=\"assistant-msg\"]')].some(el => el.innerText.includes('先结束的一答'))", 'the saved reply')
  assert.deepEqual(await evaluate(order), ['question', 'reply'])
  assert.equal((await place()).gap, 345)
  assert.deepEqual(await evaluate('copies'), { most: 1, gone: 0 })
})

workbenchTest('#349 真渲染：全局流已断时立即显示待同步消息，会话先出正文，快照到达才并入历史且不重复', {
  seed: seedBoard,
}, async ({ ui, net, turns, topic }) => {
  const { evaluate, wait } = ui
  await ui.open(topic.id)
  ui.step('回显·全局断流')
  // Typing can focus the window and wake the stream. Disconnect only once the composer is ready.
  await ui.prepareSend('离线重连前的消息')
  await wait('document.hasFocus() && document.activeElement === input() && globalStream.readyState === EventSource.OPEN')
  net.gate = createDeferredGate()
  net.stateGate = createDeferredGate()
  await evaluate('globalStream.close()')
  await ui.pressEnter()
  await net.gate.waitEntered()
  assert.equal(await evaluate('globalStream.readyState === EventSource.CLOSED'), true, 'the global stream stayed offline through Enter')
  const preview = "document.querySelector('.ic-chat-outbox .ic-msg.user')"
  const history = "byId('chat-messages').innerText.includes('离线重连前的消息')"
  await wait(`${preview}?.innerText.includes('离线重连前的消息') && !!byId('send-pending')`)
  assert.deepEqual(await evaluate(`[input().value, ${preview}.checkVisibility(), ${history}]`), ['', true, false])
  net.gate.release()
  net.gate = null
  ui.step('接收·仅会话流有正文')
  await waitFor(() => turns.length === 1, 'session started')
  ui.stream(topic.id, '重新连接前也能收到正文')
  await wait("byId('live-run-block')?.innerText.includes('重新连接前也能收到正文') && !!byId('btn-stop-chat')")
  assert.deepEqual(await evaluate(`[${preview}.innerText.includes('已发送，正在同步…'), ${history}]`), [true, false])
  ui.step('补查·快照接管不重复')
  await net.stateGate.waitEntered()
  net.stateGate.release()
  net.stateGate = null
  await wait(`${history} && !${preview} && pending() === 0`)
  assert.deepEqual(await evaluate('copies'), { most: 1, gone: 0 })
  await ui.endTurn(topic.id)
})

workbenchTest('#481 真渲染：请求丢了、补查还没回音时内核带新前端回来，不刷新；还回草稿、确认送达之后才换上', { seed: seedBoard, lossy: true }, async ({ ui, line, core, turns, topic }) => {
  const { evaluate, wait } = ui
  await ui.open(topic.id)
  const stored = () => evaluate(`localStorage.getItem(${q(COMPOSER_DRAFT_STORAGE_KEY)}) || ''`)
  const kernelHas = text => messagesOf(core, topic.id).filter(m => m.content === text).length
  /** Sends `text`, whose request ends as `line.lose` says. The composer and its stored draft are empty, the check waits. */
  async function sendsIntoSilence(text, onScreen = 'bubbles') {
    const release = line.hold()
    const failed = await evaluate("__icRpcLog.filter(r => r.name === 'send-topic-message' && !r.ok).length")
    await ui.say(text)
    await wait(`${onScreen}(${q(text)}).length === 1 && input().value === ''`)
    if (line.lose) await wait(`__icRpcLog.filter(r => r.name === 'send-topic-message' && !r.ok).length === ${failed + 1}`, 'the request is lost')
    else await wait("__icRpcLog.findLast(r => r.name === 'send-topic-message')?.ok", 'the kernel answered')
    await waitFor(() => line.waiting > 0, 'the page asks for a snapshot')
    assert.doesNotMatch(await stored(), new RegExp(text), 'the stored draft is gone as well')
    return release
  }

  ui.step('重启 b1·丢请求保留回显')
  // ── The request never arrived and nobody knows yet: the words are in this tab only.
  line.lose = 'request'
  const lost = '请求没能到内核的一句'
  let release = await sendsIntoSilence(lost)
  await ui.newBuild('b1')
  await ui.stays('reloaded over a message that is nowhere else')
  assert.deepEqual(await evaluate(`[bubbles(${q(lost)}).length, input().value]`), [1, ''])
  ui.step('重启 b1·补查还回草稿')
  release()
  await wait(`input().value === ${q(lost)} && bubbles(${q(lost)}).length === 0`, 'the text is back')
  assert.match(await stored(), new RegExp(lost))
  await ui.stays('a sentence does not disappear from under the caret either')
  line.lose = ''
  ui.step('重启 b1·重发一次后刷新')
  await evaluate(`watch(${q(lost)})`)
  await ui.pressEnter()
  await ui.loads('b1')
  await wait(`bubbles(${q(lost)}).length === 1 && input().value === ''`, 'the message, sent once')
  assert.equal(kernelHas(lost), 1)
  await waitFor(() => turns.length === 1, 'turn started')
  await ui.endTurn(topic.id)
  await wait("!byId('live-run-block')")

  ui.step('重启 b2·离开话题仍保留草稿')
  // ── The same, but the user went to another view meanwhile: the chat is gone, the message still on its way back.
  line.lose = 'request'
  const left = '发完就去了设置页的一句'
  release = await sendsIntoSilence(left)
  await evaluate(`document.querySelector('.ic-sb-foot button[aria-label="设置"]').click()`)
  await wait('!input()', 'the settings')
  await ui.newBuild('b2')
  await ui.stays('reloaded while the chat was closed')
  release()
  await ui.loads('b2')
  assert.match(await stored(), new RegExp(left), 'stored before the page was released')
  await evaluate("document.querySelector('.ic-sb-foot .ic-rail-btn').click()")
  await wait(`input()?.value === ${q(left)}`, 'the text waits in its topic after the reload')
  assert.equal(kernelHas(left), 0)
  await evaluate("input().select(); document.execCommand('delete')")

  ui.step('重启 b3·仅丢应答')
  // ── The kernel took it, only the answer is lost.
  line.lose = 'answer'
  const taken = '应答丢在路上的一句'
  release = await sendsIntoSilence(taken)
  assert.equal(kernelHas(taken), 1)
  await ui.newBuild('b3')
  await ui.stays('reloaded before the page knew')
  release()
  await ui.loads('b3')
  await wait(`bubbles(${q(taken)}).length === 1 && input().value === ''`, 'one message, no draft to send twice')
  await waitFor(() => turns.length === 2, 'turn started')
  await ui.endTurn(topic.id)
  await wait("!byId('live-run-block')")

  ui.step('重启 b4·已应答但快照未到')
  // ── The kernel answered, the snapshot that shows the message is still on its way.
  line.lose = ''
  const accepted = '内核已应答、快照还没到的一句'
  release = await sendsIntoSilence(accepted)
  await ui.newBuild('b4')
  await ui.stays('reloaded before the snapshot showed the message')
  assert.equal(await evaluate('pending()'), 1)
  release()
  await ui.loads('b4')
  await wait(`bubbles(${q(accepted)}).length === 1 && input().value === ''`)
  assert.deepEqual([lost, left, taken, accepted].map(kernelHas), [1, 0, 1, 1])
})

workbenchTest('#481 真渲染：撤回排队消息要等前一条的下落时，撤回的文字只在页面里，同样不刷新', { seed: seedBoard, lossy: true }, async ({ ui, line, core, topic }) => {
  const { evaluate, wait } = ui
  const queue = () => core.db.listTopicQueue(topic.id).map(item => item.text)
  const withdraw = text => evaluate(`queued(${q(text)})[0].querySelector('button[aria-label^="撤回"]').click()`)
  await ui.open(topic.id)
  ui.step('重启·排队发送')
  await ui.say('先开始一轮')
  await ui.settled()
  await wait("!!byId('live-run-block')")
  await ui.say('排在前面的一条')
  await ui.settled()
  await wait("queued('排在前面的一条').length === 1")

  ui.step('重启·连续撤回等待补查')
  // The one that is lost is withdrawn first: the other waits behind it, although the kernel has deleted it already.
  line.lose = 'request'
  const release = line.hold()
  await ui.say('下落不明的一条')
  await wait("queued('下落不明的一条').length === 1 && input().value === ''")
  await wait("__icRpcLog.some(r => r.name === 'send-topic-message' && !r.ok)", 'the request is lost')
  await withdraw('下落不明的一条')
  await withdraw('排在前面的一条')
  await wait("__icRpcLog.some(r => r.name === 'cancel-topic-queue-item' && r.ok)", 'the kernel has let go of the other one')
  assert.equal(await evaluate('input().value'), '')
  ui.step('重启·撤回文字留在本页')
  await ui.newBuild('b1')
  await ui.stays('reloaded over a message that was withdrawn')
  release()
  await wait("input().value.includes('下落不明的一条') && input().value.includes('排在前面的一条')", 'both are back')
  await ui.stays('they are in the composer')
  assert.deepEqual(queue(), [])
})
