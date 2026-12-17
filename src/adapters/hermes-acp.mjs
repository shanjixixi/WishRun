// Hermes ACP harness: thin wrapper over the generic ACP adapter (src/harness/acp/adapter.mjs) driven by the manifest below.
//
// 默认情况下（Agent/模型配置的 profile 为空）使用当前默认 profile（继承进程/调用方的 HERMES_HOME，未设置时为 ~/.hermes），
// 不注入或切换 HERMES_HOME；当会话的 Agent/模型配置携带非空 profile 时，由 ACP 适配器的 Hermes profile 路由器按 Hermes
// 自身规则（resolveHermesProfile）解析对应 profile，并以独立子进程和隔离 HERMES_HOME 启动该会话（profile 无效或不存在时
// fail-closed 拒绝启动，不回退到默认 profile）。内核仍通过 session/new 注入每会话独立的 infinite-code HTTP MCP 端点。
//
// Verified behaviour the manifest encodes (docs/archive/02-kernel-minimal.md §1, evidence/k4-final/acp-frames.jsonl):
//   • session/new accepts per-session `mcpServers` (stdio and HTTP; HTTP may carry custom headers)
//   • initialize does not advertise mcpCapabilities.http but HTTP entries work → mcp.ignoreAdvertisedCapability
//   • initialize advertises loadSession and sessionCapabilities.resume; load/resume must re-send `mcpServers`
//   • permission requests offer allow_once / reject_once; session modes default / accept_edits / dont_ask
//   • session/new fetches tools/list before it returns; resume after a restart does not list again (the gateway
//     keeps the MCP client) — verifyListed accepts an earlier listing after resume
//   • the final `session/prompt` result carries { stopReason, usage }
//   • sessions without an explicit Agent profile run under the caller's active default profile (inherited HERMES_HOME / ~/.hermes);
//     sessions with a non-empty Agent profile run in an isolated per-profile Hermes ACP child process (pinned HERMES_HOME)
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createAcpAdapter, selectPermissionOption } from '../harness/acp/adapter.mjs'
import { hermesProfileLaunchArgs, resolveHermesAgentProfile, stripHermesProfileArgs } from '../harness/detect-specs.mjs'
import { validateHarnessManifest } from '../harness/manifest.mjs'

// K4 re-exports: callers that imported the mapper from here keep working.
export { mapSessionUpdate } from '../harness/acp/map-update.mjs'
export { selectPermissionOption, resolveHermesAgentProfile, stripHermesProfileArgs, hermesProfileLaunchArgs }

/** Location of the Hermes manifest in the registry (docs/archive/04-oss-alignment.md §4.2). */
export const HERMES_ACP_MANIFEST_FILE = fileURLToPath(new URL('../../harnesses/hermes-acp/harness.json', import.meta.url))

/**
 * harnesses/hermes-acp/harness.json, validated (deep-frozen). That file is the single source; the registry lists the
 * same file. Notes on its values:
 *   • `mode: null` — session/set_mode control plane. Hermes offers default / accept_edits / dont_ask
 *     (evidence/k4-final/acp-frames.jsonl, session/new result); tds runs Hermes in dont_ask. Left null so K4 behaviour
 *     (default mode + permission policy) is unchanged; set INFINITE_CODE_ACP_MODE=dont_ask to switch.
 *   • no `envAllowlist` — the child inherits process.env as in K4 (an allowlist would change that).
 *   • `version` records the Hermes version the entry was written against (launch-only: nothing is pinned).
 */
export const HERMES_ACP_MANIFEST = validateHarnessManifest(JSON.parse(readFileSync(HERMES_ACP_MANIFEST_FILE, 'utf8')))

/** Manifest with the launch command/args a caller overrides (INFINITE_CODE_HERMES_BIN, tests). */
export function hermesManifest({ command, args } = {}) {
  const base = HERMES_ACP_MANIFEST
  return {
    ...base,
    launch: { ...base.launch, ...(command ? { command } : {}), ...(args ? { args: [...args] } : {}) },
  }
}

export function createHermesAcpAdapter({
  command = HERMES_ACP_MANIFEST.launch.command,
  args = HERMES_ACP_MANIFEST.launch.args,
  cwd,
  env,
  log = console,
  frameLog = null,
  permission,
  mode,
  mcpListed,
  clientFactory,
  // Optional hook forwarded to createAcpAdapter (default: inherit caller env / default Hermes profile without injecting HERMES_HOME).
  prepareEnv,
} = {}) {
  return createAcpAdapter({
    manifest: hermesManifest({ command, args }),
    cwd,
    env,
    log,
    frameLog,
    permission,
    mode,
    mcpListed,
    ...(prepareEnv ? { prepareEnv } : {}),
    ...(clientFactory ? { clientFactory } : {}),
  })
}
