// @tier integration @area ops
// #527 在小仓库里跑真实运行器，热跑和禁缓存对照必须看见同一个失败。
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import nodeModule from 'node:module'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { copyWithImports } from './helpers/fake-worktree.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const cached = ['--cache', '--verify-hits', '0']
const skip = nodeModule.registerHooks ? false : 'Node 22.15 以前没有加载观察，运行器禁用缓存'
const unit = (body, imports = '') => `// @tier unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
${imports}
test('input', () => { ${body} })
`

function fixture(t) {
  const { root } = tempDir(t, 'ic-k527-inputs-')
  const cwd = copyWithImports(join(root, 'repo'), 'scripts/test-affected.mjs', 'scripts/test-profile-reporter.mjs', 'test/helpers/tier-guard.mjs')
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(NODE_TEST|GIT_|IC_)/.test(name)))
  env.IC_TEST_CACHE_DIR = join(root, 'cache')
  env.IC_RENDER_ISOLATED_BROWSER = '1'
  const options = { cwd, env, encoding: 'utf8', timeout: 30_000 }
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args,
  ], options)
  const write = (file, text) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true })
    writeFileSync(join(cwd, file), text)
  }
  const run = (args, extra) => {
    const child = spawnSync(process.execPath, args, { ...options, env: { ...env, ...extra } })
    assert.ifError(child.error)
    return { rc: child.status, stdout: child.stdout, out: child.stdout + child.stderr }
  }
  const check = (flags = cached, extra) => run(['scripts/run-tests.mjs', ...flags, 'test/check.test.mjs'], extra)
  const report = () => {
    const result = run(['scripts/test-affected.mjs', '--json'])
    assert.equal(result.rc, 0, result.out)
    return JSON.parse(result.stdout)
  }
  git('init', '-q', '-b', 'main')
  write('test/contracts/README.md', '')
  write('package.json', '{"type":"module"}')
  write('.gitignore', '/web/dist/\n')
  return { cwd, git, write, run, check, report }
}

test('A03 枚举忽略目录再读文件，内容变化在零抽检和默认抽检下均须实跑', { skip }, t => {
  const { check, write, run } = fixture(t)
  write('test/check.test.mjs', unit("assert.equal(fs.readFileSync('web/dist/' + fs.readdirSync('web/dist')[0], 'utf8'), 'good')"))
  write('web/dist/app.js', 'good')
  // 稳定文件多于默认抽检数。只有它们能命中，抽到哪几个都不影响结果。
  const stable = Array.from({ length: 9 }, (_, i) => `test/stable-${i}.test.mjs`)
  for (const file of stable) write(file, unit('assert.ok(true)'))
  const batch = flags => run(['scripts/run-tests.mjs', ...flags, 'test/check.test.mjs', ...stable])
  const cold = batch(cached)
  write('web/dist/app.js', 'bad')
  const warm = check()
  const control = check(['--no-cache'])
  const sampled = batch(['--cache'])
  assert.deepEqual([cold.rc, warm.rc, control.rc], [0, 1, 1], warm.out + sampled.out)
  assert.match(cold.out, /未纳入摘要/)
  assert.match(warm.out, /命中 0 个文件/)
  assert.equal(sampled.rc, 1, sampled.out)
  assert.match(sampled.out, /命中 9 个文件，抽检实跑 3 个，其余 6 个沿用/)
  for (const result of [warm, control, sampled]) assert.match(result.out, /bad/)
})

for (const change of ['新增', '删除']) {
  test(`A03 只枚举目录，${change}忽略文件也不能沿用旧结果`, { skip }, t => {
    const { cwd, check, write } = fixture(t)
    write('.gitignore', 'data/*.ignored\n')
    write('data/known.txt', 'known')
    const add = change === '新增'
    const file = 'data/new.ignored'
    if (!add) write(file, '')
    write('test/check.test.mjs', unit(`assert.equal(fs.readdirSync('data').length, ${add ? 1 : 2})`))
    const cold = check()
    assert.equal(cold.rc, 0, cold.out)
    if (add) {
      assert.match(check().out, /实跑 0，沿用缓存 1/, '完整覆盖的目录可以复用')
      write(file, '')
    } else rmSync(join(cwd, file))
    const warm = check()
    assert.equal(warm.rc, 1, warm.out)
    assert.match(warm.out, /命中 0 个文件/)
  })
}

test('A03 拼出的文件路径不能凭目录前缀或安装清单入库', { skip }, t => {
  const { check, write } = fixture(t)
  write('.gitignore', '/web/dist/\n/frontend/node_modules/\n')
  write('frontend/node_modules/.package-lock.json', '{}')
  const results = []
  for (const dir of ['web/dist/', 'frontend/node_modules/lib/']) {
    write('test/check.test.mjs', unit(`const dir = '${dir}'; assert.equal(fs.readFileSync(dir + 'value.txt', 'utf8'), 'good')`))
    write(dir + 'value.txt', 'good')
    const cold = check()
    write(dir + 'value.txt', 'bad')
    const warm = check()
    results.push([cold.rc, warm.rc])
  }
  assert.deepEqual(results, [[0, 1], [0, 1]])
})

test('A03 静态引用的包文件可复用，安装清单未变也须识别文件内容变化', { skip }, t => {
  const { check, write } = fixture(t)
  write('.gitignore', '/frontend/node_modules/\n')
  write('frontend/node_modules/.package-lock.json', '{}')
  const file = 'frontend/node_modules/lib/value.txt'
  write(file, 'good')
  write('test/check.test.mjs', unit(`assert.equal(fs.readFileSync('${file}', 'utf8'), 'good')`))
  assert.equal(check().rc, 0)
  assert.match(check().out, /实跑 0，沿用缓存 1/)
  write(file, 'bad')
  const warm = check()
  assert.equal(warm.rc, 1, warm.out)
  assert.match(warm.out, /bad/)
})

for (const name of ['IC_TEST_VARIANT', 'npm_config_mode', 'K527_INPUT']) {
  test(`A04 ${name} 改变使结果失效，运行器临时目录变化仍可命中`, { skip }, t => {
    const { cwd, check, write } = fixture(t)
    write('test/check.test.mjs', unit(`assert.equal(process.env.${name}, 'good')`))
    const cold = check(cached, { [name]: 'good' })
    const same = check(cached, { [name]: 'good', IC_TEST_TRACE_DIR: join(cwd, 'trace') })
    assert.match(same.out, /实跑 0，沿用缓存 1/)
    const warm = check(cached, { [name]: 'bad' })
    const control = check(['--no-cache'], { [name]: 'bad' })
    assert.deepEqual([cold.rc, warm.rc, control.rc], [0, 1, 1], warm.out)
    assert.match(warm.out, /bad/)
  })
}

test('A05 同一叶文件的普通、间接、查询和片段导入均被选中，唯一失败来自片段', t => {
  const { write, git, run, report } = fixture(t)
  write('src/leaf.mjs', 'export const leaf = 1')
  write('src/entry.mjs', "export * from './leaf.mjs'")
  write('test/direct.test.mjs', unit('assert.ok(leaf)', "import { leaf } from '../src/leaf.mjs'"))
  write('test/indirect.test.mjs', unit('assert.ok(leaf)', "import { leaf } from '../src/entry.mjs'"))
  write('test/query.test.mjs', unit('assert.ok(leaf)', "import { leaf } from '../src/leaf.mjs?rev'"))
  write('test/fragment.test.mjs', unit('assert.equal(leaf, 1)', "import { leaf } from '../src/leaf.mjs#v1'"))
  git('add', '.')
  git('commit', '-qm', 'base')
  const all = ['--test', ...['direct', 'indirect', 'query', 'fragment'].map(name => `test/${name}.test.mjs`)]
  const baseline = run(all)
  assert.equal(baseline.rc, 0, baseline.out)
  write('src/leaf.mjs', 'export const leaf = 2')
  const { files, total } = report()
  const selected = run(['scripts/test-affected.mjs'])
  const control = run(all)
  assert.equal(control.rc, 1, control.out)
  assert.match(control.out, /fragment\.test\.mjs/)
  assert.deepEqual([files.length, total, selected.rc], [4, 4, 1], selected.out)
  assert.ok(files.includes('test/fragment.test.mjs'))
  assert.match(selected.out, /fragment\.test\.mjs/)
})

test('A05 仅模块加载剥离片段，符号锚点和文档链接不增加依赖边', t => {
  const { write, git, report } = fixture(t)
  write('src/leaf.mjs', 'export const leaf = 1')
  write('src/entry.mjs', "export * from './leaf.mjs#v1'")
  write('test/direct.test.mjs', "import '../src/leaf.mjs'")
  write('test/export.test.mjs', "import '../src/entry.mjs'")
  write('test/dynamic.test.mjs', "await import('../src/leaf.mjs#view?raw')")
  write('test/side.test.mjs', "import '../src/leaf.mjs?raw#v1'")
  write('test/docs.test.mjs', "const symbol = 'src/leaf.mjs#symbol', link = '[说明](../src/leaf.mjs#anchor)'")
  git('add', '.')
  git('commit', '-qm', 'base')
  write('src/leaf.mjs', 'export const leaf = 2')
  assert.deepEqual(report().files, ['test/direct.test.mjs', 'test/dynamic.test.mjs', 'test/export.test.mjs', 'test/side.test.mjs'])
})
