// #48 fixture: preload for a real `node main.mjs` child that makes the core engine's async
// handleRuntimeEvent reject for every runtime event whose type starts with $K48_THROW_ON.
// Usage: node --import ./test/fixtures/k48-throwing-runtime-event.mjs main.mjs --no-engine ...
//
// It is a module-loader hook, so main.mjs and src/** run byte-for-byte as shipped; only the
// returned engine's handleRuntimeEvent is wrapped. Never loaded by the product itself.
import { register } from 'node:module'

const hook = `
export async function load(url, context, next) {
  const out = await next(url, context)
  if (!url.endsWith('/src/core/index.mjs')) return out
  const src = String(out.source ?? '')
  const patch = \`
;{
  const __k48Orig = createCoreEngine
  createCoreEngine = function k48CreateCoreEngine(opts) {
    const engine = __k48Orig(opts)
    const real = engine.handleRuntimeEvent
    const prefix = String(process.env.K48_THROW_ON || '')
    engine.handleRuntimeEvent = async function k48HandleRuntimeEvent(event) {
      if (prefix && String(event?.type || '').startsWith(prefix)) {
        throw new Error('k48 injected handleRuntimeEvent failure for ' + event.type)
      }
      return real(event)
    }
    return engine
  }
}
\`
  return { ...out, source: src + patch, shortCircuit: true }
}
`
register('data:text/javascript,' + encodeURIComponent(hook))
