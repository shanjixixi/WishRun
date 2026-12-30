// @tier integration @area server
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { once } from 'node:events'
import { request, createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { createCoreEngine } from '../src/core/index.mjs'
import { createStandaloneServer } from '../src/server.mjs'
import { endpointProbes, fetchLeg, normalizeOrigin, publicAddress } from '../src/core/remote-access/external-endpoints.mjs'
import { loopbackPeer } from '../src/core/remote-access/index.mjs'
import { fakeProvider, forwarder } from './helpers/k501.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { startWebhookReceiver } from './helpers/webhook-receiver.mjs'

test('#501 domain-only, pinned public targets, no internal redirects or forged proof', async () => {
  for (const url of ['ftp://example.org', 'https://user@example.org', 'http://example.org/up', 'https://example.org/?a',
    'http://localhost', 'http://127.1', 'http://[::1]', 'http://example.local', 'http://2130706433']) {
    assert.throws(() => normalizeOrigin(url))
  }
  assert.equal(normalizeOrigin('https://EXAMPLE.ORG:8443/'), 'https://example.org:8443')
  for (const ip of ['127.0.0.1', '0.0.0.0', '169.254.0.9', '100.64.0.1', '192.168.0.2', '172.16.0.1', '10.0.0.1',
    '::ffff:127.0.0.1', '::1', 'fd00::1', 'fe80::1', '2002::1', '2001:db8::1']) assert.equal(publicAddress(ip), false, ip)
  const addr = { address: '93.184.216.34', family: 4 }
  const up = { ok: true, pid: process.pid, startedAt: 'now' }
  let sent = 0
  const probe = opts => endpointProbes({ up, resolve: async () => [addr], send: async () => {
    sent++; return { data: JSON.stringify(up), headers: {} }
  }, ...opts }).probe('https://desk.example.org', new AbortController().signal)
  assert.deepEqual(await probe({ resolve: async () => [addr, { address: '::1' }] }), { color: 'red', reason: 'unsafe' })
  assert.equal(sent, 0)
  assert.deepEqual(await probe({}), { color: 'red', reason: 'identity' })
  assert.deepEqual(await probe({ send: async () => { throw { reason: 'tls' } } }), { color: 'red', reason: 'tls' })
  assert.equal(loopbackPeer({ socket: { remoteAddress: addr.address } }), false)
})

async function fixture(t, { manual = '' } = {}) {
  const { root, defer } = tempDir(t, 'ic-k501-api-')
  const provider = await fakeProvider()
  defer(provider.close)
  const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace') })
  defer(() => core.dispose())
  const rpc = (name, input = {}) => core.dispatchRpc(name, input)
  if (manual) await rpc('save-notifications', { boardOrigin: manual })
  await rpc('save-settings', { allowedHosts: 'existing.example.org' })
  let port
  const network = forwarder(() => port)
  const web = createStandaloneServer({ core, allowedHosts: ['cli.example.org'],
    remoteOptions: { ...provider.options, network: { ...network, resolve: (...args) => network.resolve(...args) }, interfaces: () => ['::1'], attempts: 1 } })
  port = (await web.listen(0)).port
  defer(() => web.close())
  let cookie
  const call = (path, body, headers, host = '127.0.0.1', agent) => new Promise((resolve, reject) => {
    const req = request({ host, port, path, agent, method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', ...(cookie && { cookie }), ...headers } }, res => {
      let text = ''
      res.on('data', buf => { text += buf })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, ...(text.startsWith('{') && JSON.parse(text)) }))
    })
    req.on('error', reject)
    req.end(body && JSON.stringify(body))
  })
  const login = async () => {
    const r = await call('/api/auth/settings', { enabled: true, username: 'admin', newPassword: 'test-remote-login' })
    assert.equal(r.status, 200, r.text)
    cookie = r.headers['set-cookie'][0].split(';')[0]
  }
  const remote = (action = '', body = {}) => call('/api/remote-access' + (action && '/' + action), action ? body : undefined)
  const prefs = async patch => remote('preferences', { revision: (await remote()).revision, ...patch })
  const info = host => call('/api/system/info', undefined, { host })
  return { core, provider, call, login, remote, info, prefs, network, rpc, port }
}

test('#501 external health, dynamic Host partitions, proxy trust, LAN and smart routing', async t => {
  const { call, login, remote, info, prefs, network, rpc, port, provider } = await fixture(t)
  const origin = 'https://home.example.org'
  const host = new URL(origin).host
  const detect = async origin => (await remote('detect', { origin })).result
  assert.equal((await remote('connect')).reason, 'auth')
  assert.equal((await remote('validate', { token: provider.token })).status, 403)
  assert.equal((await detect(origin)).reason, 'auth')
  assert.equal((await info(host)).status, 403)
  await login()
  assert.equal((await call('/api/remote-access', undefined, { cookie: '' })).status, 401)
  assert.equal((await detect('https://other.example.org')).color, 'red')
  assert.equal((await detect('https://slow.example.org')).reason, 'sse')
  assert.equal((await detect('http://insecure.example.org')).reason, 'http')
  assert.deepEqual((await remote()).entries, [])
  const row = await detect(origin)
  assert.equal(row.color, 'green', JSON.stringify(row))
  assert.deepEqual(network.requests.slice(-3).map(r => r[1]), ['/up', '/api/auth/state', '/api/messages'])
  assert.equal((await info(host)).status, 200)
  assert.equal((await call('/api/messages?hb=data', undefined, { host, cookie: '' })).status, 401)
  assert.equal((await call('/api/system/info', undefined, { host, origin: 'https://bad.example.org' })).status, 403)
  assert.equal((await call('/api/auth/state', undefined, { host, 'x-wishrun-probe': 'wrong' })).status, 403)
  const secure = async name => /; Secure/.test((await call('/api/login', { username: 'admin', password: 'test-remote-login' },
    { host: name, 'x-forwarded-proto': 'https' })).headers['set-cookie'][0])
  assert.equal(await secure(host), true)
  assert.equal(await secure('existing.example.org'), false)
  assert.equal((await prefs({ lan: true })).lan.added, true)
  assert.equal((await call('/api/system/info', undefined, {}, '::1')).status, 200)
  assert.equal((await info('bad.example.org')).status, 403)
  assert.equal((await call('/go?dest=bad', undefined, { host })).status, 403)
  const smart = await call('/go', undefined, { host })
  assert(smart.text.includes('http://[::1]:' + port))
  assert.match(smart.headers['content-security-policy'], /frame-ancestors 'none'/)
  await prefs({ preference: 'always_public' })
  assert.match((await call('/go', undefined, { host })).text, /if \(!local \|\| true\)/)
  assert.equal((await prefs({ lan: false })).lan.added, false)
  // #585 On a connection of its own. The kept one of the call above may not have heard yet that it was closed: ECONNRESET.
  await assert.rejects(call('/api/system/info', undefined, {}, '::1', false), { code: 'ECONNREFUSED' })
  assert.equal((await remote('remove', { id: row.id })).ok, true)
  assert.equal((await info(host)).status, 403)
  await rpc('save-settings', { allowedHosts: 'existing.example.org,home.example.org' })
  await remote('remove', { id: (await detect(origin)).id })
  for (const name of [host, 'existing.example.org', 'cli.example.org']) assert.equal((await info(name)).status, 200)
  assert.equal(await secure(host), false)
  await assert.rejects(rpc('save-settings', { allowedHosts: '', expectedAllowedHosts: 'existing.example.org' }), { status: 409 })
  assert.equal(provider.launches.length, 0)
  for (let i = 1; i <= 6; i++) {
    const denial = await call('/api/login', { username: 'admin', password: 'wrong' },
      { host, 'x-forwarded-for': '192.0.2.' + i })
    assert.equal(denial.status, i === 6 ? 429 : 401)
  }
})

test('#501 managed lifecycle, redacted reads, actual notification deliveries and fallback', async t => {
  const manual = 'https://saved.example.org'
  const { core, provider, call, login, remote, prefs, rpc, info, port, network } = await fixture(t, { manual })
  const hub = await startWebhookReceiver({ path: '/local', respond: res => res.end('{"code":0}') })
  t.after(() => hub.close())
  const key = 'SCT' + randomUUID().replaceAll('-', '')
  const sct = await startWebhookReceiver({ path: '/' + key + '.send', respond: res => res.end('{"code":0}') })
  const previous = process.env.INFINITE_CODE_SERVERCHAN_BASE
  process.env.INFINITE_CODE_SERVERCHAN_BASE = sct.url
  t.after(async () => {
    if (previous === undefined) delete process.env.INFINITE_CODE_SERVERCHAN_BASE
    else process.env.INFINITE_CODE_SERVERCHAN_BASE = previous
    await sct.close()
  })
  await rpc('save-notifications', { feishu: { url: hub.url + '/local', secret: randomUUID() }, serverchan: { key } })
  const verify = async origin => {
    assert.equal((await remote()).board.origin, origin)
    assert.equal((await rpc('get-notifications')).settings.boardOrigin, origin)
    assert.equal((await rpc('test-notification', { channel: 'feishu' })).result.outcome, 'sent')
    assert(hub.hits.at(-1).body.content.text.endsWith(origin + '/'))
    assert.equal((await rpc('test-notification', { channel: 'serverchan' })).result.outcome, 'sent')
    assert(sct.hits.at(-1).body.desp.includes('](' + origin + '/)'))
    const stored = core.db.db.prepare('SELECT notifications_json FROM settings WHERE id=1').get()
    assert.equal(JSON.parse(stored.notifications_json).boardOrigin, origin)
  }
  await login()
  assert.equal((await remote('validate', { token: provider.token })).zones[0].active, true)
  const path = join(core.dataDir, 'auth', 'remote-access', 'cloudflare.secret')
  const blocked = await call('/api/local-file?path=' + encodeURIComponent(path))
  assert.equal(blocked.status, 403)
  assert(!blocked.text.includes(provider.token))
  const ext = (await remote('detect', { origin: 'https://home.example.org' })).result
  await verify(manual)
  await prefs({ mode: 'follow' })
  await verify(ext.origin)
  const selection = { zoneId: 'zone1', prefix: 'desk' }
  assert.equal((await remote('connect', selection)).ok, true)
  await waitUntil(async () => (await remote()).tunnel.phase === 'connected')
  assert.equal((await remote()).tunnel.zoneName, 'example.com')
  assert.equal(provider.config.ingress[0].service, 'http://127.0.0.1:' + port)
  assert.equal((await remote('connect', selection)).tunnel.phase, 'connected')
  assert.equal(provider.launches.length, 1)
  for (const secret of [provider.token, provider.secret]) assert(!(await remote()).text.includes(secret))
  await verify('https://desk.example.com')
  assert.equal((await remote('connect', { ...selection, prefix: 'other' })).reason, 'identity')
  await verify('https://desk.example.com')
  assert.deepEqual(provider.records.map(r => r.name), ['desk.example.com'])
  assert.equal((await remote('connect', { ...selection, prefix: 'studio' })).tunnel.origin, 'https://studio.example.com')
  await verify('https://studio.example.com')
  assert.equal((await info('desk.example.com')).status, 403)
  assert.equal(provider.launches.length, 1)
  await prefs({ mode: 'selected', selected: ext.id })
  await verify(ext.origin)
  await assert.rejects(rpc('save-notifications', { boardOrigin: manual }), { status: 409 })
  const good = network.resolve
  network.resolve = async () => [{ address: '127.0.0.1', family: 4 }]
  assert.equal((await remote('detect', { origin: ext.origin })).result.color, 'red')
  await verify('https://studio.example.com')
  network.resolve = good
  assert.equal((await remote('detect', { origin: ext.origin })).result.color, 'green')
  await verify(ext.origin)
  await remote('remove', { id: ext.id })
  await verify('https://studio.example.com')
  await remote('disconnect')
  assert.equal((await info('studio.example.com')).status, 403)
  await verify('http://127.0.0.1:' + port)
  await prefs({ mode: 'manual', manual: 'https://edit.example.org' })
  await verify('https://edit.example.org')
  assert.equal((await remote('preferences', { revision: 0, mode: 'follow' })).status, 409)
  await remote('reconnect')
  await waitUntil(async () => (await remote()).tunnel.phase === 'connected')
  const disabled = await call('/api/auth/settings', { enabled: false, currentPassword: 'test-remote-login' })
  assert.equal(disabled.status, 200)
  assert.equal(provider.children.at(-1).signalCode, 'SIGTERM')
  assert.equal((await remote()).tunnel.phase, 'disconnected')
})

test('#501 transport keeps Host, rejects redirects without following, bounds responses, and aborts stalls', async t => {
  const paths = []
  const srv = createServer((req, res) => {
    paths.push(req.url)
    if (req.url === '/up') {
      res.writeHead(302, { Location: 'http://127.0.0.1:' + srv.address().port + '/hidden' })
      res.end()
    } else if (req.url === '/large') res.end('a'.repeat(20_000))
    else if (req.url === '/host') res.end(req.headers.host)
  })
  t.after(() => new Promise(resolve => { srv.close(resolve); srv.closeAllConnections() }))
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  const host = 'mock.example.org:' + srv.address().port
  const run = (path, signal = AbortSignal.timeout(2500)) =>
    fetchLeg(new URL('http://' + host + path), { family: 4, address: '127.0.0.1' }, randomUUID(), signal)
  assert.equal((await run('/host')).data, host)
  await assert.rejects(run('/up'), { reason: 'unsafe' })
  await assert.rejects(run('/large'), { reason: 'unsafe' })
  await assert.rejects(run('/stall', AbortSignal.timeout(50)), { reason: 'timeout' })
  assert(!paths.includes('/hidden'))
})

test('#501 an actual forwarding server must preserve the original Host and cannot replay probes', async t => {
  const { port } = await fixture(t)
  let rewrite = true, replay, portForProxy = port
  const proxy = createServer((req, res) => {
    const headers = { ...req.headers, host: rewrite ? 'localhost' : req.headers.host }
    const upstream = request({ hostname: '127.0.0.1', path: req.url, port: portForProxy, headers }, remote => {
      res.writeHead(remote.statusCode, remote.headers)
      remote.pipe(res)
    })
    if (req.url === '/up') replay = { headers, path: req.url }
    upstream.on('error', () => res.destroy())
    res.on('close', () => upstream.destroy())
    upstream.end()
  })
  t.after(() => new Promise(resolve => { proxy.close(resolve); proxy.closeAllConnections() }))
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')
  const base = 'http://127.0.0.1:' + port
  const origin = 'http://forward.example.org:' + proxy.address().port
  const { root, defer } = tempDir(t, 'ic-k501-forward-')
  const upstream = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace') })
  defer(() => upstream.dispose())
  const web = createStandaloneServer({ core: upstream, remoteOptions: { network: {
    resolve: async () => [{ address: '93.184.216.34', family: 4 }],
    send: (url, _, nonce, signal) => fetchLeg(url, { address: '127.0.0.1', family: 4 }, nonce, signal),
  } } })
  const upstreamPort = (await web.listen(0)).port
  defer(() => web.close())
  const check = async () => (await fetch('http://127.0.0.1:' + upstreamPort + '/api/remote-access/detect', {
    method: 'POST', body: JSON.stringify({ origin }), headers: { 'content-type': 'application/json' },
  })).json()
  assert.equal((await check()).result.color, 'red')
  rewrite = false
  assert.equal((await check()).result.color, 'red', 'a different kernel in this process does not own the challenge')
  portForProxy = upstreamPort
  const result = await check()
  assert.equal(result.result.reason, 'auth')
  assert.equal((await fetch(base + '/up')).status, 200)
  assert.equal(await new Promise((resolve, reject) => {
    request({ hostname: '127.0.0.1', port: upstreamPort, ...replay }, res => { res.resume(); resolve(res.statusCode) }).on('error', reject).end()
  }), 403)
})

test('#501 restart restores preferences, revalidates external entries, never relaunches the stopped tunnel', async t => {
  const { root, defer } = tempDir(t, 'ic-k501-restart-')
  const api = await fakeProvider()
  defer(api.close)
  for (const restart of [false, true]) {
    const core = createCoreEngine({ dataDir: join(root, 'data'), workspaceDir: join(root, 'workspace') })
    let port
    const network = forwarder(() => web.server.address().port)
    const web = createStandaloneServer({ core, remoteOptions: { ...api.options, network } })
    try {
      port = (await web.listen(0)).port
      const base = 'http://127.0.0.1:' + port
      const auth = await fetch(base + (restart ? '/api/login' : '/api/auth/settings'), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true, username: 'demo', [restart ? 'password' : 'newPassword']: 'isolated-test' }),
      })
      const cookie = auth.headers.get('set-cookie').split(';')[0]
      await auth.json()
      const run = async (action, value = {}) => {
        const res = await fetch(base + '/api/remote-access' + (action ? '/' + action : ''), {
          method: action ? 'POST' : 'GET', headers: { cookie, 'content-type': 'application/json' },
          body: action ? JSON.stringify(value) : undefined,
        })
        assert.equal(res.status, 200)
        return res.json()
      }
      if (!restart) {
        await run('validate', { token: api.token })
        await run('connect', { zoneId: 'zone1', prefix: 'team.desk' })
        await waitUntil(async () => (await run()).tunnel.phase === 'connected')
        await run('disconnect')
        await run('preferences', { preference: 'always_public', revision: 0 })
        await run('detect', { origin: 'https://home.example.org' })
      } else {
        await waitUntil(async () => (await run()).external[0].color === 'green')
        const state = await run()
        assert.equal(state.preference, 'always_public')
        assert.equal(state.tunnel.phase, 'disconnected')
        assert.equal(state.tunnel.configured, true)
        assert.equal(state.tunnel.origin, undefined)
        assert.equal(state.tunnel.zoneName, 'example.com')
        assert.deepEqual(state.tunnel.selection, { zoneId: 'zone1', prefix: 'team.desk' })
        assert.equal(api.launches.length, 1)
        assert.equal(state.board.origin, 'https://home.example.org')
        assert.equal(network.requests.length, 3)
      }
    } finally { await web.close(); await core.dispose() }
  }
})
