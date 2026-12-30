#!/usr/bin/env node
// #92: web/dist/ is a build output, not a committed file. This module decides whether the three artifacts are
// fresh against their inputs and, only when they are not, rebuilds them synchronously with `node frontend/build.mjs`.
// Shared by main.mjs (before the HTTP listener starts) and `npm test` (pretest). Zero third-party dependencies.
//
// Freshness rule (mtime, not content hash):
//   fresh  <=>  web/dist/{index.html,app.js,app.css} all exist, are non-empty files, and the OLDEST of them has
//               mtime >= the NEWEST mtime among the inputs:
//                 frontend/src/**, frontend/assets/engines/**, frontend/build.mjs, frontend/package.json, frontend/package-lock.json,
//                 plus src/shared/** (frontend/src imports ../../../src/shared/*.mjs into the bundle).
// Why mtime: the check runs on every start and must cost ~ms with no writes and no stamp file. Git refreshes the
// mtime of every file it touches on checkout/pull, which can only make sources look newer (an extra rebuild), never
// make a changed source look older. A content hash would need to read every input on each start and persist a
// manifest next to the artifacts.
//
// CLI: node scripts/ensure-web-dist.mjs [--quiet]   (exit 0 = artifacts fresh or rebuilt, 1 = build failed)
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
export const WEB_DIST_FILES = Object.freeze(['index.html', 'app.js', 'app.css'])
/** Inputs relative to the repo root: directories are walked recursively, files are taken as-is. */
export const WEB_SOURCE_INPUTS = Object.freeze([
  'frontend/src',
  'frontend/assets/engines',
  'frontend/build.mjs',
  'frontend/package.json',
  'frontend/package-lock.json',
  'src/shared',
])
export const SKIP_ENV = 'INFINITE_CODE_SKIP_WEB_BUILD'
export const SKIP_FLAG = '--no-build-web'

function walk(path, out) {
  let st
  try { st = statSync(path) } catch { return }
  if (st.isDirectory()) {
    for (const name of readdirSync(path)) walk(join(path, name), out)
  } else if (st.isFile()) {
    out.push({ path, mtimeMs: st.mtimeMs })
  }
}

/** Pure read-only freshness check. Never spawns, never writes. */
export function checkWebDistFreshness({ repoRoot = REPO_ROOT, inputs = WEB_SOURCE_INPUTS, distDir: distDirOpt } = {}) {
  const t0 = process.hrtime.bigint()
  const root = resolve(repoRoot)
  const distDir = distDirOpt ? resolve(distDirOpt) : join(root, 'web', 'dist')
  const missing = []
  let oldestArtifact = null
  for (const name of WEB_DIST_FILES) {
    const p = join(distDir, name)
    let st = null
    try { st = statSync(p) } catch {}
    if (!st || !st.isFile() || st.size <= 0) { missing.push(name); continue }
    if (!oldestArtifact || st.mtimeMs < oldestArtifact.mtimeMs) oldestArtifact = { path: `web/dist/${name}`, mtimeMs: st.mtimeMs }
  }
  const sources = []
  for (const rel of inputs) walk(join(root, rel), sources)
  let newestSource = null
  for (const s of sources) if (!newestSource || s.mtimeMs > newestSource.mtimeMs) newestSource = s
  if (newestSource) newestSource = { path: relative(root, newestSource.path), mtimeMs: newestSource.mtimeMs }
  const newer = oldestArtifact
    ? sources.filter(s => s.mtimeMs > oldestArtifact.mtimeMs).map(s => relative(root, s.path)).sort()
    : []
  let status = 'fresh'
  if (missing.length) status = 'missing'
  else if (newer.length) status = 'stale'
  const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6
  return {
    status,
    fresh: status === 'fresh',
    missing,
    newerSources: newer,
    newestSource,
    oldestArtifact,
    inputCount: sources.length,
    distDir,
    elapsedMs: Math.round(elapsedMs * 100) / 100,
  }
}

export function buildCommand(repoRoot = REPO_ROOT) {
  return { command: process.execPath, args: [join(resolve(repoRoot), 'frontend', 'build.mjs')] }
}

function describe(check) {
  if (check.status === 'missing') return `absent or empty: ${check.missing.join(', ')}`
  const shown = check.newerSources.slice(0, 3).join(', ')
  const more = check.newerSources.length > 3 ? ` (+${check.newerSources.length - 3} more)` : ''
  return `older than ${shown}${more}`
}

export function failureHelp({ repoRoot = REPO_ROOT, detail = '' } = {}) {
  const root = resolve(repoRoot)
  const { command, args } = buildCommand(root)
  const noDeps = !existsSync(join(root, 'frontend', 'node_modules', 'esbuild'))
  const lines = [
    '前端产物构建失败：web/dist/ 缺失或落后于前端源码，且自动重建没有成功；内核不会带着缺失/过期的产物启动。',
    `构建命令：${command} ${args.join(' ')}`,
    '常见原因：',
    noDeps
      ? `  1. frontend/node_modules 缺失（本机就是这种情况）——先执行 \`npm ci --prefix frontend\`，再重启。`
      : '  1. frontend/node_modules 缺失或不完整——先执行 `npm ci --prefix frontend`，再重启。',
    '  2. frontend/src 有语法错误——看上面的 esbuild 报错，修好后重启（或手动 `npm run build:web`）。',
    '  3. web/dist/ 目录不可写——检查权限。',
    `临时绕过（产物须已存在）：加 ${SKIP_FLAG} 或设 ${SKIP_ENV}=1。`,
  ]
  if (detail) lines.splice(1, 0, `构建输出：\n${detail}`)
  return lines.join('\n')
}

const CONSOLE_LOG = Object.freeze({
  info: m => process.stdout.write(m + '\n'),
  warn: m => process.stderr.write(m + '\n'),
  error: m => process.stderr.write(m + '\n'),
})

/**
 * Make web/dist fresh. Returns { action: 'fresh'|'built'|'skipped'|'failed', check, spawned, buildMs?, help? }.
 * Never throws for build failures; the caller decides to exit non-zero on action === 'failed'.
 */
export function ensureWebDist({
  repoRoot = REPO_ROOT,
  log = CONSOLE_LOG,
  quiet = false,
  skip = false,
  spawn = spawnSync,
  inputs = WEB_SOURCE_INPUTS,
} = {}) {
  const info = quiet ? () => {} : m => log.info(m)
  const check = checkWebDistFreshness({ repoRoot, inputs })
  if (skip) {
    if (!check.fresh) log.warn(`[web-dist] build skipped (${SKIP_FLAG} / ${SKIP_ENV}=1) but web/dist is ${check.status}: ${describe(check)}; the UI will be broken or outdated until \`npm run build:web\``)
    else info(`[web-dist] build skipped (${SKIP_FLAG} / ${SKIP_ENV}=1); artifacts fresh (check ${check.elapsedMs} ms)`)
    return { action: 'skipped', check, spawned: 0 }
  }
  if (check.fresh) {
    info(`[web-dist] fresh: ${check.inputCount} inputs checked in ${check.elapsedMs} ms, spawned=0`)
    return { action: 'fresh', check, spawned: 0 }
  }
  const { command, args } = buildCommand(repoRoot)
  info(`[web-dist] ${check.status}: ${describe(check)} (check ${check.elapsedMs} ms); rebuilding: ${command} ${args.join(' ')}`)
  const t0 = process.hrtime.bigint()
  let res
  try {
    res = spawn(command, args, { cwd: resolve(repoRoot), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) {
    res = { status: null, error: err, stdout: '', stderr: '' }
  }
  const buildMs = Math.round(Number(process.hrtime.bigint() - t0) / 1e5) / 10
  const after = res && res.status === 0 ? checkWebDistFreshness({ repoRoot, inputs }) : null
  // A zero exit is not enough: the three artifacts must really be there afterwards.
  if (!res || res.status !== 0 || !after || after.status === 'missing') {
    const detail = [res?.error ? String(res.error.message || res.error) : '', String(res?.stderr || '').trim(), String(res?.stdout || '').trim()]
      .filter(Boolean).join('\n').split('\n').slice(-20).join('\n')
    const extra = res?.status === 0 && after ? `构建退出码 0，但产物仍缺失：${after.missing.join(', ')}` : ''
    const help = failureHelp({ repoRoot, detail: [detail, extra].filter(Boolean).join('\n') })
    log.error(`[web-dist] build failed (exit=${res?.status ?? 'spawn-error'}, ${buildMs} ms)\n${help}`)
    return { action: 'failed', check, spawned: 1, buildMs, exitCode: res?.status ?? null, help }
  }
  // Artifacts were just produced from the current sources; still "stale" by mtime only if a source carries a
  // future timestamp (clock skew). Say so instead of refusing to start on every boot.
  if (!after.fresh) log.warn(`[web-dist] rebuilt, but ${describe(after)} still has a newer mtime (future timestamp?); every start will rebuild until it is fixed`)
  const outLine = String(res.stdout || '').trim().split('\n').filter(Boolean).pop() || ''
  info(`[web-dist] rebuilt in ${buildMs} ms${outLine ? `: ${outLine}` : ''}`)
  return { action: 'built', check, spawned: 1, buildMs, after }
}

export function shouldSkip(argv = process.argv.slice(2), env = process.env) {
  return argv.includes(SKIP_FLAG) || env[SKIP_ENV] === '1'
}

const isMain = () => {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) } catch { return false }
}
if (isMain()) {
  const argv = process.argv.slice(2)
  const result = ensureWebDist({ quiet: argv.includes('--quiet'), skip: shouldSkip(argv) })
  process.exit(result.action === 'failed' ? 1 : 0)
}
