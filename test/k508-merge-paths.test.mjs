// @tier integration @area merge todos
// #508 短路径查守卫，再在隔离内核中查 Git 写入和结算。合入队列等待期间仍是 review，queued 是构建排队。
import assert from 'node:assert/strict'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { allowedEvents, transitionPhase } from '../src/core/state-machine.mjs'
import { mergeEligibility, testCommandDigest } from '../src/core/two-stage-gate.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { git, head, setup } from './helpers/merge-kernel.mjs'

const approved = 'APPROVE@H1'
const confirmed = 'USER_CONFIRM@H1'
const trace = events => [...events, 'REQUEST_MERGE'].join(' → ')

// 用不同名字代表不同的提交和树。每次重跑都绑定当时的输入，先换命令再失败与先失败再换命令是两个节点。
function record({ headSha, baseTip, candidate, testCommand }, exitCode) {
  return {
    executed: true, scope: 'full', exitCode, headSha, testCommandDigest: testCommandDigest(testCommand),
    merge: { baseSha: baseTip, tree: candidate.tree },
  }
}

// 每条路径从一次有效授权出发，只引入失效事件、空提交和局部恢复（例如重新审查 H2 仍缺 H2 的全量）。
// 最多五个输入事件加一次合入请求。按层出队，第一次到达同一阶段和事实组合的路径最短。
function* shortestPaths() {
  const initial = {
    headSha: 'H1', baseTip: 'B1', candidate: { headTree: 'T1', tree: 'T1' }, clean: true, testCommand: 'npm test',
    caller: 'user', autoMerged: false, autoMergeAfterReview: true, uiConfirmPending: false, deployPending: false,
    review: null, reviewSha: '', unreviewedConfirmSha: '',
  }
  const gate = record(initial, 0)
  const queue = [
    {
      phase: transitionPhase('reviewing', 'REVIEW_APPROVED'), path: [approved],
      facts: { ...initial, gate, caller: 'chief', autoMerged: true, review: { verdict: 'APPROVED' }, reviewSha: 'H1' },
    },
    {
      phase: transitionPhase('building', 'BUILD_COMPLETED'), path: [confirmed],
      facts: { ...initial, gate, unreviewedConfirmSha: 'H1' },
    },
  ]
  const seen = new Set()
  for (const { phase, path, facts } of queue) {
    const key = JSON.stringify([phase, facts])
    if (seen.has(key)) continue
    seen.add(key)
    const events = allowedEvents(phase)
    if (events.includes('START_MERGE')) yield { phase, path, facts }
    if (path.length >= 5) continue
    const add = (name, patch, next = phase) => queue.push({ phase: next, path: [...path, name], facts: { ...facts, ...patch } })
    if (events.includes('BUILD_COMPLETED')) {
      add('BUILD_COMPLETED', { gate: record(facts, 0) }, transitionPhase(phase, 'BUILD_COMPLETED'))
    }
    if (events.includes('REVIEW_APPROVED')) {
      add('APPROVE@H2', { reviewSha: facts.headSha }, transitionPhase(phase, 'REVIEW_APPROVED'))
    }
    if (!events.includes('START_MERGE')) continue
    if (facts.headSha === 'H1') {
      add('PUSH_HEAD@H2', { headSha: 'H2', candidate: { headTree: 'T2', tree: facts.baseTip === 'B3' ? 'T2+delta' : 'T2' } })
    }
    if (facts.baseTip === 'B1') add('EMPTY_BASE', { baseTip: 'B2' })
    if (facts.baseTip !== 'B3') {
      add('CHANGE_BASE', { baseTip: 'B3', candidate: { ...facts.candidate, tree: facts.candidate.headTree + '+delta' } })
    }
    add('CHANGE_COMMAND', { testCommand: 'npm run ci' })
    add('RERUN_FAIL', { gate: record(facts, 7) })
    add('SKIPPED', { gate: { ...facts.gate, executed: false, exitCode: 0 } })
    add('DIRTY', { clean: false })
    if (path[0] === approved) {
      add('REVOKE_UI', { uiConfirmPending: true })
      add('REVOKE_DEPLOY', { deployPending: true })
      if (events.includes('REQUEST_CHANGES')) {
        add('REQUEST_CHANGES', { reviewSha: '' }, transitionPhase(phase, 'REQUEST_CHANGES'))
      }
      if (facts.headSha === 'H2' && events.includes('START_REVIEW')) {
        add('START_REVIEW', {}, transitionPhase(phase, 'START_REVIEW'))
      }
    } else {
      add('WITHDRAW', { unreviewedConfirmSha: '' })
      add('AS_CHIEF', { caller: 'chief' })
      add('AUTO', { autoMerged: true })
    }
  }
}

test('#508 最短路径：旧证据不能凭别的失效事件恢复效力，同树复用和本人未审确认仍有效', t => {
  // 只指定可单独复现的样例，不给组合编排拒绝优先级。所有组合都查有无直接放行。
  const examples = new Map([
    [[approved, 'PUSH_HEAD@H2'], ['review_outdated', false]],
    [[approved, 'PUSH_HEAD@H2', 'START_REVIEW', 'APPROVE@H2'], ['gate_sha_mismatch', true]],
    [[approved, 'CHANGE_COMMAND'], ['test_command_changed', true]],
    [[approved, 'CHANGE_BASE'], ['gate_base_moved', true]],
    [[approved, 'RERUN_FAIL'], ['gate_failed', false]],
    [[approved, 'CHANGE_COMMAND', 'RERUN_FAIL'], ['gate_failed', false]],
    [[approved, 'RERUN_FAIL', 'CHANGE_COMMAND'], ['test_command_changed', true]],
    [[approved, 'SKIPPED'], ['gate_missing', true]],
    [[approved, 'DIRTY'], ['worktree_dirty', false]],
    [[approved, 'REVOKE_UI'], ['ui_confirm_pending', false]],
    [[approved, 'REVOKE_DEPLOY'], ['deploy_pending', false]],
    [[approved, 'REQUEST_CHANGES', 'BUILD_COMPLETED'], ['review_missing', false]],
    ...['PUSH_HEAD@H2', 'WITHDRAW', 'AS_CHIEF', 'AUTO'].map(event => [[confirmed, event], ['review_missing', false]]),
  ].map(([path, expected]) => [trace(path), expected]))
  const passes = new Map([
    [trace([approved]), false], [trace([approved, 'EMPTY_BASE']), false],
    [trace([confirmed]), true], [trace([confirmed, 'EMPTY_BASE']), true],
  ])
  let count = 0
  for (const { phase, path, facts } of shortestPaths()) {
    const name = trace(path)
    const verdict = mergeEligibility(facts)
    const context = `${name}\n${JSON.stringify({ phase, facts, verdict })}`
    assert.equal(verdict.ok, passes.has(name), context)
    if (passes.has(name)) assert.deepEqual([verdict.needsFullRun, verdict.unreviewed], [false, passes.get(name)], context)
    if (examples.has(name)) assert.deepEqual([verdict.reasonCode, verdict.needsFullRun], examples.get(name), context)
    examples.delete(name)
    passes.delete(name)
    count++
  }
  assert.deepEqual([...passes.keys(), ...examples.keys()], [], '缺少必测路径')
  t.diagnostic(`已核对 ${count} 条互异的最短合入请求路径`)
})

// 主分支每次推进都留在 reflog，包括后来被退回的提交。merge.start 则在调用 Git 落仓前写入。
const tips = repo => git(repo, 'reflog', 'show', '--format=%H', 'main').split('\n').reverse()
function checkWrites(env, id, before, expected = []) {
  assert.deepEqual(tips(env.repo), [...before, ...expected])
  assert.equal(head(env.repo, 'main'), expected.at(-1) || before.at(-1))
  assert.equal(env.marks(id).filter(kind => kind === 'merge.start').length, expected.length)
  assert.equal(env.todo(id).mergeCommitSha || '', expected.at(-1) || '')
  assert.equal(env.db.listWorkJournal({ todoId: id }).filter(row => row.eventKind === 'merged').length, expected.length)
}

function kernelPath(events, run) {
  const name = events.join(' → ')
  test(`#508 Git：${name}`, async t => {
    const env = await setup(t, { autoMerge: false })
    try {
      await run(env)
    } catch (error) {
      const cards = env.db.listTodos({}).map(todo => ({
        title: todo.title, phase: todo.phase, head: existsSync(todo.worktreePath) ? head(todo.worktreePath) : '',
        reviewSha: todo.reviewSha, gate: todo.testGate?.headSha, rc: todo.testGate?.exitCode,
        digest: todo.testGate?.testCommandDigest, merge: todo.testGate?.merge, marks: env.marks(todo.id),
        ui: todo.uiConfirmedSha, deploy: todo.deployApprovedAt, asked: todo.unreviewedMergeAskSha,
      }))
      t.diagnostic(`${name}\n${JSON.stringify({ cards, runs: env.ctl.runs(), main: tips(env.repo) })}`)
      throw error
    }
  })
}

// 让夹具的选测入口报告不可用，构建时即跑过真正的全量子进程。此后的拒绝不能归因于只跑了选测。
async function fullBuild(env, title, grant) {
  env.ctl.set('select.rc', 1)
  const card = grant === approved ? await env.approved(title) : await env.build(title)
  const { testGate, reviewSha, review } = env.todo(card.id)
  const sha = head(card.worktreePath)
  assert.deepEqual([testGate.executed, testGate.scope, testGate.exitCode, testGate.headSha], [true, 'full', 0, sha])
  assert.equal(env.ctl.runs().at(-1), `full ${sha}`)
  if (grant === approved) assert.deepEqual([review?.verdict, reviewSha], ['APPROVED', sha])
  else assert.equal(reviewSha || '', '')
  return { id: card.id, worktreePath: card.worktreePath, sha, testGate }
}

// 从搜索结果取最短的单项变化，按路径在真仓库重放。授权由内核取得，不向内核灌入搜索用的模拟 SHA。
for (const { path, facts } of shortestPaths()) {
  if (path.length > 2) break
  const [grant, change] = path
  const direct = grant === approved ? ['PUSH_HEAD@H2', 'EMPTY_BASE', 'CHANGE_BASE'] : ['AS_CHIEF', 'AUTO']
  if (change && !direct.includes(change)) continue
  kernelPath([...path, 'REQUEST_MERGE'], async env => {
    const { repo, ctl } = env
    const { id, worktreePath, sha } = await fullBuild(env, 'direct', grant)
    env.set({ autoMergeAfterReview: true })
    const base = head(repo)
    const tree = head(repo, `${sha}^{tree}`)
    if (change === 'PUSH_HEAD@H2') assert.notEqual(env.commit(worktreePath, 'late.txt'), sha)
    if (change === 'EMPTY_BASE') git(repo, 'commit', '--allow-empty', '-m', 'empty')
    if (change === 'CHANGE_BASE') env.commit(repo, 'delta.txt')
    const before = tips(repo)
    if (grant === confirmed) {
      await assert.rejects(env.o.mergeBuild({ todoId: id, caller: 'user' }), /再次确认/)
      assert.equal(env.todo(id).unreviewedMergeAskSha, sha)
    }
    const request = { todoId: id, caller: facts.caller, autoMerged: facts.autoMerged, confirmUnreviewed: grant === confirmed }
    ctl.set('full.rc', 7)
    if (change === 'CHANGE_BASE') {
      await assert.rejects(env.o.mergeBuild(request), /exitCode=7/)
      const failed = env.todo(id).testGate
      assert.notEqual(failed.merge.tree, tree)
      assert.equal(failed.merge.baseSha, before.at(-1))
      assert.deepEqual([failed.preReview.exitCode, failed.firstFailure.exitCode, failed.exitCode], [0, 7, 7])
      assert.deepEqual(ctl.runs().slice(1), Array(2).fill(`full ${failed.merge.sha}`))
      ctl.clear('full.rc')
      await assert.rejects(env.o.mergeBuild(request), /exitCode=7/)
      assert.equal(ctl.fullRuns(), 3)
      checkWrites(env, id, before)
    } else if (change === 'PUSH_HEAD@H2' || change === 'AS_CHIEF' || change === 'AUTO') {
      await assert.rejects(env.o.mergeBuild(request), /审查/)
      checkWrites(env, id, before)
      assert.equal(ctl.fullRuns(), 1)
    } else {
      const { merge } = await env.o.mergeBuild(request)
      if (change === 'EMPTY_BASE') assert.notEqual(before.at(-1), base)
      assert.deepEqual([head(repo, 'main^1'), head(repo, 'main^2')], [before.at(-1), sha])
      assert.equal(head(repo, 'main^{tree}'), tree)
      assert.equal(ctl.fullRuns(), 1, '同一棵树不再补跑')
      assert.equal(env.todo(id).timeline.some(e => /用户已确认合入未审查分支/.test(e.event)), grant === confirmed)
      checkWrites(env, id, before, [merge.mergeCommitSha])
    }
  })
}

kernelPath([approved, 'PUSH_HEAD@H2', 'START_REVIEW', 'APPROVE@H2', 'REQUEST_MERGE'], async env => {
  const { id, worktreePath, sha } = await fullBuild(env, 'rereview', approved)
  const before = tips(env.repo)
  const current = env.commit(worktreePath, 'late.txt')
  await env.review(id)
  await env.phase(id, 'review')
  assert.deepEqual([env.todo(id).reviewSha, env.todo(id).testGate.headSha], [current, sha])
  env.set({ autoMergeAfterReview: true })
  env.ctl.set('full.rc', 7)
  await assert.rejects(env.o.mergeBuild({ todoId: id, autoMerged: true }), /exitCode=7/)
  assert.deepEqual(env.ctl.runs(), [`full ${sha}`, `full ${current}`, `full ${current}`])
  checkWrites(env, id, before)
})

// 只在全量子进程已经记下 HEAD、还没返回 rc 的窗口改变事实。即使中途断言失败也放行并收齐所有请求。
async function duringFull(env, input, change) {
  const { ctl, o } = env
  const pending = []
  const submit = request => pending.push(o.mergeBuild(request).catch(error => error))
  const next = ctl.fullRuns() + 1
  let results
  ctl.set('full.hold')
  try {
    submit(input)
    await ctl.fullStarted(next)
    await change(submit)
  } finally {
    ctl.clear('full.hold')
    results = await Promise.all(pending)
  }
  return results
}

for (const [grant, change] of [[approved, 'CHANGE_COMMAND'], [approved, 'PUSH_HEAD@H2'], [confirmed, 'PUSH_HEAD@H2']]) {
  kernelPath([grant, 'QUEUE', change, 'REQUEST_MERGE'], async env => {
    const { repo, ctl, o } = env
    const first = await env.approved('first')
    const { id, worktreePath, sha, testGate } = await fullBuild(env, 'waiting', grant)
    const before = tips(repo)
    const command = env.project.testCommand + ' v2'
    const [leader, waiting] = await duringFull(env, { todoId: first.id }, async submit => {
      submit({ todoId: id, ...(grant === confirmed ? { caller: 'user', confirmUnreviewed: true } : {}) })
      await waitUntil(() => env.marks(id).at(-1) === 'merge.queued', { label: '第二张卡已取号' })
      const ticket = env.todo(id).timeline.findLast(e => e.kind === 'merge.queued')
      assert.deepEqual([ticket.headSha, Boolean(ticket.unreviewed)], [sha, grant === confirmed])
      await assert.rejects(o.mergeBuild({ todoId: id }), { status: 409, mergeInFlight: true })
      if (change === 'CHANGE_COMMAND') env.set({ testCommand: command })
      else assert.notEqual(env.commit(worktreePath, 'late.txt'), sha)
      // 车头失败出队，基线保持不动。后车只需应对上面改变的一项事实。
      ctl.set('full.rc', 7)
    })
    assert.match(leader.message, /exitCode=7/)
    checkWrites(env, first.id, before)
    checkWrites(env, id, before)
    if (change === 'CHANGE_COMMAND') {
      assert.match(waiting.message, /exitCode=7/)
      const failed = env.todo(id).testGate
      assert.notEqual(testGate.testCommandDigest, testCommandDigest(command))
      assert.equal(failed.preReview.testCommandDigest, testGate.testCommandDigest)
      assert.equal(failed.testCommandDigest, testCommandDigest(command))
      assert.deepEqual(ctl.runs().slice(-2), Array(2).fill(`full ${sha} v2`))
    } else {
      assert.match(waiting.message, grant === confirmed ? /再次确认/ : /审查/)
      if (grant === confirmed) assert.equal(env.todo(id).unreviewedMergeAskSha, head(worktreePath))
      assert.equal(ctl.fullRuns(), 3, '只跑过等待卡的构建全量和车头的两次全量')
    }
  })
}

for (const ui of [true, false]) {
  kernelPath([approved, 'START_MERGE', ui ? 'REVOKE_UI' : 'REVOKE_DEPLOY', 'FULL_PASS', 'RECHECK'], async env => {
    const { id, worktreePath } = await env.approved(ui ? 'page.css' : 'ship')
    const before = tips(env.repo)
    env.set({ autoMergeAfterReview: true, requireUiConfirm: true, requireHumanForDeploy: true })
    // 只改变已保存的放行事实，待办由内核依据实时交付快照重新计算。
    env.db.updateTodo(id, ui ? { uiConfirmedAt: Date.now(), uiConfirmedSha: head(worktreePath) }
      : { kind: 'deploy', deployApprovedAt: Date.now() })
    const [error] = await duringFull(env, { todoId: id, autoMerged: true }, () => {
      env.db.updateTodo(id, ui ? { uiConfirmedAt: 0, uiConfirmedSha: '' } : { deployApprovedAt: 0 })
    })
    checkWrites(env, id, before)
    assert.equal(error.humanGate?.[ui ? 'uiHumanGate' : 'deployHumanGate'], true)
    const { phase, testGate } = env.todo(id)
    assert.deepEqual([phase, testGate.scope, testGate.exitCode], ['review', 'full', 0])
    assert.equal(env.openCard(id).facts.deliveryState[ui ? 'uiConfirmPending' : 'deployPending'], true)
  })
}

// 模拟业务库已提交、运行库回执未写回的重放窗口，保留真实 runId 和原始载荷。
function loseStamp(env, runId) {
  assert.ok(env.runtime.getOutboxEntry(runId).appliedAt > 0)
  env.runtime.db.prepare('UPDATE settlement_outbox SET applied_at = NULL WHERE run_id = ?').run(runId)
  assert.equal(env.runtime.getOutboxEntry(runId).appliedAt, null)
}

kernelPath([approved, 'REWORK@H2', 'REPLAY_APPROVAL', 'REWORK_FAIL@H3', 'REQUEST_MERGE'], async env => {
  const { id, worktreePath, sha } = await fullBuild(env, 'rework', approved)
  const before = tips(env.repo)
  const review = env.db.listAppliedSettlements({ todoId: id }).find(row => row.result.stage === 'review')
  assert.equal(review.result.reviewSha, sha)
  env.set({ autoMergeAfterReview: true })
  let previous = sha
  for (const rc of [0, 7]) {
    writeFileSync(join(worktreePath, 'fix.txt'), `fix ${rc}\n`)
    env.ctl.set('full.rc', rc)
    await env.o.requestChanges({ todoId: id, note: '重新验证' })
    await env.phase(id, rc ? 'failed' : 'review')
    const current = head(worktreePath)
    assert.notEqual(current, previous)
    previous = current
    loseStamp(env, review.runId)
    assert.deepEqual((await env.o.flushPendingTodoOutbox({ todoId: id })).applied, [])
    assert.ok(env.runtime.getOutboxEntry(review.runId).appliedAt > 0)
    const { reviewSha, testGate } = env.todo(id)
    assert.deepEqual([reviewSha, testGate.headSha, testGate.exitCode], ['', current, rc])
    await assert.rejects(env.o.mergeBuild({ todoId: id, autoMerged: true }), rc ? /exitCode=7/ : /审查/)
    checkWrites(env, id, before)
  }
  assert.equal(env.todo(id).reworkCount, 2)
  assert.equal(env.ctl.fullRuns(), 3)
})

kernelPath([approved, 'REQUEST_MERGE', 'REPLAY_SETTLEMENT', 'RESTART', 'REQUEST_MERGE'], async env => {
  const { id, sha } = await fullBuild(env, 'replay', approved)
  const before = tips(env.repo)
  env.set({ autoMergeAfterReview: true })
  const { merge } = await env.o.mergeBuild({ todoId: id, autoMerged: true })
  const landed = merge.mergeCommitSha
  const runId = `merge:${id}:${landed}`
  const receipts = () => env.db.listAppliedSettlements({ todoId: id }).filter(r => r.terminalKind === 'merge_completed')
  const original = receipts()
  assert.deepEqual(original.map(r => r.runId), [runId])
  assert.equal(head(env.repo, 'main^2'), sha)
  checkWrites(env, id, before, [landed])

  loseStamp(env, runId)
  const flush = () => env.o.flushPendingTodoOutbox({ todoId: id })
  assert.deepEqual((await Promise.all([flush(), flush()])).flatMap(r => r.applied), [])
  loseStamp(env, runId)
  await env.restart()
  await env.core.startupRecovery
  assert.ok(env.runtime.getOutboxEntry(runId).appliedAt > 0)
  await assert.rejects(env.o.mergeBuild({ todoId: id }), { status: 409, message: /已结束/ })
  assert.deepEqual(receipts(), original)
  assert.deepEqual(env.triggers(id).filter(trigger => trigger === 'merged'), ['merged'])
  checkWrites(env, id, before, [landed])
})
