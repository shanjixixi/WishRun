// #578 Several people sharing one workbench. A person owns projects, topics, agents, shared memories and loose
// documents; a card, schedule or usage row belongs to whoever owns its project or topic. This keeps the workspaces
// apart on screen and in the Chief's context. It is not a security boundary: a direct link or id still opens the row.
//
// The administrator is the account id '' (its login stays in settings.auth_*). Rows written before accounts existed
// therefore need no backfill, and an older version opens the same file and sees every row.
// In list functions `accountId` undefined means every account: background work, the CLI, a workbench with one person.
import { randomBytes, randomUUID } from 'node:crypto'

export const ACCOUNT_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    username_key TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    secret TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
`
export const ACCOUNT_COLUMNS = Object.freeze(['projects', 'topics', 'agents', 'documents'])

/** Shared (global) memories of an account carry its id in scope_id; the administrator's carry ''. */
export const isAccountId = id => /^acct-[a-z0-9]+$/.test(String(id || ''))
export const usernameKey = name => String(name || '').trim().toLowerCase()

/**
 * What only the administrator may do: change what everybody shares (settings, teams, engines, storage, the login) or
 * read a report about all of it.
 */
const ADMIN_RPCS = new Set([
  'save-settings', 'save-agent', 'delete-agent', 'list-account-agents', 'quick-configure-chief',
  'get-autonomy-settings', 'save-autonomy-settings', 'get-test-gate-status', 'save-test-gate-settings',
  'get-notifications', 'save-notifications', 'test-notification',
  'get-diagnostics', 'get-runtime-pulse', 'confirm-maintenance-stopped', 'get-self-update', 'self-update-action',
  'probe-harness', 'update-harness', 'check-harness-updates',
  'get-storage-stats', 'trim-storage', 'get-retention-status', 'run-retention-cleanup', 'rebuild-memory-index',
  'get-hygiene-status', 'save-hygiene-config', 'run-hygiene-sweep', 'run-topic-auto-archive',
  'list-detected-quota-sources', 'save-quota-provider', 'delete-quota-provider',
  'list-global-skills', 'review-global-skill',
])
const ADMIN_PATHS = ['/api/accounts', '/api/migrations', '/api/remote-access', '/api/notifications', '/api/update-check/refresh']

/** Whether a decoded request path is for the administrator only. */
export function needsAdmin(path) {
  const rpc = /^\/api\/rpc\/([^/]+)$/.exec(path)?.[1]
  if (rpc) return ADMIN_RPCS.has(rpc)
  return path === '/api/sessions' || ADMIN_PATHS.some(p => path === p || path.startsWith(`${p}/`))
}

const owned = (table, id) => `SELECT id FROM ${table} WHERE account_id ${id ? '= ?' : "<> ''"}`

/**
 * SQL that keeps the rows of one account, or null for "every account". `columns` says how a row names its owner: `own`
 * is an account_id column; `project`, `topic`, `todo` and `agent` are ids of rows that have an owner. The
 * administrator gets everything no other account owns, rows whose project or topic is gone included.
 */
export function accountFilter(accountId, { own = '', project = '', topic = '', todo = '', memory = '' } = {}) {
  if (accountId === undefined || accountId === null) return null
  const id = String(accountId)
  const match = id ? '= ?' : "<> ''"
  const links = [
    own && `${own} ${match}`,
    project && `${project} IN (${owned('projects', id)})`,
    topic && `${topic} IN (${owned('topics', id)})`,
    todo && `${todo} IN (SELECT id FROM todos WHERE project_id IN (${owned('projects', id)}))`,
    ...(memory ? [
      `(${memory}scope = 'global' AND ${memory}scope_id ${id ? '= ?' : 'IN (SELECT id FROM accounts)'})`,
      `(${memory}scope = 'project' AND ${memory}scope_id IN (${owned('projects', id)}))`,
      `(${memory}scope = 'agent' AND ${memory}scope_id IN (${owned('agents', id)}))`,
    ] : []),
  ].filter(Boolean)
  return { sql: `${id ? '' : 'NOT '}(${links.join(' OR ')})`, params: id ? links.map(() => id) : [] }
}

/** Adds the filter to a clause list. */
export function onlyAccount(clauses, params, accountId, columns) {
  const filter = accountFilter(accountId, columns)
  if (!filter) return
  clauses.push(filter.sql)
  params.push(...filter.params)
}

const mapAccount = row => row && ({
  id: row.id, username: row.username, passwordHash: row.password_hash, secret: row.secret,
  createdAt: Number(row.created_at || 0), updatedAt: Number(row.updated_at || 0),
})

/**
 * Makes the administrator the owner of everything one account has: when it is removed, and in a backup without logins.
 * The team goes: its agents are copies, and a project or topic that used one falls back to the administrator's.
 * Shared and agent memories arrive archived, or they would enter every prompt of the administrator. The project for
 * loose cards becomes an ordinary one named after `label`, so its card numbers cannot collide; without content it goes.
 * `at` is the time of the change; left out, every row keeps its own.
 */
export function handOver(db, id, { chiefAgentId, label, at = null }) {
  const run = (sql, ...params) => db.prepare(sql).run(...params)
  const team = 'SELECT id FROM agents WHERE account_id = ?'
  const projects = 'SELECT id FROM projects WHERE account_id = ?'
  for (const column of ['owner_agent_id', 'reviewer_agent_id']) run(`UPDATE projects SET ${column} = '' WHERE ${column} IN (${team})`, id)
  run(`UPDATE topics SET chief_agent_id = ?, executor_agent_id = '', session_id = '', active_config_id = '' WHERE account_id = ?`, chiefAgentId, id)
  run(`UPDATE schedules SET enabled = 0 WHERE topic_id IN (SELECT id FROM topics WHERE account_id = ?) OR project_id IN (${projects})
    OR todo_id IN (SELECT id FROM todos WHERE project_id IN (${projects}))`, id, id, id)
  run(`UPDATE memories SET scope = 'global', scope_id = '',
    archived_at = CASE WHEN status = 'pending' OR archived_at > 0 THEN archived_at ELSE COALESCE(?, updated_at) END
    WHERE (scope = 'global' AND scope_id = ?) OR (scope = 'agent' AND scope_id IN (${team}))`, at, id, id)
  const adhoc = db.prepare('SELECT id, name FROM projects WHERE system_key = ?').get(`adhoc:${id}`)
  if (adhoc && ['todos', 'topics', 'documents'].some(t => db.prepare(`SELECT 1 FROM ${t} WHERE project_id = ? LIMIT 1`).get(adhoc.id))) {
    const name = `${adhoc.name}（${label}）`
    run('UPDATE projects SET system_key = NULL, name = ?, display_name = ?, updated_at = COALESCE(?, updated_at) WHERE id = ?', name, name, at, adhoc.id)
  } else if (adhoc) run('DELETE FROM projects WHERE id = ?', adhoc.id)
  // Said outright: a backup is written with foreign keys off, so nothing cascades there, and quota_pauses has no key.
  for (const table of ['config_cooldowns', 'quota_pauses']) run(`DELETE FROM ${table} WHERE agent_id IN (${team})`, id)
  run('DELETE FROM agents WHERE account_id = ?', id)
  for (const table of ACCOUNT_COLUMNS) run(`UPDATE ${table} SET account_id = '' WHERE account_id = ?`, id)
}

export function createAccountStore(db, { atomic, now = Date.now, addAdhocProject, forgetAdhocProject, chiefAgentId } = {}) {
  const list = () => db.prepare('SELECT * FROM accounts ORDER BY created_at, id').all().map(mapAccount)
  const get = id => mapAccount(db.prepare('SELECT * FROM accounts WHERE id = ?').get(String(id || ''))) || null
  const findByName = name => mapAccount(db.prepare('SELECT * FROM accounts WHERE username_key = ?').get(usernameKey(name))) || null
  const any = () => Boolean(db.prepare('SELECT 1 FROM accounts LIMIT 1').get())

  /** The account that owns the first of these rows that still exists; '' when none says otherwise. */
  function ownerOf({ projectId = '', topicId = '', todoId = '', agentId = '' } = {}) {
    if (!any()) return ''
    const read = (sql, id) => (id ? db.prepare(sql).get(String(id))?.account_id : undefined)
    return read('SELECT account_id FROM projects WHERE id = ?', projectId)
      ?? read('SELECT p.account_id FROM todos t JOIN projects p ON p.id = t.project_id WHERE t.id = ?', todoId)
      ?? read('SELECT account_id FROM topics WHERE id = ?', topicId)
      ?? read('SELECT account_id FROM agents WHERE id = ?', agentId)
      ?? ''
  }

  /** The account an event is about; undefined for one that names no work or agent, which is everybody's business. */
  function ofEvent(data) {
    if (!data || !any()) return undefined
    if (data.accountId !== undefined) return data.accountId
    const parts = [data, data.todo, data.topic, data.card, data.schedule]
    const pick = key => parts.map(part => part?.[key]).find(Boolean)
    const ids = {
      projectId: pick('projectId'), todoId: pick('todoId') || data.todo?.id,
      topicId: pick('topicId') || data.topic?.id, agentId: pick('agentId'),
    }
    return Object.values(ids).some(Boolean) ? ownerOf(ids) : undefined
  }

  /** A new account starts with a copy of the administrator's team, so it can work at once and be tuned separately. */
  function create({ username, passwordHash }) {
    return atomic('create_account', () => {
      const id = `acct-${randomUUID().replaceAll('-', '').slice(0, 10)}`
      const t = now()
      db.prepare('INSERT INTO accounts (id, username, username_key, password_hash, secret, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
        .run(id, username, usernameKey(username), passwordHash, randomBytes(32).toString('base64url'), t, t)
      const columns = db.prepare('PRAGMA table_info(agents)').all().map(c => c.name)
      const insert = db.prepare(`INSERT INTO agents (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
      for (const agent of db.prepare("SELECT * FROM agents WHERE account_id = '' ORDER BY is_builtin DESC, created_at, rowid").all()) {
        const copy = { ...agent, id: `agent-${randomUUID().slice(0, 8)}`, account_id: id, updated_at: t }
        insert.run(...columns.map(c => copy[c]))
      }
      addAdhocProject(id)
      return get(id)
    })
  }

  function update(id, { username, passwordHash, rotate = false } = {}) {
    const cur = get(id)
    if (!cur) return null
    const name = username ?? cur.username
    db.prepare('UPDATE accounts SET username = ?, username_key = ?, password_hash = ?, secret = ?, updated_at = ? WHERE id = ?')
      .run(name, usernameKey(name), passwordHash ?? cur.passwordHash,
        rotate || passwordHash !== undefined ? randomBytes(32).toString('base64url') : cur.secret, now(), cur.id)
    return get(id)
  }

  /** What an account owns. `active` cards run or wait for a slot; `busy` topics have a turn or a message in line. */
  function usage(id) {
    const count = (sql, ...args) => Number(db.prepare(sql).get(...args).n)
    const mine = 'project_id IN (SELECT id FROM projects WHERE account_id = ?)'
    return {
      projects: count('SELECT COUNT(*) AS n FROM projects WHERE account_id = ? AND system_key IS NULL', id),
      topics: count('SELECT COUNT(*) AS n FROM topics WHERE account_id = ?', id),
      cards: count(`SELECT COUNT(*) AS n FROM todos WHERE ${mine}`, id),
      agents: count('SELECT COUNT(*) AS n FROM agents WHERE account_id = ?', id),
      active: count(`SELECT COUNT(*) AS n FROM todos WHERE ${mine} AND phase IN ('queued','building','reviewing','merging')`, id),
      busy: count('SELECT COUNT(*) AS n FROM topics WHERE account_id = ? AND (running = 1 OR id IN (SELECT topic_id FROM topic_queue))', id),
    }
  }

  /** Removes the login and hands everything else to the administrator, so no work is lost with it. */
  function remove(id) {
    const account = get(id)
    if (!account) return false
    return atomic('remove_account', () => {
      handOver(db, id, { chiefAgentId: chiefAgentId(), label: account.username, at: now() })
      forgetAdhocProject(id)
      db.prepare('DELETE FROM accounts WHERE id = ?').run(id)
      return true
    })
  }

  return { any, list, get, findByName, ownerOf, ofEvent, create, update, usage, remove }
}
