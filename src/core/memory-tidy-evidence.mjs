import { buildMemoryHome } from './memory-home.mjs'
import { queryKnowledge } from './knowledge-search.mjs'
import { isProtectedMemoryForTidy, sha256Hex, TIDY_BODY_CHARS, TIDY_TITLE_CHARS, validateTidyUpOps } from './memory-ops.mjs'
import { sameDomain } from './memory-tidy-scope.mjs'

export const RULE_VERSION = 'tidy-evidence-v1'
const proof = {
  duplicate: '归档项与保留项正文逐字相同，类别和关键条件一致。',
  done: '原文明确记载完成事实，未检出持续约束。',
  stale: '同范围更新的记录明确替代原条目，并给出生效条件。',
  wrong: '同范围另一条记录明确点名纠错，反证可查。',
  'not-a-lesson': '建议人工核实后移回工作流水。',
}
const finished = /已(?:经)?(?:全部)?(?:完成|结束|交付|办结|结案|验收通过)|\b(?:completed|finished|resolved)\b/i
const durable = /(?:规则|规范|长期|今后|后续|以后|下次|仍需|每次|始终|必须|需要|要求|默认|仅|只[能可]|不得|禁止|允许|[应须需]|持续|务必|约束|生效|适用|权限|可执行|shall|must|always|never|required|only|default)/i
const uncertain = /[?？]|未|没有|不|尚|待|若|如果|假如|预计|计划将|将于|据称|(?:例|示例)[:：]|否认|无法|\b(?:no|not|never|if|will|pending|incomplete)\b/i
const checks = {
  numbers: /\d+(?:\.\d+)*/g,
  negation: /不能|不得|不可|不要|禁止|无|未|非|不|避免|仅|只可|只允许|禁用|关闭|\b(?:no|not|never|off|false|only|without)\b/gi,
  version: /(?:版本|适用|生效|截至|起用|[vV])\s*\d+(?:\.\d+)*/g,
  permission: /[只仅]可|可执行|预览|只读|写入|审批|允许|必须|[需须]|\b(?:execute|preview|read.only|must|may)\b/gi,
}

// Background suggestions may retire a completed item only if none of these facts would disappear.
export function constraintMarkers(row) {
  return Object.entries(checks).filter(([, re]) => (row.title + '\n' + row.content).match(re)).map(([key]) => key)
}

function position(text, fragment) {
  const start = text.indexOf(fragment)
  return { field: 'content', start, end: start + fragment.length }
}

function difference(a, b, field) {
  const left = a[field], right = b[field]
  if (left === right) return []
  let start = 0, suffix = 0
  while (left[start] === right[start]) start++
  while (suffix < Math.min(left.length, right.length) - start && left.at(-suffix - 1) === right.at(-suffix - 1)) suffix++
  return [{ field, keepId: a.id, id: b.id, start, keepEnd: left.length - suffix, end: right.length - suffix }]
}

// Only references and offsets leave the verifier. Quotes, full rows and the model response are transient.
export function sourceRef(row) {
  return {
    id: row.id, revision: row.revision, fingerprint: sha256Hex(JSON.stringify(row)),
    range: { field: 'content', start: 0, end: row.content.length },
    truncated: row.content.length > TIDY_BODY_CHARS || row.title.length > TIDY_TITLE_CHARS,
    protected: isProtectedMemoryForTidy(row),
  }
}

function assessProposal(op, snaps, byRef, rows, references, legacy) {
  const [first, ...rest] = snaps
  const merge = op.op === 'merge'
  const code = merge ? 'duplicate' : op.reason.trim()
  const other = ['wrong', 'stale'].includes(code) ? byRef.get(op.evidence?.ref) : null
  const sources = [...snaps, ...(other ? [other] : [])]
  const diffs = rest.flatMap(row => [...difference(first, row, 'title'), ...difference(first, row, 'content')])
  const markers = row => row.title + '\n' + row.content
  const counterexamples = Object.entries(checks).filter(([, re]) =>
    rest.some(row => String(markers(first).match(re)) !== String(markers(row).match(re)))).map(([key]) => key)
  const evidence = {
    code, ruleVersion: RULE_VERSION,
    sources: sources.map(s => references.get(s.ref)),
    keepId: merge ? first.id : other?.id || null, differences: diffs,
    checks: { fullText: true, compared: Object.keys(checks), counterexamples },
    impact: { scope: first.scope, scopeId: first.scopeId, archiveIds: (merge ? rest : snaps).map(s => s.id) },
  }
  const skip = rejection => ({ rejection, evidence: { ...evidence, reviewOnly: true,
    ...(code === 'not-a-lesson' && { explanation: proof[code], suggestion: 'work_journal' }) } })
  // An old unplanned call reports content drift in applyTidyUpOps, per operation.
  const truncated = evidence.sources.some(s => s.truncated)
  if (legacy && !truncated && snaps.every(s => {
    const row = rows.get(s.id)
    return !row || (sameDomain(row, first) && row.sourceValid && isProtectedMemoryForTidy(row) === s.protected)
  })) return { evidence: { ...evidence, legacy: true } }
  if (sources.some(s => {
    const row = rows.get(s.id)
    return !row || !sameDomain(row, first) || !row.sourceValid || row.status !== 'approved' || row.archivedAt
      || sourceRef(row).fingerprint !== references.get(s.ref).fingerprint
  })) return skip('source_expired')
  if (merge) {
    if (snaps.some(s => s.protected)) return skip('protected_keep')
    if (rest.some(s => first.content !== s.content || first.category !== s.category)
      || counterexamples.length || (truncated && diffs.length)) return skip('full_text_conflict')
  } else if (code === 'not-a-lesson') {
    return skip('suggest_work_journal')
  } else if (truncated) {
    return skip('truncated_source')
  } else if (code === 'done') {
    const fact = first.content.match(finished)?.[0]
    if (!fact || uncertain.test(markers(first))) return skip('completion_unverified')
    if (durable.test(markers(first)) || ['decision', 'preference', 'architecture'].includes(first.category)) return skip('persistent_constraint')
    evidence.fact = position(first.content, fact)
  } else {
    const { quote, condition } = op.evidence || {}
    if (!other || other.id === first.id || other.secret || typeof quote !== 'string' || !quote.includes(first.title)
      || !other.content.includes(quote) || uncertain.test(other.content.replace(first.title, ''))) return skip('missing_evidence')
    // Prompt references carry no revision. Compare the two revalidated database revisions.
    if (rows.get(other.id).revision <= rows.get(first.id).revision) return skip('source_expired')
    const citation = { id: other.id, ...position(other.content, quote) }
    const [before, after] = quote.split(first.title)
    if (code === 'stale') {
      if (!/(?:取代|替代|替换|supersedes)\s*[「“"]?$/i.test(before)
        || typeof condition !== 'string' || !quote.includes(condition) || !/已生效|即日起|已启用|now effective/i.test(condition)) {
        return skip('replacement_unverified')
      }
      evidence.replacement = { ...citation, condition: position(other.content, condition) }
    } else {
      if ((!/(?:纠正|勘误|更正|disproved)\s*[「“"]?$/i.test(before) && !/^[」”"]?\s*(?:错误|有误|is incorrect)/i.test(after))
        || !/实测|复现|实际|验证|回执|observed|verified|reproduced/i.test(quote)) return skip('counterexample_unverified')
      evidence.counterexample = citation
    }
  }
  evidence.explanation = proof[code]
  return { evidence }
}

// Keep #535's short, redacted explanation only when it doesn't quote a title or a body.
// The permanent audit stores the rule's explanation, never this free-form text.
function safeExplanations(ops, snapshots) {
  const compact = value => value.replace(/\s+/g, '')
  const fields = snapshots.flatMap(s => [compact(s.title), compact(s.content)]).filter(Boolean)
  const corpus = fields.join('\0')
  for (const op of ops) {
    if (!op.why) continue
    const why = compact(op.why)
    const copies = fields.some(text => why.includes(text)) || corpus.includes(why)
      || Array.from(why.matchAll(/(?=(.{12}))/g)).some(([, phrase]) => corpus.includes(phrase))
    if (copies) op.why = op.evidence.explanation || ''
  }
}

// Frozen retrieval probes use the same explicit ranking, top-k, corpus and home budget on both sides.
// Count distinct complete answers, so a second copy cannot mask a lost answer.
const questions = ['部署', '权限', '测试', '记忆', '版本', 'rollback', 'preview', 'approval']
export function compareRecall(active, accepted, actual) {
  const removed = new Set(accepted.flatMap(op => op.archiveIds || [op.id]))
  const after = actual || active.filter(m => !removed.has(m.id))
  const answers = (rows, query) => new Set(queryKnowledge(rows, { type: 'memory', query, limit: 5 }).rows.map(m => m.content))
  const results = questions.map(query => {
    const a = answers(active, query), b = answers(after, query)
    return { query, before: a.size, after: b.size, lost: [...a].filter(body => !b.has(body)).length }
  })
  const coverage = rows => {
    const visible = new Map()
    buildMemoryHome(rows, { onEntry: (id, _text, _cuts, bodySize) => visible.set(id, bodySize) })
    return visible
  }
  const beforeHome = coverage(active), afterHome = coverage(after)
  const constraints = active.filter(m => isProtectedMemoryForTidy(m) || durable.test(m.title + '\n' + m.content))
  const retained = new Map()
  // A heading or a longer label is not extra answer text. Keep a title verbatim if it carries a rule.
  const key = m => JSON.stringify([m.category, durable.test(m.title) || isProtectedMemoryForTidy(m) ? m.title : '', m.content])
  for (const m of after) retained.set(key(m), Math.max(retained.get(key(m)) || 0, afterHome.get(m.id) || 0))
  const lost = constraints.filter(m => !retained.has(key(m)) || (beforeHome.get(m.id) || 0) > retained.get(key(m)))
  const regression = results.some(r => r.lost) || lost.length > 0
  return {
    version: 'memory-probes-v1', phase: actual ? 'transaction' : 'preview',
    results, constraints: constraints.length, lostConstraints: lost.map(m => m.id),
    verdict: regression ? 'regression' : results.some(r => r.before) ? 'no_regression' : 'manual_review',
  }
}

export function verifyTidyOutput(raw, snapshots, originals, live, { requireWhy, legacy }) {
  const byRef = new Map(snapshots.map(s => [s.ref, s]))
  const references = new Map(snapshots.map((s, i) => [s.ref, sourceRef(originals[i])]))
  const rows = new Map(live.active.map(m => [m.id, m]))
  const check = validateTidyUpOps(raw, snapshots, {
    requireWhy, assess: (op, snaps) => assessProposal(op, snaps, byRef, rows, references, legacy),
    rejectedEvidence(op, code) {
      const refs = Array.isArray(op?.refs) ? op.refs.slice(0, 8) : [op?.ref]
      const sources = refs.map(ref => references.get(ref)).filter(Boolean)
      return { code, ruleVersion: RULE_VERSION, sources, reviewOnly: true }
    },
  })
  safeExplanations(check.accepted, snapshots)
  for (const item of check.skipped) {
    if (!byRef.has(item.ref)) delete item.ref
    item.ruleVersion = RULE_VERSION
  }
  if (!legacy && check.accepted.length) {
    const archive = new Set(check.accepted.flatMap(op => op.archiveIds || [op.id]))
    const comparison = compareRecall(live.active, check.accepted)
    check.comparison = comparison
    check.accepted = check.accepted.filter(({ index, evidence }) => {
      const dependency = evidence.replacement || evidence.counterexample
      const reason = dependency && archive.has(dependency.id) ? 'evidence_would_be_archived'
        : comparison.verdict === 'regression' ? 'recall_regression' : ''
      if (!reason) return true
      check.skipped.push({ index, reason, ruleVersion: RULE_VERSION, evidence })
      return false
    })
    check.deleteCount = check.accepted.reduce((n, op) => n + (op.archiveIds?.length || 1), 0)
  }
  check.skipped.sort((a, b) => a.index - b.index)
  return check
}
