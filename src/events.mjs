// In-memory event bus supporting exact name, `prefix.*`, and `*` pattern matching.
import { randomUUID } from 'node:crypto'

/** True when `type` matches `pattern` ('*', 'chat.*' style prefix, or exact). */
export function matchesPattern(pattern, type) {
  if (pattern === '*') return true
  if (pattern.endsWith('.*')) return type.startsWith(pattern.slice(0, -1))
  return pattern === type
}

/**
 * @param {{ makeRun: (identity?: object) => object, log?: object }} deps
 * `makeRun` builds the RunContext handed to every handler (fresh signal per delivery, like the host).
 */
export function createEventBus({ makeRun, log }) {
  const subs = new Set()
  return {
    on(pattern, handler) {
      if (typeof pattern !== 'string' || typeof handler !== 'function') throw new TypeError('events.on(pattern, handler)')
      const sub = { pattern, handler }
      subs.add(sub)
      return () => { subs.delete(sub) }
    },
    /** Deliver one event; handlers run concurrently, errors are logged and never thrown back to the emitter. */
    async emit(type, data = {}, { identity, channel = 'business' } = {}) {
      const run = makeRun(identity)
      const event = { channel, id: randomUUID(), type, timestamp: Date.now(), identity: run.identity, data }
      const hits = [...subs].filter(s => matchesPattern(s.pattern, type))
      await Promise.all(hits.map(async s => {
        try { await s.handler(event, run) } catch (err) { log?.warn?.(`[kernel] event handler failed (${type})`, { error: String(err?.message || err) }) }
      }))
      return hits.length
    },
    size() { return subs.size },
  }
}
