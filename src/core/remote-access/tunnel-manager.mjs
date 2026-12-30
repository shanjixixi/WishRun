import { ChildProcess, execFile, spawn } from 'node:child_process'
import { lstatSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { binaryManager } from './cloudflared-binary.mjs'
import { cloudflare, validPrefix } from './cloudflare-api.mjs'
import { credentials, failure, protectedLogin, reasonOf } from './common.mjs'

const exec = promisify(execFile)
const tunnelArgs = path => ['tunnel', '--no-autoupdate', '--metrics', '127.0.0.1:0', 'run', '--token-file', path]
const runtimeFile = /^[\da-f-]{36}\.secret$/

function gone(pid) {
  try { process.kill(pid, 0); return false } catch (err) {
    if (err.code === 'ESRCH') return true
    throw err
  }
}

// null means confirmed exit. A failed inspection must leave the registration available for retry.
async function identity(pid) {
  try {
    if (process.platform === 'linux') {
      // /proc start ticks don't drift with wall-clock adjustments. Field 3 follows the closing ')' of comm.
      const args = await readFile(`/proc/${pid}/cmdline`, 'utf8')
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      if (fields[0] === 'Z') return null
      if (fields[19] && args) return { start: fields[19], command: args.replace(/\0$/, '').replaceAll('\0', ' ') }
    } else {
      const { stdout } = await exec('/bin/ps', ['-ww', '-p', String(pid), '-o', 'stat=,lstart=,command='],
        { timeout: 2000, env: { LC_ALL: 'en_US.UTF-8', TZ: 'UTC' } })
      const match = /^(\S+)\s+((?:\S+\s+){4}\S+)\s+(.+)$/.exec(stdout.trim())
      if (match?.[1].startsWith('Z')) return null
      if (match) return { start: match[2], command: match[3] }
    }
  } catch (err) {
    if (gone(pid)) return null
    throw err
  }
  throw failure('exited')
}

async function stopOrphan({ pid, start, command }, grace) {
  const matches = row => row.start === start && row.command === command
  let current = await identity(pid)
  if (!current || !matches(current)) return false
  for (const [signal, ms] of [['SIGTERM', grace], ['SIGKILL', 1000]]) {
    try { process.kill(pid, signal) } catch (err) {
      if (err.code === 'ESRCH') return true
      throw err
    }
    const deadline = performance.now() + ms
    while (performance.now() < deadline) {
      if (gone(pid)) return true
      await delay(25)
    }
    // PID reuse during the grace period must never turn TERM into KILL for a different process.
    current = await identity(pid)
    if (!current) return true
    if (!matches(current)) return false
  }
  throw failure('exited')
}

function tunnelRegistration(store, grace) {
  const file = join(store.dir, 'tunnel.json')
  let pending
  async function register(child, binary, path) {
    // Only OS children have a process identity. The random runtime filename doubles as a per-launch marker.
    if (process.platform === 'win32' || !(child instanceof ChildProcess) || !child.pid) return
    const { pid } = child
    const current = await identity(pid)
    const expected = [binary, ...tunnelArgs(path)].join(' ')
    // A shebang executable can have its interpreter prepended.
    if (!current || (current.command !== expected && !current.command.endsWith(' ' + expected))) throw failure('exited')
    const raw = JSON.stringify({ pid, ...current, marker: basename(path) })
    const tmp = store.write(raw)
    try { renameSync(tmp, file) } catch {
      rmSync(tmp, { force: true })
      throw failure('credential')
    }
    return () => clear(raw)
  }
  function readRecord() {
    const stat = path => lstatSync(path, { throwIfNoEntry: false })
    if (!stat(dirname(store.dir))?.isDirectory()) return
    const dir = stat(store.dir)
    if (!dir?.isDirectory()) return
    const st = stat(file)
    if (!st) return
    if (!st.isFile() || st.nlink !== 1 || ((dir.mode | st.mode) & 0o077)) throw failure('credential')
    return readFileSync(file, 'utf8')
  }
  function clear(raw) {
    if (readRecord() === raw) rmSync(file, { force: true })
  }
  async function recover() {
    if (process.platform === 'win32') return
    const raw = readRecord()
    if (raw === undefined) return
    let record
    try { record = JSON.parse(raw) } catch { /* A partial record cannot authorize a signal. */ }
    const { pid, start, command, marker } = record || {}
    if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid && typeof start === 'string' && start &&
        typeof command === 'string' && typeof marker === 'string' && runtimeFile.test(marker)) {
      const path = join(store.dir, marker)
      if (command.endsWith(' ' + tunnelArgs(path).join(' ')) && await stopOrphan(record, grace)) {
        rmSync(path, { force: true })
      }
    }
    clear(raw)
  }
  function reconcile() {
    return pending ??= Promise.resolve().then(recover).finally(() => { pending = null })
  }
  return { register, reconcile }
}

async function stopChild(child, closed, grace) {
  if (!child.pid || child.exitCode !== null || child.signalCode) return
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), grace)
  try { await closed } finally { clearTimeout(timer) }
  if (child.exitCode === null && !child.signalCode) throw failure('exited')
}

export function tunnelManager({
  dataDir, getAuth, read, update, probe, changed, listenPort,
  apiOptions, binary = binaryManager(dataDir), launch = spawn,
  pause = (ms, signal) => delay(ms, undefined, { signal, ref: false }), grace = 3000, attempts = 12,
}) {
  const store = credentials(dataDir)
  const registration = tunnelRegistration(store, grace)
  void registration.reconcile().catch(() => {}) // A later disconnect or connect retries transient failures.
  let active, validating = false
  let state = { phase: 'disconnected' }
  const set = (phase, extras = {}) => { state = { phase, ...extras }; changed() }
  function requireLogin() {
    if (!protectedLogin(getAuth())) throw failure('auth', 403)
  }
  const api = () => cloudflare(store.read(), apiOptions)
  function status() {
    let configured = false
    try { configured = Boolean(store.read()) } catch { return { phase: 'error', reason: 'credential', configured } }
    const { selection, resources } = read()
    // The committed DNS record survives disconnects and restarts, unlike the live origin.
    const host = selection && Object.values(resources).find(({ record }) =>
      record?.zoneId === selection.zoneId && record.prefix === selection.prefix)?.record.host
    const zoneName = host?.startsWith(selection.prefix + '.') ? host.slice(selection.prefix.length + 1) : undefined
    return { ...state, configured, masked: configured ? '••••••••' : '', binary: binary.status(), selection, zoneName }
  }

  const setup = (client, selection, port, signal, expectedAccount) => client.stage({
    ...selection, port, signal, expectedAccount, resources: read().resources,
    save: (account, record) => update({ resources: { ...read().resources, [account]: record } }),
  })
  async function verify(origin, live) {
    for (let i = 0; i < attempts; i++) {
      const result = await probe(origin, live, true)
      live.throwIfAborted()
      requireLogin()
      if (result.color === 'green') return
      if (result.reason === 'identity' || i === attempts - 1) throw failure(result.reason || 'timeout')
      await pause(Math.min(500 * (i + 1), 3000), live)
    }
    throw failure('timeout')
  }
  async function switchAddress(item, selection) {
    const { live, staged, port, client } = item
    const old = staged.origin
    set('verifying', { origin: old })
    try {
      const next = await setup(client, selection, port, live, staged.account)
      try {
        await verify(next.origin, live)
        await next.commit()
      } catch (err) {
        try { await next.rollback() } catch { throw failure('cleanup') }
        throw err
      }
      live.throwIfAborted()
      requireLogin()
      update({ selection })
      Object.assign(item.selection, selection)
      item.staged = next
      set('connected', { origin: next.origin })
    } catch (err) {
      if (!live.aborted) {
        if (err.reason === 'cleanup') {
          item.controller.abort()
          set('error', { reason: 'cleanup' })
        } else {
          set('connected', { origin: old })
        }
      }
      throw err
    }
  }

  async function runOnce(selection, signal, firstAttempt) {
    const check = () => { signal.throwIfAborted(); requireLogin() }
    await registration.reconcile()
    check()
    const port = listenPort()
    if (!port) throw failure('loopback')
    const client = api()
    // Keep the pre-existing stale file sweep on explicit connect only, after startup recovery.
    if (firstAttempt) {
      for (const entry of readdirSync(store.dir)) {
        if (runtimeFile.test(entry)) rmSync(join(store.dir, entry), { force: true })
      }
    }
    const file = await binary.ensure(signal)
    check()
    const item = active
    const staged = await setup(client, selection, port, signal)
    let child, closed, path, unregister, committed = false
    try {
      check()
      // The child only receives its runtime credential via an owner-only file. No inherited CLI credentials or debug logs.
      path = store.write(staged.secret)
      const env = { HOME: store.dir, USERPROFILE: store.dir }
      for (const key of ['SystemRoot', 'WINDIR', 'TMPDIR', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key]
      child = launch(file, tunnelArgs(path),
        { cwd: store.dir, env, stdio: 'ignore', windowsHide: true })
      const ended = new AbortController()
      closed = new Promise(resolve => {
        const finish = () => { ended.abort(failure('exited')); resolve() }
        child.once('error', finish)
        child.once('close', finish)
      })
      const live = AbortSignal.any([signal, ended.signal])
      unregister = await registration.register(child, file, path)
      live.throwIfAborted()
      set('verifying')
      await verify(staged.origin, live)
      check()
      live.throwIfAborted()
      await staged.commit()
      committed = true
      check()
      live.throwIfAborted()
      Object.assign(item, { live, staged, port, client })
      update({ selection: { ...selection }, stopped: false })
      set('connected', { origin: staged.origin })
      while (!live.aborted) {
        try { await pause(60_000, live) } catch { live.throwIfAborted() }
        check()
        if (item.switching) continue
        const origin = item.staged.origin
        const result = await probe(origin, live, true)
        if (item.switching || origin !== item.staged.origin) continue
        if (result.color !== 'green') throw failure(result.reason)
      }
      live.throwIfAborted()
    } finally {
      if (state.origin) {
        try { set('reconnecting') } catch { /* Child cleanup must also run on a failed status write. */ }
      }
      if (item.switching) await item.switching.catch(() => {})
      if (child) await stopChild(child, closed, grace)
      if (path) rmSync(path, { force: true })
      unregister?.()
      if (!committed) {
        try { await staged.rollback() } catch { throw failure('cleanup') }
      }
    }
  }

  async function supervise(selection, signal) {
    for (let attempt = 0; !signal.aborted; attempt++) {
      try {
        await runOnce(selection, signal, attempt === 0)
      } catch (err) {
        if (signal.aborted) return
        const reason = reasonOf(err)
        if (!['exited', 'timeout', 'upstream', 'limited'].includes(reason) || attempt >= 6) {
          set('error', { reason })
          return
        }
        const retryMs = Math.min(1000 * 2 ** attempt, 30_000)
        set('reconnecting', { reason, retryMs })
        try { await pause(retryMs, signal) } catch { return }
      }
    }
  }
  async function disconnect() {
    const old = active
    old?.controller.abort()
    try {
      if (old || state.phase !== 'disconnected') {
        state = { phase: 'disconnected' }
        if (old || read().stopped === false) update({ stopped: true })
        else changed()
      }
    } finally {
      if (old) await old.done
      else await registration.reconcile().catch(() => {})
    }
  }

  return {
    status, disconnect, current: () => state,
    async validate(token, signal) {
      requireLogin()
      if (validating || (token && active)) throw failure('busy', 409)
      validating = true
      try {
        const zones = await (token ? cloudflare(token, apiOptions) : api()).zones(signal)
        signal.throwIfAborted()
        requireLogin()
        if (token) store.write(token, true)
        return zones
      } finally { validating = false }
    },
    inspect(zoneId, signal) { requireLogin(); return api().inspect(zoneId, signal) },
    connect(input = read().selection) {
      requireLogin()
      if (!input || typeof input.zoneId !== 'string' || typeof input.prefix !== 'string') throw failure('invalid')
      const selection = { zoneId: input.zoneId, prefix: input.prefix.trim().toLowerCase() }
      if (active && !active.controller.signal.aborted && active.selection.zoneId === selection.zoneId && active.selection.prefix === selection.prefix) return
      validPrefix(selection.prefix)
      if (active && state.phase === 'connected' && !active.switching) {
        const item = active
        item.switching = switchAddress(item, selection).finally(() => { item.switching = null })
        return item.switching
      }
      if (validating || active) throw failure('busy', 409)
      if (!store.read()) throw failure('token')
      const controller = new AbortController()
      const item = { controller, selection }
      set('starting')
      active = item
      item.done = supervise(selection, controller.signal)
        .catch(() => { state = { phase: 'error', reason: 'failed' } })
        .finally(() => { if (active === item) active = null })
    },
  }
}
