// @tier render @area knowledge settings
// Real SQLite, RPC and Chromium. Only the language model is a deterministic adapter.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createDeferredGate, waitCssSettled, waitUntil } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop } from './helpers/real-render.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidence = process.env.IC_K540_EVIDENCE && evidenceOut('k540-visual')
const id = name => '[data-testid="' + name + '"]'
const scope = id('tidy-scope')
const start = id('btn-tidy-memories')
const preview = id('tidy-preview-panel')
const history = id('tidy-history')
const applied = history + ' > [data-outcome="applied"]'
const skipped = id('tidy-skipped')
const long = '观测说明。'.repeat(60)

function suggestions(text) {
  if (!text.includes('星图导出规范')) return []
  const ref = name => text.split('\n').find(line => line.includes(name)).match(/M\d+#[a-f\d]+/)[0]
  const merge = (a, b) => ({ op: 'merge', keep: ref(a), refs: [ref(a), ref(b)], reason: 'duplicate', why: '导出规范中的格式一致。' })
  return [
    merge('星图导出规范', '导出备忘'),
    merge('发布条件甲', '发布条件乙'),
    { op: 'retire', ref: ref('观测排期'), reason: 'done', why: '本期观测工作已结束。' },
    { op: 'retire', ref: ref('长期约束'), reason: 'stale', why: '检查受保护的约束。' },
  ]
}

function seed(db) {
  const project = db.createProject({ name: '星图' })
  const save = (title, content, extra) => db.saveMemory({ scope: 'project', scopeId: project.id, title, content, ...extra })
  const keep = save('星图导出规范', '导出星图使用 PNG。')
  const target = save('导出备忘', keep.content)
  save('发布条件甲', long + '只可预览')
  save('发布条件乙', long + '可执行')
  save('观测排期', '春季观测已完成。')
  save('长期约束', '[keep] 坐标单位使用角度。')
  save('图例', '标注星等。')
  const other = save('图层', '标明方向。')
  save('草案', '还未审核', { status: 'pending' })
  save('旧例', '此前已归档', { archived: true })
  return { keep, target, other, project: 'project:' + project.id }
}

function check(name, body, { noProject = false, lang = 'zh' } = {}) {
  renderTest(name, { skip: !binary && !evidence && '未找到 Chromium', timeout: 90000 }, async (signal, t) => {
    const { root, defer } = tempDir(t, 'ic-k540-render-')
    const gate = createDeferredGate({ open: true })
    const writes = createDeferredGate({ open: true })
    const calls = [], prompts = []
    let web, browser, page
    const adapter = {
      onUpdate(fn) { this.emit = fn },
      async createSession({ sessionId }) { return { sessionId } },
      async prompt(sessionId, text) {
        prompts.push(text)
        await gate.enter()
        this.emit({ sessionId, type: 'text.delta', text: JSON.stringify(suggestions(text)) })
        return { stopReason: 'end_turn' }
      },
    }
    const runtime = createSessionRuntime({ dataDir: root, log: {}, adapter, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }) })
    defer(() => runtime.close())
    const core = createCoreEngine({ dataDir: root, workspaceDir: root, runtime, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
    defer(() => core.dispose())
    await core.startupRecovery
    const db = core.db
    db.updateSettings({ onboardingCompleted: true })
    db.saveAgent({ id: 'agent-chief', name: '星图总管', modelConfigs: [{ harness: 'hermes-acp', model: 'atlas-flash' }] })
    const rows = noProject ? {} : seed(db)
    db.saveMemory({ scope: 'global', title: '全局独立', content: '全局正文' })
    db.saveMemory({ scope: 'agent', scopeId: 'agent-builder', title: '角色独立', content: '角色正文' })
    db.setKv('memory_tidy_runs', [{ runId: 'historic', outcome: 'empty', message: '旧版正文', operations: [] }])
    const dispatch = core.dispatchRpc
    core.dispatchRpc = async (name, input, opts) => {
      if (name.includes('tidy')) calls.push({ name, input })
      if ((name === 'tidy-memories' && !input.dryRun) || (name === 'rollback-memory-tidy' && input.confirm)) await writes.enter()
      return dispatch(name, input, opts)
    }
    web = createStandaloneServer({ core, runtime })
    defer(() => web.close())
    const { port } = await web.listen(0)
    const unwatch = killOnAbort(signal, () => [browser?.proc])
    try {
      browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
      page = await openPage(browser.debugPort)
      const { evaluate, send } = page
      const wait = expr => waitUntil(() => evaluate(expr), { label: expr, signal, timeoutMs: 12000 })
      const find = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
      const read = selector => evaluate(find(selector) + '.innerText')
      const shows = (selector, text = '') => wait(find(selector) + '?.innerText.includes(' + JSON.stringify(text) + ')')
      const click = async selector => {
        await wait('!!' + find(selector) + ' && !' + find(selector) + '.disabled')
        await evaluate(find(selector) + '.click()')
      }
      const select = async (selector, value) => {
        await evaluate(`(s => { s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })) })(${find(selector)})`)
        await wait(find(selector) + '?.value === ' + JSON.stringify(value))
      }
      const size = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, mobile: width < 860, deviceScaleFactor: 1 })
      const capture = async (name, selector) => {
        if (!evidence) return
        await evaluate(find(selector) + '.scrollIntoView({ block: "center", behavior: "instant" })')
        await waitCssSettled(evaluate, selector)
        mkdirSync(evidence, { recursive: true })
        const { data } = await send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(evidence, name + '.png'), Buffer.from(data, 'base64'))
      }
      await size(1360, 940)
      await send('Page.enable')
      await send('Page.addScriptToEvaluateOnNewDocument', { source: `
        localStorage.setItem('infinite-code:locale', '${lang}')
        window.errors = []
        window.addEventListener('error', e => errors.push(e.message))
        window.addEventListener('unhandledrejection', e => errors.push(String(e.reason)))
        const log = console.error
        console.error = (...args) => { errors.push(args.join(' ')); log(...args) }
      ` })
      const nav = lang === 'zh' ? '知识库' : 'Knowledge'
      const visit = async () => {
        await send('Page.navigate', { url: `http://127.0.0.1:${port}/?welcome=0&theme=${lang === 'zh' ? 'light' : 'dark'}` })
        await click('button.ic-sb-row[aria-label="' + nav + '"]')
        await shows(scope)
      }
      await visit()
      await body({ db, rows, calls, prompts, gate, writes, visit, evaluate, type: text => send('Input.insertText', { text }), wait, find, click, read, shows, select, size, capture })
      assert.deepEqual(await evaluate('errors'), [])
    } catch (error) {
      if (page) t.diagnostic(await page.evaluate('document.body.innerText.slice(0, 1500)').catch(() => ''))
      throw error
    } finally {
      gate.release()
      writes.release()
      unwatch()
      page?.close()
      await stop(browser?.proc)
    }
  })
}

check('无项目必须明选，单独读取旧回执不展示无归属正文', async ({ calls, evaluate, find, click, shows, select, read }) => {
  assert.equal(await evaluate(find(scope) + '.value'), '')
  assert.equal(await evaluate(find(start) + '.disabled'), true)
  assert.deepEqual(calls, [])
  await select(scope, 'global')
  await click(start)
  await shows(id('tidy-result'), 'No memories changed')
  assert.match(await read(id('tidy-coverage')), /Checked 1 of 1/)
  assert.deepEqual(calls.find(c => c.name === 'tidy-memories').input, { scope: 'global', dryRun: true, background: true })
  await click(id('btn-memory-history'))
  await click(history + ' > summary')
  await shows(history + ' > details')
  await select(id('tidy-outcome'), 'legacy')
  await shows(id('tidy-legacy'), 'Not recorded')
  assert.doesNotMatch(await read(history), /旧版正文/)
}, { noProject: true, lang: 'en' })

check('当前项目、全局和角色分开运行，忽略搜索与列表勾选，核对五项覆盖数及忙碌态', async ui => {
  const { db, rows, calls, prompts, gate, evaluate, find, click, shows, read, select, wait } = ui
  assert.equal(await evaluate(find(scope) + '.value'), rows.project)
  await click('[data-memory-id="' + rows.keep.id + '"] input')
  await evaluate(find('.ic-kb-search input') + '.focus()')
  await ui.type('星图导出规范')
  await wait('document.querySelectorAll(".ic-kb-item").length === 1')
  for (let i = 0; i < 200; i++) db.saveMemory({ scope: 'global', title: '独立记录' + i, content: '全局正文' })
  gate.close()
  await click(start)
  await gate.waitEntered()
  await shows(id('tidy-progress'), '正在分析记忆')
  await click(start)
  assert.equal(prompts.length, 1)
  assert.doesNotMatch(prompts[0], /角色正文|全局正文|草案|旧例/)
  const counts = () => evaluate('[...document.querySelectorAll(".ic-tidy-coverage dd")].map(el => Number(el.textContent))')
  assert.deepEqual(await counts(), [10, 8, 8, 1, 0])
  assert.match(await read(id('tidy-coverage')), /列表搜索未使用，勾选未使用/)
  await select(scope, 'global')
  await wait('!' + find(id('tidy-progress')))
  await click(start)
  await shows('.ic-memory-alert', '另一范围正在整理')
  assert.equal(await evaluate('!!' + find(id('tidy-coverage'))), false)
  await select(scope, rows.project)
  await shows(id('tidy-progress'), '正在分析记忆')
  gate.release()
  await shows(preview, '建议归档 2 条')
  await select(scope, 'global')
  await click(start)
  await shows(id('tidy-result'), '另有 1 条未检查')
  assert.deepEqual(await counts(), [201, 201, 200, 0, 1])
  assert.match(prompts.at(-1), /全局正文/)
  assert.doesNotMatch(prompts.at(-1), /角色正文|发布条件甲/)
  await select(scope, 'agent:agent-builder')
  await click(start)
  await shows(id('tidy-result'), '不足 2 条')
  assert.deepEqual(await counts(), [1, 1, 1, 0, 0])
  assert.doesNotMatch(await read('.ic-kb-page'), /全局正文|星图导出规范|201 条/)
  assert.deepEqual(calls.filter(c => c.name === 'tidy-memories').at(-1).input,
    { scope: 'agent', scopeId: 'agent-builder', dryRun: true, background: true })
  assert.ok(calls.filter(c => c.name === 'get-memory-tidy-status').every(c => c.input.scope))
  await click('button.ic-sb-row[aria-label="设置"]')
  await click(id('settings-tab-memory'))
  await shows(id('tidy-open-center'))
  await click(id('tidy-open-center'))
  await shows(start)
  assert.equal(await evaluate(find(scope) + '.value'), 'agent:agent-builder')
  await click(id('tidy-last'))
  await shows(id('tidy-result'), '不足 2 条')
  assert.deepEqual(await counts(), [1, 1, 1, 0, 0])
})

check('逐项核对来源、反例与长文尾部，冲突拒绝整份快照，过期原文关闭', async ui => {
  const { db, rows, calls, click, shows, read, wait, find, evaluate, capture, select } = ui
  await click(start)
  await shows(preview, '建议归档 2 条')
  assert.doesNotMatch(await read('.ic-kb-page'), /全局正文|角色正文/)
  assert.equal(await evaluate('document.querySelectorAll(\'' + skipped + '\').length'), 2)
  await click(id('tidy-proof') + ' > summary')
  await shows(id('tidy-proof'), '来源与修订')
  const proof = await read(id('tidy-proof'))
  for (const s of ['duplicate', 'tidy-evidence-v1', '来源与修订', rows.keep.id, rows.target.id, '反例检查', '影响范围']) assert.ok(proof.includes(s), s)
  await click(skipped + ' > summary')
  await shows(skipped, '[300, 304)')
  const detail = await read(skipped)
  for (const s of ['full_text_conflict', '禁止合并', '[300, 304)', '权限', '提示词仅含片段']) assert.ok(detail.includes(s), s)
  assert.equal(calls.some(c => c.name === 'get-memory-tidy-evidence'), false)
  await click(skipped + ' ' + id('tidy-full-text') + ' summary')
  await shows(id('tidy-originals'), '只可预览')
  assert.deepEqual(await evaluate('[...document.querySelectorAll(".ic-tidy-body mark")].map(el => el.textContent)'), ['只可预览', '可执行'])
  await capture('tail-difference', skipped)
  await click(skipped + ' ' + id('tidy-full-text') + ' summary')
  await wait('!' + find(id('tidy-originals')))
  await click('.ic-tidy-op:nth-child(2) input')
  db.saveMemory({ id: rows.other.id, content: '另一次编辑' })
  await click(id('tidy-apply'))
  await shows(id('tidy-result'), '整批被拒')
  assert.equal(await evaluate('!!' + find(id('tidy-apply'))), false)
  const confirm = calls.find(c => c.name === 'tidy-memories' && !c.input.dryRun)
  assert.ok(confirm.input.planId)
  assert.deepEqual(confirm.input.indices, [0])
  assert.equal(db.getMemory(rows.target.id).archivedAt, 0)
  await click(id('tidy-result') + ' > button')
  await shows(preview)
  db.saveMemory({ id: rows.target.id, content: '资料已更新' })
  await click(id('tidy-proof') + ' > summary')
  await click(id('tidy-proof') + ' ' + id('tidy-full-text') + ' summary')
  await shows(id('tidy-result'), '来源或修订不可用')
  assert.equal(await evaluate('!!' + find(id('tidy-originals'))), false)
  await click(id('btn-memory-history'))
  await click(history + ' > summary')
  await select(id('tidy-outcome'), 'rejected')
  await shows(history + ' > [data-outcome="rejected"]', '整批被拒')
  assert.doesNotMatch(await read(history), /全局正文|旧版正文/)
})

check('重新进入可按批次复核历史，先预览再撤销，后续编辑阻挡覆盖并单列补偿提案', async ui => {
  const { db, rows, calls, writes, visit, click, shows, read, wait, find, evaluate, capture, size } = ui
  const apply = async () => {
    await click(start)
    await shows(preview, '建议归档 2 条')
    await click(id('tidy-apply'))
    await shows(id('tidy-result'), '已归档 2 条')
    assert.deepEqual(db.getMemory(rows.keep.id).mergedFrom, [rows.target.id])
  }
  const review = async () => {
    await click(id('btn-memory-history'))
    await click(history + ' > summary')
    await click(applied + ' > summary')
    await click(applied + ' ' + id('tidy-batch'))
    await wait(find(history) + '.querySelectorAll(":scope > details").length === 2')
    await click(applied + ':not([open]) > summary')
    await click(applied + ' ' + id('tidy-audit') + ' summary')
    const text = await read(applied)
    for (const s of ['归档', '手动预览', 'user', '引擎', '请求模型', '实际模型', '预算', '星图总管', '终态', '停机证据', '校验证据']) assert.ok(text.includes(s), s)
    await click(applied + ' ' + skipped + ' > summary')
    assert.match(await read(applied), /full_text_conflict/)
    await click(applied + ' ' + id('tidy-rollback'))
    await shows(id('tidy-versions'), '恢复后来源')
    const versions = await read(id('tidy-versions'))
    for (const s of [rows.target.id, rows.keep.id, rows.keep.title, '当前来源', '→ #', '恢复为未归档']) assert.ok(versions.includes(s), s)
    assert.ok(db.getMemory(rows.target.id).archivedAt)
  }
  await apply()
  await visit()
  await review()
  await capture('restore-preview', id('tidy-versions'))
  writes.close()
  await click(id('tidy-rollback-confirm'))
  await writes.waitEntered(2)
  await wait(find(id('tidy-rollback-confirm')) + '.getAttribute("aria-busy") === "true"')
  await click(id('tidy-rollback-confirm'))
  writes.release()
  await shows(id('tidy-rolled-back'), '已撤销整批变更')
  await shows(history + ' > [data-outcome="rolled_back"]')
  assert.deepEqual(db.getMemory(rows.keep.id).mergedFrom, [])
  assert.equal(db.getMemory(rows.target.id).archivedAt, 0)
  const undo = calls.filter(c => c.name === 'rollback-memory-tidy')
  assert.equal(undo.length, 2)
  assert.equal(undo[0].input.batchId, undo[1].input.batchId)
  assert.ok(undo[1].input.confirm && undo[1].input.rollbackPlanId)
  await click(id('btn-memory-history'))
  await apply()
  await review()
  db.saveMemory({ id: rows.keep.id, content: '保留用户后续编辑。' })
  await click(id('tidy-rollback-confirm'))
  await shows(id('tidy-blockers'), '补偿提案')
  assert.match(await read(id('tidy-blockers')), /later_edit/)
  assert.ok((await read(id('tidy-blockers'))).includes(rows.keep.id))
  assert.equal(db.getMemory(rows.keep.id).content, '保留用户后续编辑。')
  assert.ok(db.getMemory(rows.target.id).archivedAt)
  await shows(history + ' > [data-outcome="compensation_proposed"]')
  await size(390, 844)
  await wait('innerWidth === 390')
  await shows('.ic-kb-gov-row .ic-badge')
  assert.ok(await evaluate('[...document.querySelectorAll(".ic-kb-gov-row .ic-badge")].every(el => el.scrollWidth <= el.clientWidth)'))
  await capture('rollback-conflict', id('tidy-blockers'))
  assert.ok(await evaluate('document.querySelector(".ic-kb-page").scrollWidth <= document.querySelector(".ic-kb-page").clientWidth + 1'))
})


check('确认响应中断后只查原运行，不重发写操作，英文暗色界面可核对归档凭据', async ui => {
  const { calls, rows, db, evaluate, click, read, shows, capture, wait, find } = ui
  await click(start)
  await shows(preview, 'Review 2 memories')
  await click(id('tidy-audit') + ' summary')
  await shows(id('tidy-audit'), 'Actual model')
  await click(id('tidy-proof') + ' summary')
  await shows(id('tidy-proof'), 'Sources and revisions')
  await capture('english-audit', id('tidy-audit'))
  // Drop only the response, after the server has committed the real transaction.
  await evaluate(`(() => {
    const original = window.fetch
    window.fetch = async (url, opts) => {
      const response = await original(url, opts)
      if (url === '/api/rpc/tidy-memories' && JSON.parse(opts.body).input.dryRun === false) {
        await response.text()
        throw new TypeError('lost receipt')
      }
      return response
    }
  })()`)
  await click(id('tidy-apply'))
  await shows(id('tidy-result'), 'Archived 2 memories')
  const writes = calls.filter(c => c.name === 'tidy-memories' && !c.input.dryRun)
  assert.equal(writes.length, 1)
  assert.ok(writes[0].input.planId)
  const run = db.listMemoryTidyRuns({ outcome: 'applied' })[0]
  assert.ok(calls.some(c => c.name === 'get-memory-tidy-status' && c.input.runId === run.runId && c.input.scope === run.scope))
  await wait('!' + find('[data-memory-id="' + rows.target.id + '"]'))
  assert.doesNotMatch(await read('.ic-kb-page'), /Confirmation response lost/)
  await click(id('tidy-proof') + ' summary')
  await click(id('tidy-proof') + ' ' + id('tidy-full-text') + ' summary')
  await shows(id('tidy-originals'), '导出星图使用 PNG。')
  await click(id('tidy-proof') + ' summary')
  await wait('!' + find(id('tidy-originals')))
}, { lang: 'en' })
