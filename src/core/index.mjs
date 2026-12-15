// Entry point for infinite-code native multi-agent core engine.
import { createOrchestrator, MCP_SERVER_NAME } from './orchestrator.mjs'

export { MCP_SERVER_NAME, createOrchestrator } from './orchestrator.mjs'
export * from './state-machine.mjs'
export * from './diff-budget.mjs'
export * from './db.mjs'
export * from './git-engine.mjs'
export * from './gate-runner.mjs'
export * from './failover.mjs'
export * from './schedule-engine.mjs'
export * from './quota-engine.mjs'
export * from './prompts.mjs'
export * from './skill-ledger.mjs'
export * from './text-deliverable.mjs'
export * from './mcp-tools.mjs'

export function createCoreEngine({
  dataDir,
  workspaceDir = process.cwd(),
  runtime = null,
  bridge = null,
  registry = null,
  adapters = null,
  defaultHarness = 'hermes-acp',
  emitEvent = () => {},
  doctorFn = null,
  faults = null,
  log = console,
  schedulePollMs = 0,
  watchdogPollMs = 0,
  stallStopTimeoutMs = 5000,
  firstResponseTimeoutMs = undefined,
  hermesErrorLogPath = '',
  clock = () => Date.now(),
  testGateTimeoutMs = undefined,
  startupRecovery = true,
  drainOnStartup = true,
  quotaProbe = null,
  logDir = '',
  logRotateBytes = undefined,
  harnessAutoProbe = false,
  discoverHarnessFn = undefined,
} = {}) {
  const orchestrator = createOrchestrator({
    dataDir,
    workspaceDir,
    runtime,
    bridge,
    registry,
    adapters,
    defaultHarness,
    emitEvent,
    doctorFn,
    faults,
    log,
    schedulePollMs,
    watchdogPollMs,
    stallStopTimeoutMs,
    firstResponseTimeoutMs,
    hermesErrorLogPath,
    clock,
    testGateTimeoutMs,
    startupRecovery,
    drainOnStartup,
    quotaProbe,
    logDir,
    logRotateBytes,
    harnessAutoProbe,
    discoverHarnessFn,
  })

  return {
    mcpServerName: MCP_SERVER_NAME,
    dataDir: orchestrator.dataDir,
    db: orchestrator.db,
    tools: orchestrator.tools,
    orchestrator,
    dispatchRpc: orchestrator.dispatchRpc,
    handleRuntimeEvent: orchestrator.handleRuntimeEvent,
    tickSchedules: orchestrator.tickSchedules,
    tickWatchdog: orchestrator.tickWatchdog,
    tickQuotaGate: orchestrator.tickQuotaGate,
    dispose: orchestrator.dispose,
    // #52: settled report of the one-time startup reconciliation + queue drain (never rejects).
    startupRecovery: orchestrator.startupRecovery,
  }
}
