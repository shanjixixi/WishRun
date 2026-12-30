// @tier render @area board shell
// #576 The chat may take all the width the board can spare: the divider goes on past 420px, where the board changes to
// one lane with a lane switch, down to BOARD_WIDTH_MIN. JS (drag, keys) and CSS (window resize) have to agree on it.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openCoreDb } from '../src/core/db.mjs'
import { BOARD_WIDTH_MIN, SPLIT_BOARD_MIN, SPLIT_CHAT_MIN, SPLIT_HANDLE_WIDTH } from '../frontend/src/lib/board-view.js'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { withPhonePage } from './helpers/phone-page.mjs'
import { DESKTOP_MOUSE_ARGS, findChromium, renderTest } from './helpers/real-render.mjs'
import { useWideFont } from './helpers/render-matrix.mjs'

const LANES = ['todo', 'active', 'review', 'done']

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  const repoPath = join(dataDir, '../repo')
  mkdirSync(repoPath)
  writeFileSync(join(repoPath, 'main.mjs'), `// ${'one long line '.repeat(20)}\n`)
  const git = (...args) => execFileSync('git', ['-c', 'user.email=dev@example.com', '-c', 'user.name=Dev', '-c', 'commit.gpgsign=false', ...args], { cwd: repoPath, stdio: 'ignore' })
  git('init', '-q', '-b', 'main')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  try {
    db.updateSettings({ onboardingCompleted: true })
    const agentId = db.saveAgent({ id: 'agent-ui', name: '前端主程（桌面与手机界面）', role: 'builder' }).id
    const projectId = db.createProject({ name: 'Observatory-Atlas-Workspace', repoPath, autoDispatch: false }).id
    const topicId = db.createTopic({ title: '观测周报与星图发布计划（含离线地图与历史归档）', projectId }).id
    const card = (phase, title, kind = 'research') => db.updateTodo(db.createTodo({ projectId, topicId, title, kind }).id, { phase, agentId })
    card('failed', 'refactor-one-long-unbroken-name-frontend/src/components/WorkbenchView.jsx')
    card('review', '逐页核对主要页面与关键状态，量化溢出、遮挡和难用点，并给出分级修复清单', 'code')
    card('confirm', '部署到生产环境并回读版本号', 'deploy')
    for (let i = 1; i <= 12; i++) card('done', `整理第 ${i} 批月相记录`)
  } finally {
    db.close()
  }
}

/** The split as it is on screen, and everything that sticks out of the board. */
function look() {
  const one = s => document.querySelector(s)
  const width = s => one(s).getBoundingClientRect().width
  const pane = one('.ic-board-pane')
  const { left, right } = pane.getBoundingClientRect()
  const outside = el => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.left < left - 0.5 || r.right > right + 0.5) }
  const scrolls = s => [...pane.querySelectorAll(s)].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)
  const body = one('.ic-kanban-col-body')
  return {
    chat: width('.ic-chat-pane'), handle: width('.ic-split-handle'), board: width('.ic-board-pane'),
    total: one('.ic-workbench').clientWidth, measured: Number(pane.dataset.boardWidth),
    lanes: [...one('.ic-kanban-grid').children].map(el => el.dataset.testid),
    tabs: [...pane.querySelectorAll('.ic-lane-switch-btn')].map(el => [el.dataset.testid.slice(12), el.getAttribute('aria-selected'), el.querySelector('.ic-count-pill').textContent]),
    outside: [...pane.querySelectorAll('.ic-subtabs *, .ic-lane-switch *, .is-single-lane .ic-kanban-grid *')]
      .filter(el => !el.closest('svg, .ic-card-beam, .ic-sr-only') && outside(el)).map(el => el.className),
    scrolls: scrolls('.ic-subtabs, .ic-subtabs .ic-tab-group, .ic-lane-switch, .is-single-lane .ic-kanban-grid, .is-single-lane .ic-kanban-col-body, .is-single-lane .ic-todo-card'),
    page: document.documentElement.scrollWidth - innerWidth,
    lane: { fits: body.getBoundingClientRect().bottom <= innerHeight, more: body.scrollHeight - body.clientHeight },
  }
}

renderTest('#576 拖动分隔条：看板拖过 420px 变成单列加列切换器，最窄 280px，拖回恢复四列；窗口缩放、键盘、双击和刷新都守住同一组界限', {
  skip: !findChromium() && 'Chromium unavailable',
}, signal => withPhonePage(signal, seed, async ({ send, evaluate, wait, size, go, tap, key }) => {
  const mouse = (type, x, buttons = 0, clickCount = 1) => send('Input.dispatchMouseEvent', {
    type, x, y: 700, button: buttons || type !== 'mouseMoved' ? 'left' : 'none', buttons, clickCount,
  })
  const edge = () => evaluate("(r => r.x + r.width / 2)(document.querySelector('.ic-split-handle').getBoundingClientRect())")
  const stored = () => evaluate("localStorage.getItem('infinite-code:workbench-split')")
  const layout = async () => {
    await settleFrames(evaluate)
    await wait("(p => Math.round(p.getBoundingClientRect().width) === +p.dataset.boardWidth)(document.querySelector('.ic-board-pane'))")
    await waitCssSettled(evaluate, '.ic-kanban-grid', { signal })
    return evaluate(`(${look})()`)
  }
  /** `board` is the width expected on screen. Which form it takes follows from the width alone. */
  const check = async (board, label) => {
    const now = await layout()
    const single = board < SPLIT_BOARD_MIN
    assert.deepEqual([now.board, now.measured, now.handle, now.chat], [board, board, SPLIT_HANDLE_WIDTH, now.total - SPLIT_HANDLE_WIDTH - board], label)
    assert.equal(now.lanes.length, single ? 1 : 4, `${label}: lanes`)
    assert.deepEqual(now.tabs.map(([id]) => id), single ? LANES : [], `${label}: lane switch`)
    assert.deepEqual([now.outside, now.scrolls, now.page], [[], [], 0], `${label}: nothing sticks out or scrolls sideways`)
    assert.ok(now.lane.fits, `${label}: the lane ends inside the window`)
    return now
  }
  const open = async (locale, width) => {
    await size(width, 900)
    await go('&welcome=0&layout=split', locale)
  }

  for (const locale of ['zh', 'en']) {
    await open(locale, 1440)
    if (locale === 'en') await useWideFont(evaluate) // #585 as wide as on Linux
    await evaluate("document.querySelector('.ic-split-handle').focus()")
    await key('Home', 36)
    const start = await layout()
    assert.equal(start.lanes.length, 4)
    // One gesture over the line and back. The pointer stays on the divider as long as the board can follow.
    const from = await edge()
    const at = board => from + start.board - board
    await mouse('mouseMoved', from)
    await mouse('mousePressed', from, 1)
    for (const board of [600, SPLIT_BOARD_MIN, SPLIT_BOARD_MIN - 1, 360, 320, BOARD_WIDTH_MIN, 200, 340, SPLIT_BOARD_MIN - 1, SPLIT_BOARD_MIN, 500, BOARD_WIDTH_MIN]) {
      await mouse('mouseMoved', at(board), 1)
      await check(Math.max(board, BOARD_WIDTH_MIN), `${locale} drag to ${board}`)
    }
    await mouse('mouseReleased', at(BOARD_WIDTH_MIN))
    const narrow = await check(BOARD_WIDTH_MIN, `${locale} released`)
    assert.equal(await stored(), String(narrow.chat), 'the width beyond the old 720px limit is kept')
    assert.ok(narrow.chat > 720)

    // The first lane with cards, as on a narrow window. Each lane has its count, opens, and scrolls on its own.
    assert.deepEqual(narrow.tabs, [['todo', 'true', '1'], ['active', 'false', '0'], ['review', 'false', '2'], ['done', 'false', '12']])
    for (const id of ['done', 'review', 'active', 'todo']) {
      await tap(`[data-testid="lane-switch-${id}"]`)
      const { lanes, tabs, lane } = await check(BOARD_WIDTH_MIN, `${locale} ${id}`)
      assert.deepEqual(lanes, ['lane-' + id])
      assert.deepEqual(tabs.filter(tab => tab[1] === 'true').map(tab => tab[0]), [id])
      if (id === 'done') assert.ok(lane.more > 0, 'more cards than fit')
    }
    // The tools of the board are all in reach at its narrowest.
    for (const id of ['board-scope-project', 'board-scope-all', 'btn-board-filter', 'btn-board-filter']) await tap(`[data-testid="${id}"]`)
    // So is the text of a file: beside the 276px file list there would be 4px for it.
    await tap('.ic-board-pane > .ic-subtabs .ic-tab-btn:nth-child(3)')
    await wait("!!document.querySelector('.ic-repo-tree button')")
    await tap('.ic-repo-tree button')
    await wait("!!document.querySelector('.ic-repo-viewer .ic-code-pre')")
    const repo = await evaluate(`(() => {
      const box = s => document.querySelector(s).getBoundingClientRect()
      const pane = box('.ic-board-pane'), tree = box('.ic-repo-tree'), text = box('.ic-repo-viewer .ic-code-pre')
      const wide = [...document.querySelectorAll('.ic-board-pane .ic-subtabs *, .ic-repo-viewer *')].filter(el => el.getBoundingClientRect().right > pane.right + 0.5)
      return { tree: tree.width, below: text.top >= tree.bottom, text: text.width, wide: wide.map(el => el.className) }
    })()`)
    assert.deepEqual([repo.tree, repo.below, repo.wide], [BOARD_WIDTH_MIN, true, []], `${locale} repository`)
    assert.ok(repo.text > 200, `${locale}: ${repo.text}px for the text of a file`)
    await tap('[data-testid="board-tab"]')
  }

  // A smaller window takes from the chat first. Below both minimums the chat keeps its 360px. The choice itself stays.
  const kept = await stored()
  for (const width of [1200, 1024, 861, 1440]) {
    await size(width, 900)
    const { total } = await layout()
    await check(Math.min(BOARD_WIDTH_MIN, total - SPLIT_CHAT_MIN - SPLIT_HANDLE_WIDTH), `window ${width}`)
  }
  assert.equal(await stored(), kept)
  await size(1680, 900)
  await check(BOARD_WIDTH_MIN + 240, 'a wider window gives the room to the board')
  await open('zh', 1440)
  await check(BOARD_WIDTH_MIN, 'after a reload')

  // Keys: 16px, 64px with Shift, never past the limit.
  await evaluate("document.querySelector('.ic-split-handle').focus()")
  await key('ArrowRight', 39)
  await check(BOARD_WIDTH_MIN, 'at the limit')
  await key('ArrowLeft', 37)
  await check(BOARD_WIDTH_MIN + 16, 'one step back')
  await key('ArrowRight', 39)
  await check(BOARD_WIDTH_MIN, 'and forth')
  const reset = async label => {
    assert.equal(await stored(), null, label)
    assert.equal((await layout()).lanes.length, 4, label)
    return (await layout()).board
  }
  await key('Escape')
  const initial = await reset('Escape')
  await key('ArrowRight', 39)
  await check(Math.round(initial - 16), 'from the default width')
  await key('Home', 36)
  assert.equal(await reset('Home'), initial)

  const x = await edge()
  await mouse('mouseMoved', x)
  await mouse('mousePressed', x, 1)
  await mouse('mouseMoved', x + initial - 300, 1)
  await mouse('mouseReleased', x + initial - 300)
  await check(300, 'dragged once more')
  for (const n of [1, 2]) for (const type of ['mousePressed', 'mouseReleased']) await mouse(type, await edge(), type === 'mousePressed' ? 1 : 0, n)
  assert.equal(await reset('double click'), initial)

  // One lane is a matter of the split only: the full board has four, and the split comes back as it was.
  await evaluate("document.querySelector('.ic-split-handle').focus()")
  for (let i = 0; i < 40; i++) await key('ArrowRight', 39)
  await check(BOARD_WIDTH_MIN, 'by keys alone')
  await tap('[data-testid="btn-board-expand"]')
  await wait("!document.querySelector('.ic-split-handle') && document.querySelectorAll('.ic-kanban-grid > [data-testid^=lane-]').length === 4")
  await tap('[data-testid="btn-board-expand"]')
  await wait("!!document.querySelector('.ic-split-handle')")
  await check(BOARD_WIDTH_MIN, 'back from the full board')
}, { extraArgs: DESKTOP_MOUSE_ARGS }))
