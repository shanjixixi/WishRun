// Frozen harness interface (K6-1, G9). Written from the code as it is — src/harness/acp/adapter.mjs and its
// consumer src/session-runtime.mjs — not from the earlier draft. Changing a member here is an interface change.

/** What an adapter emits through onUpdate. sessionId is the kernel session id once the session is known. */
export type HarnessEvent = (
  | { type: 'text.delta'; text: string }
  | { type: 'reasoning.delta'; text: string }
  | { type: 'status'; phase: 'planning' | 'working' | 'compressing'; message?: string }
  | { type: 'tool.started'; callId: string; name: string; input: unknown }
  | { type: 'tool.completed'; callId: string; result: { text: string } | null }
  | { type: 'tool.failed'; callId: string; error: string }
  /** ACP usage_update: context-window figures, not per-turn token counts. The runtime does not consume it yet. */
  | { type: 'usage'; usage: { contextUsed: number; contextSize: number; cost?: { amount: number; currency: string } } }
) & { sessionId: string; acpSessionId?: string }

/**
 * MCP entry as given to createSession. Normalised to the ACP McpServer shape (schema-v1.36.1) before it goes to
 * session/new, session/resume and session/load: headers/env become [{name, value}] (an object map is converted,
 * tuples are refused), a stdio command must be absolute (a bare name is resolved on PATH) → else HARNESS_MCP_INVALID.
 */
export interface McpServerRef {
  name: string
  // stdio
  command?: string
  args?: string[]
  env?: Array<{ name: string; value: string }> | Record<string, string>
  // HTTP
  type?: 'http' | 'sse'
  url?: string
  headers?: Array<{ name: string; value: string }> | Record<string, string>
}

export interface PromptResult {
  stopReason: 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled' | string
  /** As the agent returned it on the session/prompt result; never synthesised. */
  usage: Record<string, unknown> | null
}

export interface HarnessModelInfo {
  id: string
  name: string
  description?: string
  /** Positive integer total context tokens from `_meta.totalContextTokens`; undefined when unknown (never 0). */
  contextWindow?: number
  _meta?: { totalContextTokens?: number; [k: string]: unknown }
}

export interface HarnessAdapter {
  id: string
  readonly agentInfo: { name: string; version: string } | null
  readonly agentCapabilities: Record<string, unknown> | null
  readonly models: HarnessModelInfo[] | unknown[]
  /** Agent process id, null when no process is running (before start, after exit or dispose). */
  readonly pid: number | null
  detect(): Promise<{ installed: boolean; version: string }>
  /** Spawn + initialize if no live process; resolves to agentInfo. Concurrent calls share one spawn. */
  start(): Promise<{ name: string; version: string }>
  /**
   * Open the agent session for a kernel session, or reuse the live one. mcpServers must be given on every call:
   * after an agent restart they are re-sent with session/resume or session/load.
   * Returns the ACP session id for a new/restored session and the kernel id for a reused one (K4 shape).
   */
  createSession(o: { sessionId: string; cwd: string; mcpServers: McpServerRef[] }): Promise<{ sessionId: string; models: HarnessModelInfo[] | unknown[]; currentModelId?: string; currentEffort?: string; contextWindow?: number }>
  /** No timeout for normal turns; /compact or /compress uses manifest timeouts.compactMs. Rejects with ACP_EXIT if the process dies. */
  prompt(sessionId: string, text: string): Promise<PromptResult>
  /** Run an explicit context-compaction turn (/compact or /compress) bounded by manifest timeouts.compactMs. */
  compact?(sessionId: string, opts?: { instruction?: string }): Promise<PromptResult & { command: string }>
  cancel(sessionId: string, opts?: { graceMs?: number }): Promise<void>
  /** Bounded cancellation result. An abandoned request still owns its card and workspace. */
  waitForCancellation?(sessionId: string): Promise<'replied' | 'exited' | 'verified' | 'abandoned'>
  /** Resolves on a turn reply, local engine exit, or verified gateway stop. Hermes requires verification after exit. */
  pendingCancellation?(sessionId: string): Promise<unknown> | null
  /** Carry unresolved gateway identities across kernel shutdown without retaining MCP endpoints. */
  unconfirmedGatewayStops?(): Array<{ kernelId: string; acpId: string }>
  confirmGatewayStop?(o: { sessionId: string; acpSessionId: string; cwd: string; mcpServers: McpServerRef[] }): Promise<boolean>
  /** Stop admitting prompts and await active turns up to the cancellation grace before disposal. */
  cancelActivePrompts?(): Promise<void>
  onUpdate(fn: (e: HarnessEvent) => void): () => void
  dispose(): Promise<void>
}

/**
 * #65 stream-json family (src/harness/stream-json/adapter.mjs) implements the same HarnessAdapter, plus
 * `protocol: 'stream-json'` and `sessionTurns(sessionId)`; it has no setModel and its compact() answers unsupported.
 * Its manifest: `_meta["infinite-code"].protocol = 'stream-json'`, `launch` (with `{{prompt}}` when prompt='arg'),
 * `streamJson: { dialect: 'claude'|'codex'|'cursor'|'antigravity'|'zcode', prompt: 'arg'|'stdin', mcpArgs?, versionArgs? }`,
 * timeouts `initializeMs | idleMs | exitGraceMs | mcpListedMs`, capabilities with interject=false and checkpoint='restart'.
 */
export type HarnessProtocol = 'acp' | 'stream-json'

/** The manifest fields src/harness/acp/adapter.mjs reads (harnesses/<id>/harness.json, docs/archive/04-oss-alignment.md §4.2). */
export interface AcpHarnessManifest {
  id: string
  name?: string
  launch: { command: string; args?: string[]; env?: Record<string, string> }
  _meta: {
    'infinite-code': {
      protocol?: 'acp'
      acpProtocolVersion?: 1
      /** verifyListed (default true): tools/list self-check, active when the adapter gets `mcpListed`. */
      mcp: { transport: 'http' | 'stdio'; ignoreAdvertisedCapability?: boolean; verifyListed?: boolean }
      /** Absent → child inherits process.env (K4 behaviour); present → only these names are passed. */
      envAllowlist?: string[]
      permission: 'allow' | 'reject'
      /** ACP session/set_mode modeId applied after each new/resume/load when the agent offers it; null = none. */
      mode?: string | null
      timeouts?: {
        initializeMs?: number
        sessionNewMs?: number
        loadMs?: number
        compactMs?: number
        cancelMs?: number
        exitGraceMs?: number
        mcpListedMs?: number
        reattachRetries?: number
        reattachRetryMs?: number
      }
      capabilities?: { loadSession?: boolean; resumeSession?: boolean; usage?: boolean; http_mcp?: boolean }
      [k: string]: unknown
    }
  }
  [k: string]: unknown
}
