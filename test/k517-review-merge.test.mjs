// @tier integration @area todos merge
import { test } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { existsSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createDeferredGate, waitUntil } from './helpers/deterministic.mjs'
import { head, setup } from './helpers/merge-kernel.mjs'

// 只延迟指定工作树解析目标提交的第一次回调，Git 本身照常执行。
function pauseRevision(todo, ref) {
  const gate = createDeferredGate()
  const original = childProcess.execFile
  function restore() {
    if (childProcess.execFile !== intercept) return
    childProcess.execFile = original
    syncBuiltinESMExports()
  }
  function intercept(cmd, args, opts, cb) {
    if (cmd === 'git' && opts.cwd === todo.worktreePath
        && args.includes('rev-parse') && args.at(-1) === ref) {
      restore()
      return original(cmd, args, opts, (...values) => gate.enter().then(() => cb(...values)))
    }
    return original.apply(this, arguments)
  }
  childProcess.execFile = intercept
  syncBuiltinESMExports()
  return {
    wait: () => gate.waitEntered(1, { timeoutMs: 15_000, label: `git rev-parse ${ref}` }),
    release() {
      restore()
      gate.release()
    },
  }
}

async function atHandoff(todo, startReview, whilePaused, ref = `${todo.reviewSha}^{commit}`) {
  const gate = pauseRevision(todo, ref)
  let request
  try {
    request = startReview()
    const entered = await Promise.race([gate.wait(), request.then(() => 0)])
    assert.equal(entered, 1, '审查没有等待指定的 Git 回调')
    await whilePaused()
  } finally {
    gate.release()
    await request
  }
  return request
}

async function approved(t) {
  const env = await setup(t, { autoMerge: false })
  const sessions = t.mock.method(env.runtime, 'createSession')
  const { id } = await env.approved('sync')
  const todo = env.todo(id)
  const reviewCounts = () => ({
    sessions: sessions.mock.calls.filter(c => c.arguments[0].role === 'reviewer').length,
    starts: env.events.filter(e => e.type === 'core.todo.review.started').length,
    records: env.todo(id).timeline.filter(e => e.kind === 'review.start').length,
  })
  const review = () => env.o.runIndependentReview({ todoId: id })
  const merge = () => env.o.mergeBuild({ todoId: id, caller: 'chief' })
  return { env, todo, id, reviewCounts, review, merge }
}

function assertMerged(env, id) {
  const done = env.todo(id)
  assert.equal(done.phase, 'done')
  assert.equal(done.mergeCommitSha, head(env.repo))
  assert.deepEqual(env.marks(id), ['merge.gate', 'merge.start'])
  assert.equal(done.timeline.filter(e => e.event.includes(`已合入 main（${done.mergeCommitSha.slice(0, 8)}）`)).length, 1)
  assert.deepEqual(env.db.listWorkJournal({ todoId: id }).map(row => row.eventKind), ['merged'])
  return done
}

test('#517 合入先完成，迟到的 request_review 不改 done、合入记录或已通过的裁决', async t => {
  const { env, todo, id, reviewCounts, merge } = await approved(t)
  const request = () => env.core.dispatchRpc('todo-action', { todoId: id, action: 'request_review' })
  let done
  await atHandoff(todo, request, async () => {
    assert.equal((await merge()).ok, true)
    done = assertMerged(env, id)
    assert.equal(existsSync(todo.worktreePath), false)
  })
  await waitUntil(() => env.todo(id).phase !== 'reviewing', { label: '复审结算' })
  const after = env.todo(id)
  assert.deepEqual({ phase: after.phase, verdict: after.review.verdict, marks: env.marks(id), ...reviewCounts() }, {
    phase: 'done', verdict: 'APPROVED', marks: ['merge.gate', 'merge.start'], sessions: 1, starts: 1, records: 1,
  })
  assert.equal(after.mergeCommitSha, done.mergeCommitSha)
  assert.equal(after.reviewSessionId, todo.reviewSessionId)
  assert.deepEqual(after.timeline, done.timeline)
  assert.equal(env.o.inFlightWork().cards, 0)
  await assert.rejects(request(), /Transition START_REVIEW is not allowed from phase "done"/)
})

test('#517 复审先启动，保留交接期间追加的记录，复审通过后正常合入', async t => {
  const { env, todo, id, reviewCounts, review, merge } = await approved(t)
  const result = await atHandoff(todo, review, () => env.db.appendTodoTimeline(id, '交接期间追加的审计记录'))
  assert.notEqual(result.sessionId, todo.reviewSessionId)
  await env.phase(id, 'review')
  assert.equal((await merge()).ok, true)
  const done = assertMerged(env, id)
  assert.equal(done.reviewSessionId, result.sessionId)
  assert.ok(done.timeline.some(e => e.event === '交接期间追加的审计记录'))
  assert.deepEqual(reviewCounts(), { sessions: 2, starts: 2, records: 2 })
})

for (const phase of ['review', 'merging']) {
  test(`#517 合入已取得卡锁，复审在 ${phase} 阶段返回不抢占合入`, async t => {
    const { env, todo, id, reviewCounts, review, merge } = await approved(t)
    let merging, gate
    try {
      const result = await atHandoff(todo, review, async () => {
        if (phase === 'review') gate = pauseRevision(todo, 'HEAD')
        else env.ctl.set('full.hold')
        merging = merge()
        await (gate ? gate.wait() : env.ctl.fullStarted(1))
        assert.equal(env.todo(id).phase, phase)
      })
      assert.equal(result.cancelled, true)
      assert.equal(result.todo.phase, phase)
      assert.deepEqual(reviewCounts(), { sessions: 1, starts: 1, records: 1 })
    } finally {
      gate?.release()
      env.ctl.clear('full.hold')
      await merging
    }
    assertMerged(env, id)
  })
}

test('#517 新复审已在同一提交上结算，先前的交接不能再启动一轮', async t => {
  const { env, todo, id, reviewCounts, review, merge } = await approved(t)
  let next
  const result = await atHandoff(todo, review, async () => {
    next = await review()
    await env.phase(id, 'review')
  })
  assert.equal(result.cancelled, true)
  assert.equal(result.todo.reviewSessionId, next.sessionId)
  assert.deepEqual(reviewCounts(), { sessions: 2, starts: 2, records: 2 })
  await merge()
  assertMerged(env, id)
})

test('#517 首审读取差异期间 HEAD 前进，不签发旧提交的审查', async t => {
  const env = await setup(t, { autoMerge: false })
  const todo = await env.build('initial')
  const review = () => env.o.runIndependentReview({ todoId: todo.id })
  const result = await atHandoff(todo, review, () => env.commit(todo.worktreePath, 'next.txt'), 'HEAD^{commit}')
  assert.equal(result.cancelled, true)
  assert.equal(env.todo(todo.id).reviewSessionId, '')
  assert.deepEqual(env.todo(todo.id).diffs, todo.diffs)
})

for (const [change, apply] of [
  ['新派发', (env, todo) => env.db.appendTodoTimeline(todo.id, '重新派审', { reviewDispatchId: 'new-dispatch' })],
  ['新会话', (env, todo) => env.db.updateTodo(todo.id, { reviewSessionId: 'new-session' })],
  ['审查绑定变更', (env, todo) => env.db.updateTodo(todo.id, { reviewSha: '' })],
  ['门禁提交单独变更', (env, todo) => env.db.updateTodo(todo.id, {
    testGate: { ...todo.testGate, headSha: '0'.repeat(40) },
  })],
  ['合入提交写入', (env, todo) => env.db.updateTodo(todo.id, { mergeCommitSha: head(env.repo) })],
  ['新提交', (env, todo) => env.commit(todo.worktreePath, 'next.txt')],
  ['强制关闭', (env, todo) => env.o.closeTodo({ todoId: todo.id, force: true })],
]) {
  test(`#517 交接期间发生${change}，过期复审返回现状且释放占位`, async t => {
    const { env, todo, id, reviewCounts, review } = await approved(t)
    let current
    const result = await atHandoff(todo, review, async () => {
      await apply(env, todo)
      current = env.todo(id)
    })
    assert.equal(result.cancelled, true)
    assert.deepEqual(result.todo, current)
    assert.deepEqual(env.todo(id), current)
    assert.deepEqual(reviewCounts(), { sessions: 1, starts: 1, records: 1 })
    assert.equal(env.o.inFlightWork().cards, 0)
  })
}
