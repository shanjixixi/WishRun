// Hermetic tests for native harness binary detection, credential-change auto-activation,
// zero-token per-harness model discovery parsers & disk cache, and catalog direct topic selection.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs, { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { stubCli } from './helpers/spawn-env.mjs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'

import { authFingerprintFor, DETECT_SPECS, readDiscoveryFile, resolveHermesDiscoveryHome, resolveNativeBinary } from '../src/harness/detect-specs.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { splitAcpVariant } from '../src/harness/acp/model-options.mjs'
import { effortOptionsForModel } from '../frontend/src/lib/model-picker.js'
import { createAcpAdapter, extractSessionModelMeta } from '../src/harness/acp/adapter.mjs'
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
  return async t => {
    const dir = mkdtempSync(join(tmpdir(), 'ic-discovery-'))
    try { await fn(dir, t) } finally { rmSync(dir, { recursive: true, force: true }) }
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
  assert.deepEqual(parseCodexModelsList([' model-a ', '  '], {}).map(m => m.id), ['model-a'])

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

test('Hermes and Codex fingerprints ignore touches, usage counters and cache refreshes but detect real edits', withTemp(async dir => {
  for (const id of ['hermes-acp', 'codex-acp']) {
    const home = join(dir, id)
    mkdirSync(home)
    const env = { HERMES_HOME: home, CODEX_HOME: home }
    const fingerprint = () => authFingerprintFor({ id }, { env })
    const auth = join(home, 'auth.json')
    const hermes = id === 'hermes-acp'
    const cache = join(home, hermes ? 'provider_models_cache.json' : 'models_cache.json')
    const saveAuth = (value, tick) => writeFileSync(auth, JSON.stringify({
      updated_at: tick, last_refresh: tick, credential_pool: { example: [{
        request_count: tick, last_used_at: tick, last_status_at: tick,
        account: tick === 1 ? { value, enabled: true } : { enabled: true, value },
      }] },
    }))
    const saveCache = (model, tick) => writeFileSync(cache, JSON.stringify(hermes
      ? { example: { at: tick, fp: String(tick), models: [model] } }
      : { fetched_at: tick, etag: String(tick), models: [{ slug: model }] }))
    saveAuth('example-a', 1)
    saveCache('model-a', 1)
    const first = fingerprint()
    for (const p of [auth, cache]) utimesSync(p, 100, 100)
    assert.equal(fingerprint(), first)
    saveAuth('example-a', 2)
    saveCache('model-a', 2)
    for (const p of [auth, cache]) utimesSync(p, 100, 100)
    assert.equal(fingerprint(), first)
    saveAuth('example-b', 2)
    utimesSync(auth, 100, 100)
    const changed = fingerprint()
    assert.notEqual(changed, first)
    saveCache('model-b', 2)
    utimesSync(cache, 100, 100)
    assert.notEqual(fingerprint(), changed)
    assert.doesNotMatch(fingerprint(), /example|model/)
    if (hermes) {
      for (const file of ['config.yaml', '.env']) {
        const path = join(home, file)
        writeFileSync(path, 'example-a')
        const original = fingerprint()
        utimesSync(path, 100, 100)
        assert.equal(fingerprint(), original)
        writeFileSync(path, 'example-b')
        utimesSync(path, 100, 100)
        assert.notEqual(fingerprint(), original)
      }
    } else {
      writeFileSync(cache, JSON.stringify({ models: ['model-a'] }))
      assert.equal(fingerprint(), changed)
      writeFileSync(cache, JSON.stringify({ models: ['model-b'] }))
      assert.notEqual(fingerprint(), changed)
    }
  }
}))

test('content fingerprints distinguish missing, exactly 8 MiB and oversized files without using mtime', withTemp(async dir => {
  const limit = 8 * 1024 * 1024
  const env = { HERMES_HOME: dir, CODEX_HOME: dir }
  for (const [id, name] of [['hermes-acp', '.env'], ['codex-acp', 'models_cache.json']]) {
    const file = join(dir, name)
    const fingerprint = () => authFingerprintFor({ id }, { env, home: dir })
    const missing = fingerprint()
    const bytes = Buffer.alloc(limit, 97)
    writeFileSync(file, bytes)
    assert.equal(readDiscoveryFile(file).length, limit)
    const exact = fingerprint()
    bytes[limit - 1]++
    writeFileSync(file, bytes)
    assert.notEqual(fingerprint(), exact)
    writeFileSync(file, Buffer.alloc(limit + 1))
    const oversized = fingerprint()
    assert.notEqual(oversized, missing)
    assert.notEqual(oversized, exact)
    writeFileSync(file, Buffer.alloc(limit + 1, 98))
    assert.equal(fingerprint(), oversized, 'same-size oversized rewrites must not be hashed')
    assert.ok(readDiscoveryFile(file) === null, 'oversized files are not returned to catalog readers')
    utimesSync(file, 100, 100)
    assert.equal(fingerprint(), oversized)
    writeFileSync(file, Buffer.alloc(limit + 2))
    assert.notEqual(fingerprint(), oversized)
    rmSync(file)
    assert.equal(fingerprint(), missing)
  }
}))

test('discovery keeps the checked file across atomic replacement and bounds reads even if it grows', withTemp(async (dir, t) => {
  const file = join(dir, 'auth.json')
  const replacement = join(dir, 'replacement')
  const limit = 8 * 1024 * 1024
  const fingerprint = () => authFingerprintFor({ id: 'codex-acp' }, { env: { CODEX_HOME: dir } })
  writeFileSync(file, 'false')
  writeFileSync(replacement, Buffer.alloc(limit + 1))
  const original = fingerprint()
  const { fstatSync, readSync } = fs
  let fd
  let checkedTarget
  let readTarget
  let bytesRead = 0
  let failRead = false
  let afterCheck = () => fs.renameSync(replacement, file)
  // Swap the path immediately after the size check, including for the old path-based reader.
  for (const method of ['statSync', 'fstatSync']) {
    const stat = fs[method]
    t.mock.method(fs, method, (target, ...args) => {
      const result = stat(target, ...args)
      if (method === 'fstatSync') fd = target
      if (afterCheck && result.size === 5 && (target === file || target === fd)) {
        checkedTarget = target
        const change = afterCheck
        afterCheck = null
        change()
      }
      return result
    })
  }
  t.mock.method(fs, 'readSync', (...args) => {
    if (failRead) throw new Error('simulated read failure')
    readTarget = args[0]
    const n = readSync(...args)
    bytesRead += n
    return n
  })
  syncBuiltinESMExports()
  try {
    assert.equal(fingerprint(), original, 'an atomic replacement must wait for the next sample')
    assert.equal(afterCheck, null)
    assert.equal(checkedTarget, readTarget, 'check and read must use the same descriptor')
    assert.equal(bytesRead, 5)
    assert.throws(() => fstatSync(fd), { code: 'EBADF' })
    const oversized = fingerprint()
    assert.notEqual(oversized, original)
    assert.equal(bytesRead, 5, 'no read on an oversized file')
    assert.throws(() => fstatSync(fd), { code: 'EBADF' })

    writeFileSync(file, 'false')
    afterCheck = () => fs.truncateSync(file, limit + 1)
    bytesRead = 0
    assert.equal(fingerprint(), oversized, 'discard a partial snapshot after in-place growth')
    assert.equal(afterCheck, null)
    assert.ok(bytesRead <= 5, 'read at most the checked length')
    assert.throws(() => fstatSync(fd), { code: 'EBADF' })

    writeFileSync(file, 'false')
    failRead = true
    assert.throws(() => readDiscoveryFile(file), /simulated read failure/)
    assert.throws(() => fstatSync(fd), { code: 'EBADF' })
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
}))

test('Hermes session effort groups fill gaps without overriding model choices or guessing from currentValue', () => {
  const models = { availableModels: [{ modelId: 'a' }, { modelId: 'b', reasoningEfforts: ['low'] }, { modelId: 'c' }] }
  const effort = { category: 'thought_level', currentValue: 'high' }
  const read = options => extractSessionModelMeta({ models, configOptions: [
    { ...effort, options }, { id: 'model', options: [{ value: 'c', supportedReasoningEfforts: ['none'] }] },
  ] }, 'hermes').models
  assert.equal(read([])[0].reasoningEfforts, undefined)
  assert.deepEqual(read([{ group: 'levels', options: ['default', 'HIGH', { value: 'high' }, 'ultra'] }])
    .map(m => m.reasoningEfforts), [['default', 'high', 'ultra'], ['low'], ['none']])
})

test('Hermes session/new enriches the next get-model-catalog and persists picker choices without refresh', withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const registry = { list: () => [manifest], get: id => id === manifest.id ? manifest : null }
  const id = 'example:alpha'
  const adapter = createAcpAdapter({ log: silentLog, manifest: { ...manifest, launch: {
    command: process.execPath, args: [join(import.meta.dirname, 'fixtures/fake-acp-agent.mjs')],
    env: { FAKE_ACP_EFFORT: '1', FAKE_ACP_MODELS: JSON.stringify({ currentModelId: id, availableModels: [{ modelId: id }] }) },
  } } })
  const core = createCoreEngine({ registry, dataDir: dir, workspaceDir: dir, adapters: new Map([['hermes', adapter]]),
    harnessAutoProbe: false, log: silentLog })
  try {
    const catalog = () => core.dispatchRpc('get-model-catalog', { harness: manifest.id })
    assert.deepEqual((await catalog()).models, [])
    await adapter.createSession({ sessionId: 'test', cwd: dir })
    const levels = ['default', 'low', 'medium', 'high', 'xhigh']
    assert.deepEqual(adapter.models[0].reasoningEfforts, levels)
    const model = (await catalog()).models.find(m => m.id === id)
    assert.deepEqual(model.reasoningEfforts, levels)
    assert.deepEqual(effortOptionsForModel(model).map(o => o.value), ['', ...levels.slice(1)])
    const disk = JSON.parse(readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8'))
    assert.deepEqual(disk.entries[manifest.id].models[0].reasoningEfforts, levels)
  } finally {
    core.dispose()
    await adapter.dispose()
  }
}))

// Serve the two JSON sections and a profile variable via config get. Mark any
// other command (including ACP) before it can read stdin or open a session.
function hermesConfigCli(dir, marker) {
  const script = join(dir, 'config.cjs')
  writeFileSync(script, `
    const fs = require('node:fs')
    const { join } = require('node:path')
    const [command, action, section, ...flags] = process.argv.slice(1)
    if (require('node:path').basename(command) !== 'config' || action !== 'get'
      || !['providers', 'custom_providers', 'EXAMPLE_API_KEY'].includes(section)
      || !flags.includes('--json') || !flags.includes('--raw')) {
      fs.writeFileSync(process.env.BAD_COMMAND, 'unexpected command')
      process.exit(1)
    }
    try {
      const cfg = JSON.parse(fs.readFileSync(join(process.env.HERMES_HOME, 'config.yaml'), 'utf8'))
      fs.writeFileSync(1, JSON.stringify(cfg[section] ?? null))
    } catch {
      fs.writeFileSync(2, 'private-config-error')
      process.exitCode = 1
    }
    process.exit()
  `)
  return {
    INFINITE_CODE_HERMES_BIN: process.execPath, BAD_COMMAND: marker,
    NODE_OPTIONS: '--require="' + script.replaceAll('\\', '/') + '"',
  }
}

test('Hermes catalog reads only local model IDs and never launches ACP, including with a missing or broken cache', withTemp(async dir => {
  const marker = join(dir, 'spawned')
  const env = { HERMES_HOME: dir, ...hermesConfigCli(dir, marker) }
  const manifest = createHarnessRegistry().get('hermes-acp')
  const warnings = []
  let now = 0
  let probes = 0
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, dataDir: dir, home: dir, env,
    clock: () => now,
    discoverFn: (manifest, opts) => {
      probes++
      assert.ok(!JSON.stringify(opts).includes('private-'), 'only filtered model data may reach discovery')
      return probeHarnessCatalog(manifest, opts)
    },
    log: { warn: (...args) => warnings.push(args) },
  })
  const cache = join(dir, 'provider_models_cache.json')
  const probe = async () => {
    const entry = await svc.refreshOne(manifest.id, { force: true })
    assert.doesNotMatch(readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8') + JSON.stringify(warnings), /private-/)
    return entry
  }
  try {
    writeFileSync(join(dir, 'config.yaml'), 'model: private-config\n')
    const empty = await probe()
    assert.equal(empty.state, 'unknown')
    assert.deepEqual(empty.models, [])
    writeFileSync(join(dir, 'auth.json'), '{"value":"private-auth"')
    writeFileSync(cache, '{"private-cache":')
    assert.deepEqual((await probe()).models, [])
    const endpoint = 'https://example.com/'
    writeFileSync(cache, JSON.stringify({
      example: { models: ['alpha', 'beta', { raw: 'private-data' }, 'https://private-model'], fp: 'private-fingerprint' },
      auto: { models: ['vendor/gamma'] },
      [`custom:${endpoint}#private-endpoint`]: { models: ['other'] },
    }))
    const result = await probe()
    assert.equal(result.state, 'unknown', 'local files cannot prove login')
    assert.deepEqual(result.models.map(m => m.id), ['vendor/gamma', 'example:alpha', 'example:beta'])
    assert.equal(result.models.some(m => m.isDefault), false)
    svc.recordExternalModels(manifest.id, 'hermes', [
      { id: 'example:beta', reasoningEfforts: ['high'] }, { id: 'custom:example:other' },
    ])
    now += 1001
    const refreshed = await probe()
    assert.equal(probes, 4)
    assert.equal(refreshed.checkedAt, now)
    assert.deepEqual(refreshed.models.find(m => m.id === 'example:beta').reasoningEfforts, ['high'])
    assert.ok(refreshed.models.some(m => m.id === 'custom:example:other'))
    writeFileSync(join(dir, 'config.yaml'), '{}')
    writeFileSync(cache, JSON.stringify({ example: { models: ['beta', 'new'] } }))
    const changed = await probe()
    assert.notEqual(changed.authFingerprint, refreshed.authFingerprint)
    assert.deepEqual(changed.models.map(m => [m.id, m.reasoningEfforts]), [['example:beta', ['high']], ['example:new', undefined]])
    assert.equal(existsSync(marker), false)
  } finally {
    svc.dispose()
  }
}))

async function customCatalogFixture(dir, t, handle, options = {}) {
  const server = createServer(handle)
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => { server.close(); server.closeAllConnections() })
  const root = join(dir, 'home')
  const profile = join(root, 'profiles', 'team')
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(root, 'active_profile'), 'team')
  const marker = join(dir, 'unexpected')
  const manifest = createHarnessRegistry().get('hermes-acp')
  const env = { HERMES_HOME: root, ...hermesConfigCli(dir, marker) }
  const warnings = []
  let now = 0
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, dataDir: dir, home: dir, env, clock: () => now,
    log: { warn: (...args) => warnings.push(args) }, ...options,
  })
  t.after(() => svc.dispose())
  const refresh = async (opts) => {
    const entry = await svc.refreshOne(manifest.id, opts)
    const disk = readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8')
    assert.doesNotMatch(JSON.stringify([entry, warnings]) + disk, /private-|https?:|127\.0\.0\.1|feedfacecafebeef/)
    assert.equal(existsSync(marker), false, 'no ACP or interactive CLI commands')
    assert.equal(existsSync(join(profile, 'state.db')), false)
    return entry.models.map(m => m.id)
  }
  return {
    svc, refresh, profile, env, manifest, advance: ms => { now += ms },
    base: 'http://127.0.0.1:' + server.address().port,
    configure: config => writeFileSync(join(profile, 'config.yaml'), JSON.stringify(config)),
  }
}

test('Hermes named providers discover new models on manual refresh and TTL polling without an ACP session', withTemp(async (dir, t) => {
  const requests = []
  const models = ['vendor/first']
  const { svc, base, configure, refresh, advance, env, manifest } = await customCatalogFixture(dir, t, (req, res) => {
    requests.push([req.method, req.url, req.headers.authorization, req.headers['x-api-key'], req.headers['anthropic-version']])
    const ids = req.url === '/legacy/v1/models' ? models : req.url === '/other/models' ? ['beta'] : null
    if (!ids) return res.writeHead(404).end()
    res.end(JSON.stringify({ data: ids.map(id => ({ id, description: 'private-text' })) }))
  })
  env.EXAMPLE_API_KEY = 'private-shadowed'
  configure({
    EXAMPLE_API_KEY: 'private-bearer',
    custom_providers: [{ name: 'Demo GW', base_url: base + '/legacy/', api_key: 'private-header', api_mode: 'anthropic_messages' }],
    providers: {
      acme: { name: 'Display Name', base_url: base + '/other/v1', key_env: 'EXAMPLE_API_KEY' },
      hidden: { enabled: false, base_url: base, api_key: 'private-disabled' },
      local: { discover_models: false, api: base, default_model: 'declared' },
    },
  })
  assert.deepEqual((await refresh()).sort(), ['custom:acme:beta', 'custom:demo-gw:vendor/first', 'custom:local:declared'])
  assert.deepEqual(requests.sort(), [
    ['GET', '/legacy/models', undefined, 'private-header', '2023-06-01'],
    ['GET', '/legacy/v1/models', undefined, 'private-header', '2023-06-01'],
    ['GET', '/other/models', 'Bearer private-bearer', undefined, undefined],
    ['GET', '/other/v1/models', 'Bearer private-bearer', undefined, undefined],
  ])
  models.push('vendor/new')
  advance(20_000)
  assert.deepEqual(svc.pollAuthChanges(), [])
  assert.equal((await refresh({ revalidate: true })).includes('custom:demo-gw:vendor/new'), false)
  assert.equal(requests.length, 4)
  assert.ok((await refresh({ force: true })).includes('custom:demo-gw:vendor/new'))
  await refresh({ force: true })
  models.push('vendor/next')
  for (let i = 0; i < 29; i++) {
    advance(20_000)
    assert.deepEqual(svc.pollAuthChanges(), [])
  }
  assert.equal(requests.length, 8)
  advance(20_000)
  assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
  assert.ok((await refresh()).includes('custom:demo-gw:vendor/next'))
  assert.equal(requests.length, 12)
}))

test('Hermes named discovery combines a partial live listing with one unambiguous cache row', withTemp(async (dir, t) => {
  const cached = Array.from({ length: 20 }, (_, i) => 'vendor/model-' + i)
  const live = [...cached.slice(0, 9), 'vendor/new']
  const { base, profile, configure, refresh } = await customCatalogFixture(dir, t, (req, res) => {
    if (req.url !== '/models') return res.writeHead(401).end()
    res.end(JSON.stringify({ data: live.map(id => ({ id })) }))
  })
  configure({ providers: {
    example: { api: base, api_key: 'private-credential' },
    acme: { base_url: base + '/shared', api_key: 'private-acme' },
    local: { base_url: base + '/shared', api_key: 'private-local' },
    gateway: { base_url: base + '/rotated', api_key: 'private-rotated' },
  } })
  writeFileSync(join(profile, 'provider_models_cache.json'), JSON.stringify({
    [`custom:${base}#private-fp`]: { models: cached },
    [`custom:${base}/shared#private-fp`]: { models: ['private-shared'] },
    [`custom:${base}/rotated#private-one`]: { models: ['private-one'] },
    [`custom:${base}/rotated#private-two`]: { models: ['private-two'] },
  }))
  assert.deepEqual(await refresh(), [...cached, 'vendor/new'].map(id => 'custom:example:' + id))
}))

test('Hermes named endpoint failures keep cached and last known models without exposing credentials', withTemp(async (dir, t) => {
  let mode = 'unauthorized'
  let calls = 0
  const { base, profile, configure, refresh, advance, env, manifest } = await customCatalogFixture(dir, t, (req, res) => {
    calls++
    if (mode === 'timeout') return
    if (mode === 'unauthorized') return res.writeHead(401).end('private-unauthorized')
    res.end(JSON.stringify({ data: [{ id: 'live' }, { id: 'private-credential' }, { id: base }, { id: 'feedfacecafebeef' }] }))
  }, { timeoutMs: 1200 })
  const config = { custom_providers: [{ name: 'example', base_url: base + '/v1/', api_key: 'private-credential' }] }
  configure(config)
  const cache = join(profile, 'provider_models_cache.json')
  const save = (at) => writeFileSync(cache, JSON.stringify({
    [`custom:${base}/v1#feedfacecafebeef`]: { at, fp: 'feedfacecafebeef', models: ['previous', 'private-credential', base] },
    [`custom:${base}/other#private-fp`]: { models: ['private-other'] },
    example: { models: ['canonical'] },
  }))
  save(1)
  const fp = authFingerprintFor(manifest, { env })
  assert.deepEqual(await refresh(), ['example:canonical', 'custom:example:previous'])
  assert.ok(calls > 0)
  save(2)
  assert.equal(authFingerprintFor(manifest, { env }), fp)
  mode = 'live'
  advance(2000)
  assert.ok((await refresh({ force: true })).includes('custom:example:live'))
  mode = 'timeout'
  advance(2000)
  const before = calls
  writeFileSync(join(profile, 'auth.json'), '{"account":"edited"}')
  const stale = await refresh({ force: true })
  assert.ok(calls > before)
  assert.deepEqual(stale.sort(), ['custom:example:live', 'custom:example:previous', 'example:canonical'])
  writeFileSync(join(profile, 'config.yaml'), 'private-broken-config')
  assert.deepEqual((await refresh({ force: true })).sort(), stale, 'config read failure must preserve known models')
  const other = join(env.HERMES_HOME, 'profiles', 'other')
  mkdirSync(other)
  writeFileSync(join(other, 'config.yaml'), JSON.stringify(config))
  writeFileSync(join(env.HERMES_HOME, 'active_profile'), 'other')
  mode = 'unauthorized'
  assert.deepEqual(await refresh({ force: true }), [], 'a profile switch must never inherit the previous catalog')
}))

test('Hermes keeps failed provider models across restart only for the same profile', withTemp(async (dir, t) => {
  let available = true
  const fixture = await customCatalogFixture(dir, t, (req, res) => {
    if (!available) return res.writeHead(401).end()
    res.end(JSON.stringify({ data: [{ id: 'known' }] }))
  })
  const { svc, base, profile, env, manifest, configure, refresh } = fixture
  const config = { custom_providers: [{ name: 'example', base_url: base }] }
  configure(config)
  assert.deepEqual(await refresh(), ['custom:example:known'])
  svc.dispose()
  writeFileSync(join(profile, 'auth.json'), '{"account":"changed"}')
  available = false
  const create = () => createHarnessDiscoveryService({ registry: { list: () => [manifest] }, dataDir: dir, home: dir, env })
  let restarted = create()
  try {
    assert.deepEqual((await restarted.refreshOne(manifest.id, { force: true })).models.map(m => m.id), ['custom:example:known'])
  } finally { restarted.dispose() }
  const other = join(env.HERMES_HOME, 'profiles', 'other')
  mkdirSync(other)
  writeFileSync(join(other, 'config.yaml'), JSON.stringify(config))
  writeFileSync(join(env.HERMES_HOME, 'active_profile'), 'other')
  restarted = create()
  try {
    assert.deepEqual((await restarted.refreshOne(manifest.id, { force: true })).models, [])
  } finally { restarted.dispose() }
}))

function writeHermesProfile(base, model) {
  mkdirSync(base, { recursive: true })
  writeFileSync(join(base, 'config.yaml'), '')
  writeFileSync(join(base, 'provider_models_cache.json'), JSON.stringify({ example: { models: [model] } }))
}

for (const change of ['removed', 'replaced']) {
  test('Hermes saves one provider snapshot when the open cache is ' + change, withTemp(async (dir, t) => {
    const manifest = createHarnessRegistry().get('hermes-acp')
    const home = fs.realpathSync.native(dir)
    const env = { HERMES_HOME: home, INFINITE_CODE_HERMES_BIN: stubCli(dir, 'hermes') }
    const cache = join(home, 'provider_models_cache.json')
    const saved = join(home, 'original')
    const replacement = join(home, 'replacement')
    writeHermesProfile(home, 'final')
    writeFileSync(replacement, '{"example":{"models":["intermediate"]}}')
    const fingerprint = () => authFingerprintFor(manifest, { env, home })
    const original = fingerprint()
    let now = 0
    const svc = createHarnessDiscoveryService({
      registry: { list: () => [manifest] }, dataDir: dir, env, home, clock: () => now,
    })
    const check = (model, fp) => {
      const disk = JSON.parse(readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8'))
      for (const entry of [disk.entries[manifest.id], svc.getEntry(manifest.id)]) {
        assert.equal(entry.authFingerprint, fp)
        assert.deepEqual(entry.models.map(m => m.id), ['example:' + model])
      }
    }
    try {
      const { openSync } = fs
      let opens = 0
      t.mock.method(fs, 'openSync', (path, ...args) => {
        const first = path === cache && ++opens === 1
        const fd = openSync(path, ...args)
        if (first) {
          fs.renameSync(cache, saved)
          if (change === 'replaced') fs.renameSync(replacement, cache)
        }
        return fd
      })
      syncBuiltinESMExports()
      try {
        await svc.refreshOne(manifest.id)
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
        fs.renameSync(saved, cache)
      }
      assert.equal(fingerprint(), original)
      check('final', original)
      assert.equal(opens, 1)
      while (now < 1_200_000) {
        now += 20_000
        assert.deepEqual(svc.pollAuthChanges(), [])
      }
      await svc.refreshOne(manifest.id, { force: true })
      check('final', original)

      // A real later update must still replace the snapshot on poll and on force.
      writeHermesProfile(home, 'polled')
      now += 300_000
      assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
      await nextTurn()
      check('polled', fingerprint())
      writeHermesProfile(home, 'manual')
      await svc.refreshOne(manifest.id, { force: true })
      check('manual', fingerprint())
    } finally {
      svc.dispose()
    }
  }))
}

test('Hermes keeps a missing provider snapshot empty until the next observation', withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: stubCli(dir, 'hermes') }
  const fingerprint = () => authFingerprintFor(manifest, { env, home: dir })
  const missing = fingerprint()
  let now = 0
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, env, home: dir, clock: () => now,
    discoverFn: (...args) => {
      if (!now) writeFileSync(join(dir, 'provider_models_cache.json'), '{"example":{"models":["later"]}}')
      return probeHarnessCatalog(...args)
    },
  })
  try {
    const first = await svc.refreshOne(manifest.id)
    assert.equal(first.authFingerprint, missing)
    assert.deepEqual(first.models, [])
    now = 300_000
    assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
    await nextTurn()
    assert.equal(svc.getEntry(manifest.id).authFingerprint, fingerprint())
    assert.deepEqual(svc.getCachedModels().map(m => m.id), ['example:later'])
  } finally {
    svc.dispose()
  }
}))

test('Hermes resolves relative homes from the engine workspace for discovery and fingerprints', withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const workspaceDir = join(dir, 'workspace')
  const team = join(workspaceDir, 'profiles', 'team')
  writeHermesProfile(team, 'team-model')
  const env = { HERMES_HOME: 'profiles/team', INFINITE_CODE_HERMES_BIN: stubCli(dir, 'hermes') }
  const expected = authFingerprintFor(manifest, { env: { HERMES_HOME: team } })
  const opts = { cwd: workspaceDir, env, home: dir }
  const direct = await probeHarnessCatalog(manifest, opts)
  assert.deepEqual(direct.models.map(m => m.id), ['example:team-model'])
  assert.equal(authFingerprintFor(manifest, opts), expected)
  const svc = createHarnessDiscoveryService({ registry: { list: () => [manifest] }, workspaceDir, env, home: dir })
  try {
    const entry = await svc.refreshOne(manifest.id)
    assert.deepEqual(entry.models, direct.models)
    assert.equal(entry.authFingerprint, expected)
  } finally {
    svc.dispose()
  }
}))

test('Hermes expands environment variables before tilde for the catalog and its fingerprint', withTemp(async dir => {
  const workspace = join(dir, 'workspace')
  const team = join(workspace, 'profiles', 'team')
  writeHermesProfile(team, 'team-model')
  const inspect = hermesHomeReader(dir, { HOME: dir, ROOT: '~/workspace' })
  const expected = await inspect(team)
  assert.deepEqual(expected.ids, ['example:team-model'])
  for (const prefix of ['$HOME/workspace', '${HOME}/workspace', '~/workspace', '${ROOT}']) {
    assert.deepEqual(await inspect(prefix + '/profiles/team'), expected, prefix)
  }
}))

test('Hermes refuses a symlink followed by .. when folding it would select another profile', withTemp(async (dir, t) => {
  const workspace = join(dir, 'workspace')
  const outside = join(dir, 'outside')
  const team = join(workspace, 'profiles', 'team')
  writeHermesProfile(team, 'workspace-model')
  writeHermesProfile(join(outside, 'profiles', 'team'), 'outside-model')
  mkdirSync(join(workspace, 'plain'))
  mkdirSync(join(outside, 'child'))
  symlinkSync(join(outside, 'child'), join(workspace, 'link'), 'junction')
  const inspect = hermesHomeReader(dir, { HOME: dir }, workspace)
  const rejected = await inspect(join(dir, 'missing'))
  const expected = await inspect(team)
  assert.equal(rejected.ok, false)
  assert.deepEqual(rejected.ids, [])
  assert.deepEqual(expected.ids, ['example:workspace-model'])
  // Keep the literal .. until the directory identity has been checked.
  for (const prefix of [workspace + '/', '', '~/workspace/', '$HOME/workspace/']) {
    assert.deepEqual(await inspect(prefix + 'link/../profiles/team'), rejected)
    assert.deepEqual(await inspect(prefix + 'plain/../profiles/team'), expected)
  }
  // A matching canonical name alone is insufficient if the directory changed.
  const raw = workspace + '/plain/../profiles/team'
  const { statSync } = fs
  t.mock.method(fs, 'statSync', (path, ...args) => statSync(path === raw ? outside : path, ...args))
  syncBuiltinESMExports()
  try {
    assert.deepEqual(await inspect(raw), rejected)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
}))

test('Hermes active_profile selects team and only team authentication changes trigger a reprobe', withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const root = join(dir, '.hermes')
  const team = join(root, 'profiles', 'team')
  const env = { HERMES_HOME: root, INFINITE_CODE_HERMES_BIN: stubCli(dir, 'hermes') }
  const fingerprint = () => authFingerprintFor(manifest, { env, home: dir })
  writeHermesProfile(root, 'main-model')
  writeHermesProfile(team, 'team-model')
  writeFileSync(join(root, 'active_profile'), 'team\n')
  writeFileSync(join(team, 'auth.json'), '{"account":"first"}')
  const initial = fingerprint()
  let now = 0
  const calls = []
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, env, home: dir, clock: () => now,
    discoverFn: (...args) => { calls.push(now); return probeHarnessCatalog(...args) },
  })
  try {
    await svc.refreshAll()
    assert.deepEqual(svc.getCachedModels().map(m => m.id), ['example:team-model'])
    now = 300_000
    writeFileSync(join(root, 'auth.json'), '{"account":"other"}')
    assert.equal(fingerprint(), initial)
    assert.deepEqual(svc.pollAuthChanges(), [])
    writeFileSync(join(team, 'auth.json'), '{"account":"third"}')
    assert.notEqual(fingerprint(), initial)
    assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
    await nextTurn()
    assert.deepEqual(calls, [0, 300_000])
    assert.equal(svc.getEntry(manifest.id).authFingerprint, fingerprint())
    assert.equal(svc.getEntry(manifest.id).checkedAt, now)
    now += 300_000
    assert.deepEqual(svc.pollAuthChanges(), [])
    writeFileSync(join(root, 'active_profile'), 'default')
    assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
    await nextTurn()
    assert.deepEqual(calls, [0, 300_000, 600_000])
    assert.deepEqual(svc.getCachedModels().map(m => m.id), ['example:main-model'])
  } finally {
    svc.dispose()
  }
}))

test('Hermes follows the suffixed default home and fingerprints switches between identical profiles', withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const root = process.platform === 'win32' ? join(dir, 'AppData', 'Local', 'hermes') : join(dir, '.hermes')
  const env = { INFINITE_CODE_HERMES_BIN: stubCli(dir, 'hermes') }
  const fingerprint = () => authFingerprintFor(manifest, { env, home: dir })
  const model = async () => (await probeHarnessCatalog(manifest, { env, home: dir })).models[0]?.id
  writeHermesProfile(root, 'main-model')
  writeHermesProfile(root + '-dev', 'dev-model')
  writeHermesProfile(join(root, 'profiles', 'team'), 'shared-model')
  writeHermesProfile(join(root, 'profiles', 'other'), 'shared-model')
  const active = join(root, 'active_profile')
  writeFileSync(active, '\uFEFFTeam\n')
  assert.equal(await model(), 'example:shared-model')
  const team = fingerprint()
  writeFileSync(active, 'other')
  assert.notEqual(fingerprint(), team)
  assert.equal(await model(), 'example:shared-model')
  env.HERMES_DATA_DIR_SUFFIX = '-dev'
  assert.equal(await model(), 'example:dev-model')
  const dev = fingerprint()
  writeFileSync(join(root + '-dev', 'auth.json'), '{}')
  assert.notEqual(fingerprint(), dev)
}))

for (const suffix of [' Work', ' ']) {
  test('Hermes preserves literal default directory suffix ' + JSON.stringify(suffix), { skip: process.platform === 'win32' }, withTemp(async dir => {
    const manifest = createHarnessRegistry().get('hermes-acp')
    const env = { HERMES_DATA_DIR_SUFFIX: suffix, INFINITE_CODE_HERMES_BIN: stubCli(dir, 'hermes') }
    const target = join(dir, '.hermes' + suffix)
    const trimmed = join(dir, '.hermes' + suffix.trim())
    writeHermesProfile(target, 'literal')
    writeHermesProfile(trimmed, 'trimmed')
    const opts = { env, home: dir }
    const real = fs.realpathSync.native(target)
    assert.ok(resolveHermesDiscoveryHome(opts) === real, 'the selected directory must include the literal suffix')
    assert.deepEqual((await probeHarnessCatalog(manifest, opts)).models.map(m => m.id), ['example:literal'])
    const fp = authFingerprintFor(manifest, opts)
    assert.equal(fp, authFingerprintFor(manifest, { ...opts, hermesHome: real }))
    writeFileSync(join(trimmed, 'auth.json'), '{"account":"other"}')
    assert.equal(authFingerprintFor(manifest, opts), fp)
    writeFileSync(join(target, 'auth.json'), '{"account":"selected"}')
    assert.notEqual(authFingerprintFor(manifest, opts), fp)
  }))
}

test('Hermes explicit profile overrides active_profile and unsafe selectors never read another directory', withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const root = join(dir, 'custom-home')
  const pinned = join(root, 'profiles', 'pinned')
  const env = { HERMES_HOME: pinned, INFINITE_CODE_HERMES_BIN: stubCli(dir, 'hermes') }
  const probe = async (...args) => {
    const target = { ...manifest, launch: { ...manifest.launch, args: ['acp', ...args] } }
    return (await probeHarnessCatalog(target, { env, home: dir })).models[0]?.id
  }
  writeHermesProfile(root, 'root-model')
  writeHermesProfile(pinned, 'pinned-model')
  writeHermesProfile(join(root, 'profiles', 'team'), 'team-model')
  const active = join(root, 'active_profile')
  writeFileSync(active, 'team')
  assert.equal(await probe(), 'example:pinned-model')
  assert.equal(await probe('-p', 'Team'), 'example:team-model')
  assert.equal(await probe('--profile=default'), 'example:root-model')
  env.HERMES_HOME = root
  assert.equal(await probe('--profile', 'pinned'), 'example:pinned-model')
  mkdirSync(join(root, 'profiles', '.deleted'))
  writeFileSync(join(root, 'profiles', '.deleted', 'team'), '')
  for (const name of ['team', '..', '../profiles/pinned', 'missing', 'team/../../profiles/pinned']) {
    assert.equal(await probe('--profile', name), undefined)
    writeFileSync(active, name)
    assert.equal(await probe(), undefined)
  }
  if (process.platform !== 'win32') {
    symlinkSync(root, join(root, 'profiles', 'outside'), 'dir')
    writeFileSync(active, 'outside')
    assert.equal(await probe(), undefined)
  }
}))

test('pinned Hermes homes reject deleted profiles, markerless directories and symlink escapes', withTemp(async (dir, t) => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const root = join(dir, 'home')
  const profiles = join(root, 'profiles')
  const pinned = join(profiles, 'team')
  const env = { HERMES_HOME: pinned, INFINITE_CODE_HERMES_BIN: stubCli(dir, 'hermes') }
  const probe = () => probeHarnessCatalog(manifest, { env, home: dir })
  const fingerprint = () => authFingerprintFor(manifest, { env, home: dir })
  writeHermesProfile(root, 'root-model')
  writeHermesProfile(pinned, 'old-model')
  // Exercise the same directory identity on case-sensitive test volumes too.
  for (const variant of ['Profiles', 'PROFILES']) {
    const alias = join(root, variant)
    if (!existsSync(alias)) symlinkSync(profiles, alias, 'junction')
  }
  writeFileSync(join(root, 'active_profile'), 'default')
  const valid = fingerprint()
  assert.equal((await probe()).models[0].id, 'example:old-model')
  env.HERMES_HOME = pinned + '/.'
  assert.equal((await probe()).models[0].id, 'example:old-model')
  assert.equal(fingerprint(), valid)
  env.HERMES_HOME = join(root, 'Profiles', 'team')
  assert.equal((await probe()).models[0].id, 'example:old-model')
  assert.equal(fingerprint(), valid)
  // Simulate distinct directories even on a case-insensitive volume.
  const { statSync } = fs
  const variant = join(root, 'Profiles')
  t.mock.method(fs, 'statSync', (path, ...args) => statSync(path === variant ? root : path, ...args))
  syncBuiltinESMExports()
  try {
    assert.deepEqual((await probe()).models, [])
    assert.notEqual(fingerprint(), valid)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  env.HERMES_HOME = pinned
  mkdirSync(join(profiles, '.deleted'))
  writeFileSync(join(profiles, '.deleted', 'team'), '')
  const invalid = fingerprint()
  assert.notEqual(invalid, valid)
  const assertRejected = async path => {
    // Keep the raw suffix until discovery. join() would remove it in the fixture.
    for (const suffix of ['', '/.']) {
      env.HERMES_HOME = path + suffix
      const result = await probe()
      assert.deepEqual(result.models, [])
      assert.equal(result.ok, false)
      assert.equal(fingerprint(), invalid)
    }
  }
  await assertRejected(pinned)
  await assertRejected(join(root, 'Profiles', 'team'))
  writeFileSync(join(pinned, 'auth.json'), '{}')
  assert.equal(fingerprint(), invalid)
  env.HERMES_HOME = join(profiles, 'markerless')
  mkdirSync(env.HERMES_HOME)
  writeFileSync(join(env.HERMES_HOME, 'provider_models_cache.json'), '{"example":{"models":["stale"]}}')
  await assertRejected(env.HERMES_HOME)
  if (process.platform !== 'win32') {
    env.HERMES_HOME = join(profiles, 'escape')
    symlinkSync(root, env.HERMES_HOME, 'dir')
    await assertRejected(env.HERMES_HOME)
    await assertRejected(join(root, 'PROFILES', 'escape'))
  }
}))

function hermesHomeReader(dir, extraEnv = {}, cwd = dir) {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const env = { ...extraEnv, INFINITE_CODE_HERMES_BIN: stubCli(dir, 'hermes') }
  const opts = { env, home: dir, cwd }
  return async path => {
    env.HERMES_HOME = path
    const { ok, models } = await probeHarnessCatalog(manifest, opts)
    return { ok, ids: models.map(m => m.id), fingerprint: authFingerprintFor(manifest, opts) }
  }
}

test('Hermes directory aliases cannot bypass pinned profile checks or change their fingerprints', withTemp(async dir => {
  const inspect = hermesHomeReader(dir)
  const root = join(dir, 'home')
  const profiles = join(root, 'profiles')
  const team = join(profiles, 'team')
  const members = join(root, 'members')
  const external = join(dir, 'ext-members')
  const direct = join(dir, 'direct')
  const outside = join(dir, 'outside')
  const sub = join(team, 'sub')
  writeHermesProfile(team, 'team-sample')
  writeHermesProfile(sub, 'sub-sample')
  writeHermesProfile(outside, 'outside-sample')
  symlinkSync(profiles, members, 'junction')
  symlinkSync(profiles, external, 'junction')
  symlinkSync(team, direct, 'junction')
  symlinkSync(outside, join(profiles, 'escape'), 'junction')
  const valid = await inspect(team)
  assert.equal(valid.ids[0], 'example:team-sample')
  const aliases = [join(members, 'team'), join(external, 'team'), direct]
  for (const alias of aliases) assert.deepEqual(await inspect(alias), valid)
  assert.equal((await inspect(sub)).ids[0], 'example:sub-sample')
  mkdirSync(join(profiles, '.deleted'))
  writeFileSync(join(profiles, '.deleted', 'team'), '')
  const rejected = await inspect(team)
  assert.equal(rejected.ok, false)
  assert.deepEqual(rejected.ids, [])
  assert.notEqual(rejected.fingerprint, valid.fingerprint)
  for (const alias of [...aliases, join(members, 'escape'), join(external, 'escape'), sub]) {
    assert.deepEqual(await inspect(alias), rejected)
  }
}))

test('Hermes checks profile ancestors before intermediate symlinks can hide a deleted owner', withTemp(async dir => {
  const inspect = hermesHomeReader(dir)
  const profiles = join(dir, 'home', 'profiles')
  const team = join(profiles, 'team')
  const linked = join(profiles, 'linked')
  const outside = join(dir, 'outside')
  const deleted = join(profiles, '.deleted')
  writeHermesProfile(team, 'team-sample')
  writeHermesProfile(join(outside, 'sub'), 'outside-sample')
  symlinkSync(outside, linked, 'junction')
  symlinkSync(outside, join(team, 'extra'), 'junction')
  symlinkSync(profiles, join(dir, 'members'), 'junction')
  symlinkSync(team, join(dir, 'direct'), 'junction')
  symlinkSync(linked, join(dir, 'indirect'), 'junction')
  mkdirSync(deleted)
  writeFileSync(join(deleted, 'team'), '')
  writeFileSync(join(deleted, 'linked'), '')
  const rejected = await inspect(team)
  assert.equal(rejected.ok, false)
  assert.deepEqual(rejected.ids, [])
  assert.notEqual((await inspect(join(outside, 'sub'))).fingerprint, rejected.fingerprint)
  for (const path of [
    join(linked, 'sub'), join(team, 'extra', 'sub'), join(dir, 'indirect', 'sub'),
    join(dir, 'members', 'team', 'extra', 'sub'), join(dir, 'direct', 'extra', 'sub'),
  ]) assert.deepEqual(await inspect(path), rejected)
  rmSync(join(deleted, 'linked'))
  assert.deepEqual(await inspect(join(linked, 'sub')), rejected)
  // The named profiles container itself must not redirect outside its root.
  const alias = join(dir, 'alias-home', 'profiles')
  mkdirSync(join(dir, 'alias-home'))
  symlinkSync(dir, alias, 'junction')
  assert.deepEqual(await inspect(join(alias, 'outside', 'sub')), rejected)
}))

test('Hermes pinned name case variants must identify the same directory on either filesystem', withTemp(async (dir, t) => {
  const inspect = hermesHomeReader(dir)
  const profiles = join(fs.realpathSync.native(dir), 'home', 'profiles')
  const team = join(profiles, 'team')
  const variant = join(profiles, 'Team')
  const other = join(profiles, 'other')
  writeHermesProfile(team, 'team-sample')
  writeHermesProfile(other, 'other-sample')
  const shared = existsSync(variant)
  if (!shared) writeHermesProfile(variant, 'distinct-sample')
  const valid = await inspect(team)
  const rejected = await inspect(join(profiles, 'missing'))
  assert.equal(valid.ids[0], 'example:team-sample')
  assert.equal(rejected.ok, false)
  assert.deepEqual(await inspect(variant), shared ? valid : rejected)
  // Also exercise the opposite volume behavior using real directory stats.
  const { lstatSync } = fs
  t.mock.method(fs, 'lstatSync', (path, ...args) => {
    if (path === variant) return lstatSync(shared ? other : team, ...args)
    return lstatSync(path, ...args)
  })
  syncBuiltinESMExports()
  try {
    assert.deepEqual(await inspect(variant), shared ? rejected : valid)
    mkdirSync(join(profiles, '.deleted'))
    writeFileSync(join(profiles, '.deleted', 'team'), '')
    assert.deepEqual(await inspect(variant), rejected)
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  assert.deepEqual(await inspect(variant), rejected)
}))

test('Hermes rejects inaccessible deletion markers for pinned, case alias and active profiles', withTemp(async (dir, t) => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const root = join(dir, 'home')
  const profiles = join(root, 'profiles')
  const team = join(profiles, 'team')
  const variant = join(root, 'Profiles')
  const deleted = join(profiles, '.deleted')
  writeHermesProfile(team, 'team-sample')
  if (!existsSync(variant)) symlinkSync(profiles, variant, 'junction')
  writeFileSync(join(root, 'active_profile'), 'team')
  mkdirSync(deleted)
  const marker = join(fs.realpathSync.native(deleted), 'team')
  const env = { HERMES_HOME: root, INFINITE_CODE_HERMES_BIN: stubCli(dir, 'hermes') }
  const fingerprint = () => authFingerprintFor(manifest, { env, home: dir })
  const valid = fingerprint()
  writeFileSync(marker, '')
  const invalid = fingerprint()
  assert.notEqual(invalid, valid)
  const check = async () => {
    for (const path of [team, join(variant, 'team'), root]) {
      env.HERMES_HOME = path
      const result = await probeHarnessCatalog(manifest, { env, home: dir })
      assert.equal(result.ok, false)
      assert.deepEqual(result.models, [])
      assert.equal(fingerprint(), invalid)
    }
  }
  // Simulate chmod 000 even when the test runner can bypass file permissions.
  const { lstatSync } = fs
  rmSync(marker)
  t.mock.method(fs, 'lstatSync', (path, ...args) => {
    if (path === marker) throw Object.assign(new Error('denied'), { code: 'EACCES' })
    return lstatSync(path, ...args)
  })
  syncBuiltinESMExports()
  try { await check() } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
  rmSync(deleted, { recursive: true })
  writeFileSync(deleted, 'not a directory')
  await check()
}))

test('Hermes local discovery reports reason and checkedAt without masking measured session health', withTemp(async dir => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: stubCli(dir, 'hermes') }
  writeHermesProfile(dir, 'local-model')
  const svc = createHarnessDiscoveryService({ registry: { list: () => [manifest] }, env, home: dir, clock: () => 120 })
  try {
    const discovery = await svc.refreshOne(manifest.id)
    const status = state => harnessStatus({ manifest, env, home: dir, discovery, adapter: { health: () => ({ state, at: 50 }) } })
    const local = status('unknown')
    assert.equal(local.state, 'unknown')
    assert.equal(local.stage, 'local')
    assert.equal(local.checkedAt, 120)
    assert.equal(local.reason, discovery.reason)
    assert.match(local.reason, /登录状态待会话验证/)
    assert.equal(harnessStatus({ manifest, env, discovery }).stage, 'local')
    assert.equal(harnessStatus({ manifest, env, discovery, noEngine: true }).stage, 'static')
    for (const state of ['available', 'needs-auth', 'error']) {
      assert.equal(status(state).state, state)
      assert.equal(status(state).checkedAt, 50)
    }
  } finally {
    svc.dispose()
  }
}))

test('bootstrap queue cannot bypass a poll that won the race for the fourth harness', withTemp(async dir => {
  const codex = createHarnessRegistry().get('codex-acp')
  const bin = stubCli(dir, 'codex')
  const blockers = [1, 2, 3].map(n => ({ id: 'busy-' + n, launch: { command: bin, args: [] } }))
  const env = { CODEX_HOME: dir, INFINITE_CODE_CODEX_BIN: bin }
  const auth = join(dir, 'auth.json')
  const release = Promise.withResolvers()
  const calls = []
  let now = 0
  let occupied = 0
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [...blockers, codex] }, env, home: dir, clock: () => now,
    enabled: true, autoStartDelayMs: -1, watchIntervalMs: 0,
    discoverFn: async m => {
      if (m.id === codex.id) calls.push(now)
      else { occupied++; await release.promise }
      return { ok: true, models: ['model'] }
    },
  })
  try {
    svc.start()
    const bootstrap = svc.refreshAll()
    assert.equal(occupied, 3)
    now = 20_000
    writeFileSync(auth, '{"account":"first"}')
    assert.deepEqual(svc.pollAuthChanges(), [codex.id])
    await nextTurn()
    const first = svc.getEntry(codex.id)
    now = 21_000
    writeFileSync(auth, '{"account":"other"}')
    release.resolve()
    await bootstrap
    assert.deepEqual(calls, [20_000])
    assert.equal(svc.getEntry(codex.id), first)
    now = 319_999
    assert.deepEqual(svc.pollAuthChanges(), [])
    now = 320_000
    assert.deepEqual(svc.pollAuthChanges(), [codex.id])
    await nextTurn()
    assert.deepEqual(svc.pollAuthChanges(), [])
    assert.deepEqual(calls, [20_000, 320_000])
    assert.equal(svc.getEntry(codex.id).authFingerprint, authFingerprintFor(codex, { env, home: dir }))
  } finally {
    release.resolve()
    svc.dispose()
  }
}))

for (const outcome of ['restored unchanged', 'still absent', 'restored with new auth']) {
  test('CLI missing during throttle is rechecked at the deadline: ' + outcome, withTemp(async (dir, t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
    const bin = stubCli(dir, 'local-cli')
    const manifest = { id: 'hermes-acp', launch: { command: bin, args: ['acp'] } }
    const env = { HERMES_HOME: dir, PATH: dir }
    writeHermesProfile(dir, 'local-model')
    const calls = []
    const svc = createHarnessDiscoveryService({
      registry: { list: () => [manifest] }, env, home: dir,
      discoverFn: (...args) => { calls.push(Date.now()); return probeHarnessCatalog(...args) },
    })
    try {
      const initial = await svc.refreshOne(manifest.id)
      const entry = () => svc.getEntry(manifest.id)
      const status = () => harnessStatus({ manifest, env, home: dir, adapter: {}, discovery: entry() })
      assert.equal(status().modelCount, 1)
      t.mock.timers.tick(20_000)
      fs.renameSync(bin, bin + '.away')
      assert.equal(status().installed, false)
      assert.deepEqual(svc.pollAuthChanges(), [])
      assert.equal(entry(), initial)
      assert.equal(svc.getCachedModels().length, 1)
      t.mock.timers.tick(20_000)
      if (outcome === 'restored unchanged') {
        fs.renameSync(bin + '.away', bin)
        assert.equal(status().installed, true)
        assert.equal(status().state, initial.state)
        assert.equal(status().modelCount, 1)
      }
      assert.deepEqual(svc.pollAuthChanges(), [])
      t.mock.timers.tick(259_999)
      assert.equal(entry(), initial)
      if (outcome === 'restored with new auth') {
        fs.renameSync(bin + '.away', bin)
        writeFileSync(join(dir, 'auth.json'), '{"account":"changed"}')
      }
      t.mock.timers.tick(1)
      await nextTurn()
      if (outcome === 'restored unchanged') {
        assert.equal(entry(), initial)
      } else if (outcome === 'still absent') {
        assert.equal(entry().state, 'not-installed')
        assert.equal(entry().checkedAt, 300_000)
        assert.deepEqual(svc.getCachedModels(), [])
      } else {
        assert.equal(status().modelCount, 1)
        assert.notEqual(entry().authFingerprint, initial.authFingerprint)
        assert.equal(entry().authFingerprint, authFingerprintFor(manifest, { env, home: dir }))
      }
      assert.deepEqual(svc.pollAuthChanges(), [])
      assert.deepEqual(calls, outcome === 'restored with new auth' ? [0, 300_000] : [0])
    } finally {
      svc.dispose()
    }
  }))
}

test('an edit during a failed probe survives the failure and automatic retries until the deadline', withTemp(async (dir, t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const manifest = createHarnessRegistry().get('codex-acp')
  const env = { CODEX_HOME: dir, INFINITE_CODE_CODEX_BIN: stubCli(dir, 'codex') }
  const first = Promise.withResolvers()
  const calls = []
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, env, home: dir,
    discoverFn: async () => {
      calls.push(Date.now())
      return calls.length === 1 ? first.promise : { ok: true, models: ['model'] }
    },
  })
  try {
    const initial = svc.refreshOne(manifest.id)
    t.mock.timers.tick(20_000)
    writeFileSync(join(dir, 'auth.json'), '{"account":"new"}')
    assert.deepEqual(svc.pollAuthChanges(), [])
    first.reject(new Error('temporary failure'))
    await assert.rejects(initial, /temporary failure/)
    t.mock.timers.tick(280_000)
    await nextTurn()
    assert.deepEqual(calls, [0, 300_000])
    assert.deepEqual(svc.pollAuthChanges(), [])
    await svc.refreshAll({ revalidate: true })
    assert.deepEqual(calls, [0, 300_000])
  } finally {
    svc.dispose()
  }
}))

test('inFlight joins manual and automatic requests even after the interval expires, then drains one change', withTemp(async (dir, t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const manifest = createHarnessRegistry().get('codex-acp')
  const env = { CODEX_HOME: dir, INFINITE_CODE_CODEX_BIN: stubCli(dir, 'codex') }
  const release = Promise.withResolvers()
  let calls = 0
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, env, home: dir,
    discoverFn: async () => {
      calls++
      await release.promise
      return { ok: true, models: ['model'] }
    },
  })
  try {
    const first = svc.refreshOne(manifest.id)
    const manual = svc.refreshOne(manifest.id, { force: true })
    t.mock.timers.tick(300_001)
    writeFileSync(join(dir, 'auth.json'), '{"account":"new"}')
    const automatic = svc.refreshOne(manifest.id, { revalidate: true })
    assert.deepEqual(svc.pollAuthChanges(), [])
    assert.equal(calls, 1)
    release.resolve()
    const entry = await first
    assert.equal(await manual, entry)
    assert.equal(await automatic, entry)
    t.mock.timers.tick(1)
    await nextTurn()
    assert.equal(calls, 2)
    assert.equal(svc.getEntry(manifest.id).authFingerprint, authFingerprintFor(manifest, { env, home: dir }))
    assert.deepEqual(svc.pollAuthChanges(), [])
  } finally {
    release.resolve()
    svc.dispose()
  }
}))

test('pending timer drains the latest in-flight and throttled edits once without another poll', withTemp(async (dir, t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
  const manifest = createHarnessRegistry().get('codex-acp')
  const env = { CODEX_HOME: dir, INFINITE_CODE_CODEX_BIN: stubCli(dir, 'codex') }
  const edit = value => writeFileSync(join(dir, 'auth.json'), JSON.stringify({ account: value }))
  const release = Promise.withResolvers()
  const calls = []
  const svc = createHarnessDiscoveryService({
    registry: { list: () => [manifest] }, env, home: dir, minReprobeIntervalMs: 60_000,
    discoverFn: async () => {
      calls.push(Date.now())
      await release.promise
      return { ok: true, models: ['model'] }
    },
  })
  try {
    edit(1)
    const initial = svc.refreshOne(manifest.id)
    t.mock.timers.tick(10_000)
    edit(2)
    const joined = svc.refreshOne(manifest.id)
    assert.deepEqual(svc.pollAuthChanges(), [])
    release.resolve()
    const [a, b] = await Promise.all([initial, joined])
    assert.equal(a, b)
    t.mock.timers.tick(10_000)
    edit(3)
    await svc.refreshOne(manifest.id)
    edit(4)
    assert.deepEqual(svc.pollAuthChanges(), [])
    t.mock.timers.tick(39_999)
    assert.deepEqual(calls, [0])
    t.mock.timers.tick(1)
    await nextTurn()
    assert.deepEqual(calls, [0, 60_000])
    assert.equal(svc.getEntry(manifest.id).authFingerprint, authFingerprintFor(manifest, { env, home: dir }))
    t.mock.timers.tick(10_000)
    edit(5)
    assert.deepEqual(svc.pollAuthChanges(), [])
    await svc.refreshOne(manifest.id, { force: true })
    await svc.refreshAll({ force: true })
    assert.deepEqual(calls, [0, 60_000, 70_000])
    t.mock.timers.tick(120_000)
    assert.deepEqual(svc.pollAuthChanges(), [])
    assert.deepEqual(calls, [0, 60_000, 70_000])
    edit(6)
    assert.deepEqual(svc.pollAuthChanges(), [manifest.id])
    await nextTurn()
    edit(7)
    assert.deepEqual(svc.pollAuthChanges(), [])
    // The previous probe has finished, so only this poll can arm the timer.
    t.mock.timers.tick(60_000)
    await nextTurn()
    assert.deepEqual(calls, [0, 60_000, 70_000, 190_000, 250_000])
    assert.deepEqual(svc.pollAuthChanges(), [])
    edit(8)
    assert.deepEqual(svc.pollAuthChanges(), [])
    svc.dispose()
    t.mock.timers.tick(60_000)
    assert.deepEqual(calls, [0, 60_000, 70_000, 190_000, 250_000])
  } finally {
    release.resolve()
    svc.dispose()
  }
}))

test('environment throttle is per harness, cancels reverted edits and permits manual refresh', withTemp(async dir => {
  const manifests = ['hermes-acp', 'codex-acp'].map(id => createHarnessRegistry().get(id))
  const env = {
    HERMES_HOME: dir, CODEX_HOME: dir, INFINITE_CODE_MIN_REPROBE_INTERVAL_MS: '60000',
    INFINITE_CODE_HERMES_BIN: stubCli(dir, 'hermes'), INFINITE_CODE_CODEX_BIN: stubCli(dir, 'codex'),
  }
  let now = 0
  const calls = []
  const svc = createHarnessDiscoveryService({
    registry: { list: () => manifests }, env, home: dir, clock: () => now,
    discoverFn: async m => { calls.push([m.id, now]); return { ok: true, models: ['model'] } },
  })
  try {
    const auth = join(dir, 'auth.json')
    writeFileSync(auth, '{}')
    await svc.refreshAll()
    now = 20_000
    writeFileSync(auth, '{"account":"example"}')
    assert.deepEqual(svc.pollAuthChanges(), [])
    await svc.refreshOne('codex-acp', { force: true })
    now = 60_000
    writeFileSync(auth, '{}')
    assert.deepEqual(svc.pollAuthChanges(), [])
    now = 80_000
    assert.deepEqual(svc.pollAuthChanges(), ['codex-acp'])
    await nextTurn()
    assert.deepEqual(calls, [['hermes-acp', 0], ['codex-acp', 0], ['codex-acp', 20_000], ['codex-acp', 80_000]])
    assert.equal(svc.getEntry('codex-acp').checkedAt, 80_000)
  } finally {
    svc.dispose()
  }
}))

test('automatic effort lookups share the gate across pages and only refresh-harnesses can force', withTemp(async (dir, t) => {
  const manifest = createHarnessRegistry().get('hermes-acp')
  const registry = { list: () => [manifest], get: id => id === manifest.id ? manifest : null }
  const env = { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: stubCli(dir, 'hermes'), INFINITE_CODE_MIN_REPROBE_INTERVAL_MS: '300000' }
  const saved = Object.entries(env).map(([key]) => [key, process.env[key]])
  Object.assign(process.env, env)
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  let now = 0
  t.mock.method(Date, 'now', () => now)
  const calls = []
  const core = createCoreEngine({
    registry, dataDir: join(dir, 'data'), workspaceDir: dir, adapters: { hermes: { models: [] } },
    log: silentLog, clock: () => now,
    discoverHarnessFn: async () => { calls.push(now); return { ok: true, models: ['model'] } },
  })
  try {
    const pages = await Promise.all([import('../frontend/src/lib/api.js?page1'), import('../frontend/src/lib/api.js?page2')])
    const open = async (page, seconds) => {
      now = seconds * 1000
      const catalog = await pages[page].refreshMissingEfforts(manifest.id, ['default'], core.dispatchRpc)
      assert.deepEqual(catalog.models.map(m => m.id), ['model'])
    }
    await open(0, 0)
    await open(0, 60)
    writeFileSync(join(dir, 'auth.json'), '{"account":"changed"}')
    await open(1, 80)
    await core.dispatchRpc('get-model-catalog', { refresh: true, force: true, manual: true })
    assert.deepEqual(calls, [0])
    now = 150_000
    await core.dispatchRpc('refresh-harnesses', { harness: manifest.id, force: true })
    await core.dispatchRpc('refresh-harnesses', { force: true })
    await open(0, 300)
    await open(1, 450)
    assert.deepEqual(calls, [0, 150_000, 450_000])
  } finally {
    core.dispose()
  }
}))

test('createHarnessDiscoveryService caches atomically and detects login after the configured interval', withTemp(async dir => {
  const dataDir = join(dir, 'data')
  const home = join(dir, 'home')
  const bin = join(dir, 'bin')
  const codexHome = join(home, '.codex')
  mkdirSync(codexHome, { recursive: true })
  const codexBin = stubCli(bin, 'codex')
  const manifest = { id: 'codex-acp', name: 'Codex', launch: { command: codexBin, args: [] }, _meta: { 'infinite-code': { engine: 'codex' } } }
  const registry = { list: () => [manifest], get: id => (id === 'codex-acp' ? manifest : null), byEngine: e => (e === 'codex' ? manifest : null) }
  const env = { PATH: bin, CODEX_HOME: codexHome }

  const calls = []
  let now = 10
  const changes = []
  const svc = createHarnessDiscoveryService({
    dataDir,
    registry,
    env,
    home,
    enabled: true,
    autoStartDelayMs: -1,
    watchIntervalMs: 0,
    clock: () => now,
    minReprobeIntervalMs: 40_000,
    log: silentLog,
    onChange: ev => changes.push(ev.harnessId),
    discoverFn: async () => {
      calls.push(now)
      if (calls.length === 1) return { ok: false, state: 'needs-auth', reason: 'not logged in', stage: 'discovery', models: [] }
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

  now += 20_000
  assert.deepEqual(svc.pollAuthChanges(), [])
  now += 20_000
  const triggered = svc.pollAuthChanges()
  assert.deepEqual(triggered, ['codex-acp'])
  await nextTurn()
  assert.deepEqual(calls, [10, 40_010])
  assert.equal(svc.getEntry('codex-acp').checkedAt, 40_010)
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
