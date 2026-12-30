// @tier integration @area merge
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { SMOKE_TESTS } from '../scripts/test-tiers.mjs'
import { runDeterministicTestGate } from '../src/core/gate-runner.mjs'
import {
  gateScope, mergeEligibility, stampGateScope, testCommandDigest, traceTestCommand,
} from '../src/core/two-stage-gate.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { copyWithImports } from './helpers/fake-worktree.mjs'
import { git, head, setup } from './helpers/merge-kernel.mjs'

const runner = 'node scripts/run-tests.mjs'
const scripts = { test: runner }

function check(command, scripts, gate) {
  return mergeEligibility({
    testCommand: command, scripts, gate, headSha: gate.headSha, clean: true,
    review: { verdict: 'APPROVED' }, reviewSha: gate.headSha,
  })
}

test('A01 名称筛选、跳过、分片和 only 经直调、转发或别名均不能复用旧全量记录', () => {
  for (const flags of [
    '--test-name-pattern green', '--test-name-pattern=green', '--test-name-pattern="^green$"',
    '--suite all --test-name-pattern=green',
    '--test-name-pattern=run-tests.mjs', '--test-name-pattern run-tests.mjs', '--test-name-pattern "prints --list"',
    '--test-name-pattern "prints --json and --list"', '--test-name-pattern "prints --suite smoke"',
    '--test-skip-pattern red', '--test-skip-pattern=red', '--test-shard 1/2', '--test-shard=1/2', '--test-only',
  ]) {
    for (const [command, manifest] of [
      [`${runner} ${flags}`], [`node --test ${flags}`], [`npm test -- ${flags}`], [`npm test -- ${flags}`, scripts],
      ['npm test', { test: 'npm run verify', verify: `${runner} ${flags}` }],
      ['npm test', { test: 'npm run ci', ci: `npm run verify -- ${flags}`, verify: runner }],
    ]) {
      const label = JSON.stringify([command, manifest])
      assert.equal(traceTestCommand(command, manifest).status, 'nonFull', label)
      assert.equal(gateScope(command, null, manifest), 'partial', label)
      for (const scope of ['full', undefined]) {
        const gate = { executed: true, exitCode: 0, headSha: 'a'.repeat(40), scope, testCommandDigest: testCommandDigest(command) }
        const v = check(command, manifest, gate)
        assert.deepEqual([v.ok, v.needsFullRun, v.reasonCode], [false, false, 'test_command_not_full'], label)
      }
    }
  }
})

test('A01 报告、并发、选项值和运行器 -- 后的字面量不筛选用例', () => {
  for (const command of [
    'npm test', 'npm test -- --suite all --test-concurrency 2', 'node --test --test-reporter=tap',
    `${runner} --test-reporter-destination --test-name-pattern=green`, `${runner} -- --test-shard=1/2`,
    'npm test -- -- --test-name-pattern=green', 'npm test # --test-only', 'node --test --test-name-patterns',
  ]) assert.equal(gateScope(command, null, scripts), 'full', command)
  for (const test of [`${runner} --test-timeout=$TIMEOUT`, `${runner} | echo --test-name-pattern=green`]) {
    assert.equal(traceTestCommand('npm test', { test }).status, 'unknown', test)
  }
})

test('A01 全部文件执行但只跑绿色用例，复核旧 full 时自动合入仍须停止', async t => {
  const env = await setup(t)
  const { repo } = env
  const outer = process.env
  t.after(() => { process.env = outer })
  process.env = {
    ...outer, IC_RENDER_GLOBAL_DIR: join(repo, '..', 'quota'), IC_TEST_TRACKS: '1', IC_TEST_CACHE: '0',
    npm_config_cache: join(repo, '..', 'npm-cache'),
  }
  delete process.env.NODE_TEST_CONTEXT
  copyWithImports(repo, 'scripts/run-tests.mjs', 'scripts/test-profile-reporter.mjs',
    'scripts/test-gate-progress-reporter.mjs', 'test/helpers/tier-guard.mjs')
  mkdirSync(join(repo, 'test/contracts'), { recursive: true })
  const unit = "// @tier unit\nimport { test } from 'node:test'\n"
  for (const file of SMOKE_TESTS) writeFileSync(join(repo, file), unit + "test('green', () => {})\n")
  writeFileSync(join(repo, 'test/red.test.mjs'), unit + `import { existsSync } from 'node:fs'
test('red-outside', () => { if (existsSync('bad.txt')) throw new Error('A01 red-outside') })
`)
  const aliases = { test: 'npm run verify', verify: `${runner} --test-name-pattern=green` }
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ type: 'module', scripts: aliases }))
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'green tests and red sentinel')
  const base = head(repo)
  env.set({ testCommand: 'npm test' })
  const { id, worktreePath, testGate } = await env.build('bad')
  const headSha = head(worktreePath)
  const run = async command => {
    const raw = await runDeterministicTestGate({ command, cwd: worktreePath, timeoutMs: 30_000 })
    return stampGateScope({ ...raw, headSha, testCommandDigest: testCommandDigest(command) }, { command, scripts: aliases })
  }
  const direct = `${runner} --test-name-pattern green`
  const filtered = await run(direct)
  const full = await run(runner)
  const green = SMOKE_TESTS.length
  assert.deepEqual([full.scope, full.exitCode, check(runner, aliases, full).reasonCode], ['full', 1, 'gate_failed'], full.outputTail)
  assert.match(full.outputTail, /A01 red-outside/)
  const results = [['npm test', testGate], [direct, filtered]].map(([command, gate]) => {
    assert.equal(gate.headSha, headSha)
    assert.deepEqual([gate.exitCode, gate.testFiles?.executed], [0, green + 1], gate.outputTail)
    // Node 的 TAP 可能把零匹配的文件包装也计为通过，取运行器按文件汇总的用例数。
    assert.ok(gate.outputTail.includes(`，${green} 项测试，失败 0，跳过 0`), gate.outputTail)
    const v = check(command, aliases, gate)
    return [gate.scope, v.ok, v.reasonCode]
  })
  const refused = ['partial', false, 'test_command_not_full']
  assert.deepEqual(results, [refused, refused])

  env.db.updateTodo(id, { testGate: { ...testGate, scope: 'full' } })
  await env.review(id)
  await waitUntil(() => env.marks(id).at(-1) === 'merge.stopped' || env.todo(id).phase === 'done',
    { label: '自动合入复核旧记录', timeoutMs: 20_000 })
  assert.equal(env.todo(id).reviewSha, headSha)
  assert.equal(env.marks(id).at(-1), 'merge.stopped')
  assert.deepEqual((await env.readiness(id)).blockers, ['test_command_not_full'])
  assert.equal(head(repo), base)
  assert.ok(!env.marks(id).includes('merge.start'))

  env.set({ testCommand: runner })
  const good = await env.build('good')
  assert.deepEqual([good.testGate.scope, good.testGate.exitCode, good.testGate.testFiles?.executed], ['full', 0, green + 1])
  assert.ok(good.testGate.outputTail.includes(`，${green + 1} 项测试，失败 0，跳过 0`), good.testGate.outputTail)
  await env.review(good.id)
  await env.phase(good.id, 'done')
  assert.equal(head(repo), env.todo(good.id).mergeCommitSha)
})
