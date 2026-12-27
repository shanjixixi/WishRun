// @tier render @area board todos
// #467 The plan row of a building card, on a real kernel (SQLite, write_todos, SSE) and a real browser: which cards get
// it, live updates in place, what a screen reader hears, 320px and the narrow lane, reduced motion, and every palette.
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { PALETTES } from '../frontend/src/lib/theme.js'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { findChromium, killOnAbort, launchChromium, openPage, renderTest, stop, waitFor } from './helpers/real-render.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const binary = findChromium()
const q = JSON.stringify
const STEPS = ['读代码', '写纯函数', '接入看板', '补回归测试', '检查窄屏', '出对比图', '整理说明']
const plan = (steps, done, { idle = false } = {}) => steps.map((content, i) =>
  ({ content, status: i < done ? 'completed' : i === done && !idle ? 'in_progress' : 'pending' }))
const LONG = Array.from({ length: 20 }, (_, i) => i === 11 ? '接入分片下载，断网后从断点继续，中途切换网络时保留已完成的分片，不重新下载整个离线包' : `第 ${i + 1} 步`)

renderTest('#467 看板运行卡的计划刻度：只在构建中显示、随清单就地点亮、读屏一句话、窄卡不溢出、五套配色可读', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 110_000,
}, async (signal, t) => {
  const { root, defer } = tempDir(t, 'ic-k467-render-')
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
  const call = async (id, name, args) => {
    const res = await tools.get(name).execute(args, { identity: { sessionId: `sess-${id}` } })
    assert.equal(res.ok, true, res.error)
  }
  const write = (id, todos) => call(id, 'write_todos', { todos })
  const card = async (title, todos, phase = 'building') => {
    const { id } = db.createTodo({ projectId: project.id, topicId: topic.id, title, kind: 'research' })
    db.updateTodo(id, { phase: 'building', sessionId: `sess-${id}` })
    if (todos) await write(id, todos)
    if (phase !== 'building') db.updateTodo(id, { phase })
    return id
  }
  const main = await card('按区域下载离线地图', plan(STEPS, 3))
  const long = await card('分片下载', plan(LONG, 11))
  const idle = await card('还没开始下一步', plan(STEPS, 3, { idle: true }))
  const bare = await card('没有清单')
  const reviewing = await card('审查中的卡', plan(STEPS, 6), 'reviewing')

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
    window.streams = []
    window.EventSource = class extends EventSource { constructor(...args) { super(...args); streams.push(this) } }
    window.byId = id => document.querySelector('[data-testid="' + id + '"]')
    window.track = id => byId('todo-card-plan-' + id)
  ` })
  const open = async (width, { lang = 'zh', layout = 'board', height = 900 } = {}) => {
    const mobile = width <= 860
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
    await send('Page.navigate', { url: `http://127.0.0.1:${port}/?theme=light&welcome=0&topic=${topic.id}&lang=${lang}&layout=${layout}&at=${width}` })
    await wait(`location.search.includes('lang=${lang}&layout=${layout}&at=${width}') && innerWidth === ${width} && !!document.querySelector('.ic-shell[data-ic-ready="true"]')`)
    if (mobile) {
      await wait("!!(byId('mobile-tab-board')?.offsetHeight || byId('chat-back'))")
      if (await evaluate("!byId('mobile-tab-board')?.offsetHeight")) await evaluate("byId('chat-back').click()")
      await wait("!!byId('mobile-tab-board')?.offsetHeight")
      await evaluate("byId('mobile-tab-board').click()")
    }
    await wait(`!!track(${q(main)})?.getClientRects().length && streams.at(-1)?.readyState === EventSource.OPEN`)
    await waitCssSettled(evaluate, `[data-testid="todo-card-${main}"]`, { signal })
  }
  const read = id => evaluate(`(() => {
    const el = track(${q(id)})
    if (!el) return null
    return {
      aria: el.getAttribute('aria-label'), role: el.getAttribute('role'), live: el.closest('[aria-live]') !== null,
      dots: [...el.querySelectorAll('.ic-plan-dot')].map(dot => dot.className.split('is-')[1]).join(' '),
      hidden: el.querySelector('.ic-plan-dots').getAttribute('aria-hidden'),
      count: el.querySelector('.ic-plan-count').textContent,
      title: el.querySelector('.ic-plan-title')?.textContent ?? null, tip: el.querySelector('.ic-plan-title')?.title ?? null,
    }
  })()`)
  const dots = (done, current, pending) => [...Array(done).fill('completed'), ...Array(current).fill('current'), ...Array(pending).fill('pending')].join(' ')
  // The row and everything in it stay inside the card's own padding box.
  const assertInside = async label => {
    await settleFrames(evaluate)
    const boxes = await evaluate(`${q([main, long, idle])}.map(id => {
      const card = byId('todo-card-' + id), box = card.getBoundingClientRect(), css = getComputedStyle(card)
      const [left, right] = [box.left + parseFloat(css.paddingLeft), box.right - parseFloat(css.paddingRight)]
      const el = track(id), parts = [el, ...el.querySelectorAll('.ic-plan-dots, .ic-plan-dot, .ic-plan-count, .ic-plan-title')]
      const title = el.querySelector('.ic-plan-title'), count = el.querySelector('.ic-plan-count')
      return {
        id, card: Math.round(box.width), title: title.clientWidth, count: count.scrollWidth - count.clientWidth,
        out: parts.filter(part => { const r = part.getBoundingClientRect(); return r.left < left - 1.5 || r.right > right + 1.5 }).map(part => part.className),
        height: el.getBoundingClientRect().height,
      }
    })`)
    for (const box of boxes) {
      assert.deepEqual([box.out, box.count], [[], 0], `${label}: ${q(box)}`)
      assert.ok(box.title >= 75, `${label}: room for the step ${q(box)}`)
    }
    assert.ok(await evaluate('document.documentElement.scrollWidth <= innerWidth'), `${label}: no sideways page scroll`)
    return boxes
  }

  // 1. Which cards have the row, and what it says.
  await open(1440)
  assert.deepEqual(await read(main), {
    aria: '计划进度 3/7，正在：补回归测试', role: 'img', live: false, dots: dots(3, 1, 3), hidden: 'true',
    count: '3/7', title: '正在：补回归测试', tip: '补回归测试',
  })
  const compact = await read(long)
  assert.deepEqual([compact.count, compact.dots, compact.tip], ['11/20', dots(7, 1, 4), LONG[11]], 'twelve dots, the real count')
  assert.deepEqual([(await read(idle)).title, (await read(idle)).dots], ['接下来：补回归测试', dots(3, 0, 4)], 'nobody is said to be working on it')
  for (const id of [main, long, idle]) {
    const text = await evaluate(`byId('todo-card-${id}').innerText`)
    assert.doesNotMatch(text, /[%％]/)
  }
  assert.equal(await evaluate("document.querySelectorAll('.ic-plan-track progress, .ic-plan-track [role=progressbar], .ic-plan-track [aria-valuenow]').length"), 0)
  for (const id of [main, bare, reviewing]) assert.equal(await evaluate(`!!byId('todo-card-live-${id}')`), true, 'the live strip stays')
  assert.deepEqual([await read(bare), await read(reviewing)], [null, null])
  // write_todos stores the step in hand as the progress line too: the card says it once. Other lines stay.
  const line = id => evaluate(`byId('todo-card-progress-text-${id}')?.textContent ?? null`)
  assert.deepEqual([await line(main), await line(idle), await line(reviewing)], [null, '待办已完成 3/7…', '整理说明'])
  await call(main, 'update_todo_progress', { progress: '等接口回包' })
  await wait(`byId('todo-card-progress-text-${main}')?.textContent === '等接口回包'`)
  const desktop = await assertInside('desktop')

  // 2. The next step lights up on the same elements, down to a finished plan and to none.
  await evaluate(`window.held = [...track(${q(main)}).querySelectorAll('.ic-plan-dot')]; true`)
  await write(main, plan(STEPS, 4))
  await wait(`track(${q(main)}).querySelector('.ic-plan-count').textContent === '4/7'`)
  assert.deepEqual([(await read(main)).dots, (await read(main)).aria], [dots(4, 1, 2), '计划进度 4/7，正在：检查窄屏'])
  assert.equal(await evaluate(`[...track(${q(main)}).querySelectorAll('.ic-plan-dot')].every((dot, i) => dot === held[i])`), true)
  await write(main, plan(STEPS, 7))
  await wait(`track(${q(main)}).querySelector('.ic-plan-count').textContent === '7/7'`)
  assert.deepEqual(await read(main), {
    aria: '计划进度 7/7', role: 'img', live: false, dots: dots(7, 0, 0), hidden: 'true', count: '7/7', title: null, tip: null,
  })
  await write(main, [])
  await wait(`!track(${q(main)})`)
  assert.equal(await evaluate(`!!byId('todo-card-live-${main}')`), true)
  await write(main, plan(STEPS, 3))
  await wait(`!!track(${q(main)})`)

  // 3. Phones and the narrow lane.
  for (const width of [390, 320]) {
    await open(width, { height: 844 })
    const boxes = await assertInside(`phone ${width}`)
    assert.ok(boxes[0].height <= 20, `phone ${width}: one line ${q(boxes[0])}`)
  }
  await open(1024, { layout: 'split' })
  await assertInside('split')
  await open(1440, { lang: 'en' })
  assert.equal((await read(main)).aria, 'Plan progress 3/7. Now: 补回归测试')
  assert.ok(desktop.every(box => box.height <= 36), `at most two lines: ${q(desktop)}`)

  // 4. Reduced motion switches at once. Filled and current dots stand out from the card in every palette.
  const durations = () => evaluate(`getComputedStyle(track(${q(main)}).querySelector('.ic-plan-dot')).transitionDuration.split(',').map(parseFloat)`)
  assert.ok((await durations()).every(s => s > 0 && s <= 0.18), q(await durations()))
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await wait("matchMedia('(prefers-reduced-motion: reduce)').matches")
  assert.ok((await durations()).every(s => s < 0.001), q(await durations()))
  for (const { id: palette } of PALETTES) {
    for (const theme of ['light', 'dark']) {
      await evaluate(`(() => {
        const { classList, dataset } = document.documentElement
        dataset.palette = ${q(palette)}; dataset.theme = dataset.scheme = ${q(theme)}; classList.toggle('dark', ${theme === 'dark'})
      })()`)
      await waitCssSettled(evaluate, `[data-testid="todo-card-${main}"]`, { signal })
      const ratios = await evaluate(`(() => {
        const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
        const over = (...layers) => {
          paint.clearRect(0, 0, 1, 1)
          for (const color of layers) { paint.fillStyle = color; paint.fillRect(0, 0, 1, 1) }
          return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3)
        }
        const lum = rgb => rgb.map(c => c / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
          .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
        const css = getComputedStyle(byId('todo-card-${main}'))
        const base = [getComputedStyle(document.body).backgroundColor, css.backgroundColor]
        const ratio = color => {
          const [a, b] = [lum(over(...base, color)), lum(over(...base))]
          return Number(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toFixed(2))
        }
        const dot = state => getComputedStyle(track(${q(main)}).querySelector('.is-' + state))
        return { completed: ratio(dot('completed').backgroundColor), current: ratio(dot('current').backgroundColor), pending: ratio(dot('pending').borderTopColor) }
      })()`)
      t.diagnostic(`${palette} ${theme} ${q(ratios)}`)
      assert.ok(ratios.completed >= 3 && ratios.current >= 3, `${palette} ${theme}: ${q(ratios)}`)
      assert.ok(ratios.pending >= 1.5, `${palette} ${theme}: ${q(ratios)}`)
    }
  }
  assert.deepEqual(await evaluate('pageErrors'), [])
})
