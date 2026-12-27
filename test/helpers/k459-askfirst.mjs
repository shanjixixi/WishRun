// #459 Data shared by the render test and the screenshot script: a board with cards in every lane, and cards whose
// drawers have the longest heads there are. All of it is fictional.
import { openCoreDb } from '../../src/core/db.mjs'

const GATE = { executed: true, exitCode: 0, summary: '126 项测试全部通过', at: Date.now() }
const APPROVED = { verdict: 'APPROVED', summary: '通过：离线打开、缩放和切换语言都核对过。', reviewedAt: Date.now() }

export function seedAskFirst(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: 'star-atlas', displayName: '星图手册', autoDispatch: false })
    db.saveAgent({ id: 'agent-builder', name: '织光', role: 'builder' })
    db.saveAgent({ id: 'agent-reviewer', name: '观澜', role: 'reviewer' })
    db.createTopic({ id: 'tp-atlas', projectId: 'atlas', title: '离线星图第一版', autopilot: false })
    const todo = (id, phase, title, rest = {}) => db.createTodo({
      id, projectId: 'atlas', topicId: 'tp-atlas', phase, title, kind: 'code', agentId: 'agent-builder', reviewerAgentId: 'agent-reviewer', ...rest,
    })
    todo('td-plan', 'todo', '星座连线在低倍率下合并')
    todo('td-export', 'todo', '导出当天的观测清单', { kind: 'content' })
    todo('td-legend', 'todo', '亮度图例跟着配色走')
    todo('td-sync', 'queued', '同步收藏夹到另一台设备')
    todo('td-cache', 'todo', '离线星表的缓存与清理')
    todo('td-search', 'todo', '按名字搜索深空天体')
    todo('td-zoom', 'todo', '双指缩放时保持中心不动')
    // More than two lines on a 390px phone even without a CJK font.
    todo('td-review', 'review', '离线星图：断网也能打开上次浏览的星区，缩放与搜索照常可用，重新联网后补齐缺失的图块并提示更新时间，保留收藏的观测点、夜间配色以及上次选中的星座和视野范围', {
      branchName: 'feature/offline-atlas-tiles', testGate: GATE, review: APPROVED,
      spec: '断网时打开上次看过的星区。\n\n- 图块先读本机缓存\n- 联网后补齐缺失的图块\n- 页脚写明更新时间',
      acceptance: ['断网后能打开上次的星区', '重新联网后自动补齐', '页脚显示更新时间'],
    })
    todo('td-review-en', 'review', 'Offline atlas: reopen the last sky region without a network, keep zoom and search working, then fill in missing tiles', {
      branchName: 'feature/offline-atlas-tiles', testGate: { ...GATE, summary: '126 tests passed' }, review: { ...APPROVED, summary: 'Checked offline, zoomed in and in both languages.' },
      spec: 'Open the last sky region without a network.\n\n- Read tiles from the local cache first\n- Fill in missing tiles once online\n- Show when the data was updated',
      acceptance: ['Opens the last region offline', 'Fills in tiles once online'],
    })
    todo('td-failed', 'failed', '月相小组件的时区换算', { lastError: '测试没有通过：3 项时区用例失败' })
    todo('td-run-a', 'todo', '黄道坐标与赤道坐标互换')
    todo('td-run-b', 'todo', '夜间模式下的星等颜色')
    todo('td-closed', 'closed', '旧版星表导入')
    for (const [i, title] of ['手册目录与封面', '首次打开的引导', '星等换算说明', '四季星空的默认视角'].entries()) todo('td-done-' + i, 'done', title)
  } finally {
    db.close()
  }
}

/** Work under way. Not in the seed: a kernel that starts takes runs left over for interrupted. */
export function startRuns(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateTodo('td-run-a', { phase: 'building' })
    db.updateTodo('td-run-b', { phase: 'reviewing' })
  } finally {
    db.close()
  }
}

/**
 * What stays in place at the top of the drawer, and what is left for the card: { fixed, share, body }. The fixed part
 * is everything above the scroller.
 */
export const drawerFacts = `(() => {
  const drawer = document.querySelector('.ic-drawer').getBoundingClientRect(), body = document.querySelector('.ic-drawer-tab-body').getBoundingClientRect()
  return { fixed: Math.round(body.top - drawer.top), share: Math.round((body.top - drawer.top) / innerHeight * 100), body: Math.round(body.height) }
})()`

export const NOTE = "document.querySelector('.ic-drawer-note-actions').parentElement.querySelector('textarea')"
