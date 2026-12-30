// @tier integration @area merge
import assert from 'node:assert/strict'
import childProcess, { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildMergeCandidate, commitWorktreeChanges, ensureWorktree, mergeWorktreeBranch, removeStaleIndexLock } from '../src/core/git-engine.mjs'
import { createDeferredGate, createFileGate, waitUntil } from './helpers/deterministic.mjs'
import { isWorktreeRegistered } from './helpers/git-worktree.mjs'
import { git, head, setup } from './helpers/merge-kernel.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

function repository(t) {
  const { root } = tempDir(t, 'ic-k515-git-')
  const repoPath = join(root, 'repo')
  mkdirSync(repoPath)
  git(repoPath, 'init', '-b', 'main')
  git(repoPath, 'config', 'user.name', 'Test')
  git(repoPath, 'config', 'user.email', 'test@example.org')
  writeFileSync(join(repoPath, 'file'), 'base')
  git(repoPath, 'add', 'file')
  git(repoPath, 'commit', '-m', 'base')
  return { repoPath, worktreePath: join(root, 'card'), branchName: 'card', root }
}

// Delay delivery of a real Git result. The process has exited, but the caller has not resumed yet.
async function afterGit(matches, run, intervene) {
  const gate = createDeferredGate()
  const exec = childProcess.execFile
  childProcess.execFile = function (cmd, args, opts, cb) {
    if (cmd !== 'git' || !matches(args, opts.cwd)) return exec.apply(this, arguments)
    return exec(cmd, args, opts, (...result) => gate.enter().then(() => cb(...result)))
  }
  syncBuiltinESMExports()
  const pending = Promise.resolve().then(run)
  let result
  try {
    await Promise.race([gate.waitEntered(1, { timeoutMs: 20_000 }), pending])
    assert.ok(gate.enteredCount, '未经过预期的 Git 检查点')
    intervene()
  } finally {
    childProcess.execFile = exec
    syncBuiltinESMExports()
    gate.release()
    result = await pending
  }
  return result
}

for (const scenario of ['晚写', '锁定后晚写', '仅锁定', '修改已跟踪文件', '干净']) {
  test(`A02 合入后读取登记列表时${scenario}，回执、卡片、磁盘和 Git 登记一致`, async t => {
    const env = await setup(t, { autoMerge: false })
    const { id, worktreePath: wt, branchName } = await env.approved('cleanup')
    const before = head(env.repo)
    const sha = head(wt)
    const dirty = scenario.includes('晚写') || scenario === '修改已跟踪文件'
    const file = join(wt, scenario.includes('晚写') ? 'note.txt' : 'cleanup.txt')
    const { merge } = await afterGit(
      args => args.includes('worktree') && args.includes('list') && head(env.repo) !== before,
      () => env.o.mergeBuild({ todoId: id }),
      () => {
        if (scenario.includes('锁定')) git(env.repo, 'worktree', 'lock', '--reason', 'in use', wt)
        if (dirty) {
          writeFileSync(file, 'later')
          assert.equal(git(wt, 'status', '--porcelain'), scenario.includes('晚写') ? '?? note.txt' : 'M cleanup.txt')
        }
      },
    )
    const remove = scenario === '干净'
    assert.equal(head(env.repo), merge.mergeCommitSha)
    assert.equal(env.todo(id).phase, 'done')
    assert.deepEqual([merge.worktreeRemoved, merge.branchDeleted, existsSync(wt), await isWorktreeRegistered(env.repo, wt)],
      [remove, remove, !remove, !remove])
    assert.equal(env.todo(id).worktreePath, remove ? '' : wt)
    if (!remove) {
      assert.equal(head(env.repo, branchName), sha)
      assert.equal(readFileSync(file, 'utf8'), dirty ? 'later' : 'cleanup\n')
      assert.ok(merge.cleanupNote)
      assert.ok(env.todo(id).timeline.some(e => e.event.includes('已保留工作树') && e.event.includes(merge.cleanupNote)))
    }
  })
}

test('A02 审查忽略的未跟踪缓存仍阻止自动删除', async t => {
  const card = repository(t)
  const { worktreePath: wt, repoPath } = card
  await ensureWorktree(card)
  mkdirSync(join(wt, '__pycache__'))
  const file = join(wt, '__pycache__', 'x.pyc')
  writeFileSync(file, 'bin')
  assert.equal(git(wt, 'status', '--porcelain'), '?? __pycache__/')
  const merge = await mergeWorktreeBranch({ ...card, deleteBranchAfterMerge: true })
  assert.equal(merge.worktreeRemoved, false)
  assert.equal(await isWorktreeRegistered(repoPath, wt), true)
  assert.equal(readFileSync(file, 'utf8'), 'bin')
})

test('A02 最后一次 status 返回后写入文件，Git 仍有权拒绝删除', async t => {
  const card = repository(t)
  const { worktreePath: wt, repoPath } = card
  const before = head(repoPath)
  await ensureWorktree(card)
  writeFileSync(join(wt, 'file'), 'work')
  git(wt, 'commit', '-am', 'work')
  git(repoPath, 'config', 'status.showUntrackedFiles', 'no')
  const file = join(wt, 'note.txt')
  const merge = await afterGit(
    (args, cwd) => cwd === wt && args.includes('status') && head(repoPath) !== before,
    () => mergeWorktreeBranch({ ...card, deleteBranchAfterMerge: true }),
    () => writeFileSync(file, 'late'),
  )
  assert.equal(head(repoPath), merge.mergeCommitSha)
  assert.equal(merge.worktreeRemoved, false)
  assert.equal(merge.branchDeleted, false)
  assert.equal(readFileSync(file, 'utf8'), 'late')
  assert.equal(await isWorktreeRegistered(repoPath, wt), true)
})

for (const dirty of [false, true]) {
  test(`A02 有依赖软链时${dirty ? '晚写保留完整现场' : '干净树正常移除'}，依赖源不动`, async t => {
    const card = repository(t)
    const { repoPath, worktreePath: wt } = card
    const deps = join(repoPath, 'node_modules')
    mkdirSync(deps)
    writeFileSync(join(deps, 'marker'), 'source')
    writeFileSync(join(repoPath, '.git', 'info', 'exclude'), 'node_modules/\n')
    assert.deepEqual((await ensureWorktree(card)).bootstrapped, ['node_modules'])
    const merge = await afterGit(
      args => args.includes('worktree') && args.includes('list'),
      () => mergeWorktreeBranch({ ...card, deleteBranchAfterMerge: true }),
      () => { if (dirty) writeFileSync(join(wt, 'note.txt'), 'keep') },
    )
    assert.equal(merge.worktreeRemoved, !dirty)
    assert.equal(existsSync(join(wt, 'node_modules', 'marker')), dirty)
    assert.equal(readFileSync(join(deps, 'marker'), 'utf8'), 'source')
  })
}

test('A02 显式放弃仍能清理受管脏工作树，保留未合入分支', async t => {
  const env = await setup(t, { autoMerge: false })
  const { id, worktreePath: wt, branchName } = await env.build('discard')
  const sha = head(wt)
  writeFileSync(join(wt, 'note.txt'), 'discard me')
  const { discard } = await env.o.cancelBuild({ todoId: id, discard: true })
  assert.equal(discard.removed.length, 1)
  assert.equal(existsSync(wt), false)
  assert.equal(await isWorktreeRegistered(env.repo, wt), false)
  assert.equal(head(env.repo, branchName), sha)
})

test('A05 重新构建和审查前发现 external，不覆盖外部提交、不派发门禁', async t => {
  const env = await setup(t, { autoMerge: false })
  const { id, worktreePath: wt, branchName } = await env.build('file')
  const original = head(wt)
  const runs = env.ctl.runs()
  git(wt, 'switch', '-c', 'external', 'main')
  const external = env.commit(wt, 'file.txt', 'outside work\n')
  const error = await env.o.startBuild({ todoId: id, fresh: true }).then(() => '', e => e.message)
  await waitUntil(() => ['review', 'failed'].includes(env.todo(id).phase), { label: 'build settled' })
  assert.equal(head(env.repo, 'external'), external)
  assert.equal(head(env.repo, branchName), original)
  assert.equal(readFileSync(join(wt, 'file.txt'), 'utf8'), 'outside work\n')
  assert.match(error, /external/)
  writeFileSync(join(wt, 'note.txt'), 'keep')
  await assert.rejects(env.o.runIndependentReview({ todoId: id }), /external/)
  assert.equal(head(wt), external)
  assert.equal(git(wt, 'status', '--porcelain'), '?? note.txt')
  assert.deepEqual(env.ctl.runs(), runs)
})

test('A05 构建期间外部切换同一 SHA 的分支，结算保留文件、明确失败且不跑门禁', async t => {
  const gate = createDeferredGate()
  const env = await setup(t, { autoMerge: false, createAdapter: () => ({
    id: 'build-gate',
    onUpdate() { return () => {} },
    async createSession({ sessionId, cwd }) { return { sessionId, cwd } },
    async prompt() { await gate.enter(); return { stopReason: 'end_turn' } },
    async close() {},
  }) })
  const pending = env.build('late')
  try {
    await gate.waitEntered()
    const [{ worktreePath: wt }] = env.db.listTodos({})
    git(wt, 'switch', '-c', 'external')
    writeFileSync(join(wt, 'note.txt'), 'keep')
  } finally { gate.release() }
  const card = await pending
  assert.equal(head(env.repo, 'external'), head(env.repo))
  assert.equal(git(card.worktreePath, 'status', '--porcelain'), '?? note.txt')
  assert.equal(card.phase, 'failed')
  assert.match(card.lastError, /external/)
  assert.deepEqual(env.ctl.runs(), [])
})

for (const [scenario, mismatch] of [
  ['external', /external/], ['detached HEAD', /detached HEAD/], ['其他仓库', /公共目录/],
  ['子目录', /工作树根/], ['未登记目录', /未登记/],
]) {
  test(`A05 拒绝复用和提交到${scenario}，索引与 HEAD 不动`, async t => {
    const card = repository(t)
    await ensureWorktree(card)
    const wt = card.worktreePath
    if (scenario === 'external') git(wt, 'switch', '-c', 'external')
    if (scenario === 'detached HEAD') git(wt, 'switch', '--detach')
    if (scenario === '其他仓库') card.repoPath = repository(t).repoPath
    if (scenario === '子目录' || scenario === '未登记目录') {
      card.worktreePath = join(wt, 'nested')
      mkdirSync(card.worktreePath)
      if (scenario === '未登记目录') copyFileSync(join(wt, '.git'), join(card.worktreePath, '.git'))
    }
    const before = head(wt)
    writeFileSync(join(card.worktreePath, 'note.txt'), 'keep')
    if (scenario !== '子目录') await assert.rejects(ensureWorktree(card), mismatch)
    await assert.rejects(commitWorktreeChanges(card.worktreePath, 'checkpoint', card), mismatch)
    assert.equal(head(wt), before)
    assert.equal(git(wt, 'diff', '--cached', '--name-only'), '')
    assert.equal(readFileSync(join(card.worktreePath, 'note.txt'), 'utf8'), 'keep')
  })
}

test('A05 正常复用后在 add 返回前切换同一 SHA 的分支，拒绝 commit 和合入前补提交', async t => {
  const card = repository(t)
  const { worktreePath: wt, repoPath } = card
  await ensureWorktree(card)
  assert.equal((await ensureWorktree(card)).reused, true)
  writeFileSync(join(wt, 'note.txt'), 'keep')
  const before = head(wt)
  await assert.rejects(afterGit(
    (args, cwd) => cwd === wt && args.includes('add') && args.includes('-A'),
    () => commitWorktreeChanges(wt, 'checkpoint', card),
    () => git(wt, 'switch', '-c', 'external'),
  ), /external/)
  await assert.rejects(mergeWorktreeBranch(card), /external/)
  assert.equal(head(wt), before)
  assert.equal(head(repoPath, card.branchName), before)
  assert.equal(git(wt, 'diff', '--cached', '--name-only'), 'note.txt')
})

for (const aged of [false, true]) {
  test(`A06 真实 pre-commit 持有${aged ? '已老化' : '新'}的 index.lock，原提交完成且索引干净`, async t => {
    const card = repository(t)
    const { root, repoPath: repo } = card
    const before = head(repo)
    const lock = join(repo, '.git', 'index.lock')
    const gate = createFileGate(root, 'pre-commit')
    const hooks = join(repo, '.git', 'hooks')
    git(repo, 'config', 'core.hooksPath', hooks)
    writeFileSync(join(hooks, 'pre-commit'), `#!/bin/sh\n${gate.shWait('exit 0')}\n`, { mode: 0o755 })
    writeFileSync(join(repo, 'file'), 'next')
    const peer = spawn('git', ['commit', '-am', 'work'], { cwd: repo, stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    peer.stderr.on('data', data => { stderr += data })
    const closed = new Promise(resolve => peer.once('close', resolve))
    let held, rc, message
    try {
      await gate.waitReady()
      assert.ok(existsSync(lock))
      if (aged) {
        const old = new Date(Date.now() - 65_000)
        utimesSync(lock, old, old)
      }
      message = await ensureWorktree(card).then(() => '', err => err.message)
      held = peer.exitCode === null && existsSync(lock)
    } finally {
      gate.release()
      rc = await closed
    }
    assert.deepEqual({ held, rc, dirty: git(repo, 'status', '--porcelain') }, { held: true, rc: 0, dirty: '' }, stderr)
    assert.notEqual(head(repo), before)
    assert.equal(git(repo, 'show', 'HEAD:file'), 'next')
    assert.match(message, /index\.lock/)
    assert.equal((await ensureWorktree(card)).baseTipSha, head(repo))
  })
}

test('A06 合入检查和卡片自动提交都保留未知持有者的旧索引锁', async t => {
  const card = repository(t)
  await ensureWorktree(card)
  const { repoPath: repo, worktreePath: wt } = card
  writeFileSync(join(wt, 'file'), 'pending')
  for (const cwd of [repo, wt]) {
    const lock = git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock')
    writeFileSync(lock, 'held')
    utimesSync(lock, 1, 1)
    const job = cwd === repo ? buildMergeCandidate({ ...card, headSha: head(wt) }) : commitWorktreeChanges(wt, 'pending', card)
    await assert.rejects(job, /index\.lock/)
    assert.equal(removeStaleIndexLock(cwd, 0), false)
    assert.equal(readFileSync(lock, 'utf8'), 'held')
  }
  assert.equal(git(wt, 'diff', '--cached', '--name-only'), '')
})
