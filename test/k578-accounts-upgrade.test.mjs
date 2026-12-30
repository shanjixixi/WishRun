// @tier integration @area ops knowledge
// #578 A database, and a backup, from before there were accounts: everything in it is the administrator's, no row
// changes, and opening it again does nothing more.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hashPassword } from '../src/auth.mjs'
import { BACKUP_DATABASES } from '../src/core/backup.mjs'
import { openCoreDb } from '../src/core/db.mjs'
import { exportBundle, importBundle } from '../src/core/migration/bundle.mjs'
import { projectDatabases, schemaHash } from '../src/core/migration/projection.mjs'
import { prepareCandidate, releaseItem, safetyReport } from '../src/core/migration/safety.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const OWNED = ['projects', 'topics', 'agents', 'documents']
const PASSWORD = 'k578-backup-Pass-01'

/** Puts work of the administrator into a fresh database and, for each name, of another account. */
function fill(dataDir, others = []) {
  const core = openCoreDb({ dataDir })
  createSessionRuntime({ dataDir, adapters: {} }).close()
  const work = (label, accountId = '') => {
    const project = core.createProject({ name: `${label}-project`, mode: 'workspace', repoPath: dataDir, accountId })
    const topic = core.createTopic({ title: `${label}-topic`, projectId: project.id })
    core.createTopic({ title: `${label}-loose`, accountId })
    for (const projectId of [project.id, core.getAdhocProject(accountId).id]) {
      core.createTodo({ title: `${label}-card`, spec: 'x', projectId, topicId: topic.id, kind: 'research' })
    }
    core.saveMemory({ scope: 'global', scopeId: accountId, title: `${label}-habit`, content: `${label} habit`, status: 'approved' })
    core.saveDocument({ title: `${label}-note`, content: 'x', accountId })
  }
  work('admin')
  for (const username of others) work(username, core.accounts.create({ username, passwordHash: 'scrypt$x' }).id)
  core.close()
}

/** Takes away what #578 added, which leaves the schema of the version before. */
function makeOld(file) {
  const db = new DatabaseSync(file)
  db.exec('DROP TABLE accounts')
  for (const table of OWNED) db.exec(`DROP INDEX idx_${table}_account; ALTER TABLE ${table} DROP COLUMN account_id`)
  db.close()
}

function rows(file) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'memories_fts%' AND name <> 'accounts'").all()
    return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all().map(row => ({ ...row }))]))
  } finally { db.close() }
}
const owners = data => [...new Set(OWNED.flatMap(table => data[table].map(row => row.account_id)))]
const unowned = data => Object.fromEntries(Object.entries(data).map(([name, list]) => [name, list.map(({ account_id: _, ...row }) => row)]))

test('#578 an older database keeps every row, belongs to the administrator and is upgraded once', t => {
  const { root } = tempDir(t, 'ic-k578-up-')
  const file = join(root, 'infinite-code.sqlite')
  fill(root)
  makeOld(file)
  const old = rows(file)
  assert.ok(old.projects.length && old.topics.length && !('account_id' in old.projects[0]))

  openCoreDb({ dataDir: root }).close()
  const upgraded = rows(file)
  assert.deepEqual(unowned(upgraded), old, 'the upgrade writes to no row')
  assert.deepEqual(owners(upgraded), [''])
  openCoreDb({ dataDir: root }).close()
  assert.deepEqual(rows(file), upgraded, 'a second start changes nothing')

  // What the administrator is shown is all of it, with and without a second account.
  const core = openCoreDb({ dataDir: root })
  const shown = accountId => [core.listProjects({ accountId }), core.listTopics({ accountId }), core.listMemories({ accountId })].map(list => list.map(row => row.id))
  const all = shown(undefined)
  const lin = core.accounts.create({ username: 'Lin', passwordHash: 'scrypt$x' })
  assert.deepEqual([shown(''), shown(lin.id)], [all, [[], [], []]])
  core.close()
})

test('#578 a backup from before accounts can still be read; one with a changed schema cannot', t => {
  const { root } = tempDir(t, 'ic-k578-old-')
  const registry = createHarnessRegistry()
  const [source, packed] = [join(root, 'source'), join(root, 'packed')]
  fill(source)
  projectDatabases({ dir: packed, files: BACKUP_DATABASES.map(name => join(source, name)), scope: 'full', registry })
  makeOld(join(packed, 'infinite-code.sqlite'))
  const files = BACKUP_DATABASES.map(name => join(packed, name))
  const entries = files.map(path => {
    const db = new DatabaseSync(path)
    const schema = schemaHash(db)
    db.close()
    return { schema }
  })
  const read = name => {
    const dir = join(root, name)
    projectDatabases({ dir, files, entries, scope: 'full', registry })
    return rows(join(dir, 'infinite-code.sqlite'))
  }
  const restored = read('restored')
  assert.deepEqual(owners(restored), [''])
  assert.deepEqual(unowned(restored).topics, rows(files[1]).topics)

  const db = new DatabaseSync(files[1])
  db.exec("ALTER TABLE topics ADD COLUMN surprise TEXT NOT NULL DEFAULT ''")
  entries[1].schema = schemaHash(db)
  db.close()
  assert.throws(() => read('refused'), /version/)
})

test('#578 a full backup brings the accounts along, one without logins gives their work to the administrator', async t => {
  const { root } = tempDir(t, 'ic-k578-bundle-')
  const dataDir = join(root, 'source')
  fill(dataDir, ['Lin'])
  // Lin's own Chief and helper are in use everywhere they can be; Mei never made anything.
  const before = openCoreDb({ dataDir })
  const linId = before.accounts.findByName('Lin').id
  before.accounts.create({ username: 'Mei', passwordHash: 'scrypt$x' })
  const chief = before.getChiefAgentId(linId)
  const project = before.listProjects({ accountId: linId }).find(p => p.name === 'Lin-project')
  const topic = before.listTopics({ accountId: linId }).find(row => row.title === 'Lin-topic')
  const [card] = before.listTodos({ projectId: project.id })
  const sql = before.db
  sql.prepare('UPDATE projects SET owner_agent_id = ?, reviewer_agent_id = ? WHERE id = ?').run(chief, chief, project.id)
  sql.prepare("UPDATE topics SET chief_agent_id = ?, executor_agent_id = ?, session_id = 'gone', active_config_id = 'cfg' WHERE account_id = ?").run(chief, chief, linId)
  before.saveMemory({ scope: 'agent', scopeId: chief, title: 'Lin-role', content: 'role habit', status: 'approved' })
  for (const [i, column] of ['project_id', 'topic_id', 'todo_id'].entries()) {
    before.saveSchedule({ target: 'card', todoId: card.id, note: column, frequency: 'daily', timeOfDay: '09:00' })
    const { id } = sql.prepare('SELECT id FROM schedules WHERE note = ?').get(column)
    sql.prepare("UPDATE schedules SET project_id = '', topic_id = '', todo_id = '' WHERE id = ?").run(id)
    sql.prepare(`UPDATE schedules SET ${column} = ? WHERE id = ?`).run([project.id, topic.id, card.id][i], id)
  }
  // Both teams have a model that ran out of quota. A table row that names an agent of Lin's must go with the agent.
  const [adminChief, linChief] = [before.getChiefAgentId(''), chief]
  for (const agentId of [adminChief, linChief]) {
    before.recordConfigCooldown({ agentId, configId: 'cfg-1', category: 'quota', reason: '429' })
    before.openQuotaPause({ agentId, reason: '429' })
  }
  const limits = core => ['config_cooldowns', 'quota_pauses'].map(table => core.db.prepare(`SELECT agent_id FROM ${table}`).all().map(row => row.agent_id).sort())
  const both = [adminChief, linChief].sort()
  assert.deepEqual(limits(before), [both, both])
  const team = before.listAgents({ accountId: '' }).map(a => a.id)
  before.close()
  const restore = async scope => {
    const dir = join(root, scope)
    mkdirSync(dir)
    await exportBundle({ dataDir, dir, scope, password: PASSWORD })
    await importBundle({ dir, password: PASSWORD })
    return openCoreDb({ dataDir: join(dir, 'candidate') })
  }
  const names = list => list.map(row => row.title || row.name).sort()

  const full = await restore('full')
  const lin = full.accounts.get(linId)
  assert.equal(lin.username, 'Lin')
  assert.ok(lin.secret, 'a new cookie secret; the old one is not in the backup')
  assert.deepEqual(names(full.listTopics({ accountId: lin.id })), ['Lin-loose', 'Lin-topic'])
  assert.deepEqual(names(full.listProjects({ accountId: '' })), ['admin-project'])
  assert.deepEqual(names(full.listMemories({ accountId: lin.id })), ['Lin-habit', 'Lin-role'])
  assert.equal(full.getChiefAgentId(lin.id), chief)
  assert.deepEqual(limits(full), [both, both])
  // Removing the account in a running workbench clears the same rows.
  assert.equal(full.accounts.remove(lin.id), true)
  assert.deepEqual(limits(full), [[adminChief], [adminChief]])
  assert.deepEqual(full.db.prepare('PRAGMA foreign_key_check').all(), [])
  full.close()

  const redacted = await restore('redacted')
  assert.deepEqual(redacted.accounts.list(), [])
  assert.deepEqual(limits(redacted), [[adminChief], [adminChief]])
  assert.deepEqual(redacted.db.prepare('PRAGMA foreign_key_check').all(), [])
  assert.equal(redacted.listTopics({ accountId: '' }).length, 4)
  // One project for loose cards became an ordinary one, without the name of its person; the empty one is gone.
  assert.deepEqual(names(redacted.listProjects({ accountId: '' })).filter(name => !name.endsWith('-project')).length, 1)
  assert.match(redacted.listProjects({ accountId: '' }).map(p => p.name).join(), /临时任务（账号 \d）/)
  const read = query => redacted.db.prepare(query).all()
  assert.deepEqual(read("SELECT system_key FROM projects WHERE system_key IS NOT NULL").map(p => p.system_key), ['adhoc'])
  assert.ok(!JSON.stringify([read('SELECT name, display_name FROM projects WHERE name LIKE \'临时任务%\''), read('SELECT * FROM accounts')]).includes('Lin'))
  // One team, the administrator's, and nothing that points to another.
  assert.deepEqual(redacted.listAgents().map(a => a.id).sort(), [...team].sort())
  assert.equal(redacted.listAgents().filter(a => a.isBuiltin && a.role === 'chief').length, 1)
  assert.deepEqual(read("SELECT owner_agent_id AS o, reviewer_agent_id AS r FROM projects WHERE name = 'Lin-project'").map(p => [p.o, p.r]), [['', '']])
  for (const row of read("SELECT * FROM topics WHERE title LIKE 'Lin-%'")) {
    assert.deepEqual([row.chief_agent_id, row.executor_agent_id, row.session_id, row.active_config_id], [redacted.getSettings().chiefAgentId, '', '', ''])
  }
  assert.deepEqual(read('SELECT enabled FROM schedules').map(row => row.enabled), [0, 0, 0])
  assert.deepEqual(read("SELECT scope, scope_id, archived_at > 0 AS archived FROM memories WHERE title LIKE 'Lin-%'").map(m => [m.scope, m.scope_id, m.archived]), [['global', '', 1], ['global', '', 1]])
  assert.deepEqual(names(redacted.listInjectableMemories({})), ['admin-habit'], 'the other shared memory arrives archived')
  redacted.close()
})

test('#578 an unfinished card of an agent that is gone continues with the owner of its project', async t => {
  const { root } = tempDir(t, 'ic-k578-release-')
  const [dataDir, dir, work, target] = ['source', 'bundle', 'work', 'target'].map(name => join(root, name))
  for (const path of [dir, work, target]) mkdirSync(path)
  const source = openCoreDb({ dataDir })
  createSessionRuntime({ dataDir, adapters: {} }).close()
  const config = { id: 'cfg-1', harness: 'kimi-acp', model: 'local-a', authMode: 'native' }
  const owner = source.saveAgent({ name: 'Owner', role: 'builder', modelConfigs: [config] })
  const lin = source.accounts.create({ username: 'Lin', passwordHash: 'scrypt$x' })
  const helper = source.listAgents({ accountId: lin.id }).find(agent => agent.name === 'Owner')
  const project = source.createProject({ name: 'Shared', mode: 'workspace', repoPath: work, accountId: lin.id, ownerAgentId: owner.id })
  const [held, queued] = ['held', 'queued'].map(title => source.createTodo({ title, spec: 'x', projectId: project.id, kind: 'research', agentId: helper.id }))
  source.enqueueTodoBuild({ todoId: queued.id, projectId: project.id })
  source.close()

  await exportBundle({ dataDir, dir, scope: 'redacted', password: PASSWORD })
  const info = await importBundle({ dir, password: PASSWORD })
  const candidate = join(dir, 'candidate')
  const env = [{ id: config.harness, installed: true, authenticated: true, models: [config.model] }]
  const id = randomUUID()
  prepareCandidate({
    dir: candidate, dataDir: target, info, env, id, input: { paths: [{ from: work, to: work }] },
    auth: { username: 'admin', passwordHash: await hashPassword(PASSWORD), sessionDays: 7 },
  })
  const db = openCoreDb({ dataDir: candidate })
  try {
    const release = (kind, item) => releaseItem(db, { job: id, kind, id: item, confirm: true, verified: true }, env)
    assert.equal(db.getTodo(held.id).agentId, helper.id)
    assert.equal(db.getAgent(helper.id), null)
    assert.throws(() => release('task', held.id), { status: 409 }, 'the owner is not approved on this computer yet')
    release('agent', owner.id)
    for (const todo of [held, queued]) release('task', todo.id)
    release('requeue', safetyReport(db, env).parked.find(item => item.kind === 'todo_queue').id)
    assert.equal(db.getTodo(queued.id).phase, 'queued')
    assert.deepEqual(safetyReport(db, env).tasks, [])
  } finally { db.close() }
})
