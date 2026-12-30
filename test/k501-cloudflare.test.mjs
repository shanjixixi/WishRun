// @tier integration @area server
import test from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from './helpers/temp-dir.mjs'
import { waitUntil, createDeferredGate } from './helpers/deterministic.mjs'
import { fakeProvider } from './helpers/k501.mjs'
import { binaryManager } from '../src/core/remote-access/cloudflared-binary.mjs'
import { cloudflare } from '../src/core/remote-access/cloudflare-api.mjs'
import { tunnelManager } from '../src/core/remote-access/tunnel-manager.mjs'
import { hashPassword } from '../src/auth.mjs'

test('#501 verifies download before launch, single flight and cache integrity', async t => {
  const { root } = tempDir(t, 'ic-k501-bin-')
  const data = Buffer.from('isolated binary')
  let requests = 0
  const opts = { get: async () => { requests++; return Readable.from([data]) },
    artifact: ['linux-amd64', createHash('sha256').update(data).digest('hex')], paths: '' }
  const binary = binaryManager(root, opts)
  const [path, other] = await Promise.all([binary.ensure(), binary.ensure()])
  assert.equal(path, other)
  assert.equal(await binary.ensure(), path)
  assert.equal(requests, 1)
  assert.equal(binary.status().bytes, data.length)
  writeFileSync(path, 'bad')
  await assert.rejects(binary.ensure(), { reason: 'integrity' })
  assert(!existsSync(path))
  await assert.rejects(binaryManager(root, { ...opts, get: async () => Readable.from(['bad']) }).ensure(), { reason: 'integrity' })
  assert.deepEqual(readdirSync(join(root, 'cloudflared')), [])
})

test('#501 token, full NS delegation, API permissions, DNS ownership and reversible switch', async t => {
  const api = await fakeProvider()
  t.after(api.close)
  const cf = cloudflare(api.token, api.options.apiOptions)
  assert.deepEqual(await cf.zones(), [{ id: 'zone1', name: 'example.com', active: true }])
  const resources = {}
  const stage = (prefix = 'desk') => cf.stage({ zoneId: 'zone1', prefix, port: 54321, resources, save: (key, value) => { resources[key] = value } })
  for (const [deny, reason] of [['/zones', 'zones'], ['cfd_tunnel', 'tunnel'], ['dns_records', 'dns']]) {
    api.deny = deny
    await assert.rejects(reason === 'zones' ? cf.zones() : stage(), { reason })
  }
  api.deny = ''
  api.zone.status = 'pending'
  await assert.rejects(stage(), { reason: 'zone' })
  api.zone.status = 'active'
  api.zone.name_servers = ['wrong.example.org']
  await assert.rejects(stage(), { reason: 'ns' })
  api.zone.name_servers = ['ns.example.org']
  api.records.push({ name: 'desk.example.com', type: 'A' })
  await assert.rejects(stage(), { reason: 'conflict' })
  assert.equal(api.records.length, 1)
  api.records.length = 0
  await (await stage()).commit()
  await (await stage()).commit()
  await (await stage('next')).rollback()
  assert.equal(api.records.length, 1)
  assert.equal(api.records[0].name, 'desk.example.com')
  await (await stage('next')).commit()
  assert.deepEqual(api.config.ingress, [{ hostname: 'next.example.com', service: 'http://127.0.0.1:54321' }, { service: 'http_status:404' }])
  assert.deepEqual(api.records.map(r => [r.name, r.content, r.proxied]), [['next.example.com', 't1.cfargotunnel.com', true]])
  assert.equal(api.calls.filter(x => x.method === 'POST' && x.path.endsWith('cfd_tunnel')).length, 1)
  api.config.ingress[0].service = 'http://127.0.0.1:9'
  await assert.rejects(stage('new'), { reason: 'conflict' })
  assert.equal(api.config.ingress[0].service, 'http://127.0.0.1:9')
})

test('#501 auth, child credentials, unexpected exit backoff, stop and restart', async t => {
  const { root, defer } = tempDir(t, 'ic-k501-cf-')
  const api = await fakeProvider()
  defer(api.close)
  const config = { resources: {} }
  const login = { enabled: false, username: 'demo', passwordHash: 'broken' }
  const selection = { zoneId: 'zone1', prefix: 'desk' }
  const gate = createDeferredGate()
  const waits = []
  let color = 'green'
  const make = () => tunnelManager({
    ...api.options, dataDir: root, getAuth: () => login, read: () => config,
    update: patch => Object.assign(config, patch), changed() {}, listenPort: () => 55001,
    probe: async () => ({ color, reason: 'identity' }),
    pause: async (ms, signal) => {
      if (ms === 60_000) return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      waits.push(ms)
      await gate.enter()
    },
  })
  const manager = make()
  defer(() => manager.disconnect())
  defer(() => gate.release())
  assert.throws(() => manager.connect(selection), { reason: 'auth' })
  login.enabled = true
  assert.throws(() => manager.connect(selection), { reason: 'auth' })
  login.passwordHash = await hashPassword('fixture-pass')
  await manager.validate(api.token, new AbortController().signal)
  manager.connect(selection)
  manager.connect(selection)
  await waitUntil(() => manager.status().phase === 'connected')
  const file = api.launches[0].args.at(-1)
  assert.equal(readFileSync(file, 'utf8'), api.secret)
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
  for (const secret of [api.token, api.secret]) assert(!JSON.stringify([api.launches, manager.status(), config]).includes(secret))
  api.children[0].kill('SIGTERM')
  await gate.waitEntered()
  assert.deepEqual(waits, [1000])
  gate.release()
  await waitUntil(() => api.launches.length === 2 && manager.status().phase === 'connected')
  await manager.disconnect()
  assert(!existsSync(file))
  assert.equal(config.stopped, true)
  assert.equal(make().status().phase, 'disconnected')
  color = 'red'
  manager.connect(selection)
  await waitUntil(() => manager.status().phase === 'error')
  assert.equal(manager.status().reason, 'identity')
  assert.equal(api.children.at(-1).signalCode, 'SIGTERM')
})

test('#501 validates both tarball and executable digests', async t => {
  const { root } = tempDir(t, 'ic-k501-tar-')
  const data = Buffer.from('fixture')
  const digest = b => createHash('sha256').update(b).digest('hex')
  const archive = name => {
    const header = Buffer.alloc(512)
    header.write(name)
    header.write(data.length.toString(8).padStart(11, '0'), 124)
    header[156] = 48
    return gzipSync(Buffer.concat([header, data, Buffer.alloc(2048 - data.length)]))
  }
  const binary = (name, expected) => {
    const tgz = archive(name)
    return binaryManager(root, { artifact: ['darwin-arm64.tgz', digest(tgz), expected], get: async () => Readable.from([tgz]), paths: '' })
  }
  await assert.rejects(binary('../cloudflared', digest(data)).ensure(), { reason: 'integrity' })
  await assert.rejects(binary('cloudflared', digest('other')).ensure(), { reason: 'integrity' })
  assert.deepEqual(readFileSync(await binary('cloudflared', digest(data)).ensure()), data)
})

test('#501 executes the fallback fixture, then reaps a process ignoring TERM and deletes its credential', async t => {
  if (process.platform === 'win32') return // POSIX shebang and signal fixture
  const { root, defer } = tempDir(t, 'ic-k501-child-')
  const api = await fakeProvider()
  defer(api.close)
  const config = { resources: {} }
  const marker = join(root, 'started')
  const executable = join(root, 'cloudflared')
  writeFileSync(executable, `#!${process.execPath}
if (process.argv.includes('--version')) console.log('cloudflared version 2026.12.2')
else if (process.argv.includes('--help')) console.log('--token-file')
else {
  const fs = require('node:fs')
  const path = process.argv.at(-1)
  if (!fs.readFileSync(path).length || process.argv.at(-2) !== '--token-file') process.exit(2)
  process.on('SIGTERM', () => {})
  fs.writeFileSync(${JSON.stringify(marker)}, 'ready')
  process.stdin.resume()
  setInterval(() => {}, 60000)
}`, { mode: 0o700 })
  const dataDir = join(root, 'data')
  // The executable itself blocks creation of the cache directory. Never clean up a path we did not create.
  const unavailable = binaryManager(root, { paths: root, get: async () => assert.fail('cache creation must fail first') })
  assert.equal(await unavailable.ensure(), executable)
  assert.equal(unavailable.status().phase, 'system')
  const binary = binaryManager(dataDir, { get: async () => { throw new Error('offline') }, paths: root })
  const auth = { username: 'test', enabled: true, passwordHash: await hashPassword('temporary-login') }
  let child, file
  const manager = tunnelManager({
    ...api.options, dataDir, binary, grace: 80, getAuth: () => auth, read: () => config,
    launch(path, args, options) {
      file = args.at(-1)
      child = spawn(path, args, options)
      return child
    },
    update: patch => Object.assign(config, patch), changed() {}, listenPort: () => 52001,
    probe: async (_, signal) => {
      await waitUntil(() => existsSync(marker), { signal })
      return { color: 'green' }
    },
  })
  defer(() => manager.disconnect())
  await manager.validate(api.token, new AbortController().signal)
  manager.connect({ zoneId: 'zone1', prefix: 'test' })
  await waitUntil(() => manager.status().phase === 'connected')
  assert.equal(binary.status().phase, 'system')
  assert.ok(existsSync(file))
  assert.equal(statSync(join(dataDir, 'auth', 'remote-access')).mode & 0o777, 0o700)
  await manager.disconnect()
  assert.equal(child.signalCode, 'SIGKILL')
  assert(!existsSync(file))
})

test('#501 stop wins during download and a public timeout cannot produce a green state', async t => {
  const { root, defer } = tempDir(t, 'ic-k501-cancel-')
  const api = await fakeProvider()
  defer(api.close)
  const auth = { enabled: true, username: 'demo', passwordHash: await hashPassword('temporary-login') }
  const gate = createDeferredGate()
  const config = { resources: {} }
  const phases = []
  const manager = tunnelManager({
    ...api.options, dataDir: root, getAuth: () => auth, read: () => config, attempts: 1,
    update: patch => Object.assign(config, patch), changed() { phases.push(manager.current().phase) }, listenPort: () => 52001,
    binary: { ensure: () => gate.enter(), status: () => ({}) },
    probe: async () => ({ color: 'red', reason: 'timeout' }),
    pause: async () => {},
  })
  defer(() => manager.disconnect())
  defer(() => gate.release())
  await manager.validate(api.token, new AbortController().signal)
  const selection = { zoneId: 'zone1', prefix: 'test' }
  manager.connect(selection)
  await gate.waitEntered()
  const done = manager.disconnect()
  gate.release()
  await done
  assert.equal(api.launches.length, 0)
  manager.connect(selection)
  await waitUntil(() => manager.current().phase === 'error')
  assert.equal(manager.current().reason, 'timeout')
  assert(!phases.includes('connected'))
  assert.equal(api.records.length, 0)
  assert(api.children.every(c => c.signalCode === 'SIGTERM'))
})
