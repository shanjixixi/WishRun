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
import { makeProtection, safeRemove } from '../../src/shared/safe-remove.mjs'
import {
  EXCLUDED_TEMP_NAME, OWNED_TEMP_NAME, canonicalPath, findChromeSingletonDir, registerTemp, releaseGoneTemps, systemTempRoots,
  unregisterTemp,
} from '../../src/shared/temp-registry.mjs'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync,
  statSync, unlinkSync, utimesSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'

const T0 = Date.now()
/** IC_RENDER_TRACE=1 for all steps, or lock for just the inter-process timeline. */
export function trace(msg) {
  const mode = process.env.IC_RENDER_TRACE
  if (!mode || (mode === 'lock' && !msg.startsWith('lock '))) return
  process.stderr.write(`[render ${new Date().toISOString()} +${Date.now() - T0}ms pid=${process.pid} ${basename(process.argv[1] || '')}] ${msg}\n`)
}

// ---- Render lock (#143) ------------------------------------------------------------------------------------
// Every renderTest of one worktree runs alone: a kernel + Chromium per test is heavy and the timings in the
// UI assertions assume an idle machine. Each renderTest already owns its ports, temp root and Chromium
// profile, so different worktrees (parallel task cards running build / gate / review) do not need to wait
// for each other; the lock namespace is therefore derived from the worktree this helper lives in.
//
//   <tmpdir>/infinite-code-render-<uid>-<key>.lock        mutex: one marker dir <pid>-<since>-<id>, published by rename
//   <tmpdir>/infinite-code-render-<uid>-<key>.lock.queue  FIFO: one empty file per waiter <seq>-<pid>-<since>-<id>
//
// Only the waiter holding the smallest ticket may claim the mutex, so a late arrival can never overtake an
// earlier one. A ticket whose process is gone, or that stopped being refreshed (stalled process, reused pid),
// is dropped by whoever sees it; a waiter that finds its own ticket dropped requeues at the tail. Tickets are
// removed on acquire, cancel, timeout and process exit, and the queue directory is removed once empty.
const STALE_MS = 150_000
// FIFO wait = hold times queued ahead (#143: max 50s alone, 55s with three worktrees in parallel; old max 118s).
// The budget keeps the per-test Node timeout (wait + body) well inside the 900s gate. IC_RENDER_LOCK_WAIT_MS overrides.
const DEFAULT_WAIT_MS = 240_000
const TICKET_STALE_MS = 30_000
const HEARTBEAT_MS = 1_000
const POLL_MS = 100
const LOCK_PREFIX = `infinite-code-render-${process.getuid?.() ?? 'local'}-`
const NAMESPACE_ENTRY = new RegExp(`^${LOCK_PREFIX}[0-9a-f]{12}\\.lock(\\.queue|-\\w{6})?$`)
const TICKET = /^(\d{12})-(\d+)-(\d+)-[0-9a-f]+$/
const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)))
const renderSignal = new AsyncLocalStorage()

function lockWaitMs() {
  const ms = Number(process.env.IC_RENDER_LOCK_WAIT_MS ?? DEFAULT_WAIT_MS)
  // Node timers overflow above 2^31-1. Leave room for the active test budget.
  const max = 2 ** 31 - 1 - STALE_MS
  if (!Number.isInteger(ms) || ms <= 0 || ms > max) {
    throw new RangeError(`IC_RENDER_LOCK_WAIT_MS must be an integer between 1 and ${max}`)
  }
  return ms
}

function worktreeIdentity() {
  let root = REPO_ROOT
  try { root = realpathSync.native(REPO_ROOT) } catch {}
  return process.platform === 'win32' ? root.toLowerCase() : root
}

/** Lock directory of one worktree: the same identity shares one mutex and queue, another identity is independent.
 *  The identity defaults to the real path of the repository/worktree containing this helper; IC_RENDER_LOCK_KEY
 *  replaces it (giving every worktree the same key serializes them all again). Only a hash reaches the path. */
export function renderLockDir({ identity = process.env.IC_RENDER_LOCK_KEY || worktreeIdentity(), root = tmpdir() } = {}) {
  const key = createHash('sha256').update(String(identity)).digest('hex').slice(0, 12)
  return join(root, `${LOCK_PREFIX}${key}.lock`)
}

const queueOf = dir => `${dir}.queue`

function listDir(dir) {
  try { return readdirSync(dir) } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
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

function ownerStale(owner) {
  const [pid, since] = owner.split('-').map(Number)
  if (Date.now() - since >= STALE_MS) return 'expired'
  if (pidGone(pid)) return 'dead'
}

function removeFile(path) {
  try { unlinkSync(path); return true } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
}

// rmdir refuses a queue that still holds tickets, so an arrival racing with this can at worst see ENOENT and retry.
function removeQueueIfEmpty(queue) {
  try { rmdirSync(queue) } catch (err) {
    const busy = ['ENOENT', 'ENOTEMPTY', 'EEXIST'].concat(process.platform === 'win32' ? ['EPERM', 'EBUSY', 'EACCES'] : [])
    if (!busy.includes(err.code)) throw err
  }
}

/** Take a ticket strictly after every ticket already queued. Arrivals racing for the same number are
 *  ordered by pid/id; neither can overtake a waiter that was queued before both of them looked. */
function enqueue(queue) {
  for (let attempt = 1; ; attempt++) {
    let seq = 0
    for (const name of listDir(queue)) seq = Math.max(seq, Number(TICKET.exec(name)?.[1] ?? 0))
    const ticket = `${String(seq + 1).padStart(12, '0')}-${process.pid}-${Date.now()}-${randomBytes(3).toString('hex')}`
    // Not recursive: a lock whose parent directory was removed must fail instead of resurrecting the tree.
    try { mkdirSync(queue) } catch (err) { if (err.code !== 'EEXIST') throw err }
    try {
      closeSync(openSync(join(queue, ticket), 'wx'))
      return ticket
    } catch (err) {
      // ENOENT: the last waiter removed the empty queue between mkdir and open (Windows may report EPERM).
      const retry = ['ENOENT', 'EEXIST'].includes(err.code) || (process.platform === 'win32' && err.code === 'EPERM' && attempt < 50)
      if (!retry) throw err
    }
  }
}

/** Live tickets in FIFO order; dead or no-longer-refreshed tickets are dropped on sight. */
function liveTickets(queue, now = Date.now()) {
  const live = []
  for (const name of listDir(queue).sort()) {
    const ticket = TICKET.exec(name)
    if (!ticket) continue
    let reason = pidGone(Number(ticket[2])) ? 'dead' : undefined
    if (!reason) {
      let mtime
      try { mtime = statSync(join(queue, name)).mtimeMs } catch (err) {
        if (err.code === 'ENOENT') continue
        throw err
      }
      if (now - mtime >= TICKET_STALE_MS) reason = 'stale'
    }
    if (!reason) { live.push(name); continue }
    if (removeFile(join(queue, name))) trace(`lock reap ticket=${name} reason=${reason} ns=${basename(queue)}`)
  }
  return live
}

function tidyQueue(queue) {
  liveTickets(queue)
  removeQueueIfEmpty(queue)
}

function touch(path) {
  const now = new Date()
  try { utimesSync(path, now, now); return true } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
}

/** Best-effort cleanup of namespaces left behind by killed runs, typically a gate killed on timeout in a
 *  worktree that has since been removed. Drops exactly what those namespaces' own waiters would drop: owners
 *  that are dead or expired, tickets that are dead or stale, empty queues and orphaned claim staging dirs. */
export function sweepRenderLocks(root = tmpdir()) {
  for (const name of listDir(root)) {
    const entry = NAMESPACE_ENTRY.exec(name)
    if (!entry) continue
    const path = join(root, name)
    try {
      if (entry[1] === '.queue') tidyQueue(path)
      else if (entry[1]) {
        const [owner] = listDir(path)
        const orphan = owner ? pidGone(Number(owner.split('-')[0])) : Date.now() - statSync(path).mtimeMs >= STALE_MS
        if (orphan) rmSync(path, { recursive: true, force: true })
      } else {
        const [owner] = listDir(path)
        if (!owner) removeQueueIfEmpty(path)
        else if (ownerStale(owner)) dropClaim(path, owner)
      }
    } catch (err) {
      if (err.code !== 'ENOENT') trace(`lock sweep ${name} failed: ${err.code || err.message}`)
    }
  }
}

// One exit hook for every held lock and queued ticket of this process.
const atExit = new Set()
function onExit(fn) {
  if (atExit.size === 0) process.on('exit', runAtExit)
  atExit.add(fn)
}
function offExit(fn) {
  atExit.delete(fn)
  if (atExit.size === 0) process.off('exit', runAtExit)
}
function runAtExit() {
  for (const fn of [...atExit]) {
    try { fn() } catch {}
  }
}

function pause(ms, signal) {
  return new Promise(resolve => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve() }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

const sweptRoots = new Set()

export async function acquireRenderLock({ signal, dir = renderLockDir(), timeoutMs = lockWaitMs() } = {}) {
  signal?.throwIfAborted()
  const start = performance.now()
  const queue = queueOf(dir)
  const ns = basename(dir)
  if (!sweptRoots.has(dirname(dir))) {
    sweptRoots.add(dirname(dir))
    sweepRenderLocks(dirname(dir))
  }
  let ticket = enqueue(queue)
  let beat = Date.now()
  const leave = () => {
    if (ticket && removeFile(join(queue, ticket))) trace(`lock dequeued ticket=${ticket} ns=${ns}`)
    ticket = undefined
  }
  const quit = () => { leave(); removeQueueIfEmpty(queue) }
  onExit(quit)
  trace(`lock enqueued ticket=${ticket} ns=${ns}`)
  let lastOwner
  let ahead = []
  try {
    for (;;) {
      signal?.throwIfAborted()
      if (Date.now() - beat >= HEARTBEAT_MS) {
        beat = Date.now()
        touch(join(queue, ticket))
      }
      const live = liveTickets(queue)
      const position = live.indexOf(ticket)
      if (position < 0) {
        // Dropped as stale while this process was stalled: go to the back of the line.
        ticket = enqueue(queue)
        beat = Date.now()
        trace(`lock requeued ticket=${ticket} ns=${ns}`)
        continue
      }
      ahead = live.slice(0, position)
      let owner
      try { [owner] = readdirSync(dir) } catch (err) { if (err.code !== 'ENOENT') throw err }
      if (position === 0) {
        if (!owner) {
          const mine = tryClaim(dir)
          if (!mine) continue
          leave()
          removeQueueIfEmpty(queue)
          const acquired = performance.now()
          const release = () => {
            offExit(release)
            if (dropClaim(dir, mine)) trace(`lock released owner=${mine} held=${Math.round(performance.now() - acquired)}ms ns=${ns}`)
            tidyQueue(queue)
          }
          onExit(release)
          trace(`lock acquired owner=${mine} waited=${Math.round(acquired - start)}ms ns=${ns}`)
          return release
        }
        const reason = ownerStale(owner)
        if (reason) {
          trace(`lock reclaim owner=${owner} reason=${reason} ns=${ns}`)
          dropClaim(dir, owner)
          continue
        }
      }
      if (owner && owner !== lastOwner) trace(`lock queued owner=${owner} ahead=${ahead.length} ns=${ns}`)
      lastOwner = owner ?? lastOwner
      const left = timeoutMs - (performance.now() - start)
      if (left <= 0) break
      await pause(Math.min(POLL_MS, left), signal)
    }
    throw new Error(`timed out after ${timeoutMs}ms waiting for render lock ${dir} (owner pid-timestamp-id=${lastOwner}; `
      + `${ahead.length} queued ahead${ahead.length ? ': ' + ahead.join(', ') : ''})`)
  } finally {
    offExit(quit)
    if (ticket) {
      leave()
      tidyQueue(queue)
    }
  }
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
      releaseGoneTemps()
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

// One stop per process: a test timeout runs killOnAbort and then the test's finally block. A second SIGTERM
// makes Chromium exit mid-shutdown and leave its temp dirs behind, so later calls share the first Promise.
const stopping = new WeakMap()

/** Signal the child (its whole process group if it was spawned detached), wait up to graceMs, then SIGKILL;
 *  never waits forever. Repeated or concurrent calls for the same process return the first call's Promise. */
export function stop(proc, signal = 'SIGTERM', graceMs) {
  if (!proc) return Promise.resolve()
  let pending = stopping.get(proc)
  if (!pending) {
    pending = stopOnce(proc, signal, graceMs).then(() => afterStop(proc))
    stopping.set(proc, pending)
  }
  return pending
}

// #150: every temp root a render test hands to startKernel / launchChromium is registered (kind render-root, this
// worktree): the nearest ancestor that is a direct child of an allowed system temp root and has an owned mkdtemp
// name. Its holders are this test process plus every process the helper starts on it — the kernel, the browser with
// its whole process group — added right after the spawn, never replacing the holders already there. So when the test
// process is killed while the browser keeps running, the root stays until the browser has exited too; only then do
// the hygiene sweep and the card's terminal cleanup reclaim it. Registered roots this process has already removed are
// unregistered at the end of each renderTest and at exit.
const canonicalRoots = roots => (roots || []).map(r => canonicalPath(r))

export function registerRenderRoot(path, roots = systemTempRoots(), holders = []) {
  roots = canonicalRoots(roots)
  let cur = canonicalPath(path)
  for (;;) {
    const parent = dirname(cur)
    if (!cur || parent === cur) return ''
    if (roots.includes(parent)) {
      const name = basename(cur)
      if (!OWNED_TEMP_NAME.test(name) || EXCLUDED_TEMP_NAME.test(name)) return ''
      return registerTemp({ path: cur, kind: 'render-root', worktree: REPO_ROOT, holders: [{ pid: process.pid, group: false }, ...holders] }) ? cur : ''
    }
    cur = parent
  }
}

// #150: Chromium keeps its process-singleton dir (SingletonSocket / SingletonCookie) in the system temp dir, outside
// the profile, and leaves it behind whenever it is killed. launchChromium registers that dir (located through the
// profile's SingletonSocket link, so it is this browser's own) held by the browser's process group — only when it is a direct
// child of an allowed temp root; a link pointing anywhere else is recorded and never touched. Once the browser has
// exited, the leftover goes through safeRemove; the registration is dropped only when the dir is really gone, so a
// failed removal stays claimable by the hygiene sweep.
function trackChromeSingleton(proc, userDataDir, roots) {
  if (proc.chromeSingleton || proc.chromeSingletonCleanup) return
  proc.chromeSingleton = ''
  roots = canonicalRoots(roots)
  const dir = findChromeSingletonDir(userDataDir)
  if (!dir) return
  if (!roots.includes(dirname(dir))) {
    proc.chromeSingletonCleanup = { name: basename(dir), reason: 'outside-temp-root' }
    trace(`chrome singleton ${basename(dir)} outside the temp roots: left alone`)
    return
  }
  if (!registerTemp({ path: dir, kind: 'chrome-singleton', holders: [{ pid: proc.pid, group: proc.processGroup === true }], worktree: REPO_ROOT })) {
    proc.chromeSingletonCleanup = { name: basename(dir), reason: 'not-registered' }
    return
  }
  proc.chromeSingleton = dir
  proc.chromeSingletonRoot = dirname(dir)
}

const SINGLETON_PROTECT = makeProtection({ contain: [REPO_ROOT, join(homedir(), '.hermes')], inside: [REPO_ROOT, join(homedir(), '.hermes')] })

// ---- Active child tracking (#218) ---------------------------------------------------------------------------
// launchChromium spawns Chrome detached (own POSIX process group) so stop() can reap renderer/gpu helpers cleanly.
// Because a detached process group does not receive signals sent to the test runner's process group (gate-runner
// timeout/abort sends SIGTERM then SIGKILL 1500ms later; Ctrl-C sends SIGINT) and survives an abrupt process.exit(),
// real-render tracks every live child it spawns. Signal listeners are attached only while at least one child is live
// and detached as soon as all children exit.
const SHUTDOWN_SIGNALS = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP']
const SIGNAL_GRACE_MS = 800
const SIGNAL_HARD_DEADLINE_MS = 1100
const activeChildren = new Set()
let signalHandlersAttached = false
let signalShutdown = null

function sendChildSignal(proc, sig) {
  try {
    if (proc.killTree) proc.killTree(sig)
    else if (proc.processGroup && process.platform !== 'win32' && proc.pid) process.kill(-proc.pid, sig)
    else proc.kill(sig)
  } catch {}
}

function childOrGroupAlive(proc) {
  if (!proc?.pid) return false
  if (proc.exitCode === null && proc.signalCode === null) return true
  return Boolean(proc.processGroup && process.platform !== 'win32' && groupAlive(proc.pid))
}

function killRemainingChildrenOnExit() {
  for (const proc of [...activeChildren]) {
    if (childOrGroupAlive(proc)) sendChildSignal(proc, 'SIGTERM')
    activeChildren.delete(proc)
  }
  detachSignalHandlers()
}

function detachSignalHandlers() {
  if (!signalHandlersAttached) return
  signalHandlersAttached = false
  offExit(killRemainingChildrenOnExit)
  for (const sig of SHUTDOWN_SIGNALS) process.off(sig, onTerminationSignal)
}

function syncSignalHandlers() {
  if (activeChildren.size > 0 && !signalHandlersAttached) {
    signalHandlersAttached = true
    onExit(killRemainingChildrenOnExit)
    for (const sig of SHUTDOWN_SIGNALS) process.on(sig, onTerminationSignal)
  } else if (activeChildren.size === 0 && signalHandlersAttached) {
    detachSignalHandlers()
  }
}

function untrackChild(proc) {
  if (activeChildren.delete(proc)) syncSignalHandlers()
}

function trackChild(proc) {
  if (!proc?.pid) return
  activeChildren.add(proc)
  syncSignalHandlers()
  proc.once('exit', () => {
    if (!proc.processGroup || process.platform === 'win32' || !groupAlive(proc.pid)) untrackChild(proc)
  })
}

function reRaiseSignal(sig) {
  detachSignalHandlers()
  if (process.listenerCount(sig) > 0) {
    signalShutdown = null
    syncSignalHandlers()
    return
  }
  if (process.platform === 'win32') process.exit(sig === 'SIGINT' ? 130 : 143)
  process.kill(process.pid, sig)
}

function onTerminationSignal(sig) {
  // Second signal while tearing down: escalate immediately to SIGKILL and re-raise.
  if (signalShutdown) {
    for (const proc of [...activeChildren]) {
      if (childOrGroupAlive(proc)) sendChildSignal(proc, 'SIGKILL')
    }
    activeChildren.clear()
    detachSignalHandlers()
    runAtExit()
    releaseGoneTemps()
    reRaiseSignal(sig)
    return
  }
  signalShutdown = sig
  const snapshot = [...activeChildren]
  trace(`signal ${sig}: stopping ${snapshot.length} active child(ren)`)
  const stops = snapshot.map(proc => {
    if (proc.chromeSingletonLookup && !proc.chromeSingleton && !proc.chromeSingletonCleanup) {
      trackChromeSingleton(proc, proc.chromeSingletonLookup.userDataDir, proc.chromeSingletonLookup.tempRoots)
    }
    return stop(proc, 'SIGTERM', SIGNAL_GRACE_MS)
  })
  let deadlineTimer
  const deadline = new Promise(resolve => { deadlineTimer = setTimeout(resolve, SIGNAL_HARD_DEADLINE_MS) })
  Promise.race([Promise.allSettled(stops), deadline]).finally(() => {
    clearTimeout(deadlineTimer)
    for (const proc of snapshot) {
      if (childOrGroupAlive(proc)) sendChildSignal(proc, 'SIGKILL')
      activeChildren.delete(proc)
    }
    detachSignalHandlers()
    runAtExit()
    releaseGoneTemps()
    reRaiseSignal(sig)
  })
}

async function afterStop(proc) {
  try {
    if (!proc.chromeSingleton && !proc.chromeSingletonCleanup && proc.chromeSingletonLookup) {
      trackChromeSingleton(proc, proc.chromeSingletonLookup.userDataDir, proc.chromeSingletonLookup.tempRoots)
    }
    const dir = proc.chromeSingleton
    if (!dir) return
    proc.chromeSingleton = ''
    if (!(await exitsWithin(exited(proc), 2000))) {
      proc.chromeSingletonCleanup = { name: basename(dir), reason: 'browser-alive' }
      return
    }
    const r = await safeRemove(dir, { root: proc.chromeSingletonRoot, expect: 'dir', protect: SINGLETON_PROTECT })
    proc.chromeSingletonCleanup = { name: basename(dir), ...r }
    if (r.removed || r.reason === 'gone') unregisterTemp(dir)
    trace(`cleanup chrome singleton ${basename(dir)}: ${r.removed ? 'removed' : r.reason}${r.error ? ` (${r.error})` : ''}`)
  } finally {
    if (!childOrGroupAlive(proc)) untrackChild(proc)
  }
}

async function stopOnce(proc, signal, graceMs) {
  const gracefulBrowser = proc.gracefulStop === true
  const requestedSignal = gracefulBrowser && signal === 'SIGKILL' ? 'SIGTERM' : signal
  const waitMs = graceMs ?? (gracefulBrowser ? 1500 : 5000)
  const send = sig => sendChildSignal(proc, sig)
  if (proc.exitCode === null && proc.signalCode === null) {
    trace(`cleanup ${requestedSignal} pid=${proc.pid} processGroup=${proc.processGroup === true}`)
    send(requestedSignal)
  }
  const done = exited(proc)
  if (proc.processGroup && process.platform !== 'win32' && proc.pid) {
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline && groupAlive(proc.pid)) await sleep(Math.min(25, deadline - Date.now()))
    if (!groupAlive(proc.pid)) return
    trace(`cleanup SIGKILL pid=${proc.pid} processGroup=true`)
    send('SIGKILL')
    const killDeadline = Date.now() + 2000
    while (Date.now() < killDeadline && groupAlive(proc.pid)) await sleep(25)
    await exitsWithin(done, 2000)
    return
  }
  if (await exitsWithin(done, waitMs)) return
  send('SIGKILL')
  await exitsWithin(done, 2000)
}

export function startKernel({ repo, root, port, mcpPort }) {
  const dataDir = join(root, 'data')
  const proc = spawn(process.execPath, ['main.mjs', '--no-engine', '--port', String(port), '--mcp-port', String(mcpPort),
    '--data-dir', dataDir, '--workspace', join(root, 'ws')], { cwd: repo, stdio: 'ignore', env: { ...process.env, HERMES_HOME: join(root, 'hermes') } })
  trackChild(proc)
  registerRenderRoot(root, undefined, proc.pid ? [{ pid: proc.pid, group: false }] : [])
  return { proc, dataDir, base: `http://127.0.0.1:${port}` }
}

/** Launch headless Chromium and wait for its first page target; fail fast with stderr if it dies first. */
export async function launchChromium({ binary, debugPort, userDataDir, extraArgs = [], tempRoots = systemTempRoots() }) {
  renderSignal.getStore()?.throwIfAborted()
  const proc = spawn(binary, ['--headless=new', `--remote-debugging-port=${debugPort}`, `--user-data-dir=${userDataDir}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-gpu',
    // --headless=new still plays page audio (e.g. Web Audio notification chimes) through the host's speakers.
    '--mute-audio',
    // Without these, macOS Chrome blocks the first HTTP request on a Keychain prompt nobody sees.
    '--use-mock-keychain', '--password-store=basic', '--hide-scrollbars', ...extraArgs, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' })
  proc.gracefulStop = true
  proc.processGroup = process.platform !== 'win32'
  proc.killTree = signal => killTree(proc, signal)
  proc.chromeSingletonLookup = { userDataDir, tempRoots }
  trackChild(proc)
  // Synchronously after the spawn: the browser (its whole group) joins this test process as a holder of the root.
  registerRenderRoot(userDataDir, tempRoots, proc.pid ? [{ pid: proc.pid, group: proc.processGroup }] : [])
  let stderr = ''
  proc.stderr.on('data', d => { stderr = (stderr + d).slice(-4000); trace(`chromium: ${String(d).trim().slice(0, 300)}`) })
  proc.once('error', e => { stderr += `\nspawn error: ${e.message}` })
  trace(`spawned ${binary} pid=${proc.pid} processGroup=${proc.processGroup}`)
  const tail = () => stderr.trim().split('\n').slice(-12).join('\n')
  try {
    await waitFor(async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        throw Object.assign(new Error(`Chromium exited before DevTools came up (code=${proc.exitCode} signal=${proc.signalCode})`), { fatal: true })
      }
      return (await (await fetchBounded(`http://127.0.0.1:${debugPort}/json/list`, {}, 3000)).json()).some(t => t.type === 'page')
    }, 'chromium')
  } catch (e) {
    trackChromeSingleton(proc, userDataDir, tempRoots)
    await stop(proc)
    throw new Error(`${e.message}\n--- ${binary} stderr (tail) ---\n${tail()}`)
  }
  trackChromeSingleton(proc, userDataDir, tempRoots)
  return { proc, stderrTail: tail }
}

/**
 * Minimal CDP client over the initial about:blank page target, or over a second tab of the same browser
 * (`newTab`: its own page, script realm and connections, shared storage). Every call is bounded.
 */
export async function openPage(debugPort, { newTab = false } = {}) {
  const target = newTab
    ? await (await fetchBounded(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: 'PUT' })).json()
    : (await (await fetchBounded(`http://127.0.0.1:${debugPort}/json/list`)).json()).find(t => t.type === 'page')
  if (!target?.webSocketDebuggerUrl) throw new Error('no page target in Chromium')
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
  const onAbort = () => { for (const p of procs()) { void stop(p) } }
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })
  return () => signal?.removeEventListener('abort', onAbort)
}
