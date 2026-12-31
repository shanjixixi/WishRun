// A board with something in every part of a card, and the tools to move the divider beside it. All of it is fictional.
import { openCoreDb } from '../../src/core/db.mjs'

const MIN = 60_000
const GATE = { executed: true, exitCode: 0, summary: '126 项测试全部通过', at: Date.now() }
const APPROVED = { verdict: 'APPROVED', summary: '离线打开、缩放和切换语言都核对过。', reviewedAt: Date.now() }
// Longer than the five lines of the widest lane, also where a machine without a Chinese font draws narrow boxes instead.
const LONG = '离线星图：断网也能打开上次浏览的星区，缩放与搜索照常可用，重新联网后补齐缺失的图块并提示更新时间，保留收藏的观测点、夜间配色以及上次选中的星座和视野范围，换一台设备登录后从云端恢复，图块过期时在页脚给出提醒，并可以手动刷新，下载进度按星区分别显示，空间不足时先清理最久没有打开的星区，清理前列出名称和大小，确认以后才删除，收藏过的星区不会被清理'
const PROGRESS = '已补齐断网打开与缩放两条路径，正在核对重新联网后的图块补齐顺序，接着写观测点收藏的回归测试'
const PLAN = ['读代码', '写缓存层', '接入星图', '补回归测试', '检查窄屏'].map((content, i) => ({ content, status: i < 2 ? 'completed' : i === 2 ? 'in_progress' : 'pending' }))

export function seedBoard(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: 'star-atlas', displayName: '星图手册', autoDispatch: false })
    db.saveAgent({ id: 'agent-builder', name: '织光', role: 'builder', modelConfigs: [{ id: 'demo', harness: 'hermes-acp', model: 'vendor/demo-large-preview' }] })
    db.saveAgent({ id: 'agent-reviewer', name: '观澜', role: 'reviewer', modelConfigs: [{ id: 'demo-r', harness: 'hermes-acp', model: 'vendor/demo-small' }] })
    db.createTopic({ id: 'spare', title: '历史记录', autopilot: false })
    db.createTopic({ id: 'tp-atlas', projectId: 'atlas', title: '离线星图第一版', autopilot: false })
    db.appendTopicMessage('tp-atlas', { role: 'user', content: '离线星图做到哪一步了？断网时能不能直接打开上次的星区？' })
    db.appendTopicMessage('tp-atlas', { role: 'assistant', content: '断网后能打开上次看过的星区，缩放和搜索都照常。还差重新联网后的补齐，今天收尾。' })
    const todo = (id, phase, title, rest = {}) => db.createTodo({
      id, projectId: 'atlas', topicId: 'tp-atlas', phase, title, kind: 'code', agentId: 'agent-builder', reviewerAgentId: 'agent-reviewer', ...rest,
    })
    todo('td-plan', 'todo', LONG)
    todo('td-export', 'todo', '导出当天的观测清单，按升起时间排序并附上最佳观测方位', { kind: 'content' })
    todo('td-sync', 'queued', '同步收藏夹到另一台设备')
    todo('td-run', 'todo', LONG, { kind: 'content' })
    todo('td-check', 'todo', '夜间模式下的星等颜色与图例对照，逐个主题核对对比度', { kind: 'research' })
    todo('td-review', 'review', LONG, { testGate: GATE, review: APPROVED, diffs: [{ path: 'src/atlas/tiles.js', status: 'modified', additions: 12, deletions: 3, hunk: '@@ -1 +1 @@\n-a\n+b\n' }] })
    todo('td-failed', 'failed', '月相小组件的时区换算：跨日界线的城市显示成前一天', { lastError: '测试没有通过：3 项时区用例失败' })
    todo('td-flight', 'review', LONG, { testGate: GATE, review: APPROVED })
    for (const [i, title] of ['手册目录与封面', '首次打开的引导', LONG].entries()) todo('td-done-' + i, 'done', title, { testGate: GATE, review: APPROVED })
    for (const id of ['td-review', 'td-failed', 'td-flight']) db.updateTodo(id, { progress: PROGRESS, progressUpdatedAt: Date.now() - 6 * MIN })
  } finally {
    db.close()
  }
}

/** Work under way. Not in the seed: a kernel that starts takes runs left over for interrupted. */
export function startWork(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateTodo('td-run', { phase: 'building', progress: PROGRESS, progressUpdatedAt: Date.now() - 2 * MIN, agentTodos: PLAN })
    db.updateTodo('td-check', { phase: 'reviewing', progress: '核对浅色主题', progressUpdatedAt: Date.now() - MIN })
  } finally {
    db.close()
  }
}

export const SPLIT_KEY = 'infinite-code:workbench-split'
const HANDLE = "document.querySelector('[data-testid=workbench-split-handle]')"

/** The tools of `withPhonePage` for the divider and the cards next to it. */
export function splitPage({ evaluate, wait, send, go }) {
  const box = sel => evaluate(`(r => r && ({ left: r.left, right: r.right, width: r.width }))(document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect())`)
  // At rest for three frames in a row. With reduced motion every change of style is a very short transition, which a busy
  // machine starts some frames late, and until then all of the page agrees on the old width. So nothing may be in transition,
  // and React has to know the width: lanes, the head of the board and the divider follow it, a frame after the page itself.
  const settle = () => wait(`new Promise(resolve => {
    let calm = 0, left = 100
    const step = () => {
      const bench = document.querySelector('.ic-workbench'), pane = document.querySelector('.ic-board-pane')
      const moving = !pane || bench.getAnimations({ subtree: true }).some(a => a.playState === 'running' && a.effect?.getComputedTiming().endTime !== Infinity)
      const known = pane && (!pane.offsetWidth || Number(pane.dataset.boardWidth) === Math.round(pane.getBoundingClientRect().width))
      calm = !moving && known ? calm + 1 : 0
      if (calm === 3 || --left === 0) resolve(calm === 3)
      else requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  })`, 'the board is at rest')
  const mouse = (type, x, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y: 420, button: 'left', ...extra })
  /** Moves the pointer and waits until the page has handled this very move. Chromium answers it at once and delivers it with a later frame. */
  const move = async (x, extra) => {
    await evaluate(`window.pointerThere = false; addEventListener('pointermove', function seen(e) {
      if (Math.abs(e.clientX - ${x}) >= 1) return
      removeEventListener('pointermove', seen, true)
      window.pointerThere = true
    }, true)`)
    await mouse('mouseMoved', x, extra)
    await wait('window.pointerThere', `the pointer at ${x}`)
  }
  const at = async () => (await box('[data-testid=workbench-split-handle]')).left + 3
  const released = () => wait("!document.querySelector('.ic-workbench.is-resizing')", 'the divider is let go')
  const tools = {
    box,
    settle,
    /** The chat starts at `width` (null: never dragged). */
    async load(width = null, { query = '', locale = 'zh' } = {}) {
      const keep = () => evaluate(width ? `localStorage.setItem('${SPLIT_KEY}', '${width}')` : `localStorage.removeItem('${SPLIT_KEY}')`)
      // The blank start page has no storage.
      await keep().catch(async () => { await go('&welcome=0', locale); await keep() })
      await go('&welcome=0&topic=tp-atlas' + query, locale)
      await wait(`!!document.querySelector('[data-testid=todo-card-td-run], [data-testid=lane-switch]')`)
      await settle()
    },
    /** Presses the divider, moves it by every step in turn and lets go. `each` runs while the button is down. */
    async drag(steps, each) {
      let x = await at()
      await mouse('mouseMoved', x, { button: 'none' })
      await mouse('mousePressed', x, { buttons: 1, clickCount: 1 })
      for (const step of steps) {
        x += step
        await move(x, { buttons: 1 })
        await settle()
        await each?.()
      }
      await mouse('mouseReleased', x, { clickCount: 1 })
      await released()
      await settle()
    },
    async click(times = 1) {
      const x = await at()
      await mouse('mouseMoved', x, { button: 'none' })
      for (let clickCount = 1; clickCount <= times; clickCount++) {
        await mouse('mousePressed', x, { buttons: 1, clickCount })
        await mouse('mouseReleased', x, { clickCount })
      }
      await released()
      await settle()
    },
    async press(key, modifiers = 0) {
      await evaluate(`${HANDLE}.focus()`)
      const windowsVirtualKeyCode = { ArrowLeft: 37, ArrowRight: 39, Home: 36, Escape: 27 }[key]
      for (const type of ['rawKeyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode, modifiers })
      await settle()
    },
    /** Drags until the board is this wide. */
    async board(width, each) {
      const now = (await box('.ic-board-pane')).width
      if (Math.round(now) !== width) await tools.drag([now - width], each)
    },
    stored: () => evaluate(`localStorage.getItem('${SPLIT_KEY}')`),
    handle: () => evaluate(`(el => ['min', 'max', 'now'].map(name => Number(el.getAttribute('aria-value' + name))))(${HANDLE})`),
    sizes: async () => ({ chat: (await box('.ic-chat-pane')).width, board: (await box('.ic-board-pane')).width }),
    pick: async lane => {
      await evaluate(`document.querySelector('[data-testid=lane-switch-${lane}]')?.click()`)
      await wait(`!!document.querySelector('[data-testid=lane-${lane}]')`)
      await settle()
    },
  }
  return tools
}

/**
 * What a card looks like: the width of its lane, type sizes, texts, and what a box cuts off. `shown` is the number of
 * lines on screen, `whole` how many the same text takes in the same box without a limit, with the fonts of this machine.
 */
export const cardFacts = id => `(() => {
  const card = document.querySelector('[data-testid="todo-card-${id}"]'), css = getComputedStyle(card)
  const px = (el, prop = 'fontSize') => el && Math.round(parseFloat(getComputedStyle(el)[prop]) * 100) / 100
  const $ = sel => [...card.querySelectorAll(sel)].find(el => el.getClientRects().length)
  const title = $('.ic-todo-card-title'), progress = $('.ic-todo-card-progress-text'), lane = card.closest('.ic-kanban-col'), box = card.getBoundingClientRect()
  const text = el => {
    if (!el) return null
    const style = getComputedStyle(el), lines = node => Math.round(node.getBoundingClientRect().height / parseFloat(style.lineHeight))
    const copy = el.cloneNode(true)
    copy.style.cssText = 'position: absolute; visibility: hidden; -webkit-line-clamp: none; width: ' + el.getBoundingClientRect().width + 'px'
    el.after(copy)
    const facts = { text: el.textContent, limit: style.whiteSpace === 'nowrap' ? 1 : Number(style.webkitLineClamp), shown: lines(el), whole: lines(copy) }
    copy.remove()
    return facts
  }
  const kind = $('.ic-todo-card-kind'), phase = $('.ic-todo-card-phase')
  return {
    lane: Math.round(lane.getBoundingClientRect().width), size: px(title), title: text(title), progress: text(progress),
    kind: kind?.textContent ?? null, phase: phase?.textContent ?? null, phaseCut: !phase || phase.scrollWidth > phase.clientWidth,
    small: [phase, $('.ic-card-live-strip'), $('.ic-todo-card-owner-name')].map(el => px(el)), padding: css.padding, gap: css.gap, phasePadding: phase && getComputedStyle(phase).padding,
    progressTexts: [...card.querySelectorAll('.ic-todo-card-progress-text')].filter(el => el.getClientRects().length).length,
    outside: [...card.querySelectorAll('*')].filter(el => !el.closest('.ic-card-beam, .ic-sr-only') && el.getClientRects().length).filter(el => { const r = el.getBoundingClientRect(); return r.left < box.left - 0.5 || r.right > box.right + 0.5 || r.top < box.top - 0.5 || r.bottom > box.bottom + 0.5 }).map(el => el.getAttribute('class')),
    sideways: [card, lane, lane.querySelector('.ic-kanban-col-body')].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className),
  }
})()`
