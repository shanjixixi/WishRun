#!/usr/bin/env node
// Shared-Chromium test runner wrapper for `npm test` (OPT-3 slices 1-2).
// Runs `node --test` over the repository test files (or caller-supplied args) with IC_RENDER_SHARED_OWNER_PID
// set to this runner's PID, then deterministically shuts down all per-slot shared Chromium hosts for this
// worktree in parallel before exiting so gate-runner / run-with-temp / render-lock-stress never observe
// orphaned browsers or temp dir races.
//
// #317 suites: `--suite all|unit|integration|render|smoke` (runner-only flag, never passed to node --test). Every
// default test file belongs to exactly one of unit, integration and render, the tier on its first line (#367,
// scripts/test-tiers.mjs); a file that cannot be read counts as render (never dropped). `all` (the default, `npm test`)
// is the full run. `smoke` is a small set of files from all three tiers and never a full run. With explicit test files
// a suite keeps only its own and refuses paths it cannot classify (globs, directories, missing files).
// Before #367 there were two suites: what was `unit` then is unit and integration now.
//
// #367 the tiers of a run go to parallel `node --test` processes, see scripts/test-tracks.mjs.
//
// #367 `--cache` (or IC_TEST_CACHE=1) takes over earlier passes of unit and integration files whose inputs have not
// changed, see scripts/test-cache.mjs. Off by default. `--no-cache` always wins, `--verify-hits <n>` runs n of them anyway.
//
// #365 one full run at a time: a run that covers all files, or all integration or all render files, first takes the
// full-run lock of this repository, shared by all of its worktrees. Two full runs side by side starve each other of
// CPU and render tokens and fail on timeouts that say nothing about the code. The waiting time is reported to the
// gate (IC_GATE_QUEUED_FILE), which does not count it against the gate timeout.
//
// #573 at its end a run started by a gate writes a sealed manifest of what it really ran (IC_GATE_RUN_MANIFEST_FILE, see
// src/core/run-manifest.mjs). The gate counts a run as a full one only when that manifest holds against the commit.
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { killTree } from '../src/harness/cli-process.mjs'
import { RUN_MANIFEST_VERSION, TEST_FILTER_FLAG_RE, sealRunManifest } from '../src/core/run-manifest.mjs'
import { admitTestRunner, limitNodeTestArgs, manifestDigest, VALUE_FLAGS } from '../src/core/test-admission.mjs'
import { acquireDataDirLock, isProcessAlive, readLockFile } from '../src/lock.mjs'
import { makeRegisteredTemp, processGroupAlive, unregisterTemp } from '../src/shared/temp-registry.mjs'
import { renderLockDir, renderQuotaRoot, shutdownSharedBrowser, stop, sweepRenderLocks } from '../test/helpers/real-render.mjs'
import { TRACE_URL, VERIFY_HITS, openTestCache, sample } from './test-cache.mjs'
import { SMOKE_TESTS, TIERS, tierOfSource } from './test-tiers.mjs'
import {
  PROGRESS_REPORTER_URL, cacheLines, detailLines, flagValues, fullRunRenderSlots, planTracks, problemLines, readTrack, runLine,
  runsInParallel, trackLine, trackProblems, withEvents, withProgress,
} from './test-tracks.mjs'

export const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const SHUTDOWN_SIGNALS = process.platform === 'win32' ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP']
const SIGNAL_HARD_DEADLINE_MS = 1100

export function collectDefaultTestFiles(repoRoot = REPO_ROOT) {
  const listDir = rel => readdirSync(join(repoRoot, rel))
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
    .map(name => `${rel}/${name}`)
  return [...listDir('test'), ...listDir('test/contracts')]
}

export { VALUE_FLAGS }

export const TEST_SUITES = Object.freeze(['all', ...TIERS, 'smoke'])

export class TestRunArgError extends Error {
  constructor(message) {
    super(message)
    this.name = 'TestRunArgError'
  }
}

/** Tier of one test file. A file that cannot be read counts as render, the tier with the most room. */
export function classifyTestFile(file, repoRoot = REPO_ROOT) {
  let source
  try {
    source = readFileSync(resolve(repoRoot, String(file)), 'utf8')
  } catch {
    return 'render'
  }
  return tierOfSource(source)
}

/** Split test files into the three disjoint tiers, keeping the given order inside each. */
export function partitionTestFiles(files = [], repoRoot = REPO_ROOT) {
  const tiers = Object.fromEntries(TIERS.map(tier => [tier, []]))
  for (const file of files) tiers[classifyTestFile(file, repoRoot)].push(file)
  return tiers
}

/** Default test files of one suite; 'all' is exactly collectDefaultTestFiles(). */
export function collectSuiteTestFiles(suite = 'all', repoRoot = REPO_ROOT) {
  const name = normalizeSuite(suite)
  const files = collectDefaultTestFiles(repoRoot)
  if (name === 'smoke') return files.filter(file => SMOKE_TESTS.includes(file))
  return name === 'all' ? files : partitionTestFiles(files, repoRoot)[name]
}

function normalizeSuite(value) {
  const name = String(value ?? '')
  if (!TEST_SUITES.includes(name)) {
    throw new TestRunArgError(`invalid --suite value ${JSON.stringify(name)}: expected one of ${TEST_SUITES.join(', ')}`)
  }
  return name
}

/** Remove the runner-only `--suite <name>` / `--suite=<name>` (before any `--`) and validate it. */
export function extractSuiteArg(userArgs = []) {
  const args = Array.isArray(userArgs) ? userArgs.map(String) : []
  const rest = []
  let suite = null
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') { rest.push(...args.slice(i)); break }
    if (arg === '--suite' || arg.startsWith('--suite=')) {
      if (suite !== null) throw new TestRunArgError('--suite given more than once')
      if (arg === '--suite') {
        if (i + 1 >= args.length) throw new TestRunArgError(`missing value for --suite: expected one of ${TEST_SUITES.join(', ')}`)
        suite = normalizeSuite(args[++i])
      } else {
        suite = normalizeSuite(arg.slice('--suite='.length))
      }
      continue
    }
    rest.push(arg)
    if (VALUE_FLAGS.has(arg) && i + 1 < args.length) rest.push(args[++i])
  }
  return { suite: suite ?? 'all', args: rest }
}

/** Remove the runner-only `--cache`, `--no-cache` and `--verify-hits <n>`: { cache: null | { enabled, verify }, args }. */
function extractCacheArgs(args = []) {
  const rest = []
  const seen = {}
  const count = text => {
    if (!/^\d{1,4}$/.test(text ?? '')) throw new TestRunArgError(`invalid --verify-hits value ${JSON.stringify(text ?? '')}: expected a number of files`)
    return Number(text)
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') { rest.push(...args.slice(i)); break }
    if (arg === '--cache') seen.on = true
    else if (arg === '--no-cache') seen.off = true
    else if (arg === '--verify-hits') seen.verify = count(args[++i])
    else if (arg.startsWith('--verify-hits=')) seen.verify = count(arg.slice('--verify-hits='.length))
    else {
      rest.push(arg)
      if (VALUE_FLAGS.has(arg) && i + 1 < args.length) rest.push(args[++i])
    }
  }
  if (!Object.keys(seen).length) return { cache: null, args: rest }
  return { cache: { enabled: !seen.off, verify: seen.verify ?? VERIFY_HITS }, args: rest }
}

/** Indexes of positional (test file / pattern) arguments: non-flags outside flag values, and everything after `--`. */
function positionalIndexes(args) {
  const out = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') {
      for (let j = i + 1; j < args.length; j++) out.push(j)
      break
    }
    if (VALUE_FLAGS.has(arg)) { i += 1; continue }
    if (!arg.startsWith('-')) out.push(i)
  }
  return out
}

const isExistingFile = (arg, repoRoot) => {
  try { return statSync(resolve(repoRoot, arg)).isFile() } catch { return false }
}

/** Explicit file argument → repository-relative POSIX path (as given when it lies outside the repository). */
const repoRelative = (arg, repoRoot) => {
  const rel = relative(resolve(repoRoot), resolve(repoRoot, arg))
  return !rel || rel.startsWith('..') || isAbsolute(rel) ? arg : rel.split(sep).join('/')
}

function classifyExplicitFile(arg, suite, repoRoot) {
  if (!isExistingFile(arg, repoRoot)) {
    throw new TestRunArgError(`--suite ${suite} cannot classify ${JSON.stringify(arg)}: not an existing test file `
      + '(globs and directories are not expanded here; use --suite all to pass them to node --test)')
  }
  if (suite === 'smoke') return SMOKE_TESTS.includes(repoRelative(arg, repoRoot)) ? 'smoke' : ''
  return classifyTestFile(arg, repoRoot)
}

// The pre-#317 argument handling, unchanged for --suite all (`npm test`): explicit args pass through
// unchanged; without any positional argument the full default file list is appended.
function nodeArgsFor(args, repoRoot) {
  const explicit = positionalIndexes(args).map(i => args[i])
  if (!explicit.length) {
    const files = collectDefaultTestFiles(repoRoot)
    // Scheduling only. A filtered run or an explicit selection can still need the full-run lock.
    const fullSuite = !args.some(arg => /^--test-(?:name-pattern|skip-pattern|only|shard)(?:=|$)/.test(arg))
    return { nodeArgs: ['--test', ...args, ...files], files, fullSuite }
  }
  const files = explicit.every(arg => isExistingFile(arg, repoRoot)) ? explicit.map(arg => repoRelative(arg, repoRoot)) : null
  return { nodeArgs: ['--test', ...args], files }
}

const flagsOf = args => {
  const positional = new Set(positionalIndexes(args))
  return args.filter((arg, i) => arg !== '--' && !positional.has(i))
}

/**
 * Plan one run: { suite, nodeArgs, flags, files, excluded, cache }. `files` is the concrete list the run covers (null when
 * explicit arguments are passed through unchanged under --suite all), `flags` the arguments that are not files,
 * `excluded` the explicit files dropped because they belong to another suite, `cache` what the arguments say about the
 * result cache (null: nothing). Throws TestRunArgError on an invalid --suite or an explicit file that cannot be classified.
 */
export function planTestRun(userArgs = [], repoRoot = REPO_ROOT) {
  const { suite, args: others } = extractSuiteArg(userArgs)
  const { cache, args } = extractCacheArgs(others)
  const flags = flagsOf(args)
  if (suite === 'all') return { suite, flags, ...nodeArgsFor(args, repoRoot), excluded: [], cache }
  const positional = positionalIndexes(args)
  if (positional.length === 0) {
    const files = collectSuiteTestFiles(suite, repoRoot)
    // 传空清单会让 node --test 自动发现并执行另一套件的文件。
    if (!files.length) throw new TestRunArgError(`no test files for --suite ${suite}`)
    return { suite, flags, nodeArgs: ['--test', ...args, ...files], files, excluded: [], cache }
  }
  const drop = new Set()
  const files = []
  const excluded = []
  for (const i of positional) {
    if (classifyExplicitFile(args[i], suite, repoRoot) === suite) files.push(repoRelative(args[i], repoRoot))
    else { drop.add(i); excluded.push(args[i]) }
  }
  if (files.length === 0) {
    throw new TestRunArgError(`none of the given test files belong to --suite ${suite} (all ${excluded.length} are in other suites)`)
  }
  return { suite, flags, nodeArgs: ['--test', ...args.filter((_, i) => !drop.has(i))], files, excluded, cache }
}

export function buildNodeTestArgs(userArgs = [], repoRoot = REPO_ROOT) {
  return planTestRun(userArgs, repoRoot).nodeArgs
}

// ---- Full-run lock (#365) ------------------------------------------------------------------------------------
const FULL_LOCK_FILE = 'full-test.lock'
const FULL_TICKET = /^(\d{15})-(\d+)-[0-9a-f]{8}\.wait$/
const FULL_POLL_MS = 1000
// A stalled heartbeat prompts a check of the OS lock, never eviction by itself.
const FULL_STALLED_POLLS = 60
export const FULL_WAIT_MS = 60 * 60_000
// A full run behind a private lock still shares the machine with other cards' targeted runs, so its render waits get
// more room than the 90s default of a single test file.
const FULL_RENDER_WAIT_MS = 300_000

/** Lock directory of this repository's full runs. Lives next to the render quota, so it ignores a gate's private
 *  TMPDIR, and probes with a private IC_RENDER_GLOBAL_DIR stay private here too. */
export function fullRunLockDir(repoRoot = REPO_ROOT, { env = process.env } = {}) {
  let identity = resolve(repoRoot)
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (common) identity = common
  } catch {}
  try { identity = realpathSync(identity) } catch {}
  const key = createHash('sha256').update(identity).digest('hex').slice(0, 12)
  return join(renderQuotaRoot({ env }), `infinite-code-full-test-${process.getuid?.() ?? 'local'}-${key}`)
}

/** Whether a plan is a full run: every test file, every integration or every render file, or arguments whose files are
 *  unknown (globs, directories). A selection that leaves out a file of both tracks does not queue, however large it is.
 *  The unit track takes seconds and needs nothing that a full run could starve it of. */
export function isFullRun(plan, repoRoot = REPO_ROOT) {
  let all
  try { all = collectDefaultTestFiles(repoRoot) } catch { return false }
  if (!plan.files) return true
  const files = new Set(plan.files)
  if (all.every(file => files.has(file))) return true
  const tiers = partitionTestFiles(all, repoRoot)
  return ['integration', 'render'].some(tier => (plan.suite === tier || tiers[tier].length > 1) && tiers[tier].every(file => files.has(file)))
}

export class FullRunBusyError extends Error {
  constructor(message) {
    super(message)
    this.name = 'FullRunBusyError'
  }
}

/** Take the full-run lock in FIFO order. Dead holders and waiters are dropped on sight; never runs without the lock.
 *  `onWait({ holderPid, ahead, waitedMs })` is called on every poll that did not get it. */
export async function acquireFullRunLock({
  dir, timeoutMs = FULL_WAIT_MS, pollMs = FULL_POLL_MS, stalledPolls = FULL_STALLED_POLLS, onWait,
} = {}) {
  const { DatabaseSync } = await import('node:sqlite')
  const mine = `${String(Date.now()).padStart(15, '0')}-${process.pid}-${randomBytes(4).toString('hex')}.wait`
  const ticket = join(dir, mine)
  const lockPath = join(dir, FULL_LOCK_FILE)
  const touch = path => { const now = new Date(); utimesSync(path, now, now) }
  const beats = new Map()
  const stalled = path => {
    let mtime
    try { mtime = statSync(path).mtimeMs } catch { return false }
    const last = beats.get(path)
    const polls = last?.mtime === mtime ? last.polls + 1 : 0
    beats.set(path, { mtime, polls })
    return polls >= stalledPolls
  }
  // Each ticket is an empty database. BEGIN EXCLUSIVE holds its OS file lock
  // through queueing and the run, even with the event loop stopped. Only a
  // successful read proves that the issuing connection is gone (PID reuse).
  const leased = path => {
    let probe
    try {
      probe = new DatabaseSync(path, { readOnly: true })
      probe.exec('PRAGMA schema_version')
      return false
    } catch { return true } finally { probe?.close() }
  }
  const ticketOf = holder => typeof holder?.lease === 'string' && FULL_TICKET.exec(holder.lease)?.[2] === String(holder.pid)
    ? holder.lease : null
  const queued = holder => readdirSync(dir).sort().filter(name => {
    const pid = Number(FULL_TICKET.exec(name)?.[2])
    if (!pid || name === mine) return name === mine
    if (name === ticketOf(holder)) return false
    const path = join(dir, name)
    if (isProcessAlive(pid) && (!stalled(path) || leased(path))) return true
    rmSync(path, { force: true })
    return false
  })
  // The last one out removes the directory, so an arrival can lose it between mkdir and write (macOS says EINVAL).
  let lease
  let created = false
  const enter = () => {
    for (let attempt = 1; ; attempt++) {
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        writeFileSync(ticket, '', { mode: 0o600, flag: 'wx' })
        created = true
        return
      } catch (err) {
        if (attempt >= 20 || !['ENOENT', 'EINVAL'].includes(err.code)) throw err
      }
    }
  }
  const leave = () => {
    lease?.close()
    if (created) try { rmSync(ticket, { force: true }) } catch {}
    try { rmdirSync(dir) } catch {}
  }
  process.on('exit', leave)
  const start = performance.now()
  let holding = false
  try {
    enter()
    lease = new DatabaseSync(ticket)
    // SIGKILL must not strand a rollback journal next to the ticket.
    lease.exec('PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE')
    for (;;) {
      touch(ticket)
      const holder = readLockFile(lockPath)
      const ahead = queued(holder).indexOf(mine)
      let holderPid = holder?.pid ?? null
      if (ahead === 0) {
        let abandoned
        const isAlive = (pid, current) => {
          // Use the record actually checked by the lock, not the queue's earlier snapshot.
          const name = ticketOf(current)
          if (isProcessAlive(pid)) {
            if (!stalled(lockPath)) return true
            // A legacy writer has no lease. Keep live peers, including old versions.
            // A record naming us without even an acquisition time cannot be ours.
            if (!name) return pid !== process.pid || Boolean(current.acquiredAt)
            if (leased(join(dir, name))) return true
          }
          abandoned = name
          return false
        }
        try {
          const lock = acquireDataDirLock(dir, { filename: FULL_LOCK_FILE, lease: mine, isAlive })
          holding = true
          process.off('exit', leave)
          if (lock.recoveredStale && abandoned) {
            try { rmSync(join(dir, abandoned), { force: true }) } catch {}
          }
          const beat = setInterval(() => { try { touch(lockPath) } catch {} }, pollMs)
          beat.unref()
          const release = () => {
            if (!holding) return
            holding = false
            clearInterval(beat)
            process.off('exit', release)
            try { lock.release() } finally { leave() }
          }
          process.on('exit', release)
          return release
        } catch (err) {
          if (err?.code !== 'KERNEL_DATADIR_LOCKED') throw err
          holderPid = err.holderPid
        }
      }
      const waitedMs = performance.now() - start
      if (waitedMs >= timeoutMs) {
        throw new FullRunBusyError(`等待同仓的另一场全量测试超过 ${Math.round(timeoutMs / 1000)} 秒，本次没有运行任何测试`
          + `（持有者 pid ${holderPid ?? '未知'}，前面还有 ${ahead} 场排队，锁目录 ${dir}）`)
      }
      onWait?.({ holderPid, ahead, waitedMs })
      await new Promise(done => setTimeout(done, Math.min(pollMs, timeoutMs - waitedMs)))
    }
  } finally {
    if (!holding) {
      process.off('exit', leave)
      leave()
    }
  }
}

/** Replaces the file in one step: the gate reads it at any moment and must never find it empty. A failed report is
 *  skipped, the next one follows a second later. */
function reportQueued(file, waitedMs) {
  const draft = `${file}.${process.pid}.tmp`
  try {
    writeFileSync(draft, String(Math.round(waitedMs)))
    renameSync(draft, file)
  } catch {
    try { rmSync(draft, { force: true }) } catch {}
  }
}

/** Queue one full run and tell both the reader of the log and the gate that it is waiting, not hanging. */
async function enterFullRun(repoRoot, env) {
  let shown = ''
  let waited = 0
  const configured = Number(env.IC_FULL_TEST_WAIT_MS)
  const release = await acquireFullRunLock({
    dir: fullRunLockDir(repoRoot, { env }),
    ...(configured > 0 ? { timeoutMs: configured } : {}),
    onWait({ holderPid, ahead, waitedMs }) {
      waited = waitedMs
      if (env.IC_GATE_QUEUED_FILE) reportQueued(env.IC_GATE_QUEUED_FILE, waitedMs)
      const line = `正在跑的是 pid ${holderPid ?? '未知'}，前面还有 ${ahead} 场排队`
      if (line !== shown) process.stderr.write(`[run-tests] 同仓已有一场全量测试，排队等待：${line}\n`)
      shown = line
    },
  })
  if (shown) process.stderr.write(`[run-tests] 轮到本次全量测试，共等待 ${Math.round(waited / 1000)} 秒\n`)
  return release
}

export async function runTestSuite(userArgs = [], options = {}) {
  return runTestPlan(planTestRun(userArgs, options.repoRoot), options)
}

/** Move the files whose earlier pass still holds from `files` to `cached` of each track. Null when the cache cannot be used. */
function useCache({ tracks, plan, repoRoot, env, childEnv, traceDir, say }) {
  const covers = tier => tier === 'unit' || tier === 'integration'
  const covered = tracks.filter(track => covers(track.tier))
  if (!covered.length) return null
  const cache = openTestCache({ repoRoot, env, runEnv: childEnv, flags: plan.flags, files: covered.flatMap(track => track.files) })
  if (cache.refused) {
    say(process.stderr, `本次不用结果缓存，全部实跑：${cache.refused}`)
    return null
  }
  mkdirSync(traceDir)
  const hits = cache.lookup(covered.flatMap(track => track.files))
  const checked = new Set(sample(hits.keys(), plan.cache?.verify ?? VERIFY_HITS))
  const saved = [...hits].filter(([file]) => !checked.has(file)).reduce((total, [, { ms }]) => total + ms, 0)
  for (const track of covered) {
    track.cached = track.files.filter(file => hits.has(file) && !checked.has(file))
    track.files = track.files.filter(file => !track.cached.includes(file))
  }
  say(process.stderr, `结果缓存：命中 ${hits.size} 个文件，抽检实跑 ${checked.size} 个，其余 ${hits.size - checked.size} 个沿用（上次合计用时 ${Math.round(saved / 1000)} 秒）`)
  return {
    covers,
    traceDir,
    keep(done) {
      const observed = done.filter(({ track }) => covers(track.tier))
      const results = new Map(observed.flatMap(({ seen }) => Object.entries(seen.clean).map(([file, tests]) => [file, { tests, ms: seen.fileMs[file] }])))
      const ran = observed.flatMap(({ track }) => track.files)
      const broken = [...checked].filter(file => ran.includes(file) && !results.has(file))
      for (const file of broken) cache.drop(file)
      const refused = cache.keep(results, traceDir)
      return { refused, broken, stored: results.size - refused.size }
    },
  }
}

/** Tell the gate what really ran: `executed` files, `cacheHits` taken over, `uncachedRuns` of the executed ones that left no reusable result. */
function reportCoverage(path, tracks, kept) {
  const count = key => tracks.reduce((total, track) => total + (track[key]?.length ?? 0), 0)
  const executed = count('files')
  try { writeFileSync(path, JSON.stringify({ executed, cacheHits: count('cached'), uncachedRuns: executed - (kept?.stored ?? 0) })) } catch {}
}

/** Commit and tree of the checkout that was tested, '' where there is none. */
function readCandidate(repoRoot) {
  try {
    const [headSha, tree] = execFileSync('git', ['rev-parse', 'HEAD^{commit}', 'HEAD^{tree}'], {
      cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim().split('\n')
    return { headSha, tree }
  } catch { return { headSha: '', tree: '' } }
}

/**
 * #573 Tell the gate what this run covered, from the events of the test processes and not from the plan: a file counts as
 * executed when its process finished and reported its numbers. `results` are what readTrack() saw of every process,
 * `cached` the files that took over an earlier pass, `stopped` why the run was cut short.
 */
function writeRunManifest({ plan, repoRoot, env, results, cached, exitCode, stopped = '' }) {
  if (!env.IC_GATE_RUN_MANIFEST_FILE) return
  const planned = [...new Set(plan.files ?? [])].sort()
  const executed = results.flatMap(({ counts, fileMs }) => Object.entries(counts).filter(([file]) => file in fileMs).map(([file, { tests }]) => [file, tests]))
  const covered = [...new Set([...executed.map(([file]) => file), ...cached])]
  const sum = key => results.flatMap(({ counts }) => Object.values(counts)).reduce((total, count) => total + count[key], 0)
  const [script = '', ...args] = process.argv.slice(1)
  const manifest = {
    version: RUN_MANIFEST_VERSION,
    command: [repoRelative(script, repoRoot), ...args],
    suite: plan.suite,
    // Node takes test filters from NODE_OPTIONS too, for every process of the run.
    filters: [...plan.flags, ...String(env.NODE_OPTIONS ?? '').split(/\s+/)].filter(flag => TEST_FILTER_FLAG_RE.test(flag)),
    ...readCandidate(repoRoot),
    toolchain: { node: process.version, platform: process.platform, arch: process.arch, npm: /\bnpm\/(\S+)/.exec(env.npm_config_user_agent ?? '')?.[1] ?? '' },
    planned,
    executed,
    cached,
    missed: planned.filter(file => !covered.includes(file)),
    digest: manifestDigest(covered),
    skips: results.flatMap(({ skips }) => skips),
    skipped: sum('skipped'),
    cancelled: sum('cancelled'),
    stopped,
    exitCode,
  }
  try { writeFileSync(env.IC_GATE_RUN_MANIFEST_FILE, sealRunManifest(manifest, env.IC_GATE_RUN_MANIFEST_KEY ?? '')) } catch (err) {
    process.stderr.write(`[run-tests] 运行清单没有写出，本次不会算作全量：${err.message}\n`)
  }
}

/**
 * #466 Let a waiting gate watch this run. `plan.json` says how many files it has, every `node --test` gets a file of its
 * own for its reporter. Returns the path for a track ('all': the run is a single process), '' when there is no reporter
 * or its file cannot be written: Node ends a run over either, and progress is only shown, so it must never decide a run.
 */
function openGateProgress(dir, totalFiles) {
  const pathOf = name => join(dir, `${name}.ndjson`)
  if (!existsSync(fileURLToPath(PROGRESS_REPORTER_URL))) return () => ''
  try {
    mkdirSync(dir, { recursive: true })
    // Left by an earlier run of the same gate command.
    for (const name of [...TIERS, 'all']) rmSync(pathOf(name), { force: true })
    writeFileSync(join(dir, 'plan.json'), JSON.stringify({ totalFiles, createdAt: Date.now() }))
  } catch { return () => '' }
  return name => {
    try {
      writeFileSync(pathOf(name), '')
      return pathOf(name)
    } catch { return '' }
  }
}

export async function runTestPlan(plan, options = {}) {
  const env = options.env ?? process.env
  if (env.IC_GATE_MANIFEST && (!plan.files || env.IC_GATE_MANIFEST !== manifestDigest(plan.files))) {
    process.stderr.write('[run-tests] 预选清单已变化，交回门禁重新申请\n')
    return 2
  }
  const admission = await admitTestRunner({ env, files: plan.files, signal: options.signal })
  if (!admission) return 130
  process.on('exit', admission.release)
  try {
    return await runAdmittedTestPlan(plan, admission, options)
  } finally {
    process.off('exit', admission.release)
    admission.release()
  }
}

// 画像与普通运行共用同一执行路径，画像核对的文件清单就是实际启动的那一份。`eventsPath` 收下全部轨道的文件级事件。
async function runAdmittedTestPlan(plan, admission, {
  repoRoot = REPO_ROOT,
  env = process.env,
  stdio = 'inherit',
  lockDir = renderLockDir(),
  eventsPath = '',
  progressDir = env.IC_GATE_PROGRESS_DIR || '',
} = {}) {
  const say = (stream, line) => { if (stdio === 'inherit') stream.write(`[run-tests] ${line}\n`) }
  if (plan.excluded.length > 0) {
    process.stderr.write(`[run-tests] --suite ${plan.suite}: skipping ${plan.excluded.length} file(s) of other suites: ${plan.excluded.join(', ')}\n`)
  }
  const { limit } = admission
  const childEnv = { ...env, ...admission.env, ...admission.workerEnv }
  delete childEnv.IC_GATE_MANIFEST
  // A full run started by a test of a full run must not wait for its own parent.
  const nested = isProcessAlive(env.IC_FULL_TEST_RUN)
  let leaveFullRun = () => {}
  let fullSlots
  if (!nested && isFullRun(plan, repoRoot)) {
    try { leaveFullRun = await enterFullRun(repoRoot, env) } catch (err) {
      if (!(err instanceof FullRunBusyError)) throw err
      process.stderr.write(`[run-tests] ${err.message}\n`)
      return 1
    }
    childEnv.IC_FULL_TEST_RUN = String(process.pid)
    childEnv.IC_RENDER_LOCK_WAIT_MS ||= String(FULL_RENDER_WAIT_MS)
    fullSlots = fullRunRenderSlots({ env })
    childEnv.IC_RENDER_SLOTS = String(fullSlots)
  }
  for (const name of ['IC_GATE_QUEUED_FILE', 'IC_GATE_COVERAGE_FILE', 'IC_GATE_PROGRESS_DIR', 'IC_GATE_RUN_MANIFEST_FILE', 'IC_GATE_RUN_MANIFEST_KEY', 'IC_TEST_TIER', 'IC_TEST_TRACE_DIR', 'IC_TEST_CACHE']) delete childEnv[name]
  const ownSharedScope = childEnv.IC_RENDER_ISOLATED_BROWSER !== '1' && !childEnv.IC_RENDER_SHARED_OWNER_PID
  if (ownSharedScope) childEnv.IC_RENDER_SHARED_OWNER_PID = String(process.pid)

  const started = performance.now()
  // Keep the caller's explicit slot setting distinguishable from the automatic full-run value.
  const tracks = planTracks(plan, file => classifyTestFile(file, repoRoot), { env, limit, fullSlots })
  // --test-concurrency and IC_TEST_TRACKS=0 still run a known list of isolated files.
  // A shard, a watch or a non-isolated run does not give one pair of events per planned file.
  const checkSingle = !tracks && plan.files && !plan.flags.some(flag => /^--(?:watch|test-shard|(?:experimental-)?test-isolation)/.test(flag))
  const work = tracks || checkSingle ? makeRegisteredTemp('ic-test-tracks-', { worktree: repoRoot }) : ''
  const removeWork = () => {
    if (!work) return
    try { rmSync(work, { recursive: true, force: true }) } catch {}
    try { unregisterTemp(work) } catch {}
  }
  process.on('exit', removeWork)
  // A profile measures, so it always runs everything.
  const cache = tracks && !eventsPath && (plan.cache?.enabled ?? env.IC_TEST_CACHE === '1')
    ? useCache({ tracks, plan, repoRoot, env, childEnv, traceDir: join(work, 'trace'), say })
    : null
  // Files that are only patterns cannot be counted. With a shard Node picks the files, so their number is left out.
  const selected = tracks ? tracks.flatMap(track => track.files) : plan.files
  const totalFiles = flagValues(plan.flags, '--test-shard').length ? undefined : new Set(selected).size
  const progressPath = progressDir && selected ? openGateProgress(progressDir, totalFiles) : () => ''
  const watched = (flags, name) => {
    const path = progressPath(name)
    return path ? withProgress(flags, path) : flags
  }

  const running = new Set()
  const exits = []
  const results = []
  const recordRun = (exitCode, stopped) => writeRunManifest({
    plan, repoRoot, env, results, cached: (tracks ?? []).flatMap(track => track.cached ?? []), exitCode, stopped,
  })
  let signalSeen = ''
  let shuttingDown = false

  const start = (args, { tier = '', output = stdio } = {}) => {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env: { ...childEnv, ...(tier ? { IC_TEST_TIER: tier } : {}), ...(cache?.covers(tier) ? { IC_TEST_TRACE_DIR: cache.traceDir } : {}) },
      detached: process.platform !== 'win32',
      stdio: output,
    })
    running.add(child)
    let trackingFailed = false
    try { admission.track(child.pid) } catch {
      trackingFailed = true
      killTree(child, 'SIGKILL')
      say(process.stderr, '测试进程组登记失败，已停止运行')
    }
    const held = []
    child.stdout?.on('data', chunk => held.push(chunk))
    child.stderr?.on('data', chunk => held.push(chunk))
    const drained = child.stdout && new Promise(resolve => child.once('close', resolve))
    const exited = new Promise(resolveExit => {
      child.once('exit', (code, signal) => resolveExit(trackingFailed ? { code: 1, signal: null } : { code, signal }))
      child.once('error', err => {
        process.stderr.write(`[run-tests] failed to spawn node --test: ${err?.message || err}\n`)
        resolveExit({ code: 1, signal: null })
      })
    }).then(async status => {
      // A crashed worker can leave children in this track's private POSIX group, even holding
      // the pipes open. Reap them on exit, before waiting for close. The leader is already gone.
      if (processGroupAlive(child.pid)) {
        child.processGroup = true
        if (!shuttingDown) killTree(child, 'SIGTERM')
        await stop(child, 'SIGTERM', 500)
        if (processGroupAlive(child.pid)) {
          process.stderr.write(`[run-tests] 测试进程组 ${child.pid} 未退出\n`)
          if (status.code === 0) status.code = 1
        }
      }
      running.delete(child)
      await drained
      return status
    })
    exits.push(exited)
    return exited.then(result => ({ ...result, output: Buffer.concat(held) }))
  }

  const teardownShared = async signalMode => {
    if (!ownSharedScope) return
    try { await shutdownSharedBrowser({ lockDir, ownerPid: process.pid, signalMode }) }
    catch (err) {
      if (!signalMode) throw err
      say(process.stderr, `关闭共享浏览器失败：${err.message}`)
    }
  }

  const reRaise = sig => {
    for (const s of SHUTDOWN_SIGNALS) process.off(s, onSignal)
    leaveFullRun()
    removeWork()
    recordRun(null, sig)
    admission.release()
    if (process.platform === 'win32') process.exit(sig === 'SIGINT' ? 130 : 143)
    process.kill(process.pid, sig)
  }

  const killAll = sig => { for (const child of running) try { killTree(child, sig) } catch {} }

  const onSignal = sig => {
    if (shuttingDown) {
      killAll('SIGKILL')
      void teardownShared(true).finally(() => {
        try { sweepRenderLocks(dirname(lockDir)) } catch {}
        reRaise(sig)
      })
      return
    }
    shuttingDown = true
    signalSeen = sig
    killAll(sig)
    let deadlineTimer
    const deadline = new Promise(resolveWait => { deadlineTimer = setTimeout(resolveWait, SIGNAL_HARD_DEADLINE_MS) })
    const childDone = Promise.race([Promise.all(exits), deadline]).then(() => killAll('SIGKILL'))
    const cleanup = Promise.allSettled([childDone, teardownShared(true)]).then(() => teardownShared(true))
    Promise.race([cleanup, deadline]).finally(() => {
      clearTimeout(deadlineTimer)
      try { sweepRenderLocks(dirname(lockDir)) } catch {}
      reRaise(sig)
    })
  }

  for (const sig of SHUTDOWN_SIGNALS) process.on(sig, onSignal)

  // The longest track writes straight to the terminal, the others are printed when it is done.
  const filled = tracks?.filter(track => track.files.length)
  const front = filled?.at(-1)
  const roots = [repoRoot]
  try { roots.push(realpathSync(repoRoot)) } catch {}
  const checkResults = (exit, events, files) => {
    // Require both the file wrapper and a completed run, even when Node exits successfully.
    const seen = readTrack(events, { files, roots })
    results.push(seen)
    if (exit.code === 0 && (seen.unreported.length || seen.missingSummary.length || seen.failed
      || seen.failedFiles.length || seen.failures.length)) exit.code = 1
    return seen
  }
  const runTrack = async track => {
    const events = join(work, `${track.tier}.jsonl`)
    const from = performance.now()
    const observed = cache?.covers(track.tier) ? ['--import', TRACE_URL] : []
    const exit = await start([...track.args, ...observed, ...watched(withEvents(plan.flags, events), track.tier), ...track.files],
      { tier: track.tier, output: track === front || stdio !== 'inherit' ? stdio : ['inherit', 'pipe', 'pipe'] })
    const seen = checkResults(exit, events, track.files)
    const done = { track, exit, seen, events }
    say(process.stderr, trackLine(done, performance.now() - from))
    return done
  }
  const runTracks = async () => {
    const done = []
    if (runsInParallel(undefined, limit, tracks.length)) done.push(...await Promise.all(filled.map(runTrack)))
    else for (const track of filled) if (!shuttingDown) done.push(await runTrack(track))
    const kept = shuttingDown ? null : cache?.keep(done)
    if (env.IC_GATE_COVERAGE_FILE && !shuttingDown) reportCoverage(env.IC_GATE_COVERAGE_FILE, tracks, kept)
    for (const { track, exit } of done) if (track !== front && exit.output.length) process.stdout.write(exit.output)
    if (eventsPath) writeFileSync(eventsPath, done.map(({ events }) => { try { return readFileSync(events, 'utf8') } catch { return '' } }).join(''))
    // On the stream of the test output, so that they are its last lines for whoever reads it through a pipe.
    // The reasons of the failures come last of all (#391): a gate keeps only the end, and theirs may be minutes back.
    for (const line of [
      ...done.flatMap(problemLines), ...(kept ? cacheLines(kept) : []), runLine(tracks, done, performance.now() - started),
      ...detailLines(done.flatMap(trackProblems)),
    ]) say(process.stdout, line)
    return done.find(({ exit }) => exit.code !== 0)?.exit ?? { code: kept?.broken.length ? 1 : 0, signal: null }
  }

  const runSingle = async () => {
    if (!plan.files) return start(limitNodeTestArgs(eventsPath ? withEvents(plan.nodeArgs, eventsPath) : plan.nodeArgs, limit))
    const events = eventsPath || (checkSingle && join(work, 'all.jsonl'))
    const flags = watched(events ? withEvents(plan.flags, events) : plan.flags, 'all')
    const exit = await start(limitNodeTestArgs(flags === plan.flags ? plan.nodeArgs : ['--test', ...flags, '--', ...plan.files], limit))
    if (checkSingle) {
      const passed = exit.code === 0
      const seen = checkResults(exit, events, plan.files)
      if (passed) for (const line of problemLines({ track: {}, exit, seen })) say(process.stderr, line)
    }
    return exit
  }
  let result
  try {
    result = tracks ? await runTracks() : await runSingle()
  } finally {
    try {
      await teardownShared(false)
    } finally {
      for (const sig of SHUTDOWN_SIGNALS) process.off(sig, onSignal)
      if (ownSharedScope) {
        try { sweepRenderLocks(dirname(lockDir)) } catch {}
      }
      leaveFullRun()
      removeWork()
      process.off('exit', removeWork)
    }
  }

  if (signalSeen) return signalSeen === 'SIGINT' ? 130 : 143
  if (result.signal) {
    if (process.platform === 'win32') return result.signal === 'SIGINT' ? 130 : 143
    recordRun(null, result.signal)
    process.kill(process.pid, result.signal)
  }
  recordRun(result.code ?? 1)
  return result.code ?? 1
}

const isMain = () => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  try {
    process.exitCode = await runTestSuite(process.argv.slice(2))
  } catch (err) {
    if (!(err instanceof TestRunArgError)) throw err
    process.stderr.write(`[run-tests] ${err.message}\n`)
    process.exitCode = 2
  }
}
