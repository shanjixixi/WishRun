// @tier integration @area merge
// A01：同一个候选提交，冒烟通过、全量失败。只允许用后者判断能否合入。
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { TEST_SUITES, VALUE_FLAGS, extractSuiteArg } from '../scripts/run-tests.mjs'
import { SMOKE_TESTS } from '../scripts/test-tiers.mjs'
import { runDeterministicTestGate } from '../src/core/gate-runner.mjs'
import {
  gateScope, isNonFullTestCommand, mergeEligibility, stampGateScope, testCommandDigest, traceTestCommand,
} from '../src/core/two-stage-gate.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { copyWithImports } from './helpers/fake-worktree.mjs'
import { git, head, setup } from './helpers/merge-kernel.mjs'

const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts
const smoke = 'npm run test:smoke'
const passed = { executed: true, exitCode: 0, headSha: 'a'.repeat(40) }

function recheck(command, scripts, scope) {
  return mergeEligibility({
    testCommand: command, scripts, gate: { ...passed, scope, testCommandDigest: testCommandDigest(command) },
    headSha: passed.headSha, clean: true, review: { verdict: 'APPROVED' }, reviewSha: passed.headSha,
    candidate: { headTree: 'same', tree: 'same' },
  })
}

for (const suite of TEST_SUITES.filter(name => name !== 'all')) {
  test(`A01 显式选择 ${suite}：直接命令、脚本与转发参数都不能记为全量或复用旧证据`, () => {
    const aliases = { ...scripts, ci: 'npm run --silent verify', verify: `npm test -- --suite=${suite}` }
    for (const command of [
      `node scripts/run-tests.mjs --suite ${suite}`, `node scripts/run-tests.mjs --suite=${suite}`,
      `npm run test:${suite}`, 'npm run ci', `npm test -- --suite "${suite}"`,
      `sh -c 'node scripts/run-tests.mjs --suite=${suite}'`,
    ]) {
      assert.equal(traceTestCommand(command, aliases).status, 'nonFull', command)
      assert.equal(isNonFullTestCommand(command, aliases), true, command)
      assert.equal(gateScope(command, null, aliases), 'partial', command)
      assert.equal(stampGateScope(passed, { command, scripts: aliases }).scope, 'partial', command)
      for (const scope of ['full', undefined, 'affected']) {
        const v = recheck(command, aliases, scope)
        assert.deepEqual([v.ok, v.needsFullRun, v.reasonCode], [false, false, 'test_command_not_full'], command)
      }
    }
  })
}

test('A01 npm 消耗自己的 --，运行器的 -- 则结束选项解析', () => {
  const aliases = { ...scripts, choose: 'node scripts/run-tests.mjs --suite', nested: 'npm run choose --' }
  assert.equal(gateScope('npm run choose -- smoke', null, aliases), 'partial')
  assert.equal(gateScope('npm run nested -- unit', null, aliases), 'partial')
  assert.equal(gateScope('npm run choose -- all', null, aliases), 'full')
  assert.equal(isNonFullTestCommand('node scripts/run-tests.mjs -- --suite=smoke'), false)
  assert.equal(isNonFullTestCommand('npm test -- -- --suite=smoke', scripts), false)
})

test('A01 运行器选项的值即使形似 --suite 或 -- 也不改变范围解析', () => {
  for (const flag of VALUE_FLAGS) {
    const filtersTests = ['--test-name-pattern', '--test-skip-pattern', '--test-shard'].includes(flag)
    for (const args of [[flag, '--suite=render'], [flag, '--', '--suite=unit']]) {
      const command = `node scripts/run-tests.mjs ${args.join(' ')}`
      const { suite } = extractSuiteArg(args)
      assert.equal(suite, args.length === 2 ? 'all' : 'unit', command)
      assert.equal(isNonFullTestCommand(command), filtersTests || suite !== 'all', command)
    }
  }
})

test('A01 默认全量、显式 all 和缓存全量仍能补跑和复核，不凭脚本名或参数片段猜范围', () => {
  for (const command of ['npm test', 'npm run test:cached', 'npm test -- --suite all', 'node scripts/run-tests.mjs --suite=all',
    'npm test -- --test-reporter=tap --test-reporter-destination "prints --suite smoke"', 'npm test # --suite=unit']) {
    assert.equal(stampGateScope(passed, { command, scripts }).scope, 'full', command)
    assert.equal(recheck(command, scripts, 'full').ok, true, command)
    assert.equal(recheck(command, scripts, 'partial').needsFullRun, true, command)
  }
  assert.equal(gateScope(smoke, null, { 'test:smoke': scripts.test }), 'full')
})

async function fixture(t, autoMerge = false) {
  const env = await setup(t, { autoMerge, coreOptions: { mergeTrainLimit: 2 } })
  const { repo } = env
  // 嵌套 node --test 必须独立启动，不能沿用外层测试进程的上下文或缓存。
  const outer = process.env
  t.after(() => { process.env = outer })
  process.env = { ...outer, IC_RENDER_GLOBAL_DIR: join(repo, '..', 'quota'), IC_TEST_TRACKS: '1', IC_TEST_CACHE: '0' }
  delete process.env.NODE_TEST_CONTEXT
  copyWithImports(repo, 'scripts/run-tests.mjs', 'scripts/test-profile-reporter.mjs', 'scripts/test-gate-progress-reporter.mjs', 'test/helpers/tier-guard.mjs')
  mkdirSync(join(repo, 'test/contracts'), { recursive: true })
  writeFileSync(join(repo, SMOKE_TESTS[0]), "// @tier unit\nimport { test } from 'node:test'\ntest('smoke', () => {})\n")
  writeFileSync(join(repo, 'test/contracts/sentinel.test.mjs'), `// @tier integration
import { existsSync } from 'node:fs'
import { test } from 'node:test'
test('sentinel', () => { if (existsSync('bad.txt')) throw new Error('A01 red sentinel') })
`)
  const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
  pkg.scripts.test = scripts.test
  pkg.scripts['test:smoke'] = scripts['test:smoke']
  writeFileSync(join(repo, 'package.json'), JSON.stringify(pkg))
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'smoke and sentinel')
  env.set({ testCommand: smoke })
  return env
}

function assertUnmerged(env, id, base) {
  assert.equal(head(env.repo, 'main'), base)
  const todo = env.todo(id)
  assert.deepEqual([todo.review.verdict, todo.phase, todo.mergeCommitSha || ''], ['APPROVED', 'review', ''])
  assert.ok(!env.marks(id).includes('merge.start'))
}

for (const auto of [false, true]) {
  test(`A01 冒烟绿、全量红：${auto ? '审查通过后自动合入' : '总管 merge_build'} 不能推进 main`, async t => {
    const env = await fixture(t, auto)
    const base = head(env.repo)
    const { id, worktreePath, testGate } = await env.build('bad')
    assert.equal(testGate.scope, 'affected')
    const partial = await runDeterministicTestGate({ command: smoke, cwd: worktreePath })
    assert.deepEqual([partial.exitCode, partial.testFiles?.executed], [0, 1], partial.outputTail)
    const full = await runDeterministicTestGate({ command: 'npm test', cwd: worktreePath })
    assert.deepEqual([full.exitCode, full.testFiles?.executed], [1, 2], full.outputTail)
    assert.match(full.outputTail, /A01 red sentinel/)
    await env.review(id)
    if (auto) {
      await waitUntil(() => env.marks(id).at(-1) === 'merge.stopped' || env.todo(id).phase === 'done',
        { label: '自动合入结算', timeoutMs: 20_000 })
      assert.match(env.todo(id).timeline.findLast(e => e.kind === 'merge.stopped')?.event || '', /不能作为全量门禁/)
    } else {
      const result = await env.core.tools.get('merge_build').execute({ todo_id: id }, { identity: { sessionId: '' } })
      assert.equal(result.ok, false)
      assert.match(result.error, /不能作为全量门禁/)
    }
    assertUnmerged(env, id, base)
    assert.equal(env.todo(id).testGate.scope, 'affected')
    assert.deepEqual((await env.readiness(id)).blockers, ['test_command_not_full'])
  })
}

test('A01 回退到冒烟只记 partial，历史误记的 full 也被拒绝，改回 npm test 后补跑成功才合入', async t => {
  const env = await fixture(t)
  const base = head(env.repo)
  env.ctl.set('select.rc', 1)
  const { id, testGate } = await env.approved('good')
  assert.deepEqual([testGate.scope, testGate.exitCode, testGate.testFiles?.executed], ['partial', 0, 1])
  env.db.updateTodo(id, { testGate: { ...testGate, scope: 'full' } })
  assert.equal((await env.readiness(id)).check.reasonCode, 'test_command_not_full')
  await assert.rejects(env.o.mergeBuild({ todoId: id }), /不能作为全量门禁/)
  assertUnmerged(env, id, base)
  env.set({ testCommand: 'npm test' })
  await env.o.mergeBuild({ todoId: id })
  const landed = env.todo(id)
  const gate = landed.testGate
  assert.deepEqual([gate.stage, gate.scope, gate.exitCode, gate.testFiles?.executed], ['merge', 'full', 0, 2])
  assert.deepEqual([landed.phase, gate.merge.sha], ['done', head(env.repo)])
})

test('A01 列车准备接入第二张卡时改配冒烟：后车不能上车，队首也不能落仓', async t => {
  const env = await fixture(t)
  const base = head(env.repo)
  const lead = await env.approved('bad')
  const rider = await env.approved('rider')
  env.set({ testCommand: 'npm test', autoMergeAfterReview: true })
  const results = await Promise.allSettled([
    env.o.mergeBuild({ todoId: lead.id, onHold: () => env.set({ testCommand: smoke }) }),
    env.o.mergeBuild({ todoId: rider.id, autoMerged: true }),
  ])
  assert.ok(env.marks(lead.id).includes('merge.gate'))
  assert.ok(!env.marks(rider.id).includes('merge.gate'))
  for (const result of results) {
    assert.equal(result.status, 'rejected')
    assert.match(result.reason.message, /不能作为全量门禁/)
  }
  for (const { id } of [lead, rider]) assertUnmerged(env, id, base)
})
