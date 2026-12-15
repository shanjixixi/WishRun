// Shared harness for the real-render tests: a --no-engine kernel on a temp data dir + a system
// Chromium/Chrome driven over CDP with Node's built-in fetch / WebSocket. Zero dependencies.
//
// #96 (CI on ubuntu-latest = Ubuntu 26.04, kernel.apparmor_restrict_unprivileged_userns=1):
//  - /usr/bin/chromium there is an unpackaged build with no AppArmor userns profile; it aborts with
//    "FATAL ... No usable sandbox!" (SIGABRT) before DevTools listens. /usr/bin/google-chrome (the .deb, which
//    ships the AppArmor profile) starts fine. So Google Chrome is preferred over Chromium on Linux.
//  - A child killed by a signal has exitCode === null and signalCode set. The old cleanup waited for an 'exit'
//    event that had already fired, so it hung forever, the kernel was never stopped and the whole `node --test`
//    run blocked until the 10-minute job limit. exited() below checks both fields.
//  - Linux Chrome forks zygote/renderer/crashpad children that outlive a SIGKILL of the main pid and keep
//    writing the profile dir (CI: rmSync → ENOTEMPTY on <profile>/Default). Chromium now runs in its own process
//    group and is stopped by killing the whole group and waiting until the group is empty.
//  - Every network wait is bounded, the browser's stderr is kept for the failure message, and the test's
//    AbortSignal (aborted on test timeout) kills both children, so a stuck test can never wedge the suite.
import { AsyncLocalStorage } from 'node:async_hooks'
import { killTree } from '../../src/harness/cli-process.mjs'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { inspect } from 'node:util'

const T0 = Date.now()
/** IC_RENDER_TRACE=1 for all steps, or lock for just the inter-process timeline. */
export function trace(msg) {
  const mode = process.env.IC_RENDER_TRACE
  if (!mode || (mode === 'lock' && !msg.startsWith('lock '))) return
  process.stderr.write(`[render ${new Date().toISOString()} +${Date.now() - T0}ms pid=${process.pid} ${basename(process.argv[1] || '')}] ${msg}\n`)
}

const STALE_MS = 150_000
const LOCK_DIR = join(tmpdir(), `infinite-code-render-${process.getuid?.() ?? 'local'}.lock`)
const renderSignal = new AsyncLocalStorage()

function lockWaitMs() {
  const ms = Number(process.env.IC_RENDER_LOCK_WAIT_MS ?? 180_000)
  // Node timers overflow above 2^31-1. Leave room for the active test budget.
  const max = 2 ** 31 - 1 - STALE_MS
  if (!Number.isInteger(ms) || ms <= 0 || ms > max) {
    throw new RangeError(`IC_RENDER_LOCK_WAIT_MS must be an integer between 1 and ${max}`)
  }
  return ms
}

// Publish a *non-empty* directory in one rename. POSIX refuses to replace another
// non-empty directory. A crash before publication cannot leave a half-written owner.
function tryClaim(dir) {
  const staging = mkdtempSync(dir + '-')
  const owner = `${process.pid}-${Date.now()}-${staging.slice(-6)}`
  try {
    mkdirSync(join(staging, owner))
    renameSync(staging, dir)
    return owner
  } catch (err) {
    rmSync(staging, { recursive: true, force: true })
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(err.code) && existsSync(dir)) return
    if (!['EEXIST', 'ENOTEMPTY'].includes(err.code)) throw err
  }
}

// Remove only the observed generation. A competing reaper or a late release
// can never remove a successor's marker, and rmdir refuses a non-empty lock.
function dropClaim(dir, owner) {
  try { rmdirSync(join(dir, owner)) } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
  try { rmdirSync(dir) } catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(err.code)) throw err
  }
  return true
}

function pidGone(pid) {
  try { process.kill(pid, 0); return false } catch (err) { return err.code === 'ESRCH' }
}

export async function acquireRenderLock({ signal, dir = LOCK_DIR, timeoutMs = lockWaitMs() } = {}) {
  const start = performance.now()
  let lastOwner
  while (performance.now() - start < timeoutMs) {
    signal?.throwIfAborted()
    let owner
    try { [owner] = readdirSync(dir) } catch (err) { if (err.code !== 'ENOENT') throw err }
    if (!owner) {
      const mine = tryClaim(dir)
      if (!mine) continue
      const acquired = performance.now()
      const release = () => {
        process.off('exit', release)
        if (dropClaim(dir, mine)) trace(`lock released owner=${mine} held=${Math.round(performance.now() - acquired)}ms`)
      }
      process.once('exit', release)
      trace(`lock acquired owner=${mine} waited=${Math.round(acquired - start)}ms`)
      return release
    }
    const [pid, since] = owner.split('-').map(Number)
    const expired = Date.now() - since >= STALE_MS
    if (expired || pidGone(pid)) {
      trace(`lock reclaim owner=${owner} reason=${expired ? 'expired' : 'dead'}`)
      dropClaim(dir, owner)
      continue
    }
    if (owner !== lastOwner) trace(`lock queued owner=${owner}`)
    lastOwner = owner
    const left = timeoutMs - (performance.now() - start)
    if (left > 0) await sleep(Math.min(100, left))
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for render lock ${dir} (owner pid-timestamp-id=${lastOwner})`)
}

/** Acquire before ports, kernel or in-process server. Keep the original active
 *  budget for killOnAbort, and hold the lock through the body's entire finally. */
export function renderTest(name, { timeout = 120_000, ...options }, body) {
  if (timeout >= STALE_MS) throw new RangeError('render timeout must be shorter than the lock lifetime')
  const waitMs = lockWaitMs()
  return test(name, { ...options, timeout: waitMs + timeout }, async t => {
    const release = await acquireRenderLock({ signal: t.signal, timeoutMs: waitMs })
    try {
      const signal = AbortSignal.any([t.signal, AbortSignal.timeout(timeout)])
      // Nested waits (including Chromium startup) inherit this test's cancellation.
      await renderSignal.run(signal, body, signal, t)
      signal.throwIfAborted()
    } finally {
      release()
    }
  })
}

export function findChromium() {
  const env = process.env.INFINITE_CODE_CHROMIUM
  const candidates = env ? [env] : []
  if (process.platform === 'win32') {
    for (const dir of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
      if (dir) candidates.push(join(dir, 'Google', 'Chrome', 'Application', 'chrome.exe'))
    }
  }
  for (const cache of [join(homedir(), 'Library/Caches/ms-playwright'), join(homedir(), '.cache/ms-playwright')]) {
    if (!existsSync(cache)) continue
    for (const dir of readdirSync(cache).filter(d => /^chromium-\d+$/.test(d)).sort().reverse()) {
      candidates.push(join(cache, dir, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'))
      candidates.push(join(cache, dir, 'chrome-mac/Chromium.app/Contents/MacOS/Chromium'))
      candidates.push(join(cache, dir, 'chrome-linux/chrome'))
    }
  }
  candidates.push('/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    // Linux: packaged Google Chrome first (AppArmor userns profile), then distro Chromium.
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser')
  return candidates.find(p => p && existsSync(p)) || null
}

/** n distinct free ports (all listeners stay open until every port is assigned, so none repeats). */
export async function freePorts(n) {
  const servers = []
  try {
    for (let i = 0; i < n; i++) {
      const s = createServer()
      await new Promise((resolve, reject) => { s.once('error', reject); s.listen(0, '127.0.0.1', resolve) })
      servers.push(s)
    }
    return servers.map(s => s.address().port)
  } finally {
    await Promise.all(servers.map(s => new Promise(r => s.close(r))))
  }
}

export const sleep = ms => new Promise(r => setTimeout(r, ms))

const WAIT_MS = 25_000
/** waitFor(fn, label[, signal]) or waitFor(fn, ms, label[, signal]). */
export async function waitFor(fn, timeoutMs = WAIT_MS, what, signal = renderSignal.getStore()) {
  if (typeof timeoutMs === 'string') {
    signal = what ?? signal
    what = timeoutMs
    timeoutMs = WAIT_MS
  }
  what ??= 'condition'
  signal?.throwIfAborted()
  trace(`wait ${what}`)
  const until = performance.now() + timeoutMs
  const cancelled = Promise.withResolvers()
  const onAbort = () => cancelled.resolve()
  signal?.addEventListener('abort', onAbort, { once: true })
  let last
  try {
    do {
      try {
        const result = await Promise.race([fn(), cancelled.promise])
        signal?.throwIfAborted()
        if (result) { trace(`done ${what}`); return result }
        last = `result=${inspect(result)}`
      } catch (err) {
        signal?.throwIfAborted()
        if (err?.fatal) throw err
        last = `error=${err?.stack || inspect(err)}`
      }
      const left = until - performance.now()
      if (left <= 0) break
      await Promise.race([sleep(Math.min(100, left)), cancelled.promise])
      signal?.throwIfAborted()
    } while (performance.now() < until)
    throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}; last ${last}`)
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

export const fetchBounded = (url, init = {}, ms = 5000) => fetch(url, { ...init, signal: AbortSignal.timeout(ms) })

/** Resolves once the child has exited, whether by exit code or by signal. */
export function exited(proc) {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve()
  return new Promise(r => proc.once('exit', r))
}

const groupAlive = pid => { try { process.kill(-pid, 0); return true } catch { return false } }

// A losing timeout in Promise.race would keep a finished test worker alive for up to 5s.
async function exitsWithin(done, ms) {
  let timer
  const limit = new Promise(resolve => { timer = setTimeout(resolve, ms, false) })
  try { return await Promise.race([done.then(() => true), limit]) } finally { clearTimeout(timer) }
}

/** Signal the child (its whole process group if it was spawned detached), wait up to graceMs, then SIGKILL;
 *  never waits forever. */
export async function stop(proc, signal = 'SIGTERM', graceMs = 5000) {
  if (!proc) return
  if (proc.killTree) {
    proc.killTree()
    const until = Date.now() + graceMs
    while (process.platform !== 'win32' && Date.now() < until && groupAlive(proc.pid)) await sleep(50)
    await exitsWithin(exited(proc), 2000)
    return
  }
  if (proc.exitCode === null && proc.signalCode === null) { try { proc.kill(signal) } catch {} }
  const done = exited(proc)
  if (await exitsWithin(done, graceMs)) return
  try { proc.kill('SIGKILL') } catch {}
  await exitsWithin(done, 2000)
}

export function startKernel({ repo, root, port, mcpPort }) {
  const dataDir = join(root, 'data')
  const proc = spawn(process.execPath, ['main.mjs', '--no-engine', '--port', String(port), '--mcp-port', String(mcpPort),
    '--data-dir', dataDir, '--workspace', join(root, 'ws')], { cwd: repo, stdio: 'ignore', env: { ...process.env, HERMES_HOME: join(root, 'hermes') } })
  return { proc, dataDir, base: `http://127.0.0.1:${port}` }
}

/** Launch headless Chromium and wait for its first page target; fail fast with stderr if it dies first. */
export async function launchChromium({ binary, debugPort, userDataDir, extraArgs = [] }) {
  const proc = spawn(binary, ['--headless=new', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${userDataDir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-gpu',
    // Without these, macOS Chrome blocks the first HTTP request on a Keychain prompt nobody sees.
    '--use-mock-keychain', '--password-store=basic', '--hide-scrollbars', ...extraArgs, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' })
  proc.killTree = () => killTree(proc, 'SIGKILL')
  let stderr = ''
  proc.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); trace(`chromium: ${String(d).trim().slice(0, 300)}`) })
  proc.once('error', e => { stderr += `\nspawn error: ${e.message}` })
  trace(`spawned ${binary}`)
  const tail = () => stderr.trim().split('\n').slice(-12).join('\n')
  try {
    await waitFor(async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw Object.assign(new Error(`Chromium exited before DevTools came up (code=${proc.exitCode} signal=${proc.signalCode})`), { fatal: true })
      }
      return (await (await fetchBounded(`http://127.0.0.1:${debugPort}/json/list`, {}, 3000)).json()).some(t => t.type === 'page')
    }, 'chromium')
  } catch (e) {
    await stop(proc, 'SIGKILL')
    throw new Error(`${e.message}\n--- ${binary} stderr (tail) ---\n${tail()}`)
  }
  return { proc, stderrTail: tail }
}

/** Minimal CDP client over the initial about:blank page target. Every call is bounded. */
export async function openPage(debugPort) {
  const list = await (await fetchBounded(`http://127.0.0.1:${debugPort}/json/list`)).json()
  const target = list.find(t => t.type === 'page')
  if (!target) throw new Error('no page target in Chromium')
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket open timed out')), 10000)
    ws.onopen = () => { clearTimeout(timer); resolve() }
    ws.onerror = e => { clearTimeout(timer); reject(new Error(`CDP WebSocket error: ${e?.message || 'unknown'}`)) }
  })
  let seq = 0
  const pending = new Map()
  ws.onmessage = ev => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
    }
  }
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    if (method !== 'Runtime.evaluate') trace(`cdp ${method}`)
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP ${method} timed out`)) }, 15000)
    pending.set(id, { resolve: v => { clearTimeout(timer); resolve(v) }, reject: e => { clearTimeout(timer); reject(e) } })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate failed')
    return r.result.value
  }
  return { send, evaluate, close: () => { try { ws.close() } catch {} } }
}

export async function rpc(base, name, input) {
  const res = await fetchBounded(`${base}/api/rpc/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ input }),
  }, 10000)
  if (res.status !== 200) throw new Error(`${name} -> HTTP ${res.status}`)
  return res.json()
}

/** On test abort (timeout / cancel) kill the children right away, so a stuck test body cannot keep the file alive. */
export function killOnAbort(signal, procs) {
  const onAbort = () => { for (const p of procs()) { try { p?.killTree ? p.killTree() : p?.kill('SIGKILL') } catch {} } }
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  return () => signal?.removeEventListener('abort', onAbort)
}
