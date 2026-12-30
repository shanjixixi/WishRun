// @tier integration @area ops
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tempDir } from './helpers/temp-dir.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { createSkillLibrary, GLOBAL_SKILL_MAX_BYTES } from '../src/core/skill-library.mjs'
import { createArtifactService, resolveSourceDir } from '../src/core/artifacts.mjs'
import { exportBundle, importBundle } from '../src/core/migration/bundle.mjs'
import { collectAssets, restoreAssets } from '../src/core/migration/assets.mjs'
import { digest, LIMITS, readManifest, seal, unseal } from '../src/core/migration/archive.mjs'
import { issueCode } from '../src/core/migration/restore.mjs'
import { createMigrationRoutes } from '../src/migration-routes.mjs'

const max = 64 * 1024
const inbox = 'skills/.inbox/fixture-card-1'
const hash = file => digest(readFileSync(file))
function put(root, path, body) {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, body)
  return file
}

function fixture(t) {
  const { root, defer } = tempDir(t, 'ic-k525-assets-')
  const dataDir = join(root, 'data')
  const db = openCoreDb({ dataDir })
  defer(() => db.close())
  createSessionRuntime({ dataDir, adapters: {} }).close()
  const stage = () => {
    const dir = join(root, randomUUID())
    mkdirSync(dir)
    return dir
  }
  const job = () => ({ dataDir, dir: stage(), password: randomUUID() })
  async function roundTrip(allowMissing = false) {
    const input = job()
    const report = await exportBundle({ ...input, allowMissing })
    const info = await importBundle(input)
    assert.equal(info.files, report.files)
    assert.equal(info.missing, report.missing)
    const dst = join(input.dir, 'candidate')
    const same = path => assert.equal(hash(join(dst, path)), hash(join(dataDir, path)), path)
    return { report, dst, same }
  }
  const service = createArtifactService({ db, dataDir })
  async function publish(files, artifactId) {
    const work = stage()
    for (const [name, value] of Object.entries({ 'index.html': 'demo', ...files })) put(work, 'artifact-web/' + name, value)
    return service.publish({ title: 'demo', sourceDir: resolveSourceDir(work, 'artifact-web'), artifactId })
  }
  return { db, dataDir, stage, job, roundTrip, publish, defer }
}

test('#525 空库和收件箱入库的普通技能均能往返', async t => {
  const { dataDir, roundTrip } = fixture(t)
  const empty = await roundTrip()
  assert.equal(empty.report.files, 0)
  put(dataDir, inbox + '/demo-skill/SKILL.md', '---\nname: demo-skill\ndescription: fixture\n---\n' + 'x'.repeat(100))
  const result = createSkillLibrary({ dataDir }).ingestInbox({ resolveTodo: () => ({ projectId: 'p', agentId: 'a' }) })
  assert.equal(result.ingested.length, 1)
  const { report, same } = await roundTrip()
  same('skills/demo-skill/SKILL.md')
  assert.deepEqual(report.skipped, [])
})

test('#525 正式技能和待处理技能的上限包含 64 KiB，超出一字节的拒收件保留原处', async t => {
  assert.equal(GLOBAL_SKILL_MAX_BYTES, max)
  const { dataDir, roundTrip } = fixture(t)
  const large = inbox + '/large/SKILL.md'
  const source = put(dataDir, large, Buffer.alloc(max + 1, 'x'))
  const before = hash(source)
  const result = createSkillLibrary({ dataDir }).ingestInbox({ resolveTodo: () => ({}) })
  assert.match(result.rejected[0].reason, /65536/)
  const paths = ['skills/full/SKILL.md', inbox + '/edge/SKILL.md']
  for (const path of paths) put(dataDir, path, Buffer.alloc(max, 'y'))
  put(dataDir, 'skills/full/meta.json', '{"status":"approved"}'.padEnd(max))
  const { report, dst, same } = await roundTrip()
  paths.forEach(same)
  const meta = JSON.parse(readFileSync(join(dst, 'skills/full/meta.json'), 'utf8'))
  assert.equal(meta.status, 'pending')
  assert.equal(meta.sha256, hash(join(dst, paths[0])))
  assert.equal(hash(source), before)
  assert.ok(!existsSync(join(dst, large)))
  assert.equal(report.missing, 0)
  assert.deepEqual(report.skipped.map(s => s.path), [large])
  assert.match(report.skipped[0].reason, /超过.*65536/)
})

test('#525 收件箱杂项按相对路径逐项说明，保留被拒收的原件和同卡的有效技能', async t => {
  const { dataDir, roundTrip } = fixture(t)
  const bad = inbox + '/My_Skill'
  put(dataDir, bad + '/SKILL.md', 'x')
  const result = createSkillLibrary({ dataDir }).ingestInbox({ resolveTodo: () => ({}) })
  assert.match(result.rejected[0].reason, /非法技能名称/)
  const junk = ['skills/.inbox/.DS_Store', inbox + '/.DS_Store', inbox + '/readme.txt', inbox + '/valid/.DS_Store']
  for (const file of junk) put(dataDir, file, 'x')
  mkdirSync(join(dataDir, inbox, 'empty'))
  mkdirSync(join(dataDir, 'skills/.inbox/bad task'))
  put(dataDir, inbox + '/valid/SKILL.md', 'pending')
  const link = inbox + '/linked/SKILL.md'
  if (process.platform !== 'win32') {
    mkdirSync(dirname(join(dataDir, link)))
    symlinkSync(join(dataDir, inbox, 'valid/SKILL.md'), join(dataDir, link))
    put(dataDir, inbox + '/aux/SKILL.md', 'reserved')
  }
  const { report, dst, same } = await roundTrip()
  same(inbox + '/valid/SKILL.md')
  const skips = new Map(report.skipped.map(s => [s.path, s.reason]))
  assert.equal(skips.size, junk.length + 3 + (process.platform === 'win32' ? 0 : 2))
  if (process.platform !== 'win32') {
    assert.match(skips.get(link), /链接/)
    assert.match(skips.get(inbox + '/aux/SKILL.md'), /保留/)
    assert.ok(!existsSync(join(dst, link)))
  }
  for (const file of junk) assert.match(skips.get(file), /目录|杂项/)
  assert.match(skips.get(bad), /非法技能名称/)
  assert.match(skips.get('skills/.inbox/bad task'), /任务|卡片/)
  assert.match(skips.get(inbox + '/empty/SKILL.md'), /缺少/)
  for (const file of [...junk, bad + '/SKILL.md']) {
    assert.ok(existsSync(join(dataDir, file)))
    assert.ok(!existsSync(join(dst, file)))
  }
})

test('#525 正式技能不合规时封包前失败，指出文件和原因，不回显正文', async t => {
  const { job, dataDir } = fixture(t)
  const secret = randomUUID()
  const name = 'skills/check'
  mkdirSync(join(dataDir, name), { recursive: true })
  for (const [leaf, body, reason] of [
    ['SKILL.md', null, /缺少/],
    ['SKILL.md', Buffer.alloc(max + 1), /超过.*65536/],
    ['meta.json', Buffer.alloc(max + 1), /超过.*65536/],
    ['meta.json', secret, /JSON/],
  ]) {
    if (leaf === 'meta.json') put(dataDir, name + '/SKILL.md', 'good')
    const path = name + '/' + leaf
    if (body !== null) put(dataDir, path, body)
    const input = job()
    await assert.rejects(exportBundle({ ...input, allowMissing: true }), err =>
      err.message.includes(path) && reason.test(err.message) && !err.message.includes(secret) && !err.message.includes(dataDir))
    assert.ok(!existsSync(join(input.dir, 'backup.wrbackup')))
  }
  // Some versions of V8 can serialize much deeper JSON than others.
  const input = job()
  put(dataDir, name + '/meta.json', '{"data":' + '['.repeat(16000) + ']'.repeat(16000) + '}')
  try { await exportBundle(input) }
  catch (err) {
    assert.match(err.message, /skills\/check\/meta\.json.*JSON/)
    assert.ok(!existsSync(join(input.dir, 'backup.wrbackup')))
    return
  }
  await importBundle(input)
})

test('#525 后端经迁移子进程传递相对路径、原因和跳过清单', async t => {
  const { db, dataDir, defer } = fixture(t)
  const routes = createMigrationRoutes({
    core: { db }, dataDir, readJsonBody: req => req.body, sendJson: (res, status, value) => { res.json = { status, ...value } },
  })
  defer(() => routes.close())
  const headers = { origin: 'http://localhost', host: 'localhost', 'x-wishrun-migration': '1' }
  const call = async (action, password) => {
    const res = { setHeader() {} }
    await routes.handle({
      headers, socket: { remoteAddress: '127.0.0.1' }, method: 'POST', body: { password },
    }, res, '/api/migrations/' + action)
    return res.json
  }
  headers['x-wishrun-grant'] = (await call('authorize', issueCode(dataDir))).grant
  const password = randomUUID()
  const path = 'skills/Bad_Name'
  mkdirSync(join(dataDir, path), { recursive: true })
  const error = await call('export', password)
  assert.equal(error.status, 400)
  assert.match(error.message, /skills\/Bad_Name.*非法技能名称/)
  assert.ok(!JSON.stringify(error).includes(password))
  assert.ok(!JSON.stringify(error).includes(dataDir))
  const junk = 'skills/.inbox/.DS_Store'
  put(dataDir, junk, 'test')
  rmdirSync(join(dataDir, path))
  const report = await call('export', password)
  assert.equal(report.status, 200)
  assert.equal(report.skipped[0].path, junk)
  assert.equal(report.skippedCount, 1)
})

const special = ['10:30.png', 'aux.js', 'faq?.txt', 'notes.', 'con/sub*dir/name ', '图像/"<>|.png']
test('#525 两版产物保留原始文件名、版本清单、逐文件和 ZIP 的 SHA-256', async t => {
  const { db, publish, roundTrip } = fixture(t)
  const names = ['index.html', 'app.js', ...(process.platform === 'win32' ? [] : special)]
  let id
  for (const version of [1, 2]) {
    const artifact = await publish(Object.fromEntries(names.map(name => [name, version + '-' + name])), id)
    id = artifact.id
    assert.equal(artifact.version.fileCount, names.length)
  }
  const { report, same, dst } = await roundTrip()
  assert.equal(report.files, 2 * (names.length + 1))
  const target = new DatabaseSync(join(dst, 'infinite-code.sqlite'), { readOnly: true })
  try {
    const query = 'SELECT artifact_id, version, dir, files_json FROM artifact_versions ORDER BY version'
    assert.deepEqual(target.prepare(query).all(), db.db.prepare(query).all())
    for (const version of [1, 2]) {
      const base = 'artifacts/' + id + '/' + version
      for (const name of names) same(base + '/files/' + name)
      same(base + '/archive.zip')
    }
  } finally { target.close() }
})

test('#525 allowMissing 仅豁免真正缺失的产物文件', async t => {
  const { dataDir, publish, job, roundTrip } = fixture(t)
  const name = process.platform === 'win32' ? 'app.js' : 'aux.js'
  const { id } = await publish({ [name]: 'data' })
  const path = 'artifacts/' + id + '/1/files/' + name
  const complete = await roundTrip(true)
  complete.same(path)
  unlinkSync(join(dataDir, path))
  await assert.rejects(exportBundle(job()), e => e.migrationReason === 'missing' && e.missing[0] === path && e.message.includes(path))
  const { report, dst, same } = await roundTrip(true)
  assert.equal(report.missing, 1)
  assert.ok(!existsSync(join(dst, path)))
  same('artifacts/' + id + '/1/files/index.html')
})

test('#525 产物原名只在版本目录内有效，拒绝越界、重名、文件与目录冲突及链接', async t => {
  const { db, dataDir, publish, stage } = fixture(t)
  const { id } = await publish({ 'app.js': 'x' })
  const update = db.db.prepare('UPDATE artifact_versions SET files_json=?')
  const files = db.artifacts.files(id, 1)
  const collect = () => collectAssets({
    db: db.db, dataDir, dir: stage(), manifest: { assets: [], missing: [] }, sources: new Map(), allowMissing: true,
  })
  for (const path of ['../a', 'a/../b', './app.js', 'a//b', '/root', 'C:/dir/file', 'x\\y', 'x\0y', 'x\ny']) {
    update.run(JSON.stringify([{ path, size: 1 }, files[1]]))
    assert.throws(collect, e => e.migrationReason === 'path', path)
  }
  for (const [a, b] of [['app.js', 'APP.js'], ['é', 'e\u0301'], ['dir', 'Dir/a'], ['dir/a', 'DIR']]) {
    update.run(JSON.stringify([{ path: a, size: 1 }, { path: b, size: 4 }]))
    assert.throws(collect, e => e.message.includes(b) && /冲突/.test(e.message))
  }
  update.run(JSON.stringify(files))
  if (process.platform !== 'win32') {
    const file = join(dataDir, 'artifacts', id, '1/files/app.js')
    unlinkSync(file)
    symlinkSync(join(dirname(file), 'index.html'), file)
    assert.throws(collect, /app\.js.*链接/)
  }
})

test('#525 Windows 目标逐文件指出不能表示的名称，清单不能改写数据库路径', async t => {
  const { db, publish, stage } = fixture(t)
  const { id } = await publish({ 'app.js': 'x' })
  const base = 'artifacts/' + id + '/1/files/'
  const update = db.db.prepare('UPDATE artifact_versions SET files_json=?')
  for (const name of [...special, 'app.js']) {
    update.run(JSON.stringify([{ path: name, size: 1 }, { path: 'index.html', size: 4 }]))
    const file = put(stage(), '0', 'x')
    const row = { kind: 'artifact', path: base + name, bytes: 1, sha256: hash(file) }
    const dir = stage()
    const restore = () => restoreAssets({
      db: db.db, dir, manifest: { assets: [row], missing: [] }, files: new Map([[row, file]]), platform: 'win32',
    })
    if (name === 'app.js') {
      for (const altered of ['APP.js', '../../escape', '/root', 'C:/file']) {
        row.path = base + altered
        assert.throws(restore)
        assert.ok(existsSync(file))
      }
    } else {
      assert.throws(restore, e => e.message.includes(row.path) && /Windows/.test(e.message))
      assert.ok(existsSync(file))
    }
  }
})

test('#525 导入独立拒绝越界、超限技能，收件箱不能豁免整包数量限制', t => {
  const { db, stage, dataDir } = fixture(t)
  for (const [kind, base] of [['inbox', inbox], ['skill', 'skills']]) {
    const file = put(stage(), '0', Buffer.alloc(max + 1))
    const row = { kind, bytes: max + 1, path: base + '/test/SKILL.md' }
    const restore = () => restoreAssets({
      db: db.db, dir: stage(), manifest: { assets: [row], missing: [] }, files: new Map([[row, file]]),
    })
    assert.throws(restore, /SKILL\.md.*65536/)
    row.path = base + '/../test/SKILL.md'
    row.bytes = 1
    assert.throws(restore)
    assert.ok(existsSync(file))
  }
  put(dataDir, inbox + '/valid/SKILL.md', 'pending')
  const manifest = { assets: new Array(LIMITS.files - 4), missing: [] }
  assert.throws(() => collectAssets({ db: db.db, dataDir, dir: stage(), manifest, sources: new Map() }),
    e => e.migrationReason === 'limit')
})

test('#525 目标目录的链接和已有文件都不能被覆盖', async t => {
  const { db, publish, stage } = fixture(t)
  const { id } = await publish({})
  const base = 'artifacts/' + id + '/1'
  const dir = stage()
  const file = put(stage(), '0', 'demo')
  const row = { path: base + '/files/index.html', kind: 'artifact', bytes: 4 }
  const restore = () => restoreAssets({
    db: db.db, dir, manifest: { assets: [row], missing: [base + '/archive.zip'] }, files: new Map([[row, file]]),
  })
  if (process.platform !== 'win32') {
    const outside = stage()
    symlinkSync(outside, join(dir, 'artifacts'), 'dir')
    assert.throws(restore, /链接/)
    assert.ok(!existsSync(join(outside, id)))
    unlinkSync(join(dir, 'artifacts'))
  }
  const original = put(dir, row.path, 'existing')
  assert.throws(restore, /冲突/)
  assert.equal(readFileSync(original, 'utf8'), 'existing')
})

test('#525 产物原名与包内编号分离，尺寸上限和封包前哈希复核仍然生效', async t => {
  const { job, stage, publish } = fixture(t)
  const name = process.platform === 'win32' ? 'app.js' : 'faq?.txt'
  const { id } = await publish({ [name]: 'one' })
  const input = job()
  await exportBundle(input)
  const { manifest, files } = await unseal(join(input.dir, 'backup.wrbackup'), input.password, stage())
  const index = manifest.assets.findIndex(a => a.path === 'artifacts/' + id + '/1/files/' + name)
  assert.ok(index >= 0)
  const row = manifest.assets[index]
  const file = files.get(row)
  assert.equal(file, join(dirname(file), String(manifest.databases.length + index)))
  assert.equal(row.sha256, hash(file))
  const bad = { ...manifest, assets: [{ ...row, bytes: LIMITS.asset + 1 }] }
  assert.throws(() => readManifest(Buffer.from(JSON.stringify(bad))), /limit/)
  writeFileSync(file, 'two')
  await assert.rejects(seal(join(stage(), 'bad.wrbackup'), input.password, manifest, files), /changed/)
  await importBundle(input)
  assert.equal(hash(join(input.dir, 'candidate', row.path)), row.sha256)
})
