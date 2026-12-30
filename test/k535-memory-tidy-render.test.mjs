// @tier render @area knowledge
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop } from './helpers/real-render.mjs'
import { createDeferredGate, waitCssSettled, waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidence = process.env.IC_K535_EVIDENCE && evidenceOut('k535-visual')

renderTest('记忆整理 · 跨页进度、终止、错误与预览确认', {
  skip: !binary && !evidence && '未找到 Chromium', timeout: 60000,
}, async (signal, t) => {
  const { root, defer } = tempDir(t, 'ic-k535-render-')
  const gate = createDeferredGate()
  let web, browser, page
  let mode = 'wait'
  const adapter = {
    onUpdate(fn) { this.emit = fn },
    async createSession({ sessionId }) { return { sessionId } },
    async prompt(sessionId, text) {
      await gate.enter()
      if (mode === 'cancelled') return { stopReason: 'cancelled' }
      const ref = title => text.split('\n').find(line => line.includes(title)).match(/M\d+#[\da-f]+/)[0]
      const keep = ref('星图导出规范')
      const ops = [
        { op: 'merge', refs: [keep, ref('导出格式备忘')], keep, reason: 'duplicate', why: '两条都规定导出星图使用 PNG。' },
        { op: 'retire', ref: ref('春季观测排期'), reason: 'done', why: '快照已注明春季观测结束。' },
      ]
      this.emit({ sessionId, type: 'text.delta', text: mode === 'invalid' ? 'invalid' : JSON.stringify(ops) })
      return { stopReason: 'end_turn' }
    },
    async cancel() { mode = 'cancelled'; gate.release() },
  }
  const runtime = createSessionRuntime({ dataDir: root, log: {}, adapter, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }) })
  defer(() => runtime.close())
  const core = createCoreEngine({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
  defer(() => core.dispose())
  await core.startupRecovery
  core.db.updateSettings({ onboardingCompleted: true })
  core.db.saveAgent({ id: 'agent-chief', name: '星图总管', modelConfigs: [{ harness: 'hermes-acp', model: 'atlas-flash', effort: 'high' }] })
  const project = core.db.createProject({ name: '星图' })
  for (const [title, content] of [
    ['星图导出规范', '导出星图使用 PNG，保留透明背景。'], ['导出格式备忘', '导出星图使用 PNG，保留透明背景。'],
    ['春季观测排期', '春季观测已结束。'], ['观测地点', '在地图上显示经纬度。'],
    ['图例标注', '亮度以星等标记。'], ['夜间观测', '默认启用暗色。'],
    ['坐标格式', '赤经以小时显示。'], ['预览缩放', '双击恢复原始比例。'],
  ]) core.db.saveMemory({ scope: 'project', scopeId: project.id, title, content, category: 'convention' })
  web = createStandaloneServer({ core, runtime })
  defer(() => web.close())
  const { port } = await web.listen(0)
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openPage(browser.debugPort)
    const { evaluate, send } = page
    const wait = expr => waitUntil(() => evaluate(expr), { label: expr, signal, timeoutMs: 12000 })
    const click = expr => evaluate(`(${expr}).click(), true`)
    const capture = async (name, selector) => {
      if (!evidence) return
      await waitCssSettled(evaluate, selector)
      mkdirSync(evidence, { recursive: true })
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(evidence, name + '.png'), Buffer.from(data, 'base64'))
    }
    await send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, mobile: false, deviceScaleFactor: 1 })
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: `
      localStorage.setItem('infinite-code:locale', new URLSearchParams(location.search).get('lang') || 'zh')
      window.byId = id => document.querySelector('[data-testid="' + id + '"]')
      window.nav = (...labels) => [...document.querySelectorAll('button.ic-sb-row')].find(b => labels.includes(b.getAttribute('aria-label')))
      window.memoryTab = () => [...document.querySelectorAll('[role="tab"]')].find(b => /^(记忆|Memory)/.test(b.innerText.trim()))
      window.errors = []
      window.addEventListener('error', e => errors.push(e.message))
      window.addEventListener('unhandledrejection', e => errors.push(String(e.reason)))
      const log = console.error
      console.error = (...args) => { errors.push(args.join(' ')); log(...args) }
    ` })
    const knowledge = async () => {
      await wait(`!!nav('知识库', 'Knowledge')`)
      await click(`nav('知识库', 'Knowledge')`)
      await wait(`byId('btn-tidy-memories')?.disabled === false`)
      const hints = await evaluate("document.querySelector('.ic-kb-hints').innerText")
      if (await evaluate("document.documentElement.lang.startsWith('en')")) {
        assert.match(hints, /Documents start with a limited summary/)
        assert.match(hints, /Settings and Knowledge share the same memories/)
      } else {
        assert.match(hints, /文档默认只提供限长摘要/)
        assert.match(hints, /设置与知识库共用同一份记忆/)
      }
    }
    const settings = async () => {
      await click(`nav('设置', 'Settings')`)
      await wait('!!memoryTab()')
      await click('memoryTab()')
      await wait(`!!document.querySelector('.ic-memory-record')`)
    }
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?welcome=0&theme=light&lang=zh` })
    await knowledge()
    await click("byId('btn-tidy-memories')")
    await gate.waitEntered()
    await wait(`byId('tidy-progress')?.innerText.includes('正在分析记忆')`)
    const progress = await evaluate("byId('tidy-progress').innerText")
    for (const text of ['8 条候选', '星图总管', 'agent-chief', 'atlas-flash', 'hermes-acp', 'high', '耗时', '180 秒', '终止整理']) {
      assert.ok(progress.includes(text), text + ' in ' + progress)
    }
    await click("byId('btn-tidy-memories')")
    assert.equal(await evaluate("document.activeElement === byId('tidy-progress')"), true)
    assert.equal(gate.enteredCount, 1)
    await wait("byId('tidy-progress')?.innerText.match(/耗时 [1-9]/) != null")
    await capture('after-progress', '[data-testid="tidy-progress"]')
    await settings()
    await wait("byId('tidy-progress')?.innerText.includes('正在分析记忆')")
    await capture('after-settings', '.ic-memory-settings')
    await click("byId('tidy-cancel')")
    await wait("byId('tidy-result')?.innerText.includes('已终止整理')")
    assert.match(await evaluate("byId('tidy-result').innerText"), /未修改任何记忆/)
    assert.equal(core.db.getKv('maintenance_turns'), null)
    assert.equal(core.db.listMemories({ archived: 'exclude' }).length, 8)

    mode = 'invalid'
    await click("byId('settings-tidy-memories')")
    await wait("byId('tidy-result')?.innerText.includes('无法读取整理结果')")
    assert.match(await evaluate("byId('tidy-result').innerText"), /未修改任何记忆/)
    assert.equal(core.db.listMemories({ archived: 'exclude' }).length, 8)
    mode = 'preview'
    await click("byId('settings-tidy-memories')")
    await wait("!!byId('tidy-preview-panel')")
    await knowledge()
    await wait("!!byId('tidy-preview-panel')")
    assert.equal(core.db.listMemories({ archived: 'exclude' }).length, 8)
    const why = ['归档', '内容重复', '事项已完成', '两条都规定导出星图使用 PNG。', '快照已注明春季观测结束。', '星图导出规范', '导出格式备忘', '春季观测排期', 'mem-', 'atlas-flash']
    const check = async id => {
      const text = await evaluate(`byId('${id}').innerText`)
      for (const part of why) assert.ok(text.includes(part), part + ' in ' + text)
    }
    await check('tidy-preview-panel')
    await capture('after-preview', '[data-testid="tidy-preview-panel"]')
    await click("byId('tidy-apply')")
    await wait("byId('tidy-result')?.innerText.includes('已归档 2 条')")
    await check('tidy-result')
    assert.equal(gate.enteredCount, 3, 'no second turn on confirmation')
    assert.equal(core.db.listMemories({ archived: 'exclude' }).length, 6)
    await click("byId('btn-memory-history')")
    await wait("!!byId('tidy-history')")
    await click("byId('tidy-history').querySelector('summary')")
    await wait("!!byId('tidy-history').querySelector(':scope > details > summary')")
    await click("byId('tidy-history').querySelector(':scope > details > summary')")
    await check('tidy-history')
    assert.deepEqual(await evaluate('errors'), [])

    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?welcome=0&theme=dark&lang=en` })
    await wait("!!nav('Knowledge') && document.documentElement.lang.startsWith('en')")
    await knowledge()
    gate.close()
    mode = 'wait'
    await click("byId('btn-tidy-memories')")
    await wait("byId('tidy-progress')?.innerText.includes('Analyzing memories')")
    await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, mobile: true, deviceScaleFactor: 1 })
    await wait("innerWidth === 390 && !!byId('tidy-cancel')")
    await waitCssSettled(evaluate, '[data-testid="tidy-progress"]')
    assert.ok(await evaluate(`['tidy-progress','tidy-cancel'].every(id => {
      const el = byId(id), r = el.getBoundingClientRect()
      return r.width > 0 && r.left >= 0 && r.right <= innerWidth && el.scrollWidth <= el.clientWidth + 1
    })`))
    await click("byId('tidy-cancel')")
    await wait("byId('tidy-result')?.innerText.includes('Cleanup stopped. No memories changed.')")
    assert.deepEqual(await evaluate('errors'), [])
  } catch (err) {
    if (page) t.diagnostic(await page.evaluate('document.body.innerText.slice(0, 850)').catch(() => ''))
    throw err
  } finally {
    gate.release()
    unwatch()
    page?.close()
    await stop(browser?.proc)
  }
})
