// @tier integration @area merge ops board
// #466 门禁运行中的实时计数：node:test reporter → run-tests 接线 → gate-runner 增量读取 → liveActivity → 卡片文案。
// 计数只供展示，写不进、读不出都不能改变门禁结果。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { createGateProgressReader, runDeterministicTestGate } from '../src/core/gate-runner.mjs'
import { formatCardLiveActivity } from '../frontend/src/lib/board-view.js'
import { writeLocale } from '../frontend/src/lib/i18n/index.js'
import { PROGRESS_REPORTER_URL, withEvents, withProgress } from '../scripts/test-tracks.mjs'
import { createFileGate, waitUntil } from './helpers/deterministic.mjs'
import { copyWithImports } from './helpers/fake-worktree.mjs'
import { setup } from './helpers/merge-kernel.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const RUNNER = new URL('../scripts/run-tests.mjs', import.meta.url).href
const NODE_TEST = "import { describe, it, test } from 'node:test'\n"
const SIX_PASS = `${NODE_TEST}describe('outer', () => {
  it('1', () => {})
  it('2', () => {})
  describe('inner', () => { it('3', () => {}); it('4', () => {}); it('5', () => {}) })
})
test('6', () => {})\n`
const ONE_FAILS = `${NODE_TEST}test('ok 1', () => {})\ntest('bad', () => { throw new Error('k466 expected failure') })\ntest('ok 2', () => {})\n`

const cleanEnv = (extra = {}) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'NODE_TEST_CONTEXT' && !key.startsWith('IC_'))),
  ...extra,
})

const read = dir => createGateProgressReader(dir).read()
const counts = (gatePassed, gateFailed, gateDoneFiles, gateTotalFiles) => ({ gatePassed, gateFailed, gateDoneFiles, gateTotalFiles })
const lines = path => readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line))

/** A repository of test files with a runner script that behaves like scripts/run-tests.mjs in it. */
function fakeRepo(t, files) {
  const { root } = tempDir(t, 'ic-k466-repo-')
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), text)
  }
  mkdirSync(join(root, 'test/contracts'), { recursive: true })
  writeFileSync(join(root, 'runner.mjs'), `import { runTestSuite } from ${JSON.stringify(RUNNER)}
process.exitCode = await runTestSuite(process.argv.slice(2), { repoRoot: import.meta.dirname })\n`)
  const env = extra => cleanEnv({ IC_RENDER_GLOBAL_DIR: root, ...extra })
  return {
    root,
    env,
    progressDir: join(root, 'progress'),
    run: (args = [], extra = {}) => spawnSync(process.execPath, ['runner.mjs', ...args], { cwd: root, env: env(extra), encoding: 'utf8', timeout: 60_000 }),
  }
}

test('#466 reporter 每个文件只报一行：套件、文件包装和全局汇总都不计入通过数', t => {
  const { root } = tempDir(t, 'ic-k466-reporter-')
  writeFileSync(join(root, 'six.test.mjs'), SIX_PASS)
  writeFileSync(join(root, 'fails.test.mjs'), ONE_FAILS)
  writeFileSync(join(root, 'dies.test.mjs'), 'process.exit(3)\n')
  const out = join(root, 'all.ndjson')
  const { status } = spawnSync(process.execPath, ['--test', ...withProgress([], out), 'six.test.mjs', 'fails.test.mjs', 'dies.test.mjs'],
    { cwd: root, env: cleanEnv(), encoding: 'utf8', timeout: 60_000 })
  assert.equal(status, 1)
  const seen = lines(out).map(({ file, ...rest }) => [file.split(/[\\/]/).at(-1), rest]).sort()
  assert.deepEqual(seen, [
    ['fails.test.mjs', { type: 'file', passed: 2, failed: 1, skipped: 0, cancelled: 0 }],
    ['six.test.mjs', { type: 'file', passed: 6, failed: 0, skipped: 0, cancelled: 0 }],
  ], '中途退出的文件没有汇总，不编造一行')
  assert.deepEqual(read(root), counts(8, 1, 2, 0), '没有 plan.json 时总数未知，不猜')
})

test('#466 读取：只读新增部分，半行等写完再算，同一文件取最新一次，坏行跳过', t => {
  const { root } = tempDir(t, 'ic-k466-reader-')
  const reader = createGateProgressReader(root)
  const line = (file, passed, failed = 0, cancelled = 0) => `${JSON.stringify({ type: 'file', file, passed, failed, skipped: 0, cancelled })}\n`
  assert.deepEqual(reader.read(), counts(0, 0, 0, 0))

  writeFileSync(join(root, 'plan.json'), '{"totalFiles":')
  assert.deepEqual(reader.read(), counts(0, 0, 0, 0), '清单写到一半')
  writeFileSync(join(root, 'plan.json'), JSON.stringify({ totalFiles: 5, createdAt: 1 }))
  assert.deepEqual(reader.read(), counts(0, 0, 0, 5))

  const unit = join(root, 'unit.ndjson')
  // 断在一个汉字的字节中间。
  const half = Buffer.from(line('/r/测试.test.mjs', 4))
  const cut = half.indexOf(Buffer.from('试')) + 1
  appendFileSync(unit, Buffer.concat([Buffer.from(line('/r/a.test.mjs', 3)), half.subarray(0, cut)]))
  assert.deepEqual(reader.read(), counts(3, 0, 1, 5))
  assert.deepEqual(reader.read(), counts(3, 0, 1, 5), '没有新内容就不变')
  appendFileSync(unit, half.subarray(cut))
  assert.deepEqual(reader.read(), counts(7, 0, 2, 5))

  writeFileSync(join(root, 'render.ndjson'), `not json\nnull\n{"type":"other","file":"/r/x"}\n{"type":"file"}\n${line('/r/b.test.mjs', 10, 1, 2)}`)
  assert.deepEqual(reader.read(), counts(17, 3, 3, 5), '取消的用例算失败，与结束时的汇总一致')
  appendFileSync(unit, line('/r/a.test.mjs', 5, 1))
  assert.deepEqual(reader.read(), counts(19, 4, 3, 5), '同一文件重报只取最新一次')
  appendFileSync(unit, '{"type":"file","file":"/r/c.test.mjs","passed":-1,"failed":"many"}\n')
  assert.deepEqual(reader.read(), counts(19, 4, 4, 5))

  // 同一条门禁命令接着跑第二场：从头计。
  writeFileSync(unit, line('/r/d.test.mjs', 2))
  writeFileSync(join(root, 'render.ndjson'), '')
  writeFileSync(join(root, 'plan.json'), JSON.stringify({ totalFiles: 1, createdAt: 2 }))
  assert.deepEqual(reader.read(), counts(2, 0, 1, 1))
  appendFileSync(unit, line('/r/e.test.mjs', 2))
  assert.deepEqual(reader.read(), counts(4, 0, 2, 0), '跑过的比计划多，总数不可信，不显示')
})

test('#466 分轨运行：清单是文件总数，每轨写自己的文件，测试进程拿不到进度目录', t => {
  const noLeak = "import assert from 'node:assert/strict'\ntest('no leak', () => assert.equal(process.env.IC_GATE_PROGRESS_DIR, undefined))\n"
  const repo = fakeRepo(t, {
    'test/a.test.mjs': `// @tier unit\n${SIX_PASS}`,
    'test/b.test.mjs': `// @tier unit\n${NODE_TEST}${noLeak}`,
    'test/c.test.mjs': `// @tier integration\n${NODE_TEST}${noLeak}`,
  })
  const tracked = repo.run([], { IC_GATE_PROGRESS_DIR: repo.progressDir })
  assert.equal(tracked.status, 0, tracked.stdout + tracked.stderr)
  assert.deepEqual(readdirSync(repo.progressDir).sort(), ['integration.ndjson', 'plan.json', 'unit.ndjson'])
  assert.equal(JSON.parse(readFileSync(join(repo.progressDir, 'plan.json'), 'utf8')).totalFiles, 3)
  assert.deepEqual(read(repo.progressDir), counts(8, 0, 3, 3))
  assert.match(tracked.stdout, /共 3 个文件（单元 2，集成 1），8 项测试，失败 0/, '与结束时的汇总是同一口径')

  const single = repo.run([], { IC_GATE_PROGRESS_DIR: repo.progressDir, IC_TEST_TRACKS: '0' })
  assert.equal(single.status, 0, single.stdout + single.stderr)
  assert.deepEqual(readdirSync(repo.progressDir).sort(), ['all.ndjson', 'plan.json'], '上一场留下的分轨文件不再计入')
  assert.deepEqual(read(repo.progressDir), counts(8, 0, 3, 3))
  assert.match(single.stdout, /no leak/, '给人看的输出还在')

  const sharded = repo.run(['--test-shard=1/3'], { IC_GATE_PROGRESS_DIR: repo.progressDir })
  assert.equal(sharded.status, 0, sharded.stdout + sharded.stderr)
  const shard = read(repo.progressDir)
  assert.equal(shard.gateDoneFiles, 1)
  assert.equal(shard.gateTotalFiles, 0, '分片由 Node 选文件，总数未知')

  const plain = repo.run([])
  assert.equal(plain.status, 0)
  assert.ok(!plain.stderr.includes('progress'))
  const flags = withEvents([], '/tmp/e.jsonl', { human: 'tap' })
  assert.deepEqual(withProgress(flags, '/tmp/p.ndjson'), [...flags, `--test-reporter=${PROGRESS_REPORTER_URL}`, '--test-reporter-destination=/tmp/p.ndjson'])
})

test('#466 进度目录写不进或缺 reporter 时，通过的仍是 0，失败的仍是 1，输出照旧', t => {
  for (const [name, source, rc] of [['pass', SIX_PASS, 0], ['fail', ONE_FAILS, 1]]) {
    const repo = fakeRepo(t, { 'test/a.test.mjs': `// @tier unit\n${source}` })
    writeFileSync(join(repo.root, 'a-file'), '')
    // 轨道文件的位置被目录占住：Node 打不开目标会直接崩掉整场测试，所以必须先探明。
    mkdirSync(join(repo.root, 'taken/unit.ndjson/x'), { recursive: true })
    mkdirSync(join(repo.root, 'half/all.ndjson/x'), { recursive: true })
    for (const [dir, tracks] of [['', '1'], [join(repo.root, 'a-file/nested'), '1'], [join(repo.root, 'taken'), '1'], [join(repo.root, 'half'), '0']]) {
      const { status, stdout, stderr } = repo.run([], { IC_TEST_TRACKS: tracks, ...(dir ? { IC_GATE_PROGRESS_DIR: dir } : {}) })
      assert.equal(status, rc, `${name} ${dir}\n${stdout}${stderr}`)
      assert.doesNotMatch(stdout + stderr, /Unhandled|EISDIR|ENOTDIR/)
      assert.match(stdout, rc ? /k466 expected failure/ : /ok|✔/)
    }
  }
  // 只带着运行器、没有 reporter 的旧工作树。
  const { root: old } = tempDir(t, 'ic-k466-old-')
  copyWithImports(old, 'scripts/run-tests.mjs', 'scripts/test-profile-reporter.mjs', 'test/helpers/tier-guard.mjs')
  mkdirSync(join(old, 'test/contracts'))
  writeFileSync(join(old, 'test/a.test.mjs'), `// @tier unit\n${SIX_PASS}`)
  const env = cleanEnv({ IC_RENDER_GLOBAL_DIR: old, IC_GATE_PROGRESS_DIR: join(old, 'progress') })
  const { status, stdout, stderr } = spawnSync(process.execPath, ['scripts/run-tests.mjs'], { cwd: old, env, encoding: 'utf8', timeout: 60_000 })
  assert.equal(status, 0, stdout + stderr)
  assert.equal(existsSync(join(old, 'progress')), false)

  const { root } = tempDir(t, 'ic-k466-broken-')
  mkdirSync(join(root, 'plan.json'))
  mkdirSync(join(root, 'unit.ndjson'))
  assert.deepEqual(read(root), counts(0, 0, 0, 0))
  assert.deepEqual(read(join(root, 'missing')), counts(0, 0, 0, 0))
})

test('#466 真门禁：跑到一半就能看到已完成文件的计数，结束再报一次，回调抛错不影响结果', async t => {
  const { root: ctl } = tempDir(t, 'ic-k466-gate-')
  const gate = createFileGate(ctl, 'slow')
  const slow = `import { existsSync, writeFileSync } from 'node:fs'
test('slow', async () => {
  writeFileSync(${JSON.stringify(gate.readyPath)}, '1')
  while (!existsSync(${JSON.stringify(gate.releasePath)})) await new Promise(r => setTimeout(r, 20))
})\n`
  const repo = fakeRepo(t, {
    'test/a.test.mjs': `// @tier unit\n${SIX_PASS}`,
    'test/b.test.mjs': `// @tier integration\n${NODE_TEST}${slow}`,
  })
  const seen = []
  const running = runDeterministicTestGate({
    command: `"${process.execPath}" runner.mjs`, cwd: repo.root, env: repo.env({ IC_FULL_TEST_RUN: String(process.pid) }),
    onGateProgress(progress) { seen.push({ ...progress, at: performance.now() }); throw new Error('k466 callback') },
  })
  try {
    await waitUntil(() => seen.some(({ gatePassed }) => gatePassed === 6), { label: 'first file counted', timeoutMs: 40_000 })
    const { at: _, ...midway } = seen.at(-1)
    assert.deepEqual(midway, counts(6, 0, 1, 2), 'b 还没结束')
  } finally { gate.release() }
  const result = await running
  assert.equal(result.exitCode, 0, result.outputTail)
  assert.equal(result.tempCleanup, undefined, '临时目录已清掉')
  const { at: _, ...last } = seen.at(-1)
  assert.deepEqual(last, counts(7, 0, 2, 2))
  assert.equal(new Set(seen.map(({ at: _at, ...progress }) => JSON.stringify(progress))).size, seen.length, '没变化不重复上报')
  // 定时器只会晚不会早，结束时的那一次除外。
  for (const [i, { at }] of seen.slice(1, -1).entries()) assert.ok(at - seen[i].at >= 900, `${at - seen[i].at}ms apart`)

  const quiet = []
  const other = await runDeterministicTestGate({ command: 'exit 3', cwd: repo.root, env: repo.env(), onGateProgress: progress => quiet.push(progress) })
  assert.equal(other.exitCode, 3)
  assert.deepEqual(quiet, [], '不写进度的项目什么也不报')
})

test('#466 审查前与合入前的门禁都把计数推到卡片，离开门禁后不残留', async t => {
  const env = await setup(t)
  const { ctl } = env
  // 门禁命令先写进度，再停在 full.hold。
  const { root } = tempDir(t, 'ic-k466-kernel-')
  const script = join(root, 'progress.cjs')
  writeFileSync(script, `const { mkdirSync, writeFileSync } = require('node:fs'), dir = process.env.IC_GATE_PROGRESS_DIR
mkdirSync(dir)
writeFileSync(dir + '/plan.json', JSON.stringify({ totalFiles: 46, createdAt: 1 }))
for (let i = 0; i < 9; i++) writeFileSync(dir + '/unit.ndjson', JSON.stringify({ type: 'file', file: '/t/' + i, passed: i ? 14 : 16, failed: i ? 0 : 1 }) + '\\n', { flag: 'a' })\n`)
  env.set({ testCommand: `"${process.execPath}" "${script}" && ${env.project.testCommand}` })
  ctl.set('affected.rc', 127)
  ctl.set('full.hold')

  const frames = () => env.events.filter(({ type }) => type === 'core.todo.activity').map(({ data }) => data.liveActivity)
  const fields = ['gatePassed', 'gateFailed', 'gateDoneFiles', 'gateTotalFiles']
  const label = card => formatCardLiveActivity(card).label
  const shown = async (title, phase, text) => {
    await waitUntil(() => frames().at(-1)?.gatePassed === 128, { label: `${phase} counted`, timeoutMs: 20_000 })
    const live = frames().at(-1)
    assert.equal(live.stage, 'gate')
    assert.deepEqual(fields.map(field => live[field]), [128, 1, 9, 46])
    const { todos } = await env.core.dispatchRpc('get-state', {})
    const card = todos.find(todo => todo.title === title)
    assert.equal(card.phase, phase)
    assert.deepEqual(fields.map(field => card.liveActivity[field]), [128, 1, 9, 46], '快照与推送一致')
    assert.equal(label(card), text)
  }

  const building = env.build('card-a')
  await ctl.fullStarted(1)
  await shown('card-a', 'building', '已过 128 项 · 9/46 文件 · 门禁测试')
  ctl.clear('full.hold')
  const { id: first, phase } = await building
  assert.equal(phase, 'review')
  const counted = frames().length
  // 审查期间的活动不带上一段门禁的计数。
  env.set({ autoMergeAfterReview: false })
  await env.review(first)
  const reviewing = frames().slice(counted).filter(live => live?.stage === 'reviewing')
  assert.ok(reviewing.length)
  for (const live of reviewing) for (const field of fields) assert.ok(!(field in live), field)

  // 另一张卡：审查前只跑受影响的测试，合入前跑全量。
  env.set({ autoMergeAfterReview: true })
  ctl.set('affected.rc', 0)
  ctl.set('full.hold')
  const { id } = await env.build('card-b')
  await env.review(id)
  await ctl.fullStarted(2)
  await shown('card-b', 'merging', '已过 128 项 · 9/46 文件 · 合入全量')
  ctl.clear('full.hold')
  await env.phase(id, 'done')
  assert.equal(frames().at(-1), null)
})

test('#466 卡片文案：有计数时数字在前、写明阶段，没有计数时与原来逐字相同', () => {
  const now = 1_700_000_100_000
  const command = 'npm run --silent test:affected -- --base 0123456789'
  const card = (phase, extra = {}, stage = 'gate') => ({
    phase, liveActivity: { stage, startedAt: now - 65_000, toolCalls: 12, activeTool: 'test_gate', lastTool: 'test_gate', currentCommand: command, ...extra },
  })
  const live = { gatePassed: 128, gateFailed: 0, gateDoneFiles: 9, gateTotalFiles: 46 }
  const of = (...args) => formatCardLiveActivity(card(...args), now)
  const expected = {
    zh: {
      building: '已过 128 项 · 9/46 文件 · 门禁测试', merging: '已过 128 项 · 9/46 文件 · 合入全量', noTotal: '已过 128 项 · 9 文件 · 门禁测试',
      zero: '已过 0 项 · 0/46 文件 · 门禁测试', failed: '失败 2 项', tests: `门禁 · ${command}`, testing: '门禁中…', plainMerge: '合入中…',
      title: `已过 128 项 · 9/46 文件 · 门禁测试 · 门禁 · ${command} · 已调用 12 次工具`,
    },
    en: {
      building: '128 passed · 9/46 files · gate tests', merging: '128 passed · 9/46 files · full tests', noTotal: '128 passed · 9 files · gate tests',
      zero: '0 passed · 0/46 files · gate tests', failed: '2 failed', tests: `Tests · ${command}`, testing: 'Testing…', plainMerge: 'Merging…',
      title: `128 passed · 9/46 files · gate tests · Tests · ${command} · 12 tool calls`,
    },
  }
  try {
    for (const [locale, text] of Object.entries(expected)) {
      writeLocale(locale, { setItem() {} })
      const building = of('building', live)
      assert.equal(building.label, text.building)
      assert.equal(building.icon, 'tool')
      assert.ok(building.title.startsWith(text.title), building.title)
      assert.equal(of('merging', live).label, text.merging)
      assert.equal(of('building', { ...live, gateTotalFiles: 0 }).label, text.noTotal)
      assert.equal(of('building', { ...live, gatePassed: 0, gateDoneFiles: 0 }).label, text.zero)
      const failed = of('building', { ...live, gateFailed: 2 })
      assert.equal(failed.label, text.building, '失败数只进完整提示，标签不变长')
      assert.ok(failed.title.includes(` · ${text.failed} · `), failed.title)
      for (const result of [building, failed]) assert.doesNotMatch(result.label + result.title, /%/)

      assert.equal(of('building').label, text.tests)
      assert.equal(of('building').title.split(' · ').filter(part => /128|46/.test(part)).length, 0)
      assert.equal(of('building', { currentCommand: '' }).label, text.testing)
      assert.equal(of('merging').label, text.plainMerge)
      assert.equal(of('building', { ...live, activeTool: 'bash' }, 'building').label, `bash · ${command}`, '计数只属于门禁阶段')
    }
  } finally { writeLocale('zh', { setItem() {} }) }
})
