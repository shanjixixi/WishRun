// Local subscriptions and shadow runs live outside memories, FTS and the manual plan cache.
// One key per run, so polling a page never deserializes the whole project history.
import { digest, scopeRevision } from './memory-proposal-sources.mjs'

const subscriptions = 'memory-proposals.enabled'
const active = 'memory-proposals.running'
const sourceKeys = items => new Set(items.flatMap(item =>
  (item.evidence?.sources || []).map(ref => (ref.kind || 'memory') + ':' + ref.id)))

function acknowledge(state, items) {
  const seen = new Map(state.seen)
  for (const { key, event, stamp } of items) {
    if (event === 'withdrawn') seen.delete(key)
    else seen.set(key, stamp)
  }
  state.seen = [...seen]
  // A newer batch can finish while an older draft is awaiting review.
  if (!state.pending.length) state.lastSuccessRevision = scopeRevision(seen)
}

function reserveDraft(run, attempted, pending) {
  // An invalid model operation may have no trustworthy reference. In that case only
  // reserve proven targets, leaving every unattributed source available for retry.
  if (run.skipped.every(item => item.evidence?.sources?.length)) {
    const skipped = sourceKeys(run.skipped)
    for (const item of attempted) if (!skipped.has(item.key)) item.awaiting = run.runId
  }
  const proposed = sourceKeys(run.operations)
  for (const item of pending) {
    if (!item.awaiting && proposed.has(item.key)) item.awaiting = run.runId
  }
}

export function createProposalStore(db, clock) {
  // Project IDs can be supplied on import. Do not revive the former owner's cursor or decisions.
  const prefix = id => 'memory-proposals.' + digest([id, db.getProject(id)?.createdAt]) + '.'
  const stateKey = id => prefix(id) + 'progress'
  const key = run => prefix(run.projectId) + 'run.' + run.runId
  const atomic = fn => db.withTransaction('memory_proposal', fn)
  const enabled = () => db.getKv(subscriptions, [])
  const subscribed = id => enabled().some(s => s.id === id && s.createdAt === db.getProject(id)?.createdAt)
  const progress = id => db.getKv(stateKey(id), { epoch: 0, seen: [], pending: [], lastSuccessRevision: '', nextAt: 0 })
  const read = (projectId, runId) => db.getKv(key({ projectId, runId }))
  const save = run => db.setKv(key(run), run)
  function configure(project, enable) {
    return atomic(() => {
      const id = project.id
      if (subscribed(id) === enable) return
      const list = enabled().filter(s => s.id !== id)
      if (enable) list.push({ id, createdAt: project.createdAt })
      db.setKv(subscriptions, list)
      const state = progress(id)
      for (const item of state.pending) delete item.awaiting
      db.setKv(stateKey(id), { ...state, epoch: state.epoch + 1, nextAt: 0 })
    })
  }

  function start(run, pending) {
    atomic(() => {
      const state = progress(run.projectId)
      db.setKv(stateKey(run.projectId), { ...state, pending })
      db.setKv(active, { projectId: run.projectId, runId: run.runId })
      save(run)
    })
  }

  function finish(run) {
    return atomic(() => {
      const current = read(run.projectId, run.runId)
      if (!current || current.outcome !== 'running') return current
      const state = progress(run.projectId)
      const success = run.outcome === 'empty' || run.outcome === 'unchanged'
      if (state.epoch === run.epoch) {
        if (success) {
          state.pending.splice(0, run.delta.length)
          acknowledge(state, run.delta)
        } else if (run.outcome === 'pending' || run.outcome === 'rejected') {
          // Rotate retries behind untouched work. Reserve the draft without consuming its
          // stamps, including any extra members of an indivisible group outside the delta.
          const attempted = state.pending.splice(0, run.delta.length)
          state.pending.push(...attempted)
          if (run.outcome === 'pending') reserveDraft(run, attempted, state.pending)
        }
      }
      run.pendingCount = state.pending.length
      state.nextAt = clock() + (success && !state.pending.length ? 7 : 1) * 86_400_000
      db.setKv(stateKey(run.projectId), state)
      db.deleteKv(active)
      return save(run)
    })
  }

  // Persist the human decision and its source receipts together. A failed apply rolls
  // back this savepoint with the memory transaction. Never consume another run's work.
  function decide(run) {
    return atomic(() => {
      const state = progress(run.projectId)
      const unselected = run.outcome === 'accepted'
        ? sourceKeys(run.operations.filter(op => !run.decision.indices.includes(op.index))) : new Set()
      const done = []
      state.pending = state.pending.filter(item => {
        if (item.awaiting !== run.runId) return true
        delete item.awaiting
        if (!['accepted', 'declined'].includes(run.outcome) || unselected.has(item.key)) return true
        done.push(item)
        return false
      })
      if (done.length) acknowledge(state, done)
      db.setKv(stateKey(run.projectId), state)
      return save(run)
    })
  }

  function recover(held) {
    const ref = db.getKv(active)
    if (!ref) return
    const run = read(ref.projectId, ref.runId)
    if (!run) {
      held(true)
      db.deleteKv(active)
      return
    }
    if (run?.outcome === 'running') {
      const at = clock()
      finish({ ...run, outcome: 'stale', finishedAt: at, stopEvidence: held(true) ? 'unconfirmed' : 'restart_unknown',
        timeline: [...run.timeline, { phase: 'stale', at }] })
    }
  }

  function page(id, { limit, offset, runId }) {
    if (runId) return [read(id, runId)].filter(Boolean)
    return db.db.prepare('SELECT value_json FROM kv_state WHERE key GLOB ? ORDER BY rowid DESC LIMIT ? OFFSET ?')
      .all(prefix(id) + 'run.*', Math.min(100, Math.max(1, Math.trunc(Number(limit)) || 20)), Math.max(0, Math.trunc(Number(offset)) || 0))
      .map(r => JSON.parse(r.value_json))
  }
  return { enabled, subscribed, configure, progress, start, finish, recover, read, save, decide, page }
}
