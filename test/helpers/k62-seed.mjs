// #62 synthetic memory population used by test/k62-*.test.mjs and evidence/k62/injection-probe.mjs.
// 200 approved memories: this project 60 / other project 60 / global 40 / agent 40 (20 for the builder that runs the
// card, 20 for another agent). Titles carry the bucket tag so a prompt can be counted per bucket with a regex.
const CATEGORIES = ['pitfall', 'convention', 'architecture', 'decision', 'general']

export const K62_BUCKETS = Object.freeze(['THIS', 'OTHER', 'GLOBAL', 'AGENT', 'OTHERAGENT'])

function body(i) {
  // 60–420 chars so the 180-char preview is sometimes clipped and sometimes not.
  const n = 60 + ((i * 37) % 361)
  return `第 ${i} 条合成记忆正文：` + 'x'.repeat(Math.max(0, n - 12))
}

export function seedK62Memories(db, { projectId, otherProjectId, agentId, otherAgentId, baseTime = 1_800_000_000_000 } = {}) {
  const plan = [
    ['THIS', 60, 'project', projectId],
    ['OTHER', 60, 'project', otherProjectId],
    ['GLOBAL', 40, 'global', ''],
    ['AGENT', 20, 'agent', agentId],
    ['OTHERAGENT', 20, 'agent', otherAgentId],
  ]
  const ids = {}
  let seq = 0
  for (const [tag, n, scope, scopeId] of plan) {
    ids[tag] = []
    for (let i = 0; i < n; i += 1) {
      seq += 1
      const m = db.saveMemory({
        id: `mem-k62-${tag.toLowerCase()}-${String(i).padStart(3, '0')}`,
        scope,
        scopeId,
        category: CATEGORIES[seq % CATEGORIES.length],
        title: `K62-${tag}-${String(i).padStart(3, '0')} 合成记忆`,
        content: body(seq),
        status: 'approved',
      })
      ids[tag].push(m.id)
    }
  }
  // Spread updated_at so "most recent first" is meaningful and deterministic.
  const all = Object.values(ids).flat()
  all.forEach((id, i) => db.db.prepare('UPDATE memories SET updated_at = ? WHERE id = ?').run(baseTime + i * 1000, id))
  return ids
}

/** Count `K62-<TAG>-` occurrences in the memory section of a prompt. */
export function countBuckets(text) {
  const out = {}
  for (const tag of K62_BUCKETS) out[tag] = (String(text).match(new RegExp(`K62-${tag}-\\d{3}`, 'g')) || []).length
  return out
}

/** The memory index section of a worker or chief prompt (heading → next blank-line-separated heading). */
export function memorySection(prompt) {
  const s = String(prompt)
  const heads = ['## 相关项目与角色记忆', '## 生效记忆索引（如需全文请调用 get_memory）']
  const h = heads.map(x => s.indexOf(x)).find(i => i >= 0)
  if (h === undefined || h < 0) return ''
  const rest = s.slice(h)
  const end = rest.indexOf('\n\n', rest.indexOf('\n') + 1)
  return end < 0 ? rest : rest.slice(0, end)
}
