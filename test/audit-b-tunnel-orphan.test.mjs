// @tier integration @area server
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, fork, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hashPassword } from '../src/auth.mjs'
import { tunnelManager } from '../src/core/remote-access/tunnel-manager.mjs'
import { waitUntil } from './helpers/deterministic.mjs'
import { fakeProvider } from './helpers/k501.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

function manager(root, options = {}) {
  const config = { resources: {}, stopped: true }
  return tunnelManager({
    dataDir: join(root, 'data'), read: () => config, update: patch => Object.assign(config, patch),
    binary: { ensure: async () => join(root, 'cloudflared'), status: () => ({}) },
    changed() {}, listenPort: () => 52001, probe: async () => ({ color: 'green' }), ...options,
  })
}

// Audit B, script 6. Only the kernel knows the ChildProcess handle. Its replacement has just the data directory.
async function kernel(root) {
  const api = await fakeProvider()
  const auth = { enabled: true, username: 'test', passwordHash: await hashPassword('fixture-pass') }
  const tunnel = manager(root, {
    apiOptions: api.options.apiOptions, getAuth: () => auth,
    launch(...args) {
      const child = spawn(...args)
      process.send({ pid: child.pid })
      return child
    },
  })
  process.once('SIGTERM', async () => {
    await tunnel.disconnect()
    await api.close()
    process.disconnect()
  })
  await tunnel.validate(api.token, new AbortController().signal)
  tunnel.connect({ zoneId: 'zone1', prefix: 'test' })
  await waitUntil(() => ['connected', 'error'].includes(tunnel.status().phase), { label: 'tunnel startup' })
  process.send({ phase: tunnel.status().phase })
}

function inspect(pid) {
  try {
    const row = execFileSync('/bin/ps', ['-ww', '-p', String(pid), '-o', 'ppid=,stat=,lstart=,command='],
      { encoding: 'utf8', timeout: 3000, env: { LC_ALL: 'C' } })
    const [, parent, state, identity] = row.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/)
    if (!state.startsWith('Z')) return { parent: Number(parent), identity }
  } catch (err) {
    if (err.status !== 1 || err.stdout?.trim()) throw err
  }
}

async function stop(child) {
  const exited = () => child.exitCode !== null || child.signalCode !== null
  if (exited()) return
  child.kill('SIGTERM')
  try { await waitUntil(exited, { timeoutMs: 3000, label: 'fixture shutdown' }) } catch {
    child.kill('SIGKILL')
    await waitUntil(exited, { label: 'fixture killed' })
  }
}

async function fixture(t, { stubborn = false } = {}) {
  const { root, defer } = tempDir(t, 'ic-k526-tunnel-')
  const dir = join(root, 'data', 'auth', 'remote-access')
  const record = join(dir, 'tunnel.json')
  const secrets = () => readdirSync(dir).filter(f => /^[\da-f-]{36}\.secret$/.test(f))
  const executable = join(root, 'cloudflared')
  writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs')
if (${stubborn}) process.on('SIGTERM', () => fs.writeFileSync('term', 'received'))
fs.writeFileSync('ready', String(process.pid))
setInterval(() => {}, 60_000)
`, { mode: 0o700 })
  const host = fork(new URL(import.meta.url), ['kernel', root], { execArgv: [], env: { ...process.env, NODE_TEST_CONTEXT: undefined } })
  const info = {}
  host.on('message', msg => Object.assign(info, msg))
  let original
  defer(async () => {
    await stop(host)
    // A failed assertion (including the red baseline) can leave the orphan outside the kernel's reach.
    if (!info.pid) return
    const same = () => {
      const row = inspect(info.pid)
      return row && row.parent !== host.pid && row.identity.includes(executable + ' tunnel ') &&
        (!original || row.identity === original.identity)
    }
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      if (!same()) return
      process.kill(info.pid, signal)
      try { await waitUntil(() => !same(), { timeoutMs: 1000, label: 'orphan cleanup' }) } catch {}
    }
    assert(!same(), 'orphan survived test cleanup')
  })
  await waitUntil(() => info.phase === 'error' || (info.phase && readFileSync(join(dir, 'ready'), 'utf8') === String(info.pid)),
    { timeoutMs: 15_000, label: 'kernel and cloudflared ready' })
  assert.equal(info.phase, 'connected')
  const { pid } = info
  original = inspect(pid)
  assert.equal(original.parent, host.pid)
  assert(original.identity.includes(executable + ' tunnel '))
  assert.equal(secrets().length, 1)
  const secret = join(dir, secrets()[0])
  const terminate = async signal => {
    host.kill(signal)
    await waitUntil(() => host.exitCode !== null || host.signalCode !== null, { label: 'kernel exit' })
    if (signal === 'SIGKILL') {
      assert.equal(host.signalCode, signal)
      const orphan = await waitUntil(() => {
        const row = inspect(pid)
        return row && row.parent !== host.pid && row
      }, { label: 'cloudflared reparented' })
      assert.equal(orphan.identity, original.identity)
      assert(existsSync(secret))
      t.diagnostic(`SIGKILL: cloudflared alive, ppid=${orphan.parent}, runtime files=${secrets().length}`)
    } else assert.equal(host.exitCode, 0)
  }
  const assertClean = (otherFiles = []) => {
    assert(!inspect(pid), 'cloudflared still alive')
    assert.deepEqual(secrets(), otherFiles)
    assert(!existsSync(record))
    assert(existsSync(join(dir, 'cloudflare.secret')))
  }
  return { root, dir, record, secret, pid, terminate, assertClean, defer }
}

if (process.argv[2] === 'kernel') {
  await kernel(process.argv[3])
} else if (process.platform !== 'win32') {
  test('#526 graceful SIGTERM stops cloudflared and removes only runtime files', async t => {
    const f = await fixture(t)
    await f.terminate('SIGTERM')
    f.assertClean()
  })

  test('#526 after SIGKILL, disconnected manager waits for orphan cleanup even on repeated disconnect', async t => {
    const f = await fixture(t)
    await f.terminate('SIGKILL')
    const other = randomUUID() + '.secret'
    writeFileSync(join(f.dir, other), 'unrelated', { mode: 0o600 })
    const next = manager(f.root)
    assert.equal(next.status().phase, 'disconnected')
    await Promise.all([next.disconnect(), next.disconnect()])
    t.diagnostic(`after disconnect: phase=${next.status().phase}, alive=${!!inspect(f.pid)}, runtime file=${existsSync(f.secret)}`)
    f.assertClean([other])
    await next.disconnect()
    f.assertClean([other])
  })

  test('#526 private registration survives TERM and startup alone finishes a stubborn orphan', async t => {
    const f = await fixture(t, { stubborn: true })
    const text = readFileSync(f.record, 'utf8')
    const record = JSON.parse(text)
    assert.equal(statSync(f.dir).mode & 0o777, 0o700)
    assert.equal(statSync(f.record).mode & 0o777, 0o600)
    assert.equal(record.pid, f.pid)
    assert(record.start && record.command.includes(join(f.root, 'cloudflared')))
    assert.equal(join(f.dir, record.marker), f.secret)
    for (const file of [f.secret, join(f.dir, 'cloudflare.secret')]) assert(!text.includes(readFileSync(file, 'utf8')))
    await f.terminate('SIGKILL')
    const next = manager(f.root, { grace: 1000 })
    await waitUntil(() => existsSync(join(f.dir, 'term')), { label: 'orphan received TERM' })
    assert(inspect(f.pid))
    assert(existsSync(f.record) && existsSync(f.secret))
    await waitUntil(() => !existsSync(f.record), { label: 'startup cleanup' })
    f.assertClean()
    assert.equal(next.status().phase, 'disconnected')
  })

  test('#526 a reused PID, wrong start, command or marker only invalidates the registration', async t => {
    const f = await fixture(t)
    await f.terminate('SIGKILL')
    const record = JSON.parse(readFileSync(f.record, 'utf8'))
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)', f.root], { stdio: 'ignore' })
    f.defer(() => stop(unrelated))
    const other = inspect(unrelated.pid)
    assert.equal(other.parent, process.pid)
    for (const patch of [
      { pid: unrelated.pid, start: 'different' }, { start: 'different' },
      { command: record.command.replace(join(f.root, 'cloudflared'), join(f.root, 'other')) },
      { marker: randomUUID() + '.secret' }, { marker: 'cloudflare.secret' },
    ]) {
      writeFileSync(f.record, JSON.stringify({ ...record, ...patch }), { mode: 0o600 })
      await manager(f.root).disconnect()
      assert(!existsSync(f.record))
      assert(existsSync(f.secret))
      assert(inspect(f.pid))
      assert.equal(inspect(unrelated.pid)?.identity, other.identity)
    }
    writeFileSync(f.record, JSON.stringify(record), { mode: 0o600 })
    await manager(f.root).disconnect()
    f.assertClean()
  })

  test('#526 disconnected retries after an unsafe read and drops a record for an exited PID', async t => {
    const f = await fixture(t)
    await f.terminate('SIGKILL')
    const raw = readFileSync(f.record, 'utf8')
    chmodSync(f.record, 0o644)
    const next = manager(f.root)
    await next.disconnect()
    assert(inspect(f.pid))
    assert(existsSync(f.secret))
    assert.equal(readFileSync(f.record, 'utf8'), raw)
    chmodSync(f.record, 0o600)
    await next.disconnect()
    f.assertClean()
    writeFileSync(f.record, raw, { mode: 0o600 })
    await next.disconnect()
    f.assertClean()
  })

  test('#526 immediate connect waits for recovery and an unexpected exit replaces the registered identity', async t => {
    const f = await fixture(t)
    await f.terminate('SIGKILL')
    const api = await fakeProvider()
    f.defer(api.close)
    api.token = readFileSync(join(f.dir, 'cloudflare.secret'), 'utf8')
    const auth = { enabled: true, username: 'test', passwordHash: await hashPassword('fixture-pass') }
    const children = []
    const next = manager(f.root, {
      apiOptions: api.options.apiOptions, getAuth: () => auth,
      launch(...args) {
        const child = spawn(...args)
        children.push(child)
        return child
      },
    })
    f.defer(() => Promise.all(children.map(stop)))
    f.defer(() => next.disconnect())
    const connected = async count => {
      await waitUntil(() => children.length === count && next.status().phase === 'connected', { label: 'connected ' + count })
      const record = JSON.parse(readFileSync(f.record, 'utf8'))
      assert.equal(record.pid, children.at(-1).pid)
      assert(existsSync(join(f.dir, record.marker)))
      return record
    }
    next.connect({ zoneId: 'zone1', prefix: 'test' })
    const first = await connected(1)
    assert(!inspect(f.pid) && !existsSync(f.secret))
    const other = randomUUID() + '.secret'
    writeFileSync(join(f.dir, other), 'unrelated', { mode: 0o600 })
    children[0].kill('SIGTERM')
    const second = await connected(2)
    assert.notEqual(second.marker, first.marker)
    assert(!existsSync(join(f.dir, first.marker)))
    await next.disconnect()
    assert.equal(next.status().phase, 'disconnected')
    assert(children.every(child => child.signalCode === 'SIGTERM'))
    f.assertClean([other])
  })
}
