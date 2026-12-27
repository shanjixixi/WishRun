// @tier integration @area engine
// Hermes custom provider discovery and the `custom:` prefix of the default model:
//   1. a placeholder key under 8 characters (often the provider's own name) and short header values, numbers included, do
//      not drop `custom:<name>` catalogs or model IDs
//   2. real secrets (8 characters and more, also as a number) and endpoint fingerprints stay out of slugs, model IDs and
//      the cache
//   3. model.provider naming a configured custom provider without `custom:` yields one `custom:<name>:<model>` row,
//      merged with the catalog, not a second `<name>:<model>` row that no session accepts
//   4. an ordinary provider of the same name keeps its own row
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { hermesEndpointFingerprint } from '../src/harness/hermes-custom-models.mjs'
import { createHarnessDiscoveryService, retainHermesRows } from '../src/harness/model-discovery.mjs'
import { createHarnessRegistry } from '../src/harness/registry.mjs'
import { fakeHermes, NO_PYTHON, ordinaryRow } from './helpers/fake-hermes-runtime.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

async function startFixture(t, { providers, defaultPair = null, ordinaryCache = null, liveModels = ['lab/neon', 'lab/argon'] }) {
  const { root: dir, defer } = tempDir(t, 'ic-hermes-custom-')

  const server = createServer((req, res) => {
    if (req.method === 'GET' && (req.url === '/models' || req.url === '/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: liveModels.map(id => ({ id })) }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  defer(() => { server.close(); server.closeAllConnections() })

  const base = `http://127.0.0.1:${server.address().port}`
  const resolvedProviders = typeof providers === 'function' ? providers(base) : providers
  writeFileSync(join(dir, 'providers.json'), JSON.stringify(resolvedProviders))
  writeFileSync(join(dir, 'config.yaml'), 'model: placeholder\n')
  if (ordinaryCache) {
    writeFileSync(join(dir, 'provider_models_cache.json'), JSON.stringify(ordinaryCache))
  }

  const defaultReply = defaultPair
    ? `read -r line; printf '${JSON.stringify(defaultPair)}'`
    : 'read -r line; printf null'
  const bin = fakeHermes(dir, {
    arms: '  config) if [ "$3" = providers ]; then /bin/cat "$ROOT/providers.json"; else printf null; fi ;;',
    defaultReply,
    unexpected: '/usr/bin/touch "$ROOT/unexpected"; exit 1',
  })

  const manifest = createHarnessRegistry().get('hermes-acp')
  return {
    dir,
    // Each scan opens the same on-disk cache in a fresh service.
    async refresh() {
      const svc = createHarnessDiscoveryService({
        registry: { list: () => [manifest] },
        dataDir: dir,
        home: dir,
        env: { HERMES_HOME: dir, INFINITE_CODE_HERMES_BIN: bin, ROOT: dir },
      })
      try {
        const entry = await svc.refreshOne(manifest.id, { force: true })
        assert.equal(existsSync(join(dir, 'unexpected')), false)
        return { entry, disk: readFileSync(join(dir, 'model-catalog-cache.json'), 'utf8') }
      } finally {
        svc.dispose()
      }
    },
  }
}

test('short placeholder api_key matching provider slug and short or numeric headers do not drop custom catalogs', {
  skip: NO_PYTHON,
}, async t => {
  const { refresh } = await startFixture(t, {
    providers: base => ({
      demo: {
        base_url: base,
        api_mode: 'chat_completions',
        api_key: 'demo',
        extra_headers: { 'X-Flag': 1, 'X-Mode': 'on' }, // both occur in the model IDs below
        model: 'lab/neon',
      },
      'demo-gw': {
        base_url: base,
        api_mode: 'anthropic_messages',
        api_key: 'demo',
        model: 'lab/argon-1',
      },
      gateway: {
        base_url: base,
        api_mode: 'chat_completions',
        api_key: 'gateway',
        model: 'lab/neon',
      },
    }),
    liveModels: ['lab/neon', 'lab/argon-1'],
  })

  const { entry } = await refresh()
  const ids = entry.models.map(m => m.id).sort()
  assert.deepEqual(ids, [
    'custom:demo-gw:lab/argon-1',
    'custom:demo-gw:lab/neon',
    'custom:demo:lab/argon-1',
    'custom:demo:lab/neon',
    'custom:gateway:lab/argon-1',
    'custom:gateway:lab/neon',
  ])
})

test('default model pointing to a named custom provider without custom: prefix is normalized and deduplicated', {
  skip: NO_PYTHON,
}, async t => {
  const { refresh } = await startFixture(t, {
    providers: base => ({
      demo: {
        base_url: base,
        api_mode: 'chat_completions',
        api_key: 'demo',
        model: 'lab/neon',
      },
    }),
    defaultPair: ['demo', 'lab/neon'],
    liveModels: ['lab/neon', 'lab/argon'],
  })

  const { entry } = await refresh()
  const ids = entry.models.map(m => m.id)
  assert.ok(!ids.includes('demo:lab/neon'), 'must not emit broken prefix-less custom provider ID')
  assert.deepEqual(ids.filter(id => id === 'custom:demo:lab/neon'), ['custom:demo:lab/neon'])
  assert.deepEqual([...ids].sort(), ['custom:demo:lab/argon', 'custom:demo:lab/neon'])
  const def = entry.models.find(m => m.id === 'custom:demo:lab/neon')
  assert.equal(def?.isDefault, true)
  assert.equal(def?.provider, 'custom:demo')
})

test('real secrets (>= 8 chars) and endpoint fingerprints remain strictly filtered from slugs and models', {
  skip: NO_PYTHON,
}, async t => {
  const secretKey = 'private-credential'
  const secretHdr = 'private-header'
  const fp = hermesEndpointFingerprint(secretKey, { api_mode: 'chat_completions', extra_headers: { Authorization: secretHdr } })
  const { refresh } = await startFixture(t, {
    providers: base => ({
      acme: {
        base_url: base,
        api_mode: 'chat_completions',
        api_key: secretKey,
        extra_headers: { Authorization: secretHdr },
        model: 'lab/neon',
      },
      [secretKey]: {
        base_url: base,
        api_mode: 'chat_completions',
        api_key: secretKey,
        model: 'lab/neon',
      },
    }),
    liveModels: ['lab/neon', secretKey, secretHdr, `bad-${fp}`],
  })

  const { entry, disk } = await refresh()
  assert.deepEqual(entry.models.map(m => m.id), ['custom:acme:lab/neon'])
  const serialized = JSON.stringify(entry) + disk
  assert.doesNotMatch(serialized, new RegExp(`${secretKey}|${secretHdr}|${fp}`))
})

test('a long header value YAML reads as a number is filtered like a string', {
  skip: NO_PYTHON,
}, async t => {
  const { refresh } = await startFixture(t, {
    providers: base => ({
      acme: {
        base_url: base,
        api_mode: 'chat_completions',
        api_key: 'none',
        extra_headers: { 'X-Account': 12345678 },
        model: 'lab/neon',
      },
    }),
    liveModels: ['lab/neon', 'lab/argon', 'lab/12345678'],
  })

  const { entry, disk } = await refresh()
  assert.deepEqual(entry.models.map(m => m.id).sort(), ['custom:acme:lab/argon', 'custom:acme:lab/neon'])
  assert.doesNotMatch(JSON.stringify(entry) + disk, /12345678/)
})

test('an ordinary provider sharing the name is not taken for a custom one', {
  skip: NO_PYTHON,
}, async t => {
  const { refresh } = await startFixture(t, {
    providers: base => ({
      example: {
        base_url: base,
        api_mode: 'chat_completions',
        api_key: 'private-key',
        model: 'proxy/model',
      },
    }),
    defaultPair: ['example', 'canonical'],
    ordinaryCache: {
      example: ordinaryRow('example', ['canonical']),
    },
    liveModels: ['proxy/model'],
  })

  const { entry } = await refresh()
  const canonical = entry.models.find(m => m.id === 'example:canonical')
  assert.ok(canonical, 'canonical default row must stay under canonical provider')
  assert.equal(canonical.isDefault, true)
  assert.ok(entry.models.some(m => m.id === 'custom:example:proxy/model'))
  assert.ok(!entry.models.some(m => m.id === 'custom:example:canonical'))
})

test('built-in providers keep their default even with a cold cache and an identically named custom model', {
  skip: NO_PYTHON,
}, async t => {
  for (const provider of ['openai', 'deepseek']) {
    const { refresh } = await startFixture(t, {
      providers: base => ({ [provider]: { base_url: base, model: 'shared', discover_models: false } }),
      defaultPair: [provider, 'shared'],
    })
    const { entry } = await refresh()
    assert.deepEqual(entry.models.map(m => [m.id, m.provider, Boolean(m.isDefault)]), [
      [`${provider}:shared`, provider, true],
      [`custom:${provider}:shared`, `custom:${provider}`, false],
    ])
  }
})

test('cache cleanup keeps built-in models and only drops exact duplicates of configured custom models', () => {
  const previous = ['openai:shared', 'demo:other', 'demo:shared', 'acme:shared'].map(id => ({ id }))
  const { kept } = retainHermesRows({
    prev: {}, previous, unchanged: true, now: 0, runtimeIds: new Set(),
    named: new Map(['custom:openai', 'custom:demo'].map(slug => [slug, { entries: [], status: 'complete' }])),
    listed: new Set(['custom:openai:shared', 'custom:demo:shared', 'custom:acme:shared']),
  })
  assert.deepEqual(kept.map(m => m.id), ['openai:shared', 'demo:other', 'acme:shared'])
})

test('a prefix-less default row left in the cache is dropped by the next refresh, also when nothing else changed', {
  skip: NO_PYTHON,
}, async t => {
  const { dir, refresh } = await startFixture(t, {
    providers: base => ({
      demo: {
        base_url: base,
        api_mode: 'chat_completions',
        api_key: 'demo',
        model: 'lab/neon',
      },
    }),
    defaultPair: ['demo', 'lab/neon'],
    liveModels: ['lab/neon', 'lab/argon'],
  })

  // First refresh populates authFingerprint & binaryId so a subsequent cache-seeded restart has unchanged=true.
  const first = await refresh()
  const cachePath = join(dir, 'model-catalog-cache.json')
  const poisoned = JSON.parse(first.disk)
  poisoned.entries['hermes-acp'].models.push({
    id: 'demo:lab/neon',
    name: 'lab/neon',
    harness: 'hermes-acp',
    engine: 'hermes',
    provider: 'demo',
    isDefault: true,
  })
  writeFileSync(cachePath, JSON.stringify(poisoned))

  // Re-open discovery service against the poisoned cache with unchanged config/binary.
  const { entry: refreshed, disk } = await refresh()
  const ids = refreshed.models.map(m => m.id)
  assert.equal(first.entry.models.some(m => m.id === 'custom:demo:lab/neon'), true)
  assert.ok(!ids.includes('demo:lab/neon'), 'the prefix-less row left in the cache is dropped')
  assert.ok(!JSON.parse(disk).entries['hermes-acp'].models.some(m => m.id === 'demo:lab/neon'))
  assert.deepEqual([...ids].sort(), ['custom:demo:lab/argon', 'custom:demo:lab/neon'])
})
