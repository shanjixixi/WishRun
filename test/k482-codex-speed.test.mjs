// @tier integration @area engine runtime
// #482 Codex speed tiers (Fast / Ultrafast), against the fake ACP agent only: no Codex process and no model is run.
//  - the fake answers as codex-acp 2.14.1 does (recorded/k482-codex-speed.json), in both option shapes
//  - `inherit` sends nothing and still reads the tier the session is in
//  - fast / ultrafast / off go out after model and effort, and count only once they are read back
//  - a tier the model does not have is `unsupported`: nothing is sent and no other tier is touched
//  - speedMode through normalizing, saving, configure_agent, the fallback chain, follow-up turns and a restart
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { createAcpAdapter } from '../src/harness/acp/adapter.mjs'
import { createHarnessDiscoveryService, normalizeDiscoveredModel, parseCodexModelsList } from '../src/harness/model-discovery.mjs'
import { applyModelConfig, createSessionRuntime } from '../src/session-runtime.mjs'
import { createCoreEngine } from '../src/core/index.mjs'
import { DB_FILENAME } from '../src/core/db.mjs'
import { formatConfigLabel, normalizeModelConfigs } from '../src/core/failover.mjs'
import { todoCardStub } from '../src/core/diff-budget.mjs'
import { createAcpClient } from '../src/acp/client.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

const fixture = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const AGENT = fixture('fake-acp-agent.mjs')
const RECORDED = JSON.parse(readFileSync(fixture('recorded/k482-codex-speed.json'), 'utf8'))
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

const [ASTRA, SOL, LUNA] = ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna'] // Fast; Fast and Ultrafast; neither
const models = (currentModelId = ASTRA) => JSON.stringify({
  currentModelId,
  currentEffort: 'medium',
  availableModels: Object.entries(RECORDED.tiers).map(([modelId, speedTiers]) => ({ modelId, name: modelId, speedTiers })),
})
const speedEnv = (over = {}) => ({ FAKE_ACP_MODELS: models(), FAKE_ACP_PICKER: '1', FAKE_ACP_EFFORT: '1', FAKE_ACP_SPEED: 'select', ...over })

const manifest = (engine = 'codex', env = {}, meta = {}) => ({
  id: `${engine}-acp`,
  name: engine,
  launch: { command: process.execPath, args: [AGENT], env },
  _meta: {
    'infinite-code': {
      engine, protocol: 'acp', acpProtocolVersion: 1, permission: 'allow',
      mcp: { transport: 'http', ignoreAdvertisedCapability: true, verifyListed: false },
      capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: false },
      ...meta,
    },
  },
})
const frames = file => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [])
const settings = file => frames(file).filter(f => f.method === 'session/set_config_option').map(({ params: { sessionId, ...set } }) => set)
const isSpeed = set => /^(?:ultra)?fast-mode$/.test(set.configId)

/** A live session on the fake Codex. `sets()` is every option the kernel set, `speedSets()` the speed ones. */
async function session(t, env = {}, { engine = 'codex', timeouts } = {}) {
  const { root, defer } = tempDir(t, 'ic-k482-')
  const log = join(root, 'frames.jsonl')
  const adapter = createAcpAdapter({ manifest: manifest(engine, {}, { timeouts }), log: quiet, env: { FAKE_ACP_LOG: log, ...speedEnv(env) } })
  defer(() => adapter.dispose())
  await adapter.createSession({ sessionId: 's482', cwd: root, mcpServers: [] })
  return {
    adapter,
    apply: config => applyModelConfig(adapter, 's482', config),
    sets: () => settings(log),
    speedSets: () => settings(log).filter(isSpeed),
  }
}
const speedOf = ({ requestedSpeedMode, currentSpeedTier, speedStatus, speedReason }) => [requestedSpeedMode, currentSpeedTier, speedStatus, speedReason]

for (const shape of ['select', 'boolean']) {
  test(`#482 the fake agent answers as the recorded codex-acp does (${shape})`, async t => {
    const { root, defer } = tempDir(t, 'ic-k482-replay-')
    const client = createAcpClient({
      command: process.execPath, args: [AGENT], cwd: root, log: quiet,
      env: { ...process.env, ...speedEnv({ FAKE_ACP_SPEED: shape, FAKE_ACP_SERVICE_TIER: 'priority' }) },
    })
    defer(() => client.dispose())
    client.start()
    await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    const opened = await client.request('session/new', { cwd: root, mcpServers: [] })
    const read = options => (options || []).filter(o => o.category === 'speed').map(o => [o.id, o.type, o.currentValue])
    const [first, ...steps] = RECORDED[shape]
    assert.deepEqual(read(opened.configOptions), read(first.speed))
    for (const step of steps) {
      const { configOptions } = await client.request('session/set_config_option', { sessionId: opened.sessionId, ...step.set })
      assert.equal(configOptions.find(o => o.id === 'model').currentValue, step.model)
      assert.deepEqual(read(configOptions), read(step.speed), JSON.stringify(step.set))
    }
    if (shape === 'boolean') {
      const { set, errorCode } = RECORDED.booleanWithoutType
      await assert.rejects(client.request('session/set_config_option', { sessionId: opened.sessionId, ...set }), err => err.code === errorCode)
    }
  })

  test(`#482 inherit sets no speed option and reads the tier the session is in (${shape})`, async t => {
    for (const [tier, expected, model] of [['priority', 'fast', ASTRA], ['', 'default', ASTRA], ['ultrafast', 'ultrafast', SOL], ['priority', 'default', LUNA]]) {
      const label = `${tier || 'no tier'} on ${model}`
      const s = await session(t, { FAKE_ACP_SPEED: shape, FAKE_ACP_SERVICE_TIER: tier })
      // An older config without the field, a new one, one naming no model: the same reading, and never a speed option.
      for (const config of [{ model, effort: 'high' }, { model, effort: 'high', speedMode: 'inherit' }, { speedMode: 'inherit' }]) {
        assert.deepEqual(speedOf(await s.apply(config)), ['inherit', expected, 'inherited', ''], `${label} ${JSON.stringify(config)}`)
      }
      assert.deepEqual(s.speedSets(), [], label)
      assert.deepEqual(s.adapter.getSessionModel('s482').speed, { tier: expected, fast: model !== LUNA, ultrafast: model === SOL }, label)
    }
  })

  test(`#482 a requested tier goes out after model and effort, then is read back (${shape})`, async t => {
    const set = (configId, on) => (shape === 'boolean' ? { configId, type: 'boolean', value: on } : { configId, value: on ? 'on' : 'off' })
    const s = await session(t, { FAKE_ACP_SPEED: shape })
    const run = { model: SOL, effort: 'high' }
    const picked = [{ configId: 'model', value: SOL }, { configId: 'reasoning_effort', value: 'high' }]

    assert.deepEqual(speedOf(await s.apply({ ...run, speedMode: 'fast' })), ['fast', 'fast', 'applied', ''])
    assert.deepEqual(s.sets(), [...picked, set('fast-mode', true)])
    // Nothing is left to set the second time; only the change of tier is sent after that.
    assert.deepEqual(speedOf(await s.apply({ ...run, speedMode: 'fast' })), ['fast', 'fast', 'applied', ''])
    assert.equal(s.sets().length, 3)
    assert.deepEqual(speedOf(await s.apply({ ...run, speedMode: 'ultrafast' })), ['ultrafast', 'ultrafast', 'applied', ''])
    assert.deepEqual(speedOf(await s.apply({ ...run, speedMode: 'off' })), ['off', 'default', 'applied', ''])
    assert.deepEqual(s.speedSets(), [set('fast-mode', true), set('ultrafast-mode', true), set('ultrafast-mode', false)])
    // A config with a speed only is applied as well.
    const only = await s.apply({ speedMode: 'fast' })
    assert.deepEqual([only.applied, ...speedOf(only)], [true, 'fast', 'fast', 'applied', ''])
  })
}

test('#482 a tier the model does not have is unsupported: nothing is sent, the running tier stays', async t => {
  const s = await session(t, { FAKE_ACP_SERVICE_TIER: 'priority' })
  // codex-acp would take ultrafast-mode here without an error and drop Fast.
  const ultra = await s.apply({ model: ASTRA, effort: 'high', speedMode: 'ultrafast' })
  assert.deepEqual(speedOf(ultra), ['ultrafast', 'fast', 'unsupported', '速度档 Ultrafast 未生效（当前模型不支持 Ultrafast）'])
  assert.deepEqual([ultra.ok, ultra.applied, ultra.effortStatus], [true, true, 'applied'], 'model and effort still took effect')
  const none = await s.apply({ model: LUNA, speedMode: 'fast' })
  assert.deepEqual(speedOf(none), ['fast', 'default', 'unsupported', '速度档 Fast 未生效（当前模型不支持 Fast）'])
  assert.deepEqual(speedOf(await s.apply({ model: LUNA, speedMode: 'off' })), ['off', 'default', 'applied', ''])
  assert.deepEqual(s.speedSets(), [])
})

test('#482 a tier that is not read back is never reported as applied', async t => {
  const cases = [
    ['notify', 'fast', 'applied', /^$/],
    ['stale', 'default', 'rejected', /^速度档 Fast 未生效（回读为 标准速度）$/],
    ['empty', '', 'rejected', /^速度档 Fast 未生效（未回读确认：引擎回包没有速度档的当前值）$/],
    ['error', 'default', 'rejected', /^速度档 Fast 未生效（设置失败：service tier rejected）$/],
  ]
  for (const [reply, tier, status, reason] of cases) {
    const s = await session(t, { FAKE_ACP_SPEED_REPLY: reply })
    const res = await s.apply({ model: ASTRA, effort: 'high', speedMode: 'fast' })
    assert.deepEqual(speedOf(res).slice(0, 3), ['fast', tier, status], reply)
    assert.match(res.speedReason, reason, reply)
    assert.deepEqual([res.ok, res.rejected, res.effortStatus], [true, false, 'applied'], `${reply}: the run goes on`)
    // The next run tries again. After an empty reply it finds the tier on in the list the model comes back with.
    const again = await s.apply({ model: ASTRA, effort: 'high', speedMode: 'fast' })
    assert.deepEqual([again.speedStatus, s.speedSets().length], { notify: ['applied', 1], empty: ['applied', 1] }[reply] || ['rejected', 2], reply)
  }
})

test('#482 a call that never answers ends the setup: the tier read before it is not reported', async t => {
  for (const [env, sent] of [[{ FAKE_ACP_SPEED_REPLY: 'hang' }, 1], [{ FAKE_ACP_EFFORT_REPLY: 'hang' }, 0]]) {
    const s = await session(t, { FAKE_ACP_SERVICE_TIER: 'priority', ...env }, { timeouts: { sessionNewMs: 1500 } })
    const res = await s.apply({ model: ASTRA, effort: 'high', speedMode: 'off' })
    assert.equal(res.rejected, true)
    assert.deepEqual(speedOf(res), ['off', '', 'rejected', '速度档 标准速度 未生效（模型配置未生效，速度档未确认）'], JSON.stringify(env))
    assert.equal(s.speedSets().length, sent)
  }
})

test('#482 no speed option is set once the model switch failed', async t => {
  const s = await session(t, { FAKE_ACP_SERVICE_TIER: 'priority', FAKE_ACP_REJECT_MODEL: SOL })
  const res = await s.apply({ model: SOL, speedMode: 'ultrafast' })
  assert.equal(res.rejected, true)
  assert.deepEqual(speedOf(res), ['ultrafast', 'fast', 'rejected', '速度档 Ultrafast 未生效（模型配置未生效，速度档未确认）'])
  assert.deepEqual(s.speedSets(), [])
})

test('#482 other engines ignore the field', async t => {
  const s = await session(t, { FAKE_ACP_SPEED: '' }, { engine: 'hermes' })
  assert.deepEqual(speedOf(await s.apply({ model: SOL, effort: 'high', speedMode: 'fast' })), ['fast', '', 'skipped', ''])
  assert.deepEqual(s.speedSets(), [])
  assert.equal('speed' in s.adapter.getSessionModel('s482'), false)
})

test('#482 speedMode: older configs read as inherit, unknown values too, labels name a chosen tier only', () => {
  const modes = raw => normalizeModelConfigs(raw.map((speedMode, i) => ({ id: `c${i}`, harness: 'codex-acp', model: SOL, speedMode }))).map(c => c.speedMode)
  assert.deepEqual(modes(['inherit', 'fast', 'ultrafast', 'off', ' FAST ']), ['inherit', 'fast', 'ultrafast', 'off', 'fast'])
  assert.deepEqual(modes([undefined, null, '', 'turbo', true, 1]), Array(6).fill('inherit'))
  assert.equal(normalizeModelConfigs([], { harness: 'codex-acp', model: SOL })[0].speedMode, 'inherit')
  const label = speedMode => formatConfigLabel({ harness: 'codex-acp', model: SOL, effort: 'high', ...(speedMode ? { speedMode } : {}) })
  const plain = label('')
  assert.match(plain, /^首选（codex-acp \/ gpt-6\.2-sol · effort .+）$/)
  assert.equal(label('inherit'), plain)
  const tagged = tag => plain.replace(/）$/, ` · ${tag}）`)
  assert.deepEqual([label('fast'), label('ultrafast'), label('off')], [tagged('fast'), tagged('ultra'), tagged('speed off')])
})

test('#482 the Codex catalog says which tiers a model has; silence stays silence', () => {
  const list = parseCodexModelsList([
    { id: 'a', serviceTiers: [{ id: 'priority', name: 'Fast' }] },
    { id: 'b', service_tiers: [{ id: 'priority' }, { id: 'ultrafast' }] },
    { id: 'c', serviceTiers: [], additionalSpeedTiers: [] },
    { id: 'd', additionalSpeedTiers: ['fast'] },
    { id: 'e' },
  ], { harness: 'codex-acp', engine: 'codex' })
  assert.deepEqual(list.map(m => [m.id, m.speedTiers]), [['a', ['fast']], ['b', ['fast', 'ultrafast']], ['c', []], ['d', ['fast']], ['e', undefined]])
  // The disk cache goes through the same normalizing.
  for (const model of list) assert.deepEqual(normalizeDiscoveredModel(JSON.parse(JSON.stringify(model))), model)
})

test('#482 a session report without tiers keeps the ones the catalog named', t => {
  const { root, defer } = tempDir(t, 'ic-k482-catalog-')
  const svc = createHarnessDiscoveryService({ registry: { list: () => [manifest()] }, dataDir: root, home: root, env: {}, log: quiet })
  defer(() => svc.dispose())
  const tiers = () => svc.getCachedModels().map(m => [m.id, m.speedTiers])
  svc.recordExternalModels('codex-acp', 'codex', [{ id: SOL, speedTiers: ['fast', 'ultrafast'] }, { id: LUNA, speedTiers: [] }], { authoritative: true })
  for (const authoritative of [true, false]) {
    svc.recordExternalModels('codex-acp', 'codex', [{ id: SOL }, { id: LUNA }], { authoritative })
    assert.deepEqual(tiers(), [[SOL, ['fast', 'ultrafast']], [LUNA, []]], `authoritative ${authoritative}`)
  }
})

// ── the kernel ──────────────────────────────────────────────────────────────────────────────────────────────────

/** Core + runtime on the fake Codex. Two of them on one `root` are a kernel before and after a restart. */
function kernel(root, name, env = {}) {
  const log = join(root, `${name}.jsonl`)
  const adapter = createAcpAdapter({ manifest: manifest(), log: quiet, env: { FAKE_ACP_LOG: log, ...speedEnv(env) } })
  const adapters = new Map([['codex', adapter]])
  let engine = null
  const dataDir = join(root, 'data')
  const runtime = createSessionRuntime({
    dataDir, adapters, defaultAgent: 'codex', log: quiet,
    emitPluginEvent: (type, data) => { if (engine) void engine.handleRuntimeEvent({ type, data }) },
  })
  engine = createCoreEngine({ dataDir, workspaceDir: root, runtime, adapters, defaultHarness: 'codex-acp', log: quiet })
  let closed = false
  return {
    engine, adapter, db: engine.db, o: engine.orchestrator,
    tool: async (id, args) => {
      const res = await engine.tools.get(id).execute(args)
      assert.equal(res.ok, true, res.error)
      return res.data
    },
    sets: () => settings(log), speedSets: () => settings(log).filter(isSpeed),
    prompts: () => frames(log).filter(f => f.method === 'session/prompt').length,
    methods: () => frames(log).map(f => f.method),
    async close() {
      if (closed) return
      closed = true
      engine.dispose()
      runtime.close()
      await adapter.dispose()
    },
  }
}

test('#482 configure_agent and saving round-trip speedMode; a stored config without it reads as inherit', async t => {
  const { root, defer } = tempDir(t, 'ic-k482-mcp-')
  const k = kernel(root, 'mcp')
  defer(() => k.close())
  for (const name of ['configure_agent', 'configure_chief']) {
    assert.deepEqual(k.engine.tools.get(name).inputSchema.properties.model_configs.items.properties.speedMode.enum, ['inherit', 'fast', 'ultrafast', 'off'], name)
  }
  const route = (id, extra = {}) => ({ id, harness: 'codex-acp', model: SOL, effort: 'high', ...extra })
  const { agent } = await k.tool('configure_agent', {
    name: '速度主程', role: 'builder', harness: 'codex-acp', system_prompt: '实现功能',
    model_configs: [route('a', { speedMode: 'fast' }), route('b', { speedMode: 'ultrafast' }), route('c', { speedMode: 'off' }), route('d'), route('e', { speedMode: 'warp' })],
  })
  const modes = configs => configs.map(c => c.speedMode)
  assert.deepEqual(modes(agent.modelConfigs), ['fast', 'ultrafast', 'off', 'inherit', 'inherit'])
  assert.deepEqual(modes(k.db.getAgent(agent.id).modelConfigs), ['fast', 'ultrafast', 'off', 'inherit', 'inherit'])
  const { agents } = await k.tool('list_agents', { full: true })
  assert.deepEqual(modes(agents.find(a => a.id === agent.id).modelConfigs), ['fast', 'ultrafast', 'off', 'inherit', 'inherit'])
  // The short list a model reads names a chosen tier only.
  const short = JSON.parse((await k.engine.tools.get('list_agents').execute({})).content).agents.find(a => a.id === agent.id)
  assert.deepEqual(modes(short.modelConfigs), ['fast', 'ultrafast', 'off', undefined, undefined])
  // The web form saves through the same path, and editing another field keeps the tier.
  await k.engine.dispatchRpc('save-agent', { ...k.db.getAgent(agent.id), description: '改一处' })
  assert.deepEqual(modes(k.db.getAgent(agent.id).modelConfigs), ['fast', 'ultrafast', 'off', 'inherit', 'inherit'])
  // A row written before the field existed.
  const file = new DatabaseSync(join(root, 'data', DB_FILENAME))
  try { file.prepare('UPDATE agents SET model_configs_json = ? WHERE id = ?').run(JSON.stringify([route('old')]), agent.id) } finally { file.close() }
  assert.deepEqual(modes(k.db.getAgent(agent.id).modelConfigs), ['inherit'])
})

test('#482 a card carries the tier down the fallback chain, through follow-ups and over restarts', async t => {
  const { root, defer } = tempDir(t, 'ic-k482-card-')
  const first = kernel(root, 'first', { FAKE_ACP_REJECT_MODEL: LUNA })
  defer(() => first.close())
  const agent = first.db.saveAgent({
    name: '速度主程', role: 'builder', harness: 'codex-acp', autoFallback: true,
    modelConfigs: [
      { id: 'bad', harness: 'codex-acp', model: LUNA, effort: 'high', speedMode: 'off' },
      { id: 'good', harness: 'codex-acp', model: SOL, effort: 'high', speedMode: 'ultrafast' },
    ],
  })
  const project = first.db.createProject({ name: '星图', mode: 'workspace', repoPath: join(root, 'files'), autoDispatch: false })
  const { todo } = await first.o.createTodo({
    projectId: project.id, title: '验证速度档', kind: 'content', agentId: agent.id,
    spec: '请输出超过 40 字的完整内容回复以便通过文本交付判定。',
  })
  const settled = (k, turns) => waitUntil(() => k.prompts() >= turns && k.db.getTodo(todo.id).phase === 'review', { timeoutMs: 15_000, label: `turn ${turns} settled` })

  await first.o.startBuild({ todoId: todo.id })
  await settled(first, 1)
  const card = first.db.getTodo(todo.id)
  assert.equal(card.activeConfigId, 'good')
  assert.deepEqual(speedOf(card.modelState), ['ultrafast', 'ultrafast', 'applied', ''])
  assert.deepEqual(first.speedSets(), [{ configId: 'ultrafast-mode', value: 'on' }])
  assert.ok(card.timeline.some(e => /自动切换至 .*gpt-6\.2-sol.* · ultra）/.test(e.event)), 'the timeline names the tier of the route')
  assert.deepEqual(speedOf(todoCardStub(card).modelState), ['ultrafast', 'ultrafast', 'applied', ''], 'the board gets it')

  // A follow-up in the live session finds the tier on and has nothing to set.
  await first.o.messageTodo({ todoId: todo.id, note: '请再核对一次并输出超过 40 字的完整内容回复。' })
  await settled(first, 2)
  assert.deepEqual(speedOf(first.db.getTodo(todo.id).modelState), ['ultrafast', 'ultrafast', 'applied', ''])
  assert.equal(first.speedSets().length, 1)

  // Codex dies between two turns. The session it is resumed in comes up with Codex's own setting: all is set again.
  const setup = [{ configId: 'model', value: SOL }, { configId: 'reasoning_effort', value: 'high' }, { configId: 'ultrafast-mode', value: 'on' }]
  const before = first.sets().length
  process.kill(first.adapter.pid, 'SIGKILL')
  await waitUntil(() => first.adapter.pid === null, { label: 'the dead process is dropped' })
  await first.o.messageTodo({ todoId: todo.id, note: '引擎重启后请再次输出超过 40 字的完整内容回复。' })
  await settled(first, 3)
  assert.equal(first.methods().filter(m => m === 'session/resume').length, 1, 'the same session was resumed')
  assert.deepEqual(first.sets().slice(before), setup)
  assert.deepEqual(speedOf(first.db.getTodo(todo.id).modelState), ['ultrafast', 'ultrafast', 'applied', ''])
  await first.close()

  // The kernel restarts: the card goes on in a new Codex session, with the tier it was given.
  const second = kernel(root, 'second')
  defer(() => second.close())
  await second.o.messageTodo({ todoId: todo.id, note: '内核重启后请再次输出超过 40 字的完整内容回复。' })
  await settled(second, 1)
  assert.deepEqual(second.sets(), setup)
  assert.deepEqual(speedOf(second.db.getTodo(todo.id).modelState), ['ultrafast', 'ultrafast', 'applied', ''])
})

test('#482 an agent without a model config still reads the tier Codex came up with', async t => {
  const { root, defer } = tempDir(t, 'ic-k482-plain-')
  const k = kernel(root, 'plain', { FAKE_ACP_SERVICE_TIER: 'priority' })
  defer(() => k.close())
  const agent = k.db.saveAgent({ name: '默认主程', role: 'builder', harness: 'codex-acp' })
  const project = k.db.createProject({ name: '星图', mode: 'workspace', repoPath: join(root, 'files'), autoDispatch: false })
  const { todo } = await k.o.createTodo({
    projectId: project.id, title: '继承速度档', kind: 'content', agentId: agent.id,
    spec: '请输出超过 40 字的完整内容回复以便通过文本交付判定。',
  })
  await k.o.startBuild({ todoId: todo.id })
  await waitUntil(() => k.db.getTodo(todo.id).phase === 'review', { timeoutMs: 15_000, label: 'built' })
  assert.deepEqual(speedOf(k.db.getTodo(todo.id).modelState), ['inherit', 'fast', 'inherited', ''])
  assert.deepEqual(k.sets(), [])
})
