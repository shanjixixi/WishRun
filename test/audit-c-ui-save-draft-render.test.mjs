// @tier render @area knowledge topics
// #532 Hold successful HTTP answers after the real write. Requests are counted at entry, even before React renders busy.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { COMPOSER_DRAFT_STORAGE_KEY } from '../frontend/src/lib/composer-draft.js'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { waitCssSettled } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { closePageServer } from './helpers/render-matrix.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const binary = findChromium()
const phase = process.env.IC_K532_EVIDENCE
const out = ['before', 'after'].includes(phase) && evidenceOut('k532-visual')
const q = JSON.stringify

function hooks(key, topicId) {
  localStorage.setItem('infinite-code:locale', 'zh')
  window.errors = []
  addEventListener('error', e => errors.push(e.message))
  addEventListener('unhandledrejection', e => errors.push(String(e.reason)))
  const log = console.error
  console.error = (...args) => { errors.push(String(args[0])); log(...args) }
  window.at = id => document.querySelector('[data-testid="' + id + '"]')
  window.editor = () => at('kb-doc-modal') || at('kb-memory-modal')
  window.submit = () => editor().querySelector('button[type=submit]')
  window.composer = () => at('chat-composer-input')
  window.draft = () => JSON.parse(localStorage.getItem(key) || '{}')[topicId]
  window.put = (field, value) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const original = window.fetch
  window.calls = []
  window.hold = false
  window.refuse = false
  const gates = []
  window.release = () => { window.hold = false; gates.splice(0).forEach(open => open()) }
  window.fetch = async (url, init) => {
    const name = String(url).split('/').pop()
    if (!['save-document', 'save-memory', 'send-topic-message'].includes(name)) return original(url, init)
    const call = { name, input: JSON.parse(init.body).input }
    calls.push(call)
    const res = window.refuse
      ? Response.json({ ok: false, error: '暂时无法保存' }, { status: 409 })
      : await original(url, init)
    call.status = res.status
    if (window.hold) await new Promise(open => gates.push(open))
    return res
  }
}

function scenario(name, body) {
  renderTest('#532 ' + name, { skip: !binary && !out && '未找到 Chromium 或 Chrome' }, async signal => {
    const root = makeTempRoot('ic-k532-render-')
    const pages = []
    let web, browser, turn
    const runtime = createSessionRuntime({
      dataDir: root, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }),
      adapter: {
        onUpdate() { return () => {} },
        async createSession({ sessionId }) { return { sessionId } },
        prompt() { turn = Promise.withResolvers(); return turn.promise },
        async cancel() { turn?.resolve({ stopReason: 'cancelled' }) },
      },
    })
    const core = createCoreEngine({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
    const unwatch = killOnAbort(signal, () => [browser?.proc])
    try {
      await core.startupRecovery
      const { db } = core
      db.updateSettings({ onboardingCompleted: true })
      const project = db.createProject({ name: '星图', autoDispatch: false })
      const topic = db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
      web = createStandaloneServer({ core, runtime })
      const { port } = await web.listen(0)
      browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
      const open = async () => {
        const page = await openPage(browser.debugPort, { newTab: pages.length > 0 })
        pages.push(page)
        const { send, evaluate } = page
        const wait = expr => waitFor(() => evaluate(`Boolean(${expr})`), expr)
        await send('Page.enable')
        await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, mobile: false, deviceScaleFactor: 1 })
        await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
        await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${hooks})(${q(COMPOSER_DRAFT_STORAGE_KEY)}, ${q(topic.id)})` })
        await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=light&welcome=0&topic=${topic.id}` })
        const ready = "document.querySelector('[data-ic-ready=true]') && composer()"
        await wait(ready)
        const reload = async () => {
          assert.deepEqual(await evaluate('errors'), [])
          await evaluate('window.oldPage = true')
          await send('Page.reload')
          await wait('!window.oldPage && ' + ready)
        }
        const shot = async (scene, selector) => {
          if (!out) return
          await waitCssSettled(evaluate, selector, { signal })
          await evaluate(`document.querySelector(${q(selector)}).style.outline = '2px solid #c87514'`)
          const { data } = await send('Page.captureScreenshot', { format: 'png' })
          await evaluate(`document.querySelector(${q(selector)}).style.outline = ''`)
          mkdirSync(out, { recursive: true })
          writeFileSync(join(out, `k532-${scene}-${phase}.png`), Buffer.from(data, 'base64'))
        }
        return { send, evaluate, wait, reload, shot }
      }
      await body(await open(), db, open)
      for (const page of pages) assert.deepEqual(await page.evaluate('errors'), [])
    } finally {
      unwatch()
      turn?.resolve({ stopReason: 'cancelled' })
      if (web) await closePageServer(web, pages, signal).catch(() => {})
      for (const page of pages) page.close()
      await stop(browser?.proc)
      runtime.close()
      core.dispose()
      removeTempRoot(root)
    }
  })
}

async function newEntry({ evaluate, wait }, kind, title, content) {
  const doc = kind === 'document'
  await evaluate("document.querySelector('.ic-sb-foot [aria-label=知识库]').click()")
  await wait("at('kb-tab-documents')")
  await evaluate(`at('kb-tab-${doc ? 'documents' : 'memories'}').click()`)
  const add = doc ? 'kb-btn-new-document' : 'kb-btn-add-memory'
  await wait(`at('${add}')`)
  await evaluate(`at('${add}').click()`)
  await wait('editor()')
  await evaluate(`put(editor().querySelector('input'), ${q(title)}); put(editor().querySelector('textarea'), ${q(content)}); window.hold = true`)
  await waitCssSettled(evaluate, '.ic-modal button[type=submit]')
}

for (const kind of ['document', 'memory']) {
  const doc = kind === 'document'
  const title = doc ? '离线地图使用说明' : '离线地图坐标约定'
  const content = doc ? '下载地图后可以离线查看已标记的观测点。' : '观测点统一使用十进制度数记录经纬度，保留六位小数。'
  const rows = db => (doc ? db.listDocuments() : db.listMemories()).filter(row => row.title === title)

  scenario(`A08 ${kind} · 慢回执期间再点一次只写入一条，按钮不跳宽`, async (page, db) => {
    const { evaluate, wait, shot } = page
    await newEntry(page, kind, title, content)
    const width = await evaluate('submit().getBoundingClientRect().width')
    await evaluate('submit().click()')
    await wait('calls[0]?.status === 200')
    await evaluate('submit().click()')
    await wait('calls.every(c => c.status)')
    const busy = await evaluate("[submit().ariaBusy, submit().ariaDisabled, !!submit().querySelector('.ic-spin'), submit().getBoundingClientRect().width]")
    if (doc) await shot('a08-busy', '.ic-modal button[type=submit]')
    const count = rows(db).length
    await evaluate('release()')
    await wait(`!editor() && [...document.querySelectorAll('.ic-kb-row-title')].filter(x => x.textContent === ${q(title)}).length === ${count}`)
    await shot('a08-' + kind, `[data-testid=kb-${kind}-list]`)
    assert.deepEqual(await evaluate('calls.map(c => [c.name, c.status])'), [[`save-${kind}`, 200]], `SQLite: ${count}`)
    assert.equal(count, 1)
    assert.deepEqual(busy, ['true', 'true', true, width])
  })

  scenario(`A08 ${kind} · 同轮提交防重，失败后回车紧接点击可重试且只保存一次`, async (page, db) => {
    const { send, evaluate, wait } = page
    await newEntry(page, kind, title, content)
    await evaluate('window.refuse = true; submit().form.requestSubmit(); submit().form.requestSubmit()')
    await wait('calls[0]?.status === 409')
    assert.equal(await evaluate('calls.length'), 1)
    await wait("submit().ariaBusy === 'true'")
    await evaluate('release()')
    await wait("submit().ariaBusy === 'false' && !submit().ariaDisabled")
    assert.equal(await evaluate("editor().querySelector('textarea').value"), content)
    assert.equal(rows(db).length, 0)
    await evaluate("window.refuse = false; window.hold = true; editor().querySelector('input').focus()")
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
    await send('Input.dispatchKeyEvent', { ...key, type: 'keyDown', text: '\r' })
    await send('Input.dispatchKeyEvent', { ...key, type: 'keyUp' })
    assert.equal(await evaluate('calls.length'), 2)
    await evaluate('submit().click()')
    await wait('calls[1]?.status === 200')
    await evaluate('release()')
    await wait('!editor()')
    assert.deepEqual(await evaluate('calls.map(c => c.status)'), [409, 200])
    assert.equal(rows(db).length, 1)
  })
}

scenario('A09 · 首次保存期间继续写，保留正文并更新原记录', async (page, db) => {
  const { evaluate, wait, shot } = page
  await newEntry(page, 'document', '观测日志', 'first')
  await evaluate('submit().click()')
  await wait('calls[0]?.status === 200')
  const [{ id }] = db.listDocuments()
  assert.equal(db.getDocument(id).content, 'first')
  await evaluate("put(editor().querySelector('textarea'), 'second')")
  await wait("editor().querySelector('textarea').value === 'second'")
  await evaluate('release()')
  await wait("document.querySelector('.ic-kb-row-title')?.textContent === '观测日志' && editor()?.dataset.presence !== 'closing'")
  await shot('a09-editor', await evaluate('!!editor()') ? '.ic-modal textarea' : '[data-testid=kb-document-list]')
  assert.equal(await evaluate("editor()?.querySelector('textarea')?.value"), 'second')
  await wait("submit().ariaBusy === 'false'")
  await evaluate('submit().click()')
  await wait('!editor()')
  assert.deepEqual(await evaluate('calls.map(c => [c.status, c.input.id || null, c.input.content])'), [[200, null, 'first'], [200, id, 'second']])
  assert.deepEqual(db.listDocuments().map(d => d.id), [id])
  assert.equal(db.getDocument(id).content, 'second')
})

scenario('A09 · 关闭后重开的新建窗口不接收上次保存的 ID', async (page, db) => {
  const { evaluate, wait } = page
  await newEntry(page, 'document', '第一篇', 'first')
  await evaluate('submit().click()')
  await wait('calls[0]?.status === 200')
  await evaluate("editor().querySelector('.ic-modal-head button').click()")
  await wait('!editor()')
  await evaluate("at('kb-btn-new-document').click()")
  await wait('editor()')
  await evaluate("put(editor().querySelector('input'), '第二篇'); put(editor().querySelector('textarea'), 'second')")
  await evaluate('release()')
  await wait("document.querySelector('.ic-kb-row-title')?.textContent === '第一篇' && editor()?.dataset.presence !== 'closing'")
  assert.equal(await evaluate("editor()?.querySelector('textarea')?.value"), 'second')
  await evaluate('submit().click()')
  await wait('!editor()')
  assert.deepEqual(db.listDocuments().map(d => db.getDocument(d.id).content).sort(), ['first', 'second'])
})

const sendMessage = "document.querySelector('button.ic-send-btn').click()"
scenario('A10 · A 发送后，B 的未发送草稿在刷新后仍在', async (a, db, open) => {
  const b = await open()
  await a.evaluate("put(composer(), 'SEND-A')")
  await b.wait("draft()?.text === 'SEND-A'")
  await b.evaluate("put(composer(), 'B-NEVER-SENT')")
  await a.wait("draft()?.text === 'B-NEVER-SENT' && composer().value === 'SEND-A'")
  await a.evaluate(sendMessage)
  await a.wait("calls[0]?.status === 200 && composer().value === ''")
  assert.equal(await a.evaluate('calls[0].input.content'), 'SEND-A')
  const before = await b.evaluate('[composer().value, draft()?.text]')
  await b.reload()
  await b.shot('a10-reload', '[data-testid=chat-composer-input]')
  const after = await b.evaluate('[composer().value, draft()?.text]')
  const kept = ['B-NEVER-SENT', 'B-NEVER-SENT']
  assert.deepEqual({ before, after }, { before: kept, after: kept })
  assert.equal(await a.evaluate('composer().value'), '')
})

scenario('A10 · 另一标签后来写入的相同文字属于新的草稿版本', async (a, db, open) => {
  const b = await open()
  await a.evaluate("put(composer(), '相同文字')")
  await b.wait("draft()?.text === '相同文字' && Date.now() > draft().updatedAt")
  const stamp = await a.evaluate('draft().updatedAt')
  await b.evaluate("put(composer(), '相同文字')")
  await a.wait(`draft()?.updatedAt > ${stamp}`)
  const latest = await a.evaluate('draft()')
  await a.evaluate(sendMessage)
  await a.wait("calls[0]?.status === 200 && composer().value === ''")
  assert.deepEqual(await a.evaluate('draft()'), latest)
})

scenario('A10 · 另一标签只读恢复草稿，发送后原文不复活', async (a, db, open) => {
  await a.evaluate("put(composer(), 'SEND-A')")
  await a.wait("draft()?.text === 'SEND-A'")
  const b = await open()
  await b.wait("composer().value === 'SEND-A'")
  await a.evaluate(sendMessage)
  await a.wait("calls[0]?.status === 200 && composer().value === ''")
  await b.reload()
  assert.deepEqual(await b.evaluate('[composer().value, !!draft()]'), ['', false])
})

scenario('A10 · 单标签发送失败恢复，重试成功后清空且刷新不复活', async a => {
  await a.evaluate("window.refuse = true; put(composer(), 'SEND-A')")
  await a.wait("draft()?.text === 'SEND-A'")
  await a.evaluate(sendMessage)
  await a.wait("calls[0]?.status === 409 && composer().value === 'SEND-A' && draft()?.text === 'SEND-A'")
  await a.evaluate('window.refuse = false; ' + sendMessage)
  await a.wait("calls[1]?.status === 200 && composer().value === '' && !draft()")
  await a.reload()
  assert.equal(await a.evaluate('composer().value'), '')
  assert.equal(await a.evaluate('!!draft()'), false)
})
