// Guard for the narrow desktop board: a desktop board pane narrower than SPLIT_BOARD_MIN (420px) shows one whole lane
// and a 2 x 2 lane switch instead of "one lane + a sliver" of the next. Phones keep their own board, the sidebar is
// never folded for the user and the board's edge hints stay as they are.
// Namespace imports: on an older tree each test fails on its own.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as boardView from '../frontend/src/lib/board-view.js'
import { en } from '../frontend/src/lib/i18n/en.js'
import { zh } from '../frontend/src/lib/i18n/zh.js'
import { createCoreEngine } from '../src/core/index.mjs'
import {
  fetchBounded, findChromium, freePorts, killOnAbort, launchChromium, openPage, renderTest, startKernel, stop, waitFor,
} from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = rel => readFileSync(join(ROOT, rel), 'utf8')
const BANNER = 'Narrow desktop board: one lane + a lane switch'
const lanes = async () => import('../frontend/src/lib/board-single-lane.js')
const IDS = ['todo', 'active', 'review', 'done']

test('boardSingleLane：桌面看板窄于 SPLIT_BOARD_MIN 才单列；手机与未测量（0）不变', async () => {
  const m = await lanes()
  assert.equal(boardView.SPLIT_BOARD_MIN, 420)
  for (const [w, phone, want] of [[243, false, true], [406, false, true], [419, false, true], [420, false, false], [427, false, false],
    [590, false, false], [0, false, false], [-5, false, false], [Number.NaN, false, false], ['300', false, true], [282, true, false]]) {
    assert.equal(m.boardSingleLane(w, phone), want, `${String(w)} phone=${phone}`)
  }
})

test('resolveSingleLane：用户点选优先；否则执行中有卡先看执行中；再否则第一个有卡的列；全空看第一列', async () => {
  const m = await lanes()
  assert.equal(m.resolveSingleLane('', { todo: 6, active: 1, review: 0, done: 3 }, IDS), 'active')
  assert.equal(m.resolveSingleLane('', { todo: 6, active: 0, review: 2, done: 3 }, IDS), 'todo')
  assert.equal(m.resolveSingleLane('', { todo: 0, active: 0, review: 0, done: 3 }, IDS), 'done')
  assert.equal(m.resolveSingleLane('', {}, IDS), 'todo')
  assert.equal(m.resolveSingleLane('review', { todo: 6, active: 1, review: 0, done: 3 }, IDS), 'review', 'a picked empty lane stays picked')
  assert.equal(m.resolveSingleLane('gone', { active: 1 }, IDS), 'active', 'an unknown pick falls back')
  assert.equal(m.resolveSingleLane('', { active: 1 }, []), '')
})

test('源码：只在看板宽度不足时单列；不碰折叠记忆与定时分区导入行；不自动收侧栏、边缘提示不变；文案归属与样式块位置', () => {
  const kb = read('frontend/src/components/KanbanBoard.jsx')
  assert.match(kb, /^import \{ buildTodoScheduledView, formatScheduleCompact, readScheduledCollapsed, scheduledEntryTooltip, writeScheduledCollapsed \} from '\.\.\/lib\/board-scheduled\.js'$/m, 'board-scheduled import line untouched')
  assert.match(kb, /^import \{ boardSingleLane, resolveSingleLane \} from '\.\.\/lib\/board-single-lane\.js'/m)
  assert.match(kb, /const singleLane = boardSingleLane\(boardWidth, phone\)/)
  assert.match(kb, /if \(!singleLane\) prevModesRef\.current = modes/, 'the wide board keeps its auto-fold hysteresis memory')
  assert.match(kb, /\{!phone && !singleLane && \(\s*<button\s+type="button"\s+className="ic-lane-fold-btn"/, 'no fold button in single-lane mode')
  assert.match(kb, /if \(singleLane && col\.id !== shownLane\) return null/)
  assert.match(kb, /role="tablist" aria-label=\{translate\('boardSingleLane\.switchLabel'\)\} data-testid="lane-switch"/)
  assert.equal((kb.match(/<ProjectGithubBadge\b/g) || []).length, 1, 'one project GitHub badge')
  // The sidebar still starts from the user's own rail choice (the narrow board never folds it); the edge fade keeps 32px.
  assert.match(read('frontend/src/App.jsx'), /useState\(\(\) => readSidebarRail\(\)\)/)
  // i18n: one key, both dictionaries, used by KanbanBoard only.
  assert.equal(zh['boardSingleLane.switchLabel'], '看板列切换')
  assert.equal(en['boardSingleLane.switchLabel'], 'Board lanes')
  assert.deepEqual(Object.keys(zh).filter(k => k.startsWith('boardSingleLane.')), ['boardSingleLane.switchLabel'])
  assert.deepEqual(Object.keys(en).filter(k => k.startsWith('boardSingleLane.')), ['boardSingleLane.switchLabel'])
  const users = readdirSync(join(ROOT, 'frontend/src'), { recursive: true }).map(f => 'frontend/src/' + String(f).replaceAll('\\', '/'))
    .filter(f => /\.(js|jsx)$/.test(f) && !/i18n\/(zh|en)\.js$/.test(f) && read(f).includes("'boardSingleLane."))
  assert.deepEqual(users, ['frontend/src/components/KanbanBoard.jsx'])
  // CSS: one top-level block after the topic ownership pill block and before #81, token colours only.
  const css = read('frontend/src/styles/app.css')
  const at = css.indexOf(BANNER)
  assert.ok(at > 0, 'banner')
  assert.equal(css.indexOf(BANNER, at + 1), -1)
  const pillBlock = css.indexOf(' * Topic ownership pill in the chat header')
  assert.ok(pillBlock > 0 && pillBlock < at, 'after the topic ownership pill block')
  assert.ok(at < css.indexOf(' * #81 Mobile touch targets'), 'before #81')
  const start = css.lastIndexOf('/* ====', at)
  assert.match(css.slice(start, at + BANNER.length), /^\/\* =+\n \* Narrow desktop board: /, 'the banner opens the block')
  const block = css.slice(start, css.indexOf('/* ====', at + 1))
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/)
  // font sizes are type tokens only (same rule as the topic-number C2 guard, whose slice reaches #81)
  for (const m of block.matchAll(/font-size:\s*([^;]+);/g)) assert.match(m[1], /^var\(--fs-(xs|sm|base)\)$/, m[0])
  let depth = 0
  for (const ch of block.replace(/\/\*[\s\S]*?\*\//g, '')) {
    if (ch === '{') depth += 1
    if (ch === '}') depth -= 1
    assert.ok(depth >= 0 && depth <= 1, 'top level rules only')
  }
  assert.equal(depth, 0)
  assert.match(block, /\.ic-lane-switch \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/)
  assert.match(css, /\.ic-kanban-wrap::before,\s*\.ic-kanban-wrap::after \{[^}]*width: 32px;/, 'upstream edge fade untouched')
})

// ---------------------------------------------------------------------------------------------------------------
// Real render: kernel + Chromium on web/dist.

const binary = findChromium()

function makeRepo(dir) {
  mkdirSync(dir, { recursive: true })
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' }
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore', env })
  git('init', '-q')
  writeFileSync(join(dir, 'README.md'), '# atlas\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
}

async function seed(root) {
  const repo = join(root, 'repo')
  makeRepo(repo)
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'ws') })
  try {
    await core.startupRecovery
    core.db.updateSettings({ onboardingCompleted: true })
    core.db.createProject({ id: 'atlas', name: '星图工坊', mode: 'repo', repoPath: repo, autoDispatch: false })
    core.db.createTopic({ id: 'tp-narrow', projectId: 'atlas', title: '窄看板实测', autopilot: false })
    const card = (id, title, phase) => {
      core.db.createTodo({ id, projectId: 'atlas', topicId: 'tp-narrow', title, kind: 'research', spec: 'x' })
      if (phase !== 'todo') core.db.updateTodo(id, { phase })
    }
    card('td-a', '待开始的卡片一', 'todo')
    card('td-b', '待开始的卡片二', 'todo')
    card('td-c', '待开始的卡片三', 'todo')
    // no running card: a separate kernel process recovers an orphaned "building" card on startup
    card('td-d1', '已完成的卡片一', 'done')
    card('td-d2', '已完成的卡片二', 'done')
    core.db.saveSchedule({ id: 'sch-narrow', target: 'topic', topicId: 'tp-narrow', projectId: 'atlas', frequency: 'daily', hour: 9, minute: 0, enabled: true, note: '每日巡检' })
  } finally {
    core.dispose()
  }
}

/** Page-side: the board as plain numbers. */
function probeBoard() {
  const grid = document.querySelector('[data-testid="kanban-grid"]')
  const wrap = grid?.closest('.ic-kanban-wrap')
  const aside = document.querySelector('.ic-sidebar')
  const tabs = [...document.querySelectorAll('[data-testid^="lane-switch-"]')]
  return {
    single: Boolean(wrap?.classList.contains('is-single-lane')),
    tabs: tabs.map(b => ({ id: b.dataset.testid.replace('lane-switch-', ''), selected: b.getAttribute('aria-selected') === 'true',
      count: b.querySelector('.ic-count-pill')?.textContent, role: b.getAttribute('role') })),
    lanes: [...(grid?.children || [])].map(el => el.dataset.testid).filter(Boolean),
    folds: document.querySelectorAll('.ic-lane-fold-btn').length,
    gridOverflow: grid ? grid.scrollWidth - grid.clientWidth : -1,
    boardW: Math.round(wrap?.getBoundingClientRect().width || 0),
    sidebarW: Math.round(aside?.getBoundingClientRect().width || 0),
    rail: aside?.dataset.rail,
    railPref: localStorage.getItem('infinite-code:sidebar-rail'),
    foldPref: localStorage.getItem('infinite-code:board-lanes'),
    schedTopic: Boolean(document.querySelector('[data-testid="todo-schedule-topic-sch-narrow"]')),
    doneWindow: Boolean(document.querySelector('[data-testid="lane-done-window-toggle"]')),
    phone: Boolean(document.querySelector('[data-testid="phone-board"]')),
  }
}

renderTest('真实页面：1024 宽默认分栏看板 406px 单列 + 分段切换（无横滚、无折叠钮、侧栏不自动收起）；切列看到定时分区与近 7 天开关；1440 / 手动导轨 / 手机不变', {
  skip: !binary && '未找到 Chromium 或 Chrome', timeout: 120000,
}, async signal => {
  const [port, mcpPort, debugPort] = await freePorts(3)
  const root = makeTempRoot('ic-narrow-board-')
  let kernel, browser, page
  const unwatch = killOnAbort(signal, () => [browser?.proc, kernel?.proc])
  try {
    await seed(root)
    kernel = startKernel({ repo: ROOT, root, port, mcpPort })
    await waitFor(async () => (await fetchBounded(kernel.base + '/api/system/info')).ok, 'kernel')
    browser = await launchChromium({ binary, debugPort, userDataDir: join(root, 'chrome') })
    page = await openPage(debugPort)
    const { send, evaluate } = page
    await send('Page.enable')
    await send('Page.addScriptToEvaluateOnNewDocument', { source: "window.addEventListener('error', e => { (window.__pageErrors ||= []).push(String(e.message)) })" })
    await send('Page.bringToFront') // ResizeObserver does not fire in a background tab
    const size = (width, height, mobile = false) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile })
    const board = () => evaluate('(' + probeBoard + ')()')
    await size(1024, 900)
    await send('Page.navigate', { url: `${kernel.base}/?topic=tp-narrow&theme=light` })
    await waitFor(async () => (await board()).single, 'single lane at 1024')
    let b = await board()
    assert.ok(b.boardW > 0 && b.boardW < 420, `board pane ${b.boardW}px`)
    assert.equal(b.sidebarW, 252, 'the sidebar is not folded for the user')
    assert.equal(b.rail, 'false')
    assert.equal(b.railPref, null, 'nothing written to the rail preference')
    // the To-do count includes the topic schedule shown in its Scheduled section
    assert.deepEqual(b.tabs.map(t => [t.id, t.count, t.role]), [['todo', '4', 'tab'], ['active', '0', 'tab'], ['review', '0', 'tab'], ['done', '2', 'tab']])
    assert.deepEqual(b.tabs.filter(t => t.selected).map(t => t.id), ['todo'], 'nothing running: the first lane with cards')
    assert.deepEqual(b.lanes, ['lane-todo'], 'one whole lane, no sliver, no rail')
    assert.equal(b.schedTopic, true, 'the Scheduled section sits in the shown To-do lane')
    assert.equal(b.gridOverflow, 0, 'no sideways scroll')
    assert.equal(b.folds, 0, 'no fold buttons in single-lane mode')
    await evaluate(`document.querySelector('[data-testid="lane-switch-active"]').click()`)
    await waitFor(async () => (await board()).lanes.join() === 'lane-active', 'active lane')
    b = await board()
    assert.deepEqual(b.tabs.filter(t => t.selected).map(t => t.id), ['active'], 'a picked empty lane stays shown')
    assert.equal(b.gridOverflow, 0)
    await evaluate(`document.querySelector('[data-testid="lane-switch-done"]').click()`)
    await waitFor(async () => (await board()).lanes.join() === 'lane-done', 'done lane')
    assert.equal((await board()).doneWindow, true, 'the 7-day / all toggle stays usable')
    // Wide: the upstream board, untouched; the single-lane mode never wrote a fold.
    await size(1440, 900)
    await waitFor(async () => !(await board()).single, 'multi-lane at 1440')
    b = await board()
    assert.equal(b.tabs.length, 0)
    assert.ok(b.lanes.filter(id => /^lane-(todo|active|review|done)$/.test(id)).length >= 3, b.lanes.join())
    assert.ok(b.folds >= 3, 'fold buttons are back')
    assert.equal(b.foldPref, null, 'board-lanes memory untouched')
    // Manual rail (⌘B choice) at 1024 gives the board 590px: plain upstream board, no switch.
    await evaluate(`localStorage.setItem('infinite-code:sidebar-rail', '1')`)
    await size(1024, 900)
    await send('Page.reload')
    await waitFor(async () => { const x = await board(); return x.rail === 'true' && x.lanes.length > 0 && x.boardW > 420 }, 'rail at 1024')
    b = await board()
    assert.equal(b.single, false, `board ${b.boardW}px is wide enough`)
    assert.equal(b.tabs.length, 0)
    // Phone keeps its own board.
    await evaluate(`localStorage.removeItem('infinite-code:sidebar-rail')`)
    await size(390, 844, true)
    await send('Page.reload')
    await waitFor(async () => (await board()).phone, 'phone board')
    assert.equal((await board()).tabs.length, 0, 'no lane switch on phones')
    assert.deepEqual(await evaluate('window.__pageErrors || []'), [])
  } finally {
    unwatch()
    await page?.close?.()
    await stop(browser?.proc)
    await stop(kernel?.proc)
    removeTempRoot(root)
  }
})
