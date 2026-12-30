// @tier unit @area merge
// #573 运行清单的规则：格式、校验值、逐项核对，以及没核对过的全量记录在合入判定里不作数。
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { collectDefaultTestFiles } from '../scripts/run-tests.mjs'
import { profileLine } from '../scripts/test-profile-reporter.mjs'
import {
  DEFAULT_TEST_FILE_RE, KNOWN_SKIPS_FILE, RUN_MANIFEST_FILES, RUN_MANIFEST_VERSION, openRunManifest, parseKnownSkips, sealRunManifest, skipKey,
} from '../src/core/run-manifest.mjs'
import { manifestDigest } from '../src/core/test-admission.mjs'
import {
  affectedGateNote, mergeEligibility, preReviewGate, runManifestProblem, snapshotBlockers, stampGateScope, testCommandDigest,
} from '../src/core/two-stage-gate.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const HEAD = 'a'.repeat(40)
const TREE = 'b'.repeat(40)
const FILES = ['test/a.test.mjs', 'test/b.test.mjs', 'test/contracts/c.test.mjs']
const OPTIONAL = { file: 'test/b.test.mjs', name: 'optional', reason: 'needs a login' }
const duty = { headSha: HEAD, tree: TREE, files: FILES, knownSkips: new Set([skipKey(OPTIONAL)]) }
const gate = { executed: true, exitCode: 0, summary: 'Passed (rc=0)', nodeVersion: process.version }
const command = 'npm test'

const manifestOf = (patch = {}) => ({
  version: RUN_MANIFEST_VERSION, command: ['scripts/run-tests.mjs'], suite: 'all', filters: [], headSha: HEAD, tree: TREE,
  toolchain: { node: process.version, platform: process.platform, arch: process.arch, npm: '10.0.0' },
  planned: FILES, executed: FILES.map(file => [file, 2]), cached: [], missed: [], digest: manifestDigest(FILES),
  skips: [OPTIONAL], skipped: 1, cancelled: 0, stopped: '', exitCode: 0, ...patch,
})
const ranOnly = files => ({ executed: files.map(file => [file, 2]), digest: manifestDigest(files) })
const problemOf = (patch, facts = gate) => runManifestProblem({ manifest: manifestOf(patch), gate: facts, duty })

test('#573 每一项都对得上才没有问题，沿用缓存的文件算覆盖', () => {
  assert.equal(problemOf({}), '')
  assert.equal(problemOf({ command: ['scripts/run-tests.mjs', '--suite', 'all', '--cache'], executed: [[FILES[0], 1]], cached: FILES.slice(1) }), '')
  // 比默认清单多跑不是缺陷：以后换目录布局时，旧内核照样能核对。
  const more = [...FILES, 'test/new/d.test.mjs']
  assert.equal(problemOf({ planned: more, ...ranOnly(more) }), '')
})

for (const [name, patch, expected] of [
  ['计划缩短', { planned: FILES.slice(0, 2), ...ranOnly(FILES.slice(0, 2)) }, /计划漏了 1 个测试文件：test\/contracts\/c/],
  ['只计划一个文件', { planned: [FILES[0]], ...ranOnly([FILES[0]]) }, /计划漏了 2 个测试文件/],
  ['计划了但没有结果', ranOnly(FILES.slice(1)), /1 个计划内的文件没有执行结果：test\/a/],
  ['自报漏跑', { missed: [FILES[1]] }, /没有执行结果：test\/b/],
  ['一个都没跑', ranOnly([]), /3 个计划内的文件没有执行结果/],
  ['摘要对应另一份清单', { digest: manifestDigest(FILES.slice(1)) }, /文件摘要与清单里的文件不符/],
  ['文件进程跑完但没有用例', { executed: [[FILES[0], 0], ...FILES.slice(1).map(file => [file, 2])] }, /1 个文件没有执行任何用例：test\/a/],
  ['别名最终只跑冒烟', { command: ['scripts/run-tests.mjs', '--suite', 'smoke'], suite: 'smoke' }, /选测或筛选参数：.*--suite smoke/],
  ['套件被改名但参数还在', { command: ['scripts/run-tests.mjs', '--suite=unit'] }, /选测或筛选参数/],
  ['转发来的用例筛选', { command: ['scripts/run-tests.mjs', '--test-name-pattern', 'green'] }, /选测或筛选参数/],
  ['环境变量里的用例筛选', { filters: ['--test-only'] }, /选测或筛选参数：.*--test-only/],
  ['选测入口', { command: ['scripts/test-affected.mjs', '--all'] }, /选测或筛选参数/],
  ['运行器失败被外层吞掉', { exitCode: 1 }, /运行器退出码 1 与门禁退出码 0 不一致/],
  ['运行中止', { stopped: 'SIGTERM', exitCode: null }, /运行被中止（SIGTERM）/],
  ['用例取消', { cancelled: 2 }, /2 条用例被取消/],
  ['新增跳过', { skips: [OPTIONAL, { file: FILES[0], name: 'core rule', reason: 'flaky' }], skipped: 2 }, /以外的 1 条用例：test\/a\.test\.mjs › core rule（flaky）/],
  ['跳过数多于名单', { skipped: 3 }, /跳过 3 条用例，只列出 1 条/],
  ['另一个提交', { headSha: 'c'.repeat(40) }, /候选 cccccccc 与门禁测的 aaaaaaaa 不一致/],
  ['另一棵文件树', { tree: 'c'.repeat(40) }, /不一致/],
  ['不在 Git 检出里', { headSha: '', tree: '' }, /候选 未知/],
  ['另一个系统', { toolchain: { node: process.version, platform: 'plan9' } }, /plan9/],
]) {
  test(`#573 ${name}：退出码是 0 也不记全量，合入前必须重跑`, () => {
    const problem = problemOf(patch)
    assert.match(problem, expected)
    const stamped = stampGateScope({ ...gate, headSha: HEAD }, { command, proof: { problem } })
    assert.equal(stamped.scope, 'partial')
    assert.match(stamped.summary, /^Passed \(rc=0\) \| 全量清单核对未通过：/)
    assert.match(affectedGateNote(stamped), /没有证明跑的是全量/)
    const verdict = judge(stamped)
    assert.deepEqual([verdict.ok, verdict.needsFullRun, verdict.reasonCode], [false, true, 'gate_not_full'])
  })
}

test('#573 Node 版本只在项目声明了版本时核对', () => {
  const toolchain = { node: 'v1.2.3', platform: process.platform }
  assert.equal(problemOf({ toolchain }), '')
  assert.match(problemOf({ toolchain }, { ...gate, nodeDeclared: 'v22.x' }), /Node v1\.2\.3/)
})

test('#573 失败的运行如实带着退出码，摘要不加清单说明', () => {
  assert.equal(problemOf({ exitCode: 1 }, { ...gate, exitCode: 1 }), '')
  const stamped = stampGateScope({ ...gate, exitCode: 124, summary: 'Timed out' }, { command, proof: { problem: '运行器没有交出运行清单' } })
  assert.deepEqual([stamped.scope, stamped.summary], ['partial', 'Timed out'])
  assert.equal(affectedGateNote(stamped), '', '返工提示不说合入前会重跑')
  const verdict = judge({ ...stamped, headSha: HEAD })
  assert.deepEqual([verdict.ok, verdict.needsFullRun, verdict.reasonCode], [false, false, 'gate_failed'], '失败仍是拒绝，不是补跑')
})

test('#573 清单要有本次门禁的校验值，每个字段都要在', () => {
  const sealed = sealRunManifest(manifestOf(), 'key')
  assert.deepEqual(openRunManifest(sealed, 'key').manifest, manifestOf())
  const shortened = sealed.replace('"test/a.test.mjs",', '')
  assert.notEqual(shortened, sealed)
  for (const [text, key] of [[shortened, 'key'], [sealed, 'other'], [sealed.split('\n')[1], 'key'], [sealed.slice(0, -20), 'key'], ['', 'key'], ['{}', 'key']]) {
    assert.match(openRunManifest(text, key).problem, /校验值不符/)
  }
  for (const field of Object.keys(manifestOf())) {
    const { [field]: _, ...rest } = manifestOf()
    assert.match(openRunManifest(sealRunManifest(rest, 'key'), 'key').problem, new RegExp(`缺项或格式不符：.*${field}`), field)
  }
  for (const value of [null, [], 'text', 1]) assert.match(openRunManifest(sealRunManifest(value, 'key'), 'key').problem, /缺项或格式不符/)
  assert.match(openRunManifest(sealRunManifest(manifestOf({ version: 2 }), 'key'), 'key').problem, /version/)
})

function judge(record, { manifestRequired = true, candidate = { headTree: TREE, tree: TREE } } = {}) {
  return mergeEligibility({
    gate: { testCommandDigest: testCommandDigest(command), ...record }, testCommand: command, manifestRequired, candidate,
    headSha: HEAD, clean: true, review: { verdict: 'APPROVED' }, reviewSha: HEAD,
  })
}

test('#573 旧的 full 记录没有核对过清单就重跑；没有这套协议的项目照旧', () => {
  const full = { ...gate, headSha: HEAD, scope: 'full' }
  const proven = { ...full, manifest: { digest: 'd', files: 3, tree: TREE } }
  assert.equal(judge(proven).ok, true)
  const { scope: _, ...legacy } = full
  const elsewhere = 'c'.repeat(40)
  for (const record of [
    full, legacy, { ...full, manifest: { problem: '清单无法解析' } }, { ...proven, manifest: { ...proven.manifest, tree: elsewhere } },
    { ...proven, stage: 'merge', merge: { tree: TREE }, manifest: { ...proven.manifest, tree: elsewhere } },
  ]) {
    const verdict = judge(record)
    assert.deepEqual([verdict.ok, verdict.needsFullRun, verdict.reasonCode], [false, true, 'gate_unproven'], JSON.stringify(record))
    assert.deepEqual(snapshotBlockers(verdict), [], '内核自己补跑，不拦快照')
    assert.equal(judge(record, { manifestRequired: false }).ok, true, '外部项目')
  }
  // 清单不能替命令行说话，反过来也一样。
  const smoke = 'node scripts/run-tests.mjs --suite smoke'
  const verdict = mergeEligibility({
    gate: { ...proven, testCommandDigest: testCommandDigest(smoke) }, testCommand: smoke, manifestRequired: true,
    headSha: HEAD, clean: true, review: { verdict: 'APPROVED' }, reviewSha: HEAD,
  })
  assert.deepEqual([verdict.ok, verdict.needsFullRun, verdict.reasonCode], [false, false, 'test_command_not_full'])
  assert.deepEqual(preReviewGate(proven).manifest, proven.manifest, '退回审查前的记录时，核对结果跟着回来')
})

test('#573 内核自己认的默认测试清单与运行器一致，协议文件都在原位', () => {
  const files = collectDefaultTestFiles(ROOT)
  assert.ok(files.length > 100)
  assert.deepEqual(files.filter(file => !DEFAULT_TEST_FILE_RE.test(file)), [])
  for (const other of ['test/helpers/x.test.mjs', 'test/fixtures/a/b.test.mjs', 'src/x.test.mjs', 'test/x.mjs']) assert.equal(DEFAULT_TEST_FILE_RE.test(other), false, other)
  // 改名或搬走其中一个，部署着的内核就认不出本项目，核对会悄悄停掉。
  for (const file of RUN_MANIFEST_FILES) assert.ok(statSync(join(ROOT, file)).isFile(), file)
  assert.ok(RUN_MANIFEST_FILES.includes('src/core/run-manifest.mjs'))
})

test('#573 跳过名单里每一条都指向现有用例，按平台生效，读不懂就当没有', () => {
  const text = readFileSync(join(ROOT, KNOWN_SKIPS_FILE), 'utf8')
  for (const { file, name, reason } of JSON.parse(text)) {
    assert.ok(existsSync(join(ROOT, file)) && readFileSync(join(ROOT, file), 'utf8').includes(`test('${name}'`), `${file} › ${name}`)
    assert.ok(reason, name)
  }
  assert.equal(parseKnownSkips(text, 'darwin').size, 6)
  assert.equal(parseKnownSkips(text, 'linux').size, 9)
  for (const broken of [null, '', '{}', '[', '[null]']) assert.equal(parseKnownSkips(broken).size, 0, String(broken))
})

test('#573 报告器列出每条跳过和待办，待办失败也在内', () => {
  const event = (type, data) => profileLine({ type, data: { file: '/r/test/a.test.mjs', name: 'x', line: 3, column: 1, testNumber: 1, nesting: 0, ...data } })
  assert.deepEqual(event('test:pass', { skip: 'why' }), { type: 'skip', file: '/r/test/a.test.mjs', name: 'x', reason: 'why' })
  assert.deepEqual(event('test:pass', { skip: true })?.reason, '')
  assert.equal(event('test:fail', { todo: 'later', details: { error: new Error('no') } })?.type, 'skip')
  assert.equal(event('test:fail', { details: { error: new Error('no') } })?.type, 'fail')
  assert.equal(event('test:pass', {}), null)
})
