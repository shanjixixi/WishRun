// @tier integration @area ops
// A18: the old process can still answer /up after its release has become unusable.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe } from '../scripts/deploy-release.mjs'
import { probe, quote } from '../scripts/deploy-watchdog.mjs'
import { RELEASE_META } from '../src/release-meta.mjs'
import { releaseSandbox } from './helpers/release-sandbox.mjs'

const scenario = (name, fn) => test(`A18 ${name}`, { skip: process.platform === 'win32' && 'POSIX only', timeout: 25_000 }, async t => {
  const k = await releaseSandbox(t, 'ic-k529-deploy-')
  const old = await k.live()
  await fn(k, old, join(k.releases, old.sha))
})

scenario('完整旧版在新版静默时恢复应答', async (k, old) => {
  const r = await k.change(k.commit('silent'), { window: 3 })
  assert.deepEqual([r.code, r.status, r.failure?.reason, r.running?.sha, k.current()], [3, 'rolled_back', 'not_ready', old.sha, old.sha])
  assert.notEqual(r.running.pid, old.pid)
  assert.deepEqual(await probe(k.port), r.running)
  assert.deepEqual(k.leftovers(), [])
})

const moveAside = path => renameSync(path, path + '.away')
const damage = [
  ['缺少启动入口', 'main.mjs', moveAside],
  ['入口是坏软链', 'main.mjs', path => { moveAside(path); symlinkSync('missing.mjs', path) }],
  ['入口是目录', 'main.mjs', path => { moveAside(path); mkdirSync(path) }],
  ['元数据 SHA 与目录不符', RELEASE_META, (path, next) => {
    const meta = JSON.parse(readFileSync(path, 'utf8'))
    writeFileSync(path, JSON.stringify({ ...meta, commitSha: next }))
  }],
  ['缺少首页', 'web/dist/index.html', moveAside],
  ['缺少脚本', 'web/dist/app.js', moveAside],
  ['样式为空', 'web/dist/app.css', path => writeFileSync(path, '')],
]
// Root can read a mode-000 file.
if (process.getuid?.() !== 0) damage.push(['入口不可读', 'main.mjs', path => chmodSync(path, 0)])

for (const [name, file, breakFile] of damage) {
  scenario(`${name}时拒绝切换，旧进程与指针不动`, async (k, old, dir) => {
    const next = k.commit('silent')
    const link = join(k.releases, 'current')
    const inode = lstatSync(link).ino
    breakFile(join(dir, file), next)
    assert.deepEqual(await probe(k.port), old)
    const r = await k.change(next, { window: 3 })
    const after = await probe(k.port)
    assert.equal(r.code, 1, JSON.stringify({
      code: r.code, status: r.status, failure: r.failure?.reason, rollback: r.rollbackFailure?.reason,
      currentIsOld: k.current() === old.sha, running: r.running, after,
    }))
    assert.equal(r.ok, false)
    assert.match(r.error, /回滚目标预检失败.*未执行切换/)
    assert.ok(r.error.includes(file), r.error)
    if (file === RELEASE_META) assert.match(r.error, /SHA.*不符/)
    assert.deepEqual([k.current(), lstatSync(link).ino, after], [old.sha, inode, old])
    assert.equal(existsSync(join(k.releases, 'reports')), false)
    assert.deepEqual(k.written(), ['ok'])
    assert.deepEqual(k.leftovers(), [])
  })
}

scenario('构建期间旧版损坏，观察进程在切换前中止', async (k, old, dir) => {
  const entry = join(dir, 'main.mjs')
  const build = readFileSync(join(k.repo, 'frontend/build.mjs'), 'utf8')
  const next = k.commit('ok', {
    'frontend/build.mjs': build + `\nimport { renameSync } from 'node:fs'\nrenameSync(${JSON.stringify(entry)}, ${JSON.stringify(entry + '.away')})\n`,
  })
  const r = await k.change(next, { window: 3 })
  assert.deepEqual([r.code, r.status, r.failure?.reason], [1, 'aborted', 'not_started'])
  assert.match(r.failure.detail, /回滚目标预检失败.*未执行切换.*main\.mjs/)
  assert.equal(r.switchedAt, undefined)
  assert.equal(k.current(), old.sha)
  assert.deepEqual(await probe(k.port), old)
  assert.deepEqual(k.leftovers(), [])
})

scenario('切换后旧版损坏，拒绝回切并且不再尝试重启', async (k, old, dir) => {
  const next = k.commit('ok')
  const entry = join(dir, 'main.mjs')
  const calls = join(k.root, 'restarts')
  // The first restart fails without killing the old process. Damage the rollback target at this exact point.
  const restart = `echo restart >> ${quote(calls)}; mv ${quote(entry)} ${quote(entry + '.away')}; exit 113`
  const r = await k.deploy(next, '--restart-command', restart, '--window', '3', '--stable', '1', '--wait')
  assert.deepEqual([r.code, r.status, r.failure?.reason, r.rollbackFailure?.reason], [4, 'rollback_failed', 'restart_failed', 'not_started'])
  assert.match(r.rollbackFailure.detail, /回滚目标预检失败.*未切回.*main\.mjs/)
  assert.match(describe(r), /未切回/)
  assert.doesNotMatch(describe(r), /上一版本也没有恢复应答|回滚后的状态/)
  assert.equal(k.current(), next)
  assert.equal(readFileSync(calls, 'utf8'), 'restart\n')
  assert.deepEqual(await probe(k.port), old)
  assert.deepEqual(k.leftovers(), [])
})
