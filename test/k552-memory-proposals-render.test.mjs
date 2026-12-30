// @tier render @area knowledge settings
// The clock and tool-free adapter are controlled. All proposals, evidence and decisions go through the kernel.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { waitCssSettled, waitUntil } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop } from './helpers/real-render.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const binary = findChromium()
const evidence = process.env.IC_K552_EVIDENCE && evidenceOut('k552-visual')
const id = name => '[data-testid="' + name + '"]'
const scope = id('tidy-scope')
const day = 86400000

function check(width, theme, lang, body, scenario = '空闲提案') {
  const phone = width < 860
  const tag = (phone ? 'phone-' : 'desktop-') + theme
  renderTest(scenario + ' · ' + tag + ' · ' + lang, { skip: !binary && !evidence && '未找到 Chromium', timeout: 90000 }, async (signal, t) => {
    const { root, defer } = tempDir(t, 'ic-k552-render-')
    let now = Date.now() - 44 * day, web, browser, page
    const adapter = {
      gatesAllTools: true,
      onUpdate(fn) { this.emit = fn },
      async createSession({ sessionId }) { return { sessionId } },
      async prompt(sessionId, text) {
        const rows = JSON.parse(text.split('\n').at(-1))
        const choices = rows.filter(row => row.kind === 'correction').map(({ ref }) => ({ op: 'add', ref }))
        const keep = rows.find(r => r.title === '星图导出')
        const other = rows.find(r => r.title === '导出备忘')
        if (keep && other) choices.push({ op: 'merge', keep: keep.ref, ref: other.ref })
        this.emit({ sessionId, type: 'text.delta', text: JSON.stringify(choices) })
        return { stopReason: 'end_turn' }
      },
    }
    const runtime = createSessionRuntime({ dataDir: root, adapter, log: {}, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }) })
    defer(() => runtime.close())
    const core = createCoreEngine({ dataDir: root, workspaceDir: root, runtime, clock: () => now, schedulePollMs: 0,
      startupRecovery: false, log: {}, emitEvent(type, data) { web?.broadcast({ type, data }) } })
    defer(() => core.dispose())
    const db = core.db
    db.updateSettings({ onboardingCompleted: true })
    db.saveAgent({ id: 'agent-chief', name: '星图总管', modelConfigs: [{ harness: 'hermes-acp', model: 'atlas-flash' }] })
    const projectId = db.createProject({ name: '星图' }).id
    const topic = db.createTopic({ projectId, title: '星图导出' })
    const correct = content => db.appendTopicMessage(topic.id, { content: '纠正：' + content })
    const save = (title, content) => db.saveMemory({ scope: 'project', scopeId: projectId, title, content },
      { actor: 'user', actorKind: 'user', source: 'ui' })
    const guide = save('星图导出', '导出星图使用 PNG。')
    const round = async outcome => {
      now += 7 * day
      await core.orchestrator.tickMemoryProposals()
      now += 60000
      const run = await core.orchestrator.tickMemoryProposals()
      assert.equal(run?.outcome, outcome)
      return run
    }
    const calls = []
    const dispatch = core.dispatchRpc
    core.dispatchRpc = (name, input, opts) => {
      if (name.includes('proposal') || name.includes('tidy')) calls.push({ name, input })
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
      const size = width => send('Emulation.setDeviceMetricsOverride', { width, height: width < 860 ? 844 : 940, mobile: width < 860, deviceScaleFactor: 1 })
      const capture = async (name, selector) => {
        await shows(selector)
        await evaluate(find(selector) + '.scrollIntoView({ block: "center", behavior: "instant" })')
        await waitCssSettled(evaluate, selector)
        assert.ok(await evaluate(`[...document.querySelectorAll('.ic-proposals, .ic-proposal-review, .ic-proposal-row, .ic-tidy-op, .ic-page-scroll')].every(el => el.scrollWidth <= el.clientWidth + 1)`), 'no horizontal overflow at ' + name)
        if (!evidence || lang !== 'zh') return
        mkdirSync(evidence, { recursive: true })
        const { data } = await send('Page.captureScreenshot', { format: 'png' })
        writeFileSync(join(evidence, name + '-' + tag + '.png'), Buffer.from(data, 'base64'))
      }
      await size(1360)
      await send('Page.enable')
      await send('Page.addScriptToEvaluateOnNewDocument', { source: `
        localStorage.setItem('infinite-code:locale', '${lang}')
        window.errors = []
        window.addEventListener('error', e => errors.push(e.message))
        window.addEventListener('unhandledrejection', e => errors.push(String(e.reason)))
        const log = console.error
        console.error = (...args) => { errors.push(args.join(' ')); log(...args) }
      ` })
      await send('Page.navigate', { url: `http://127.0.0.1:${port}/?welcome=0&theme=${theme}` })
      await click('button.ic-sb-row[aria-label="' + (lang === 'zh' ? '设置' : 'Settings') + '"]')
      await click(id('settings-tab-memory'))
      await shows(scope)
      if (phone) await size(width)
      await wait('innerWidth === ' + width)
      await wait(`document.documentElement.dataset.theme === '${theme}'`)
      await body({ db, projectId, guide, adapter, calls, correct, save, round, click, select, read, wait, find, shows, evaluate, capture, lang })
      assert.deepEqual(await evaluate('errors'), [])
    } catch (error) {
      if (page) t.diagnostic(await page.evaluate('document.body.innerText.slice(-2000)').catch(() => ''))
      throw error
    } finally {
      unwatch()
      page?.close()
      await stop(browser?.proc)
    }
  })
}

async function review(ui) {
  const { db, projectId, guide, adapter, calls, correct, save, round, click, select, read, wait, find, shows, evaluate, capture, lang } = ui
  const text = (zh, en) => lang === 'zh' ? zh : en
  const toggle = id('proposal-switch')
  const inbox = id('proposal-inbox')
  const detail = id('proposal-review')
  const confirm = id('proposal-confirm')
  const decision = id('proposal-decision')
  const audit = detail + ' ' + id('tidy-audit')
  const batch = run => '[data-batch="' + run.runId + '"]'
  const checked = value => wait(find(toggle) + '?.getAttribute("aria-checked") === "' + value + '"')
  const reviews = action => calls.filter(c => c.name === 'review-memory-proposal' && c.input.action === action)
  const refresh = async run => {
    await click(id('proposal-refresh'))
    await shows(batch(run))
  }

  await checked(false)
  assert.equal(calls.some(c => c.name === 'set-memory-proposals'), false)
  for (const part of ['12000', '12', '90']) assert.ok((await read(id('proposal-limits'))).includes(part))
  await capture('after-settings', id('proposal-policy'))
  await click(toggle)
  await checked(true)
  assert.deepEqual(calls.find(c => c.name === 'set-memory-proposals').input, { projectId, enabled: true })
  await click(id('proposal-center'))
  await shows(id('proposal-empty'), text('首次空闲检查', 'first idle check'))
  await capture('empty', inbox)
  const count = calls.filter(c => c.name === 'get-memory-proposals').length
  for (const owner of ['global', 'agent:agent-builder']) {
    await select(scope, owner)
    await shows(id('proposal-scope'), text('普通项目', 'regular projects'))
    assert.equal(await evaluate('!!' + find(id('proposal-empty'))), false)
  }
  assert.equal(calls.filter(c => c.name === 'get-memory-proposals').length, count)
  await select(scope, 'project:' + projectId)
  await shows(id('proposal-empty'))

  adapter.gatesAllTools = false
  await round('model_unavailable')
  adapter.gatesAllTools = true
  db.openQuotaPause({ agentId: 'agent-chief' })
  await round('budget_exhausted')
  db.closeQuotaPause('agent-chief')
  await round('empty')
  const unchanged = await round('unchanged')
  correct('本次图例仅供校对。')
  const declined = await round('pending')
  await refresh(declined)
  for (const s of ['unchanged', 'model_unavailable', 'budget_exhausted']) await shows('[data-outcome="' + s + '"]')
  await click(batch(unchanged) + ' button')
  await shows(detail, text('未核实', 'Unverified'))
  await click(batch(declined) + ' button')
  await click(id('proposal-reject'))
  await select(confirm + ' select', 'insufficient_evidence')
  await capture('reject', confirm)
  assert.equal(reviews('reject').length, 0)
  await click(id('proposal-confirm-reject'))
  await shows(decision, text('证据不足', 'Insufficient evidence'))
  assert.deepEqual(reviews('reject').map(c => c.input), [{ projectId, runId: declined.runId, action: 'reject', reason: 'insufficient_evidence' }])
  assert.equal(db.listMemories().length, 1)
  await click(batch(declined) + ' button')

  const other = save('导出备忘', guide.content)
  correct('图例改用圆点。')
  correct('观测时间按当地时区标注。')
  correct('允许上线')
  correct('不允许上线')
  const run = await round('pending')
  assert.deepEqual(run.operations.map(o => o.op), ['merge', 'add', 'add'])
  const [merge, added, untouched] = run.operations
  const current = batch(run)
  const mergeOp = current + ' [data-op="merge"]'
  await refresh(run)
  await capture('after-inbox', current)
  await click(current + ' button')
  await shows(detail, text('影子运行建议', 'Shadow run'))
  assert.ok(await evaluate(find(id('proposal-preview')) + '.disabled'))
  assert.equal(await evaluate(find(mergeOp) + '.querySelectorAll("input").length'), 1)
  await click(audit + ' summary')
  const info = await read(audit)
  for (const part of [run.batchId, 'idle-evidence-v1', '12000', text('触发方式', 'Trigger'), text('终态', 'Final state'), text('模型用量未上报', 'usage not reported')]) assert.ok(info.includes(part), info)
  assert.match(await read(detail), /星图总管/)
  assert.match(await read(detail), /atlas-flash/)
  await capture('audit', audit)
  await click(audit + ' summary')
  await click(mergeOp + ' summary')
  await click(id('proposal-skipped') + ' summary')
  await shows(id('proposal-skipped'), 'conflict')
  const proof = await read(mergeOp)
  for (const s of ['tidy-evidence-v1', guide.id, other.id, 'UTF-16', '#', text('影响范围', 'Impact')]) assert.ok(proof.includes(s), proof)
  await click(mergeOp + ' ' + id('proposal-read'))
  await shows(mergeOp, guide.content)
  assert.deepEqual(reviews('preview').at(-1).input.indices, [merge.index])
  assert.deepEqual(await evaluate('[...document.querySelectorAll(".ic-tidy-originals mark")].map(el => el.textContent)'), [guide.title, other.title])
  assert.equal(await evaluate('!!' + find(id('proposal-accept'))), false)
  assert.ok(await evaluate(find(id('proposal-preview')) + '.disabled'))
  await capture('evidence', mergeOp)
  await click(mergeOp + ' summary')
  await wait('!' + find('.ic-tidy-originals'))
  assert.equal(reviews('accept').length, 0)
  assert.equal(db.getMemory(added.id), undefined)

  async function preview() {
    await click(mergeOp + ' input')
    await click(current + ' [data-op="add"] input')
    await click(id('proposal-preview'))
    await shows(confirm, guide.content)
    await shows(confirm, '纠正：')
    assert.equal(await evaluate(find(confirm) + '.querySelectorAll(".ic-tidy-originals article").length'), 3)
    assert.deepEqual(reviews('preview').at(-1).input, { projectId, runId: run.runId, action: 'preview', indices: [merge.index, added.index] })
    assert.equal(await evaluate('!!' + find(mergeOp + ' input')), false)
    assert.equal(db.getMemory(other.id).archivedAt, 0)
    assert.equal(db.getMemory(added.id), undefined)
  }
  await preview()
  await capture('accept', confirm)
  if (await evaluate('innerWidth < 860')) await capture('confirm', id('proposal-accept'))
  db.saveMemory({ scope: 'project', scopeId: projectId, title: '独立记录', content: '仅供核对。', category: 'preference' },
    { actor: 'user', actorKind: 'user', source: 'ui' })
  await click(id('proposal-accept'))
  await shows(detail, text('上次提交被拒', 'Last attempt blocked'))
  await shows(detail, text('重新预览', 'preview again'))
  await capture('conflict', detail)
  assert.equal(db.getMemory(other.id).archivedAt, 0)
  assert.equal(db.getMemory(added.id), undefined)
  await preview()
  if (lang === 'en') {
    // The server commits, but the browser loses the receipt.
    await evaluate(`(() => {
      const original = window.fetch
      window.fetch = async (url, opts) => {
        const res = await original(url, opts)
        if (url === '/api/rpc/review-memory-proposal' && JSON.parse(opts.body).input.action === 'accept') {
          await res.text()
          throw new TypeError('lost receipt')
        }
        return res
      }
    })()`)
  }
  await click(id('proposal-accept'))
  await shows(decision, text('人工接受', 'Accepted by reviewer'))
  assert.equal(reviews('accept').length, 2)
  for (const { input } of reviews('accept')) {
    assert.deepEqual(Object.keys(input).sort(), ['action', 'planId', 'projectId', 'runId'])
    assert.equal(input.runId, run.runId)
    assert.ok(input.planId)
  }
  assert.notEqual(reviews('accept')[0].input.planId, reviews('accept')[1].input.planId)
  assert.ok(db.getMemory(other.id).archivedAt)
  assert.deepEqual(db.getMemory(guide.id).mergedFrom, [other.id])
  assert.match(db.getMemory(added.id).content, /^纠正：/)
  assert.equal(db.getMemory(untouched.id), undefined)
  await capture('decision', decision)
  await click(id('tidy-rollback'))
  await shows(id('tidy-versions'), text('移除此批新增', 'Remove the memory'))
  await click(id('tidy-rollback-confirm'))
  await shows(decision, text('恢复批次', 'Recovery batch'))
  assert.equal(db.getMemory(added.id), undefined)
  assert.equal(db.getMemory(other.id).archivedAt, 0)
  assert.deepEqual(db.getMemory(guide.id).mergedFrom, [])
  await capture('rollback', decision)
  await click(id('proposal-open'))
  await shows(id('kb-memory-list'))
  await click(id('proposal-open'))
  await click(current + ' button')
  await shows(decision, text('恢复批次', 'Recovery batch'))
  assert.equal(await evaluate('!!' + find(id('tidy-rollback'))), false)
  await click(batch(declined) + ' button')
  await shows(decision, text('证据不足', 'Insufficient evidence'))
  assert.ok(calls.every(c => c.name !== 'tidy-memories' && c.name !== 'get-memory-tidy-evidence'))
  assert.ok(calls.filter(c => c.name.includes('proposal')).every(c => c.input.projectId === projectId))
}

check(1360, 'light', 'zh', review)
check(390, 'dark', 'zh', review)
check(1360, 'dark', 'en', review)
check(390, 'light', 'en', review)

check(1360, 'light', 'zh', async ui => {
  const { db, calls, projectId, correct, round, click, select, wait, find, shows, evaluate } = ui
  const toggle = id('proposal-switch')
  const checked = value => wait(find(toggle) + '?.getAttribute("aria-checked") === "' + value + '"')
  await checked(false)
  await click(toggle)
  await checked(true)
  const message = correct('光谱线改用蓝色。')
  const stale = await round('pending')
  await click(id('proposal-center'))
  const preview = async () => {
    await click('[data-outcome="pending"] button')
    await click('[data-op="add"] input')
    await click(id('proposal-preview'))
    await shows(id('proposal-confirm'), message.content)
  }
  await preview()
  await select(scope, 'global')
  await shows(id('proposal-scope'))
  assert.equal(await evaluate('document.body.innerText.includes(' + JSON.stringify(message.content) + ')'), false)
  await select(scope, 'project:' + projectId)
  await preview()
  db.db.prepare('DELETE FROM topic_messages WHERE id=?').run(message.id)
  await click(id('proposal-accept'))
  await shows('[data-outcome="rejected"]', '重新预览')
  assert.equal(await evaluate('!!' + find(id('proposal-accept'))), false)
  assert.equal(db.getMemory(stale.operations[0].id), undefined)
  correct('图例改用三角形。')
  const disabled = await round('pending')
  await click('button.ic-sb-row[aria-label="设置"]')
  await click(id('settings-tab-memory'))
  await checked(true)
  await click(toggle)
  await checked(false)
  await click(id('proposal-center'))
  await click('[data-batch="' + disabled.batchId + '"] button')
  await shows('[data-outcome="disabled"]', '已停用')
  assert.equal(await evaluate('!!' + find('[data-op="add"] input')), false)
  assert.equal(db.getMemory(disabled.operations[0].id), undefined)
  assert.deepEqual(calls.filter(c => c.name === 'set-memory-proposals').map(c => c.input.enabled), [true, false])
}, '切换范围丢弃预览，撤回来源拒绝整批，关闭订阅使旧草案只读')
