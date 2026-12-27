// #476 The board of an isolated kernel with running cards, in a real browser. Shared by the tests of k476.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createCoreEngine } from '../../src/core/index.mjs'
import { createStandaloneServer } from '../../src/server.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, stop, waitFor } from './real-render.mjs'
import { tempDir } from './temp-dir.mjs'

const q = JSON.stringify
const TITLES = ['手机界面走查：逐页遍历主要页面与关键状态，量化溢出、遮挡和难用点，并给出分级修复清单', '收口剩余的复制按钮，修灯箱连点计时', '看板滚动性能评估：扫光、离屏暂停与换列动画的开销']
const STEPS = ['读代码', '写纯函数', '接入看板', '补回归测试', '检查窄屏', '出对比图']
// What the live strip of a card can show. The last two have an icon that never stands still.
export const STATES = {
  tool: { activeTool: 'Terminal', toolCalls: 44 },
  thinking: { thinking: true, toolCalls: 44 },
  waiting: {},
}

/** `count` running cards on an isolated kernel, open on the board. */
export async function openBoard(signal, t, { count, width, height, scale, mobile, extraArgs }) {
  const { root, defer } = tempDir(t, 'ic-k476-render-')
  let web
  const core = createCoreEngine({
    dataDir: join(root, 'data'), workspaceDir: root, adapters: new Map(), log: {},
    emitEvent: (type, data) => web?.broadcast({ type, data }),
  })
  defer(() => core.dispose())
  await core.startupRecovery
  const { db, tools } = core
  db.updateSettings({ onboardingCompleted: true })
  const project = db.createProject({ name: '星图', mode: 'workspace', autoDispatch: false })
  const topic = db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
  const cards = []
  for (let i = 0; i < count; i++) {
    const { id } = db.createTodo({ projectId: project.id, topicId: topic.id, title: TITLES[i % TITLES.length], kind: 'research' })
    db.updateTodo(id, { phase: 'building', sessionId: `sess-${id}` })
    const todos = STEPS.map((content, step) => ({ content, status: step < 3 ? 'completed' : step === 3 ? 'in_progress' : 'pending' }))
    assert.equal((await tools.get('write_todos').execute({ todos }, { identity: { sessionId: `sess-${id}` } })).ok, true)
    cards.push(id)
  }
  for (let i = 0; i < 12; i++) db.updateTodo(db.createTodo({ projectId: project.id, topicId: topic.id, title: TITLES[i % TITLES.length], kind: 'research' }).id, { phase: 'done' })

  web = createStandaloneServer({ core, log: {} })
  defer(() => web.close())
  const { port } = await web.listen(0)
  const browser = await launchChromium({ binary: findChromium(), userDataDir: join(root, 'chrome'), extraArgs })
  defer(() => stop(browser.proc))
  defer(killOnAbort(signal, () => [browser.proc]))
  const page = await openPage(browser)
  defer(() => page.close())
  const { send, evaluate } = page
  const wait = expr => waitFor(() => evaluate(expr), 15_000, expr)
  await send('Page.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('infinite-code:locale', 'zh')
    window.byId = id => document.querySelector('[data-testid="' + id + '"]')
    window.streams = []
    window.EventSource = class extends EventSource { constructor(...args) { super(...args); streams.push(this) } }
  ` })
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile })
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=light&welcome=0&topic=${topic.id}&layout=board` })
  await wait(`innerWidth === ${width} && !!document.querySelector('.ic-shell[data-ic-ready="true"]')`)
  if (mobile) {
    await wait("!!(byId('mobile-tab-board')?.offsetHeight || byId('chat-back'))")
    if (await evaluate("!byId('mobile-tab-board')?.offsetHeight")) await evaluate("byId('chat-back').click()")
    await wait("!!byId('mobile-tab-board')?.offsetHeight")
    await evaluate("byId('mobile-tab-board').click()")
  }
  await wait(`document.querySelectorAll('.ic-todo-card.has-fx').length === ${count} && streams.at(-1)?.readyState === EventSource.OPEN`)
  let calls = 100
  const show = (id, state) => web.broadcast({ type: 'core.todo.activity', data: { todoId: id, liveActivity: { startedAt: Date.now() - 1_442_000, updatedAt: Date.now(), ...STATES[state], ...(state === 'tool' && { toolCalls: ++calls }) } } })
  const showAll = async state => {
    for (const id of cards) show(id, state)
    const icon = { tool: '.lucide-wrench', thinking: '.is-thinking', waiting: '.ic-spin' }[state]
    await wait(`${q(cards)}.every(id => byId('todo-card-live-' + id)?.querySelector(${q(icon)}))`)
  }
  return { browser, send, evaluate, wait, cards, show, showAll }
}
