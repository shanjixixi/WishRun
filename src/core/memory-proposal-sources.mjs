// Only these three project-local evidence types are input. The ledger holds references, never excerpts.
import { containsSensitiveSecret, isGuardrailMemory, isProtectedMemoryForTidy, sha256Hex, TIDY_BODY_CHARS, TIDY_TITLE_CHARS } from './memory-ops.mjs'
import { duplicateGroups, memoryConflicts, STALE_MEMORY_AGE_MS } from './memory-governance.mjs'
import { scanMemories } from './memory-tidy-scope.mjs'
import { sourceRef } from './memory-tidy-evidence.mjs'

export const digest = data => sha256Hex(JSON.stringify(data))
export const projectDomain = projectId => ({ scope: 'project', scopeId: projectId, projectId })
const correction = /^(?:纠正|更正|勘误|修正|correction)\s*[:：]\s*\S/i
const unsafe = /[\x00-\x1f\u202a-\u202e\u2066-\u2069]|https?:|www\.|\x60{3}|<redacted>|\[redacted\]|\b(?:bearer|password|token|secret|sendkey|api[_-]?key|cookie)\s*[:= ]|(?:密钥|口令|密码)\s*[:：=]|(?:外部|转载|转述|网页|引用自|其他项目|跨项目|整理器|自动提炼)|\b(?:external|untrusted|stack trace)\b/i
const credential = /\b(?:authorization|private[_ -]?key|access[_ -]?key|passwd|credentials?)\b|(?:token|password|secret|cookie|api[_-]?key)["']?\s*[:=：]|github_pat_|xox[baprs]-|-----BEGIN |\bSCT\w{8,}/i
const safe = text => !unsafe.test(text) && !credential.test(text) && !containsSensitiveSecret(text)
const categories = new Set(['convention', 'pitfall', 'decision', 'preference', 'architecture', 'general'])

function gateSignals(db, projectId) {
  const signals = new Map()
  // Do not read titles, command lines, terminal output, summaries or journal prose.
  const rows = db.db.prepare(`SELECT id, number, phase, topic_id,
    json_extract(test_gate_json,'$.headSha') AS sha, json_extract(test_gate_json,'$.exitCode') AS rc,
    json_extract(test_gate_json,'$.scope') AS scope, json_extract(test_gate_json,'$.partial') AS partial
    FROM todos WHERE project_id=? AND archived=0 AND json_valid(test_gate_json)
    AND json_type(test_gate_json,'$.executed')='true' AND json_type(test_gate_json,'$.exitCode')='integer'
    AND NOT coalesce(json_extract(test_gate_json,'$.skipped'),0)
    AND (topic_id='' OR EXISTS (SELECT 1 FROM topics p WHERE p.id=todos.topic_id AND p.project_id=todos.project_id AND p.archived=0))
    ORDER BY number`).all(projectId)
  for (const row of rows) {
    if (typeof row.sha !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(row.sha) || !Number.isSafeInteger(row.rc)) continue
    const success = row.phase === 'done' && row.rc === 0
    if (!success && row.rc === 0) continue
    const kind = success ? 'result' : 'counterexample'
    const scope = row.scope === 'affected' || row.partial ? '选测' : '测试门禁'
    const content = `#${row.number} 在提交 ${row.sha} 的${scope}退出码为 ${row.rc}。`
    signals.set(row.id, { kind, id: row.id, revision: digest(row), title: success ? '测试回执' : '失败反例',
      content, category: 'general', sourceTodoId: row.id })
  }
  return signals
}

export function captureSources(db, projectId, now) {
  const domain = projectDomain(projectId)
  const scan = scanMemories(db, domain, { user: true })
  const signals = gateSignals(db, projectId)
  const sources = new Map()
  const excluded = {}
  const skip = reason => { excluded[reason] = (excluded[reason] || 0) + 1 }
  function add(kind, row, ref) {
    const key = kind + ':' + row.id
    const due = kind === 'memory' && now - row.updatedAt > STALE_MEMORY_AGE_MS
    const evidence = { kind, ...ref, due }
    sources.set(key, { key, kind, row, evidence, stamp: digest(evidence) })
  }
  // The last writer and the original author are separate. Do not learn from an automatic merge,
  // rollback, unreviewed import, or the organizer's own confirmed extractions.
  const audit = db.db.prepare('SELECT actor_kind, source, redacted FROM memory_history WHERE memory_id=? AND revision=?')
  const topic = db.db.prepare('SELECT 1 FROM topics WHERE id=? AND project_id=? AND archived=0')
  for (const m of scan.active) {
    if (!m.sourceValid || (m.sourceTodoId && signals.get(m.sourceTodoId)?.kind !== 'result')
      || (m.sourceTopicId && !topic.get(m.sourceTopicId, projectId))) { skip('source_invalid'); continue }
    const h = audit.get(m.id, m.revision)
    const owner = h?.actor_kind === 'user' && h.source === 'ui'
    const verified = h?.actor_kind === 'builder' && m.sourceTodoId && h.source === m.sourceTodoId
    if (!h || h.redacted || (!owner && !verified) || m.authorRole === 'memory-proposal' || m.mergedFrom.length
      || !categories.has(m.category)) { skip('untrusted'); continue }
    if (m.title.length > TIDY_TITLE_CHARS || m.content.length > TIDY_BODY_CHARS) { skip('truncated_source'); continue }
    if (!safe(m.title) || !safe(m.content) || !safe(m.reviewNote)) { skip('unsafe'); continue }
    if (isProtectedMemoryForTidy(m)) { skip('protected_keep'); continue }
    add('memory', m, { ...sourceRef(m), ...(m.sourceTodoId && { gateRevision: signals.get(m.sourceTodoId).revision }) })
  }
  // A topic message is a signal only if it is an explicit, ordinary human correction. Reject
  // automation, external relays, attachments, pasted logs and unknown metadata by construction.
  const messages = db.db.prepare(`SELECT m.id,m.seq,m.content,m.topic_id,m.meta_json FROM topic_messages m
    JOIN topics t ON t.id=m.topic_id WHERE t.project_id=? AND t.archived=0 AND m.role='user'
    AND instr(m.content,char(0))=0 AND length(CAST(m.content AS BLOB))<=? ORDER BY m.seq`).all(projectId, TIDY_BODY_CHARS * 4)
  for (const m of messages) {
    if (!correction.test(m.content)) continue
    let meta
    try { meta = JSON.parse(m.meta_json) } catch { skip('untrusted'); continue }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta) || Object.keys(meta).some(k => k !== 'provisionalTitle')
      || !safe(m.content) || m.content.length > TIDY_BODY_CHARS || m.content.trim() !== m.content) { skip('unsafe'); continue }
    if (isGuardrailMemory(m)) { skip('protected_keep'); continue }
    signals.set('message:' + m.id, { kind: 'correction', id: m.id, revision: m.seq, title: '用户纠正',
      content: m.content, category: 'decision', sourceTopicId: m.topic_id })
  }
  for (const row of signals.values()) {
    const { id, revision, kind } = row
    add(kind, row, { id, revision, fingerprint: digest(row), range: { field: 'content', start: 0, end: row.content.length } })
  }
  // The tombstone check may require a similarity search. Only run it on the current batch.
  const withdrawn = ({ title, content }) => db.checkMemoryReaddGuard({ ...domain, title, content }).blocked
  return { ...scan, sources, domain, excluded, withdrawn }
}

export const scopeRevision = stamps => digest([...stamps].sort(([a], [b]) => a.localeCompare(b)))

// A disappearance (including a revoked association) and the first crossing of the stale threshold
// are changes too. Never substitute the global MAX(revision), which includes other projects.
export function changesSince(scan, seen, pending) {
  const next = new Map()
  const changes = new Map()
  for (const { key, stamp, evidence } of scan.sources.values()) {
    next.set(key, stamp)
    if (seen.get(key) !== stamp) changes.set(key, { key, stamp, revision: evidence.revision,
      event: evidence.due ? 'due' : seen.has(key) ? 'changed' : 'new' })
  }
  for (const [key, stamp] of seen) if (!next.has(key)) changes.set(key, { key, stamp, event: 'withdrawn' })

  // Pending evidence can disappear before it ever enters seen. A change to any member
  // invalidates its group's reservation, so the remaining sources can be reconsidered.
  const expired = new Set()
  for (const { key, stamp, event, awaiting } of pending) {
    if (!next.has(key) && !seen.has(key)) changes.set(key, { key, stamp, event: 'withdrawn' })
    const current = changes.get(key)
    if (awaiting && (current?.stamp !== stamp || current?.event !== event)) expired.add(awaiting)
  }
  const retry = [], waiting = []
  for (const item of pending) {
    const current = changes.get(item.key)
    if (!current) continue
    changes.delete(item.key)
    if (item.awaiting && !expired.has(item.awaiting)) waiting.push(item)
    else retry.push(current)
  }
  return { changes: [...retry, ...changes.values()], waiting, revision: scopeRevision(next) }
}

export function preflight(scan, changes) {
  if (!changes.length) return { conflicts: [], exact: [], focus: [], context: [], skipped: [] }
  const delta = new Set(changes.map(c => c.key))
  const changed = id => delta.has('memory:' + id)
  const rows = [], comparable = []
  for (const { key, kind, row } of scan.sources.values()) {
    if (kind === 'memory') {
      rows.push(row)
      comparable.push({ ...row, id: key })
    } else if (kind === 'correction') {
      // Exclude the generic heading from polarity comparison. Compare the claim itself.
      comparable.push({ ...scan.domain, id: key, status: 'approved', category: 'decision',
        title: '', content: row.content.replace(/^[^:：]+[:：]\s*/, '') })
    }
  }
  const conflicts = memoryConflicts(comparable).filter(pair => pair.some(key => delta.has(key)))
  const blocked = new Set(conflicts.flat())
  const exact = duplicateGroups(rows).filter(g => g.sourceIds.some(changed) && !g.sourceIds.some(id => blocked.has('memory:' + id)))
  const duplicates = new Set(exact.flatMap(g => g.sourceIds))
  const bodies = new Set(scan.active.map(m => m.content))
  const skipped = []
  const focus = changes.map(c => scan.sources.get(c.key)).filter(s => {
    if (!s || s.kind === 'counterexample' || blocked.has(s.key)) return false
    if (s.kind === 'memory') return !duplicates.has(s.row.id)
    const reason = bodies.has(s.row.content) ? 'duplicate_fact' : scan.withdrawn(s.row) ? 'withdrawn_fact' : ''
    if (reason) skipped.push({ reason, key: s.key })
    bodies.add(s.row.content)
    return !reason
  })
  // Only project peers with a common title, body or category can provide context, not the entire backlog.
  const context = rows.filter(m => !changed(m.id) && !blocked.has('memory:' + m.id) && !duplicates.has(m.id)
    && focus.some(s => s.kind === 'memory' && (s.row.title === m.title || s.row.content === m.content || s.row.category === m.category)))
    .slice(0, 8).map(m => scan.sources.get('memory:' + m.id))
  return { conflicts, exact, focus, context, skipped }
}
