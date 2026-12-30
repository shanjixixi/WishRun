// @tier integration
// #340 证据与叙述文档不再一刀切回退全量：按 CONTENT_SCANS 映射到扫描它们的测试，其余未知路径照旧回退。
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { collectDefaultTestFiles } from '../scripts/run-tests.mjs'
import { CONTENT_SCANS, REQUIRED_TESTS } from '../scripts/test-affected.mjs'
import { dependencyGraph } from '../scripts/test-graph.mjs'
import { SMOKE_TESTS } from '../scripts/test-tiers.mjs'
import { selectAffectedTests as stageOne } from '../src/core/two-stage-gate.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const cli = join(ROOT, 'scripts/test-affected.mjs')
const redaction = 'test/evidence-redaction.test.mjs'
const mute = 'test/browser-launch-mute-audio.test.mjs'
const readme = 'test/readme.test.mjs'
const privacy = 'test/privacy-scan.test.mjs'
const exported = 'test/export-public-tree.test.mjs'
// 扫描叙述文档的测试。
const prose = [readme, privacy, exported]

// 夹具路径用 | 分隔，写入时再换成斜杠。写成真路径会被选择器当成本文件的依赖：
// 仓库里日后出现同名文件时，本该回退全量的改动会被误判为已映射。
const at = path => path.replaceAll('|', '/')
const foo = 'test|foo.test.mjs'
const k9 = 'test|k9.test.mjs'
const k89 = 'test|contracts|k89.test.mjs'
const code = 'src|core|foo.mjs'
const shot = 'evidence|k1|a.png'

// 缩小版的本仓：产品代码按路径规则提到整个 evidence 目录，第三方脚本提到整个 docs 目录，两者都不读仓库文件。
const FILES = {
  'package.json': JSON.stringify({ scripts: { 'test:affected': `node ${JSON.stringify(cli)}` } }),
  [code]: 'export const foo = 1',
  'src|core|cards.mjs': "import '.|tone.mjs'\nexport const dir = (root, name) => join(root, 'evidence|', name)",
  'src|core|tone.mjs': "export const page = (root, name) => join(root, 'docs|', name)",
  'test|helpers|load.mjs': 'export {}',
  [foo]: "import '..|src|core|foo.mjs'",
  'test|cards.test.mjs': "import '..|src|core|cards.mjs'",
  [k9]: "readFileSync(new URL('..|evidence|k9|data.json', import.meta.url))\nreadFileSync('evidence|k9|cited.png')\nreadFileSync('docs|hygiene.md')",
  [k89]: "readdirSync(join(ROOT, 'evidence|k89'))",
  [redaction]: 'export {}',
  [mute]: 'export {}',
  [readme]: 'export {}',
  [privacy]: 'export {}',
  [exported]: 'export {}',
  'evidence|k9|data.json': '{}',
  'evidence|k9|cited.png': 'png',
  'evidence|k9|old.png': 'png',
  'evidence|k89|old.png': 'png',
  'docs|hygiene.md': '# hygiene',
  'docs|old.md': '# old',
}

function fixture(t, files = FILES) {
  const { root } = tempDir(t, 'ic-k340-affected-')
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(NODE_TEST_CONTEXT$|IC_RENDER_|GIT_)/.test(key)))
  const options = { cwd: root, env, encoding: 'utf8', timeout: 30_000 }
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false', ...args.map(at),
  ], options).trim()
  const write = (file, text = 'changed') => {
    const target = join(root, at(file))
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, at(text))
  }
  for (const [file, text] of Object.entries(files)) write(file, text)
  git('init', '-q', '-b', 'main')
  git('add', '.')
  git('commit', '-qm', 'initial')
  git('checkout', '-qb', 'feature')
  const base = git('rev-parse', 'HEAD')
  const reset = () => {
    git('reset', '-q', '--hard', base)
    git('clean', '-qfd')
  }
  // 从干净的基线出发，改动给定文件后取一次选择报告。
  const select = (...files) => {
    reset()
    for (const file of files) write(file)
    return report()
  }
  const report = (...args) => {
    const child = spawnSync(process.execPath, [cli, '--json', ...args], options)
    assert.equal(child.status, 0, child.stderr)
    return JSON.parse(child.stdout)
  }
  return { root, base, git, write, reset, select, report }
}

function subset(report, files, label) {
  assert.equal(report.fallback, false, `${label}: ${report.reason}`)
  assert.deepEqual([...report.files].sort(), files.map(at).sort(), label)
  assert.ok(report.files.length > 0 && report.files.length < report.total, label)
}

function fallback(report, reason, label = String(reason)) {
  assert.equal(report.fallback, true, label)
  assert.equal(report.files.length, report.total, label)
  assert.match(report.reason, reason, label)
}

test('#340 代码加新截图只选代码的测试，加文本或脚本证据时带上扫描它们的测试', t => {
  const { select } = fixture(t)
  subset(select(code), [foo], '只改代码')
  subset(select(code, 'evidence|k1|纯截图.png', 'evidence|top.JPG', 'evidence|k1|a|b.webp'), [foo], '截图不增加测试')
  for (const file of ['mutations.json', 'report.md', 'run.log', 'frames.jsonl', 'page.html']) {
    subset(select(code, 'evidence|k1|' + file), [foo, redaction], file)
  }
  for (const file of ['probe.mjs', 'probe.py', 'run.sh']) subset(select(code, 'evidence|k1|' + file), [foo, redaction, mute], file)
  subset(select(code, 'docs|new.md', '.|CHANGELOG.md'), [foo, ...prose], '叙述文档')
})

test('#340 只改证据或文档时选出非空的小集合', t => {
  const { select } = fixture(t)
  subset(select(shot), [redaction], '只有截图也不能是空清单')
  subset(select(shot, 'evidence|k1|mutations.json'), [redaction], '截图和数据')
  subset(select('evidence|k1|probe.mjs'), [redaction, mute], '取证脚本')
  subset(select('docs|archive|a.md'), prose, '归档文档')
  subset(select('docs|old.md'), prose, '修改已有文档')
  subset(select('.|CHANGELOG.md'), prose, 'CHANGELOG')
  subset(select('docs|new.md', shot), prose, '文档和截图')
})

test('#340 被点名引用或按子目录扫描的证据与文档仍选中对应测试', t => {
  const { select } = fixture(t)
  subset(select('evidence|k9|data.json'), [k9, redaction], '点名引用的证据')
  subset(select('docs|hygiene.md'), [k9, ...prose], '点名引用的文档')
  subset(select('evidence|k89|new.png'), [k89, redaction], '按子目录扫描的截图')
  subset(select(code, 'evidence|k89|new.png'), [foo, k89], '代码加按子目录扫描的截图')
})

test('#340 截图只豁免新增的，改动已有截图回退全量，除非有测试点名引用', t => {
  const { git, write, select, report, reset } = fixture(t)
  const stale = /^无法映射 evidence\/k9\/old\.png$/
  const old = 'evidence|k9|old.png'
  fallback(select(code, old), stale, '代码加已有截图')
  fallback(select(old), stale, '只改已有截图')
  fallback(select(code, shot, old), stale, '新旧截图混在一起')
  // 目录引用只追加测试，不能当成已映射（#319）。
  fallback(select('evidence|k89|old.png'), /^无法映射 evidence\/k89\/old\.png$/, '按子目录扫描的已有截图')
  subset(select(code, 'evidence|k9|cited.png'), [foo, k9], '点名引用的已有截图')
  // 同样的改动，暂存或提交后结论不变。
  for (const save of [() => {}, () => git('commit', '-qm', 'work')]) {
    reset()
    for (const file of [code, shot]) write(file)
    git('add', '.')
    save()
    subset(report(), [foo], '新截图已暂存或提交')
    write(shot, 'again')
    subset(report(), [foo], '新截图提交后再改，相对基线仍是新增')
    write(old)
    git('add', '.')
    save()
    fallback(report(), stale, '已有截图已暂存或提交')
  }
  reset()
  git('rm', '-q', '--cached', old)
  write(old)
  fallback(report(), stale, '移出索引但仍在磁盘的已有截图不算新增')
})

test('#340 红线不变：删除、重命名和表外路径混入证据后仍回退全量，全局文件至少跑全部非渲染测试', t => {
  const { root, git, write, select, report, reset } = fixture(t)
  // #367 起全局文件不再拉上全部渲染测试，夹具里没有渲染测试，所以仍是全部文件。共用的测试辅助模块按依赖图选。
  for (const file of ['package.json', 'scripts|test-affected.mjs', 'scripts|run-tests.mjs', '.github|workflows|ci.yml']) {
    const report = select(shot, file)
    assert.deepEqual([report.strategy, report.files.length], ['non-render', report.total], file)
    assert.match(report.reason, /^全局文件变更 /, file)
  }
  for (const file of [
    'src|core|new.mjs', 'src|core|evidence|a.png', 'scripts|new.mjs', '.agents|skills|x|run.bin', '.|notes.md', 'test|helpers|new.mjs',
    'docs|assets|new.png', 'docs|data.json', 'docs|deep|er|a.md', 'evidence|k1|.DS_Store', 'evidence|k1|._a.png', 'evidence|.hidden|a.png',
    'evidence|k1|a.png~', 'evidence|k1|dump.bin', 'evidence|k1|noext', 'docs|.draft.md', 'frontend|docs|a.md',
  ]) fallback(select(shot, file), /^无法映射 /, file)
  for (const file of ['evidence|k9|old.png', 'docs|old.md']) {
    reset()
    rmSync(join(root, at(file)))
    fallback(report(), /^文件已删除、重命名或类型不明 /, '删除 ' + file)
    reset()
    git('mv', file, file.replace('old', 'moved'))
    fallback(report(), /^文件已删除、重命名或类型不明 /, '重命名 ' + file)
  }
  reset()
  git('checkout', '-q', 'main')
  git('rm', '-q', redaction)
  git('commit', '-qm', 'drop scanner')
  write('evidence|k1|a.md')
  fallback(report(), /^证据或文档的扫描测试不存在 /)
})

test('#340 扩展名不区分大小写，目录名区分', t => {
  const { git, write, report } = fixture(t)
  // 先删掉小写目录，不区分大小写的文件系统才会按大写名建目录。
  git('checkout', '-q', 'main')
  git('rm', '-rq', 'evidence|')
  git('commit', '-qm', 'drop evidence')
  write(code)
  write('EVIDENCE|k1|a.png')
  fallback(report(), /^无法映射 EVIDENCE\/k1\/a\.png$/)
})

test('#340 与 #331 联调：审查前门禁接受证据子集，回退和空清单仍改跑全量', async t => {
  const { root, base, write, reset } = fixture(t)
  const total = Object.keys(FILES).filter(file => file.endsWith('.test.mjs')).length
  const gate = async (...files) => {
    reset()
    for (const file of files) write(file)
    return stageOne({ cwd: root, base, timeoutMs: 60_000 })
  }
  const command = `npm run --silent test:affected -- --base ${base}`
  // #367 起报告附带策略与各轨数量，夹具的测试都没有分轨声明，按集成测试算。
  const picked = files => ({
    command, files, total, base, strategy: 'affected',
    tiers: { unit: { files: 0, total: 0 }, integration: { files, total }, render: { files: 0, total: 0 } },
  })
  assert.deepEqual(await gate(code, shot), picked(1))
  assert.deepEqual(await gate(shot), picked(1))
  assert.deepEqual(await gate('docs|new.md'), picked(3))
  assert.match((await gate(shot, 'src|core|new.mjs')).reason, /无法映射 src\/core\/new\.mjs/)
  assert.match((await gate(code, 'evidence|k9|old.png')).reason, /无法映射 evidence\/k9\/old\.png/)
  assert.match((await gate()).reason, /清单为空/)
})

test('#340 登记的扫描测试都存在，整目录扫描 evidence 或 docs 的测试都已登记', () => {
  const tests = collectDefaultTestFiles(ROOT)
  const listed = new Set(CONTENT_SCANS.flatMap(scan => scan.tests))
  for (const file of listed) assert.ok(tests.includes(file), 'CONTENT_SCANS 登记的测试不存在 ' + file)
  // 只遍历自己建的临时目录。k359 命中的是断言里的预览网址，它不读仓库的文档目录。
  const fixtures = new Set(['test/k150-hygiene.test.mjs', 'test/k359-artifacts.test.mjs'])
  const scanning = tests.filter(file => {
    const source = readFileSync(join(ROOT, file), 'utf8')
    return /\breaddir(?:Sync)?\s*\(/.test(source) && /(['"`])(?:\.\.\/)*(?:evidence|docs)\/?\1/.test(source)
  })
  assert.ok(scanning.includes(readme) && scanning.includes(mute), '核对规则应能认出已知的扫描测试')
  assert.deepEqual(scanning.filter(file => !listed.has(file) && !fixtures.has(file)), [],
    '新增了整目录扫描 evidence 或 docs 的测试，请登记到 scripts/test-affected.mjs 的 CONTENT_SCANS')
})

// #568 五条必测映射：触碰的路径 → 追加的测试。这份清单独立写一遍，与 REQUIRED_TESTS 互相核对。
const k297 = 'test|k297-topic-history.test.mjs'
const k350 = 'test|k350-desk-render.test.mjs'
const styled = ['test|k166-settings-diag-ui.test.mjs', 'test|k207-knowledge-tabs-stability.test.mjs', k350]
const phone = 'frontend|src|lib|phone-nav.js'
const css = 'frontend|src|styles|app.css'
const tokens = 'frontend|src|styles|tokens.css'
const docsView = 'frontend|src|components|DocsMemoriesView.jsx'
const settingsView = 'frontend|src|components|SettingsView.jsx'
// #574 这条必测与 CONTENT_SCANS 的登记一起生效，正反用例在文件末尾。
const notify = 'scripts|verify-notifications.mjs'
const ports = 'test|k395-devtools-port.test.mjs'
const sample = 'test|fixtures|sample.txt'
const MUST = {
  [sample]: [privacy],
  [phone]: [k297, k350],
  [css]: styled,
  [tokens]: styled,
  [docsView]: ['test|k154-doc-index-retention.test.mjs', 'test|k359-artifacts-render.test.mjs'],
  [settingsView]: ['test|k273-ui-render.test.mjs'],
}
const reader = 'test|reader.test.mjs'
const siblings = ['frontend|src|lib|phone-nav-extra.js', 'frontend|src|styles|migration.css', 'frontend|src|components|AgentsView.jsx']
// 必测本身不引用任何文件，只有映射能选中它们。reader 决定映射之外怎么读到这些路径。
const requiredFiles = readerText => ({
  ...FILES,
  ...Object.fromEntries([...Object.keys(MUST), ...siblings].map(file => [file, 'original'])),
  ...Object.fromEntries(Object.values(MUST).flat().map(file => [file, 'export {}'])),
  [reader]: readerText,
})
const literal = [...Object.keys(MUST), ...siblings].map(file => `readFileSync('${file}')`).join('\n')
const dynamic = [
  'readFileSync(`${root}|frontend|src|lib|${name}.js`)', 'readFileSync(`${root}|frontend|src|styles|${name}.css`)',
  'readFileSync(`${root}|frontend|src|components|${name}.jsx`)', 'readFileSync(`${root}|test|fixtures|${name}.txt`)',
].join('\n')
const LINKED = requiredFiles(literal)
const MISSING = /^文件已删除、重命名或类型不明 /

test('#568 碰到登记的路径就追加必测，原来选中的一个不少，相邻文件不受牵连', t => {
  const { select } = fixture(t, LINKED)
  for (const [file, tests] of Object.entries(MUST)) {
    const report = select(file)
    subset(report, [reader, ...tests], file)
    assert.equal(report.strategy, 'affected', file)
    assert.match(report.reason, new RegExp(`含 ${tests.length} 个必测$`), file)
  }
  subset(select(phone, css), [reader, k297, ...styled], '两条映射合并，共有的测试只算一次')
  subset(select(foo), [foo, privacy], '改动测试文件')
  subset(select('test|contracts|new.test.mjs'), ['test|contracts|new.test.mjs', privacy], '新增测试文件')
  subset(select(code, shot), [foo], '无关改动不追加')
  for (const file of siblings) subset(select(file), [reader], file)
})

test('#568 登记的路径被删除或改名时回退全量，暂存和提交后结论相同', t => {
  const { root, git, reset, report } = fixture(t, LINKED)
  for (const file of Object.keys(MUST)) {
    reset()
    rmSync(join(root, at(file)))
    fallback(report(), MISSING, '删除 ' + file)
    reset()
    git('mv', file, file.replace(/(\.\w+)$/, '-moved$1'))
    fallback(report(), MISSING, '改名 ' + file)
    git('commit', '-qm', 'rename')
    fallback(report(), MISSING, '改名已提交 ' + file)
  }
})

test('#568 登记的必测被删除或改名时回退全量，不会悄悄少跑', t => {
  const { git, write, reset, report } = fixture(t, LINKED)
  const touch = new Map(Object.entries(MUST).flatMap(([file, tests]) => tests.map(target => [target, file])))
  assert.equal(touch.size, 8)
  for (const [target, file] of touch) {
    for (const drop of [['rm', '-q', target], ['mv', target, target.replace('.test.mjs', '-moved.test.mjs')]]) {
      reset()
      git(...drop)
      // 合入之后映射才失效：基线里已经没有这个测试，差异里也看不到它。
      git('commit', '-qm', 'drop target')
      write(file)
      const stale = report('--base', 'HEAD')
      fallback(stale, /^登记的必测不存在 /, `${drop[0]} ${target}，改动 ${file}`)
      assert.ok(stale.reason.endsWith(at(target)), stale.reason)
    }
  }
  fallback(report(), MISSING, '同一次改动里改名')
})

test('#568 只被动态读取、无人引用或基线不可用时，映射不能代替影响范围', t => {
  const scanned = fixture(t, requiredFiles(dynamic))
  for (const file of [sample, phone, css, tokens]) fallback(scanned.select(file), /^无法映射 /, '动态读取 ' + file)
  // 子系统表认得这两个页面，动态读取者照旧选中，必测在它之外追加。
  for (const file of [docsView, settingsView]) subset(scanned.select(file), [reader, ...MUST[file]], '动态读取 ' + file)

  // 登记的路径本身已映射，同目录里靠动态读取才碰得到的新文件仍要回退。
  const mixed = fixture(t, requiredFiles(`${literal}\n${dynamic}`))
  for (const [file, added] of [
    [sample, 'test|fixtures|new.txt'], [phone, 'frontend|src|lib|new.js'], [css, 'frontend|src|styles|new.css'],
    [docsView, 'frontend|src|components|New.jsx'],
  ]) {
    assert.equal(mixed.select(file).fallback, false, file)
    const report = mixed.select(file, added)
    fallback(report, /^无法映射 /, '动态目录里的新文件 ' + added)
    assert.ok(report.reason.endsWith(at(added)), report.reason)
  }

  const unread = fixture(t, requiredFiles('export {}'))
  for (const file of [sample, phone, css, tokens]) fallback(unread.select(file), /^无法映射 /, '无人引用 ' + file)
  for (const file of [docsView, settingsView]) fallback(unread.select(file), /^变更未关联到可执行测试$/, '无人引用 ' + file)

  const linked = fixture(t, LINKED)
  for (const file of Object.keys(MUST)) {
    fallback(linked.select(file, 'src|core|new.mjs'), /^无法映射 /, '混入未知文件 ' + file)
    fallback(linked.report('--base', 'missing-ref'), /^无法确定基准、差异或依赖图 /, '基线不可用 ' + file)
  }
})

test('#568 与 #331 联调：审查前门禁接受带必测的子集，空清单和回退仍改跑全量', async t => {
  const { root, base, write, reset, select } = fixture(t, LINKED)
  const gate = () => stageOne({ cwd: root, base, timeoutMs: 60_000 })
  select(css)
  const picked = await gate()
  assert.deepEqual([picked.files, picked.strategy, picked.reason], [1 + styled.length, 'affected', undefined])
  assert.ok(picked.total > picked.files)
  write('src|core|new.mjs')
  assert.match((await gate()).reason, /^无法映射 /)
  reset()
  assert.match((await gate()).reason, /清单为空/)
})

test('#568 必测映射两侧的路径都存在，登记内容与约定一致', () => {
  const tests = collectDefaultTestFiles(ROOT)
  const mapped = file => REQUIRED_TESTS.filter(rule => rule.path.test(file)).flatMap(rule => rule.tests)
  const used = new Set()
  for (const [file, targets] of Object.entries({ ...MUST, [notify]: [ports] })) {
    const path = at(file)
    if (file !== sample) assert.ok(existsSync(join(ROOT, path)), '必测映射的路径已不存在，请同步 REQUIRED_TESTS ' + path)
    assert.deepEqual(mapped(path), targets.map(at), path)
    for (const rule of REQUIRED_TESTS) if (rule.path.test(path)) used.add(rule)
    for (const target of targets) assert.ok(tests.includes(at(target)), '登记的必测不存在 ' + at(target))
  }
  assert.equal(used.size, REQUIRED_TESTS.length, '新增必测映射时，请在上面的 MUST 登记并补正反用例')
})

// #574 没有测试引用、但查清了由谁核对的路径 → 应选中的测试。同样独立写一遍，与 CONTENT_SCANS 互相核对。
const PUBLIC = [privacy, exported]
const SCRIPT = ['test|k150-hygiene.test.mjs', mute, ...PUBLIC]
const MIGRATION = ['test|k504-migration.test.mjs', 'test|k504-migration-review.test.mjs', 'test|audit-b-migration-assets.test.mjs']
const NOTIFY = ['test|k38-webhook-notify.test.mjs', 'test|k262-card-webhook-notify.test.mjs']
const logos = 'test|k242-engine-display-update.test.mjs'
const wording = 'test|k36-i18n.test.mjs'
// 夹具里有两个冒烟文件，文案守卫本身就是其中之一。
const smoke = [SMOKE_TESTS[0].replaceAll('/', '|'), wording]
const notice = 'frontend|assets|engines|NOTICE.md'
const inSource = 'frontend|src|assets|engines|NOTICE.md'
const restore = 'scripts|restore-migration.mjs'
const verify = 'scripts|verify-migration.mjs'
const KNOWN = {
  [notice]: [logos, ...PUBLIC],
  [inSource]: [wording, ...PUBLIC],
  [restore]: [...MIGRATION, ...SCRIPT, ...smoke],
  [verify]: [...MIGRATION, ...SCRIPT, ...smoke],
  [notify]: [...NOTIFY, ...SCRIPT, ports, ...smoke],
  '.github|dependabot.yml': PUBLIC,
  '.unslop-anything|chart.md': PUBLIC,
  '.agents|skills|x|SKILL.md': PUBLIC,
  '.agents|tools|probe': SCRIPT,
}
// 同目录或同名不同类的邻居：没有查过由谁读取，照旧回退。
const NEIGHBOURS = [
  'frontend|assets|engines|LICENSE.md', 'frontend|assets|NOTICE.md', 'frontend|src|assets|notes.bin', 'frontend|src|assets|.draft.md',
  'scripts|restore-migration-old.mjs', 'scripts|verify-migration.sh', 'scripts|deep|verify-migration.mjs', 'scripts|verify-notifications-old.mjs',
  '.github|dependabot.yaml', '.github|ISSUE_TEMPLATE|bug.yml', '.unslop-anything|chart.json', '.unslop-anything|deep|chart.md', '.agents|skills|x|data.json',
]
// 登记的测试互不引用，也不引用这些路径，只有映射能选中它们。extra 决定映射之外怎么读到这些路径。
const knownFiles = (extra = 'export {}') => ({
  ...FILES,
  ...Object.fromEntries([...Object.keys(KNOWN), ...NEIGHBOURS].map(file => [file, 'original'])),
  ...Object.fromEntries(Object.values(KNOWN).flat().map(file => [file, 'export {}'])),
  [reader]: extra,
})

test('#574 没有测试引用的脚本、说明和仓库配置按登记选测，脚本另带冒烟，邻居照旧回退', t => {
  const { select } = fixture(t, knownFiles())
  for (const [file, tests] of Object.entries(KNOWN)) {
    const report = select(file)
    subset(report, tests, file)
    assert.equal(report.strategy, 'affected', file)
    subset(select(code, file), [...new Set([foo, ...smoke, ...tests])], '随代码提交 ' + file)
  }
  subset(select(restore, verify), KNOWN[verify], '两个迁移脚本只算一份')
  subset(select(notice, 'docs|old.md'), [...KNOWN[notice], readme], '说明和文档')
  for (const file of NEIGHBOURS) {
    fallback(select(file), /^无法映射 /, file)
    fallback(select(verify, file), /^无法映射 /, '混入已登记的路径 ' + file)
  }
})

test('#574 登记的路径被删除或改名时回退全量，暂存和提交后结论相同', t => {
  const { root, git, reset, report } = fixture(t, knownFiles())
  for (const file of Object.keys(KNOWN)) {
    reset()
    rmSync(join(root, at(file)))
    fallback(report(), MISSING, '删除 ' + file)
    reset()
    git('mv', file, file + '-moved')
    fallback(report(), MISSING, '改名 ' + file)
    git('commit', '-qm', 'rename')
    fallback(report(), MISSING, '改名已提交 ' + file)
  }
})

test('#574 登记的测试被删除或改名后，碰到对应路径回退全量', t => {
  const { git, write, reset, report } = fixture(t, knownFiles())
  // 每个登记的测试配一个会用到它的路径。冒烟缺席不影响选测，不在此列。
  const touch = new Map(Object.entries(KNOWN).flatMap(([file, tests]) => tests.map(target => [target, file])))
  touch.set(wording, inSource)
  touch.delete(smoke[0])
  assert.equal(touch.size, 12)
  for (const [target, file] of touch) {
    for (const drop of [['rm', '-q', target], ['mv', target, target.replace('.test.mjs', '-moved.test.mjs')]]) {
      reset()
      git(...drop)
      git('commit', '-qm', 'drop target')
      write(file)
      const stale = report('--base', 'HEAD')
      fallback(stale, /^(?:证据或文档的扫描测试不存在|登记的必测不存在) /, `${drop[0]} ${target}，改动 ${file}`)
      assert.ok(stale.reason.endsWith(at(target)), stale.reason)
    }
  }
})

test('#574 只靠动态读取才碰得到的新文件、未知文件和基线异常都不因登记而免回退', t => {
  const scanned = fixture(t, knownFiles([
    'readFileSync(`${root}|scripts|${name}.mjs`)', 'readFileSync(`${root}|frontend|assets|engines|${name}.md`)',
    'readFileSync(`${root}|.github|${name}.yml`)', 'readdirSync(new URL("..|.unslop-anything", import.meta.url))',
  ].join('\n')))
  for (const [file, added] of [
    [verify, 'scripts|new.mjs'], [notify, 'scripts|new.mjs'], [notice, 'frontend|assets|engines|new.md'],
    ['.github|dependabot.yml', '.github|new.yml'], ['.unslop-anything|chart.md', '.unslop-anything|new.json'],
  ]) {
    const known = scanned.select(file)
    assert.equal(known.fallback, false, known.reason)
    for (const target of KNOWN[file]) assert.ok(known.files.includes(at(target)), `${file} 仍须带上 ${target}`)
    const report = scanned.select(file, added)
    fallback(report, /^无法映射 /, '动态目录里的新文件 ' + added)
    assert.ok(report.reason.endsWith(at(added)), report.reason)
  }
  const { select, report } = fixture(t, knownFiles())
  for (const file of Object.keys(KNOWN)) {
    fallback(select(file, 'src|core|new.mjs'), /^无法映射 /, '混入未知文件 ' + file)
    fallback(report('--base', 'missing-ref'), /^无法确定基准、差异或依赖图 /, '基线不可用 ' + file)
  }
})

// 目录在局部函数里、文件名在调用处的读法。录制样本大多这样读（#482）。
const located = {
  template: "const fixture = name => fileURLToPath(new URL(`.|fixtures|${name}`, import.meta.url))\nreadFileSync(fixture('recorded|a.json'))",
  concat: "const fixture = (name) => readFileSync(new URL('.|fixtures|' + name, import.meta.url), 'utf8')\nfixture( 'recorded|a.json')",
  dollar: "const $fx = name => new URL(`.|fixtures|${name}`, import.meta.url)\n$fx('recorded|a.json')",
}
const recorded = 'test|fixtures|recorded|a.json'
const walker = 'test|walker.test.mjs'
// 同样的两种写法，但文件名来自变量：不能证明读了哪个样本，样本已被别的测试点名时要一并带上。
const variable = {
  'test|variable-template.test.mjs': "const sample = name => new URL(`.|fixtures|${name}`, import.meta.url)\nreadFileSync(sample(file))",
  'test|variable-concat.test.mjs': "const sample = name => new URL('.|fixtures|' + name, import.meta.url)\nreadFileSync(sample(file))",
}
const recordedFiles = readerText => ({
  ...FILES,
  [recorded]: '{}',
  [reader]: readerText,
  // 整目录检查录制样本的脱敏用例，它不点名任何文件。
  [walker]: "const RECORDED = fileURLToPath(new URL('.|fixtures|recorded|', import.meta.url))\nreaddirSync(RECORDED)",
})

test('#574 经局部函数点名的录制样本选中读取它的测试、整目录检查、按变量读同一目录的测试和隐私扫描', t => {
  for (const [name, text] of Object.entries(located)) {
    const { root, git, select, report, reset } = fixture(t, { ...recordedFiles(text), ...variable })
    subset(select(recorded), [reader, walker, ...Object.keys(variable), privacy], name)
    fallback(select(recorded, 'test|fixtures|recorded|b.json'), /^无法映射 test\/fixtures\/recorded\/b\.json$/, '没有测试点名的新样本 ' + name)
    reset()
    rmSync(join(root, at(recorded)))
    fallback(report(), MISSING, '删除 ' + name)
    reset()
    git('mv', recorded, recorded.replace('a.json', 'moved.json'))
    fallback(report(), MISSING, '改名 ' + name)
  }
})

test('#574 样本名来自变量、模板或另一个函数时不算点名，照旧回退全量', t => {
  const define = 'const fixture = name => fileURLToPath(new URL(`.|fixtures|${name}`, import.meta.url))\n'
  for (const [name, text] of Object.entries({
    变量: define + 'readFileSync(fixture(file))',
    模板: define + 'readFileSync(fixture(`recorded|${id}.json`))',
    同名方法: define + "box.fixture('recorded|a.json')",
    名字更长的函数: define + "myfixture('recorded|a.json')",
    拼的不是参数: "const fixture = name => new URL(`.|fixtures|${other}`, import.meta.url)\nfixture('recorded|a.json')",
    只写了文件名: "check('recorded|a.json')",
  })) {
    const { select } = fixture(t, recordedFiles(text))
    fallback(select(recorded), /^无法映射 test\/fixtures\/recorded\/a\.json$/, name)
  }
})

test('#574 登记依据仍然成立：路径都在，读取方确实读取，录制样本由依赖图找到读取方', () => {
  const mapped = file => CONTENT_SCANS.find(scan => scan.path.test(at(file)) && scan.ext.test(at(file)))
  for (const file of [notice, restore, verify, notify, '.github|dependabot.yml', '.unslop-anything|chart.md']) {
    assert.ok(existsSync(join(ROOT, at(file))), '登记的路径已不存在，请同步 CONTENT_SCANS ' + at(file))
    assert.deepEqual([...mapped(file).tests, ...REQUIRED_TESTS.filter(rule => rule.path.test(at(file))).flatMap(rule => rule.tests)].sort(),
      KNOWN[file].filter(name => !smoke.includes(name)).map(at).sort(), file)
  }
  assert.deepEqual(mapped(inSource).tests, KNOWN[inSource].map(at))
  const read = file => readFileSync(join(ROOT, at(file)), 'utf8')
  for (const [file, pattern] of [
    [logos, /'NOTICE\.md'/], [wording, /i18n-scan\.mjs/], ['test|helpers|i18n-scan.mjs', /readdirSync\(root, \{ recursive: true/],
    ...[...MIGRATION, restore].map(name => [name, /src\/core\/migration\/restore\.mjs|src\/core\/migration\/bundle\.mjs/]),
    ...[...NOTIFY, notify].map(name => [name, /helpers\/webhook-receiver\.mjs/]),
    ['test|k150-hygiene.test.mjs', /scripts\/verify-notifications\.mjs/], [ports, /'test', 'scripts', '\.agents'/],
    [privacy, /scanTree\(REPO, \{ all: true \}\)/], [exported, /buildExport\(ROOT\)/],
  ]) assert.match(read(file), pattern, '读取关系已变，请重新核对登记 ' + at(file))
  const tests = collectDefaultTestFiles(ROOT)
  const sample = at('test|fixtures|recorded|k482-codex-speed.json')
  const { consumers } = dependencyGraph(ROOT, tests, new Set([sample, ...tests]), { strict: true })
  assert.deepEqual([...consumers.get(sample)].sort(), ['test|k482-codex-speed-render.test.mjs', 'test|k482-codex-speed.test.mjs'].map(at))
})
