#!/usr/bin/env node
// #59 scale bench: seed a synthetic database (1000 todos / 1000 topics × 50 messages) into a scratch directory and
// measure get-state / tickWatchdog / kernel RSS / CPU / event-loop delay / handles, in-process and on a real kernel.
//
//   node scripts/bench-scale.mjs seed   --data-dir <scratch>/seed [--todos 1000 --topics 1000 --messages 50]
//   node scripts/bench-scale.mjs inproc --repo <repo> --data-dir <copy> [--runs 30] [--state-input '<json>'] --out <json>
//   node scripts/bench-scale.mjs http   --repo <repo> --data-dir <copy> [--runs 30] [--soak-ms 60000] [--state-input '<json>'] --out <json>
//   node scripts/bench-scale.mjs explain --data-dir <copy>              (EXPLAIN QUERY PLAN, read-only immutable open)
//   node scripts/bench-scale.mjs archive --repo <repo> --data-dir <copy> (daily maintenance / auto-archive on a copy)
// evidence/k59/run-bench.sh drives the whole before/after run and removes the scratch data at the end.
//
// Safety: every --data-dir must resolve under $TMPDIR or ~/.hermes/cache/scratch and never under ~/.infinite-code or
// the Studio plugin tree. The production database is never opened by this script.
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO = resolve(HERE, '..')
const DAY = 24 * 60 * 60 * 1000

function parseArgs(argv) {
  const out = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const k = a.slice(2)
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) out[k] = true
      else { out[k] = v; i++ }
    } else out._.push(a)
  }
  return out
}

export function assertScratchDir(dir) {
  const abs = resolve(String(dir || ''))
  const roots = [resolve(process.env.TMPDIR || tmpdir()), resolve(tmpdir()), join(homedir(), '.hermes', 'cache', 'scratch')]
  const banned = [join(homedir(), '.infinite-code'), join(homedir(), '.hermes-web-ui')]
  if (banned.some(b => abs === b || abs.startsWith(b + sep))) throw new Error(`refusing protected dir: ${abs}`)
  if (!roots.some(r => abs.startsWith(r + sep))) throw new Error(`--data-dir must live under TMPDIR or ~/.hermes/cache/scratch: ${abs}`)
  return abs
}

// Deterministic PRNG so before/after run on byte-identical data.
function rng(seed = 59) {
  let s = seed >>> 0
  return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
const WORDS = '构建 审查 合入 话题 看板 归档 分页 压测 负载 索引 快照 预算 消息 记忆 文档 时间线 引擎 会话 工具 调用 diff hunk patch commit branch worktree review gate test build'.split(' ')
function text(r, chars) {
  let s = ''
  while (s.length < chars) s += WORDS[Math.floor(r() * WORDS.length)] + (r() < 0.1 ? '\n' : ' ')
  return s.slice(0, chars)
}

const PHASES = ['todo', 'todo', 'queued', 'building', 'reviewing', 'review', 'merging', 'failed', 'done', 'done', 'done', 'done', 'closed']

export async function seed({ repo = DEFAULT_REPO, dataDir, todos = 1000, topics = 1000, messages = 50, bigRatio = 0.2, now = Date.now() }) {
  const dir = assertScratchDir(dataDir)
  if (existsSync(join(dir, 'infinite-code.sqlite'))) throw new Error(`seed target already has a database: ${dir}`)
  mkdirSync(dir, { recursive: true })
  const { openCoreDb } = await import(pathToFileURL(join(repo, 'src/core/db.mjs')).href)
  const core = openCoreDb({ dataDir: dir })
  core.close?.()
  const db = new DatabaseSync(join(dir, 'infinite-code.sqlite'))
  const r = rng(59)
  const t0 = performance.now()
  db.exec('BEGIN')
  const projects = Array.from({ length: 5 }, (_, i) => `proj-bench-${i}`)
  const insP = db.prepare('INSERT INTO projects (id, name, display_name, repo_path, created_at, updated_at) VALUES (?,?,?,?,?,?)')
  projects.forEach((id, i) => insP.run(id, `bench-${i}`, `压测项目 ${i}`, '', now - 400 * DAY, now - i * DAY))

  // Topics: 1/3 recent, 1/3 idle 31-90 days (auto-archive candidates), 1/3 idle 10-29 days.
  const insT = db.prepare(`INSERT INTO topics (id, title, project_id, autopilot, brief_json, last_message_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?)`)
  const insM = db.prepare(`INSERT INTO topic_messages (id, topic_id, role, content, meta_json, run_id, created_at) VALUES (?,?,?,?,?,?,?)`)
  const topicIds = []
  for (let i = 0; i < topics; i++) {
    const id = `topic-bench-${String(i).padStart(4, '0')}`
    topicIds.push(id)
    const band = i % 3
    const idleDays = band === 0 ? r() * 3 : band === 1 ? 31 + r() * 59 : 10 + r() * 19
    const last = Math.round(now - idleDays * DAY)
    const created = last - Math.round((1 + r() * 20) * DAY)
    insT.run(id, `压测话题 ${i} ${text(r, 12)}`, i % 7 === 0 ? '' : projects[i % projects.length], 0,
      JSON.stringify({ goal: text(r, 120), progress: text(r, 200), next: text(r, 60) }), last, created, last)
    for (let m = 0; m < messages; m++) {
      const role = m % 2 === 0 ? 'user' : 'assistant'
      const len = role === 'user' ? 80 + Math.floor(r() * 300) : 200 + Math.floor(r() * 1100)
      const at = created + Math.round(((last - created) * (m + 1)) / messages)
      insM.run(`msg-${id}-${m}`, id, role, text(r, len), JSON.stringify(role === 'assistant' ? { charCount: len, durationMs: 12000 } : {}), '', at)
    }
  }

  const insD = db.prepare(`INSERT INTO todos (id, project_id, number, title, spec, kind, phase, topic_id, agent_id, session_id,
      worktree_path, branch_name, diffs_json, diff_stat_json, timeline_json, build_chat_json, tags_json, archived, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  const counters = new Map()
  let bigCount = 0
  for (let i = 0; i < todos; i++) {
    const projectId = projects[i % projects.length]
    const number = (counters.get(projectId) || 0) + 1
    counters.set(projectId, number)
    const phase = PHASES[i % PHASES.length]
    const big = r() < bigRatio
    if (big) bigCount++
    const diffs = Array.from({ length: big ? 6 : 2 }, (_, k) => ({
      path: `src/file-${i}-${k}.mjs`, status: 'M', additions: 40, deletions: 12,
      hunk: text(r, big ? 33_000 : 1_500),
    }))
    const chat = Array.from({ length: big ? 24 : 6 }, (_, k) => ({ role: k % 2 ? 'assistant' : 'user', at: now - k * 60000, text: text(r, big ? 3_800 : 600) }))
    const timeline = Array.from({ length: big ? 80 : 12 }, (_, k) => ({ at: now - (80 - k) * 60000, event: text(r, 120) }))
    // Running phases are fresh (inside healMs) so the watchdog scans them but never acts on them.
    const running = phase === 'building' || phase === 'reviewing' || phase === 'merging'
    const updated = running ? now - 60_000 : now - Math.round(r() * 120 * DAY)
    insD.run(`td-bench-${String(i).padStart(4, '0')}`, projectId, number, `压测任务 ${i} ${text(r, 20)}`, text(r, 3000), 'code', phase,
      topicIds[i % topicIds.length] || '', 'agent-chief', running ? `sess-bench-${i}` : '',
      running ? `/nonexistent/k59/wt-${i}` : '', `bench/td-${i}`, JSON.stringify(diffs), JSON.stringify({ files: diffs.length }),
      JSON.stringify(timeline), JSON.stringify(chat), '[]', 0, updated - DAY, updated)
  }
  for (const [pid, n] of counters) db.prepare('INSERT OR REPLACE INTO todo_counters (project_id, next_number) VALUES (?, ?)').run(pid, n + 1)

  const insDoc = db.prepare('INSERT INTO documents (id, project_id, title, kind, content, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
  for (let i = 0; i < 300; i++) insDoc.run(`doc-bench-${i}`, projects[i % projects.length], `压测文档 ${i}`, 'note', text(r, 3400), now - i * 3600000, now - i * 3600000)
  const insMem = db.prepare('INSERT INTO memories (id, scope, scope_id, category, title, content, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
  for (let i = 0; i < 100; i++) insMem.run(`mem-bench-${i}`, i % 2 ? 'project' : 'global', i % 2 ? projects[i % projects.length] : '', 'general', `压测记忆 ${i}`, text(r, 800), 'approved', now - i * 3600000, now - i * 3600000)
  const insWake = db.prepare('INSERT INTO wake_log (id, topic_id, todo_id, trigger, status, summary, created_at) VALUES (?,?,?,?,?,?,?)')
  for (let i = 0; i < 2000; i++) insWake.run(`wake-bench-${i}`, topicIds[i % topicIds.length], '', 'todo_done', 'sent', text(r, 80), now - i * 1800000)
  db.exec('COMMIT')
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  const counts = {}
  for (const t of ['todos', 'topics', 'topic_messages', 'documents', 'memories', 'wake_log']) counts[t] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n)
  db.close()
  return { dataDir: dir, counts, bigTodos: bigCount, seedMs: Math.round(performance.now() - t0) }
}

function pct(arr, p) {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]
}
const stat = arr => ({ n: arr.length, p50: +pct(arr, 50).toFixed(2), p95: +pct(arr, 95).toFixed(2), max: +Math.max(...arr).toFixed(2) })
const mb = n => +(n / 1048576).toFixed(1)

export async function inproc({ repo = DEFAULT_REPO, dataDir, runs = 30, stateInput = {} }) {
  const dir = assertScratchDir(dataDir)
  const { createCoreEngine } = await import(pathToFileURL(join(repo, 'src/core/index.mjs')).href)
  const quiet = { info() {}, warn() {}, error() {}, debug() {} }
  const rssBoot = process.memoryUsage().rss
  const core = createCoreEngine({ dataDir: dir, workspaceDir: join(dir, '..', 'ws'), log: quiet, startupRecovery: false, drainOnStartup: false })
  const eld = monitorEventLoopDelay({ resolution: 5 })
  const cpu0 = process.cpuUsage()
  const getState = []
  let bytes = 0
  let shape = null
  for (let i = 0; i < runs; i++) {
    const t = performance.now()
    const out = await core.dispatchRpc('get-state', stateInput)
    getState.push(performance.now() - t)
    bytes = Buffer.byteLength(JSON.stringify(out))
    shape = { todos: out.todos?.length, topics: out.topics?.length, messagesInTopics: (out.topics || []).reduce((n, t) => n + (t.messages?.length || 0), 0), stubTodos: (out.todos || []).filter(t => t.stub).length, page: out.page || null }
  }
  const watchdog = []
  let wdLast = null
  for (let i = 0; i < runs; i++) {
    const t = performance.now()
    wdLast = await core.tickWatchdog()
    watchdog.push(performance.now() - t)
  }
  // Compare the Chief's task read across revisions on the same synthetic workload.
  // Include fallback for checkouts predating listChiefTodos; never count done/closed cards.
  const chiefRead = []
  let activeCardCount = 0
  for (let i = 0; i < runs; i++) {
    const t = performance.now()
    const rows = core.db.listChiefTodos
      ? core.db.listChiefTodos()
      : core.db.listTodos().filter(row => row.phase !== 'done' && row.phase !== 'closed')
    chiefRead.push(performance.now() - t)
    activeCardCount = rows.length
  }
  // Equivalent of the autonomy gate re-sweep read (confirm + review cards, full rows; runs ≤ 1/min with an engine).
  const gateScan = []
  for (let i = 0; i < Math.min(runs, 10); i++) {
    const t = performance.now()
    for (const phase of ['confirm', 'review']) core.db.listTodos({ phase })
    gateScan.push(performance.now() - t)
  }
  eld.enable()
  await new Promise(res => setTimeout(res, 50))
  for (let i = 0; i < 5; i++) { await core.dispatchRpc('get-state', stateInput); await new Promise(res => setTimeout(res, 20)) }
  eld.disable()
  const cpu = process.cpuUsage(cpu0)
  const result = {
    mode: 'inproc', repo, runs, stateInput,
    getStateMs: stat(getState), getStateBytes: bytes, shape,
    tickWatchdogMs: stat(watchdog), tickWatchdogChecked: wdLast?.checked ?? null,
    chiefReadMs: stat(chiefRead), activeCardCount,
    gateResweepReadMs: stat(gateScan),
    eventLoopDelayDuringGetStateMs: { p50: +(eld.percentile(50) / 1e6).toFixed(1), p99: +(eld.percentile(99) / 1e6).toFixed(1), max: +(eld.max / 1e6).toFixed(1) },
    rssMb: { boot: mb(rssBoot), end: mb(process.memoryUsage().rss) }, heapUsedMb: mb(process.memoryUsage().heapUsed),
    cpuMs: { user: Math.round(cpu.user / 1000), system: Math.round(cpu.system / 1000) },
  }
  await core.dispose()
  return result
}

// Real kernel: spawn main.mjs (with --no-engine) under a preload that samples event-loop delay / RSS / CPU / handles
// from inside the kernel process itself and writes them to a JSON file once per second.
export async function http({ repo = DEFAULT_REPO, dataDir, runs = 30, soakMs = 60_000, stateInput = {}, port = 47590 }) {
  const dir = assertScratchDir(dataDir)
  const home = join(dir, '..', 'home')
  const probeFile = join(dir, '..', 'probe.json')
  mkdirSync(home, { recursive: true })
  const preload = pathToFileURL(join(HERE, 'bench-kernel-probe.mjs')).href
  const child = spawn(process.execPath, ['--import', preload, join(repo, 'main.mjs'), '--data-dir', dir, '--workspace', join(dir, '..', 'ws'),
    '--no-engine', '--no-build-web', '--port', String(port), '--mcp-port', String(port + 1)], {
    env: { ...process.env, INFINITE_CODE_HOME: home, K59_PROBE_FILE: probeFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logTail = ''
  child.stdout.on('data', d => { logTail = (logTail + d).slice(-4000) })
  child.stderr.on('data', d => { logTail = (logTail + d).slice(-4000) })
  const base = `http://127.0.0.1:${port}`
  const readProbe = () => { try { return JSON.parse(readFileSync(probeFile, 'utf8')) } catch { return null } }
  const sleep = ms => new Promise(res => setTimeout(res, ms))
  try {
    const t0 = Date.now()
    for (;;) {
      if (child.exitCode !== null) throw new Error(`kernel exited ${child.exitCode}: ${logTail}`)
      try { const r = await fetch(`${base}/api/system/info`); if (r.ok) break } catch {}
      if (Date.now() - t0 > 60_000) throw new Error(`kernel did not listen: ${logTail}`)
      await sleep(200)
    }
    await sleep(1500)
    const idle = readProbe()
    const rpc = async (name, input) => {
      const r = await fetch(`${base}/api/rpc/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input }) })
      const buf = Buffer.from(await r.arrayBuffer())
      if (!r.ok) throw new Error(`${name} ${r.status}: ${buf.toString().slice(0, 300)}`)
      return buf
    }
    const lat = []
    let bytes = 0
    for (let i = 0; i < runs; i++) {
      const t = performance.now()
      const buf = await rpc('get-state', stateInput)
      lat.push(performance.now() - t)
      bytes = buf.length
    }
    await sleep(1200)
    const afterGetState = readProbe()

    // SSE churn: open/close 200 workbench streams; handles must return to the idle count.
    for (let i = 0; i < 200; i++) {
      const ac = new AbortController()
      const r = await fetch(`${base}/api/messages`, { signal: ac.signal })
      const reader = r.body.getReader()
      await reader.read()
      ac.abort()
      try { await reader.cancel() } catch {}
    }
    await sleep(1500)
    const afterSse = readProbe()
    // 50 streams held open at once, then all closed: peak vs. after-close handles / intervals.
    const held = []
    for (let i = 0; i < 50; i++) {
      const ac = new AbortController()
      const r = await fetch(`${base}/api/messages`, { signal: ac.signal })
      const reader = r.body.getReader()
      await reader.read()
      held.push({ ac, reader })
    }
    await sleep(1500)
    const sseHeld50 = readProbe()
    for (const h of held) { h.ac.abort(); try { await h.reader.cancel() } catch {} }
    await sleep(1500)
    const sseClosed50 = readProbe()

    // Soak: one live SSE client + a get-state every 2 s (the UI refresh pattern) across ≥4 watchdog ticks (15 s).
    const ac = new AbortController()
    const live = await fetch(`${base}/api/messages`, { signal: ac.signal })
    const liveReader = live.body.getReader()
    void (async () => { try { for (;;) { const { done } = await liveReader.read(); if (done) break } } catch {} })()
    const soakSamples = []
    const soakLat = []
    const s0 = Date.now()
    while (Date.now() - s0 < soakMs) {
      const t = performance.now()
      await rpc('get-state', stateInput)
      soakLat.push(performance.now() - t)
      await sleep(2000)
      const p = readProbe()
      if (p) soakSamples.push({ t: Date.now() - s0, rssMb: p.rssMb, heapUsedMb: p.heapUsedMb, handles: p.handles, liveIntervals: p.liveIntervals, eldMaxMs: p.eld.maxMs })
    }
    ac.abort()
    await sleep(1500)
    const end = readProbe()
    return {
      mode: 'http', repo, runs, stateInput, soakMs,
      getStateMs: stat(lat), getStateBytes: bytes, soakGetStateMs: stat(soakLat),
      kernel: {
        idle: idle && { rssMb: idle.rssMb, heapUsedMb: idle.heapUsedMb, handles: idle.handles, liveIntervals: idle.liveIntervals, resources: idle.resources },
        afterGetState: afterGetState && { rssMb: afterGetState.rssMb, heapUsedMb: afterGetState.heapUsedMb, cpuMs: afterGetState.cpuMs, handles: afterGetState.handles, eld: afterGetState.eldWindow },
        sseHeld50: sseHeld50 && { handles: sseHeld50.handles, liveIntervals: sseHeld50.liveIntervals },
        sseClosed50: sseClosed50 && { handles: sseClosed50.handles, liveIntervals: sseClosed50.liveIntervals },
        afterSseChurn200: afterSse && { rssMb: afterSse.rssMb, handles: afterSse.handles, liveIntervals: afterSse.liveIntervals, resources: afterSse.resources },
        end: end && { rssMb: end.rssMb, heapUsedMb: end.heapUsedMb, cpuMs: end.cpuMs, handles: end.handles, liveIntervals: end.liveIntervals, resources: end.resources, eld: end.eld },
      },
      soakSamples,
    }
  } finally {
    child.kill('SIGTERM')
    await new Promise(res => { if (child.exitCode !== null) res(); else child.once('exit', res); setTimeout(res, 8000) })
  }
}

// EXPLAIN QUERY PLAN of the watchdog's orphan-scan read: the pre-#59 query (SELECT * … WHERE phase = ?) and the
// #59 projection (narrow columns, phase IN (…)) against the same database, read-only.
export function explain({ dataDir }) {
  const dir = assertScratchDir(dataDir)
  const db = new DatabaseSync(`file:${join(dir, 'infinite-code.sqlite')}?immutable=1`, { readOnly: true })
  const plan = (sql, ...p) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...p).map(r => r.detail)
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'todos' ORDER BY name").all().map(r => r.name)
  const out = {
    dataDir: dir,
    todoIndexes: indexes,
    before: {
      sql: 'SELECT * FROM todos WHERE phase = ? ORDER BY updated_at DESC, created_at DESC  -- ×3 phases per tick',
      plan: plan('SELECT * FROM todos WHERE phase = ? ORDER BY updated_at DESC, created_at DESC', 'building'),
    },
    after: {
      sql: "SELECT id, project_id, number, phase, session_id, review_session_id, worktree_path, branch_name, archived, updated_at FROM todos WHERE phase IN ('building','reviewing','merging') ORDER BY updated_at DESC",
      plan: plan("SELECT id, project_id, number, phase, session_id, review_session_id, worktree_path, branch_name, archived, updated_at FROM todos WHERE phase IN (?,?,?) ORDER BY updated_at DESC", 'building', 'reviewing', 'merging'),
    },
  }
  db.close()
  return out
}

// Daily maintenance on a copy: auto-archive preview, the real tick, the audit rows it wrote, get-state afterwards.
export async function archiveScan({ repo = DEFAULT_REPO, dataDir }) {
  const dir = assertScratchDir(dataDir)
  const { createCoreEngine } = await import(pathToFileURL(join(repo, 'src/core/index.mjs')).href)
  const quiet = { info() {}, warn() {}, error() {}, debug() {} }
  const core = createCoreEngine({ dataDir: dir, workspaceDir: join(dir, '..', 'ws'), log: quiet, startupRecovery: false, drainOnStartup: false })
  try {
    const t0 = performance.now()
    const preview = await core.dispatchRpc('run-topic-auto-archive', { dryRun: true })
    const previewMs = performance.now() - t0
    const t1 = performance.now()
    const tick = await core.orchestrator.tickMaintenance()
    const tickMs = performance.now() - t1
    const again = await core.orchestrator.tickMaintenance()
    const log = await core.dispatchRpc('list-topic-archive-log', { limit: 500 })
    const state = await core.dispatchRpc('get-state', {})
    return {
      previewMs: +previewMs.toFixed(1), previewCandidates: preview.candidates, previewArchived: preview.archived.length,
      tickMs: +tickMs.toFixed(1), tick, secondTickSameDay: again,
      auditRows: log.log.length, auditSample: log.log.slice(0, 3),
      topicsAfter: state.page.topics,
    }
  } finally {
    await core.dispose()
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const cmd = args._[0]
  const repo = resolve(String(args.repo || DEFAULT_REPO))
  const stateInput = args['state-input'] ? JSON.parse(String(args['state-input'])) : {}
  let out
  if (cmd === 'seed') {
    out = await seed({ repo, dataDir: args['data-dir'], todos: Number(args.todos || 1000), topics: Number(args.topics || 1000), messages: Number(args.messages || 50) })
  } else if (cmd === 'copy') {
    const from = assertScratchDir(args.from)
    const to = assertScratchDir(args['data-dir'])
    rmSync(to, { recursive: true, force: true })
    mkdirSync(to, { recursive: true })
    copyFileSync(join(from, 'infinite-code.sqlite'), join(to, 'infinite-code.sqlite'))
    out = { copied: to }
  } else if (cmd === 'inproc') {
    out = await inproc({ repo, dataDir: args['data-dir'], runs: Number(args.runs || 30), stateInput })
  } else if (cmd === 'http') {
    out = await http({ repo, dataDir: args['data-dir'], runs: Number(args.runs || 30), soakMs: Number(args['soak-ms'] || 60000), stateInput, port: Number(args.port || 47590) })
  } else if (cmd === 'explain') {
    out = explain({ dataDir: args['data-dir'] })
  } else if (cmd === 'archive') {
    out = await archiveScan({ repo, dataDir: args['data-dir'] })
  } else {
    throw new Error('usage: bench-scale.mjs seed|copy|inproc|http|explain|archive …')
  }
  const json = JSON.stringify(out, null, 2)
  if (args.out) writeFileSync(String(args.out), json + '\n')
  process.stdout.write(json + '\n')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => { process.stderr.write(String(err?.stack || err) + '\n'); process.exitCode = 1 })
}
