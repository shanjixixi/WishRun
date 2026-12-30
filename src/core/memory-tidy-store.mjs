import { isDeepStrictEqual } from 'node:util'
import { onlyAccount } from './accounts.mjs'
import { tidyText } from './memory-ops.mjs'
import { readable, sameDomain } from './memory-tidy-scope.mjs'
import { sourceRef } from './memory-tidy-evidence.mjs'

export const TIDY_TABLES = ['memory_tidy_runs', 'memory_tidy_suggestions', 'memory_tidy_changes']

// No memory payloads, quotes, prompts, plan IDs, or error text from engines. Only memory_history
// owns reversible content. Its normal pruning and redaction rules always win over this index.
export function createTidyStore(sql, { atomic, getKv, setKv, getMemory, mapHistory, restore }) {
  sql.exec(`
    CREATE TABLE IF NOT EXISTS memory_tidy_runs (
      seq INTEGER PRIMARY KEY, run_id TEXT NOT NULL, batch_id TEXT NOT NULL, parent_batch_id TEXT NOT NULL,
      scope TEXT NOT NULL, scope_id TEXT NOT NULL, outcome TEXT NOT NULL, meta_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tidy_scope ON memory_tidy_runs(scope,scope_id,seq);
    CREATE INDEX IF NOT EXISTS idx_tidy_batch ON memory_tidy_runs(batch_id);
    CREATE INDEX IF NOT EXISTS idx_tidy_parent ON memory_tidy_runs(parent_batch_id);
    CREATE INDEX IF NOT EXISTS idx_tidy_run ON memory_tidy_runs(run_id);
    CREATE TABLE IF NOT EXISTS memory_tidy_suggestions (
      run_seq INTEGER NOT NULL, ordinal INTEGER NOT NULL, decision TEXT NOT NULL, detail_json TEXT NOT NULL,
      PRIMARY KEY(run_seq,ordinal)
    );
    CREATE TABLE IF NOT EXISTS memory_tidy_changes (
      batch_id TEXT NOT NULL, history_id TEXT PRIMARY KEY, memory_id TEXT NOT NULL,
      before_revision INTEGER NOT NULL, after_revision INTEGER NOT NULL,
      actor TEXT NOT NULL, changed_at INTEGER NOT NULL, compensation_batch_id TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_tidy_changes ON memory_tidy_changes(batch_id,after_revision);
    CREATE TEMP TRIGGER IF NOT EXISTS forget_tidy_explanation AFTER DELETE ON memories
    BEGIN
      UPDATE kv_state SET value_json=(
        SELECT json_group_array(json(CASE WHEN EXISTS (
          SELECT 1 FROM json_each(receipt.value,'$.sourceIds') WHERE value=OLD.id
        ) THEN json_remove(receipt.value,'$.why') ELSE receipt.value END))
        FROM json_each(value_json) AS receipt
      ) WHERE key='memory_tidy_runs' AND instr(value_json,OLD.id)>0;
    END;
  `)

  const changes = batchId => sql.prepare(`SELECT batch_id AS batchId, history_id AS historyId, memory_id AS memoryId,
    before_revision AS beforeRevision, after_revision AS afterRevision, actor, changed_at AS changedAt,
    compensation_batch_id AS compensationBatchId FROM memory_tidy_changes WHERE batch_id=? ORDER BY after_revision`).all(batchId)
  const history = id => mapHistory(sql.prepare('SELECT * FROM memory_history WHERE id=?').get(id))
  const latest = id => sql.prepare('SELECT max(revision) AS rev FROM memory_history WHERE memory_id=?').get(id).rev
  function link(batchId, entry, beforeRevision) {
    sql.prepare(`INSERT INTO memory_tidy_changes
      (batch_id,history_id,memory_id,before_revision,after_revision,actor,changed_at) VALUES (?,?,?,?,?,?,?)`)
      .run(batchId, entry.id, entry.memoryId, beforeRevision, entry.revision, entry.actor, entry.createdAt)
  }

  function record(run) {
    return atomic(() => {
      const { operations = [], skipped = [], ...meta } = run
      if (run.outcome === 'failed') meta.error = meta.message = '记忆整理失败，未修改任何记忆'
      sql.prepare("DELETE FROM memory_tidy_runs WHERE run_id=? AND outcome='running'").run(run.runId)
      const seq = sql.prepare(`INSERT INTO memory_tidy_runs
        (run_id,batch_id,parent_batch_id,scope,scope_id,outcome,meta_json) VALUES (?,?,?,?,?,?,?)`)
        .run(run.runId, run.batchId, run.parentBatchId || '', run.scope, run.scopeId, run.outcome, JSON.stringify(meta)).lastInsertRowid
      const add = sql.prepare('INSERT INTO memory_tidy_suggestions VALUES (?,?,?,?)')
      let ordinal = 0
      for (const item of operations) {
        const { title, keepTitle, archiveTitles, why, ...detail } = item
        add.run(seq, ordinal++, run.outcome, JSON.stringify(detail))
        if (run.outcome !== 'applied') continue
        for (const id of item.historyId ? [item.historyId] : [...item.historyIds, item.keepHistoryId]) {
          const entry = history(id)
          const before = item.evidence.sources.find(s => s.id === entry.memoryId)
          link(run.batchId, entry, item.op === 'add' ? 0 : before.revision)
        }
      }
      for (const item of skipped) add.run(seq, ordinal++, 'skipped', JSON.stringify(item))
      // Keep the bounded #535 compatibility view separate from the permanent audit. No titles.
      if (run.outcome !== 'running' && run.trigger !== 'idle_proposal') {
        const old = getKv('memory_tidy_runs', [])
        const sourceIds = operations.flatMap(op => op.evidence?.sources.map(s => s.id) || [])
        setKv('memory_tidy_runs', [{ seq, sourceIds, why: operations.map(op => op.why || '') }, ...old.slice(0, 19)])
      }
      return run
    })
  }

  function list({ domain, runId, batchId, outcome, access = { user: true }, limit = 20, offset = 0, exporting } = {}) {
    const clauses = ["outcome <> 'running'"]
    const args = []
    const filter = (clause, ...params) => { clauses.push(clause); args.push(...params) }
    if (domain) filter('scope=? AND scope_id=?', domain.scope, domain.scopeId)
    if (runId) filter('run_id=?', String(runId))
    if (batchId) filter('(batch_id=? OR parent_batch_id=?)', String(batchId), String(batchId))
    if (outcome) filter('outcome=?', String(outcome))
    // Idle drafts have their own review contract. Manual history only understands subtractive actions.
    if (!batchId || !access.user) filter("COALESCE(json_extract(meta_json,'$.trigger'),'') <> 'idle_proposal'")
    onlyAccount(clauses, args, access.accountId, { memory: 'memory_tidy_runs.' })
    const read = access.readScope
    if (read) filter(`((scope='global' AND scope_id=?) OR (scope='project' AND scope_id=? AND scope_id<>'')
      OR (scope='agent' AND scope_id=? AND scope_id<>''))`, read.accountId || '', read.projectId, read.agentId)
    const page = Math.min(100, Math.max(1, Math.trunc(Number(limit)) || 20))
    const start = Math.max(0, Math.trunc(Number(offset)) || 0)
    const rows = sql.prepare(`SELECT seq,meta_json FROM memory_tidy_runs WHERE ${clauses.join(' AND ')}
      ORDER BY seq DESC LIMIT ? OFFSET ?`).all(...args, page, start)
    const kv = getKv('memory_tidy_runs', [])
    const items = sql.prepare('SELECT decision,detail_json FROM memory_tidy_suggestions WHERE run_seq=? ORDER BY ordinal')
    const runs = []
    for (const row of rows) {
      const run = JSON.parse(row.meta_json)
      if (!readable(run, access)) continue
      const reasons = kv.find(r => r.seq === row.seq)?.why
      if (['applied', 'rolled_back'].includes(run.outcome)) run.changes = changes(run.batchId)
      run.operations = []
      run.skipped = []
      for (const entry of items.all(row.seq)) {
        const item = JSON.parse(entry.detail_json)
        if (entry.decision === 'skipped') { run.skipped.push(item); continue }
        if (!exporting) {
          const source = id => {
            const memory = getMemory(id)
            if (!memory || !readable(memory, access) || (run.scope !== 'legacy' && !sameDomain(memory, run))) return null
            const revision = run.changes?.find(c => c.memoryId === id)?.afterRevision
              ?? item.evidence?.sources.find(ref => ref.id === id)?.revision
            return latest(id) === revision ? memory : null
          }
          const title = id => tidyText(source(id)?.title)
          if (item.op === 'merge') {
            item.keepTitle = title(item.keepId)
            item.archiveTitles = (item.archiveIds || item.archivedIds).map(title)
          } else item.title = title(item.id)
          if (item.evidence?.sources.every(s => source(s.id))) {
            item.why = reasons?.[run.operations.length] || item.evidence.explanation || ''
          }
        }
        run.operations.push(item)
      }
      runs.push(run)
    }
    // Old receipts lack a reliable domain. Never invent evidence or expose them to a scoped caller or another account.
    if (!domain && access.user && !access.accountId && !exporting && !start && !batchId) {
      for (const r of kv.filter(r => !r.seq && (!runId || r.runId === runId) && (!outcome || r.outcome === outcome))) {
        runs.push({ ...r, operations: r.operations || [], evidenceStatus: '历史未记录' })
      }
    }
    return runs.slice(0, page)
  }

  function recover(at, pending) {
    for (const row of sql.prepare("SELECT meta_json FROM memory_tidy_runs WHERE outcome='running'").all()) {
      const run = JSON.parse(row.meta_json)
      record({ ...run, outcome: 'stale', ok: false, modified: false, archivedCount: 0, finishedAt: at,
        elapsedMs: Math.max(0, at - run.startedAt), stopUnconfirmed: pending,
        stopEvidence: pending ? 'unconfirmed' : 'restart_unknown', message: '内核重启，旧预览不可确认',
        timeline: [...run.timeline, { phase: 'stale', at }] })
    }
  }

  function inspect(run, scopeValid) {
    const blockers = [], entries = [], versions = []
    const references = new Map(run.operations.flatMap(item => item.evidence.sources).map(s => [s.id, s]))
    const batch = changes(run.batchId)
    const expected = run.operations.flatMap(op => op.historyId ? [op.historyId] : [...op.historyIds, op.keepHistoryId])
    if (!isDeepStrictEqual(expected, batch.map(c => c.historyId))) {
      return { entries, versions, blockers: [{ batchId: run.batchId, reason: 'incomplete_batch' }] }
    }
    for (const change of batch.reverse()) {
      const { memoryId, historyId, beforeRevision, afterRevision } = change
      const entry = history(historyId)
      const current = getMemory(memoryId)
      const ref = references.get(memoryId)
      const added = run.trigger === 'idle_proposal' && beforeRevision === 0 &&
        run.operations.some(op => op.op === 'add' && op.id === memoryId && op.historyId === historyId)
      let reason = ''
      if (!scopeValid || (current && !sameDomain(current, run))) reason = 'scope_changed'
      else if (!current) reason = 'missing'
      else if (!entry?.next || (!added && !entry.prev)) reason = 'history_expired'
      else if (entry.redacted) reason = 'redacted'
      else if (!entry.undoable || change.compensationBatchId) reason = 'already_undone'
      else if (entry.revision !== afterRevision || entry.memoryId !== memoryId || (added
        ? entry.prev || entry.action !== 'create' || entry.source !== 'memory-proposal' || entry.next.authorRole !== 'memory-proposal'
        : !ref || !sameDomain(entry.prev, run)
          || sourceRef({ ...entry.prev, revision: beforeRevision, sourceValid: true }).fingerprint !== ref.fingerprint)) reason = 'history_changed'
      else if (latest(memoryId) !== afterRevision || !isDeepStrictEqual(current, entry.next)) reason = 'later_edit'
      else if (entry.prev?.mergedFrom.some(id => !sameDomain(getMemory(id) || {}, run))) reason = 'source_expired'
      if (reason) { blockers.push({ memoryId, historyId, reason }); continue }
      entries.push(entry)
      versions.push({ memoryId, historyId, from: afterRevision, to: beforeRevision, action: entry.action,
        archived: Boolean(entry.prev?.archivedAt), sources: entry.next.mergedFrom, restoreSources: entry.prev?.mergedFrom || [] })
    }
    return { entries, blockers, versions }
  }

  function rollback(run, scopeValid, result, preview) {
    return atomic(() => {
      const { entries, ...view } = inspect(run, scopeValid())
      if (preview && !view.blockers.length && !isDeepStrictEqual(preview.versions, view.versions)) {
        view.blockers.push({ batchId: run.batchId, reason: 'history_changed' })
      }
      if (view.blockers.length) {
        record({ ...result, outcome: 'compensation_proposed', modified: false, ok: false, ...view, reviewOnly: true })
        return { ...view, ok: false, modified: false, compensationProposalId: result.batchId }
      }
      if (!preview) return { ...view, ok: true, modified: false }
      for (const entry of entries) {
        const undo = restore(entry, getMemory(entry.memoryId), {
          actor: result.confirmedBy, actorKind: 'user', source: 'rollback-memory-tidy',
        })
        link(result.batchId, undo.history, entry.revision)
      }
      sql.prepare('UPDATE memory_tidy_changes SET compensation_batch_id=? WHERE batch_id=?').run(result.batchId, run.batchId)
      record({ ...result, outcome: 'rolled_back', modified: true, ok: true })
      return { ...view, ok: true, modified: true, batchId: result.batchId, changes: changes(result.batchId) }
    })
  }

  return { record, list, recover, rollback, history }
}
