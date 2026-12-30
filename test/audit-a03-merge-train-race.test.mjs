// @tier integration @area merge
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMergeQueue } from '../src/core/merge-queue.mjs'
import { createMergeTrain } from '../src/core/merge-train.mjs'
import { createDeferredGate, waitUntil } from './helpers/deterministic.mjs'
import { head, setup } from './helpers/merge-kernel.mjs'

test('A03 全量期间车头提交漂移并取消乘客，剩余乘客和同仓后车依次合入', async t => {
  const env = await setup(t, { autoMerge: false })
  const { ctl, repo, o } = env
  const base = head(repo)
  const [a, b, c, d] = [await env.approved('a'), await env.approved('b'), await env.approved('c'), await env.approved('d')]
  const merge = ({ id }) => o.mergeBuild({ todoId: id }).catch(err => err)
  const phase = ({ id }) => env.todo(id).phase
  ctl.set('full.hold')
  const [first, cancelled, rider] = [a, b, c].map(merge)
  let next
  try {
    await ctl.fullStarted(1)
    assert.deepEqual([a, b, c].map(phase), ['merging', 'merging', 'merging'])
    env.commit(a.worktreePath, 'late.txt')
    await o.cancelBuild({ todoId: b.id })
    const [refusal, stopped] = await Promise.all([first, cancelled])
    assert.match(refusal.message, /与已审查提交.*不一致.*重新审查/)
    assert.equal(stopped.mergeCancelled, true)
    assert.equal(env.marks(a.id).at(-1), 'merge.stopped')
    assert.deepEqual([a, b].map(phase), ['review', 'review'])
    assert.equal(head(repo), base)

    // C 的原请求必须自己接手队首。等它独立重测时再让 D 排队。
    await ctl.fullStarted(2)
    assert.equal(phase(c), 'merging')
    assert.equal((await o.getDiagnostics()).load.maps.inFlightMerges, 1)
    next = merge(d)
    await waitUntil(() => env.marks(d.id).at(-1) === 'merge.queued', { label: 'D queued behind C' })
    assert.match(env.todo(d.id).progress, new RegExp(`第 2 位.*等待 #${c.number}，`))
  } finally {
    ctl.clear('full.hold')
  }
  await env.phase(d.id, 'done')
  assert.deepEqual((await Promise.all([rider, next])).map(result => result.ok), [true, true])
  assert.deepEqual([a, b, c, d].map(phase), ['review', 'review', 'done', 'done'])
  assert.equal((await o.getDiagnostics()).load.maps.inFlightMerges, 0)
  assert.equal(ctl.fullRuns(), 3)
  assert.equal(head(repo, 'main~2'), base)
  for (const [card, ref] of [[c, 'main~1'], [d, 'main']]) {
    const done = env.todo(card.id)
    assert.equal(done.mergeCommitSha, head(repo, ref))
    assert.equal(done.reviewSha, head(repo, `${ref}^2`))
    assert.equal(done.testGate.exitCode, 0)
    assert.deepEqual(env.triggers(card.id).filter(x => x === 'merged'), ['merged'])
  }
})

test('A03 不存在的票下车不报错', () => {
  const queue = createMergeQueue()
  assert.doesNotThrow(() => queue.alight({ todoId: 'absent' }, { error: new Error('cancelled') }))
})

test('A03 同一张票重复下车无副作用，旧票也不能带走同卡新票或队尾', async t => {
  const queue = createMergeQueue()
  const hold = createDeferredGate()
  const join = (todoId, number) => queue.join({
    repoKey: 'repo', todoId, number, queuedAt: number, turn: async () => number === 1 ? hold.enter() : todoId,
  })
  const lead = join('lead', 1)
  try {
    const first = join('rider', 2)
    const { ticket } = queue.find('rider')
    const settled = t.mock.method(ticket, 'resolve')
    queue.board(ticket)
    queue.alight(ticket)
    queue.alight(ticket, { landed: 'duplicate' })
    assert.deepEqual(queue.waiting('repo'), [ticket])
    queue.board(ticket)
    queue.alight(ticket, { landed: 'landed' })
    assert.equal(await first, 'landed')
    queue.alight(ticket, { landed: 'duplicate' })

    const replacement = join('rider', 3)
    const tail = join('tail', 4)
    const current = queue.find('rider').ticket
    queue.board(current)
    queue.alight(ticket, { landed: 'stale' })
    assert.equal(settled.mock.callCount(), 1)
    assert.equal(queue.find('rider').running, true)
    assert.equal(queue.find('tail').position, 3)
    queue.alight(current)
    hold.release()
    assert.deepEqual(await Promise.all([lead, replacement, tail]), [undefined, 'rider', 'tail'])
    assert.equal(queue.isBusy('repo'), false)
  } finally {
    hold.release()
  }
})

// 在真实队列上分别注入清空队位、解锁的异常，观察每张票被交还的次数。
function trainWithFaults(t, configure) {
  const mergeQueue = createMergeQueue({
    publish(id, text) {
      if (id === 'b' && text === '') throw new Error('clear progress failed')
    },
  })
  const alight = t.mock.method(mergeQueue, 'alight')
  const cards = ['a', 'b', 'c', 'd'].map((id, number) => ({ id, number, phase: 'review' }))
  const db = {
    getTodo: id => cards.find(card => card.id === id),
    updateTodo(id, patch) { return Object.assign(this.getTodo(id), patch) },
  }
  const unlocked = []
  const train = createMergeTrain({
    db, mergeQueue, maxCars: 4, clock: Date.now, isStopping: () => false,
    readMergeFacts: async todo => ({ candidate: { sha: todo.id } }),
    lockCard() {},
    unlockCard(id) {
      unlocked.push(id)
      if (id === 'c') throw new Error('cleanup failed')
    },
    ...configure(db),
  })
  const requests = cards.map(todo => {
    const { id: todoId, number } = todo
    const merge = { input: { todoId }, claim: {} }
    return mergeQueue.join({
      repoKey: 'repo', todoId, number, queuedAt: number, merge,
      turn: async () => todoId === 'a' ? train.run({ repoKey: 'repo', todo, ...merge }) : todoId,
    }).catch(err => err)
  })
  function checkReleased() {
    assert.deepEqual(unlocked, ['b', 'c', 'd'])
    assert.deepEqual(alight.mock.calls.map(call => call.arguments[0].todoId), ['b', 'c', 'd'])
    assert.equal(mergeQueue.isBusy('repo'), false)
  }
  return { requests, cards, checkReleased }
}

test('A03 重判后每票只下车一次，清理异常不阻断后车或覆盖车头错误', async t => {
  const refused = new Error('review outdated')
  const { requests, cards, checkReleased } = trainWithFaults(t, db => ({
    judgeMergeFacts: todo => ({ todo, headSha: todo.id, verdict: { needsFullRun: true } }),
    assertMergeable(pass, input, { gating }) {
      if (gating) throw refused
      return pass
    },
    lockCard({ todoId }) {
      if (todoId === 'd') db.getTodo('b').phase = 'review' // B 上车后被取消
    },
  }))
  assert.equal(await requests[0], refused)
  assert.equal((await requests[1]).mergeCancelled, true)
  assert.deepEqual(await Promise.all(requests.slice(2)), ['c', 'd'])
  checkReleased()
  assert.ok(cards.every(card => card.phase === 'review'))
})

test('A03 已落仓的乘客结算抛错，保留完成态并继续结算剩余票', async t => {
  const failed = new Error('notification failed')
  const { requests, cards, checkReleased } = trainWithFaults(t, db => ({
    judgeMergeFacts: todo => ({ todo, headSha: todo.id, verdict: todo.phase === 'merging' ? { ok: true } : { needsFullRun: true } }),
    assertMergeable: pass => pass,
    recordMergeStart() {},
    landBranches: async ({ cars }) => cars,
    settleMerged({ todo }) {
      db.updateTodo(todo.id, { phase: 'done' })
      if (todo.id === 'b') throw failed
      return Promise.resolve(todo.id)
    },
  }))
  assert.equal(await requests[0], 'a')
  assert.deepEqual(await Promise.all(requests.slice(1)), [failed, 'c', 'd'])
  checkReleased()
  assert.ok(cards.every(card => card.phase === 'done'))
})
