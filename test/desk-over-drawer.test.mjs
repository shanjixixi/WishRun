// @tier render @area cards todos
// The Wish Desk opened above an open task drawer (⌘⇧D, ⌘K) keeps the keyboard: its shortcuts work, and Esc closes the
// desk first and the drawer second. The drawer of a deployment that is not approved yet says that an answer on the desk
// also approves it, because the desk always answers with humanApproved.
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { en } from '../frontend/src/lib/i18n/en.js'
import { zh } from '../frontend/src/lib/i18n/zh.js'
import { createOrchestrator } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { settleFrames } from './helpers/deterministic.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const q = JSON.stringify
const id = name => `[data-testid="${name}"]`

test('部署卡提示：中英成对，英文无中文', () => {
  assert.match(zh['card.deskDeployNote'] || '', /还没有放行[\s\S]*同时放行部署/)
  assert.match(en['card.deskDeployNote'] || '', /not approved yet[\s\S]*also approves/)
  assert.doesNotMatch(en['card.deskDeployNote'] || '', /\p{Script=Han}/u)
})

renderTest('真渲染：抽屉上面用快捷键打开许愿台，许愿台快捷键可用，Esc 先关许愿台再关抽屉；未放行的部署卡提示答复即放行', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 100000,
}, async signal => {
  const root = makeTempRoot('ic-desk-over-drawer-')
  for (const dir of ['data', 'ws']) mkdirSync(join(root, dir), { recursive: true })
  let web, browser, page
  const runtime = createSessionRuntime({
    dataDir: join(root, 'data'), log: quiet, emitPluginEvent() {},
    adapter: {
      onUpdate: () => () => {},
      async createSession({ sessionId }) { return { sessionId } },
      async prompt() { return { stopReason: 'end_turn' } },
      async cancel() {},
    },
  })
  const core = createOrchestrator({
    dataDir: join(root, 'data'), workspaceDir: join(root, 'ws'), runtime, startupRecovery: false, drainOnStartup: false, log: quiet,
    emitEvent(type, data) { web?.broadcast({ type, data }) },
  })
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    await core.startupRecovery
    const { db } = core
    db.updateSettings({ onboardingCompleted: true })
    const project = db.createProject({ name: 'atlas', displayName: 'Atlas', mode: 'workspace', repoPath: join(root, 'ws'), defaultBranch: 'main', autoDispatch: false })
    const topic = db.createTopic({ projectId: project.id, title: '发布', autopilot: false })
    const ask = async (title, kind = 'research') => {
      const todo = db.createTodo({ projectId: project.id, topicId: topic.id, title: `任务 ${title}`, kind })
      const { card } = await core.askUser({ todoId: todo.id, title, caller: 'chief', why: '测试已全部通过', options: ['今天', '周一'] })
      return { todo, card }
    }
    const first = await ask('先问的')
    const second = await ask('后问的')
    const deploy = await ask('部署窗口', 'deploy')
    const approved = await ask('已放行的部署', 'deploy')
    db.updateTodo(approved.todo.id, { deployApprovedAt: Date.now() })

    web = createStandaloneServer({ core, runtime, log: quiet })
    const { port } = await web.listen(0)
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      localStorage.setItem('infinite-code:locale', 'zh')
      window.pageErrors = []
      addEventListener('error', e => pageErrors.push(String(e.message)))
    ` })
    await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 })
    const wait = (expr, label = expr) => waitFor(() => evaluate(`Boolean(${expr})`), 10000, label)
    const text = selector => evaluate(`document.querySelector(${q(selector)})?.innerText.trim() ?? null`)
    const still = async () => {
      await waitFor(() => evaluate(`document.getAnimations().every(a => a.playState !== 'running' || a.effect.getTiming().iterations === Infinity)`), 5000, 'animations')
      await settleFrames(evaluate, 3)
    }
    const key = async (name, code, windowsVirtualKeyCode, modifiers = 0) => {
      await still()
      for (const type of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: name, code, windowsVirtualKeyCode, modifiers })
    }
    const esc = () => key('Escape', 'Escape', 27)
    const layers = () => evaluate(`['.ic-drawer-backdrop', '.ic-deck-backdrop'].map(s => Boolean(document.querySelector(s + ':not(.is-closing)')))`)
    const go = async todo => {
      await evaluate('window.leaving = true') // the page being left must not answer for the next one
      await send('Page.navigate', { url: `http://127.0.0.1:${port}/?welcome=0&theme=light&todo=${todo.id}` })
      await wait(`!window.leaving && document.querySelector('.ic-drawer ${id('decision-notice')}')`, 'drawer with its decision')
      await still()
    }

    // ---- the desk over an open drawer: one Esc, one layer
    await go(second.todo)
    assert.equal(await text(id('drawer-desk-deploy')), null, 'not a deployment')
    await key('d', 'KeyD', 68, 4 | 8)
    await wait(`document.querySelector(${q(id('deck-active-card'))})`, 'desk open')
    assert.deepEqual(await layers(), [true, true])
    const shown = () => evaluate(`document.querySelector(${q(id('deck-active-card'))})?.dataset.cardId || ''`)
    const before = await shown()
    await key('}', 'BracketRight', 221, 4 | 8)
    await wait(`(document.querySelector(${q(id('deck-active-card'))})?.dataset.cardId || ${q(before)}) !== ${q(before)}`, 'the next-card shortcut works above the drawer')
    await esc()
    await wait(`!document.querySelector('.ic-deck-backdrop')`, 'Esc closes the desk')
    assert.deepEqual(await layers(), [true, false], 'and only the desk')
    await esc()
    await wait(`!document.querySelector('.ic-drawer-backdrop')`, 'Esc closes the drawer')
    assert.equal(db.getCard(first.card.id).status, 'open', 'nothing was answered on the way')

    // ---- a deployment that is not approved yet: the drawer says what an answer on the desk does, and it does
    await go(approved.todo)
    assert.equal(await text(id('drawer-desk-deploy')), null, 'approved before: nothing to warn about')
    await go(deploy.todo)
    assert.equal(await text(id('drawer-desk-deploy')), zh['card.deskDeployNote'])
    await evaluate(`document.querySelector('.ic-drawer ${id('decision-open-desk')}').click()`)
    await wait(`document.querySelector(${q(id('deck-active-card'))})?.dataset.cardId === ${q(deploy.card.id)}`, 'its own card on the desk')
    assert.equal(db.getTodo(deploy.todo.id).deployApprovedAt, 0)
    await evaluate(`document.querySelector(${q(id('deck-opt-q-1-opt-1'))}).click()`)
    await wait(`!document.querySelector(${q(id('deck-btn-submit'))}).disabled`, 'ready to submit')
    await evaluate(`document.querySelector(${q(id('deck-btn-submit'))}).click()`)
    await waitFor(() => db.getCard(deploy.card.id).status === 'resolved', 8000, 'answered on the desk')
    assert.ok(db.getTodo(deploy.todo.id).deployApprovedAt > 0, 'the answer approved the deployment, as the note says')
    assert.deepEqual(await evaluate('window.pageErrors'), [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await web?.close()
    await core.dispose()
    runtime.close()
    removeTempRoot(root)
  }
})
