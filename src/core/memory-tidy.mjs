// A preview can outlive its HTTP request. Each kernel owns one turn and short-lived, single-use plans.
// Only the #130 maintenance record (not a timer or a local promise) can authorize another engine session.
import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { DEFAULT_MEMORY_TIDY_TIMEOUT_MS } from '../shared/limits.mjs'
import {
  buildTidyUpPrompt, containsSensitiveSecret, snapshotMemoriesForTidy, tidyText,
  TIDY_BODY_CHARS, TIDY_TITLE_CHARS, TIDY_UP_MAX_DELETE_RATIO,
} from './memory-ops.mjs'
import { compareRecall, RULE_VERSION, sourceRef, verifyTidyOutput } from './memory-tidy-evidence.mjs'
import { ownDomain, readable, sameDomain, scanMemories, scopeExists, tidyDomain } from './memory-tidy-scope.mjs'

export const PLAN_TTL_MS = 15 * 60_000
const newId = () => `tidy_${randomBytes(8).toString('hex')}`

function timeoutBudget(value = process.env.INFINITE_CODE_MEMORY_TIDY_TIMEOUT_MS) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_MEMORY_TIDY_TIMEOUT_MS
  return Math.min(2_147_483_647, Math.max(500, Math.floor(n)))
}

export function createMemoryTidy({
  db, runtime, workspaceDir, clock, stopTimeoutMs, log, emit, conflict, missing, readLastAssistantReply,
  maintenanceRecord, beginMaintenanceTurn, settleMaintenanceTurn, maintenanceStopView, holdTidyStop,
}) {
  let current = null
  const plans = new Map()
  const rollbacks = new Map()
  db.tidyStore.recover(clock(), Boolean(maintenanceRecord('tidy')))
  function prunePlans(max = 16) {
    for (const map of [plans, rollbacks]) {
      for (const [id, plan] of map) if (clock() >= plan.expiresAt) map.delete(id)
      while (map.size > max) map.delete(map.keys().next().value)
    }
  }

  function interrupt(job, reason) {
    if (job.reason) return
    job.reason = reason
    job.meta.timeline.push({ phase: 'stopping', at: clock() })
    job.interrupt.resolve(null)
  }

  // Never evict a live, queued or unconfirmed turn by age. If its owner vanished, wake the old waiter
  // through the same finally as cancellation before admitting a replacement.
  function reconcile() {
    const job = current
    if (!job || job.reason || !job.sid) return
    const sid = job.sid
    const rec = maintenanceRecord('tidy')
    const session = runtime.getSession?.(sid)
    const live = runtime.isRunning?.(sid) || session?.queue_length || runtime.pendingCancellation?.(sid)
    const expired = clock() - job.meta.startedAt >= job.meta.timeoutMs
    if (live && !rec) beginMaintenanceTurn('tidy', { sessionId: sid, engine: job.engine, via: 'runtime' })
    if (!live && (rec?.sessionId !== sid || (runtime.getSession && !session)
      || (session?.run_phase === 'idle' && session.queue_length === 0))) {
      interrupt(job, 'stale')
      return job.done
    }
    if (expired) interrupt(job, 'timeout')
  }

  function metadata(job) {
    const model = job.sid && runtime.getSessionModelState?.(job.sid)
    const actualModel = tidyText(model?.actualModelId)
    return {
      ...job.meta, model: actualModel || job.meta.model, actualModel: actualModel || null,
      modelEvidence: actualModel ? 'runtime_route' : 'unverified',
      stopEvidence: job.stopEvidence || (job.ended ? 'local_terminal' : job.sid ? 'unknown' : 'not_started'),
      effort: tidyText(model?.currentEffort) || job.meta.effort,
      elapsedMs: Math.max(0, clock() - job.meta.startedAt),
    }
  }

  function status({ history = false, domain, runId, batchId, outcome, limit, offset, access = { user: true }, exporting = false } = {}) {
    prunePlans()
    // A #535 poll has no domain. Never mix its live counts with a previous owner's plan.
    if (current && !domain && !runId && !batchId && !outcome && !exporting && readable(current.meta, access) && ownDomain(db, current.meta, access)) {
      domain = current.domain
    }
    const matches = item => (!domain || sameDomain(item, domain))
      && (!runId || item.runId === runId) && (!batchId || item.batchId === batchId)
      && (!outcome || item.outcome === outcome) && readable(item, access) && ownDomain(db, item, access)
    const runs = db.listMemoryTidyRuns({ domain, runId, batchId, outcome, access, exporting, limit: history || exporting ? limit : 1, offset })
    if (exporting) return { history: runs }
    const lastRun = runs[0] || null
    const planId = access.user && lastRun?.outcome === 'preview'
      ? [...plans].find(([, plan]) => plan.meta.runId === lastRun.runId)?.[0] || '' : ''
    const job = current && (!current.proposal || access.user) && matches(current.meta) ? current : null
    const phase = job?.sid && runtime.getSession?.(job.sid)?.run_phase
    const status = !job ? 'idle' : job.reason ? 'stopping' : phase === 'prompting' ? 'analyzing'
      : phase === 'initializing' || !runtime.getSession ? 'waiting_engine' : 'preparing'
    return {
      status, canCancel: Boolean(access.user && job && !job.reason), lastRun, planId,
      ...(lastRun && { scope: lastRun.scope, scopeId: lastRun.scopeId, counts: lastRun.counts, filters: lastRun.filters,
        separateScopes: lastRun.separateScopes, limit: lastRun.limit, truncated: lastRun.truncated }),
      ...(job ? metadata(job) : {
        runId: '', startedAt: 0, elapsedMs: 0, candidates: 0, agentName: '', agentId: '', harness: '', model: '', effort: '',
      }),
      // Only the administrator can confirm a stop, so only the administrator is asked to.
      held: access.user && !access.accountId ? maintenanceStopView().filter(item => item.kind === 'tidy') : [],
      ...(history ? { history: runs } : {}),
    }
  }

  function evidence({ runId, memoryId, index }, access, domain) {
    if (!runId || !memoryId) throw missing()
    const runs = db.listMemoryTidyRuns({ runId, domain, access, exporting: true })
    const run = runs.find(r => ['preview', 'applied', 'empty'].includes(r.outcome))
    if (!run || !scopeExists(db, run)) throw missing()
    const item = [...run.operations, ...run.skipped].find(op => (index === undefined || index === op.index)
      && op.evidence?.sources.some(s => s.id === memoryId))
    const ref = item?.evidence.sources.find(s => s.id === memoryId)
    const row = db.tidyRows(run, access.readScope).find(m => m.id === memoryId)
    if (!ref || !row?.sourceValid || !sameDomain(row, run) || containsSensitiveSecret(row.title + '\n' + row.content)) throw missing()
    const change = run.changes?.find(c => c.memoryId === memoryId && c.afterRevision === row.revision)
    let source = row
    if (change) {
      const entry = db.tidyStore.history(change.historyId)
      if (!entry?.prev || entry.redacted || !entry.undoable || !sameDomain(entry.prev, run)
        || !isDeepStrictEqual(entry.next, db.getMemory(memoryId))) throw missing()
      source = { ...entry.prev, revision: change.beforeRevision, sourceValid: true }
    }
    if (sourceRef(source).fingerprint !== ref.fingerprint) throw missing()
    return { id: memoryId, revision: ref.revision, title: source.title, content: source.content, range: ref.range }
  }

  function rollback({ batchId, rollbackPlanId, confirm = false }, access, domain) {
    prunePlans()
    const run = batchId && db.listMemoryTidyRuns({ batchId, domain, outcome: 'applied', access, exporting: true })[0]
    if (!run?.modified || run.scope === 'legacy') throw missing()
    if (typeof confirm !== 'boolean') throw conflict('请先预览撤销批次')
    const plan = confirm && rollbacks.get(rollbackPlanId)
    if (confirm) {
      if (!plan || plan.batchId !== batchId || plan.actor !== access.actor) throw conflict('撤销预览已过期或不存在，请重新预览')
      rollbacks.delete(rollbackPlanId)
    }
    const id = newId(), at = clock()
    const result = db.tidyStore.rollback(run, () => scopeExists(db, run) && readable(run, access), {
      runId: id, batchId: id, parentBatchId: batchId, initiator: access.actor, trigger: 'rollback',
      scope: run.scope, scopeId: run.scopeId, projectId: run.projectId, policyVersion: RULE_VERSION,
      startedAt: at, finishedAt: at, elapsedMs: 0, timeline: [{ phase: 'rollback', at }],
      confirmedBy: confirm ? access.actor : null, confirmedAt: confirm ? at : null, stopEvidence: 'not_started',
    }, plan)
    if (!result.ok) return result
    if (!confirm) {
      const rollbackPlanId = newId()
      rollbacks.set(rollbackPlanId, { batchId, actor: access.actor, versions: structuredClone(result.versions), expiresAt: clock() + PLAN_TTL_MS })
      return { ...result, batchId, rollbackPlanId }
    }
    emit('core.memory.tidied', { projectId: run.projectId, restoredCount: result.changes.length, revision: db.getMemoryRevision() })
    return result
  }

  async function cancel({ runId } = {}, access = { user: true }) {
    const job = current
    if (!job || (runId ? runId !== job.meta.runId : !ownDomain(db, job.meta, access))) return { ...status({ access }), cancelled: false }
    const stale = reconcile()
    if (stale) { await stale; return { ...status({ access }), cancelled: false } }
    interrupt(job, 'cancelled')
    const result = await job.done
    return { ...status({ domain: job.domain, access }), cancelled: result.outcome === 'cancelled', result }
  }

  // One shared deadline for BOTH calls. A non-ACP adapter may never answer either. In that case
  // persist the hold before interrupting the local waiter. This never acknowledges an engine stop.
  async function stop(job) {
    const sid = job.sid
    if (!maintenanceRecord('tidy')) beginMaintenanceTurn('tidy', { sessionId: sid, engine: job.engine, via: 'runtime' })
    let timer
    try {
      const stopped = await Promise.race([
        (async () => {
          const receipt = await runtime.stop?.(sid)
          if (receipt?.rejected) return false
          const settled = await runtime.waitForStop?.(sid)
          if (settled == null) await job.turn
          return settled ?? job.ended
        })().catch(() => false),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), stopTimeoutMs) }),
      ])
      if (runtime.pendingCancellation?.(sid)) {
        job.stopEvidence = 'unconfirmed'
        runtime.interruptTidy?.(sid)
        return
      }
      if ((!stopped && !job.ended) || runtime.isRunning?.(sid)) {
        job.stopEvidence = 'unconfirmed'
        holdTidyStop(sid)
        runtime.interruptTidy?.(sid)
      } else job.stopEvidence = 'runtime_settled'
    } finally {
      clearTimeout(timer)
    }
  }

  function apply(plan, planId = '', access) {
    const { accepted, skipped, maxDelete, meta, comparison } = plan
    let before
    const res = db.applyTidyUpOps(accepted, {
      actor: planId ? 'user' : meta.agentId || 'chief',
      source: planId ? 'tidy-memories-confirm' : 'tidy-memories',
      tidyRun: { ...meta, dryRun: false, finishedAt: clock(), ok: true, skipped, skippedCount: skipped.length, comparison, maxDelete,
        timeline: [...meta.timeline, { phase: 'applied', at: clock() }],
        confirmedBy: planId ? access.actor : null, confirmedAt: planId ? clock() : null },
      verify: planId ? () => {
        const { domain } = plan
        const live = scanMemories(db, domain, access)
        if (!scopeExists(db, domain) || !readable(domain, access) || live.snapshot !== plan.snapshot) {
          throw conflict('记忆、范围或保护依据已更改，整批未应用，请重新预览')
        }
        plan.proposal?.verify()
        before = live.active
      } : null,
      verifyResult: planId ? () => {
        const after = scanMemories(db, plan.domain, access).active
        const result = compareRecall(before, accepted, after)
        if (result.verdict === 'regression') throw conflict('复查发现召回或关键约束损失，整批未应用，请重新预览')
        plan.proposal?.applied(result)
        return result
      } : null,
    })
    emit('core.memory.tidied', { projectId: meta.projectId, archivedCount: res.archivedCount, revision: res.revision })
    return {
      ...res.record, ...res, accepted, skipped, maxDelete, planId,
      message: plan.proposal ? '已应用选中的记忆提案' : res.archivedCount > 0 ? `已归档 ${res.archivedCount} 条重复或过时的记忆，可在历史记录中撤销。` : '记忆已更改，未归档。请重新预览。',
    }
  }

  function confirm(input, planId, access) {
    prunePlans()
    const plan = plans.get(planId)
    if (!plan) throw conflict('整理预览已过期或不存在，请重新扫描预览')
    const domain = tidyDomain(input, conflict)
    if (plan.meta.initiator !== access.actor || !sameDomain(plan.meta, domain)) {
      const differentProject = plan.meta.scope === 'project' && domain.scope === 'project' && plan.meta.scopeId !== domain.scopeId
      throw conflict(differentProject
        ? '整理预览与当前项目不匹配，请重新扫描预览'
        : '整理预览与当前范围不匹配，请重新扫描预览')
    }
    if (current) throw conflict('正在整理记忆，请稍后确认')
    let accepted = plan.accepted
    if (input.indices !== undefined) {
      const indices = new Set(Array.isArray(input.indices) ? input.indices : [])
      accepted = accepted.filter(op => indices.has(op.index))
      if (!accepted.length || accepted.length !== indices.size || indices.size !== input.indices.length) {
        throw conflict('请选择完整建议，合并组不可拆分')
      }
    }
    plans.delete(planId)
    const skipped = [...plan.skipped, ...plan.accepted.filter(item => !accepted.includes(item))
      .map(({ index, evidence }) => ({ index, evidence, reason: 'not_selected' }))]
    try {
      return apply({ ...plan, accepted, skipped }, planId, access)
    } catch (err) {
      const rejection = err.status === 409 ? 'snapshot_changed' : 'commit_failed'
      const refused = [...skipped, ...accepted.map(({ index, evidence }) => ({ index, evidence, reason: rejection }))]
      db.recordMemoryTidyRun({ ...plan.meta, ok: false, modified: false, archivedCount: 0,
        outcome: err.status === 409 ? 'rejected' : 'failed', finishedAt: clock(), confirmedBy: access.actor, confirmedAt: clock(),
        timeline: [...plan.meta.timeline, { phase: err.status === 409 ? 'rejected' : 'failed', at: clock() }],
        rejection, skipped: refused, skippedCount: refused.length, operations: [] })
      throw err
    }
  }

  function finish(job, outcome, message, check = {}) {
    const { accepted = [], skipped = [], maxDelete = 0 } = check
    const stopUnconfirmed = Boolean(job.sid && (runtime.pendingCancellation?.(job.sid) || maintenanceRecord('tidy')?.requiresConfirmation))
    if (job.proposal) return job.proposal.settle({ ...metadata(job), stopUnconfirmed }, outcome, check)
    const error = ['failed', 'invalid', 'timeout', 'stale'].includes(outcome) ? message : ''
    if (stopUnconfirmed) message += `；引擎未确认停止，已保留整理会话 ${job.sid}，确认前不会再发起整理（${job.access?.accountId ? '请管理员在' : ''}记忆页「确认已停止」）`
    job.meta.timeline.push({ phase: outcome, at: clock() })
    const meta = { ...metadata(job), finishedAt: clock(), skippedCount: skipped.length }
    const ok = outcome === 'preview' || outcome === 'empty'
    const record = db.recordMemoryTidyRun({
      ...meta, ok, outcome, error, modified: false, archivedCount: 0, stopUnconfirmed, message,
      skipped, comparison: check.comparison, maxDelete,
      operations: accepted.map(({ op, id, title, keepId, keepTitle, archiveIds, archiveTitles, reason, why, index, evidence }) =>
        ({ op, id, title, keepId, keepTitle, archiveIds, archiveTitles, reason, why, index, evidence })),
    })
    let planId = ''
    if (outcome === 'preview') {
      prunePlans(15)
      planId = newId()
      plans.set(planId, structuredClone({ meta, accepted, skipped, maxDelete, comparison: check.comparison,
        snapshot: job.scan.snapshot, domain: job.domain, expiresAt: clock() + PLAN_TTL_MS }))
    }
    return { ...record, planId, maxDelete, accepted, skipped, applied: [], drifted: [] }
  }

  async function execute(job, rows, modelConfig, agent, requireWhy) {
    const { meta } = job
    let timer
    try {
      if (!job.proposal && rows.length < 2) return finish(job, 'empty', '可整理的记忆不足 2 条')
      const snapshots = snapshotMemoriesForTidy(rows)
      job.sid = runtime.createSession({
        title: job.proposal ? 'Memory proposals' : 'Tidy-up memories (subtractive)',
        agent: job.engine, cwd: workspaceDir, modelConfig, role: job.proposal ? 'memory-proposal' : 'tidy', ...agent,
      }).id
      beginMaintenanceTurn('tidy', { sessionId: job.sid, engine: job.engine, via: 'runtime' })
      meta.timeline.push({ phase: 'waiting_engine', at: clock() })
      const prompt = job.proposal?.prompt ?? buildTidyUpPrompt(snapshots)
      const timeoutMs = meta.timeoutMs - (job.proposal ? Math.max(0, clock() - meta.startedAt) : 0)
      if (timeoutMs <= 0) return finish(job, 'timeout')
      timer = setTimeout(() => interrupt(job, 'timeout'), timeoutMs)
      const options = { memoryIncluded: true, modelConfig, wait: true, timeoutMs }
      const turn = job.proposal ? runtime.runProposal(job.sid, prompt, options) : runtime.run(job.sid, prompt, options)
      job.turn = Promise.resolve(turn).then(result => { job.ended = true; return result })
      const run = await Promise.race([job.turn, job.interrupt.promise])
      if (job.reason === 'stale') return finish(job, 'stale', '已释放失效的整理任务，未修改任何记忆')
      if (job.reason) {
        await stop(job)
        const reason = job.reason === 'timeout' ? `记忆整理超时（${Math.round(meta.timeoutMs / 1000)}s）` : '已终止整理'
        return finish(job, job.reason, `${reason}，未修改任何记忆`)
      }
      if (run?.status !== 'completed') {
        return finish(job, 'failed', `记忆整理未完成（${tidyText(run?.error || run?.status) || '未知状态'}），未修改任何记忆`)
      }
      meta.timeline.push({ phase: 'validating', at: clock() })
      if (job.proposal) return finish(job, 'completed', '', { reply: run.reply, toolCalls: run.toolCalls, usage: run.usage })
      const live = scanMemories(db, job.domain, job.access)
      const check = verifyTidyOutput(readLastAssistantReply(job.sid), snapshots, rows, live, { requireWhy, legacy: meta.scope === 'legacy' })
      if (meta.scope !== 'legacy' && (job.scan.snapshot !== live.snapshot || !scopeExists(db, job.domain))) {
        for (const { index, evidence } of check.accepted) check.skipped.push({ index, evidence, reason: 'snapshot_changed' })
        check.accepted = []
        check.deleteCount = 0
      }
      if (!check.parsed) return finish(job, 'invalid', '无法读取整理结果，记忆未修改。请重试。', check)
      if (!check.accepted.length) return finish(job, 'empty', '没有需要归档的记忆', check)
      if (check.comparison?.verdict === 'manual_review') {
        return finish(job, 'preview', '固定问题未命中，请人工核实建议，尚未修改记忆', check)
      }
      if (meta.dryRun) return finish(job, 'preview', `预览完成：建议归档 ${check.deleteCount} 条记忆`, check)
      return apply({ ...check, meta: metadata(job) })
    } catch (err) {
      if (job.sid && runtime.isRunning?.(job.sid) && !job.reason) {
        interrupt(job, 'failed')
        await stop(job)
      }
      return finish(job, 'failed', `记忆整理未完成（${tidyText(err?.message || err)}），未修改任何记忆`)
    } finally {
      clearTimeout(timer)
      if (current === job) current = null
      if (job.sid && maintenanceRecord('tidy')?.sessionId === job.sid) settleMaintenanceTurn('tidy', job.sid)
      else if (job.sid && !runtime.pendingCancellation?.(job.sid) && !runtime.isRunning?.(job.sid)) {
        try { runtime.remove?.(job.sid) } catch { log?.warn?.('[core] tidy session remove failed') }
      }
    }
  }

  function start({ scan, domain, access, chief, config, engine, agent, dryRun, timeoutMs, background, requireWhy }) {
    const { rows, coverage } = scan
    const runId = newId()
    const timeout = timeoutBudget(timeoutMs)
    const job = {
      engine, domain, access, scan, interrupt: Promise.withResolvers(),
      meta: {
        runId, batchId: runId, startedAt: clock(), timeoutMs: timeout, ...domain, ...coverage, initiator: access.actor,
        budget: { limit: coverage.limit, timeoutMs: timeout, stopTimeoutMs, titleChars: TIDY_TITLE_CHARS,
          bodyChars: TIDY_BODY_CHARS, maxDeleteRatio: TIDY_UP_MAX_DELETE_RATIO },
        actualModel: null, modelEvidence: 'unverified',
        policyVersion: RULE_VERSION, templateVersion: 'tidy-prompt-v2', engine, requestedModel: tidyText(config.model),
        trigger: dryRun ? 'manual_preview' : 'legacy_direct', timeline: [{ phase: 'snapshot', at: clock() }],
        candidates: rows.length, dryRun: Boolean(dryRun), agentName: tidyText(chief?.name), agentId: chief?.id || '',
        harness: config.harness, model: tidyText(config.model), effort: tidyText(config.effort),
      },
    }
    db.recordMemoryTidyRun({ ...job.meta, outcome: 'running' })
    current = job
    job.done = execute(job, rows, { ...config, disableMcp: true }, agent, requireWhy)
    if (!background || !dryRun || !current) return job.done
    job.done.catch(() => log?.warn?.('[core] tidy preview failed to settle'))
    return { ok: true, inProgress: true, ...status({ domain, access }) }
  }

  // Same single turn, cancellation barrier and teardown. Never put an idle run in the manual plan cache.
  function startProposal(meta, config, proposal) {
    if (current || maintenanceRecord('tidy')) throw conflict('正在整理记忆')
    const domain = { scope: 'project', scopeId: meta.projectId, projectId: meta.projectId }
    const job = { engine: meta.engine, domain, meta, proposal, interrupt: Promise.withResolvers() }
    current = job
    job.done = execute(job, [], { ...config, sandbox: 'read-only', disableMcp: true }, { agentId: meta.agentId })
    return job.done
  }

  return { start, status, cancel, confirm, reconcile, rollback, evidence, running: () => Boolean(current),
    startProposal, applyProposal: apply }
}
