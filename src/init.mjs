// Idempotent first-run initialization (`node main.mjs --init [--json]`).
// Zero third-party dependencies and does not load `node:sqlite` (zero ExperimentalWarning on `--init --json`).
//
// Responsibilities:
//   1. Refuse to write anywhere inside the Studio production plugin tree (~/.hermes-web-ui/plugins/**).
//   2. Idempotently create $INFINITE_CODE_HOME/{data,logs,workspace}.
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  KERNEL_HOME,
  STUDIO_PLUGINS_ROOT,
  isInsideStudioPlugins,
} from './config.mjs'
import { VERSION } from './shared/version.mjs'
import { BRAND_NAME } from './shared/brand.mjs'

function ensureDir(dirPath) {
  const existed = existsSync(dirPath)
  if (!existed) {
    mkdirSync(dirPath, { recursive: true })
  }
  return {
    path: dirPath,
    action: existed ? 'exists' : 'created',
  }
}

/**
 * Run idempotent environment initialization.
 * @param {{
 *   home?: string,
 *   dataDir?: string,
 *   logsDir?: string,
 *   workspace?: string,
 *   env?: NodeJS.ProcessEnv,
 *   studioPluginsRoot?: string,
 * }} [opts]
 */
export function runInit({
  home,
  dataDir,
  logsDir,
  workspace,
  env = process.env,
  studioPluginsRoot = STUDIO_PLUGINS_ROOT,
} = {}) {
  const resolvedHome = resolve(String(home || env.INFINITE_CODE_HOME || KERNEL_HOME))
  const resolvedDataDir = resolve(String(dataDir || env.INFINITE_CODE_DATA_DIR || join(resolvedHome, 'data')))
  const resolvedLogsDir = resolve(String(logsDir || join(resolvedHome, 'logs')))
  const resolvedWorkspace = resolve(String(workspace || env.INFINITE_CODE_WORKSPACE || join(resolvedHome, 'workspace')))
  const initializedAt = new Date().toISOString()

  const basePaths = {
    home: resolvedHome,
    dataDir: resolvedDataDir,
    logsDir: resolvedLogsDir,
    workspace: resolvedWorkspace,
  }

  for (const [label, target] of Object.entries(basePaths)) {
    if (isInsideStudioPlugins(target, studioPluginsRoot)) {
      return {
        ok: false,
        exitCode: 2,
        version: VERSION,
        initializedAt,
        paths: basePaths,
        directories: [],
        error: `refusing to initialize ${label} inside Studio plugin tree (${studioPluginsRoot}): ${target}`,
        nextSteps: [
          '请使用独立目录（默认 ~/.infinite-code），不要将 INFINITE_CODE_HOME / --data-dir 指向 Studio 生产目录。',
        ],
      }
    }
  }

  const directories = [
    { id: 'home', ...ensureDir(resolvedHome) },
    { id: 'data', ...ensureDir(resolvedDataDir) },
    { id: 'logs', ...ensureDir(resolvedLogsDir) },
    { id: 'workspace', ...ensureDir(resolvedWorkspace) },
  ]

  const nextSteps = [
    '默认引擎 hermes-acp 直接使用当前默认 Hermes profile（$HERMES_HOME 或 ~/.hermes）；如需使用 Codex / Claude Code，请按 README 配置对应引擎认证',
    '运行 `npm run doctor` 检查独立工作台完整运行环境（含 web/dist 构建产物；产物不入库，首次 `npm start` 前需 `npm ci --prefix frontend`）',
    `运行 \`npm start\` 启动 ${BRAND_NAME} 独立工作台服务（监听前自动构建/刷新 web/dist）`,
  ]

  return {
    ok: true,
    exitCode: 0,
    version: VERSION,
    initializedAt,
    paths: basePaths,
    directories,
    error: null,
    nextSteps,
  }
}

/** Render a human-readable terminal report from runInit(). */
export function formatInitReport(report) {
  const lines = [
    `${BRAND_NAME} v${report.version} 环境初始化`,
    `  home      : ${report.paths.home}`,
    `  dataDir   : ${report.paths.dataDir}`,
    `  logsDir   : ${report.paths.logsDir}`,
    `  workspace : ${report.paths.workspace}`,
    '',
  ]

  if (report.directories.length) {
    lines.push('工作台目录:')
    for (const d of report.directories) {
      const label = d.action === 'created' ? 'CREATED' : 'EXISTS '
      lines.push(`  [${label}] ${d.id.padEnd(9)} ${d.path}`)
    }
    lines.push('')
  }

  if (report.error) {
    lines.push(`[ERROR] ${report.error}`)
    lines.push('')
  }

  lines.push(`结果: ${report.ok ? 'OK' : 'FAIL'} (exit ${report.exitCode})`)
  if (report.nextSteps?.length) {
    lines.push('下一步:')
    for (const s of report.nextSteps) {
      lines.push(`  - ${s}`)
    }
  }
  return lines.join('\n')
}
