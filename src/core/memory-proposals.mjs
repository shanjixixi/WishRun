import { randomBytes } from 'node:crypto'
import { PLAN_TTL_MS } from './memory-tidy.mjs'
import { createProposalStore } from './memory-proposal-store.mjs'
import { captureSources, changesSince, digest, projectDomain } from './memory-proposal-sources.mjs'
import { compareSelection, decodeProposal, prepareBatch, PROPOSAL_RULE, summaryOf, verifyBatch } from './memory-proposal-check.mjs'
import { tidyText } from './memory-ops.mjs'

const idleMs = 60_000
const limits = Object.freeze({ calls: 1, batches: 1, items: 12, inputChars: 12_000, timeoutMs: 90_000 })
const newId = () => 'proposal_' + randomBytes(12).toString('hex')
const error = (status, message) => Object.assign(new Error(message), { status })
const stale = () => error(409, '来源、保护状态或提案已变化，请重新核实')
const trace = (meta, phase, at) => ({ ...meta, outcome: phase, finishedAt: at, timeline: [...meta.timeline, { phase, at }] })

export function createMemoryProposals({ db, clock, tidy, busy, held, route, stopping, activity }) {
  const store = createProposalStore(db, clock)
  const plans = new Map()
  let quietSince = null
  let lastActivity
  store.recover(held)

  function valid(run) {
    return run.policyVersion === PROPOSAL_RULE && store.subscribed(run.projectId)
      && store.progress(run.projectId).epoch === run.epoch && db.getSettings().memoryEnabled
  }

  // Rebuild the very same numbered input on every read and in the confirmation transaction.
  // A stamp covers the complete row, provenance and due flag, even for non-memory evidence.
  function recheck(run, choices, confirming = false) {
    if (!valid(run)) throw stale()
    const scan = captureSources(db, run.projectId, clock())
    const batch = prepareBatch(scan, run.delta)
    if (batch.signature !== run.signature || (!confirming && scan.snapshot !== run.snapshot)
      || run.delta.some(c => c.event === 'withdrawn' ? scan.sources.has(c.key) : scan.sources.get(c.key)?.stamp !== c.stamp)) {
      throw stale()
    }
    const checked = verifyBatch(scan, batch, choices, run.runId, clock())
    if (confirming && digest(summaryOf(checked).operations) !== digest(run.operations)) throw stale()
    return { scan, checked }
  }

  function settle(meta, batch, outcome, { reply = '[]', toolCalls, usage } = {}) {
    const { startedAt, timeoutMs } = meta
    const complete = (result, fields = {}) => store.finish(trace({ ...meta, ...fields }, result, clock()))
    if (Number.isFinite(usage?.inputTokens) && Number.isFinite(usage?.outputTokens)) {
      meta.usage = { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, isEstimated: Boolean(usage.isEstimated) }
    }
    if (outcome !== 'completed') return complete(outcome)
    if (stopping() || meta.stopUnconfirmed || !valid(meta)) return complete('cancelled')
    if (toolCalls) return complete('invalid', { rejection: 'tool_call' })
    const choices = decodeProposal(reply, batch)
    if (!choices) return complete('invalid', { rejection: 'invalid_response' })
    let checked
    try {
      checked = recheck(meta, choices).checked
    } catch (err) {
      if (err.status === 409) return complete('rejected', { rejection: 'source_expired' })
      throw err
    }
    if (clock() - startedAt >= timeoutMs) return complete('timeout')
    const result = checked.accepted.length ? 'pending' : checked.skipped.length ? 'rejected' : 'empty'
    return complete(result, { choices, ...summaryOf(checked) })
  }

  async function tick() {
    if (stopping()) return
    const subscriptions = store.enabled()
    if (!subscriptions.length || !db.getSettings().memoryEnabled || tidy.running() || held() || busy()) {
      quietSince = null
      return
    }
    const at = clock()
    // Catch even short user turns that started and ended between scheduler polls.
    const sequence = activity()
    if (quietSince === null || sequence !== lastActivity) quietSince = at
    lastActivity = sequence
    if (at - quietSince < idleMs) return
    const project = subscriptions.find(({ id }) => store.subscribed(id) && store.progress(id).nextAt <= at)
    if (!project) return
    quietSince = null
    const projectId = project.id
    const state = store.progress(projectId)
    const scan = captureSources(db, projectId, at)
    const { changes, waiting, revision } = changesSince(scan, new Map(state.seen), state.pending)
    const delta = changes.slice(0, limits.items)
    let batch = prepareBatch(scan, delta)
    // Count the actual encoded prompt. Keep whole sources, and defer the tail, never a substring.
    while (batch.prompt.length > limits.inputChars && delta.length > 1) {
      delta.pop()
      batch = prepareBatch(scan, delta)
    }
    const runId = newId()
    const run = {
      ...projectDomain(projectId), runId, batchId: runId, startedAt: at, outcome: 'running', epoch: state.epoch,
      initiator: 'user', trigger: 'idle_proposal', shadow: true, dryRun: true, modified: false,
      timeoutMs: limits.timeoutMs, budget: limits, calls: 0, batches: 0, inputChars: batch.prompt.length, usage: null,
      policyVersion: PROPOSAL_RULE, templateVersion: 'idle-v1', timeline: [{ phase: 'snapshot', at }],
      excluded: scan.excluded, revision, delta, snapshot: scan.snapshot, signature: batch.signature,
      candidates: delta.length, deferred: changes.length - delta.length,
    }
    const finish = outcome => store.finish(trace(run, outcome, clock()))
    store.start(run, [...changes, ...waiting])
    try {
      if (!changes.length) return finish('unchanged')
      if (clock() - at >= limits.timeoutMs) return finish('timeout')
      if (batch.prompt.length > limits.inputChars) return finish('budget_exhausted')
      run.batches = 1
      if (!batch.prompt) return settle(run, batch, 'completed')
      const target = route()
      if (target.skip) return finish(target.skip)
      const { engine, config, chief, reason } = target
      Object.assign(run, { engine, agentId: chief.id, agentName: tidyText(chief.name), harness: config.harness,
        requestedModel: tidyText(config.model), model: tidyText(config.model), routeReason: reason, calls: 1 })
      store.save(run)
      return await tidy.startProposal(run, config, { prompt: batch.prompt,
        settle: (meta, result, check) => settle(meta, batch, result, check) })
    } catch {
      return finish('failed')
    }
  }

  function status(id, args) {
    const { epoch, pending, lastSuccessRevision, nextAt } = store.progress(id)
    const enabled = store.subscribed(id)
    let live
    const history = store.page(id, args).map(run => {
      const { choices, signature, snapshot, confirmation, ...view } = run
      if (run.outcome === 'pending' && (!enabled || run.epoch !== epoch || !db.getSettings().memoryEnabled)) view.outcome = 'disabled'
      if (run.outcome === 'accepted') view.changes = db.listMemoryTidyRuns({ batchId: run.batchId, outcome: 'applied', exporting: true })[0]?.changes
      // Once confirmed, only flag dependent extractions for human review. Never mutate active memories here.
      if (['pending', 'accepted'].includes(view.outcome)) {
        const deps = run.operations.filter(op => view.outcome === 'pending'
          || (op.op === 'add' && view.changes?.some(c => c.memoryId === op.id && !c.compensationBatchId)))
        const expired = deps.flatMap(op => op.evidence.sources.filter(ref => {
          live ??= captureSources(db, id, clock())
          const current = live.sources.get((ref.kind || 'memory') + ':' + ref.id)
          return current?.evidence.fingerprint !== ref.fingerprint
        }).map(ref => ({ index: op.index, id: ref.id, revision: ref.revision })))
        if (expired.length) {
          view.expiredSources = expired
          if (view.outcome === 'pending') Object.assign(view, { outcome: 'rejected', rejection: 'source_expired' })
        }
      }
      return view
    })
    return { enabled, idleMs, limits, lastSuccessRevision, pending, nextAt, history,
      missingUsage: history.filter(run => run.calls && !run.usage).map(run => run.runId) }
  }

  async function configure(project, enabled) {
    if (typeof enabled !== 'boolean') throw error(400, '请明确选择开启或关闭')
    store.configure(project, enabled)
    quietSince = null
    if (!enabled) {
      const running = store.page(project.id, { limit: 1 })[0]
      if (running?.outcome === 'running') await tidy.cancel({ runId: running.runId })
    }
    return status(project.id, {})
  }

  function review(id, { runId, action, indices, planId, reason }, access) {
    const run = runId && store.read(id, runId)
    if (!run || run.projectId !== id) throw error(404, '提案不存在')
    if (action === 'accept' && run.outcome === 'accepted' && run.confirmation === digest(planId || '')) return run.decision
    if (action === 'reject' && run.outcome === 'declined') return run.decision
    if (run.outcome !== 'pending' || !valid(run)) throw stale()
    const at = clock()
    for (const [key, plan] of plans) if (plan.expiresAt <= at) plans.delete(key)
    if (action === 'reject') {
      if (!['keep', 'insufficient_evidence', 'incorrect', undefined].includes(reason)) throw error(400, '未知的驳回理由')
      const decision = { action, actor: access.actor, at, reason: reason || 'keep', runId }
      store.decide({ ...run, outcome: 'declined', decision })
      return decision
    }
    if (!['preview', 'accept'].includes(action)) throw error(400, '请选择预览、接受或拒绝')
    const plan = plans.get(planId)
    if (action === 'accept' && (!plan || plan.actor !== access.actor || plan.runId !== runId || indices !== undefined
      || plan.projectId !== id || plan.operations !== digest(run.operations))) throw stale()
    if (tidy.running() || held()) throw error(409, '正在整理或尚未确认停止')
    let fresh
    try {
      fresh = recheck(run, run.choices, true)
    } catch (err) {
      if (err.status === 409) store.decide({ ...run, outcome: 'rejected', rejection: 'source_expired', rejectedAt: at })
      throw err
    }
    const { scan, checked } = fresh
    const selected = action === 'preview' ? indices ?? checked.accepted.map(op => op.index) : plan.indices
    if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length
      || selected.some(i => !Number.isInteger(i) || !checked.accepted[i])) throw error(400, '请选择完整提案')
    const accepted = checked.accepted.filter(op => selected.includes(op.index))
    const comparison = selected.length === checked.accepted.length ? checked.comparison : compareSelection(scan.active, accepted, at)
    if (comparison.verdict === 'regression') {
      store.save({ ...run, lastRefusal: { at, indices: selected, reason: 'recall_regression' } })
      throw error(409, '选中项会减少召回或丢失约束，请重新核实')
    }
    if (action === 'preview') {
      const sources = accepted.flatMap(op => op.evidence.sources.map(ref => {
        const original = scan.sources.get((ref.kind || 'memory') + ':' + ref.id)
        return { ...ref, title: original.row.title, content: original.row.content }
      }))
      const key = newId()
      if (plans.size >= 16) plans.delete(plans.keys().next().value)
      plans.set(key, { runId, projectId: id, operations: digest(run.operations), actor: access.actor,
        indices: [...selected], snapshot: scan.snapshot, expiresAt: at + PLAN_TTL_MS })
      return { runId, planId: key, sources, operations: run.operations.filter(op => selected.includes(op.index)), comparison }
    }
    plans.delete(planId)
    const decision = { runId, batchId: run.batchId, actor: access.actor, action, at, indices: selected }
    const skipped = checked.accepted.filter(op => !selected.includes(op.index)).map(({ index, evidence }) => ({ index, evidence, reason: 'not_selected' }))
    const meta = { ...projectDomain(id), trigger: 'idle_proposal', initiator: access.actor, policyVersion: run.policyVersion,
      startedAt: run.startedAt, runId, batchId: run.batchId, timeline: run.timeline, agentId: run.agentId }
    const proposal = {
      verify() {
        const current = store.read(id, runId)
        if (current?.outcome !== 'pending' || digest(current.operations) !== plan.operations) throw stale()
        recheck(current, current.choices, true)
      },
      applied: appliedComparison => store.decide({ ...run, outcome: 'accepted', modified: true, decision,
        confirmation: digest(planId), appliedComparison }),
    }
    try {
      tidy.applyProposal({ meta, accepted, skipped, comparison, maxDelete: checked.maxDelete,
        domain: projectDomain(id), snapshot: plan.snapshot, proposal }, planId, access)
    } catch (err) {
      if (store.read(id, runId)?.outcome === 'pending') {
        const reason = err.status === 409 ? 'snapshot_changed' : 'commit_failed'
        store.save({ ...run, lastRefusal: { at, indices: selected, reason } })
      }
      throw err
    }
    return decision
  }

  return { tick, configure, status, review }
}
