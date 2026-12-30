// @tier integration @area ops knowledge files
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { storeAttachment } from '../src/attachments.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { sweepOrphanWorktrees } from '../src/core/hygiene.mjs'
import { registerTemp } from '../src/shared/temp-registry.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const DAY = 86400000
const now = Date.now()
const old = now - 40 * DAY
function age(path, at = old) { utimesSync(path, new Date(at), new Date(at)) }
function file(path, text = 'abc') {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  age(path)
  return path
}
function fixture(t) {
  const { root, defer } = tempDir(t, 'ic-k537-core-')
  const dataDir = join(root, 'data')
  const workspaceDir = join(root, 'workspace')
  const logDir = join(root, 'logs')
  mkdirSync(workspaceDir)
  const open = () => createCoreEngine({
    dataDir, workspaceDir, logDir, logRotateBytes: 4, log: {}, clock: () => now,
    startupRecovery: false, drainOnStartup: false,
    hygiene: { managedHome: root, backupDirs: [join(root, 'backups')] },
  })
  let core = open()
  core.db.updateSettings({ retentionDays: 30 })
  defer(() => core.dispose())
  return {
    root, dataDir, workspaceDir, logDir, db: core.db, core,
    status: (preview = false) => core.dispatchRpc('get-retention-status', { preview }),
    restart: async () => { await core.dispose(); core = open(); return core },
  }
}

test('#537 daily snapshot survives restart, manual sweeps and a busy poll, due exactly 24h later', async t => {
  const { db, core, status, restart, logDir, dataDir, root } = fixture(t)
  assert.equal((await status()).dailyMaintenance, null)
  const task = db.createTodo({ title: 'Done', projectId: db.createProject({ name: 'Demo' }).id, phase: 'done' })
  db.db.prepare('UPDATE todos SET updated_at=? WHERE id=?').run(old, task.id)
  const topic = db.createTopic({ title: 'Idle' })
  db.db.prepare('UPDATE topics SET last_message_at=?, created_at=? WHERE id=?').run(old, old, topic.id)
  db.saveDocument({ title: 'New', content: 'Keep' })
  for (let i = 0; i < 25; i++) file(join(logDir, i + '.jsonl.1'))
  const live = file(join(logDir, 'writer.jsonl'), 'x')
  const wt = join(dataDir, 'worktrees', 'empty')
  mkdirSync(wt, { recursive: true })
  age(wt)
  const release = file(join(root, 'releases', 'build', 'app.js'))
  for (let i = 1; i <= 4; i++) age(file(join(root, 'backups', 'trim-' + i + '.jsonl')), old + i * 1000)
  const preview = status(true)
  assert.equal((await core.orchestrator.tickMaintenance(now)).reason, 'hygiene-in-flight')
  assert.equal(db.getTodo(task.id).archived, false)
  assert.equal(db.getTopic(topic.id).archived, false)
  const plan = (await preview).preview
  assert.deepEqual([plan.logs.removed, plan.logs.bytes, plan.backups.bytesWouldFree, plan.worktrees.wouldRemoveCount], [25, 75, 3, 1])
  assert.equal(plan.usage.backups.bytes, 12)
  assert.equal(plan.usage.logs.bytes, 76)
  assert.equal(db.getKv('hygiene.last', null), null)
  assert.equal(db.getKv('maintenance.daily', null), null)
  const pass = core.orchestrator.tickMaintenance(now)
  assert.equal((await core.orchestrator.tickMaintenance(now)).ran, false)
  assert.equal((await pass).ran, true)
  const { dailyMaintenance: daily, lastDailyRetention } = await status()
  assert.deepEqual([daily.status, daily.at, daily.nextAt, daily.topicArchive.archived, daily.retention.archivedTodos], ['ok', now, now + DAY, 1, 1])
  assert.deepEqual([lastDailyRetention.cutoff, lastDailyRetention.documentsDeleted, lastDailyRetention.documentsSkipped], [now - 30 * DAY, 0, 0])
  assert.deepEqual([daily.logs.removed, daily.logs.bytes, daily.hygiene.totals.bytesFreed, daily.kernelRetention.skipped], [25, 75, 78, true])
  assert.equal(daily.hygiene.usage.backups.bytes, 9)
  assert.equal(daily.hygiene.usage.releases.bytes, 3)
  assert.ok(daily.hygiene.usage.databases.bytes > 0)
  assert.deepEqual(readdirSync(join(root, 'backups')).sort(), ['trim-2.jsonl', 'trim-3.jsonl', 'trim-4.jsonl'])
  assert.ok(!existsSync(wt) && existsSync(live) && existsSync(release))
  assert.doesNotMatch(JSON.stringify(daily), /\.jsonl|trim-|writer|Idle/)
  await core.dispatchRpc('run-hygiene-sweep', { dryRun: true })
  await core.dispatchRpc('run-retention-cleanup', { retentionDays: 45 })
  const next = await restart()
  assert.deepEqual((await status()).dailyMaintenance, daily)
  assert.equal((await next.orchestrator.tickMaintenance(now + DAY - 1)).ran, false)
  assert.equal((await next.orchestrator.tickMaintenance(now + DAY)).ran, true)
  assert.equal((await status()).dailyMaintenance.nextAt, now + 2 * DAY)
})

test('#537 workspace only reclaims registered, old, inactive scratch, including archived tasks, in capped passes', async t => {
  const { db, core, workspaceDir: ws, status, root } = fixture(t)
  const tmp = join(ws, 'tmp')
  const evidence = join(ws, 'evidence')
  function scratch(parent, name, props = {}) {
    const path = join(parent, 'ic-' + name + '-AbC123')
    file(join(path, 'output'))
    age(path)
    assert.ok(registerTemp({ path, kind: 'script-temp', now: old, pid: 2147483647, ...props }))
    return path
  }
  const adhoc = db.getAdhocProject()
  const task = archived => {
    const row = db.createTodo({ title: 'Archive', projectId: adhoc.id, phase: 'done' })
    db.db.prepare('UPDATE todos SET archived=?, updated_at=? WHERE id=?').run(Number(archived), old, row.id)
    return row
  }
  const done = task(true)
  const pending = task(false)
  const removed = [
    scratch(tmp, 'old'), scratch(join(evidence, 'tmp'), 'temp'),
    scratch(join(done.deliverable.workspaceDir, 'tmp'), 'archived', { todoId: done.id }),
  ]
  const keep = [
    file(join(evidence, 'k1', 'after.png')), file(join(done.deliverable.workspaceDir, 'result.pdf')),
    file(join(tmp, 'ic-private-AbC123', 'personal')), scratch(tmp, 'holder', { pid: process.pid }),
    scratch(tmp, 'new', { now: now - DAY }), scratch(tmp, 'protected', { todoId: pending.id }),
    scratch(join(pending.deliverable.workspaceDir, 'tmp'), 'pending'), scratch(join(ws, 'adhoc', 'tp-1', 'tmp'), 'topic'),
    scratch(join(root, 'other', 'tmp'), 'foreign'),
  ]
  const repo = scratch(tmp, 'repo')
  db.createProject({ name: 'Keep', repoPath: repo })
  const nested = scratch(tmp, 'nested')
  age(file(join(nested, 'output')), now)
  const hidden = scratch(tmp, 'git')
  file(join(hidden, '.git', 'HEAD'))
  age(join(hidden, '.git'))
  age(hidden)
  const linked = scratch(tmp, 'link')
  symlinkSync(keep[0], join(linked, 'alias'))
  age(linked)
  keep.push(repo, nested, hidden, linked)
  const dry = (await status(true)).preview
  assert.equal(dry.workspace.wouldRemoveCount, 3)
  assert.equal(dry.workspace.bytesWouldFree, 9)
  assert.ok(dry.usage.adhoc.bytes > 0 && dry.usage.evidence.bytes > 0 && dry.usage.tmp.bytes > 0)
  for (const p of [...keep, ...removed]) assert.ok(existsSync(p))
  const sweep = () => core.dispatchRpc('run-hygiene-sweep', { dryRun: false })
  const actual = (await sweep()).workspace
  assert.deepEqual([actual.removedCount, actual.bytesFreed], [3, 9])
  assert.ok(actual.skippedReasons['unconfirmed-name'] && actual.skippedReasons['card-active'] && actual.skippedReasons['active-pid'])
  for (const p of removed) assert.equal(existsSync(p), false)
  for (let i = 0; i < 23; i++) scratch(tmp, 'batch' + i)
  const capped = (await sweep()).workspace
  assert.equal(capped.removedCount, 20)
  assert.ok(capped.skippedReasons['batch-limit'] >= 3)
  assert.equal((await sweep()).workspace.removedCount, 3)
  assert.equal((await sweep()).workspace.removedCount, 0)
  for (const p of keep) assert.ok(existsSync(p))
})

test('#537 orphan worktree with a clean unmerged commit stays even without a referencing task', async t => {
  const { root } = tempDir(t, 'ic-k537-git-')
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  const commit = cwd => git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'test')
  const repo = join(root, 'repo')
  const trees = join(root, 'trees')
  const wt = join(trees, 'work')
  git(root, 'init', '-b', 'main', repo)
  commit(repo)
  git(repo, 'worktree', 'add', '-b', 'task', wt)
  commit(wt)
  for (const name of readdirSync(wt)) age(join(wt, name))
  age(wt)
  for (const dryRun of [true, false]) {
    const res = await sweepOrphanWorktrees({ root: trees, dryRun, now })
    assert.equal(res.skipped[0].reason, 'unmerged')
    assert.ok(existsSync(wt))
  }
  git(repo, 'merge', '--ff-only', 'task')
  assert.equal((await sweepOrphanWorktrees({ root: trees, now })).removed.length, 1)
  assert.equal(existsSync(wt), false)
})

test('#537 attachment preview and actual bytes agree, references stay and failures/legacy data never look like zero', async t => {
  const { db, core, dataDir, status } = fixture(t)
  const upload = text => storeAttachment({ db, dataDir, buffer: Buffer.from(text), originalName: 'file.txt' }).attachment
  const keep = upload('protected')
  const gone = upload('sample')
  const orphan = file(join(dirname(gone.localPath), 'att-0123456789ab.txt'), '123')
  db.saveDocument({ title: 'Current', content: keep.id })
  db.db.prepare('UPDATE attachments SET created_at=?').run(old)
  assert.equal((await status(true)).preview.retention.attachmentsBytesFreed, 9)
  assert.ok(existsSync(gone.localPath) && existsSync(orphan))
  const result = await core.dispatchRpc('run-retention-cleanup', { retentionDays: 30, now })
  assert.deepEqual([result.attachmentsDeleted, result.orphanAttachmentFilesRemoved, result.attachmentsBytesFreed], [1, 1, 9])
  assert.deepEqual(result.attachmentsSkippedReasons, { referenced: 1 })
  assert.ok(existsSync(keep.localPath) && !existsSync(gone.localPath) && !existsSync(orphan))
  // Removing the last row makes the orphan scan unsafe. Its estimate must not promise those bytes either.
  db.db.exec('DELETE FROM documents')
  file(orphan, '123')
  const estimate = (await status(true)).preview.retention
  assert.equal(estimate.orphanScanSkipped, true)
  assert.equal(estimate.attachmentsBytesFreed, 9)
  const last = db.runRetentionCleanup({ now, retentionDays: 30 })
  assert.equal(last.attachmentsBytesFreed, estimate.attachmentsBytesFreed)
  assert.equal(last.orphanScanSkipped, true)
  assert.ok(existsSync(orphan) && !existsSync(keep.localPath))
  db.setKv('maintenance.daily', { at: now, retention: { documentsDeleted: 0 } })
  const legacy = (await status()).dailyMaintenance
  assert.equal(legacy.status, 'partial')
  assert.equal(legacy.retention.tokensDeleted, null)
  db.setKv('maintenance.daily', { at: now, retention: { error: 'private details' }, kernelRetention: { errors: { outboxDeleted: 'secret path' } } })
  const failed = (await status()).dailyMaintenance
  assert.equal(failed.status, 'error')
  assert.ok(failed.retention.error && failed.kernelRetention.error)
  assert.doesNotMatch(JSON.stringify(failed), /private details|secret path/)
})

test('#537 limits bound document and backup removal, retain recent files and skip linked log roots', async t => {
  const { core, db, root, logDir, status } = fixture(t)
  for (let i = 0; i < 202; i++) db.saveDocument({ title: 'Report ' + i, kind: 'report', content: 'Old report' })
  db.db.prepare('UPDATE documents SET updated_at=?').run(old)
  const recent = file(join(root, 'backups', 'trim-999.jsonl'))
  age(recent, now)
  for (let i = 1; i <= 55; i++) age(file(join(root, 'backups', 'trim-' + i + '.jsonl')), old + i * 1000)
  const outside = file(join(root, 'outside', 'live.jsonl.1'))
  symlinkSync(dirname(outside), logDir, 'dir')
  const preview = (await status(true)).preview
  assert.equal(preview.backups.wouldRemoveCount, 50)
  assert.equal(preview.backups.skippedReasons['batch-limit'], 3)
  assert.equal(db.countDocuments(), 202)
  const pass = await core.orchestrator.tickMaintenance(now)
  assert.equal(pass.hygiene.backups.removedCount, 50)
  assert.equal(pass.retention.documentsDeleted, 200)
  assert.deepEqual(pass.retention.documentsSkippedReasons, { batch_limit: 2 })
  assert.equal(db.countDocuments(), 2)
  const { dailyMaintenance: daily } = await status()
  assert.equal(daily.status, 'error')
  assert.equal(daily.logs.error, true)
  assert.ok(existsSync(outside) && existsSync(recent))
  assert.equal((await core.orchestrator.tickMaintenance(now + DAY)).retention.documentsDeleted, 2)
  assert.equal(readdirSync(join(root, 'backups')).length, 3)
})

test('#537 an attachment root or month redirected to another directory is never a deletion target', t => {
  const { db, dataDir, root } = fixture(t)
  const target = file(join(root, 'other', 'item.txt'))
  const month = join(dataDir, 'attachments', '2026-01')
  mkdirSync(dirname(month), { recursive: true })
  symlinkSync(dirname(target), month, 'dir')
  db.createAttachment({ id: 'att-abcdef012345', relPath: '2026-01/item.txt', size: 3, mime: 'text/plain', originalName: 'item.txt' })
  db.db.prepare('UPDATE attachments SET created_at=?').run(old)
  assert.equal(db.previewAttachmentCleanup(now).attachmentsBytesFreed, 0)
  const result = db.runRetentionCleanup({ now })
  assert.deepEqual(result.attachmentsSkippedReasons, { unsafe: 1 })
  assert.equal(db.countAttachments(), 1)
  assert.ok(existsSync(target))
})
