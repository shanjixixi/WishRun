// @tier integration @area merge
// #573 全量门禁不只看命令名：真运行器写清单，门禁进程拿候选提交自己的文件清单来核对。真 Git、真运行器、真合入，
// 每个反例的退出码都是 0。规则的逐项取舍见 k573-manifest-rules.test.mjs。
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { SMOKE_TESTS } from '../scripts/test-tiers.mjs'
import { runDeterministicTestGate } from '../src/core/gate-runner.mjs'
import { hasRunManifest } from '../src/core/git-engine.mjs'
import { isNonFullTestCommand, proveFullRun, stampGateScope } from '../src/core/two-stage-gate.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { copyWithImports } from './helpers/fake-worktree.mjs'
import { clickMerge, git, head, setup } from './helpers/merge-kernel.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const scripts = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).scripts
const RUNNER = 'scripts/run-tests.mjs'
const KNOWN = 'test/known-skips.json'
const GREEN = SMOKE_TESTS[0]
const OPTIONAL = 'test/optional.test.mjs'
const SENTINEL = 'test/contracts/sentinel.test.mjs'
const unit = body => `// @tier unit\nimport { test } from 'node:test'\n${body}\n`

/** This repository's runner with three test files: a smoke test, one with a known skip, and one that is red when bad.txt exists. */
function writeProject(repo, extra = {}) {
  copyWithImports(repo, RUNNER, 'scripts/test-profile-reporter.mjs', 'scripts/test-gate-progress-reporter.mjs', 'test/helpers/tier-guard.mjs')
  mkdirSync(join(repo, 'test/contracts'), { recursive: true })
  const pkg = { type: 'module', ...extra, scripts: { ...extra.scripts, test: scripts.test, 'test:smoke': scripts['test:smoke'], verify: 'npm test -- $PICK' } }
  for (const [file, text] of Object.entries({
    'package.json': JSON.stringify(pkg),
    '.node-version': process.versions.node, // declared, so the gate compares the version too
    [GREEN]: unit("test('smoke', () => {})"),
    [OPTIONAL]: unit("test('works', () => {})\ntest('live', { skip: 'needs a login' }, () => {})"),
    [SENTINEL]: unit("import { existsSync } from 'node:fs'\ntest('sentinel', () => { if (existsSync('bad.txt')) throw new Error('#573 red sentinel') })"),
    [KNOWN]: JSON.stringify([{ file: OPTIONAL, name: 'live', reason: 'needs a login' }]),
  })) writeFileSync(join(repo, file), text)
  git(repo, 'add', '-A')
  git(repo, 'commit', '-m', 'project with the runner')
}

/**
 * The runner of the fixture must not see the run this test is part of, nor share its browser quota. Without a test slot to
 * borrow it queues for one of its own, not behind the tests of other cards on this machine.
 */
function runnerEnv(root) {
  const { NODE_TEST_CONTEXT: _, NODE_OPTIONS: __, ...env } = process.env
  if (!env.IC_GATE_SESSION && !env.INFINITE_CODE_TEST_SESSION) Object.assign(env, { IC_GATE_DIRECTORY: join(root, 'slots'), INFINITE_CODE_HOST_PRESSURE_GUARD: '0' })
  return { ...env, IC_RENDER_GLOBAL_DIR: join(root, 'quota'), IC_TEST_TRACKS: '1', IC_TEST_CACHE: '0', npm_config_cache: join(root, 'npm-cache') }
}

const replaceIn = (repo, file, from, to) => {
  const text = readFileSync(join(repo, file), 'utf8')
  assert.equal(text.split(from).length, 2, `${file}: ${from}`)
  writeFileSync(join(repo, file), text.replace(from, () => to))
}
const setScript = (repo, name, line) => {
  const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
  pkg.scripts[name] = line
  writeFileSync(join(repo, 'package.json'), JSON.stringify(pkg))
}

function candidates(t) {
  const { root } = tempDir(t, 'ic-k573-gate-')
  const repo = join(root, 'repo')
  mkdirSync(repo)
  git(repo, 'init', '-b', 'main')
  git(repo, 'config', 'user.name', 'Test')
  git(repo, 'config', 'user.email', 'test@example.org')
  writeProject(repo)
  const env = runnerEnv(root)
  const base = head(repo)
  /** Runs `command` on a commit of its own on top of the base and returns the record the kernel would keep. */
  return async function check(command, { edit, env: extra = {}, baseSha = base } = {}) {
    git(repo, 'reset', '--hard', base)
    edit?.(repo)
    git(repo, 'add', '-A')
    git(repo, 'commit', '--allow-empty', '-m', 'candidate')
    const headSha = head(repo)
    const { scripts: own } = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'))
    const { runManifest, ...gate } = await runDeterministicTestGate({ command, cwd: repo, env: { ...env, ...extra }, timeoutMs: 60_000 })
    const proof = await proveFullRun({ gate, runManifest, repoPath: repo, headSha, baseSha })
    return { gate: stampGateScope(gate, { command, scripts: own, proof }), looksFull: !isNonFullTestCommand(command, own), runManifest, proof, headSha, tree: head(repo, 'HEAD^{tree}') }
  }
}

test('#573 真全量：清单写明实跑的文件、跳过、候选和工具链，核对通过才记 full', async t => {
  const check = candidates(t)
  const { gate, runManifest: { manifest }, headSha, tree } = await check('npm test')
  assert.equal(gate.exitCode, 0, gate.outputTail)
  assert.deepEqual([manifest.command, manifest.suite, manifest.filters], [[RUNNER], 'all', []])
  assert.deepEqual([manifest.headSha, manifest.tree], [headSha, tree])
  assert.deepEqual(manifest.planned, [SENTINEL, GREEN, OPTIONAL].sort())
  assert.deepEqual(new Map(manifest.executed), new Map([[SENTINEL, 1], [GREEN, 1], [OPTIONAL, 2]]))
  assert.deepEqual([manifest.missed, manifest.cancelled, manifest.stopped, manifest.exitCode], [[], 0, '', 0])
  assert.deepEqual(manifest.skips, [{ file: OPTIONAL, name: 'live', reason: 'needs a login' }])
  assert.ok(gate.nodeDeclared)
  assert.equal(manifest.toolchain.node, gate.nodeVersion)
  assert.deepEqual([gate.scope, gate.manifest], ['full', {
    digest: manifest.digest, files: 3, cached: 0, skipped: 1, headSha, tree, node: manifest.toolchain.node,
  }])

  // 单进程跑法走另一段代码，同样要交清单。
  const single = await check('npm test', { env: { IC_TEST_TRACKS: '0' } })
  assert.deepEqual([single.gate.scope, single.gate.manifest.files], ['full', 3], single.gate.outputTail)
})

const edited = (file, from, to) => repo => replaceIn(repo, file, from, to)
const bad = repo => writeFileSync(join(repo, 'bad.txt'), 'bad')
for (const [name, command, expected, options = {}] of [
  ['只执行一个文件', `npm test -- ${GREEN}`, /计划漏了 2 个测试文件/],
  ['别名把冒烟参数藏在变量里', 'npm run verify', /选测或筛选参数：.*--suite smoke/, { env: { PICK: '--suite smoke' }, edit: bad }],
  ['转发的用例筛选藏在变量里', 'npm run verify', /选测或筛选参数：.*--test-name-pattern=smoke/, { env: { PICK: '--test-name-pattern=smoke' }, edit: bad }],
  ['NODE_OPTIONS 筛掉失败用例', 'NODE_OPTIONS=--test-name-pattern=smoke npm test', /选测或筛选参数：.*--test-name-pattern=smoke/, { edit: bad }],
  ['全量失败被外层命令吞掉', 'npm test || true', /运行器退出码 1 与门禁退出码 0 不一致/, { edit: bad }],
  ['全量失败后用冒烟收尾', 'npm test || npm run test:smoke', /选测或筛选参数/, { edit: bad }],
  ['命令成功但没有执行测试', 'npm test', /没有交出运行清单/, { edit: repo => { bad(repo); setScript(repo, 'test', 'echo ok') } }],
  ['运行器的默认清单被缩短', 'npm test', /计划漏了 1 个测试文件：test\/contracts\/sentinel/, {
    edit: repo => { bad(repo); replaceIn(repo, RUNNER, "[...listDir('test'), ...listDir('test/contracts')]", "[...listDir('test')]") },
  }],
  ['跳过名单和跳过在同一张卡里扩充', 'npm test', /以外的 1 条用例：test\/contracts\/sentinel\.test\.mjs › sentinel（later）/, {
    edit: repo => {
      bad(repo)
      replaceIn(repo, SENTINEL, "test('sentinel', ", "test('sentinel', { skip: 'later' }, ")
      writeFileSync(join(repo, KNOWN), JSON.stringify([{ file: OPTIONAL, name: 'live' }, { file: SENTINEL, name: 'sentinel' }]))
    },
  }],
  ['失败用例改成待办', 'npm test', /以外的 1 条用例：.*› sentinel/, {
    edit: repo => { bad(repo); edited(SENTINEL, "test('sentinel', ", "test('sentinel', { todo: true }, ")(repo) },
    skipped: 2,
  }],
  ['清单被删掉', 'npm test && rm "$IC_GATE_RUN_MANIFEST_FILE"', /没有交出运行清单/],
  ['清单读不出来', 'npm test && rm "$IC_GATE_RUN_MANIFEST_FILE" && mkdir "$IC_GATE_RUN_MANIFEST_FILE"', /清单无法读取（EISDIR）/],
  ['清单被改短', `npm test && sed -i.bak 's#"${GREEN}",##' "$IC_GATE_RUN_MANIFEST_FILE"`, /校验值不符/],
  ['清单换成别的内容', 'npm test && echo "{}" > "$IC_GATE_RUN_MANIFEST_FILE"', /校验值不符/],
  ['候选删掉协议文件', 'npm test', /没有交出运行清单/, {
    edit: repo => { rmSync(join(repo, 'src/core/run-manifest.mjs')); setScript(repo, 'test', 'echo ok') },
  }],
]) {
  test(`#573 ${name}：命令看起来是全量、退出码是 0，仍不记 full`, { skip: process.platform === 'win32' && 'POSIX shell' }, async t => {
    const { gate, looksFull, runManifest } = await candidates(t)(command, options)
    assert.equal(gate.exitCode, 0, gate.outputTail)
    assert.equal(looksFull, true, '只看命令名分辨不出来')
    assert.equal(gate.scope, 'partial', gate.summary)
    assert.match(gate.manifest.problem, expected)
    if (options.skipped) assert.equal(runManifest.manifest.skipped, options.skipped)
  })
}

test('#573 Git 被杀掉就是没有答复，不当作没有协议的外部项目', { skip: process.platform === 'win32' && 'POSIX shell' }, async t => {
  const { root } = tempDir(t, 'ic-k573-git-')
  writeFileSync(join(root, 'git'), '#!/bin/sh\nkill -9 $$\n', { mode: 0o755 })
  const { PATH } = process.env
  t.after(() => { process.env.PATH = PATH })
  process.env.PATH = `${root}:${PATH}`
  await assert.rejects(hasRunManifest(root, 'd'.repeat(40)))
})

test('#573 没有协议文件的外部项目不要求清单；测试拿不到清单的位置和校验值', async t => {
  const check = candidates(t)
  // 基准分支也没有协议时才算外部项目。
  const { gate, proof, runManifest } = await check('npm test', {
    baseSha: '', edit: repo => { rmSync(join(repo, 'src/core/run-manifest.mjs')); setScript(repo, 'test', 'echo ok') },
  })
  assert.deepEqual([proof, runManifest, gate.scope, gate.exitCode, 'manifest' in gate], [null, undefined, 'full', 0, false])

  const seen = await check('npm test', {
    edit: edited(GREEN, "test('smoke', () => {})", `test('smoke', () => {
  const names = Object.keys(process.env).filter(name => name.startsWith('IC_GATE_RUN_MANIFEST'))
  if (names.length) throw new Error(names.join())
})`),
  })
  assert.deepEqual([seen.gate.exitCode, seen.gate.scope], [0, 'full'], seen.gate.outputTail)
})

// ---- The three ways into a merge ----

async function fixture(t, { autoMerge = false } = {}) {
  const { root } = tempDir(t, 'ic-k573-env-')
  const outer = process.env
  t.after(() => { process.env = outer })
  process.env = runnerEnv(root) // before the kernel starts: it picks its test queue then
  const env = await setup(t, { autoMerge, coreOptions: { mergeTrainLimit: 2 } })
  writeProject(env.repo, { scripts: { 'test:affected': 'node select.cjs' } })
  env.set({ testCommand: 'npm test' })
  return env
}

const stopped = (env, id) => env.todo(id).timeline.findLast(e => e.kind === 'merge.stopped')?.event || ''

function assertUnmerged(env, id, base) {
  assert.equal(head(env.repo, 'main'), base, '主线没有前进')
  const todo = env.todo(id)
  assert.deepEqual([todo.phase, todo.review.verdict, todo.mergeCommitSha || ''], ['review', 'APPROVED', ''])
  assert.ok(!env.marks(id).includes('merge.start'))
}

const entries = {
  '总管 merge_build': async (env, id) => {
    const result = await env.core.tools.get('merge_build').execute({ todo_id: id }, { identity: { sessionId: '' } })
    assert.equal(result.ok, false)
    assert.match(result.error, /运行清单核对未通过.*--suite smoke/)
  },
  用户在看板合入: async (env, id) => { await clickMerge(env, id).catch(() => {}) },
  审查通过后自动合入: async () => {},
}
for (const [entry, merge] of Object.entries(entries)) {
  test(`#573 冒烟绿、全量红，别名藏住冒烟：${entry}不能推进 main`, { skip: process.platform === 'win32' && 'POSIX shell' }, async t => {
    const auto = entry.includes('自动')
    const env = await fixture(t, { autoMerge: auto })
    const base = head(env.repo)
    env.set({ testCommand: 'npm run verify' })
    process.env.PICK = '--suite smoke'
    const { id, worktreePath } = await env.build('bad')
    const full = await runDeterministicTestGate({ command: 'npm test', cwd: worktreePath })
    assert.equal(full.exitCode, 1, full.outputTail)
    assert.match(full.outputTail, /#573 red sentinel/)
    await env.review(id)
    if (!auto) await env.phase(id, 'review')
    await merge(env, id)
    await waitUntil(() => env.marks(id).at(-1) === 'merge.stopped' || env.todo(id).phase === 'done', { label: '合入结算', timeoutMs: 20_000 })
    assert.match(stopped(env, id), /运行清单核对未通过.*--suite smoke/)
    assertUnmerged(env, id, base)
    assert.equal(env.todo(id).testGate.scope, 'affected', '没核对过的结果不进门禁记录')
  })
}

test('#573 审查前改跑全量但清单对不上：记 partial，合入前重跑；旧 full 记录没有清单也要重跑', { skip: process.platform === 'win32' && 'POSIX shell' }, async t => {
  const env = await fixture(t)
  env.ctl.set('select.rc', 1)
  process.env.PICK = '--suite smoke'
  env.set({ testCommand: 'npm run verify' })
  const { id, testGate } = await env.approved('good')
  assert.deepEqual([testGate.exitCode, testGate.scope], [0, 'partial'])
  assert.match(testGate.manifest.problem, /--suite smoke/)
  assert.equal('runManifest' in testGate, false)

  // 部署清单协议之前留下的记录：同一提交、同一命令、退出码 0，只是没有核对过。
  const { manifest: _, ...old } = testGate
  env.db.updateTodo(id, { testGate: { ...old, scope: 'full' } })
  const { ready, check } = await env.readiness(id)
  assert.deepEqual([ready, check.ok, check.needsFullRun, check.reasonCode], [true, false, true, 'gate_unproven'])
  const base = head(env.repo)
  await assert.rejects(env.o.mergeBuild({ todoId: id }), /运行清单核对未通过/)
  assertUnmerged(env, id, base)

  process.env.PICK = ''
  await env.o.mergeBuild({ todoId: id })
  const { phase, testGate: merged } = env.todo(id)
  assert.deepEqual([phase, merged.stage, merged.scope, merged.manifest.files], ['done', 'merge', 'full', 3])
  assert.equal(merged.manifest.tree, merged.merge.tree)
})

test('#573 合入列车：混进新增跳过的卡被拆出来停下，其余的卡照常落仓', async t => {
  const env = await fixture(t)
  const lead = await env.approved('good')
  const rider = await env.build('rider')
  replaceIn(rider.worktreePath, SENTINEL, "test('sentinel', ", "test('sentinel', { skip: 'later' }, ")
  git(rider.worktreePath, 'commit', '-am', 'skip the sentinel')
  await env.review(rider.id)
  await env.phase(rider.id, 'review')

  const results = await Promise.allSettled([lead, rider].map(({ id }) => env.o.mergeBuild({ todoId: id })))
  assert.deepEqual(results.map(({ status }) => status), ['fulfilled', 'rejected'])
  assert.match(results[1].reason.message, /以外的 1 条用例：test\/contracts\/sentinel\.test\.mjs › sentinel/)
  assert.ok(env.marks(rider.id).includes('merge.gate'))
  assert.ok(env.todo(lead.id).timeline.some(e => /拆成两半分别重测.*清单核对未通过/.test(e.event)), '先一起测过，再拆开')
  assert.deepEqual([env.todo(lead.id).phase, env.todo(lead.id).testGate.scope], ['done', 'full'])
  assertUnmerged(env, rider.id, env.todo(lead.id).mergeCommitSha)
})

test('#573 合入列车：别名藏住冒烟时，整趟和拆开后的每一张都停下，主线不动', { skip: process.platform === 'win32' && 'POSIX shell' }, async t => {
  const env = await fixture(t)
  const base = head(env.repo)
  process.env.PICK = '--suite smoke'
  const cards = [await env.approved('bad'), await env.approved('rider')]
  env.set({ testCommand: 'npm run verify' })
  const results = await Promise.allSettled(cards.map(({ id }) => env.o.mergeBuild({ todoId: id })))
  for (const { status, reason } of results) {
    assert.equal(status, 'rejected')
    assert.match(reason.message, /运行清单核对未通过.*--suite smoke/)
  }
  assert.ok(env.marks(cards[1].id).includes('merge.gate'), '后车上过车')
  for (const { id } of cards) assertUnmerged(env, id, base)
})

test('#573 合入列车共用一次全量：每张卡都记下同一份核对结果，对应最终落仓的文件树', async t => {
  const env = await fixture(t)
  const cards = [await env.approved('one'), await env.approved('two')]
  await Promise.all(cards.map(({ id }) => env.o.mergeBuild({ todoId: id })))
  const gates = cards.map(({ id }) => env.todo(id).testGate)
  assert.deepEqual(gates.map(gate => [gate.scope, gate.merge.train?.length, gate.manifest.tree]), Array(2).fill(['full', 2, head(env.repo, 'main^{tree}')]))
  assert.equal(gates[0].manifest.digest, gates[1].manifest.digest)
})
