// @tier unit
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyStreamEvent, emptyLiveStream } from '../frontend/src/lib/chat-stream.js'
import { initialMotion, nextMotion } from '../frontend/src/lib/expand-motion.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import en from '../frontend/src/lib/i18n/en.js'
import {
  TASK_MOTION, completionDelay, springCurve, taskCollapsed, taskMotionStyle, taskProgress,
} from '../frontend/src/lib/chief-task-card.js'

test('#557 单次真实调用只占一行，终态前不报完成，缺回执不补成功', () => {
  let live = emptyLiveStream()
  const step = (event, fields = {}) => {
    live = applyStreamEvent(live, { event, run_id: 'r', ...fields }).state
    return taskProgress(live, false)
  }
  const start = step('run.started')
  assert.deepEqual([start.total, start.complete], [0, false])
  assert.equal(step('reasoning.delta', { text: '检查文件' }).thinking, 'running')
  const call = { call_id: 'a', name: 'read_file' }
  assert.equal(step('tool.started', call).total, 2)
  step('tool.completed', call)
  assert.equal(step('tool.started', call).done, 1)
  const draft = step('message.delta', { text: '已读取' })
  assert.deepEqual([draft.done, draft.total, draft.thinking, draft.reply, draft.complete], [2, 3, 'done', 'running', false])
  assert.equal(taskProgress(live, true).complete, true)
  step('tool.started', { call_id: 'b', name: 'check' })
  const missing = taskProgress(live, true)
  assert.deepEqual([missing.calls[1].status, missing.done, missing.total, missing.complete], ['unknown', 3, 4, false])
  assert.equal(live.tools[1].status, 'running')
  step('tool.failed', { call_id: 'b' })
  const failure = taskProgress(live, true)
  assert.deepEqual([failure.calls[1].status, failure.done, failure.complete], ['failed', 3, false])
})

test('#557 无工具、手动开收、阅读中的折叠与减少动态效果', () => {
  const only = taskProgress({ ...emptyLiveStream(), text: '正文' }, true)
  assert.deepEqual([only.total, only.done, only.complete], [1, 1, true])
  const auto = { total: 1, completed: true, reading: false }
  assert.equal(taskCollapsed({ ...auto, total: 0, completed: false }), true)
  assert.equal(taskCollapsed({ ...auto, completed: false }), false)
  assert.equal(taskCollapsed(auto), true)
  assert.equal(taskCollapsed({ ...auto, reading: true }), false)
  assert.equal(taskCollapsed({ ...auto, manual: false }), false)
  assert.equal(taskCollapsed({ ...auto, manual: true, completed: false }), true)
  assert.deepEqual([completionDelay(false), completionDelay(true)], [1100, 0])
})

test('#557 折叠中反向展开时旧的结束信号失效，减少动态立即落稳', () => {
  const closing = nextMotion(initialMotion(true), { type: 'toggle', open: false })
  const opening = nextMotion(closing, { type: 'toggle', open: true })
  assert.equal(nextMotion(opening, { type: 'end', token: closing.token }), opening)
  const settled = nextMotion(opening, { type: 'instant', open: false })
  assert.equal(nextMotion(settled, { type: 'end', token: opening.token }).phase, 'collapsed')
})

test('#561 中英文完成播报不再包含进度分数', () => {
  assert.equal(zh['chat.taskAnnouncement'], '任务已完成')
  assert.equal(en['chat.taskAnnouncement'], 'Tasks completed')
})

test('#561 移除划线，保留扫光、点阵、工具左缘淡出和两条弹簧曲线', () => {
  const { sweep, rest, dots, fade, tick, edge, enter, height, disc } = TASK_MOTION
  assert.equal('strike' in TASK_MOTION, false)
  assert.equal('--task-strike' in taskMotionStyle, false)
  assert.deepEqual([sweep, rest, dots, fade, tick, edge, enter], [1300, 400, 900, 80, 120, 160, 60])
  assert.deepEqual(height, { stiffness: 420, damping: 36, ms: 200 })
  assert.deepEqual([disc.stiffness, disc.damping], [500, 24])
  const samples = spring => springCurve(spring).slice(7, -1).split(', ').map(Number)
  const sizes = samples(disc).map(p => 8 + p * 10)
  assert.deepEqual([sizes[0], sizes.at(-1)], [8, 18])
  assert.ok(Math.max(...sizes) > 19 && Math.max(...sizes) < 20.1)
  const growth = samples(height)
  assert.ok(growth.every((p, i) => !i || p >= growth[i - 1]))
})
