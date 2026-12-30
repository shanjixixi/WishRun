// @tier integration @area server knowledge
// #578 Several people on one workbench: everybody signs in with an own name and password and sees only their own
// projects, topics, cards, memories, documents and team. The administrator adds and removes the others.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { AUTH_COOKIE_NAME, setPasswordInDb, signSessionToken } from '../src/auth.mjs'
import { needsAdmin } from '../src/core/accounts.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { createTestAdmission } from '../src/core/test-admission.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { createRuntimeEventForwarder } from './helpers/runtime-event-forwarder.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const PASSWORD = 'k578-admin-Pass-01'
const LIN_PASSWORD = 'k578-lin-Pass-02'
const quiet = { info() {}, warn() {}, error() {} }

/** One browser: keeps its cookie and speaks JSON. */
function browser(port) {
  let cookie = ''
  const send = (method, path, body) => new Promise((ok, fail) => {
    const headers = { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}`, ...(cookie ? { cookie } : {}) }
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, res => {
      const chunks = []
      res.on('data', chunk => chunks.push(chunk))
      res.on('end', () => {
        for (const line of [].concat(res.headers['set-cookie'] || [])) {
          if (line.startsWith(`${AUTH_COOKIE_NAME}=`)) cookie = line.split(';')[0]
        }
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        ok({ status: res.statusCode, json })
      })
    })
    req.on('error', fail)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
  return {
    send,
    signIn: (username, password) => send('POST', '/api/login', { username, password }),
    async rpc(name, input = {}) {
      const res = await send('POST', `/api/rpc/${name}`, { input })
      assert.equal(res.status, 200, `${name}: ${JSON.stringify(res.json)}`)
      return res.json.result
    },
    status: async (name, input = {}) => (await send('POST', `/api/rpc/${name}`, { input })).status,
    get cookie() { return cookie },
    set cookie(value) { cookie = value },
    /** Opens the event stream; `events` fills up, `closed` turns true when the server ends it. */
    async listen(t) {
      const stream = { events: [], closed: false }
      await new Promise((ok, fail) => {
        const req = httpRequest({ host: '127.0.0.1', port, path: '/api/messages', headers: { cookie } }, res => {
          let rest = ''
          res.on('data', chunk => {
            const frames = (rest + chunk).split('\n\n')
            rest = frames.pop()
            for (const frame of frames) if (frame.startsWith('data: ')) stream.events.push(JSON.parse(frame.slice(6)))
          })
          res.on('close', () => { stream.closed = true })
          res.on('error', () => {})
          ok()
        })
        req.on('error', err => { if (stream.closed) return; fail(err) })
        req.end()
        t.after(() => req.destroy())
      })
      return stream
    },
  }
}

/** `reply(text)` makes this a workbench with an engine that answers every prompt with it. */
async function start(t, { reply } = {}) {
  const { root, defer } = tempDir(t, 'ic-k578-')
  let server, core, runtime
  const prompts = []
  if (reply) {
    const events = createRuntimeEventForwarder(() => core)
    runtime = createSessionRuntime({
      dataDir: root, log: {}, emitPluginEvent: events.emit,
      adapter: {
        onUpdate(fn) { this.update = fn },
        async createSession() {},
        async prompt(sessionId, text) {
          prompts.push(text)
          this.update({ sessionId, type: 'text.delta', text: reply(text) })
          return { stopReason: 'end_turn' }
        },
      },
    })
    defer(() => runtime.close())
    defer(() => events.drain())
  }
  // The test gate's settings are shared by every kernel of the user: keep the real ones out of this.
  const testAdmission = createTestAdmission({ env: {}, dir: join(root, 'gate') })
  core = createCoreEngine({ dataDir: root, workspaceDir: root, runtime, testAdmission, log: quiet, emitEvent: (type, data) => server?.broadcast({ type, data }) })
  server = createStandaloneServer({ core, log: quiet })
  const { port } = await server.listen(0)
  defer(() => core.dispose?.())
  defer(() => server.close())
  return { core, port, db: core.db, broadcast: server.broadcast, prompts }
}

/** The administrator with some work in place, a second person, and a browser for each. */
async function twoPeople(t, options) {
  const env = await start(t, options)
  await setPasswordInDb(env.db, { username: 'wu', password: PASSWORD, enable: true })
  const admin = browser(env.port)
  assert.equal((await admin.signIn('wu', PASSWORD)).status, 200)
  const own = await work(admin, 'admin')
  const added = await admin.send('POST', '/api/accounts', { username: 'Lin', password: LIN_PASSWORD })
  assert.equal(added.status, 200, JSON.stringify(added.json))
  const lin = browser(env.port)
  assert.equal((await lin.signIn('Lin', LIN_PASSWORD)).status, 200)
  return { ...env, admin, lin, own, linId: added.json.account.id }
}

/** One of everything a person can own, made through the page's own requests. */
async function work(who, label) {
  const { project } = await who.rpc('add-project', { name: `${label}-project` })
  const { topic } = await who.rpc('create-topic', { title: `${label}-topic`, projectId: project.id })
  const { topic: loose } = await who.rpc('create-topic', { title: `${label}-loose` })
  const { todo } = await who.rpc('create-todo', { title: `${label}-card`, spec: 'zebra', projectId: project.id, topicId: topic.id, kind: 'research' })
  const { document } = await who.rpc('save-document', { title: `${label}-doc`, content: 'zebra', projectId: project.id })
  const { document: note } = await who.rpc('save-document', { title: `${label}-note`, content: 'zebra' })
  await who.rpc('save-memory', { scope: 'global', title: `${label}-global`, content: `zebra ${label} shared habit` })
  await who.rpc('save-memory', { scope: 'project', scopeId: project.id, title: `${label}-local`, content: `zebra ${label} project habit` })
  const { schedule } = await who.rpc('save-schedule', { target: 'topic', topicId: topic.id, note: `${label}-schedule`, frequency: 'daily', timeOfDay: '09:00' })
  return { project, topic, loose, todo, document, note, schedule }
}

/** Everything the page can show, as one string per place. */
async function everythingShown(who) {
  const state = await who.rpc('get-state')
  const names = rows => rows.map(row => row.title || row.name || row.note).sort()
  return {
    projects: names(state.projects),
    topics: names(state.topics),
    cards: names(state.todos),
    schedules: names(state.schedules),
    counts: Object.values(state.todoCounts.projects ?? state.todoCounts).length,
    documents: names((await who.rpc('list-documents', { limit: 100 })).documents),
    memories: names((await who.rpc('list-memories')).memories),
    history: names((await who.rpc('list-todos-page', { limit: 50 })).todos),
    found: JSON.stringify(await who.rpc('search-workspace', { query: 'zebra', limit: 50 })),
  }
}

test('#578 each person sees only their own work, and what they make is theirs', async t => {
  const { admin, lin, own, db, linId } = await twoPeople(t)
  const adminBefore = await everythingShown(admin)
  const empty = await everythingShown(lin)
  for (const [place, shown] of Object.entries(empty)) {
    assert.doesNotMatch(JSON.stringify(shown), /admin-/, `${place} of a new person shows the administrator's work`)
  }
  assert.deepEqual([empty.topics, empty.cards, empty.documents, empty.memories, empty.schedules], [[], [], [], [], []])

  const theirs = await work(lin, 'lin')
  const shown = await everythingShown(lin)
  assert.deepEqual(shown.topics, ['lin-loose', 'lin-topic'])
  assert.deepEqual(shown.cards, ['lin-card'])
  assert.deepEqual(shown.documents, ['lin-doc', 'lin-note'])
  assert.deepEqual(shown.memories, ['lin-global', 'lin-local'])
  assert.deepEqual(shown.schedules, ['lin-schedule'])
  assert.match(shown.found, /lin-card/)
  assert.doesNotMatch(JSON.stringify(shown), /admin-/)
  assert.deepEqual(await everythingShown(admin), adminBefore, "nothing of Lin's reaches the administrator")

  // The rows themselves say whose they are; the rows from before the second person stay unmarked.
  for (const [row, id] of [[db.getProject(theirs.project.id), linId], [db.getTopic(theirs.loose.id), linId], [db.getProject(own.project.id), ''], [db.getTopic(own.loose.id), '']]) {
    assert.equal(row.accountId, id)
  }
  // A page that still names the topic the last person had open gets its own workspace, without that topic.
  const res = await lin.send('POST', '/api/rpc/get-state', { input: {}, view: { activeTopicId: own.topic.id, projectId: own.project.id, accountId: '' } })
  assert.doesNotMatch(JSON.stringify(res.json), /admin-/)
  assert.equal(res.json.result.accountId, linId)
})

test('#578 a team belongs to one person; only the administrator changes teams and settings', async t => {
  const { admin, lin, db, linId } = await twoPeople(t)
  const adminState = await admin.rpc('get-state')
  const linState = await lin.rpc('get-state')
  assert.equal(linState.agents.length, adminState.agents.length, 'a copy of the team to start with')
  const ids = new Set(adminState.agents.map(agent => agent.id))
  assert.ok(linState.agents.every(agent => !ids.has(agent.id)))
  assert.ok(linState.agents.some(agent => agent.id === linState.settings.chiefAgentId), "the Chief is one of Lin's own")

  // The administrator tunes Lin's team without touching the own one.
  const { agents } = await admin.rpc('list-account-agents', { accountId: linId })
  assert.deepEqual(agents.map(a => a.id).sort(), linState.agents.map(a => a.id).sort())
  await admin.rpc('save-agent', { id: agents[0].id, name: 'Lin helper', accountId: linId })
  await admin.rpc('save-agent', { name: 'Lin extra', role: 'worker', harness: agents[0].harness, accountId: linId })
  const names = async who => (await who.rpc('get-state')).agents.map(a => a.name)
  assert.ok((await names(lin)).includes('Lin helper') && (await names(lin)).includes('Lin extra'))
  assert.ok(!(await names(admin)).some(name => name.startsWith('Lin ')))

  // Lin's Chief picks from Lin's team only.
  assert.deepEqual(db.listAgents({ accountId: linId }).filter(a => ids.has(a.id)), [])

  for (const name of ['save-settings', 'save-agent', 'delete-agent', 'save-notifications', 'get-notifications', 'get-diagnostics', 'list-account-agents', 'save-quota-provider']) {
    const res = await lin.send('POST', `/api/rpc/${name}`, { input: { id: agents[0].id } })
    assert.deepEqual([res.status, res.json.code], [403, 'ACCOUNT_ADMIN_ONLY'], name)
  }
  for (const [method, path] of [['GET', '/api/accounts'], ['POST', '/api/accounts'], ['DELETE', `/api/accounts/${linId}`], ['GET', '/api/notifications'], ['GET', '/api/remote-access'], ['POST', '/api/migrations/status'], ['GET', '/api/sessions'], ['POST', '/%61pi/rpc/save-settings']]) {
    assert.equal((await lin.send(method, path, method === 'POST' ? {} : undefined)).status, 403, path)
  }
  assert.ok(!needsAdmin('/api/rpc/get-state') && !needsAdmin('/api/login') && !needsAdmin('/api/accountsx'))
  // The administrator's charter does not appear on Lin's page.
  await admin.rpc('save-settings', { charter: 'admin-charter' })
  assert.equal((await lin.rpc('get-state')).settings.charter, '')
  assert.equal((await admin.rpc('get-state')).settings.charter, 'admin-charter')
  // Settings that refuse unknown keys can still be saved with several people.
  assert.equal((await admin.rpc('save-test-gate-settings', { cpuHighPercent: 84 })).testGate.settings.cpuHighPercent, 84)
})

test('#578 events and outside notifications stay with the person they are about', async t => {
  const { admin, lin, own, core, db, linId, broadcast } = await twoPeople(t)
  const theirs = await work(lin, 'lin')
  const [toAdmin, toLin] = [await admin.listen(t), await lin.listen(t)]
  const seen = stream => stream.events.filter(e => e.type.startsWith('core.test.')).map(e => e.type.slice(10))
  const send = (name, data) => broadcast({ type: `core.test.${name}`, data })
  send('a-project', { projectId: own.project.id })
  send('a-card', { todo: { id: own.todo.id, projectId: own.project.id } })
  send('l-card', { todoId: theirs.todo.id })
  send('l-topic', { topicId: theirs.loose.id })
  send('l-deck', { card: { id: 'card-1', todoId: theirs.todo.id } })
  send('l-schedule', { schedule: theirs.schedule })
  send('l-agent', { agentId: db.getChiefAgentId(linId) })
  send('l-gone', { projectId: 'proj-gone', accountId: linId })
  send('all', { updateCheckEnabled: true })
  await waitUntil(() => seen(toAdmin).includes('all') && seen(toLin).includes('all'), { label: 'the event for everybody' })
  assert.deepEqual(seen(toAdmin), ['a-project', 'a-card', 'all'])
  assert.deepEqual(seen(toLin), ['l-card', 'l-topic', 'l-deck', 'l-schedule', 'l-agent', 'l-gone', 'all'])

  // Deleting something still tells its owner, although the row is gone by then.
  await lin.rpc('todo-action', { action: 'delete', todoId: theirs.todo.id })
  await lin.rpc('delete-project', { id: theirs.project.id })
  const types = stream => stream.events.map(e => e.type)
  await waitUntil(() => types(toLin).includes('core.project.deleted'), { label: 'the deletion' })
  assert.ok(types(toLin).includes('core.todo.deleted'))
  assert.ok(!types(toAdmin).some(type => type.endsWith('.deleted')))

  // The outside channels hear about the administrator's work only.
  const sent = []
  const channel = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => { sent.push(body); res.end('{"code":0}') })
  })
  await new Promise(ok => channel.listen(0, '127.0.0.1', ok))
  t.after(() => channel.close())
  await admin.rpc('save-notifications', {
    events: { ask_user: true }, minIntervalSec: 0, feishu: { enabled: true, url: `http://127.0.0.1:${channel.address().port}/` },
  })
  core.orchestrator.emit('core.topic.waiting', { topic: db.getTopic(theirs.loose.id) })
  core.orchestrator.emit('core.topic.waiting', { topic: db.getTopic(own.loose.id) })
  await waitUntil(() => sent.length > 0, { label: 'the outside notification' })
  assert.deepEqual(sent.map(body => /(admin|lin)-loose/.exec(body)?.[0]), ['admin-loose'])
  assert.deepEqual(db.db.prepare('SELECT subject FROM notification_deliveries').all().map(row => row.subject), [own.loose.id])
})

test('#578 sign-ins do not mix: parallel logins, forged cookies, password changes and sign-out', async t => {
  const { admin, lin, port, db, linId } = await twoPeople(t)
  // Twelve browsers at once, alternating people (the server runs at most eight password checks at a time).
  const people = []
  for (let round = 0; round < 2; round++) {
    people.push(...await Promise.all(Array.from({ length: 6 }, async (_, i) => {
      const isLin = i % 2 === 0
      const who = browser(port)
      assert.equal((await who.signIn(isLin ? 'Lin' : 'wu', isLin ? LIN_PASSWORD : PASSWORD)).status, 200)
      return [who, isLin]
    })))
  }
  await Promise.all(people.map(async ([who, isLin]) => {
    const { json } = await who.send('GET', '/api/auth/state')
    assert.deepEqual([json.username, json.accountId], isLin ? ['Lin', linId] : ['wu', undefined])
    assert.equal((await who.rpc('get-state')).accountId, isLin ? linId : '')
  }))

  // One person's password does not open the other's workspace; a name is matched exactly.
  const stranger = browser(port)
  for (const [name, password] of [['wu', LIN_PASSWORD], ['Lin', PASSWORD], ['nobody', PASSWORD]]) {
    const res = await stranger.signIn(name, password)
    assert.deepEqual([res.status, res.json.code], [401, 'AUTH_INVALID_CREDENTIALS'])
  }
  // A cookie is good for the person whose secret signed it and nobody else.
  const exp = Date.now() + 864e5
  const [adminSecret, linSecret] = [db.getAuthConfig().secret, db.accounts.get(linId).secret]
  for (const token of [
    signSessionToken({ u: 'wu', exp }, linSecret), signSessionToken({ u: 'Lin', exp, a: linId }, adminSecret),
    signSessionToken({ u: 'wu', exp, a: 'acct-none' }, adminSecret), signSessionToken({ u: 'Lin', exp }, adminSecret),
  ]) {
    stranger.cookie = `${AUTH_COOKIE_NAME}=${token}`
    assert.equal(await stranger.status('get-state'), 401)
  }

  // Lin picks a new password: Lin's other browsers are signed out, this one and the administrator are not.
  const [adminStream, linStream] = [await admin.listen(t), await lin.listen(t)]
  const refused = await lin.send('POST', '/api/auth/settings', { newPassword: 'k578-new-Pass-03', currentPassword: 'wrong' })
  assert.equal(refused.status, 401)
  for (const patch of [{ enabled: false }, { username: 'x' }, { sessionDays: 30 }]) {
    assert.equal((await lin.send('POST', '/api/auth/settings', { ...patch, currentPassword: LIN_PASSWORD })).json.code, 'ACCOUNT_ADMIN_ONLY')
  }
  const changed = await lin.send('POST', '/api/auth/settings', { newPassword: 'k578-new-Pass-03', currentPassword: LIN_PASSWORD })
  assert.deepEqual([changed.status, changed.json.username, changed.json.accountId], [200, 'Lin', linId])
  await waitUntil(() => linStream.closed, { label: 'the old stream' })
  assert.equal(await lin.status('get-state'), 200)
  for (const [who, isLin] of people) assert.equal(await who.status('get-state'), isLin ? 401 : 200)

  // Signing out everywhere is about the person who asks for it.
  const again = await lin.listen(t)
  assert.equal((await admin.send('POST', '/api/auth/logout-all', {})).status, 200)
  await waitUntil(() => adminStream.closed, { label: "the administrator's stream" })
  assert.equal(await lin.status('get-state'), 200)
  assert.equal(again.closed, false)
  for (const [who, isLin] of people) if (!isLin) assert.equal(await who.status('get-state'), 401)
})

test('#578 the administrator adds, renames, resets and removes people', async t => {
  const env = await start(t)
  const admin = browser(env.port)
  const add = (username, password = LIN_PASSWORD) => admin.send('POST', '/api/accounts', { username, password })
  assert.equal((await add('Lin')).status, 400, 'nobody to tell apart while the login is off')
  await setPasswordInDb(env.db, { username: 'wu', password: PASSWORD, enable: true })
  await admin.signIn('wu', PASSWORD)
  assert.equal((await admin.rpc('get-state')).accountId, undefined, 'one person: the answer is the one of before')

  const { account } = (await add('Lin')).json
  assert.deepEqual(Object.keys(account).sort(), ['createdAt', 'id', 'usage', 'username'], 'no hash, no secret')
  for (const [name, password] of [['lin', LIN_PASSWORD], ['WU', LIN_PASSWORD], ['', LIN_PASSWORD], ['Mei', 'short']]) {
    assert.equal((await add(name, password)).status, 400, `${name}/${password}`)
  }
  await assert.rejects(setPasswordInDb(env.db, { username: 'LIN', password: PASSWORD }), /已被使用/)
  const rename = await admin.send('POST', '/api/auth/settings', { username: 'lin', currentPassword: PASSWORD })
  assert.equal(rename.status, 400, 'nor can the administrator take the name')
  assert.equal((await admin.send('POST', '/api/auth/settings', { enabled: false, currentPassword: PASSWORD })).status, 400)
  assert.equal(env.db.getAuthConfig().enabled, true)

  const lin = browser(env.port)
  await lin.signIn('Lin', LIN_PASSWORD)
  const theirs = await work(lin, 'lin')
  // A schedule that names nothing but the card.
  const { schedule } = await lin.rpc('save-schedule', { target: 'card', todoId: theirs.todo.id, note: 'card-schedule', frequency: 'daily', timeOfDay: '10:00' })
  env.db.db.prepare("UPDATE schedules SET project_id = '', topic_id = '' WHERE id = ?").run(schedule.id)
  const path = `/api/accounts/${account.id}`
  assert.equal((await admin.send('POST', path, { username: 'Lin Mei' })).json.account.username, 'Lin Mei')
  assert.equal(await lin.status('get-state'), 200, 'a new name does not sign Lin out')
  assert.equal((await admin.send('POST', path, { password: 'k578-reset-Pass-04' })).status, 200)
  assert.equal(await lin.status('get-state'), 401, 'a new password does')
  assert.equal((await lin.signIn('Lin Mei', 'k578-reset-Pass-04')).status, 200)
  assert.equal((await admin.send('POST', '/api/accounts/acct-none', {})).status, 404)

  // Work in progress stops the removal; afterwards everything of Lin's is the administrator's.
  env.db.db.prepare('UPDATE topics SET running = 1 WHERE id = ?').run(theirs.topic.id)
  const busy = await admin.send('DELETE', path)
  assert.deepEqual([busy.status, busy.json.code], [409, 'ACCOUNT_BUSY'])
  env.db.db.prepare('UPDATE topics SET running = 0 WHERE id = ?').run(theirs.topic.id)
  const { usage } = (await admin.send('GET', '/api/accounts')).json.accounts[0]
  assert.deepEqual([usage.projects, usage.topics, usage.cards], [1, 2, 1])
  assert.equal((await admin.send('DELETE', path)).status, 200)
  assert.equal(await lin.status('get-state'), 401)
  assert.equal((await lin.signIn('Lin Mei', 'k578-reset-Pass-04')).status, 401)
  const state = await admin.rpc('get-state')
  assert.deepEqual([state.accountId, state.topics.map(t => t.title).sort()], [undefined, ['lin-loose', 'lin-topic']])
  assert.deepEqual(env.db.db.prepare('SELECT enabled FROM schedules').all().map(s => s.enabled), [0, 0])
  const memories = (await admin.rpc('list-memories')).memories.filter(m => m.scope === 'global')
  assert.deepEqual(memories, [], 'the shared memories arrive archived, or every prompt of the administrator would carry them')
  assert.equal(env.db.getProject(theirs.project.id).accountId, '')
})

test("#578 the administrator's charter reaches no other Chief", async t => {
  const { admin, lin, own, core, db, linId, prompts } = await twoPeople(t, { reply: () => 'ok' })
  const theirs = await work(lin, 'lin')
  await admin.rpc('save-settings', { charter: 'admin-charter-1' })
  const ask = async (who, topicId) => {
    const before = prompts.length
    await who.rpc('send-topic-message', { topicId, content: 'hello' })
    await waitUntil(() => prompts.length > before && !db.getTopic(topicId).running, { label: 'the turn' })
    return prompts.at(-1)
  }
  assert.match(await ask(admin, own.topic.id), /admin-charter-1/)
  assert.doesNotMatch(await ask(lin, theirs.topic.id), /admin-charter|工作台章程/)
  // A change is announced to the Chief that works by it, and to no other.
  await admin.rpc('save-settings', { charter: 'admin-charter-2' })
  assert.match(await ask(admin, own.topic.id), /admin-charter-2/)
  assert.match(await ask(lin, theirs.topic.id), /^hello/)

  // The same through the tool, called from each Chief's own session.
  const config = async topicId => {
    const res = await core.orchestrator.tools.get('get_system_config').execute({}, { identity: { sessionId: db.getTopic(topicId).sessionId } })
    return { text: JSON.stringify(res), ...await core.orchestrator.getSystemConfig({ accountId: db.getTopic(topicId).accountId }) }
  }
  const [mine, others] = [await config(own.topic.id), await config(theirs.topic.id)]
  assert.match(mine.text, /admin-charter-2/)
  assert.doesNotMatch(others.text, /admin-charter/)
  const adminChief = db.getSettings().chiefAgentId
  assert.ok(!others.text.includes(`"${adminChief}"`) && others.text.includes(db.getChiefAgentId(linId)))
  assert.deepEqual([mine.settings.charter, mine.settings.chiefAgentId], ['admin-charter-2', adminChief])
  assert.deepEqual([others.settings.charter, others.settings.chiefAgentId, others.chief.id], ['', db.getChiefAgentId(linId), db.getChiefAgentId(linId)])
})

test('#578 the memory budget, its warning and the stale entries are those of the person who asks', async t => {
  const { admin, lin, db } = await twoPeople(t)
  const look = who => who.rpc('get-memory-governance', { projectId: '' })
  const { stats: { budget } } = await look(admin)
  const fill = async (who, label) => {
    for (let i = 0; i * 900 < budget.maxChars * 2; i++) {
      await who.rpc('save-memory', { scope: 'global', title: `${label}-${i}`, content: `${label} ${i} `.repeat(100).slice(0, 900) })
    }
  }
  const small = await look(lin)
  assert.deepEqual([small.stats.total, small.warning, small.staleIds], [0, false, []])
  await fill(admin, 'admin-habit')
  const full = await look(admin)
  assert.ok(full.warning)
  assert.deepEqual(await look(lin), small, "the administrator's memories count for nobody else")

  await lin.rpc('save-memory', { scope: 'global', title: 'lin-habit', content: 'lin habit' })
  const one = await look(lin)
  assert.deepEqual([one.stats.total, one.warning, one.memories.map(m => m.title)], [1, false, ['lin-habit']])
  await fill(lin, 'lin-habit')
  const theirs = await look(lin)
  assert.ok(theirs.warning && theirs.stats.total > 1)
  assert.ok(theirs.staleIds.every(id => db.getMemory(id).title.startsWith('lin-')))
  assert.deepEqual((await look(admin)).stats, full.stats)
})

test('#578 archiving and restoring a memory is no edit, with several people either', async t => {
  const { admin, lin, db } = await twoPeople(t)
  for (const who of [admin, lin]) {
    const { memory } = await who.rpc('save-memory', { scope: 'global', title: 'habit', content: 'a habit' })
    db.db.prepare('UPDATE memories SET updated_at = 1000 WHERE id = ?').run(memory.id)
    for (const archived of [true, false]) {
      const saved = (await who.rpc('save-memory', { id: memory.id, archived })).memory
      assert.deepEqual([Boolean(saved.archivedAt), saved.updatedAt, saved.scopeId], [archived, 1000, memory.scopeId])
    }
    const { history } = await who.rpc('list-memory-history', { memoryId: memory.id })
    assert.deepEqual(history.map(h => h.action), ['restore', 'archive', 'create'])
  }
})

test('#578 the record of memory clean-ups shows each person their own, whatever the scope', async t => {
  const { admin, lin, own, core, db } = await twoPeople(t, { reply: () => '[]' })
  const theirs = await work(lin, 'lin')
  const ids = {}
  for (const [who, label, projectId] of [[admin, 'admin', own.project.id], [lin, 'lin', theirs.project.id]]) {
    ids[label] = []
    for (const domain of [{ scope: 'global' }, { scope: 'project', scopeId: projectId }]) {
      for (const n of [1, 2]) await who.rpc('save-memory', { ...domain, title: `${label} ${n}`, content: `${label} text ${n}` })
      ids[label].unshift((await who.rpc('tidy-memories', { ...domain, dryRun: true })).runId)
    }
  }
  // A receipt from before runs had a scope: nobody can say whose memories it was about.
  db.setKv('memory_tidy_runs', [...db.getKv('memory_tidy_runs', []), { runId: 'tidy_old', outcome: 'empty' }])
  const history = async who => (await who.rpc('get-memory-tidy-status', { history: true })).history.map(r => r.runId)
  assert.deepEqual([await history(admin), await history(lin)], [[...ids.admin, 'tidy_old'], ids.lin])
  const exported = async who => (await who.rpc('export-memory-tidy')).history.map(r => r.runId)
  assert.deepEqual([await exported(admin), await exported(lin)], [ids.admin, ids.lin])
  assert.equal((await lin.rpc('get-memory-tidy-status', { runId: ids.admin[0] })).lastRun, null)

  // A clean-up whose engine did not confirm its stop: only the administrator can confirm, so only they are asked to.
  const sessionId = 'kernel-held'
  db.setKv('maintenance_turns', { tidy: { kind: 'tidy', sessionId, engine: 'hermes-acp', via: 'runtime', requiresConfirmation: true, heldAt: 1 } })
  const held = async who => [(await who.rpc('get-state')).maintenanceStopUnconfirmed.length, (await who.rpc('get-memory-tidy-status')).held.length]
  assert.deepEqual([await held(admin), await held(lin)], [[1, 1], [0, 0]])
  const refused = async who => (await who.send('POST', '/api/rpc/tidy-memories', { input: { scope: 'global', dryRun: true } }))
  const [toAdmin, toLin] = [await refused(admin), await refused(lin)]
  assert.deepEqual([toAdmin.status, toLin.status], [409, 409])
  assert.match(toAdmin.json.error, /请先在记忆页/)
  assert.match(toLin.json.error, /请管理员在记忆页/)
  assert.equal(await admin.status('confirm-maintenance-stopped', { kind: 'tidy', sessionId }), 200)
  assert.equal((await refused(lin)).status, 200)
})
