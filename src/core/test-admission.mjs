// One admission per OS user, independent of Git, the kernel database and the gate's private TMPDIR.
// SQLite serializes the short read/modify/write steps. No transaction spans an await or a test.
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { availableParallelism, totalmem, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { CPU_SAMPLE_MS, cpuCounters, createHostPressureGuard, hostPressureGuardEnabled, sampleCpu } from './host-pressure.mjs'

const RULES = {
  cpuHighPercent: [85, 1, 100, 'IC_TEST_CPU_HIGH_PERCENT'],
  cpuLowPercent: [65, 0, 99, 'IC_TEST_CPU_LOW_PERCENT'],
  cpuHighMs: [10_000, 1000, 3600_000, 'IC_TEST_CPU_HIGH_MS'],
  cpuLowMs: [20_000, 1000, 3600_000, 'IC_TEST_CPU_LOW_MS'],
  cpuPercent: [75, 1, 100, 'IC_TEST_CPU_PERCENT'],
  memoryPerWorkerMiB: [3072, 128, 65536, 'IC_TEST_MEMORY_PER_WORKER_MIB'],
  maxWorkers: [12, 1, 128, 'IC_TEST_MAX_WORKERS'],
  testWorkerBudget: [0, 0, 128, 'IC_TEST_WORKER_BUDGET'],
  pauseNewTestGates: [false, 0, 1, 'IC_TEST_PAUSE'],
}

export function gateSettings(patch = {}, env = {}) {
  const bad = key => { throw new RangeError('无效的测试闸设置 ' + key) }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) bad('settings')
  for (const key of Object.keys(patch)) if (!Object.hasOwn(RULES, key)) bad(key)
  const settings = {}
  for (const [key, [fallback, min, max, variable]] of Object.entries(RULES)) {
    const raw = env[variable]
    let value = Object.hasOwn(patch, key) ? patch[key] : fallback
    if (raw !== undefined) {
      if (!/^\d+$/.test(raw)) bad(variable)
      value = Number(raw)
      if (typeof fallback === 'boolean' && value <= 1) value = Boolean(value)
    }
    if (typeof fallback === 'boolean' ? typeof value !== 'boolean'
      : !Number.isInteger(value) || value < min || value > max) bad(key)
    settings[key] = value
  }
  if (settings.cpuLowPercent >= settings.cpuHighPercent) bad('cpuLowPercent')
  return settings
}

// Leave CPU for the desktop and non-test processes. Bound the estimated memory of the file workers
// (including their child kernels/browsers) independently, and avoid unlimited fan-out on large hosts.
export function testWorkerLimit(settings, { cores = availableParallelism(), memory = totalmem() } = {}) {
  if (settings.testWorkerBudget) return settings.testWorkerBudget
  const cpu = Math.floor(cores * settings.cpuPercent / 100)
  const ram = Math.floor(memory / 2 ** 20 / settings.memoryPerWorkerMiB)
  return Number.isFinite(cpu + ram) ? Math.max(1, Math.min(cpu, ram, settings.maxWorkers)) : 1
}

// A nested node:test fixture may remove all IC_* runner controls, e.g. to exercise a clean
// invocation of the cache. Preserve just its parent reference, never a trusted worker count.
function parentSession(env) {
  if (!env.INFINITE_CODE_TEST_SESSION) return null
  try {
    const parent = JSON.parse(env.INFINITE_CODE_TEST_SESSION)
    if (typeof parent?.id === 'string' && parent.id && typeof parent.dir === 'string' && parent.dir) return parent
  } catch {}
  return { id: 'invalid' }
}

export function testGateDirectory(env = process.env) {
  if (env.IC_GATE_DIRECTORY) return resolve(env.IC_GATE_DIRECTORY)
  const inherited = parentSession(env)
  if (inherited?.dir) return inherited.dir
  const parent = process.platform === 'win32' ? env.LOCALAPPDATA || tmpdir() : '/tmp'
  return join(parent, 'infinite-code-test-gate-' + (process.getuid?.() ?? 'local'))
}

export function manifestDigest(files) {
  return createHash('sha256').update(JSON.stringify([...files].sort())).digest('hex')
}

export const VALUE_FLAGS = new Set([
  '--test-reporter',
  '--test-reporter-destination',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-concurrency',
  '--test-shard',
  '--test-timeout',
  '--test-coverage-branches',
  '--test-coverage-functions',
  '--test-coverage-lines',
  '--test-coverage-include',
  '--test-coverage-exclude',
  '--import',
  '--require',
  '-r',
])

// Clamp the one-process paths too, including explicit --test-concurrency and unknown globs.
// A value belonging to another flag, or a file after --, must never become an option.
export function limitNodeTestArgs(args, limit) {
  const result = [...args]
  let found = false
  for (let i = 1; i < result.length && result[i] !== '--'; i++) {
    const arg = result[i]
    if (arg === '--test-concurrency' || arg.startsWith('--test-concurrency=')) {
      found = true
      const value = arg === '--test-concurrency' ? result[++i] : arg.slice(arg.indexOf('=') + 1)
      if (Number(value) > limit) result[i] = (arg === '--test-concurrency' ? '' : '--test-concurrency=') + limit
    } else if (VALUE_FLAGS.has(arg)) i++
  }
  if (!found) result.splice(1, 0, '--test-concurrency=' + limit)
  return result
}

const validPid = pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff
const validTicket = item => item && typeof item.id === 'string' && item.id && validPid(item.pid)
  && typeof item.merge === 'boolean' && Number.isFinite(item.at) && typeof item.held === 'boolean'
const validHolder = item => validTicket(item) && typeof item.done === 'boolean' && Array.isArray(item.groups) && item.groups.every(validPid)
const validOwner = item => validHolder(item) && Number.isInteger(item.limit) && item.limit > 0 && item.limit <= 128
  && (item.runner === null || validHolder(item.runner))
const exists = pid => {
  try { process.kill(pid, 0); return true } catch (err) {
    if (err.code === 'ESRCH') return false
    throw err // EPERM, unreadable process table, etc. are never proof of death.
  }
}

function active(holder) {
  holder.groups = holder.groups.filter(pid => exists(pid) || (process.platform !== 'win32' && exists(-pid)))
  return holder.groups.length > 0 || (!holder.done && exists(holder.pid))
}

function reconcile(state) {
  if (state?.version !== 1 || !Array.isArray(state.queue) || !state.queue.every(validTicket)
    || (state.owner !== null && !validOwner(state.owner)) || !state.settings
    || (state.cpu !== null && !(Number.isFinite(state.cpu?.at) && typeof state.cpu.paused === 'boolean'
      && (state.cpu.since === null || Number.isFinite(state.cpu.since) && state.cpu.since <= state.cpu.at)
      && (state.cpu.busy === null || Number.isFinite(state.cpu.busy) && state.cpu.busy >= 0 && state.cpu.busy <= 100)))) {
    throw new Error('测试闸记录不完整')
  }
  state.queue = state.queue.filter(item => exists(item.pid))
  const holder = state.owner
  if (!holder) return
  if (holder.runner && !active(holder.runner)) holder.runner = null
  if (!active(holder) && !holder.runner) state.owner = null
}

const reasons = {
  unknown: '预算状态未知，暂停新发', manual: '已暂停新测试', cpu: 'CPU 忙度熔断',
  memory: '等待内存恢复', running: '已有测试在运行', queue: '等待前序测试', ready: '可以启动',
}

export function gateWaitText({ position, waitedMs, reason, busy }) {
  const seconds = Math.floor(waitedMs / 1000)
  const load = busy === null ? '未知' : Math.round(busy) + '%'
  return '测试排队第 ' + (position || '?') + ' 位，已等 ' + seconds + ' 秒，' + reasons[reason]
    + '，CPU ' + load + (seconds >= 600 ? '，等待已达 10 分钟，请检查测试闸' : '')
}

function describe(state, now, settings, hardware) {
  const { cpu, queue, owner } = state
  const limit = testWorkerLimit(settings, hardware)
  const paused = settings.pauseNewTestGates ? 'manual' : cpu.paused ? 'cpu' : ''
  const first = queue.find(item => !item.held)
  const waiting = queue.map((item, i) => ({
    position: i + 1, waitedMs: Math.max(0, now - item.at), merge: item.merge, busy: cpu.busy,
    reason: item.held ? 'memory' : paused || (owner ? 'running' : first !== item ? 'queue' : 'ready'),
  }))
  return {
    settings, limit, busy: cpu.busy, sampledAt: cpu.at, paused: Boolean(paused),
    reason: paused || (owner ? 'running' : 'ready'), waiting,
    active: owner && { limit: owner.limit, merge: owner.merge, groups: owner.groups.length, draining: owner.done },
  }
}

const unknown = () => ({ paused: true, reason: 'unknown', busy: null, limit: 0, waiting: [], active: null })

export function createTestAdmission({
  env = process.env, dir = testGateDirectory(env), clock = Date.now, readCpu = cpuCounters, hardware,
  pollMs = 250, inherited = env.IC_GATE_SESSION || parentSession(env)?.id,
} = {}) {
  const path = join(dir, 'gate.sqlite')
  const marker = join(dir, 'initialized')

  function change(edit, { sample = false } = {}) {
    mkdirSync(dir, { mode: 0o700, recursive: true })
    const root = lstatSync(dir)
    if (!root.isDirectory() || (process.getuid && (root.uid !== process.getuid() || (root.mode & 0o077)))) {
      throw new Error('测试闸目录不可用')
    }
    const file = lstatSync(path, { throwIfNoEntry: false })
    if (file && !file.isFile()) throw new Error('测试闸文件不可用')
    // An absent database beside an initialization marker is not a new machine. In particular
    // never replace a lost active grant with an empty queue while the group could still be alive.
    if (!file && lstatSync(marker, { throwIfNoEntry: false })) throw new Error('测试闸文件丢失')
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const db = new DatabaseSync(path)
    try {
      db.exec('PRAGMA busy_timeout=200; BEGIN IMMEDIATE')
      if (!file) {
        db.exec('CREATE TABLE IF NOT EXISTS admission (id INTEGER PRIMARY KEY, value TEXT NOT NULL)')
        db.prepare('INSERT OR IGNORE INTO admission VALUES(1, ?)').run(JSON.stringify({
          version: 1, queue: [], owner: null, settings: {}, cpu: null,
        }))
        if (!lstatSync(marker, { throwIfNoEntry: false })) writeFileSync(marker, '1', { flag: 'wx' })
        // A malformed override must not roll back the initial schema.
        db.exec('COMMIT; BEGIN IMMEDIATE')
      }
      const before = db.prepare('SELECT value FROM admission WHERE id=1').get().value
      const state = JSON.parse(before)
      reconcile(state)
      const now = clock()
      if (sample && (!state.cpu || now < state.cpu.at || now - state.cpu.at >= CPU_SAMPLE_MS)) {
        let counters = null
        try { counters = readCpu() } catch {}
        state.cpu = sampleCpu(state.cpu, counters, now, gateSettings(state.settings, env))
      }
      const result = edit(state, now)
      const after = JSON.stringify(state)
      if (after !== before) db.prepare('UPDATE admission SET value=? WHERE id=1').run(after)
      db.exec('COMMIT')
      return result
    } finally { db.close() }
  }

  function inspect(patch) {
    return change((state, now) => {
      if (patch !== undefined) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new RangeError('无效的测试闸设置')
        const settings = gateSettings({ ...state.settings, ...patch })
        const previous = gateSettings(state.settings)
        if (['cpuHighPercent', 'cpuLowPercent', 'cpuHighMs', 'cpuLowMs'].some(key => settings[key] !== previous[key])) {
          state.cpu.since = null
        }
        state.settings = settings
      }
      return describe(state, now, gateSettings(state.settings, env), hardware)
    }, { sample: true })
  }
  function status() {
    try { return inspect() } catch { return unknown() }
  }
  function monitor() {
    const timer = setInterval(status, CPU_SAMPLE_MS)
    timer.unref()
    return () => clearInterval(timer)
  }

  // Do not forget a withdrawal if another process briefly locks the database.
  function withdraw(id) {
    try {
      change(state => {
        state.queue = state.queue.filter(item => item.id !== id)
        if (state.owner?.id === id) state.owner.done = true
        if (state.owner?.runner?.id === id) state.owner.runner.done = true
        reconcile(state)
      })
    } catch {
      const retry = setTimeout(() => withdraw(id), CPU_SAMPLE_MS)
      retry.unref()
    }
  }

  function lease(id, limit, claim) {
    let released = false
    const stop = claim === id ? monitor() : null
    return {
      limit, env: { IC_GATE_SESSION: id, IC_GATE_DIRECTORY: dir },
      workerEnv: { IC_GATE_WORKER: '1', INFINITE_CODE_TEST_SESSION: JSON.stringify({ id, dir }) },
      track(pid) {
        if (!pid) return
        change(state => {
          if (released || state.owner?.id !== id || state.owner.done || !validPid(pid)) throw new Error('测试授权已失效')
          if (!state.owner.groups.includes(pid)) state.owner.groups.push(pid)
          if (claim && state.owner.runner?.id === claim) state.owner.runner.groups.push(pid)
        })
      },
      release() {
        if (released) return
        released = true
        stop?.()
        if (claim) withdraw(claim)
      },
    }
  }

  // Boot must not sweep or check out a replacement for a candidate still under test.
  // Scope by kernel worktree root so unrelated kernels can recover independently.
  async function waitForMergeCleanup(root, signal) {
    const scope = manifestDigest([resolve(root)])
    while (!signal.aborted) {
      try {
        if (!change(state => state.owner?.mergeScope === scope)) return
      } catch {} // no proof that the former group has exited
      await sleep(pollMs, undefined, { signal }).catch(err => { if (!signal.aborted) throw err })
    }
  }

  async function acquire({ merge = false, mergeRoot, files = null, signal, onWait, memory, verify, runner = false } = {}) {
    const ticket = { id: randomUUID(), pid: process.pid, at: clock(), merge, held: false }
    let admitted = false
    let queued = false
    let checked = false
    try {
      for (;;) {
        if (signal?.aborted) return null
        const held = Boolean(await memory?.(checked))
        if (signal?.aborted) return null
        let result
        try {
          result = change((state, now) => {
            if (inherited) {
              if (state.owner?.id !== inherited || state.owner.done) return unknown()
              if (held) return { reason: 'memory', busy: state.cpu.busy }
              // A compound platform command can start several sibling runners. They must
              // never each spend the whole grant. A nested file already owns its slot.
              if (runner && state.owner.runner) return { reason: 'running', position: 1, busy: state.cpu.busy }
              if (!checked) return { check: true }
              if (runner) state.owner.runner = { ...ticket, groups: [], done: false }
              return { grant: state.owner.limit }
            }
            let row = state.queue.find(item => item.id === ticket.id)
            if (!row) {
              row = ticket
              state.queue.push(row)
              state.queue.sort((a, b) => Number(b.merge) - Number(a.merge)) // stable within each class
            }
            row.held = held
            const view = describe(state, now, gateSettings(state.settings, env), hardware)
            const wait = view.waiting[state.queue.indexOf(row)]
            if (wait.reason !== 'ready') return wait
            if (!checked) return { check: true }
            const limit = Math.min(view.limit, files?.length || view.limit)
            state.owner = { ...row, groups: [], done: false, limit, runner: null }
            if (merge && mergeRoot) state.owner.mergeScope = manifestDigest([resolve(mergeRoot)])
            state.queue.splice(state.queue.indexOf(row), 1)
            return { grant: limit }
          }, { sample: true })
          queued = !inherited
        } catch { result = unknown() }
        if (result.check) {
          await verify?.()
          checked = true
          continue
        }
        if (result.grant) {
          const grant = lease(inherited || ticket.id, result.grant, !inherited || runner ? ticket.id : null)
          admitted = true
          return grant
        }
        checked = false
        onWait?.({ position: null, waitedMs: Math.max(0, clock() - ticket.at), ...result })
        await sleep(pollMs, undefined, { signal }).catch(err => { if (!signal?.aborted) throw err })
      }
    } finally {
      if (!admitted && queued) withdraw(ticket.id)
    }
  }

  return { acquire, status, monitor, save: inspect, waitForMergeCleanup }
}

// Both the repository runner and a targeted node --test through run-with-temp enter here.
export async function admitTestRunner({ env, files, signal, stderr = process.stderr }) {
  const gate = createTestAdmission({ env })
  const guard = !env.IC_GATE_SESSION && !parentSession(env) && process.platform === 'darwin'
    && hostPressureGuardEnabled(env.INFINITE_CODE_HOST_PRESSURE_GUARD) ? createHostPressureGuard({ signal }) : null
  let shown = ''
  const worker = env.IC_GATE_WORKER === '1' || Boolean(parentSession(env))
  const admission = await gate.acquire({
    files, signal, runner: !worker, memory: fresh => guard?.check({ fresh }),
    onWait(wait) {
      const stamp = [wait.reason, wait.position, Math.floor(wait.waitedMs / 10_000)].join('/')
      if (shown !== stamp) stderr.write('[run-tests] ' + gateWaitText(wait) + '\n')
      shown = stamp
    },
  })
  if (!admission || !worker) return admission
  // Nested commands borrow the calling file's slot. Private browser probes deliberately
  // exercise fixed parallel barriers inside one fixture, after reserveProbeQuota().
  const probe = env.IC_GATE_PROBE === '1' && env.IC_RENDER_GLOBAL_DIR && env.IC_GATE_SESSION && env.IC_RENDER_SLOTS === '2'
  return { ...admission, limit: probe ? 2 : 1 }
}
