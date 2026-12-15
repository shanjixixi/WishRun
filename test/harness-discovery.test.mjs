// Hermetic tests for native harness binary detection, credential-mtime auto-activation,
// zero-token per-harness model discovery parsers & disk cache, and catalog direct topic selection.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { stubCli } from './helpers/spawn-env.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { authFingerprintFor, DETECT_SPECS, resolveNativeBinary } from '../src/harness/detect-specs.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { splitAcpVariant } from '../src/harness/acp/model-options.mjs'
import { extractSessionModelMeta } from '../src/harness/acp/adapter.mjs'
import { flattenAcpConfigOptions, harnessStatus } from '../src/harness/status.mjs'
import { formatConfigLabel } from '../src/core/failover.mjs'
import {
  createHarnessDiscoveryService,
  parseAcpSessionModels,
  parseClaudeInitModels,
  parseCodexModelsList,
  parseCursorModelsOutput,
  parseOpencodeModelsPayload,
  probeHarnessCatalog,
} from '../src/harness/model-discovery.mjs'
import { createCoreEngine } from '../src/core/index.mjs'

const silentLog = { info() {}, warn() {}, error() {} }

function withTemp(fn) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ic-discovery-'))
    try { await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
  }
}

test('resolveNativeBinary & harnessStatus: npx-distributed harness without native CLI reports not-installed', withTemp(async dir => {
  const bin = join(dir, 'bin')
  const npx = stubCli(bin, 'npx')
  const claudeManifest = createHarnessRegistry().get('claude-acp')
  const missing = harnessStatus({ manifest: claudeManifest, adapter: { health: () => ({ state: 'unknown' }) }, PATH: bin, env: {} })
  assert.equal(missing.state, 'not-installed')
  assert.equal(missing.installed, false)
  assert.match(missing.reason, /claude/)

  assert.equal(missing.canProbePackage, true)
  const launched = harnessStatus({
    manifest: claudeManifest, PATH: bin, env: {},
    adapter: { health: () => ({ state: 'available', stage: 'session/prompt', at: 42 }) },
    discovery: { state: 'not-installed', stage: 'detect', checkedAt: 99 },
  })
  assert.equal(launched.state, 'available')
  assert.equal(launched.installed, true)
  assert.equal(launched.binaryPath, npx)

  // Once the native binary exists (or override env points to it), harness becomes installed.
  const customBin = stubCli(join(dir, 'custom'), 'claude')
  const byEnv = resolveNativeBinary(claudeManifest, { PATH: bin, env: { INFINITE_CODE_CLAUDE_BIN: customBin } })
  assert.equal(byEnv.found, true)
  assert.equal(byEnv.path, customBin)

  const present = harnessStatus({
    manifest: claudeManifest,
    adapter: { health: () => ({ state: 'unknown' }) },
    PATH: bin,
    env: { INFINITE_CODE_CLAUDE_BIN: customBin },
    discovery: { state: 'available', stage: 'discovery', checkedAt: 42, models: [{ id: 'claude-sonnet-5-5' }] },
  })
  assert.equal(present.state, 'available')
  assert.equal(present.installed, true)
  assert.equal(present.modelCount, 1)

  // Live adapter health always takes precedence over cached discovery state.
  const authFailed = harnessStatus({
    manifest: claudeManifest,
    adapter: { health: () => ({ state: 'needs-auth', reason: 'expired', stage: 'session/prompt', at: 99 }) },
    PATH: bin,
    env: { INFINITE_CODE_CLAUDE_BIN: customBin },
    discovery: { state: 'available', stage: 'discovery', checkedAt: 42, models: [{ id: 'claude-sonnet-5-5' }] },
  })
  assert.equal(authFailed.state, 'needs-auth')
  assert.equal(authFailed.reason, 'expired')
}))

test('DETECT_SPECS covers all 15 built-in harnesses', () => {
  assert.equal(Object.keys(DETECT_SPECS).length, 15)
})

test('model output parsers normalize full metadata per CLI format', () => {
  const claude = parseClaudeInitModels([
    { value: 'default', resolvedModel: 'claude-opus-5-5[1m]', displayName: 'Default', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'opus', resolvedModel: 'claude-opus-5-5[1m]', displayName: 'claude-opus-5-5', supportedEffortLevels: ['low', 'medium', 'high'] },
    { value: 'sonnet', resolvedModel: 'claude-sonnet-5-5[200k]', displayName: 'claude-sonnet-5-5', supportedEffortLevels: ['low', 'medium', 'high'] },
  ], { harness: 'claude-acp', engine: 'claude-code' })
  assert.equal(claude.length, 2)
  assert.equal(claude[0].id, 'claude-opus-5-5[1m]')
  assert.equal(claude[0].contextWindow, 1_000_000)
  assert.equal(claude[0].isDefault, true)
  assert.deepEqual(claude[1].contextWindow, 200_000)

  const codex = parseCodexModelsList([
    { id: 'gpt-5.5', model: 'gpt-5.5', hidden: false, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'xhigh' }] },
    { id: 'internal-hidden', hidden: true },
    { id: 'legacy-hide', visibility: 'hide' },
  ], { harness: 'codex-acp', engine: 'codex' })
  assert.equal(codex.length, 1)
  assert.deepEqual(codex[0].reasoningEfforts, ['low', 'xhigh'])
  assert.equal(codex[0].isDefault, true)

  const cursor = parseCursorModelsOutput('\u001b[1mAvailable models:\u001b[0m\nclaude-4-sonnet - Claude 4 Sonnet (default)\ngpt-5 - GPT 5\n', { harness: 'cursor-cli', engine: 'cursor' })
  assert.equal(cursor.length, 2)
  assert.equal(cursor[0].isDefault, true)

  const opencode = parseOpencodeModelsPayload({
    providers: [{ id: 'anthropic', models: { 'claude-sonnet': { id: 'claude-sonnet', name: 'Claude Sonnet', limit: { context: 200000 }, variants: { low: {}, high: {} } } } }],
  }, { harness: 'opencode-acp', engine: 'opencode' })
  assert.equal(opencode.length, 1)
  assert.equal(opencode[0].id, 'anthropic/claude-sonnet')
  assert.deepEqual(opencode[0].reasoningEfforts, ['low', 'high'])
  assert.equal(opencode[0].contextWindow, 200000)

  const acp = parseAcpSessionModels({
    models: { currentModelId: 'xai:grok-4', availableModels: [{ modelId: 'xai:grok-4', name: 'Grok 4' }] },
    configOptions: [{ id: 'reasoning_effort', options: [{ value: 'medium' }, { value: 'high' }] }],
  }, { harness: 'hermes-acp', engine: 'hermes' })
  assert.equal(acp.length, 1)
  assert.equal(acp[0].isDefault, true)
  assert.deepEqual(acp[0].reasoningEfforts, ['medium', 'high'])

  // Grouped ACP SessionConfigOptionGroup payload (real shape emitted by `dsh --profile acp`).
  const dshPayload = {
    configOptions: [
      {
        id: 'model',
        category: 'model',
        type: 'select',
        currentValue: '["deepseek-official","deepseek-v4-flash"]',
        options: [
          {
            group: 'deepseek-official',
            name: 'DeepSeek',
            options: [{ value: '["deepseek-official","deepseek-v4-flash"]', name: 'deepseek-v4-flash' }],
          },
          {
            group: 'deepseek-account',
            name: 'DeepSeek Account',
            options: [
              { value: '["deepseek-account","deepseek-flash"]', name: 'DeepSeek-V4.1-Flash' },
              { value: '["deepseek-account","deepseek-v4-pro"]', name: 'DeepSeek-V4-Pro', description: 'Flagship' },
            ],
          },
        ],
      },
      {
        id: 'reasoning_effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [{ value: 'off' }, { value: 'low' }, { value: 'high' }, { value: 'max' }],
      },
    ],
  }
  const dshModels = parseAcpSessionModels(dshPayload, { harness: 'dsh-acp', engine: 'dsh' })
  assert.equal(dshModels.length, 3)
  assert.equal(dshModels[1].isDefault, true)
  assert.equal(dshModels[0].isDefault, undefined)
  const withKey = parseAcpSessionModels(dshPayload, { engine: 'dsh' }, { hasApiKey: true })
  assert.equal(withKey[0].isDefault, true)
  assert.equal(dshModels[0].provider, 'deepseek-official')
  assert.equal(dshModels[2].id, '["deepseek-account","deepseek-v4-pro"]')
  assert.equal(dshModels[2].name, 'DeepSeek-V4-Pro')
  assert.equal(dshModels[2].provider, 'deepseek-account')
  assert.deepEqual(dshModels[2].reasoningEfforts, ['off', 'low', 'high', 'max'])
  assert.equal(flattenAcpConfigOptions(dshPayload.configOptions[0].options).length, 3)
  assert.equal(extractSessionModelMeta(dshPayload).models.length, 3)
})

test('createHarnessDiscoveryService caches atomically to disk and re-probes on auth file mtime change', withTemp(async dir => {
  const dataDir = join(dir, 'data')
  const home = join(dir, 'home')
  const bin = join(dir, 'bin')
  const codexHome = join(home, '.codex')
  mkdirSync(codexHome, { recursive: true })
  const codexBin = stubCli(bin, 'codex')
  const manifest = { id: 'codex-acp', name: 'Codex', launch: { command: codexBin, args: [] }, _meta: { 'infinite-code': { engine: 'codex' } } }
  const registry = { list: () => [manifest], get: id => (id === 'codex-acp' ? manifest : null), byEngine: e => (e === 'codex' ? manifest : null) }
  const env = { PATH: bin, CODEX_HOME: codexHome }

  let calls = 0
  const changes = []
  const svc = createHarnessDiscoveryService({
    dataDir,
    registry,
    env,
    home,
    enabled: true,
    autoStartDelayMs: -1,
    watchIntervalMs: 0,
    log: silentLog,
    onChange: ev => changes.push(ev.harnessId),
    discoverFn: async () => {
      calls += 1
      if (calls === 1) return { ok: false, state: 'needs-auth', reason: 'not logged in', stage: 'discovery', models: [] }
      return { ok: true, state: 'available', reason: '', stage: 'discovery', models: [{ id: 'gpt-5.5', name: 'GPT-5.5' }] }
    },
  })
  svc.start()
  const first = await svc.refreshAll({ force: false })
  assert.equal(first[0].entry.state, 'needs-auth')
  assert.equal(existsSync(join(dataDir, 'model-catalog-cache.json')), true)

  // Unchanged auth file → pollAuthChanges triggers nothing.
  assert.deepEqual(svc.pollAuthChanges(), [])

  // Simulating external login writes auth.json → fingerprint flips and auto-activates to available.
  const fpBefore = authFingerprintFor(manifest, { env, home })
  const authPath = join(codexHome, 'auth.json')
  writeFileSync(authPath, '{"ok":true}')
  const future = new Date(Date.now() + 5000)
  utimesSync(authPath, future, future)
  assert.notEqual(authFingerprintFor(manifest, { env, home }), fpBefore)

  const triggered = svc.pollAuthChanges()
  assert.deepEqual(triggered, ['codex-acp'])
  await new Promise(r => setTimeout(r, 30))
  assert.equal(svc.getEntry('codex-acp')?.state, 'available')
  assert.equal(svc.getCachedModels({ harness: 'codex-acp' }).length, 1)
  assert.ok(changes.length >= 2)
  // A session can fill in levels after a cache hit with the same ID.
  svc.recordExternalModels('codex-acp', 'codex', [{ id: 'gpt-5.5', reasoningEfforts: ['low', 'high'] }])
  svc.dispose()

  // New instance hydrates persisted cache immediately without spawning discoverFn.
  const svc2 = createHarnessDiscoveryService({ dataDir, registry, env, home, log: silentLog, discoverFn: async () => { throw new Error('should not spawn') } })
  assert.equal(svc2.getCachedModels({ harness: 'codex-acp' })[0]?.id, 'gpt-5.5')
  assert.deepEqual(svc2.getCachedModels({ harness: 'codex-acp' })[0].reasoningEfforts, ['low', 'high'])
  assert.equal(svc2.getCachedModels({ harness: 'claude-acp' }).length, 0)
  svc2.dispose()
}))

test('get-model-catalog filters by harness and set-topic-model source=catalog applies without mutating failover chain', withTemp(async dir => {
  const bin = join(dir, 'bin')
  const agyBin = stubCli(bin, 'agy')
  const manifest = { id: 'antigravity-cli', name: 'Antigravity', launch: { command: agyBin, args: [] }, _meta: { 'infinite-code': { engine: 'antigravity', protocol: 'stream-json' } } }
  const registry = { list: () => [manifest], get: id => (id === 'antigravity-cli' ? manifest : null), byEngine: e => (e === 'antigravity' ? manifest : null) }
  const capturedConfigs = []
  const fakeRuntime = {
    createSession: ({ modelConfig }) => ({ id: 's-1', agent: 'antigravity', modelConfig }),
    run: (_sid, _prompt, opts) => { capturedConfigs.push(opts?.modelConfig); return { run_id: 'r-1', status: 'accepted' } },
    getSession: () => null,
    setSessionModelConfig() {},
    stopRun() {},
    stop() {},
    isRunning: () => false,
  }
  const adapters = new Map([['antigravity', { health: () => ({ state: 'unknown' }), models: [] }]])
  const core = createCoreEngine({
    dataDir: join(dir, 'data'),
    registry,
    adapters,
    runtime: fakeRuntime,
    log: silentLog,
    discoverHarnessFn: async () => ({
      ok: true,
      state: 'available',
      stage: 'discovery',
      models: [{ id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)', contextWindow: 1_000_000, reasoningEfforts: ['low', 'high'] }],
    }),
  })
  try {
    const chief = core.db.saveAgent({
      name: 'Chief',
      role: 'chief',
      harness: 'antigravity-cli',
      modelConfigs: [{ id: 'cfg-main', harness: 'antigravity-cli', model: 'gemini-4-neon-medium', effort: 'medium' }],
    })
    core.db.updateSettings({ chiefAgentId: chief.id })
    const tp = core.db.createTopic({ title: 't', chiefAgentId: chief.id })

    const refreshed = await core.dispatchRpc('refresh-harnesses', { harness: 'antigravity-cli' })
    assert.equal(refreshed.models.length, 1)
    assert.equal(refreshed.models[0].id, 'gemini-4-neon-xhigh')
    adapters.get('antigravity').models = [{ id: 'gemini-4-neon-xhigh', reasoningEfforts: ['max'] }]
    const catalog = await core.dispatchRpc('get-model-catalog', { harness: 'antigravity-cli' })
    assert.deepEqual(catalog.models[0].reasoningEfforts, ['low', 'high'], 'runtime variants cannot replace discovery')
    assert.equal((await core.dispatchRpc('get-model-catalog', { harness: 'other-harness' })).models.length, 0)

    // Existing strict contract (without source:'catalog') still rejects unknown model.
    await assert.rejects(() => core.dispatchRpc('set-topic-model', { topicId: tp.id, harness: 'antigravity-cli', model: 'gemini-4-neon-xhigh' }), err => err.code === 'RPC_BAD_INPUT')

    // Catalog direct selection succeeds without modifying chief.modelConfigs failover chain.
    const switched = await core.dispatchRpc('set-topic-model', {
      topicId: tp.id,
      source: 'catalog',
      harness: 'antigravity-cli',
      model: 'gemini-4-neon-xhigh',
      effort: 'xhigh',
    })
    assert.equal(switched.ok, true)
    assert.equal(switched.configId, 'catalog:antigravity-cli:gemini-4-neon-xhigh:xhigh')
    assert.equal(core.db.getAgent(chief.id).modelConfigs.length, 1)

    await core.dispatchRpc('send-topic-message', { topicId: tp.id, content: 'hello' })
    assert.equal(capturedConfigs[0]?.model, 'gemini-4-neon-xhigh')
    assert.equal(capturedConfigs[0]?.effort, 'xhigh')
    assert.equal(core.db.getTopic(tp.id).modelState?.directConfig?.model, 'gemini-4-neon-xhigh')

    // Turn 2 after ending turn 1 via stop-topic-run (real settle path) must retain catalog directConfig.
    await core.dispatchRpc('stop-topic-run', { topicId: tp.id })
    await core.dispatchRpc('send-topic-message', { topicId: tp.id, content: 'second turn' })
    assert.equal(capturedConfigs[1]?.model, 'gemini-4-neon-xhigh')
    assert.equal(capturedConfigs[1]?.effort, 'xhigh')

    // While running on configs[0], switching to catalog:* and cancelling back to configs[0] clears pendingSelection.
    core.db.updateTopic(tp.id, {
      running: true,
      activeConfigId: 'cfg-main',
      modelState: { configId: 'cfg-main', requestedModel: 'gemini-4-neon-medium' },
    })
    const pendingRes = await core.dispatchRpc('set-topic-model', {
      topicId: tp.id,
      source: 'catalog',
      harness: 'antigravity-cli',
      model: 'gemini-4-neon-xhigh',
      effort: 'xhigh',
    })
    assert.equal(pendingRes.changed, true)
    assert.equal(core.db.getTopic(tp.id).modelState?.pendingSelection?.configId, 'catalog:antigravity-cli:gemini-4-neon-xhigh:xhigh')
    // Re-selecting the same pending catalog config is a no-op.
    const dupPending = await core.dispatchRpc('set-topic-model', {
      topicId: tp.id,
      source: 'catalog',
      harness: 'antigravity-cli',
      model: 'gemini-4-neon-xhigh',
      effort: 'xhigh',
    })
    assert.equal(dupPending.changed, false)
    // Re-selecting configs[0] cancels the pending catalog switch cleanly.
    const cancelPending = await core.dispatchRpc('set-topic-model', { topicId: tp.id, configId: 'cfg-main' })
    assert.equal(cancelPending.changed, true)
    assert.equal(core.db.getTopic(tp.id).modelState?.pendingSelection, undefined)
    assert.equal(core.db.getTopic(tp.id).activeConfigId, 'cfg-main')

    // Timeline messages never render `备选 #-1`; catalog direct picks use `目录直选`.
    const msgs = core.db.getTopic(tp.id).messages || []
    assert.ok(msgs.every(m => !String(m.content || '').includes('备选 #-1')))
    assert.match(formatConfigLabel({ harness: 'antigravity-cli', model: 'gemini-4-neon-xhigh' }, -1), /^目录直选（/)

    // Slash-prefixed catalog model matching provider (e.g. OpenCode `anthropic/claude-sonnet`) avoids double prefix.
    await core.dispatchRpc('stop-topic-run', { topicId: tp.id })
    const slashRes = await core.dispatchRpc('set-topic-model', {
      topicId: tp.id,
      source: 'catalog',
      harness: 'antigravity-cli',
      provider: 'anthropic',
      model: 'anthropic/claude-sonnet',
    })
    assert.equal(slashRes.ok, true)
    assert.equal(core.db.getTopic(tp.id).modelState?.userSelection?.directConfig?.provider, '')
    assert.equal(core.db.getTopic(tp.id).modelState?.requestedModel, 'anthropic/claude-sonnet')

    // JSON tuple ACP model value (e.g. dsh `["deepseek-account","deepseek-v4-pro"]`) also avoids double prefix.
    const tupleRes = await core.dispatchRpc('set-topic-model', {
      topicId: tp.id,
      source: 'catalog',
      harness: 'antigravity-cli',
      provider: 'deepseek-account',
      model: '["deepseek-account","deepseek-v4-pro"]',
      effort: 'high',
    })
    assert.equal(tupleRes.ok, true)
    assert.equal(core.db.getTopic(tp.id).modelState?.userSelection?.directConfig?.provider, '')
    assert.equal(core.db.getTopic(tp.id).modelState?.requestedModel, '["deepseek-account","deepseek-v4-pro"]')
  } finally {
    core.dispose()
  }
}))

test('review regressions: launch overrideEnv/homeDirs detection, newer discovery timestamp wins, version-only stays unknown, and dispose aborts in-flight probe', withTemp(async dir => {
  const home = join(dir, 'home')
  const emptyBin = join(dir, 'empty-bin')
  mkdirSync(emptyBin, { recursive: true })
  const hermesBin = stubCli(join(home, '.hermes', 'bin'), 'hermes')
  const hermesManifest = { id: 'hermes-acp', name: 'Hermes', launch: { command: 'hermes', args: ['acp'] }, _meta: { 'infinite-code': { engine: 'hermes' } } }

  // Launch-type harness residing in spec.homeDirs (outside stripped launchd PATH) is detected as installed.
  const viaHome = harnessStatus({
    manifest: hermesManifest,
    adapter: { health: () => ({ state: 'needs-auth', reason: 'stale', stage: 'session/prompt', at: 50 }) },
    env: { PATH: emptyBin },
    home,
    discovery: { state: 'available', stage: 'discovery', checkedAt: 120, models: [{ id: 'm1' }] },
  })
  assert.equal(viaHome.installed, true)
  assert.equal(viaHome.binaryPath, hermesBin)
  assert.equal(viaHome.state, 'available', 'newer external-login discovery supersedes older needs-auth adapter health')

  // Launch-type harness via explicit overrideEnv is also recognized even with empty PATH.
  const customAmp = stubCli(join(dir, 'custom'), 'my-amp')
  const ampManifest = { id: 'amp-cli', name: 'Amp', launch: { command: 'amp', args: [] }, _meta: { 'infinite-code': { engine: 'amp', protocol: 'stream-json' } } }
  const viaEnv = harnessStatus({
    manifest: ampManifest,
    adapter: { health: () => ({ state: 'unknown' }) },
    PATH: emptyBin,
    env: { INFINITE_CODE_AMP_BIN: customAmp },
    home,
  })
  assert.equal(viaEnv.installed, true)
  assert.equal(viaEnv.binaryPath, customAmp)

  // version-only discovery never fabricates `available` from `--version` alone (#58).
  const verProbe = await probeHarnessCatalog(ampManifest, { env: { PATH: emptyBin, INFINITE_CODE_AMP_BIN: customAmp }, home })
  assert.equal(verProbe.ok, true)
  assert.equal(verProbe.state, 'unknown')
  assert.equal(verProbe.stage, 'version')

  // dispose() immediately aborts signal passed to in-flight discoverFn.
  let aborted = false
  const registry = { list: () => [ampManifest], get: id => (id === 'amp-cli' ? ampManifest : null), byEngine: () => null }
  const svc = createHarnessDiscoveryService({
    dataDir: join(dir, 'data'),
    registry,
    env: { PATH: emptyBin, INFINITE_CODE_AMP_BIN: customAmp },
    home,
    log: silentLog,
    discoverFn: (_m, { signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => { aborted = true; resolve({ ok: false, state: 'error', reason: 'aborted', models: [] }) }, { once: true })
    }),
  })
  const p = svc.refreshOne('amp-cli', { force: true })
  svc.dispose()
  await p
  assert.equal(aborted, true)

  // recordExternalModels merges models only: never bumps checkedAt to resurrect stale failures
  // and never promotes an unknown/missing discovery entry to `available` over failed live health (#58).
  let nowTick = 10
  const svcMeta = createHarnessDiscoveryService({
    dataDir: join(dir, 'data-meta'),
    registry,
    env: { PATH: emptyBin, INFINITE_CODE_AMP_BIN: customAmp },
    home,
    clock: () => nowTick,
    log: silentLog,
    discoverFn: async () => ({ ok: false, state: 'needs-auth', reason: 'old failure', stage: 'discovery', models: [] }),
  })
  try {
    // Trigger 1: stale needs-auth at t=10, live adapter succeeds at t=20, external models recorded at t=30.
    await svcMeta.refreshOne('amp-cli', { force: true })
    nowTick = 30
    svcMeta.recordExternalModels('amp-cli', 'amp', [{ id: 'amp-1' }])
    assert.equal(svcMeta.getEntry('amp-cli')?.checkedAt, 10)
    const afterPass = harnessStatus({
      manifest: ampManifest,
      adapter: { health: () => ({ state: 'available', at: 20 }), models: [{ id: 'amp-1' }] },
      PATH: emptyBin,
      env: { INFINITE_CODE_AMP_BIN: customAmp },
      home,
      discovery: svcMeta.getEntry('amp-cli'),
    })
    assert.equal(afterPass.state, 'available')
    assert.equal(afterPass.modelCount, 1)

    // Trigger 2: no prior discovery entry; models scraped during initialize before session/prompt needs-auth.
    svcMeta.recordExternalModels('hermes-acp', 'hermes', [{ id: 'h-1' }])
    assert.equal(svcMeta.getEntry('hermes-acp')?.state, 'unknown')
    assert.equal(svcMeta.getEntry('hermes-acp')?.checkedAt, 0)
    const afterFail = harnessStatus({
      manifest: hermesManifest,
      adapter: { health: () => ({ state: 'needs-auth', reason: 'no key', at: 20 }), models: [{ id: 'h-1' }] },
      env: { PATH: emptyBin },
      home,
      discovery: svcMeta.getEntry('hermes-acp'),
    })
    assert.equal(afterFail.state, 'needs-auth')
    assert.equal(afterFail.modelCount, 1)
  } finally {
    svcMeta.dispose()
  }
}))

test('Antigravity only splits known or model-declared efforts and keeps preview IDs alongside variants', () => {
  const options = [{ value: 'gemini-3-pro' }, { value: 'gemini-test', reasoningEfforts: ['future'] }]
  const split = id => splitAcpVariant('antigravity', id, options)
  for (const suffix of ['preview', 'experimental', '2026', 'test_1', 'future']) {
    assert.equal(split('gemini-3-pro-' + suffix), null)
  }
  assert.deepEqual(split('gemini-test-ultra'), { model: 'gemini-test', effort: 'ultra' })
  assert.deepEqual(split('gemini-test-future'), { model: 'gemini-test', effort: 'future' })
  const catalog = parseAcpSessionModels({
    models: { availableModels: ['gemini-3-pro-preview', 'gemini-3-pro-high', 'gemini-test-future'] },
    configOptions: [{ id: 'model', options }],
  }, { engine: 'antigravity' })
  assert.deepEqual(catalog.find(m => m.id === 'gemini-3-pro').reasoningEfforts, ['high'])
  assert.ok(catalog.some(m => m.id === 'gemini-3-pro-preview'))
  assert.ok(!catalog.some(m => m.id === 'gemini-test-future'))
})

test('per-model declarations win over variants and ACP thought levels, including Codex cache objects', () => {
  const [cached] = parseCodexModelsList([{ slug: 'test', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] }], { engine: 'codex' })
  assert.deepEqual(cached.reasoningEfforts, ['low', 'high'])
  const [explicit] = parseOpencodeModelsPayload([{ id: 'provider', models: [{ id: 'test', reasoningEfforts: ['off'], variants: { max: {} } }] }])
  assert.deepEqual(explicit.reasoningEfforts, ['off'])
  const options = [{ value: 'gemini-test' }, { value: 'gemini-test-pro' }]
  for (const effort of ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']) {
    assert.deepEqual(splitAcpVariant('antigravity', `gemini-test-${effort}`, options), { model: 'gemini-test', effort })
  }
  assert.equal(splitAcpVariant('antigravity', 'other-ultra', options), null)
  assert.equal(splitAcpVariant('antigravity', 'gemini-test-pro', options), null)
  const model = { id: 'gemini-test', reasoningEfforts: ['low', 'high'] }
  const configOptions = [
    { id: 'model', currentValue: model.id, options },
    { category: 'thought_level', options: ['low', 'high', 'max'] },
  ]
  const parse = availableModels => parseAcpSessionModels({ models: { availableModels }, configOptions }, { engine: 'antigravity' })
  assert.deepEqual(parse([model])[0].reasoningEfforts, ['low', 'high'])
  const variants = parse([model, 'gemini-test-max', 'gemini-test-pro-ultra', 'gemini-test-pro-minimal', 'gemini-test-pro-none'])
  assert.deepEqual(variants.map(m => m.reasoningEfforts), [['low', 'high'], ['none', 'minimal', 'ultra']])
})
