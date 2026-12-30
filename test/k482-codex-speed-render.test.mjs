// @tier render @area engine board
// #482 Codex speed tiers on screen, on a real kernel (SQLite, SSE) with the fake Codex and a real browser:
//  - cards built through the kernel: the badge is the tier the session read back, never the requested one
//  - the route editor: the speed field on Codex routes only, tiers the catalog does not list disabled, saving
//  - 1280, 390 and 320 px without overflow, zh and en, the badge readable in every palette
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCoreEngine } from '../src/core/index.mjs'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { PALETTES } from '../frontend/src/lib/theme.js'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { openPhonePage } from './helpers/phone-page.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const binary = findChromium()
const q = JSON.stringify
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const fixture = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const { tiers: TIERS } = JSON.parse(readFileSync(fixture('recorded/k482-codex-speed.json'), 'utf8'))
const [ASTRA, SOL, LUNA] = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna'] // Fast; Fast and Ultrafast; neither
const EFFORTS = ['low', 'medium', 'high', 'xhigh']

const manifest = engine => ({
  id: `${engine}-acp`, name: engine,
  launch: { command: process.execPath, args: [fixture('fake-acp-agent.mjs')], env: {} },
  _meta: {
    'infinite-code': {
      engine, protocol: 'acp', acpProtocolVersion: 1, permission: 'allow',
      mcp: { transport: 'http', ignoreAdvertisedCapability: true, verifyListed: false },
      capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: false },
    },
  },
})

renderTest('#482 速度档：卡片徽标只认回读，配置页仅 Codex 可选且按目录禁用，320 宽不溢出，五套配色可读', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 110_000,
}, async (signal, t) => {
  const { root, defer } = tempDir(t, 'ic-k482-render-')
  const dataDir = join(root, 'data')
  mkdirSync(dataDir)
  // What a scan of the Codex CLI leaves behind.
  writeFileSync(join(dataDir, 'model-catalog-cache.json'), q({
    version: 3,
    entries: {
      'codex-acp': {
        state: 'available', stage: 'discovery', checkedAt: Date.now(),
        models: Object.entries(TIERS).map(([id, speedTiers]) => ({ id, harness: 'codex-acp', engine: 'codex', reasoningEfforts: EFFORTS, speedTiers })),
      },
    },
  }))
  const adapter = createAcpAdapter({
    manifest: manifest('codex'), log: quiet,
    env: {
      FAKE_ACP_MODELS: q({ currentModelId: ASTRA, currentEffort: 'medium', availableModels: Object.entries(TIERS).map(([modelId, speedTiers]) => ({ modelId, name: modelId, speedTiers })) }),
      FAKE_ACP_PICKER: '1', FAKE_ACP_EFFORT: '1', FAKE_ACP_SPEED: 'select', FAKE_ACP_SERVICE_TIER: 'priority',
    },
  })
  defer(() => adapter.dispose())
  const adapters = new Map([['codex', adapter]])
  const manifests = [manifest('codex'), manifest('hermes')]
  let core
  let web
  const runtime = createSessionRuntime({
    dataDir, adapters, defaultAgent: 'codex', log: quiet,
    emitPluginEvent: (type, data) => { if (core) void core.handleRuntimeEvent({ type, data }) },
  })
  defer(() => runtime.close())
  core = createCoreEngine({
    dataDir, workspaceDir: root, runtime, adapters, defaultHarness: 'codex-acp', log: quiet,
    registry: {
      list: () => manifests, get: id => manifests.find(m => m.id === id) || null,
      byEngine: name => manifests.find(m => m._meta['infinite-code'].engine === name) || null,
    },
    emitEvent: (type, data) => web?.broadcast({ type, data }),
  })
  defer(() => core.dispose())
  await core.startupRecovery
  const { db } = core
  db.updateSettings({ onboardingCompleted: true })
  const project = db.createProject({ name: '星图', mode: 'workspace', repoPath: join(root, 'files'), autoDispatch: false })
  const topic = db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
  const route = (model, speedMode, extra = {}) => ({ harness: 'codex-acp', model, effort: 'high', speedMode, ...extra })
  // One card per case, each really built, so the model state on it is what the kernel recorded.
  const built = async (name, config) => {
    const agent = db.saveAgent({ name, role: 'builder', harness: 'codex-acp', modelConfigs: [{ id: 'main', ...config }] })
    const { todo } = await core.orchestrator.createTodo({
      projectId: project.id, topicId: topic.id, title: `整理图例：${name}`, kind: 'content', agentId: agent.id,
      spec: '请输出超过 40 字的完整内容回复以便通过文本交付判定。',
    })
    await core.orchestrator.startBuild({ todoId: todo.id })
    await waitFor(() => db.getTodo(todo.id).phase === 'review', 15_000, `${name} built`)
    return todo.id
  }
  const inherited = await built('跟随默认', route(ASTRA, 'inherit'))
  const fast = await built('高速主程', route(SOL, 'fast'))
  const ultra = await built('极速主程', route(SOL, 'ultrafast'))
  const standard = await built('标准速度', route(ASTRA, 'off'))
  const missed = await built('没有该档', route(LUNA, 'fast'))
  const cards = [inherited, fast, ultra, standard, missed]
  const editor = db.saveAgent({
    name: '双路主程', role: 'builder', harness: 'codex-acp',
    modelConfigs: [{ id: 'first', ...route(ASTRA, 'inherit') }, { id: 'second', harness: 'hermes-acp', model: 'model-a' }],
  })

  web = createStandaloneServer({ core, log: {} })
  defer(() => web.close())
  const { port } = await web.listen(0)
  const browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
  defer(() => stop(browser.proc))
  defer(killOnAbort(signal, () => [browser.proc]))
  const page = await openPage(browser)
  defer(() => page.close())
  const { send, evaluate } = page
  const wait = expr => waitFor(() => evaluate(expr), 15_000, expr)
  await send('Page.enable')
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    localStorage.setItem('infinite-code:locale', new URLSearchParams(location.search).get('lang') || 'zh')
    window.pageErrors = []
    addEventListener('error', e => pageErrors.push(String(e.message)))
    addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason?.message || e.reason)))
    window.byId = id => document.querySelector('[data-testid="' + id + '"]')
    window.pick = (id, value) => {
      const el = byId(id)
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, value)
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }
  ` })
  let seq = 0
  const load = async (width, lang = 'zh', layout = 'board') => {
    const mobile = width <= 860
    const mark = `m${++seq}`
    await send('Emulation.setDeviceMetricsOverride', { width, height: mobile ? 844 : 900, deviceScaleFactor: 1, mobile })
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=light&welcome=0&topic=${topic.id}&lang=${lang}&layout=${layout}&mark=${mark}` })
    await wait(`location.search.includes('mark=${mark}') && innerWidth === ${width} && !!document.querySelector('.ic-shell[data-ic-ready="true"]')`)
    if (mobile) {
      await wait("!!(byId('mobile-tab-board')?.offsetHeight || byId('chat-back'))")
      if (await evaluate("!byId('mobile-tab-board')?.offsetHeight")) await evaluate("byId('chat-back').click()")
    }
    return mobile
  }
  const board = async (width, lang, layout) => {
    if (await load(width, lang, layout)) await openPhonePage({ evaluate, wait }, 'board')
    await wait(`!!byId('todo-card-${missed}')?.getClientRects().length`)
    await waitCssSettled(evaluate, `[data-testid="todo-card-${missed}"]`, { signal })
  }
  /** Opens the two-route agent; `ready` turns true once the catalog has reached its first row. */
  const agents = async (width, lang, ready) => {
    if (await load(width, lang)) await openPhonePage({ evaluate, wait }, 'agents')
    else await evaluate(`document.querySelector('.ic-sb-foot [data-brand-icon="agents"]').closest('button').click()`)
    await wait(`!!byId('agent-list-item-${editor.id}')?.getClientRects().length`)
    await evaluate(`byId('agent-list-item-${editor.id}').click()`)
    await wait(ready)
    await waitCssSettled(evaluate, '[data-testid="model-line-0"]', { signal })
  }

  // 1. The badge and the model tooltip of each card.
  await board(1280)
  const badges = () => evaluate(`${q(cards)}.map(id => {
    const badge = byId('card-speed-badge-' + id)
    return [badge?.textContent ?? '', badge?.title ?? '', byId('todo-card-model-' + id).title.split(' · ').filter(part => /速度|[Ss]peed/.test(part)).join()]
  })`)
  assert.deepEqual(await badges(), [
    ['Fast', 'Fast 速度档（1.5x 起，配额消耗更高）', ''],
    ['Fast', 'Fast 速度档（1.5x 起，配额消耗更高）', ''],
    ['Ultra', 'Ultrafast 速度档（最快，配额消耗更高）', ''],
    ['', '', ''],
    ['', '', '速度档 Fast 未生效'],
  ])
  // Badge and model stay on one line inside the card, and the badge is not cut.
  const inside = async label => {
    await settleFrames(evaluate)
    const boxes = await evaluate(`${q([inherited, fast, ultra])}.map(id => {
      const card = byId('todo-card-' + id), box = card.getBoundingClientRect(), css = getComputedStyle(card)
      const badge = byId('card-speed-badge-' + id), model = byId('todo-card-model-' + id)
      const [b, m] = [badge.getBoundingClientRect(), model.getBoundingClientRect()]
      return {
        card: Math.round(box.width), font: parseFloat(getComputedStyle(badge).fontSize), model: Math.round(m.width),
        out: b.right > box.right - parseFloat(css.paddingRight) + 1.5 || m.left < box.left + parseFloat(css.paddingLeft) - 1.5,
        cut: badge.scrollWidth > badge.clientWidth, sameLine: Math.abs((b.top + b.bottom) / 2 - (m.top + m.bottom) / 2) <= 2, gap: Math.round(b.left - m.right),
      }
    })`)
    for (const box of boxes) {
      assert.deepEqual([box.out, box.cut, box.sameLine], [false, false, true], `${label}: ${q(box)}`)
      assert.ok(box.font >= 12 && box.model >= 40 && box.gap >= 3, `${label}: ${q(box)}`)
    }
    assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'), `${label}: no sideways page scroll`)
  }
  await inside('desktop')
  for (const { id: palette } of PALETTES) {
    for (const theme of ['light', 'dark']) {
      await evaluate(`(() => {
        const { classList, dataset } = document.documentElement
        dataset.palette = ${q(palette)}; dataset.theme = dataset.scheme = ${q(theme)}; classList.toggle('dark', ${theme === 'dark'})
      })()`)
      await waitCssSettled(evaluate, `[data-testid="todo-card-${fast}"]`, { signal })
      const ratio = await evaluate(`(() => {
        const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
        const over = (...layers) => {
          paint.clearRect(0, 0, 1, 1)
          for (const color of layers) { paint.fillStyle = color; paint.fillRect(0, 0, 1, 1) }
          return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3)
        }
        const lum = rgb => rgb.map(c => c / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
          .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
        const badge = getComputedStyle(byId('card-speed-badge-${fast}'))
        const base = [getComputedStyle(document.body).backgroundColor, getComputedStyle(byId('todo-card-${fast}')).backgroundColor, badge.backgroundColor]
        const [a, b] = [lum(over(...base, badge.color)), lum(over(...base))]
        return Number(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toFixed(2))
      })()`)
      t.diagnostic(`badge ${palette} ${theme} ${ratio}`)
      assert.ok(ratio >= 4.5, `${palette} ${theme}: ${ratio}`)
    }
  }
  for (const width of [390, 320]) {
    await board(width)
    await inside(`phone ${width}`)
  }
  await board(1024, 'zh', 'split')
  await inside('split')
  await board(1280, 'en')
  assert.deepEqual((await badges()).map(row => row.slice(1)), [
    ['Fast speed tier (1.5x or more, higher quota use)', ''], ['Fast speed tier (1.5x or more, higher quota use)', ''],
    ['Ultrafast speed tier (fastest, higher quota use)', ''], ['', ''], ['', 'Speed tier Fast is not active'],
  ])

  // 2. The route editor.
  await agents(1280, 'zh', "!!byId('agent-speed-0')?.querySelector('option[value=ultrafast]').disabled")
  const field = () => evaluate(`(() => {
    const el = byId('agent-speed-0')
    return { value: el.value, options: [...el.options].map(o => [o.value, o.textContent, o.disabled]), hint: document.getElementById(el.getAttribute('aria-describedby')).textContent, label: el.labels[0].textContent }
  })()`)
  assert.deepEqual(await field(), {
    value: 'inherit', label: '速度档', hint: '高速档消耗更多额度。实际速度档以会话显示为准。',
    options: [['inherit', '跟随默认', false], ['fast', 'Fast 1.5x 起（更耗配额）', false], ['ultrafast', 'Ultrafast（当前模型不支持）', true], ['off', '标准速度', false]],
  })
  assert.equal(await evaluate("!!byId('model-line-1') && !byId('agent-speed-1')"), true, 'no speed on a route of another engine')
  await evaluate("pick('agent-speed-0', 'fast')")
  await wait("byId('agent-speed-0').value === 'fast' && !!byId('btn-reset-agent')")
  await evaluate("byId('btn-save-agent').click()")
  // The answer to a save resets the form, so the next edit waits for it.
  await wait("!byId('btn-reset-agent') && !byId('btn-save-agent').disabled")
  assert.deepEqual(db.getAgent(editor.id).modelConfigs.map(c => [c.id, c.model, c.speedMode]), [['first', ASTRA, 'fast'], ['second', 'model-a', 'inherit']])
  // Another engine takes the field away, and its choice with it.
  const engine = "byId('model-line-0').querySelector('select')"
  await evaluate(`${engine}.dataset.testid = 'engine-0'; pick('engine-0', 'hermes-acp')`)
  await wait("!byId('agent-speed-0')")
  await evaluate("pick('engine-0', 'codex-acp')")
  await wait("byId('agent-speed-0')?.value === 'inherit'")
  // A saved tier its model does not have stays selected and says so.
  db.saveAgent({ ...db.getAgent(editor.id), modelConfigs: [{ id: 'first', ...route(ASTRA, 'ultrafast') }, db.getAgent(editor.id).modelConfigs[1]] })
  for (const [width, lang, hint] of [
    [1280, 'zh', '模型未列出 Ultrafast。请在会话中查看实际速度档。'],
    [390, 'zh', '模型未列出 Ultrafast。请在会话中查看实际速度档。'],
    [320, 'en', 'This model doesn’t list Ultrafast. Check the session for the active mode.'],
  ]) {
    await agents(width, lang, `document.getElementById('agent-speed-hint-0')?.textContent === ${q(hint)}`)
    const box = await evaluate(`(() => {
      const line = byId('model-line-0').getBoundingClientRect(), el = byId('agent-speed-0'), r = el.getBoundingClientRect()
      const hint = document.getElementById('agent-speed-hint-0').getBoundingClientRect(), view = byId('agents-view')
      return { value: el.value, inside: r.left >= line.left && r.right <= line.right && hint.right <= line.right, width: Math.round(r.width), height: Math.round(r.height), scroll: view.scrollWidth - view.clientWidth }
    })()`)
    assert.deepEqual([box.value, box.inside, box.scroll], ['ultrafast', true, 0], `${width} ${lang}: ${q(box)}`)
    assert.ok(box.width >= 160, `${width} ${lang}: ${q(box)}`)
  }
  assert.deepEqual(await evaluate('pageErrors'), [])
})
