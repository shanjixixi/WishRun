// Shared fixture for the contract tests (test/contracts/*.test.mjs). Not a test file itself.
//
// Each test builds its own standalone runtime directly through createSessionRuntime + createEventBus,
// mirroring main.mjs so assertions exercise the exact serial queue, terminal-once, connect stream,
// and business event contracts without any legacy plugin host shell.
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEventBus } from '../../src/events.mjs'
import { createSessionRuntime } from '../../src/session-runtime.mjs'
import { RUN_TIMEOUT_MS } from '../../src/shared/limits.mjs'

export const silentLog = () => {
  const lines = []
  const push = level => (message, data) => lines.push({ level, message, data })
  return { lines, info: push('info'), warn: push('warn'), error: push('error') }
}

export async function waitFor(fn, { timeoutMs = 5000, label = 'condition' } = {}) {
  const started = Date.now()
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(r => setTimeout(r, 10))
  }
}

/**
 * Harness adapter double with the shape src/adapters/hermes-acp.mjs exposes. Every prompt is held until the test
 * calls complete()/fail(); cancel() ends the held prompt with stopReason `cancelled`.
 */
export function makeHeldAdapter({ usage = { inputTokens: 10, outputTokens: 2, totalTokens: 12 } } = {}) {
  const listeners = new Set()
  const held = [] // { sessionId, text, resolve, reject }
  let inFlight = 0
  const adapter = {
    id: 'held',
    agentInfo: { name: 'held-harness', version: '0.0.1' },
    models: [],
    prompts: [],
    maxInFlight: 0,
    onUpdate(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emit(sessionId, event) { for (const fn of listeners) fn({ ...event, sessionId }) },
    async createSession({ sessionId }) { return { sessionId } },
    prompt(sessionId, text) {
      adapter.prompts.push({ sessionId, text })
      inFlight++
      adapter.maxInFlight = Math.max(adapter.maxInFlight, inFlight)
      adapter.emit(sessionId, { type: 'text.delta', text: `reply to ${text}` })
      return new Promise((res, rej) => {
        held.push({
          sessionId,
          text,
          resolve: v => { inFlight--; res(v) },
          reject: e => { inFlight--; rej(e) },
        })
      })
    },
    /** Settle the oldest held prompt (optionally of one session) as a normal end of turn. */
    complete(sessionId) {
      const i = held.findIndex(h => !sessionId || h.sessionId === sessionId)
      if (i < 0) throw new Error('no held prompt')
      const [h] = held.splice(i, 1)
      h.resolve({ stopReason: 'end_turn', usage })
    },
    fail(sessionId, message = 'harness exploded') {
      const i = held.findIndex(h => !sessionId || h.sessionId === sessionId)
      if (i < 0) throw new Error('no held prompt')
      const [h] = held.splice(i, 1)
      h.reject(new Error(message))
    },
    get heldCount() { return held.length },
    async cancel(sessionId) {
      const i = held.findIndex(h => h.sessionId === sessionId)
      if (i >= 0) { const [h] = held.splice(i, 1); h.resolve({ stopReason: 'cancelled', usage: null }) }
    },
    async dispose() {},
  }
  return adapter
}

/** Build a contract test harness directly around createSessionRuntime + createEventBus. */
export function makeContractKernel(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ic-contract-'))
  const adapter = opts.adapter || makeHeldAdapter(opts)
  const log = silentLog()
  const root = new AbortController()
  const makeRun = (identity = {}) => ({
    identity: Object.freeze({ userId: 1, profile: 'default', runId: `run-${randomUUID().slice(0, 12)}`, ...identity }),
    signal: AbortSignal.any([root.signal, AbortSignal.timeout(RUN_TIMEOUT_MS)]),
  })
  const bus = createEventBus({ makeRun, log })
  const runtime = createSessionRuntime({
    dataDir: dir,
    adapter,
    log,
    defaultCwd: dir,
    emitPluginEvent: (type, data) => { bus.emit(type, data) },
  })
  const sessions = {
    async create(o = {}) {
      const session = runtime.createSession(o)
      return { session, id: session.id }
    },
    async get(id) {
      const s = runtime.getSession(id)
      if (!s) {
        const err = new Error(`session not found: ${id}`)
        err.status = 404
        throw err
      }
      return s
    },
    async list(q = {}) {
      const list = runtime.listSessions(q)
      return { sessions: list, total: list.length }
    },
    async messages(id, q = {}) {
      return runtime.messages(id, q)
    },
    async run(id, input, o = {}) {
      return runtime.run(id, input, o)
    },
    async stop(id) {
      return runtime.stop(id)
    },
    async remove(id) {
      return runtime.remove(id)
    },
    async connect(id, onEvent) {
      const raw = runtime.connect(id, onEvent)
      return {
        sessionId: id,
        run: (input, o = {}) => runtime.run(id, input, o),
        stop: () => runtime.stop(id),
        resume: async () => ({ ok: true }),
        queue: { insert: async () => ({ ok: true }), cancel: async () => ({ ok: true }) },
        interactions: { approve: async () => ({ ok: true }), clarify: async () => ({ ok: true }) },
        close: () => raw.close(),
      }
    },
  }
  const events = []
  bus.on('chat.*', (event, run) => { events.push({ event, run }) })
  return {
    kernel: { runtime, events: bus, makeRun },
    runtime,
    bus,
    adapter,
    sessions,
    events,
    log,
    dir,
    /** Business events of one type (optionally one run id). */
    of(type, runId) {
      return events.filter(e => e.event.type === type && (!runId || e.event.data.run_id === runId)).map(e => e.event)
    },
    async close() {
      await waitFor(
        () => runtime.listSessions({ limit: 500 }).every(s => !runtime.isRunning(s.id)),
        { timeoutMs: 3000, label: 'runs idle before close' },
      ).catch(() => {})
      await new Promise(r => setImmediate(r))
      root.abort(new Error('contract kernel closed'))
      runtime.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** Collect every connect-stream frame of a session. */
export async function connectRecorder(sessions, sessionId) {
  const frames = []
  const handle = await sessions.connect(sessionId, evt => frames.push(evt))
  return { frames, handle, names: () => frames.map(f => f.event) }
}

/** Resolve session_id from a runtime business event the same way orchestrator.mjs does. */
export function readHostEventFields(event) {
  const data = event?.data && typeof event.data === 'object' ? event.data : {}
  const payload = event?.payload && typeof event.payload === 'object' ? event.payload : {}
  const subject = event?.subject && typeof event.subject === 'object' ? event.subject : {}
  const sessionId = String(data.session_id || data.sessionId || data.subject?.session_id || subject.session_id || payload.session_id || '')
  return { data, payload, sessionId }
}
