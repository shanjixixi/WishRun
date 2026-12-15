// #48 test helper: forward runtime plugin events into an engine's async handleRuntimeEvent WITHOUT dropping the
// promise. Every in-flight handler is tracked; `drain()` waits until none is pending (handlers can trigger new
// runtime runs, which emit new events, so it loops until the set stays empty), and `failures` keeps every
// rejection so a test can assert there were none. Call `drain()` before engine.dispose()/runtime.close()/rmSync.
export function createRuntimeEventForwarder(getEngine) {
  const pending = new Set()
  const failures = []
  const emit = (type, data) => {
    const engine = getEngine()
    if (!engine) return
    const p = Promise.resolve()
      .then(() => engine.handleRuntimeEvent({ type, data }))
      .catch(err => { failures.push({ type, error: err }) })
      .finally(() => { pending.delete(p) })
    pending.add(p)
  }
  async function drain({ isIdle = () => true, maxRounds = 10_000 } = {}) {
    for (let round = 0; round < maxRounds; round++) {
      if (pending.size) {
        await Promise.allSettled([...pending])
        continue
      }
      // Let already-scheduled runtime work (setImmediate pumps, adapter callbacks) surface its events.
      await new Promise(resolve => setImmediate(resolve))
      if (pending.size) continue
      if (isIdle()) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    throw new Error(`runtime events did not drain (pending=${pending.size})`)
  }
  return { emit, drain, pending, failures }
}
