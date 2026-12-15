// #71 first-launch wizard: pure helpers shared by OnboardingModal and node --test.
// Inputs are get-diagnostics / get-state rows as the kernel returns them; nothing here guesses a status.
// No translate() calls: the component owns every label, so no dictionary key becomes cross-module.
import { harnessState, isHarnessInstalled, isHarnessSelectable } from './harness-matrix.js'

/** The two npm-installable engines of harnesses/README.md「当前接入方式」(both verified end-to-end in docs/engine-audit.md). */
export const RECOMMENDED_ENGINE_IDS = Object.freeze(['codex-acp', 'dsh-acp'])

/** Built-in agents seeded on an empty database, in display order (src/core/db.mjs DEFAULT_BUILTINS). */
export const BUILTIN_ROLE_IDS = Object.freeze(['agent-chief', 'agent-builder', 'agent-reviewer', 'agent-assistant'])

/** The daily assistant starts on the lead's engine and keeps following it until someone changes it. */
export const FOLLOWER_AGENT_ID = 'agent-assistant'

const READY_RANK = Object.freeze({ available: 0, unknown: 1 })

const list = harnesses => (Array.isArray(harnesses) ? harnesses : [])
const matches = (h, ref) => Boolean(ref) && (h.id === ref || h.engine === ref)

/** Engines that can be picked now: on PATH and not blocked by a measured needs-auth / error state. */
export function usableHarnesses(harnesses) {
  return list(harnesses).filter(h => isHarnessInstalled(h) && isHarnessSelectable(h))
}

/**
 * Step 0 (engine check) from real diagnostics.
 *  - ready: at least one usable engine
 *  - blocked: installed engines that still need a login (or reported an error), with their login command
 *  - recommended: the README's two engines with the install / login commands from their manifests
 */
export function summarizeEngines(harnesses) {
  const all = list(harnesses)
  const installed = all.filter(isHarnessInstalled)
  const usable = usableHarnesses(all)
  const blocked = installed.filter(h => !usable.includes(h)).map(h => ({
    id: h.id, state: harnessState(h), login: String(h.status?.login || ''), reason: String(h.status?.reason || ''),
  }))
  const recommended = RECOMMENDED_ENGINE_IDS.map(id => all.find(h => h.id === id)).filter(Boolean).map(h => ({
    id: h.id,
    state: harnessState(h),
    installed: isHarnessInstalled(h),
    install: String(h.status?.install || ''),
    login: String(h.status?.login || ''),
    docs: String(h.status?.docs || ''),
  }))
  return { total: all.length, installed, usable, blocked, recommended, ready: usable.length > 0 }
}

/**
 * Engine the wizard preselects for the lead. Keeps the current engine while it is usable (the saved default must not
 * jump around as probes finish); otherwise the most ready usable engine, recommended engines first, then registry
 * order. '' when nothing is usable: the caller keeps the current value instead of inventing one.
 */
export function pickOnboardingHarness(harnesses, current = '') {
  const usable = usableHarnesses(harnesses)
  const keep = usable.find(h => matches(h, current))
  if (keep) return keep.id
  const order = h => [
    READY_RANK[harnessState(h)] ?? 9,
    RECOMMENDED_ENGINE_IDS.includes(h.id) ? RECOMMENDED_ENGINE_IDS.indexOf(h.id) : RECOMMENDED_ENGINE_IDS.length,
    usable.indexOf(h),
  ]
  const best = [...usable].sort((a, b) => {
    const x = order(a)
    const y = order(b)
    return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
  })[0]
  return best?.id || ''
}

function primaryOf(agent) {
  const configs = Array.isArray(agent?.modelConfigs) ? agent.modelConfigs : []
  return configs[0] || { id: 'cfg-primary', harness: agent?.harness || '', authMode: agent?.authMode || 'native' }
}

export function primaryHarness(agent) {
  return String(primaryOf(agent).harness || agent?.harness || '')
}

/**
 * modelConfigs for the lead after the wizard. quick-configure-chief keeps an existing primary config over flat
 * harness/model fields, so the wizard sends the whole list. A new engine starts with a clean primary (provider,
 * effort and endpoint belong to the previous engine); fallbacks are kept unchanged.
 */
export function retargetPrimary(agent, { harness, authMode, model } = {}) {
  const configs = Array.isArray(agent?.modelConfigs) && agent.modelConfigs.length ? agent.modelConfigs : [primaryOf(agent)]
  const [primary, ...rest] = configs
  const nextHarness = String(harness || primary.harness || '')
  const changed = nextHarness !== String(primary.harness || '')
  const next = changed
    ? { ...primary, harness: nextHarness, provider: '', effort: '', profile: '', baseUrl: '', customModel: false }
    : { ...primary }
  if (authMode !== undefined) next.authMode = String(authMode || 'native')
  if (model !== undefined) next.model = String(model || '').trim()
  return [next, ...rest]
}

/** True when the follower still runs on the lead's engine, i.e. nobody pointed it elsewhere yet. */
export function followsLead(agent, lead) {
  return Boolean(agent && lead) && agent.id === FOLLOWER_AGENT_ID && primaryHarness(agent) === primaryHarness(lead)
}

/** Built-in agents in display order with the engine each will use once the wizard finishes. */
export function previewRoles(agents, { leadId = '', harness = '' } = {}) {
  const all = list(agents)
  const lead = all.find(a => a.id === leadId) || all.find(a => a.role === 'chief') || null
  return BUILTIN_ROLE_IDS.map(id => all.find(a => a.id === id)).filter(Boolean).map(agent => {
    const isLead = lead && agent.id === lead.id
    const follows = !isLead && Boolean(harness) && followsLead(agent, lead)
    return { agent, harness: isLead || follows ? harness || primaryHarness(agent) : primaryHarness(agent), follows }
  })
}
