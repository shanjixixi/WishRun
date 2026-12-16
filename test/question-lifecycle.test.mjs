// IC_QUESTION_EVIDENCE=1 node --test test/question-lifecycle.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'

const binary = findChromium()
const evidence = process.env.IC_QUESTION_EVIDENCE === '1' && evidenceOut('k120-question')

renderTest('#120 真渲染：总管续跑和直接答复均清除待拍板、看板徽标和详情答复按钮', {
  skip: !binary && !evidence && '未找到 Chromium 或 Chrome', timeout: 60000,
}, async (signal, t) => {
  const [debugPort] = await freePorts(1)
  const root = mkdtempSync(join(tmpdir(), 'ic-question-'))
  let web, browser, page, dropDeleteEvent = false
  // Hold the resumed turn in building. SQLite, RPC, SSE and the browser use the real implementation.
  let turn
  const runtime = createSessionRuntime({
    dataDir: root, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
    adapter: {
      onUpdate() { return () => {} },
      async createSession({ sessionId }) { return { sessionId } },
      prompt() { turn = Promise.withResolvers(); return turn.promise },
      async cancel() { turn?.resolve({ stopReason: 'cancelled' }) },
    },
  })
  const core = createOrchestrator({
    dataDir: root, workspaceDir: root, runtime, log: {},
    emitEvent(type, data) {
      if (dropDeleteEvent && type === 'core.todo.deleted') return
      web?.broadcast({ type, data })
    },
  })
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })
    const project = core.db.createProject({ name: '星图', ownerAgentId: 'agent-builder', autoDispatch: false })
    const topic = core.db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
    const { id } = core.db.createTodo({ projectId: project.id, topicId: topic.id, title: '导入观测点', kind: 'research' })
    const session = runtime.createSession({ agent: 'hermes' })
    core.db.updateTodo(id, { sessionId: session.id, agentId: 'agent-builder' })
    const ask = () => core.askUser({ todoId: id, title: '保留收藏？', options: ['保留收藏'] })
    web = createStandaloneServer({ core, runtime })
    const { port } = await web.listen(0)
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { evaluate, send } = page
    const wait = expr => waitFor(() => evaluate(expr), expr)
    const capture = async name => {
      if (!evidence) return
      mkdirSync(evidence, { recursive: true })
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, name + '.png'), Buffer.from(data, 'base64'))
    }
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 })
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      localStorage.setItem('infinite-code:board-scope', 'project')
      localStorage.setItem('infinite-code:locale', 'zh')
      window.streams = []
      window.EventSource = class extends EventSource {
        constructor(...args) { super(...args); streams.push(this) }
      }
      window.card = () => document.querySelector('[data-testid="todo-card-${id}"]')
      window.button = label => [...document.querySelectorAll('button')].find(b => b.innerText.trim() === label)
    ` })
    await send('Page.navigate', { url: 'http://127.0.0.1:' + port + '/?theme=light' })
    await wait("!!card() && !!document.querySelector('.ic-inbox-idle')")
    await wait("streams.some(s => s.readyState === EventSource.OPEN)")
    await ask()
    await wait("card()?.innerText.includes('待答复')")
    assert.equal(await evaluate("document.querySelector('.ic-inbox-pill-count')?.innerText"), '1')
    await evaluate("document.querySelector('.ic-inbox-pill').click()")
    await wait("document.querySelector('.ic-inbox-item')?.innerText.includes('导入观测点')")
    assert.equal(await evaluate("document.querySelector('.ic-toast')?.innerText.includes('等你回复')"), true)
    await capture('pending')
    await evaluate("document.querySelector('.ic-inbox-item').click()")
    await wait("!!button('保留收藏') && !!button('提交答复')")
    await evaluate("button('保留收藏').click()")
    await capture('detail')
    const cleared = async () => {
      await wait("document.querySelector('.ic-inbox-idle') && card() && !card().innerText.includes('待答复') && !button('提交答复')")
      assert.equal(await evaluate("document.querySelector('.ic-toasts')?.innerText.includes('等你回复') || false"), false)
    }
    const resumed = await core.tools.get('message_todo').execute({ todo_id: id, message: '继续' })
    assert.equal(resumed.ok, true, resumed.content)
    assert.equal(core.db.getTodo(id).phase, 'building')
    await cleared()
    await capture('resumed')
    await evaluate("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))")
    await wait("!document.querySelector('[data-testid=drawer-tab-run]') && card()?.closest('[data-testid=lane-active]') !== null")
    await cleared()
    await capture('resumed-board')
    await evaluate('card().click()')
    await wait("!!document.querySelector('[data-testid=drawer-tab-run]')")
    await runtime.stop(session.id)
    await waitFor(() => !runtime.isRunning(session.id), 'first turn stopped')
    await ask()
    await wait("!!button('提交答复') && card()?.innerText.includes('待答复')")
    await evaluate("button('保留收藏').click()")
    await evaluate("button('提交答复').click()")
    await cleared()
    assert.ok(core.db.getTodo(id).question.answeredAt)
    await wait("!!document.querySelector('[data-testid=drawer-tab-run]')")
    await capture('answered')
    await runtime.stop(session.id)
    await waitFor(() => !runtime.isRunning(session.id), 'second turn stopped')
    await ask()
    await wait("!!button('保留收藏') && !!button('提交答复')")
    await evaluate(`
      window.originalDrawer = document.querySelector('.ic-drawer')
      window.replyInput = () => button('提交答复').parentElement.querySelector('input')
      button('保留收藏').click()
      replyInput().focus()
    `)
    await send('Input.insertText', { text: '仅第一轮' })
    await wait("button('保留收藏').classList.contains('primary') && replyInput().value === '仅第一轮'")
    await capture('first-choice')
    const previous = core.db.getTodo(id).question
    await core.askUser({ todoId: id, title: '处理重复点？', options: ['删除重复点', '跳过重复点'] })
    const next = core.db.getTodo(id).question
    assert.notEqual(previous.askedAt, next.askedAt)
    assert.equal(previous.options[0].id, next.options[0].id)
    await wait("!!button('删除重复点')")
    assert.equal(await evaluate("originalDrawer.isConnected && !button('删除重复点').classList.contains('primary') && !replyInput().value"), true)
    assert.equal(await evaluate("getComputedStyle(button('删除重复点')).backgroundColor === getComputedStyle(button('跳过重复点')).backgroundColor"), true)
    await capture('next-round')
    await evaluate("button('跳过重复点').click()")
    await wait("button('跳过重复点').classList.contains('primary')")
    await evaluate("button('提交答复').click()")
    await cleared()
    const answer = core.db.getTodo(id).question
    assert.equal(answer.answeredOptionId, next.options[1].id)
    assert.doesNotMatch(answer.answeredText, /仅第一轮/)
    await runtime.stop(session.id)
    await waitFor(() => !runtime.isRunning(session.id), 'third turn stopped')
    await ask()
    await wait("!!button('提交答复') && card()?.innerText.includes('待答复')")
    assert.equal(await evaluate('originalDrawer.isConnected'), true)
    assert.equal(await evaluate("!button('保留收藏').classList.contains('primary') && !replyInput().value"), true)
    // Omission from the live snapshot alone is insufficient: the detail still exists.
    const refresh = () => web.broadcast({ type: 'core.todo.updated', data: { todoId: id } })
    core.db.updateTodo(id, { archived: true })
    refresh()
    await wait('!card()')
    assert.equal(await evaluate("originalDrawer.isConnected && !!button('提交答复')"), true)
    core.db.updateTodo(id, { archived: false })
    refresh()
    await wait("card()?.innerText.includes('待答复')")
    await core.deleteTodoSafely({ todoId: id })
    await wait("!card() && !!document.querySelector('.ic-inbox-idle')")
    await wait("!document.querySelector('.ic-drawer') && !button('提交答复')")
    await capture('external-delete')
    // Deep-link before the first snapshot. Miss the delete event and recover on the next get-state.
    const other = core.db.createTodo({ projectId: project.id, topicId: topic.id, title: '第二批观测点', kind: 'research' })
    await core.askUser({ todoId: other.id, title: '同步地图？', options: ['同步地图'] })
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?todo=${other.id}` })
    await wait("!!button('同步地图') && !!document.querySelector('.ic-inbox-pill-count') && streams.some(s => s.readyState === EventSource.OPEN)")
    dropDeleteEvent = true
    await core.deleteTodoSafely({ todoId: other.id })
    refresh()
    await wait("!!document.querySelector('.ic-inbox-idle') && !document.querySelector('.ic-drawer') && !button('提交答复')")
  } catch (err) {
    if (page) t.diagnostic(await page.evaluate('document.body.innerText.slice(0, 650)').catch(() => ''))
    throw err
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await web?.close()
    core.dispose()
    runtime.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})
