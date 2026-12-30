// @tier render @area server board todos topics
// #481 真内核 + 真浏览器：页面一直开着，不手动刷新就能看到最新状态。
// 1. 内核重启（子进程，同一端口）：断线时如实显示重连中，恢复后自动重连、看板 / 抽屉 / 聊天同步更新；页面没有重新加载，
//    草稿、抽屉页签、滚动位置不变。
// 2. 手机息屏 10 分钟：实时流的连接被网络悄悄吞掉，回来后立即更新，只取一次全量；连空闲的 keep-alive 连接也一起假死时，
//    回来后的请求可能落在死连接上，几秒内换连接重发。
// 3. 新的前端构建：没有未保存输入时自动换上并回到原处；有草稿时先更新数据、提示一次，清空后才换；同一构建不重复刷新。
// 4. 草稿的输入框切走、收起、换格，或同页别的设置先保存了，草稿还在组件里：同样不刷新；提交、清空、放弃之后才换。
//    聊天发送途中、丢失后补查时的正文见 test/k349-local-echo-render.test.mjs。
//    页面每秒看一次还有没有没保存的内容。第 4 组不等这一秒：`passTime` 让页面自己的定时器按到期顺序立刻执行（第 3 组仍走真时钟）。
//    判断本身的组合（占位、输入框、弹窗里的勾选、搜索词、附件、在途写入）在 test/k481-live-stream.test.mjs 的矩阵里。
// 5. 换上之后回到同一个抽屉页签、读到一半的那条消息；重新打开抽屉或话题时不再沿用。
// IC_K481_EVIDENCE=1 时把画面写到 evidence/k481-resume-freshness 与 evidence/k481-visual。
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openCoreDb } from '../src/core/db.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { evidenceOut } from './helpers/evidence-out.mjs'
import {
  findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot } from './helpers/temp-dir.mjs'

const repo = fileURLToPath(new URL('../', import.meta.url))
const binary = findChromium()
const options = { skip: binary ? false : 'no Chromium/Chrome binary found (set INFINITE_CODE_CHROMIUM)', timeout: 110_000 }
const evidence = process.env.IC_K481_EVIDENCE === '1'
const DESKTOP = { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 }
const PHONE = { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 }
const DRAFT = '写到一半的话，别丢'
const js = value => JSON.stringify(value)

// What the tests look at from inside the page. `sleepFor` is the sleep of a device: the wall clock goes on, no timer ran.
const PROBE = `
  localStorage.setItem('infinite-code:locale', 'zh')
  window.pageErrors = []
  addEventListener('error', e => pageErrors.push(String(e.message)))
  addEventListener('unhandledrejection', e => pageErrors.push(String(e.reason?.message || e.reason)))
  window.streams = []
  window.EventSource = class extends EventSource { constructor(...args) { super(...args); streams.push(this) } }
  const now = Date.now.bind(Date)
  let slept = 0
  Date.now = () => now() + slept
  window.sleepFor = ms => { slept += ms }
  // Time that goes by while the page is open: the timeouts that fall due run at once, in their order, each at its own
  // time (intervals do not). Returns how many looks at what is unsaved were among them: that one waits a second and then
  // sets itself again (RECHECK_MS in lib/page-build.js), as nothing else does.
  const timeouts = new Map()
  const setReal = window.setTimeout.bind(window), clearReal = window.clearTimeout.bind(window)
  let running = null
  window.setTimeout = (fn, ms = 0, ...args) => {
    if (running?.fn === fn && running.ms === 1000 && ms === 1000) running.again = true
    const id = setReal(() => { timeouts.delete(id); fn(...args) }, ms)
    timeouts.set(id, { fn, args, ms, due: Date.now() + Math.max(1, ms || 0) })
    return id
  }
  window.clearTimeout = id => { timeouts.delete(id); clearReal(id) }
  window.passTime = ms => {
    const end = Date.now() + ms
    let looks = 0
    for (;;) {
      const [id, next] = [...timeouts].filter(([, t]) => t.due <= end).sort(([, a], [, b]) => a.due - b.due)[0] || []
      if (!next) break
      window.clearTimeout(id)
      slept += Math.max(0, next.due - Date.now())
      running = next
      try { next.fn(...next.args) } finally { running = null }
      if (next.again) looks += 1
    }
    slept += Math.max(0, end - Date.now())
    return looks
  }
  // How often this tab has loaded the page, and the build it last took by itself (lib/page-build.js).
  if (window === top) sessionStorage.setItem('loads', Number(sessionStorage.getItem('loads')) + 1)
  window.tookBuild = () => sessionStorage.getItem('infinite-code:reloaded-for-build')
  window.unanswered = 0
  window.snapshots = []
  const send = window.fetch
  window.fetch = (url, init) => {
    // The GitHub login and the credential files of whoever runs the tests stay out of them.
    if (/\\/api\\/rpc\\/(list-github-repos|list-detected-quota-sources)$/.test(url)) return Promise.resolve(Response.json({ error: 'not in a test' }, { status: 503 }))
    if (window.refuse && String(url).endsWith('/api/rpc/' + refuse)) return Promise.resolve(Response.json({ ok: false, error: 'not now' }, { status: 503 }))
    if (String(url).endsWith('/api/rpc/get-state')) snapshots.push({ at: now(), full: !JSON.parse(init.body).input?.delta })
    window.unanswered += 1
    return send(url, init).finally(() => { window.unanswered -= 1 })
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) window.visibleAt = now() })
  window.at = id => document.querySelector('[data-testid="' + id + '"]')
  // A message counts where messages are, a card on the board: the same words in a toast or a title prove nothing.
  window.inMessages = text => [...document.querySelectorAll('[data-testid="chat-messages"] [data-chat-id]')].some(el => el.textContent.includes(text))
  window.onBoard = text => [...document.querySelectorAll('[data-testid^="todo-card-"]')].some(el => el.textContent.includes(text))
  // When all of it was there for the first time.
  window.watchFor = ({ message, card = '' }) => {
    window.shownAt = 0
    const look = () => { if (!shownAt && inMessages(message) && (!card || onBoard(card))) shownAt = now() }
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true })
    look()
  }
`

/** A project, a topic with a long conversation and a card. The kernel must not be running. */
function seed(dataDir, messages = 30) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    const project = db.createProject({ name: '星图', autoDispatch: false })
    const topic = db.createTopic({ projectId: project.id, title: '离线地图', autopilot: false })
    for (let i = 1; i <= messages; i += 1) db.appendTopicMessage(topic.id, { role: i % 2 ? 'user' : 'assistant', content: `第 ${i} 条：导入观测点 ${i}` })
    const card = db.createTodo({ projectId: project.id, topicId: topic.id, title: '导入观测点', kind: 'research' })
    return { projectId: project.id, topicId: topic.id, todoId: card.id }
  } finally {
    db.close()
  }
}

/** What happens while the page cannot see it. */
function change(dataDir, { topicId, todoId }, title, message, phase = 'review') {
  const db = openCoreDb({ dataDir })
  try {
    db.updateTodo(todoId, { title, phase })
    db.appendTopicMessage(topicId, { role: 'assistant', content: message })
  } finally {
    db.close()
  }
}

async function openWorkbench(browser, base, viewport, query, newest = 30) {
  const page = await openPage(browser)
  await page.send('Page.enable')
  await page.send('Emulation.setDeviceMetricsOverride', viewport)
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE })
  await page.send('Page.navigate', { url: `${base}/?theme=light&welcome=0&${query}` })
  const until = (expr, what = expr) => waitFor(() => page.evaluate(expr), what)
  await until(`!!document.querySelector('[data-ic-ready="true"]') && streams[0]?.readyState === 1 && !!at('chat-composer-input')`, 'the workbench')
  await until(`inMessages('第 ${newest} 条')`, 'the conversation')
  await page.evaluate('window.samePage = true')
  return {
    ...page,
    until,
    async type(text, field = `at('chat-composer-input')`) {
      await until(`!!${field}`, 'the field')
      await page.evaluate(`${field}.focus()`)
      await page.send('Input.insertText', { text })
      await until(`${field}.value === ${js(text)}`, 'the draft')
    },
    async clear(field) {
      await page.evaluate(`${field}.focus(), ${field}.select()`)
      for (const type of ['keyDown', 'keyUp']) await page.send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 })
    },
    async shot(...names) {
      if (!evidence) return
      await until('document.getAnimations().every(a => a.playState !== "running" || a.effect.getTiming().iterations === Infinity)', 'nothing moves')
      const { data } = await page.send('Page.captureScreenshot', { format: 'png' })
      for (const [dir, name] of names) {
        mkdirSync(evidenceOut(dir), { recursive: true })
        writeFileSync(join(evidenceOut(dir), `${name}.png`), Buffer.from(data, 'base64'))
      }
    },
  }
}

const RESUME = 'k481-resume-freshness'
const VISUAL = 'k481-visual'

renderTest('#481 内核重启：恢复应答后自动重连，看板、抽屉、聊天同步更新，草稿、页签、滚动位置不变', options, async (signal, t) => {
  const root = makeTempRoot('ic-k481-restart-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const ids = seed(join(root, 'data'))
    const [port, mcpPort] = await freePorts(2)
    const answers = () => fetch(`http://127.0.0.1:${port}/api/auth/state`, { signal: AbortSignal.timeout(1000) }).then(r => r.ok, () => false)
    const boot = async () => {
      kernel = startKernel({ repo, root, port, mcpPort })
      await waitUntil(answers, { timeoutMs: 30_000, intervalMs: 10, label: 'the kernel answers', signal })
      return Date.now()
    }
    await boot()
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openWorkbench(browser, kernel.base, DESKTOP, `topic=${ids.topicId}`)
    await page.type(DRAFT)
    await page.evaluate("at('chat-messages').scrollTop = 120")
    await page.until("Math.abs(at('chat-messages').scrollTop - 120) < 2", 'scrolled up')
    await page.evaluate(`at('todo-card-${ids.todoId}').click()`)
    const tab = `document.querySelector('.ic-drawer .ic-tab-btn.active')?.textContent.trim().slice(0, 2)`
    await page.until(`!!at('drawer-tab-run')`, 'the drawer')
    await page.evaluate(`[...document.querySelectorAll('.ic-drawer .ic-tab-btn')].at(-1).click()`)
    const chosen = await page.evaluate(tab)
    await page.shot([RESUME, '1-before-restart'])

    await stop(kernel.proc)
    await page.until(`at('topbar-sse-status').dataset.sseStatus === 'reconnecting'`, 'the page says that it is reconnecting')
    assert.match(await page.evaluate(`at('topbar-sse-status').textContent`), /重连/)
    const title = '导入观测点（重启期间已交审）'
    const message = '重启期间写下的新回复'
    change(join(root, 'data'), ids, title, message)
    await page.evaluate(`watchFor({ message: ${js(message)}, card: ${js(title)} })`)
    // The check itself: a toast that names both is not the new state.
    const fooled = await page.evaluate(`(async () => {
      const toast = Object.assign(document.createElement('div'), { className: 'ic-toast', textContent: ${js(`${title} ${message}`)} })
      document.body.append(toast)
      await new Promise(resolve => setTimeout(resolve, 50))
      const seen = { onPage: document.body.textContent.includes(${js(message)}), inMessages: inMessages(${js(message)}), onBoard: onBoard(${js(title)}), shownAt }
      toast.remove()
      return seen
    })()`)
    assert.deepEqual(fooled, { onPage: true, inMessages: false, onBoard: false, shownAt: 0 })
    await page.shot([RESUME, '2-kernel-down'])
    assert.equal(await page.evaluate("!!at('drawer-load-failed')"), false, 'the refresh that met the dying kernel moves nothing')

    const asked = await page.evaluate('snapshots.length')
    const upAt = await boot()
    await page.until('shownAt', 'the new state')
    const ms = await page.evaluate('shownAt') - upAt
    t.diagnostic(`kernel answers -> new state on the page: ${ms} ms`)
    assert.ok(ms < 5000, `${ms} ms`)
    await page.until(`at('topbar-sse-status').dataset.sseStatus === 'connected'`)
    await page.until(`document.querySelector('.ic-drawer-head-main')?.textContent.includes(${js(title)})`, 'the open drawer')
    assert.match(await page.evaluate(`at('todo-card-${ids.todoId}').textContent`), /已交审/)
    await page.shot([RESUME, '3-updated-by-itself'])

    const after = await page.evaluate(`({ samePage, draft: at('chat-composer-input').value, tab: ${tab}, top: Math.round(at('chat-messages').scrollTop), errors: pageErrors })`)
    assert.deepEqual(after, { samePage: true, draft: DRAFT, tab: chosen, top: 120, errors: [] })
    const full = (await page.evaluate('snapshots')).slice(asked).filter(s => s.full)
    assert.equal(full.length, 1, 'one full snapshot for one restart')
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

/** The network between page and kernel. `swallow` loses connections without telling either end: the streams, or all. */
async function flakyNetwork(port) {
  const links = new Set()
  const server = createServer(client => {
    const link = { ends: [client, connect(port, '127.0.0.1')], dead: false, stream: false }
    links.add(link)
    client.on('data', chunk => { link.stream ||= /^GET \/api\/(?:messages|sessions\/[^/]+\/stream)[ ?]/.test(chunk.toString('latin1')) })
    for (const [from, to] of [link.ends, link.ends.toReversed()]) {
      from.on('data', chunk => { if (!link.dead) to.write(chunk) })
      from.on('error', () => {})
      from.on('close', () => { if (!link.dead) to.destroy() })
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    port: server.address().port,
    swallow(all) { for (const link of links) if (all || link.stream) link.dead = true },
    close() {
      for (const link of links) for (const end of link.ends) end.destroy()
      return new Promise(resolve => server.close(resolve))
    },
  }
}

renderTest('#481 手机息屏 10 分钟、旧连接假死：回到页面自动更新，只取一次全量，草稿不变', options, async (signal, t) => {
  const root = makeTempRoot('ic-k481-wake-')
  let kernel, browser, page, network, cover
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    const ids = seed(join(root, 'data'))
    const [port, mcpPort] = await freePorts(2)
    kernel = startKernel({ repo, root, port, mcpPort })
    await waitUntil(() => fetch(`${kernel.base}/api/auth/state`).then(r => r.ok, () => false), { timeoutMs: 30_000, label: 'the kernel answers', signal })
    network = await flakyNetwork(port)
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openWorkbench(browser, `http://127.0.0.1:${network.port}`, PHONE, `topic=${ids.topicId}`)
    await page.type(DRAFT)
    await page.shot([VISUAL, 'before-phone-asleep'])

    // The page is hidden, its connections die, something happens, ten minutes pass, the page is in front again.
    async function sleepAndReturn(title, message, all = false) {
      cover = (await page.send('Target.createTarget', { url: 'about:blank' })).targetId
      await page.until('document.hidden', 'the page is hidden')
      network.swallow(all)
      change(join(root, 'data'), ids, title, message)
      await page.evaluate(`watchFor({ message: ${js(message)} })`)
      const old = await page.evaluate('({ streams: streams.length, state: streams.at(-1).readyState, asked: snapshots.length })')
      assert.equal(old.state, 1, 'the browser has not noticed anything')
      await page.evaluate('sleepFor(10 * 60_000)')
      assert.equal(await page.evaluate('shownAt'), 0)
      await page.send('Page.bringToFront')
      await page.until('shownAt', 'the new state')
      const ms = await page.evaluate('shownAt - visibleAt')
      await page.until(`streams.at(-1).readyState === 1 && at('chat-stream-status').textContent === ''`, 'connected again')
      assert.deepEqual(await page.evaluate(`streams.slice(0, ${old.streams}).filter(s => s.readyState !== 2).length`), 0, 'the dead ones were closed')
      await page.send('Target.closeTarget', { targetId: cover })
      cover = ''
      const asked = (await page.evaluate('snapshots.map(s => ({ ms: s.at - visibleAt, full: s.full }))')).slice(old.asked)
      t.diagnostic(`${all ? 'all connections' : 'the streams'} dead: page visible -> new state on the page: ${ms} ms, snapshots ${js(asked)}`)
      return { ms, full: asked.filter(s => s.full).length }
    }

    const usual = await sleepAndReturn('导入观测点（息屏期间已交审）', '息屏期间写下的新回复')
    await page.shot([VISUAL, 'after-phone-awake'])
    assert.ok(usual.ms < 3000, `${usual.ms} ms`)
    assert.equal(usual.full, 1, 'one full snapshot for one return')

    const worst = await sleepAndReturn('导入观测点（第二次息屏）', '第二次息屏期间的回复', true)
    assert.ok(worst.ms < 8000, `${worst.ms} ms`)
    assert.ok(worst.full <= 2, 'asked again once at most')
    assert.deepEqual(await page.evaluate("[samePage, at('chat-composer-input').value, pageErrors]"), [true, DRAFT, []])
  } finally {
    unwatch()
    if (cover) await page?.send('Target.closeTarget', { targetId: cover }).catch(() => {})
    page?.close()
    await stop(browser?.proc)
    await network?.close()
    await stop(kernel?.proc)
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

/** A kernel inside this process, so that it can come back on the same port with another frontend. */
function replaceableKernel(root) {
  const dataDir = join(root, 'data')
  const runtime = { createSession: async () => ({ id: 's-1' }), getSession: id => ({ id }), isRunning: () => false, listSessions: () => [], run: async () => ({ runId: 'r-1' }), stop: async () => ({ ok: true }) }
  let core, server, port = 0
  // The bundle of this checkout under another name: what a deployment of another version looks like to an open page.
  const publish = build => {
    const dist = join(root, `dist-${build}`)
    cpSync(join(repo, 'web/dist'), dist, { recursive: true })
    const index = join(dist, 'index.html')
    const html = readFileSync(index, 'utf8').replace(/(name="infinite-code:web-build" content=")[0-9a-f]+/, `$1${build}`)
    assert.match(html, new RegExp(`content="${build}"`))
    writeFileSync(index, html)
    return dist
  }
  return {
    dataDir,
    get core() { return core },
    get base() { return `http://127.0.0.1:${port}` },
    async start(build) {
      core = createCoreEngine({ dataDir, workspaceDir: join(root, 'ws'), runtime, log: { info() {}, warn() {}, error() {}, debug() {} }, updateFetch: async () => Response.json({}) })
      server = createStandaloneServer({ core, runtime, webDistDir: publish(build), log: {} })
      port = (await server.listen(port)).port
    },
    async stop() {
      const closing = server?.close()
      server?.server.closeAllConnections()
      await closing
      await core?.dispose()
      server = core = null
    },
  }
}
const BUILD = `document.querySelector('meta[name="infinite-code:web-build"]').content`
const REPLACED = build => `window.samePage === undefined && !!document.querySelector('[data-ic-ready="true"]') && ${BUILD} === '${build}'`
const WAITS = `[...document.querySelectorAll('.ic-toast')].some(el => el.textContent.includes('有未发送或未保存的内容。发送、保存或清空后，页面会自动刷新。'))`

renderTest('#481 内核带着新前端回来：没有未保存输入时自动换上并回到原处，有草稿先更新数据、清空后才换', options, async (signal, t) => {
  const root = makeTempRoot('ic-k481-build-')
  const kernel = replaceableKernel(root)
  let browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    const ids = seed(kernel.dataDir)
    await kernel.start('aaaa')
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openWorkbench(browser, kernel.base, DESKTOP, `topic=${ids.topicId}`)
    const restart = async (name, title) => {
      await kernel.stop()
      change(kernel.dataDir, ids, title, title)
      await kernel.start(name)
    }

    // Nothing unsaved. The user is on another page than the one the address names.
    await page.evaluate(`document.querySelector('.ic-sb-foot button[aria-label="设置"]').click()`)
    await page.until(`!at('chat-composer-input')`, 'the settings')
    await restart('bbbb', '第一次升级')
    await page.until(REPLACED('bbbb'), 'the new frontend')
    assert.equal(await page.evaluate(`!!at('chat-composer-input')`), false, 'still in the settings')
    assert.equal(await page.evaluate(`document.querySelector('.ic-sb-foot button[aria-label="设置"]').className.includes('active')`), true)
    await page.evaluate(`document.querySelector('.ic-sb-foot .ic-rail-btn').click()`)

    // A draft: the data is new at once, the interface waits and says so once.
    await page.until(`!!at('chat-composer-input')`, 'the chat')
    await page.type(DRAFT)
    await page.evaluate('window.samePage = true')
    await restart('cccc', '第二次升级')
    await page.until(`inMessages('第二次升级') && at('todo-card-${ids.todoId}').textContent.includes('第二次升级')`, 'the new state')
    await page.until(WAITS, 'the notice')
    await page.shot([VISUAL, 'after-new-build-waits-for-draft'])
    await restart('cccc', '同一构建再重启')
    await page.until(`inMessages('同一构建再重启')`, 'the state after the second restart')
    assert.deepEqual(await page.evaluate(`[samePage, at('chat-composer-input').value, ${BUILD}]`), [true, DRAFT, 'bbbb'])

    // The page notes when it leaves: after the reload nothing else of it is left.
    await page.evaluate(`addEventListener('pagehide', () => sessionStorage.setItem('leftAt', Date.now())), sessionStorage.setItem('settledAt', Date.now())`)
    await page.clear(`at('chat-composer-input')`)
    await page.until(REPLACED('cccc'), 'the new frontend once the draft is gone')
    const ms = await page.evaluate(`sessionStorage.getItem('leftAt') - sessionStorage.getItem('settledAt')`)
    t.diagnostic(`cleared -> reload: ${ms} ms`)
    assert.ok(ms < 3000, `${ms} ms`)
    await page.until(`inMessages('同一构建再重启')`, 'the same topic')

    // The same frontend again: a kernel restart alone never reloads the page.
    await page.evaluate('window.samePage = true')
    await restart('cccc', '只重启内核')
    await page.until(`inMessages('只重启内核') && at('topbar-sse-status').dataset.sseStatus === 'connected'`, 'the state after the last restart')
    assert.deepEqual(await page.evaluate('[samePage, pageErrors]'), [true, []])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await kernel.stop()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
})

const HEARD = `(window.samePage === undefined || ${WAITS})`

/**
 * Drafts that are not on the screen when the kernel comes back with another frontend. Every step: `open` the place,
 * type into `field`, `hide` the field while the text stays in the state of its view. The page must then wait for as long
 * as the draft exists, and load the new frontend by itself, once, when it was `settle`d. Every restart, connection and
 * reload is real; the seconds between two attempts or two looks go by with `passTime`.
 *   write   what else than typing makes the draft      kept    where it is found again, when not in `field`
 *   stays   `hide` does not take the field away, but whatever the page has noted about it
 */
async function keepsHiddenDrafts(page, t, kernel, steps) {
  const run = expr => page.evaluate(`void (${expr})`)
  const loads = () => page.evaluate(`Number(sessionStorage.getItem('loads'))`)
  const before = await loads()
  for (const [i, { what, open, write, field, text, hide, stays, show, kept, settle }] of steps.entries()) {
    const build = `b${i + 1}`
    await open?.(run)
    await (write ? write(run) : page.type(text, field))
    await (typeof hide === 'function' ? hide(run) : run(hide))
    if (!stays) await page.until(`!${field}`, `${what}: the field is gone`)
    await page.evaluate('window.samePage = true')
    await kernel.stop()
    await kernel.start(build)
    // Down, it waits up to a second for the next attempt to connect.
    await page.until(`${HEARD} || streams.every(s => s.readyState === 2)`, `${what}: the streams are down`)
    await page.evaluate('passTime(1000)')
    await page.until(HEARD, `${what}: the page has heard of the new frontend`)
    // It looks once a second at what is unsaved. A look that finds nothing notes the build, then loads it.
    const waiting = await page.evaluate(`({ looks: passTime(2000), took: tookBuild() === ${js(build)}, samePage: window.samePage })`)
    assert.ok(waiting.samePage && !waiting.took, `${what}: the page was reloaded over a draft`)
    assert.ok(waiting.looks >= 2, `${what}: ${waiting.looks} looks in two seconds`)
    if (show) await run(show)
    await page.until(kept ?? `${field}?.value === ${js(text)}`, `${what}: the draft is still there`)
    await settle(run)
    await page.until(`!unanswered && document.getAnimations().every(a => a.playState !== 'running' || a.effect.getTiming().iterations === Infinity)`, `${what}: the kernel has answered, what closes is closed`)
    // Three looks at most. The page may leave while it is asked.
    const looks = await page.evaluate(`(async () => {
      let looks = 0
      for (; tookBuild() !== ${js(build)} && looks < 3; looks += 1) {
        if (looks) await new Promise(requestAnimationFrame)
        passTime(1000)
      }
      return tookBuild() === ${js(build)} && looks
    })()`).catch(() => 'the last')
    t.diagnostic(`${what}: ${waiting.looks} looks with the draft, reloaded by look ${looks} without it`)
    assert.notEqual(looks, false, `${what}: three seconds later still the old frontend`)
    await page.until(REPLACED(build), `${what}: the new frontend once nothing is unsaved`)
    assert.equal(await loads(), before + i + 1, `${what}: loaded once`)
  }
  await page.evaluate('passTime(3000)')
  assert.equal(await loads(), before + steps.length, 'and never again')
}
const button = (scope, text) => `[...document.querySelectorAll(${js(`${scope} button`)})].find(el => el.textContent.trim().startsWith(${js(text)}))`
const visit = label => `document.querySelector('.ic-sb-foot button[aria-label="${label}"]').click()`

function addTopic(dataDir, { projectId }) {
  const db = openCoreDb({ dataDir })
  try { return db.createTopic({ projectId, title: '星表校准', autopilot: false }).id } finally { db.close() }
}

async function withReplaceableKernel(signal, name, query, body, messages) {
  const root = makeTempRoot(name)
  const kernel = replaceableKernel(root)
  let browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc])
  try {
    const ids = seed(kernel.dataDir, messages)
    ids.otherTopicId = addTopic(kernel.dataDir, ids)
    change(kernel.dataDir, ids, '导入观测点', '可以审查了')
    await kernel.start('b0')
    browser = await launchChromium({ binary, userDataDir: join(root, 'chrome') })
    page = await openWorkbench(browser, kernel.base, DESKTOP, await query(ids, kernel), messages)
    await body(page, kernel, ids)
    assert.deepEqual(await page.evaluate('pageErrors'), [])
  } finally {
    unwatch()
    page?.close()
    await stop(browser?.proc)
    await kernel.stop()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
}

renderTest('#481 抽屉备注、文档正文切走后仍算未保存：遇到新前端不刷新，提交、清空、放弃后才换上', options, async (signal, t) => {
  await withReplaceableKernel(signal, 'ic-k481-drafts-', ids => `topic=${ids.topicId}&todo=${ids.todoId}`, async (page, kernel, ids) => {
    const note = {
      field: `document.querySelector('.ic-drawer textarea')`,
      text: '未提交备注',
      hide: `${button('.ic-drawer .ic-tab-group', '差异')}.click()`,
      show: `${button('.ic-drawer .ic-tab-group', '概览')}.click()`,
    }
    const doc = `document.querySelector('[data-testid="kb-doc-modal"] textarea')`
    await keepsHiddenDrafts(page, t, kernel, [
      { ...note, what: 'a note that is sent', settle: run => run(`${button('.ic-drawer', '退回修改')}.click()`) },
      { ...note, what: 'a note that is cleared', settle: () => page.clear(note.field) },
      {
        ...note, what: 'a note that is given up with its drawer',
        async settle(run) {
          await run(`${note.hide}, at('drawer-close').click()`)
          await page.until("!!at('confirm-discard-changes-confirm')")
          await run("at('confirm-discard-changes-confirm').click()")
        },
      },
      {
        what: 'a document',
        async open(run) {
          await run(visit('知识库'))
          await page.until(`!!at('kb-tab-documents')`)
          await run(`at('kb-tab-documents').click()`)
          await page.until(`!!at('kb-btn-new-document')`)
          await run(`at('kb-btn-new-document').click()`)
        },
        field: doc,
        text: '还没有保存的正文',
        hide: `${button('[data-testid="kb-doc-modal"]', '预览排版')}.click()`,
        show: `${button('[data-testid="kb-doc-modal"]', '返回编辑')}.click()`,
        async settle(run) {
          await page.type('观测手册', `document.querySelector('[data-testid="kb-doc-modal"] input.ic-input')`)
          await run(`${button('[data-testid="kb-doc-modal"]', '保存文档')}.click()`)
        },
      },
    ])
    const saved = await kernel.core.dispatchRpc('list-documents', { includeContent: true })
    assert.deepEqual(saved.documents.filter(d => d.title === '观测手册').map(d => d.content), ['还没有保存的正文'])
    const { todo } = await kernel.core.dispatchRpc('get-todo-detail', { todoId: ids.todoId })
    assert.match(js(todo), /未提交备注/, 'the note was sent')
  })
})

/** The address of a decision card that waits for its answer. */
async function deck(ids, kernel) {
  const { card } = await kernel.core.dispatchRpc('create-card', {
    kind: 'decision', projectId: ids.projectId, topicId: ids.topicId, title: '离线包放哪',
    questions: [{ id: 'q', prompt: '离线包放哪', multiSelect: false, options: [{ id: 'a', label: '本机' }, { id: 'b', label: '网盘' }] }],
  })
  return `topic=${ids.topicId}&card=${card.id}`
}
const escape = page => page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
async function newProject(page, run) {
  await page.until(`!!at('card-deck-stage')`)
  await escape(page)
  await page.until(`!at('card-deck-stage')`)
  await run(`at('sidebar-new-btn').click()`)
  await page.until(`!!at('new-menu-project')`)
  await run(`at('new-menu-project').click()`)
  await page.until(`!!at('source-local')`)
}
async function openGuide(page, run) {
  await run(visit('设置'))
  await page.until(`!!at('settings-reopen-onboarding')`)
  await run(`at('settings-reopen-onboarding').click()`)
  await page.until(`!!at('guide-next-0')`)
  await run(`at('guide-next-0').click()`)
}

renderTest('#481 决策卡讨论、项目表单、额度来源、上手引导里收起来的草稿同样算未保存', options, async (signal, t) => {
  await withReplaceableKernel(signal, 'ic-k481-hidden-', deck, async (page, kernel) => {
    const thread = `at('deck-thread-input')`
    const path = `at('project-path-input')`
    const url = `at('quota-form-url')`
    const name = `document.getElementById('ic-guide-project')`
    await keepsHiddenDrafts(page, t, kernel, [
      {
        what: 'a question to a decision card',
        async open(run) {
          await page.until(`!!at('deck-thread-toggle')`)
          await run(`at('deck-thread-toggle').click()`)
        },
        field: thread,
        text: '还没问出口的问题',
        hide: `at('deck-thread-toggle').click()`,
        show: `at('deck-thread-toggle').click()`,
        settle: () => page.clear(thread),
      },
      {
        what: 'a project',
        async open(run) {
          await newProject(page, run)
          await run(`at('source-local').click()`)
        },
        field: path,
        text: '/repo/star-map',
        hide: `at('source-github').click()`,
        show: `at('source-local').click()`,
        settle: () => page.clear(path),
      },
      {
        what: 'a quota source',
        async open(run) {
          await run(visit('额度与用量'))
          await page.until(`!!at('quota-add-first')`)
          await run(`at('quota-add-first').click()`)
          await page.until(`!!at('quota-custom')`)
          await run(`at('quota-custom').click()`)
        },
        field: url,
        text: 'https://quota.example/usage',
        hide: `at('quota-method-file').click()`,
        show: `at('quota-method-url').click()`,
        settle: () => page.clear(url),
      },
      {
        what: 'the first project of the guide',
        open: run => openGuide(page, run),
        field: name,
        text: '星图二期',
        hide: `${button('[data-testid="onboarding-guide"]', '上一步')}.click()`,
        show: `at('guide-next-0').click()`,
        settle: () => page.clear(name),
      },
    ])
  })
})

renderTest('#481 弹窗里换个选项就看不见的草稿：拒绝理由、克隆目录、单次时间、删行后换格的验收标准、引导里的命令和模型', options, async (signal, t) => {
  const query = async (ids, kernel) => {
    await kernel.core.dispatchRpc('save-schedule', { target: 'card', todoId: ids.todoId, frequency: 'once', runAtIso: '2099-01-05 09:30', timezone: 'Asia/Shanghai', enabled: true })
    return deck(ids, kernel)
  }
  await withReplaceableKernel(signal, 'ic-k481-dialogs-', query, async (page, kernel) => {
    const reason = `at('deck-decline-reason-input')`
    const cloneDir = `document.getElementById('ic-project-clone-dir')`
    const runAt = `document.querySelector('[data-testid="schedule-modal"] input[placeholder^="20"]')`
    const criterion = n => `document.querySelector('.ic-modal.wide [aria-label="验收标准 ${n}"]')`
    const command = `document.getElementById('ic-guide-test')`
    const model = `document.getElementById('ic-guide-model')`
    const back = `${button('[data-testid="onboarding-guide"]', '上一步')}.click()`
    await keepsHiddenDrafts(page, t, kernel, [
      {
        what: 'why a card is declined',
        async open(run) {
          await page.until(`!!at('deck-btn-decline') && !at('deck-btn-decline').disabled`)
          await run(`at('deck-btn-decline').click()`)
        },
        field: reason,
        text: '先看完离线包大小',
        hide: `at('deck-btn-decline-cancel').click()`,
        show: `at('deck-btn-decline').click()`,
        settle: run => run(`at('deck-btn-decline-confirm').click()`),
      },
      {
        what: 'where a repository is cloned to',
        async open(run) {
          await newProject(page, run)
          await run(`at('source-github').click()`)
        },
        field: cloneDir,
        text: '/repo/clones',
        hide: `at('source-local').click()`,
        show: `at('source-github').click()`,
        // The same rule asks before the dialog is closed.
        async settle() {
          await escape(page)
          await page.until(`[...document.querySelectorAll('.ic-toast')].some(el => el.textContent.includes('项目表单有未保存内容'))`)
          assert.equal(await page.evaluate(`document.querySelector('.ic-modal').dataset.presence`), 'open')
          await escape(page)
        },
      },
      {
        what: 'when a schedule runs once',
        async open(run) {
          await run(visit('定时调度'))
          await page.until(`!!document.querySelector('[data-testid^="btn-edit-schedule-"]')`)
          await run(`document.querySelector('[data-testid^="btn-edit-schedule-"]').click()`)
          await page.until(`${runAt}?.value === '2099-01-05 09:30'`)
          await page.clear(runAt)
        },
        field: runAt,
        text: '2099-02-06 18:45',
        hide: `at('schedule-preset-daily-0900').click()`,
        show: `(el => { el.value = 'once'; el.dispatchEvent(new Event('change', { bubbles: true })) })([...document.querySelectorAll('[data-testid="schedule-modal"] select')].find(el => el.value === 'daily'))`,
        async settle(run) {
          await run(`${button('[data-testid="schedule-modal"]', '取消')}.click()`)
          await page.until("!!at('confirm-discard-changes-confirm')")
          await run("at('confirm-discard-changes-confirm').click()")
        },
      },
      {
        what: 'a criterion that moved up a row',
        async open(run) {
          await run(`document.querySelector('.ic-sb-foot .ic-rail-btn').click()`)
          await page.until(`!!at('btn-board-new')`)
          await run(`at('btn-board-new').click()`)
          await page.until(`!!${criterion(1)}`)
          await run(`${button('.ic-modal.wide', '新增条目')}.click()`)
        },
        field: criterion(2),
        text: '离线时也能打开',
        hide: `document.querySelector('.ic-modal.wide [aria-label="删除验收条目"]').click()`,
        kept: `${criterion(1)}?.value === '离线时也能打开'`,
        settle: run => run(`${button('.ic-modal.wide', '取消')}.click()`),
      },
      {
        what: 'the test command of the guide',
        async open(run) {
          await openGuide(page, run)
          await page.until(`${command}?.value === 'npm test'`)
          await page.clear(command)
        },
        field: command,
        text: 'npm run check',
        hide: back,
        show: `at('guide-next-0').click()`,
        settle: run => run(`at('guide-skip').click()`),
      },
      {
        what: 'the model of the lead in the guide',
        async open(run) {
          await openGuide(page, run)
          await page.until(`!!at('guide-next-1')`)
          await run(`at('guide-next-1').click()`)
          await page.until(`!!${model}`)
          if (await page.evaluate(`${model}.value`)) await page.clear(model)
        },
        field: model,
        text: 'star-map-large',
        async hide(run) {
          await run(back)
          await page.until(`!!at('guide-next-1')`)
          await run(back)
          await page.until(`!!at('guide-next-0')`)
        },
        kept: `!!at('guide-next-0')`,
        async settle(run) {
          await run(`at('guide-next-0').click()`)
          await page.until(`!!at('guide-next-1')`)
          await run(`at('guide-next-1').click()`)
          await page.until(`${model}?.value === 'star-map-large'`)
          await run(`at('guide-skip').click()`)
        },
      },
    ])
  })
})

renderTest('#481 项目表单与打开时逐项比较：原样打开直接关，改了哪一项都要再确认，改回原样又能直接关', options, async signal => {
  await withReplaceableKernel(signal, 'ic-k481-project-', ids => `topic=${ids.topicId}`, async page => {
    const run = expr => page.evaluate(`void (${expr})`)
    const dialog = `document.querySelector('.ic-modal')`
    const asks = `[...document.querySelectorAll('.ic-toast')].some(el => el.textContent.includes('项目表单有未保存内容'))`
    const field = id => `document.getElementById('ic-project-${id}')`
    const edit = `document.querySelector('#sidebar-projects .ic-hover-action')`
    const create = `at('new-menu-project')`
    async function opens(control) {
      if (control === create) await run(`at('sidebar-new-btn').click()`)
      await page.until(`!!${control}`)
      await run(`${control}.click()`)
      await page.until(`${dialog}?.dataset.presence === 'open' && !!${field('name')}`)
    }
    const closes = async what => {
      await escape(page)
      await page.until(`!${dialog}`, `${what}: closed at once`)
      assert.equal(await page.evaluate(asks), false, `${what}: nothing to ask about`)
    }
    for (const control of [create, edit]) {
      await opens(control)
      await closes(control)
    }

    // A text the old list of an existing project left out, and a choice without any text.
    await opens(edit)
    assert.equal(await page.evaluate(`${field('test')}.value`), '')
    await page.type('npm run check', field('test'))
    await escape(page)
    await page.until(asks)
    assert.equal(await page.evaluate(`${dialog}.dataset.presence`), 'open', 'not over a change')
    await page.clear(field('test'))
    await page.evaluate('passTime(5000)')
    await page.until(`!(${asks})`, 'the notice is gone')
    await closes('back to what it was')

    await opens(create)
    await run(`document.querySelector('.ic-modal .ic-swatch-btn:not(.selected)').click()`)
    await escape(page)
    await page.until(asks, 'another colour is a change as well')
    await escape(page)
    await page.until(`!${dialog}`)
  })
})

renderTest('#481 收起聊天、保存别的设置都不放掉还没保存的内容：话题名、超长草稿、项目与记忆编辑、登录设置、上传中的附件', options, async (signal, t) => {
  await withReplaceableKernel(signal, 'ic-k481-panes-', ids => `topic=${ids.topicId}`, async (page, kernel, ids) => {
    const title = `document.querySelector('.ic-chat-title-input')`
    const composer = `at('chat-composer-input')`
    const displayName = `document.querySelector('.ic-project-editor-grid input')`
    const memory = `document.querySelector('.ic-memory-editor textarea')`
    const username = `at('input-auth-username')`
    const chip = `document.querySelector('.ic-composer .ic-attach-chip')`
    const long = '长'.repeat(48_001)
    const expandBoard = `at('btn-board-expand').click()`
    const cloneRoot = `at('input-default-clone-root')`
    /** A setting that is changed but not saved, then the tab the step is about. */
    async function settings(run, path, tab) {
      await run(visit('设置'))
      await page.until(`!!at('settings-tab-projects')`)
      await run(`at('settings-tab-projects').click()`)
      await page.until(`!!${cloneRoot}`)
      if (await page.evaluate(`${cloneRoot}.value`)) await page.clear(cloneRoot)
      await page.type(path, cloneRoot)
      await page.until(`!!at('btn-save-settings')`)
      await run(`at('settings-tab-${tab}').click()`)
    }
    const saveSettings = async run => {
      await run(`at('btn-save-settings').click()`)
      await page.until(`!at('settings-savebar')`, 'the other setting is saved')
    }
    await keepsHiddenDrafts(page, t, kernel, [
      {
        what: 'the name of a topic that could not be saved',
        async open(run) {
          await run(`window.refuse = 'update-topic'`)
          await run(`document.querySelector('.ic-chat-title-btn').click()`)
          await page.until(`${title}?.value === '离线地图'`)
          await page.clear(title)
        },
        field: title,
        text: '离线地图二期',
        async hide(run) {
          await run(`${title}.blur()`)
          await page.until(`__icRpcLog.some(r => r.name === 'update-topic' && !r.ok)`, 'the name was refused')
          await run(expandBoard)
        },
        show: expandBoard,
        settle: () => page.clear(title),
      },
      {
        what: 'a message longer than what is stored of it',
        field: composer,
        text: long,
        hide: expandBoard,
        show: expandBoard,
        settle: () => page.clear(composer),
      },
      {
        what: 'a project in the settings',
        async open(run) {
          await settings(run, '/repo/a', 'projects')
          await run(`document.querySelector('[data-testid^="btn-edit-project-"]').click()`)
          await page.until(`${displayName}?.value === '星图'`)
          await page.clear(displayName)
        },
        field: displayName,
        text: '星图二期',
        hide: saveSettings,
        stays: true,
        settle: run => run(`${button('.ic-project-editor', '收起')}.click()`),
      },
      {
        what: 'a memory in the settings',
        async open(run) {
          await settings(run, '/repo/b', 'memory')
          await page.until(`!!${button('.ic-memory-settings', '新增全局记忆')}`)
          await run(`${button('.ic-memory-settings', '新增全局记忆')}.click()`)
        },
        field: memory,
        text: '离线包按区域拆分',
        hide: saveSettings,
        stays: true,
        settle: run => run(`${button('.ic-memory-editor', '取消')}.click()`),
      },
      {
        what: 'a user name in the settings',
        open: run => settings(run, '/repo/c', 'security'),
        field: username,
        text: 'stargazer',
        hide: saveSettings,
        stays: true,
        settle: () => page.clear(username),
      },
      {
        what: 'a file on its way up',
        async write(run) {
          await run(`document.querySelector('.ic-sb-foot .ic-rail-btn').click()`)
          await page.until(`!!${composer}`)
          await run(`(send => { XMLHttpRequest.prototype.send = function (body) { window.letUpload = () => send.call(this, body) } })(XMLHttpRequest.prototype.send)`)
          await run(`(input => {
            const files = new DataTransfer()
            files.items.add(new File(['潮位'], '潮位.txt', { type: 'text/plain' }))
            input.files = files.files
            input.dispatchEvent(new Event('change', { bubbles: true }))
          })(document.querySelector('.ic-chat-pane input[type="file"]'))`)
          await page.until(`!!${chip} && !!window.letUpload`, 'the upload')
        },
        field: chip,
        hide: expandBoard,
        show: expandBoard,
        kept: `!!${chip}`,
        // Once it is up it is part of the stored draft, and that survives.
        async settle(run) {
          await run(expandBoard)
          await run('letUpload()')
          await page.until(`JSON.parse(localStorage.getItem('infinite-code:composer-drafts:v1') || '{}')[${js(ids.topicId)}]?.attachments.length === 1`, 'the stored draft')
        },
      },
    ])
    await page.evaluate(expandBoard).catch(() => {})
    await page.until(`!!${chip}`, 'the file is still attached after the reload')
    const { projects } = await kernel.core.dispatchRpc('get-state', {})
    assert.equal(projects.find(p => p.id === ids.projectId).displayName, '星图', 'nothing was saved on the way')
  })
})

renderTest('#481 自动换上新前端后回到原处：同一个抽屉页签、读到一半的那条消息；只用一次', options, async signal => {
  await withReplaceableKernel(signal, 'ic-k481-place-', ids => `topic=${ids.topicId}&todo=${ids.todoId}`, async (page, kernel, ids) => {
    const tab = `document.querySelector('.ic-drawer .ic-tab-btn.active')?.textContent.trim().slice(0, 2)`
    const box = `at('chat-messages')`
    const gap = `(${box}.scrollHeight - ${box}.scrollTop - ${box}.clientHeight)`
    /** The message with this text, and how far it is below the top of the list. */
    const reads = text => `(() => {
      const el = [...${box}.querySelectorAll('[data-chat-id]')].find(el => el.textContent.includes(${js(text)}))
      return el ? Math.round(el.getBoundingClientRect().top - ${box}.getBoundingClientRect().top) : null
    })()`
    let builds = 0
    async function newBuild(message) {
      const build = `b${builds += 1}`
      await page.evaluate('window.samePage = true')
      await kernel.stop()
      change(kernel.dataDir, ids, message, message)
      await kernel.start(build)
      await page.until(REPLACED(build), 'the new frontend')
    }

    // Reading in a page of earlier messages, with the timeline of a card open.
    await page.until(`!!at('history-load-older')`)
    await page.evaluate(`at('history-load-older').click()`)
    await page.until(`inMessages('第 12 条')`, 'the earlier messages')
    await page.evaluate(`${box}.scrollTop += ${reads('第 12 条')} - 30`)
    await page.until(`${reads('第 12 条')} === 30 && !!at('jump-to-bottom')`, 'the reader is up in the conversation')
    await page.until(`!!at('drawer-tab-run')`)
    await page.evaluate(`${button('.ic-drawer .ic-tab-group', '时间线')}.click()`)
    await page.until(`${tab} === '时间'`)

    await newBuild('第一次换版时的新消息')
    await page.until(`${tab} === '时间'`, 'the same tab of the drawer')
    await page.until(`Math.abs((${reads('第 12 条')} ?? 1e6) - 30) <= 2`, 'the same message in the same place')
    // It stays there while the page settles, and what is new waits below.
    await page.evaluate('new Promise(resolve => setTimeout(resolve, 500))')
    assert.ok(Math.abs(await page.evaluate(reads('第 12 条')) - 30) <= 2)
    assert.equal(await page.evaluate(`!!at('jump-to-bottom') && inMessages('第一次换版时的新消息')`), true)

    // Once: a drawer that is opened again starts with the overview, a topic that is opened again at its end.
    await page.evaluate(`at('drawer-close').click()`)
    await page.until(`!document.querySelector('.ic-drawer')`)
    await page.evaluate(`at('todo-card-${ids.todoId}').click()`)
    await page.until(`${tab} === '概览'`, 'the overview')
    await page.evaluate(`at('drawer-close').click()`)
    await page.evaluate(`at('topic-row-${ids.otherTopicId}').click()`)
    await page.until(`!inMessages('第 70 条')`, 'the other topic')
    await page.evaluate(`at('topic-row-${ids.topicId}').click()`)
    await page.until(`inMessages('第一次换版时的新消息') && ${gap} < 2`, 'the end of the conversation')

    // At the end the page keeps following, over a reload as well.
    await newBuild('第二次换版时的新消息')
    await page.until(`inMessages('第二次换版时的新消息') && ${gap} < 2 && !at('jump-to-bottom')`, 'the newest message')
    assert.equal(await page.evaluate(`!!document.querySelector('.ic-drawer')`), false)
  }, 70)
})
