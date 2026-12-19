// Guards for the claude-acp read-only lock.
//  A. manifest: the three readOnly* keys, their validation, and that no other shipped harness declares them;
//  B. gate matrix: read-only sessions reject every write and the network, keep read-only MCP (claude-code shape) and,
//     with the harness switch, propose_memory / ask_user / save_document; builder / chief / non-lock harnesses unchanged;
//  C. adapter: _meta + set_mode default only on read-only sessions (builder session/new unchanged), set_mode failure
//     fails closed, resume after a process exit keeps the lock, #229 handover keeps the lock (real fake-agent process);
//  D. session-runtime: sessions.read_only column (old databases too), context shape, adapter call shape;
//  E. orchestrator: the read-only predicate and the executor reuse guard comparing read_only.
// New exports are read through namespace imports, so on a tree without the lock each case fails on its own instead
// of the whole file failing to load.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import * as A from '../src/harness/acp/adapter.mjs'
import * as M from '../src/harness/manifest.mjs'
import * as O from '../src/core/orchestrator.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { createSessionRuntime } from '../src/session-runtime.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { waitFor } from './helpers/real-render.mjs'
import { makeTempRoot, removeTempRoot, tempDir } from './helpers/temp-dir.mjs'

const CLAUDE = JSON.parse(fs.readFileSync(new URL('../harnesses/claude-acp/harness.json', import.meta.url), 'utf8'))
const META = CLAUDE._meta['infinite-code']
const KEYS = ['readOnlyMode', 'readOnlyWorkerTools', 'readOnlySessionMeta']
const AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const posix = process.platform !== 'win32'
const sleep = ms => new Promise(r => setTimeout(r, ms))

// The shipped claude-acp manifest with a local launch instead of npx/follow, so no test resolves the host's install.
function claudeManifest(meta = {}) {
  const m = structuredClone(CLAUDE)
  delete m.distribution
  m.launch = { command: process.execPath }
  delete m._meta['infinite-code'].follow
  Object.assign(m._meta['infinite-code'], meta)
  return m
}

// ---------------------------------------------------------------- A. manifest

test('read-only lock A1: claude-acp declares the read-only lock and still validates', () => {
  assert.doesNotThrow(() => M.validateHarnessManifest(CLAUDE))
  assert.equal(META.mode, null, 'non-read-only sessions keep the agent default mode (no set_mode)')
  assert.equal(META.readOnlyMode, 'default')
  assert.equal(META.readOnlyWorkerTools, true)
  const opts = META.readOnlySessionMeta?.claudeCode?.options
  assert.deepEqual(opts?.settings?.permissions?.deny, ['Edit(/{cwd}/**)'])
  assert.deepEqual(opts?.settings?.permissions?.allow, ['Edit(//tmp/**)', 'Edit(//private/tmp/**)', 'Edit(/{tmpdir}/**)'])
  const sb = opts?.sandbox
  assert.deepEqual([sb.enabled, sb.failIfUnavailable, sb.allowUnsandboxedCommands, sb.autoAllowBashIfSandboxed], [true, true, false, true])
  assert.deepEqual(sb.filesystem.denyWrite, ['{cwd}'])
  assert.deepEqual(sb.filesystem.allowWrite, ['/tmp', '/private/tmp', '{tmpdir}'])
  assert.equal(sb.excludedCommands, undefined, 'every command runs inside the OS sandbox: nothing is excluded')
  assert.equal(sb.network, undefined, 'network: default deny, no domain allowed')
  assert.match(META.readOnlySessionMeta.systemPrompt.append, /只读/)
  const r = A.resolveAcpManifest(claudeManifest())
  assert.equal(r.readOnlyLock, true)
  assert.equal(r.readOnlyMode, 'default')
  assert.equal(r.readOnlyWorkerTools, true)
  assert.ok(Object.isFrozen(r.readOnlySessionMeta.claudeCode.options.sandbox.filesystem.allowWrite))
})

test('read-only lock A2: no other shipped harness declares the lock (hermes-acp and the rest open sessions unchanged)', () => {
  const registry = createHarnessRegistry({ log: {} })
  for (const m of registry.list()) {
    const meta = m._meta['infinite-code']
    const declared = KEYS.filter(k => meta[k] !== undefined)
    assert.deepEqual(declared, m.id === 'claude-acp' ? KEYS : [], m.id)
    if ((meta.protocol || 'acp') === 'acp' && m.id !== 'claude-acp') assert.equal(A.resolveAcpManifest(m).readOnlyLock, false, m.id)
  }
})

test('read-only lock A3: invalid read-only keys are refused by both the registry check and the adapter', () => {
  const bad = [
    [{ readOnlyMode: '' }, /readOnlyMode/], [{ readOnlyMode: 5 }, /readOnlyMode/],
    [{ readOnlyWorkerTools: 'yes' }, /readOnlyWorkerTools/],
    [{ readOnlySessionMeta: [] }, /readOnlySessionMeta/], [{ readOnlySessionMeta: 'x' }, /readOnlySessionMeta/],
  ]
  for (const [meta, re] of bad) {
    const m = structuredClone(CLAUDE)
    Object.assign(m._meta['infinite-code'], meta)
    assert.throws(() => M.validateHarnessManifest(m), re, JSON.stringify(meta))
    assert.throws(() => A.resolveAcpManifest(claudeManifest(meta)), re, JSON.stringify(meta))
  }
  const unknown = structuredClone(CLAUDE)
  unknown._meta['infinite-code'].readOnlySessionMeta = { systemPrompt: { append: 'cd {home}' } }
  assert.throws(() => M.validateHarnessManifest(unknown), /unknown placeholder \{home\}/)
  const ok = structuredClone(CLAUDE)
  Object.assign(ok._meta['infinite-code'], { readOnlyMode: null, readOnlySessionMeta: null })
  assert.doesNotThrow(() => M.validateHarnessManifest(ok))
  const registry = createHarnessRegistry({ log: {} })
  const sj = registry.list().find(m => m._meta['infinite-code'].protocol === 'stream-json')
  assert.ok(sj, 'a stream-json harness ships')
  for (const k of KEYS) {
    const m = structuredClone(sj)
    m._meta['infinite-code'][k] = k === 'readOnlyWorkerTools' ? true : k === 'readOnlyMode' ? 'default' : {}
    assert.throws(() => M.validateHarnessManifest(m), /ACP-only/, k)
  }
})

// ---------------------------------------------------------------- B. gate matrix

const bash = command => ({ kind: 'execute', title: command, rawInput: { command } })
const claudeMcp = tool => ({ kind: 'other', name: `mcp__infinite-code__${tool}`, title: `infinite-code: ${tool}`, rawInput: { todo_id: 't' } })
const kimiMcp = tool => ({ kind: 'other', title: `mcp__infinite-code__${tool}` })
const WRITES = {
  'Write (kind edit)': { kind: 'edit', name: 'Write', title: 'Write probe.txt', rawInput: { file_path: '/w/probe.txt' } },
  'Edit README': { kind: 'edit', name: 'Edit', title: 'Edit README.md' },
  'echo > file': bash('echo hi > probe_bash.txt'),
  'rm file': bash('rm notes.txt'),
  'python open(w)': bash(`python3 -c "open('probe_py.txt','w').write('x')"`),
  'git stash': bash('git stash'),
  'git tag': bash('git tag v1'),
  'git -C commit': bash('git -C /repo commit -m x'),
  'mv': bash('mv a b'), 'cp': bash('cp a b'), 'touch': bash('touch x'), 'sed -i': bash('sed -i s/a/b/ f'),
  'node writeFileSync': bash(`node -e "require('fs').writeFileSync('x','y')"`),
  'npm install': bash('npm install left-pad'), 'curl -o': bash('curl -o x https://example.com'),
  'rm -rf': bash('rm -rf build'),
}
const NETWORK = { kind: 'other', name: 'SandboxNetworkAccess', title: 'api.github.com', rawInput: { host: 'api.github.com' } }
const READS = {
  'git status': bash('git status --short'),
  'python3 -c print (read-only)': bash(`python3 -c "print(1)"`),
  'git log': bash('git log --oneline -3'),
  'Read': { kind: 'read', name: 'Read', title: 'Read README.md' },
  'Grep': { kind: 'search', title: 'grep x' },
  'MCP get_todo_detail (claude-code shape)': claudeMcp('get_todo_detail'),
  'MCP list_memories (claude-code shape)': claudeMcp('list_memories'),
  'MCP get_todo_diff (kimi shape)': kimiMcp('get_todo_diff'),
}
const WORKER = ['propose_memory', 'ask_user', 'save_document']
const gate = (toolCall, o = {}) => A.evaluatePermissionPolicy({ policy: 'allow', engine: 'claude-code', toolCall, ...o }).effectivePolicy

test('read-only lock B1: a read-only session rejects every write and the network, for reviewer, builder and executor alike', () => {
  for (const sessionRole of ['reviewer', 'builder', 'executor']) {
    for (const [name, call] of Object.entries(WRITES)) assert.equal(gate(call, { sessionRole, readOnly: true }), 'reject', `${sessionRole}: ${name}`)
    assert.equal(gate(NETWORK, { sessionRole, readOnly: true, allowWorkerTools: true }), 'reject', `${sessionRole}: network`)
    const r = A.evaluatePermissionPolicy({ sessionRole, engine: 'claude-code', toolCall: NETWORK, readOnly: true })
    assert.match(r.reason, /网络/)
    assert.equal(gate({ kind: 'other', name: 'Task', title: 'Task: explore' }, { sessionRole, readOnly: true }), 'reject', `${sessionRole}: subagent`)
  }
})

test('read-only lock B2: a read-only session keeps read-only commands and kernel read MCP (the claude-code shape is no longer refused)', () => {
  for (const sessionRole of ['reviewer', 'builder', 'executor']) {
    for (const [name, call] of Object.entries(READS)) assert.equal(gate(call, { sessionRole, readOnly: true }), 'allow', `${sessionRole}: ${name}`)
  }
  // A reviewer on claude-acp without the lock flag: the claude-code MCP shape now passes (it used to be rejected).
  assert.equal(gate(claudeMcp('get_todo_detail'), { sessionRole: 'reviewer' }), 'allow')
})

test('read-only lock B3: worker tools follow the harness switch; other kernel write tools stay rejected', () => {
  for (const tool of WORKER) {
    for (const shape of [claudeMcp, kimiMcp]) {
      assert.equal(gate(shape(tool), { sessionRole: 'reviewer', readOnly: true, allowWorkerTools: true }), 'allow', `${tool} on`)
      assert.equal(gate(shape(tool), { sessionRole: 'reviewer', readOnly: true, allowWorkerTools: false }), 'reject', `${tool} off`)
      assert.equal(gate(shape(tool), { sessionRole: 'builder', readOnly: true }), 'reject', `${tool} default off`)
    }
    assert.equal(gate(claudeMcp(tool), { sessionRole: 'reviewer' }), 'reject', `${tool}: a reviewer without the lock flag keeps the existing rule`)
  }
  for (const tool of ['create_todo', 'update_topic_brief', 'run_build', 'manage_memory', 'delete_todo']) {
    assert.equal(gate(claudeMcp(tool), { sessionRole: 'reviewer', readOnly: true, allowWorkerTools: true }), 'reject', tool)
  }
})

test('read-only lock B4: the claude-code MCP shape is read strictly and for that engine only', () => {
  const ro = { sessionRole: 'reviewer', readOnly: true, allowWorkerTools: true }
  const base = claudeMcp('get_todo_detail')
  for (const [why, call] of Object.entries({
    'title of another tool': { ...base, title: 'infinite-code: list_todos' },
    'padded title': { ...base, title: 'infinite-code:  get_todo_detail' },
    'other server': { ...base, name: 'mcp__infinite-code-x__get_todo_detail', title: 'infinite-code-x: get_todo_detail' },
    'carries a command': { ...base, rawInput: { command: 'rm -rf x' } },
    'toolName disagrees': { ...base, toolName: 'Bash' },
    'kind execute': { ...base, kind: 'execute' },
  })) assert.equal(gate(call, ro), 'reject', why)
  for (const engine of ['kimi', 'hermes', 'antigravity', '']) {
    assert.equal(A.evaluatePermissionPolicy({ sessionRole: 'reviewer', engine, toolCall: base, readOnly: true }).effectivePolicy, 'reject', engine)
  }
})

test('read-only lock B5: builder / chief / executor without the flag, and a non-lock reviewer, answer exactly as before', () => {
  for (const sessionRole of ['builder', 'chief', 'executor', 'tidy']) {
    for (const [name, call] of Object.entries({ ...WRITES, ...READS, network: NETWORK })) {
      assert.equal(gate(call, { sessionRole }), 'allow', `${sessionRole}: ${name}`)
      assert.equal(gate(call, { sessionRole, allowWorkerTools: true }), 'allow', `${sessionRole}: ${name} (switch alone changes nothing)`)
    }
  }
  assert.equal(gate({ kind: 'other', name: 'Task' }, { sessionRole: 'builder' }), 'reject', 'existing builder subagent guard')
  assert.equal(gate({ kind: 'other', name: 'Task' }, { sessionRole: 'executor' }), 'allow', 'an executor has no subagent guard')
  // Writes the existing reviewer rule does not catch stay as they were for a reviewer whose harness has no lock
  // (e.g. hermes-acp): only the read-only flag adds the strict command backstop.
  for (const c of ['echo hi > probe_bash.txt', 'git stash', 'git tag v1']) {
    assert.equal(A.evaluatePermissionPolicy({ sessionRole: 'reviewer', engine: 'hermes', toolCall: bash(c) }).effectivePolicy, 'allow', c)
  }
})

test('read-only lock B6: READONLY_EXEC_WRITE_RE is only a backstop: it never fires for a session without the flag', () => {
  assert.ok(A.READONLY_EXEC_WRITE_RE instanceof RegExp)
  for (const c of ['git status', 'git diff --stat', 'ls > /dev/null', 'cmd 2>&1', 'git stash list', 'python3 -c "print(1)"']) {
    assert.equal(A.READONLY_EXEC_WRITE_RE.test(c), false, c)
  }
  assert.equal(gate(bash('git stash'), { sessionRole: 'reviewer' }), 'allow', 'existing reviewer rule unchanged')
  assert.equal(gate(bash('git stash'), { sessionRole: 'reviewer', readOnly: true }), 'reject')
})

// ---------------------------------------------------------------- C. adapter session paths

const OPTIONS = [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }]

function fakeAdapter(t, { manifest = claudeManifest(), setMode = () => ({}), modes, env } = {}) {
  const calls = []
  const notes = []
  let handlers
  let n = 0
  let k = 0
  const adapter = A.createAcpAdapter({
    manifest, log: {}, env,
    clientFactory(h) {
      handlers = h
      return {
        async start() {},
        async initialize() { return { agentCapabilities: { sessionCapabilities: { resume: {} } } } },
        notify(method, params) { notes.push({ method, params }) },
        async dispose() {},
        async request(method, params) {
          calls.push({ method, params })
          if (method === 'session/new') return { sessionId: `acp-${++n}`, ...(modes ? { modes: { currentModeId: 'auto', availableModes: modes } } : {}) }
          if (method === 'session/set_mode') return setMode(params)
          if (method === 'session/resume') return {}
          if (method === 'session/prompt') return { stopReason: 'end_turn' }
          return {}
        },
      }
    },
  })
  t.after(() => adapter.dispose())
  return {
    adapter, calls, notes,
    get handlers() { return handlers },
    ask: async (acpId, toolCall) => (await handlers.onRequest('session/request_permission', { sessionId: acpId, toolCall: { toolCallId: `c${++k}`, ...toolCall }, options: OPTIONS })).outcome.optionId,
  }
}

test('read-only lock C1: builder session/new is unchanged (no _meta, no set_mode) and its writes pass', async t => {
  const f = fakeAdapter(t)
  const cwd = fs.realpathSync(process.cwd())
  const opened = await f.adapter.createSession({ sessionId: 'b', cwd, mcpServers: [], sessionRole: 'builder' })
  assert.deepEqual(f.calls.map(c => c.method), ['session/new'])
  assert.deepEqual(f.calls[0].params, { cwd, mcpServers: [] })
  for (const [name, call] of Object.entries(WRITES)) assert.equal(await f.ask(opened.acpSessionId, call), 'yes', name)
})

test('read-only lock C2: a read-only session gets the substituted _meta and set_mode default; writes rejected, read MCP and worker tools allowed', async t => {
  const box = tempDir(t, 'ic-ro-lock-')
  const real = fs.realpathSync(box.root)
  const tmp = join(real, 'tmpdir')
  fs.mkdirSync(tmp)
  fs.symlinkSync(tmp, join(real, 'tmplink'))
  const f = fakeAdapter(t, { env: { TMPDIR: join(real, 'tmplink') } })
  const cwd = join(real, 'repo')
  fs.mkdirSync(cwd)
  const opened = await f.adapter.createSession({ sessionId: 'r', cwd, mcpServers: [], sessionRole: 'builder', readOnly: true })
  assert.deepEqual(f.calls.map(c => c.method), ['session/new', 'session/set_mode'])
  assert.deepEqual(f.calls[1].params, { sessionId: opened.acpSessionId, modeId: 'default' })
  const meta = f.calls[0].params._meta
  const opts = meta.claudeCode.options
  assert.deepEqual(opts.settings.permissions.deny, [`Edit(/${cwd}/**)`])
  assert.deepEqual(opts.settings.permissions.allow, ['Edit(//tmp/**)', 'Edit(//private/tmp/**)', `Edit(/${join(real, 'tmplink')}/**)`, `Edit(/${tmp}/**)`])
  assert.deepEqual(opts.sandbox.filesystem.denyWrite, [cwd])
  assert.deepEqual(opts.sandbox.filesystem.allowWrite, ['/tmp', '/private/tmp', join(real, 'tmplink'), tmp], 'TMPDIR as given and its realpath')
  assert.equal(JSON.stringify(meta).includes('{cwd}') || JSON.stringify(meta).includes('{tmpdir}'), false)
  assert.match(meta.systemPrompt.append, /只读/)
  for (const [name, call] of Object.entries(WRITES)) assert.equal(await f.ask(opened.acpSessionId, call), 'no', name)
  assert.equal(await f.ask(opened.acpSessionId, NETWORK), 'no', 'network')
  assert.equal(await f.ask(opened.acpSessionId, claudeMcp('get_todo_detail')), 'yes')
  for (const tool of WORKER) assert.equal(await f.ask(opened.acpSessionId, claudeMcp(tool)), 'yes', tool)
  assert.equal(await f.ask(opened.acpSessionId, claudeMcp('create_todo')), 'no')
})

test('read-only lock C3: set_mode failure, or a mode the agent does not offer, fails the read-only open closed', async t => {
  const failing = fakeAdapter(t, { setMode: () => { throw Object.assign(new Error('boom'), { code: -32603 }) } })
  await assert.rejects(failing.adapter.createSession({ sessionId: 'r', cwd: '/', mcpServers: [], sessionRole: 'reviewer', readOnly: true }), /只读锁 fail-closed/)
  assert.equal(failing.adapter.hasSession('r'), false, 'nothing registered')
  assert.ok(failing.notes.some(x => x.method === 'session/cancel' && x.params.sessionId === 'acp-1'), 'the opened ACP session is abandoned')
  // The non-read-only path is untouched: with a manifest mode a set_mode failure still only warns.
  const builder = fakeAdapter(t, { manifest: claudeManifest({ mode: 'acceptEdits' }), setMode: () => { throw new Error('boom') } })
  await builder.adapter.createSession({ sessionId: 'b', cwd: '/', mcpServers: [], sessionRole: 'builder' })
  assert.equal(builder.adapter.hasSession('b'), true)
  const offered = fakeAdapter(t, { modes: [{ id: 'auto' }, { id: 'plan' }] })
  await assert.rejects(offered.adapter.createSession({ sessionId: 'r', cwd: '/', mcpServers: [], sessionRole: 'reviewer', readOnly: true }), /只读锁 fail-closed/)
  assert.equal(offered.calls.some(c => c.method === 'session/set_mode'), false)
})

test('read-only lock C4: a live non-read-only session is never reused as read-only', async t => {
  const f = fakeAdapter(t)
  await f.adapter.createSession({ sessionId: 's', cwd: '/', mcpServers: [], sessionRole: 'builder' })
  await assert.rejects(f.adapter.createSession({ sessionId: 's', cwd: '/', mcpServers: [], sessionRole: 'builder', readOnly: true }), /只读锁 fail-closed/)
  const ro = await f.adapter.createSession({ sessionId: 'r', cwd: '/', mcpServers: [], sessionRole: 'builder', readOnly: true })
  const again = await f.adapter.createSession({ sessionId: 'r', cwd: '/', mcpServers: [], sessionRole: 'builder' })
  assert.equal(again.sessionOpened, 'reused')
  assert.equal(await f.ask(ro.acpSessionId, WRITES['echo > file']), 'no', 'a locked session stays locked')
})

test('read-only lock C5: after the agent process exits, resume carries the _meta and set_mode again (the lock is sticky)', async t => {
  const f = fakeAdapter(t)
  const opened = await f.adapter.createSession({ sessionId: 'r', cwd: '/', mcpServers: [], sessionRole: 'reviewer', readOnly: true })
  f.handlers.onExit(new Error('gone'))
  f.calls.length = 0
  await f.adapter.createSession({ sessionId: 'r', cwd: '/', mcpServers: [], sessionRole: 'reviewer' }) // no flag: the detached record carries it
  assert.deepEqual(f.calls.map(c => c.method), ['session/resume', 'session/set_mode'])
  assert.equal(f.calls[0].params.sessionId, opened.acpSessionId)
  assert.ok(f.calls[0].params._meta?.claudeCode?.options?.sandbox?.enabled, 'resume carries the sandbox')
  assert.equal(f.calls[1].params.modeId, 'default')
})

test('read-only lock C6: a harness without the lock ignores the flag (session/new and gate unchanged)', async t => {
  const manifest = { id: 'fake-acp', launch: { command: process.execPath }, _meta: { 'infinite-code': { engine: 'claude-code', mcp: { transport: 'stdio' }, permission: 'allow' } } }
  const f = fakeAdapter(t, { manifest })
  const opened = await f.adapter.createSession({ sessionId: 's', cwd: '/', mcpServers: [], sessionRole: 'builder', readOnly: true })
  assert.deepEqual(f.calls, [{ method: 'session/new', params: { cwd: '/', mcpServers: [] } }])
  assert.equal(await f.ask(opened.acpSessionId, WRITES['echo > file']), 'yes')
})

test('read-only lock C7: expandReadOnlySessionMeta substitutes {cwd} / {tmpdir} with both the given path and its realpath', t => {
  const box = tempDir(t, 'ic-ro-lock-')
  const real = fs.realpathSync(box.root)
  fs.mkdirSync(join(real, 'dir'))
  fs.symlinkSync(join(real, 'dir'), join(real, 'link'))
  const out = A.expandReadOnlySessionMeta({ a: ['{cwd}', 'x', '{cwd}'], b: 'p:{tmpdir}', c: [{ d: '{cwd}/y' }], e: true }, { cwd: join(real, 'link'), tmpdir: '/t/' })
  assert.deepEqual(out, { a: [join(real, 'link'), join(real, 'dir'), 'x'], b: 'p:/t', c: [{ d: `${join(real, 'link')}/y` }], e: true })
  assert.throws(() => A.expandReadOnlySessionMeta({ a: '{cwd}' }, { cwd: '' }), /\{cwd\}/)
})

test('read-only lock C8: #229 handover to a new claude install keeps the lock (real fake-agent processes)', { skip: !posix }, async t => {
  const dir = makeTempRoot('ic-ro-lock-')
  const bin = join(dir, 'bin')
  fs.mkdirSync(bin)
  const wire = join(dir, 'wire.jsonl')
  const adapters = []
  t.after(async () => { for (const a of adapters) await a.dispose().catch(() => {}); removeTempRoot(dir) })
  const install = (path, version) => {
    fs.mkdirSync(join(path, '..'), { recursive: true })
    fs.writeFileSync(`${path}.next`, `#!/bin/sh\n# version: ${version}\nexport FAKE_ACP_VERSION='${version}'\nexec "${process.execPath}" "${AGENT}" "$@"\n`, { mode: 0o755 })
    fs.renameSync(`${path}.next`, path)
  }
  fs.writeFileSync(join(bin, 'npx'), `#!/bin/sh\nshift\nspec="$1"\nshift\nFAKE_ACP_VERSION="pin-\${spec##*@}" exec "${process.execPath}" "${AGENT}" "$@"\n`, { mode: 0o755 })
  const cli = join(dir, 'opt', 'claude', 'cli')
  install(cli, '1.0.0')
  const adapter = A.createAcpAdapter({
    manifest: CLAUDE, cwd: dir, log: {}, home: dir,
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, FAKE_ACP_LOG: wire, INFINITE_CODE_CLAUDE_BIN: cli, FAKE_ACP_VERSION_ENV: 'CLAUDE_CODE_EXECUTABLE', TMPDIR: dir },
  })
  adapters.push(adapter)
  const frames = () => (fs.existsSync(wire) ? fs.readFileSync(wire, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [])
  await adapter.createSession({ sessionId: 's', cwd: dir, mcpServers: [], sessionRole: 'reviewer', readOnly: true })
  const first = frames().find(f => f.method === 'session/new')
  assert.ok(first.params._meta?.claudeCode?.options?.sandbox?.enabled)
  assert.equal(frames().find(f => f.method === 'session/set_mode')?.params?.modeId, 'default')
  await adapter.prompt('s', 'one')
  install(cli, '2.0.0')
  await sleep(20)
  assert.equal(adapter.hasSession('s'), false, 'handed over to the new install')
  // The runtime always passes the flag; this call omits it on purpose: the handed-over record alone must carry the lock.
  await adapter.createSession({ sessionId: 's', cwd: dir, mcpServers: [], sessionRole: 'reviewer' })
  const pid2 = adapter.pid
  assert.notEqual(pid2, first.pid)
  const after = frames().filter(f => f.pid === pid2 && f.method)
  const restore = after.find(f => f.method === 'session/resume' || f.method === 'session/load' || f.method === 'session/new')
  assert.ok(restore, 'session restored on the new install')
  assert.ok(restore.params._meta?.claudeCode?.options?.sandbox?.enabled, `${restore.method} carries the sandbox`)
  assert.equal(after.find(f => f.method === 'session/set_mode')?.params?.modeId, 'default')
})

// ---------------------------------------------------------------- D. session-runtime

function runtimeWith(t, dataDir) {
  const inputs = []
  const listeners = new Set()
  const adapter = {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession(input) { inputs.push(input) },
    async prompt() { return { stopReason: 'end_turn' } },
    async cancel() {},
  }
  const runtime = createSessionRuntime({ dataDir, adapter, log: { info() {}, warn() {}, error() {} } })
  t.after(() => runtime.close())
  return { runtime, inputs }
}

test('read-only lock D1: sessions.read_only exists (INTEGER NOT NULL DEFAULT 0) on new and old databases', t => {
  const { root } = tempDir(t, 'ic-ro-lock-')
  const oldDir = join(root, 'old')
  fs.mkdirSync(oldDir)
  const raw = new DatabaseSync(join(oldDir, 'kernel.sqlite'))
  raw.exec(`CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, agent TEXT NOT NULL, cwd TEXT NOT NULL,
    category_id INTEGER, created_at INTEGER NOT NULL, archived INTEGER NOT NULL DEFAULT 0, model_config_json TEXT, model_state_json TEXT);
    INSERT INTO sessions (id, title, agent, cwd, created_at) VALUES ('legacy', 't', 'hermes', '/', 1);`)
  raw.close()
  for (const dir of [join(root, 'new'), oldDir]) {
    runtimeWith(t, dir)
    const db = new DatabaseSync(join(dir, 'kernel.sqlite'))
    const col = db.prepare('PRAGMA table_info(sessions)').all().find(c => c.name === 'read_only')
    assert.deepEqual(col && [col.type, col.notnull, col.dflt_value], ['INTEGER', 1, '0'], dir)
    if (dir === oldDir) assert.equal(db.prepare("SELECT read_only FROM sessions WHERE id='legacy'").get().read_only, 0)
    db.close()
  }
})

test('read-only lock D2: only a read-only session carries readOnly, in its context and in the adapter call', async t => {
  const { root } = tempDir(t, 'ic-ro-lock-')
  const { runtime, inputs } = runtimeWith(t, join(root, 'data'))
  const plain = runtime.createSession({ title: 'b', cwd: root, role: 'builder' })
  const ro = runtime.createSession({ title: 'r', cwd: root, role: 'builder', readOnly: true })
  assert.deepEqual(runtime.getSessionContext(plain.id), { sessionId: plain.id, role: 'builder', projectId: '', agentId: '' })
  assert.deepEqual(runtime.getSessionContext(ro.id), { sessionId: ro.id, role: 'builder', projectId: '', agentId: '', readOnly: true })
  runtime.run(plain.id, 'x')
  runtime.run(ro.id, 'y')
  await waitFor(() => inputs.length === 2, 'two adapter sessions')
  const byId = Object.fromEntries(inputs.map(i => [i.sessionId, i]))
  assert.equal(Object.hasOwn(byId[plain.id], 'readOnly'), false, 'the non-read-only call keeps its existing shape')
  assert.equal(byId[ro.id].readOnly, true)
})

// ---------------------------------------------------------------- E. orchestrator

test('read-only lock E1: the read-only predicate: reviewer sessions, reviewer agents and read-only sandboxes vs builder / chief / tidy', () => {
  const f = O.isReadOnlyAgent
  assert.equal(typeof f, 'function')
  const plain = { id: 'agent-x', role: 'builder' }
  const reviewer = { id: 'agent-r', role: 'reviewer' }
  const custom = { id: 'agent-y', role: 'custom' }
  const rw = { sandbox: 'workspace-write' }
  const ro = { sandbox: 'read-only' }
  const table = [
    ['reviewer session, any agent', plain, rw, 'reviewer', true],
    ['reviewer session, no agent / config', undefined, undefined, 'reviewer', true],
    ['reviewer session, role spelled with case and spaces', plain, rw, ' Reviewer ', true],
    ['builder session, reviewer agent', reviewer, rw, 'builder', true],
    ['executor session, reviewer agent', reviewer, rw, 'executor', true],
    ['builder session, sandbox read-only config', plain, ro, 'builder', true],
    ['executor session, sandbox read-only config', custom, ro, 'executor', true],
    ['builder session, sandboxMode read-only config', plain, { sandboxMode: 'read-only' }, 'builder', true],
    ['executor session, sandboxMode read-only config', custom, { sandboxMode: 'read-only' }, 'executor', true],
    ['builder session, padded sandbox value', plain, { sandbox: ' read-only ' }, 'builder', true],
    ['builder session, sandbox wins over sandboxMode', plain, { sandbox: 'workspace-write', sandboxMode: 'read-only' }, 'builder', false],
    ['builder session, plain builder', plain, rw, 'builder', false],
    ['builder session, full-access config', plain, { sandbox: 'danger-full-access' }, 'builder', false],
    ['builder session, no config', plain, undefined, 'builder', false],
    ['executor session, plain custom agent', custom, rw, 'executor', false],
    ['builder session, agent id alone decides nothing', { id: 'agent-ro', role: 'custom' }, rw, 'builder', false],
    ['chief session, reviewer agent', reviewer, ro, 'chief', false],
    ['chief session, read-only sandbox', custom, ro, 'chief', false],
    ['tidy session, reviewer agent', reviewer, ro, 'tidy', false],
    ['unknown / empty session role', reviewer, ro, '', false],
  ]
  for (const [why, agent, config, role, want] of table) assert.equal(f(agent, config, role), want, why)
})

test('read-only lock E2: executor reuse guard compares read_only; the read-only flag reaches the adapter only when true', async t => {
  const { root, defer } = tempDir(t, 'ic-ro-lock-')
  const opts = { dataDir: join(root, 'data'), workspaceDir: join(root, 'ws') }
  const created = []
  const turns = []
  const listeners = new Set()
  const log = { info() {}, warn() {}, error() {} }
  const adapter = {
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    async createSession(input) { created.push(input) },
    async prompt(sessionId) {
      const { promise, resolve } = Promise.withResolvers()
      turns.push({ sessionId, finish: resolve })
      return promise
    },
    async cancel(sid) { turns.findLast(x => x.sessionId === sid)?.finish() },
  }
  let core
  const runtime = createSessionRuntime({ ...opts, adapter, log, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }) })
  core = createCoreEngine({ ...opts, runtime, log, emitEvent() {} })
  defer(async () => { await core.dispose(); runtime.close() })
  const { db, dispatchRpc: rpc } = core
  const topicId = 'ro-lock'
  db.createTopic({ id: topicId, autopilot: true, title: '只读执行者' })
  const agent = db.saveAgent({ name: 'Read-only analyst', harness: 'claude-acp', sandbox: 'read-only' })
  await rpc('set-topic-executor', { topicId, agentId: agent.id })
  const idle = () => waitFor(() => !db.getTopic(topicId).running, '话题收尾')
  const turn = async (i, content) => {
    const sent = await rpc('send-topic-message', { topicId, content })
    await waitFor(() => turns[i], '执行')
    turns[i].finish({ stopReason: 'end_turn' })
    await idle()
    return sent.sessionId
  }
  const s1 = await turn(0, '一')
  assert.equal(runtime.getSessionContext(s1).readOnly, true)
  assert.equal(created.at(-1).readOnly, true)
  const s2 = await turn(1, '二')
  assert.equal(s2, s1, 'same flag: the session is reused')
  db.saveAgent({ id: agent.id, name: agent.name, harness: 'claude-acp', modelConfigs: [{ ...agent.modelConfigs[0], sandbox: 'workspace-write' }] })
  const s3 = await turn(2, '三')
  assert.notEqual(s3, s1, 'flag differs: a new session')
  assert.equal(Object.hasOwn(runtime.getSessionContext(s3), 'readOnly'), false)
  assert.equal(Object.hasOwn(created.at(-1), 'readOnly'), false)
  db.saveAgent({ id: agent.id, name: agent.name, harness: 'claude-acp', modelConfigs: [{ ...agent.modelConfigs[0], sandbox: 'read-only' }] })
  const s4 = await turn(3, '四')
  assert.ok(s4 !== s3 && s4 !== s1, 'back to read-only: never reuses the writable session')
  assert.equal(runtime.getSessionContext(s4).readOnly, true)
})

test('read-only lock E3: a reviewer-role agent running as executor gets a read-only session on a writable sandbox', async t => {
  const { root, defer } = tempDir(t, 'ic-ro-lock-')
  const opts = { dataDir: join(root, 'data'), workspaceDir: join(root, 'ws') }
  const created = []
  const turns = []
  const log = { info() {}, warn() {}, error() {} }
  const adapter = {
    onUpdate() { return () => {} },
    async createSession(input) { created.push(input) },
    async prompt(sessionId) {
      const { promise, resolve } = Promise.withResolvers()
      turns.push({ sessionId, finish: resolve })
      return promise
    },
    async cancel(sid) { turns.findLast(x => x.sessionId === sid)?.finish() },
  }
  let core
  const runtime = createSessionRuntime({ ...opts, adapter, log, emitPluginEvent: (type, data) => core.handleRuntimeEvent({ type, data }) })
  core = createCoreEngine({ ...opts, runtime, log, emitEvent() {} })
  defer(async () => { await core.dispose(); runtime.close() })
  const { db, dispatchRpc: rpc } = core
  const topicId = 'ro-lock-reviewer'
  db.createTopic({ id: topicId, autopilot: true, title: 'reviewer executor' })
  const agent = db.saveAgent({ name: 'Reviewer', role: 'reviewer', harness: 'claude-acp', sandbox: 'workspace-write' })
  assert.equal(db.getAgent(agent.id).role, 'reviewer')
  await rpc('set-topic-executor', { topicId, agentId: agent.id })
  const sent = await rpc('send-topic-message', { topicId, content: 'look' })
  await waitFor(() => turns[0], 'executor turn')
  turns[0].finish({ stopReason: 'end_turn' })
  await waitFor(() => !db.getTopic(topicId).running, 'topic idle')
  assert.equal(runtime.getSessionContext(sent.sessionId).readOnly, true)
  assert.equal(created.at(-1).readOnly, true)
})

test('read-only lock E4: wiring: build reuse guard and the review session use the predicate; chief / tidy sessions do not', () => {
  const src = fs.readFileSync(new URL('../src/core/orchestrator.mjs', import.meta.url), 'utf8')
  assert.match(src, /const readOnly = isReadOnlyAgent\(builder, pick\.config, 'builder'\)/)
  assert.match(src, /\|\| sessionReadOnly\(rt, sessionId\) !== readOnly/)
  assert.match(src, /role: 'builder',\n\s+\.\.\.\(readOnly \? \{ readOnly: true \} : \{\}\),/)
  assert.match(src, /role: 'reviewer',\n\s+readOnly: isReadOnlyAgent\(reviewer, pick\.config, 'reviewer'\)/)
  assert.match(src, /const readOnly = isReadOnlyAgent\(agent, config, 'executor'\)/)
  assert.match(src, /&& Boolean\(context\?\.readOnly\) === readOnly/)
  const calls = [...src.matchAll(/rt\.createSession\(\{[\s\S]*?\}\)/g)].map(m => m[0])
  assert.equal(calls.length, 5)
  for (const c of calls.filter(c => /role: '(chief|tidy)'/.test(c))) assert.doesNotMatch(c, /readOnly/)
  assert.equal(calls.filter(c => /readOnly/.test(c)).length, 3)
})
