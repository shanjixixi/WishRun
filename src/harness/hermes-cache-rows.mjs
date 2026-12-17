// #131 Ordinary provider rows of provider_models_cache.json follow the identity and age rules of the
// installed Hermes. Its own runtime computes the credential identity (_credential_fingerprint reads keys,
// .env and credential files) and _disk_serve_tier; only row keys and model IDs come back.
import { fileURLToPath } from 'node:url'
import { hermesModelId } from './detect-specs.mjs'
import { runHermesHelper } from './hermes-default.mjs'

const helper = fileURLToPath(new URL('./hermes-cache-rows.py', import.meta.url))

/**
 * Judge every ordinary row of one snapshot at `now` (ms) for the profile at `base`. Resolves to a Map of
 * each row key to the model IDs Hermes would serve from it, or null for a row it would not serve, or to
 * null when the installed Hermes could not judge the rows at all.
 */
export async function hermesCacheRows(bin, base, rows, { cwd, env, signal, timeoutMs, now }) {
  const keys = Object.keys(rows)
  if (!keys.length) return new Map()
  try {
    const out = await runHermesHelper(bin, helper, JSON.stringify({ now: now / 1000, rows }), {
      cwd, env: { ...env, HERMES_HOME: base }, signal, timeoutMs, budgetMs: 10_000, maxBuffer: 16 * 1024 * 1024,
    })
    if (!Array.isArray(out)) return null
    const judged = new Map(keys.map(key => [key, null]))
    for (const item of out) {
      if (!Array.isArray(item) || item.length !== 2 || !judged.has(item[0]) || !Array.isArray(item[1])) return null
      judged.set(item[0], item[1].filter(hermesModelId))
    }
    return judged
  } catch {
    // Unsupported runtime, timeout or cancellation. Errors can quote local files.
    return null
  }
}
