// Harness registry (K6-2): scans harnesses/*/harness.json, validates each file (./manifest.mjs) and keeps the
// table the kernel lists engines from (agents.list) and, from K6-3 on, routes sessions by (byEngine).
//
// Choices (docs/archive/04-oss-alignment.md §4.3 K6-2 open questions):
//   • Scanned once when the registry is created. The running kernel builds its adapters from these manifests at
//     startup, so re-scanning on every list() would advertise harnesses the process cannot run until it restarts.
//     `reload()` re-scans on demand.
//   • An invalid or unreadable harness.json is skipped with a warn and kept in `skipped()` ({dir, id, field,
//     error}); the kernel still starts. agents.list carries the reasons (`skipped`), and main.mjs logs them on every
//     start, including `--rpc get-host-capabilities`.
//   • A duplicate id or engine makes the table ambiguous (which one does a session run on?) and throws
//     HARNESS_REGISTRY_DUPLICATE.
//   • A missing or empty harnesses/ directory gives an empty table and a warn.
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { META_KEY, protocolOfManifest, validateHarnessManifest } from './manifest.mjs'

export const HARNESSES_DIR = fileURLToPath(new URL('../../harnesses/', import.meta.url))
export const HARNESS_FILE = 'harness.json'

const duplicate = msg => Object.assign(new Error(`harness registry: ${msg}`), { code: 'HARNESS_REGISTRY_DUPLICATE' })

/** Engine name of a validated manifest (`_meta["infinite-code"].engine`). */
export const engineOf = manifest => manifest._meta[META_KEY].engine
/** #65 adapter family of a manifest: `acp` (also when `protocol` is absent) or `stream-json`. */
export const protocolOf = protocolOfManifest

/**
 * #65: route a manifest to the adapter factory of its protocol. `factories` maps protocol → (manifest) => adapter;
 * a protocol without a factory throws, which createHarnessAdapters records on `failed` instead of crashing startup.
 * @param {Record<string, (manifest: object) => object>} factories
 */
export function createProtocolAdapterBuilder(factories) {
  return manifest => {
    const protocol = protocolOf(manifest)
    const build = factories?.[protocol]
    if (typeof build !== 'function') throw new Error(`harness ${manifest?.id || '?'}: no adapter for protocol "${protocol}"`)
    return build(manifest)
  }
}

function scan(dir, log) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err
    log.warn?.('[harness] registry directory missing; no harness registered', { dir })
    return { table: new Map(), skipped: [] }
  }
  const table = new Map()
  const engines = new Map()
  const skipped = []
  for (const ent of entries.filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = join(dir, ent.name, HARNESS_FILE)
    let manifest
    try {
      manifest = validateHarnessManifest(JSON.parse(readFileSync(file, 'utf8')))
    } catch (err) {
      if (err?.code === 'ENOENT') continue // a directory without harness.json is not a harness
      const item = { dir: ent.name, id: String(err?.harnessId || ''), field: String(err?.field || ''), error: String(err?.message || err) }
      skipped.push(item)
      log.warn?.('[harness] skipped an invalid harness.json', item)
      continue
    }
    if (ent.name !== manifest.id) {
      const item = {
        dir: ent.name,
        id: manifest.id,
        field: 'id',
        error: `harness manifest ${manifest.id}: id: directory name "${ent.name}" must match manifest id "${manifest.id}"`,
      }
      skipped.push(item)
      log.warn?.('[harness] skipped harness.json whose directory name does not match id', item)
      continue
    }
    if (table.has(manifest.id)) throw duplicate(`id ${manifest.id} is declared by ${table.get(manifest.id).dir} and ${ent.name}`)
    const engine = engineOf(manifest)
    if (engines.has(engine)) throw duplicate(`engine ${engine} is declared by ${engines.get(engine)} and ${manifest.id}`)
    engines.set(engine, manifest.id)
    table.set(manifest.id, { dir: ent.name, manifest })
  }
  if (table.size === 0) log.warn?.('[harness] no valid harness.json found; agents.list will be empty', { dir, skipped: skipped.length })
  return { table, skipped }
}

/**
 * @param {{ dir?: string, log?: object }} [opts]
 * @returns {{ dir: string, list(): object[], get(id: string): object|null, byEngine(engine: string): object|null,
 *   skipped(): object[], reload(): void }}
 */
export function createHarnessRegistry({ dir = HARNESSES_DIR, log = console } = {}) {
  let state = scan(dir, log)
  return {
    dir,
    /** Validated manifests, ordered by directory name. */
    list: () => [...state.table.values()].map(e => e.manifest),
    get: id => state.table.get(String(id))?.manifest || null,
    byEngine: engine => [...state.table.values()].find(e => engineOf(e.manifest) === String(engine))?.manifest || null,
    skipped: () => state.skipped.map(s => ({ ...s })),
    reload() { state = scan(dir, log) },
  }
}

/**
 * Build one lazy-start adapter per registered manifest, keyed by engine name (`_meta["infinite-code"].engine`).
 * Does not spawn any engine process; adapters start lazily on first session or detect().
 * A throwing `build(manifest)` is caught, logged and recorded on `map.failed` so one unbuildable manifest (e.g. a
 * `distribution.binary`-only entry without `launch.command`) cannot block kernel startup.
 * @param {{ registry: { list(): object[] }, build: (manifest: object) => object|null, log?: object }} opts
 * @returns {Map<string, object> & { failed: Array<{ id: string, engine: string, error: string }> }}
 */
export function createHarnessAdapters({ registry, build, log = console }) {
  const map = new Map()
  const failed = []
  for (const m of registry.list()) {
    const engine = engineOf(m)
    let adapter
    try {
      adapter = build(m)
    } catch (err) {
      const item = { id: m.id, engine, error: String(err?.message || err) }
      failed.push(item)
      log.warn?.('[harness] failed to build adapter; skipping harness', item)
      continue
    }
    if (adapter) map.set(engine, adapter)
  }
  map.failed = failed
  return map
}

export const DETECT_FAILURE_TTL_MS = 30000
export const DETECT_WAIT_MS = 5000

/**
 * agents.list provider over the registry. Every registered harness is listed under its engine name; its status
 * comes from the matching adapter's detect(), lazily (only when listed, never at startup):
 *   • detect() is cheap once the adapter has initialized (it reuses agentInfo), so a success is not cached and an
 *     engine that dies or comes back shows up on the next list;
 *   • a failure is cached for failureTtlMs, so listing does not spawn a missing engine on every call, and an engine
 *     installed later is seen without a restart;
 *   • one probe per adapter at a time; a probe slower than waitMs answers installed:false for this list and keeps
 *     running, so a hung engine never holds agents.list;
 *   • a harness with no adapter in this process (--no-engine, or failed adapter construction) is installed:false.
 * Nothing here throws on a probe failure; it degrades to { installed: false, version: '' }.
 */
export function createAgentProvider({ registry, adapters = [], failed = [], log = console, failureTtlMs = DETECT_FAILURE_TTL_MS, waitMs = DETECT_WAIT_MS, now = Date.now } = {}) {
  const probes = new Map() // harness id -> { promise, result, failedAt }
  const NOT_INSTALLED = Object.freeze({ installed: false, version: '' })

  function probe(adapter) {
    const key = adapter.id
    const p = probes.get(key)
    if (p?.promise) return p.promise
    if (p?.result && !p.result.installed && now() - p.failedAt < failureTtlMs) return Promise.resolve(p.result)
    const entry = { promise: null, result: null, failedAt: 0 }
    entry.promise = Promise.resolve()
      .then(() => adapter.detect())
      .then(r => ({ installed: Boolean(r?.installed), version: String(r?.version || '') }))
      .catch(err => { log.warn?.('[harness] detect threw; listed as not installed', { harness: key, error: String(err?.message || err) }); return NOT_INSTALLED })
      .then(result => {
        entry.result = result
        entry.failedAt = result.installed ? 0 : now()
        entry.promise = null
        return result
      })
    probes.set(key, entry)
    return entry.promise
  }

  async function statusOf(adapter) {
    if (!adapter) return NOT_INSTALLED
    // An adapter without detect() (test doubles, pre-K6-1 shapes): what it already knows, nothing spawned.
    if (typeof adapter.detect !== 'function') return { installed: Boolean(adapter.agentInfo), version: String(adapter.agentInfo?.version || '') }
    let timer
    const late = new Promise(resolve => { timer = setTimeout(() => resolve(null), waitMs) }) // cleared in finally; not unref(): a lone probe must still settle
    try {
      const r = await Promise.race([probe(adapter), late])
      return r || NOT_INSTALLED
    } finally { clearTimeout(timer) }
  }

  return {
    async list() {
      return Promise.all(registry.list().map(async m => {
        const meta = m._meta[META_KEY]
        return {
          id: meta.engine,
          name: m.name,
          vendor: meta.vendor,
          origin: 'kernel',
          modes: [...meta.modes],
          harness: m.id,
          protocol: protocolOf(m),
          status: await statusOf(adapters.find(a => a?.id === m.id)),
        }
      }))
    },
    skipped: () => [
      ...registry.skipped(),
      ...failed.map(f => ({ dir: String(f.id || ''), id: String(f.id || ''), field: 'adapter', error: String(f.error || '') })),
    ],
    models: () => adapters.flatMap(a => (Array.isArray(a?.models) ? a.models : [])),
  }
}
