// Non-code card semantics and text deliverable sufficiency judge (zero external dependencies).
// Covers `question` / `content` / `deploy` (plus legacy aliases `research` / `ops`).
//
// Rules evaluated in order by `judgeTextDeliverable`:
//   1. too_short        fewer than MIN_DELIVERABLE_CHARS (40) non-whitespace characters.
//   2. intent_tail      the reply ends with the worker's own planned next step ("接下来我去… / I'll…")
//                       without stating a completed result or handing advice to the reader.
//   3. no_evidence      for question / research / deploy (not content): zero tool calls in this round
//                       and no concrete reference in the text (code span/block, file path, URL, commit id, exit code).
//   4. no_deploy_proof  for deploy only: reply states nothing was executed, or lacks both command output
//                       (fenced block / `$ cmd`) and a completed measurement clause (HTTP status / exit code / check result).

export const VALID_TODO_KINDS = Object.freeze(['code', 'question', 'content', 'deploy', 'research', 'ops'])
export const CODE_TODO_KINDS = Object.freeze(['code', 'feature', 'bug'])
export const MIN_DELIVERABLE_CHARS = 40

export function isCodeKind(kind) {
  const k = String(kind || '').trim().toLowerCase()
  return k === 'code' || k === 'feature' || k === 'bug'
}

export function normalizeTodoKind(raw, fallback = 'code') {
  const val = String(raw || '').trim().toLowerCase()
  if (isCodeKind(val)) return 'code'
  if (VALID_TODO_KINDS.includes(val)) return val
  return fallback
}

export function isTextDeliverableKind(kind) {
  const k = String(kind || '').trim().toLowerCase()
  return k === 'question' || k === 'content' || k === 'research'
}

export function isDeployKind(kind) {
  return String(kind || '').trim().toLowerCase() === 'deploy'
}

export function isOpsKind(kind) {
  return String(kind || '').trim().toLowerCase() === 'ops'
}

export function isNoCodeKind(kind) {
  const k = String(kind || '').trim().toLowerCase()
  return isTextDeliverableKind(k) || isDeployKind(k) || isOpsKind(k)
}

const INTENT_TAIL = /(?:接下来|下一步|稍后|随后|马上|即将|现在开始|开始(?:修改|动手|实现|排查|执行|阅读|检查)|我将|我会|我先|我去|我来|让我|准备(?:修改|动手|实现|排查|执行|查看)|打算(?:修改|动手|实现|排查|执行)|然后(?:修改|提交|实现|执行|部署)|\b(?:I(?:'ll| will| am going to)|let me|next,?\s+I(?:'ll| will)|going to)\b)[^。！!？?\n]{0,80}$/i
const ADVICE_LEAD = /^(?:因此|所以|综上|故|最后|然后|下一步|接下来|后续)?[\s：:]*(?:建议|推荐|请(?:你|您|用户|总管|确认|决定|验收|查看)|由(?:你|您|用户|总管)|待(?:你|您|用户|总管)?(?:确认|拍板|决定|验收))/
const RESULT_MARK = /已(?:经)?(?:完成|部署|上线|发布|合并|修复|验证|通过|生效)|HTTP(?:\/[\d.]+)?\s*[:：=]?\s*[1-5]\d\d|返回\s*[1-5]\d\d\b|\b(?:rc|exit(?:\s*code)?|GATE_RC)\s*[=:]\s*-?\d|退出码/i
const OWN_PLAN = /我(?:将|会|先|去|来|再|准备|打算|马上|接着)|让我|将去|\bI(?:'ll| will| am going to)\b|\blet me\b|\bgoing to\b/i
const FUTURE_WORD = /接下来|下一步|稍后|随后|马上|即将|将要|将会|准备|打算|再去|现在开始|开始(?:修改|动手|实现)|\bwill\b/i

const CODE_REFERENCE = /`[^`\n]+`|```/
const FILE_REFERENCE = /(?:[\w.@~-]+\/){2,}[\w.@-]+|(?:[\w.@~-]+\/)+[\w@-]+\.\w{1,6}\b|[\w@-]+\.(?:mjs|cjs|js|jsx|ts|tsx|json|md|py|sh|ya?ml|toml|sql|css|html|go|rs|java|kt|swift|vue|txt|log|conf|env|lock)(?::\d+)?\b/
const URL_REFERENCE = /https?:\/\/[^\s)）]+/i
const COMMIT_OR_EXIT = /\b[0-9a-f]{7,40}\b|\b(?:rc|exit(?:\s*code)?|GATE_RC)\s*[=:]\s*-?\d|退出码/i

const COMMAND_OUTPUT = /```[\s\S]*?\S[\s\S]*?```|^\s*\$\s+\S+/m
const NOT_EXECUTED = /(?:尚未|还没有?|暂未)(?:真正|实际)?(?:执行|部署|上线|动手|发布|运行)|\bnot\s+(?:yet\s+)?(?:been\s+)?(?:deployed|executed|run|applied)\b|\bhaven'?t\s+(?:yet\s+)?(?:deployed|run|executed)\b/i
const NOT_YET = /(?:^|[要需先得须])\s*等(?![于等级])|等[^，,。]*?(?:再|才|后)|等待|有待|待(?:你|您|用户|总管|确认|验证|校验|检查|部署|上线|执行|健康|冒烟)|后(?:再|才|即可|就可以)|如果|假如|倘若|一旦|若(?!干)|(?<!不)需要|需(?=先|等|要|再)|计划|打算|准备|即将|将(?:会|要)?/i

const HTTP_STATUS = /HTTP(?:\/[\d.]+)?\s*[:：=]?\s*[1-5]\d\d\b|状态码\s*[:：=]?\s*[1-5]\d\d\b|status\s*[:：=]?\s*[1-5]\d\d\b/i
const REQUEST_ANSWER = /(?:返回|响应|输出)\s*(?:了\s*)?(?:HTTP\s*)?[1-5]\d\d\b/i
const EXIT_CODE = /\b(?:rc|exit(?:\s*code)?|GATE_RC)\s*[=:]\s*-?\d+|退出码\s*[:：=]?\s*-?\d+/i
const CHECK_RESULT = /(?:健康检查|冒烟|health|smoke|服务|容器|进程|部署|上线|发布|版本)[^，,。；;]{0,20}(?:已通过|通过|正常|成功|生效|运行中|healthy|ok\b|running\b)/i
const MEASURED = [HTTP_STATUS, REQUEST_ANSWER, EXIT_CODE, CHECK_RESULT]

const HINTS = {
  too_short: `有效内容不足 ${MIN_DELIVERABLE_CHARS} 字，不能作为完整成果交付`,
  intent_tail: '回复以「接下来 / 我将 / 我先 / 让我…」等计划句结尾，尚未产出实际成果',
  no_evidence: '本轮没有任何工具调用，回复里也未引用具体文件、命令输出或来源，无法核对',
  no_deploy_proof: '部署报告缺少实际命令输出片段、HTTP 状态码或部署后校验结果，缺少部署已执行的证据',
}

export function lastSentence(text) {
  const t = String(text || '').trim().replace(/[。！!？?…\s]+$/, '')
  const cut = Math.max(t.lastIndexOf('。'), t.lastIndexOf('！'), t.lastIndexOf('!'), t.lastIndexOf('？'), t.lastIndexOf('?'), t.lastIndexOf('\n'))
  return t.slice(cut + 1)
}

function clauses(text) {
  return String(text || '').split(/[。！!？?\n，,；;]+/).map(part => part.trim()).filter(Boolean)
}

export function endsWithIntent(text) {
  const t = String(text || '').trim()
  if (!t || /[？?]$/.test(t)) return false
  return INTENT_TAIL.test(lastSentence(t))
}

export function statesResultOrAdvice(sentence) {
  if (OWN_PLAN.test(sentence)) return false
  const parts = clauses(sentence)
  const tail = parts[parts.length - 1] || ''
  if (ADVICE_LEAD.test(tail)) return true
  return RESULT_MARK.test(tail) && !FUTURE_WORD.test(sentence)
}

export function hasConcreteReference(text) {
  const t = String(text || '')
  return CODE_REFERENCE.test(t) || FILE_REFERENCE.test(t) || URL_REFERENCE.test(t) || COMMIT_OR_EXIT.test(t)
}

export function hasDeployProof(text) {
  const t = String(text || '')
  if (NOT_EXECUTED.test(t)) return false
  if (COMMAND_OUTPUT.test(t)) return true
  return clauses(t).some(c => MEASURED.some(re => re.test(c)) && !NOT_YET.test(c))
}

export function isSubstantiveReport(text, toolCalls = 0) {
  const t = String(text || '').trim()
  if (t.replace(/\s+/g, '').length < MIN_DELIVERABLE_CHARS) return false
  if (endsWithIntent(t) && !statesResultOrAdvice(lastSentence(t))) return false
  return Number(toolCalls) >= 1 || hasConcreteReference(t)
}

/**
 * Evaluate whether a non-code / deploy turn reply is a sufficient deliverable.
 * @param {{ text: string, kind?: string, toolCalls?: number }} input
 * @returns {{ ok: boolean, reason: ''|'too_short'|'intent_tail'|'no_evidence'|'no_deploy_proof', hint: string }}
 */
export function judgeTextDeliverable({ text = '', kind = 'question', toolCalls = 0 } = {}) {
  const t = String(text || '').trim()
  const k = String(kind || 'question').trim().toLowerCase()
  const fail = reason => ({ ok: false, reason, hint: HINTS[reason] })
  if (t.replace(/\s+/g, '').length < MIN_DELIVERABLE_CHARS) return fail('too_short')
  if (endsWithIntent(t) && !statesResultOrAdvice(lastSentence(t))) return fail('intent_tail')
  if (k !== 'content' && Number(toolCalls) < 1 && !hasConcreteReference(t)) return fail('no_evidence')
  if (k === 'deploy' && !hasDeployProof(t)) return fail('no_deploy_proof')
  return { ok: true, reason: '', hint: '' }
}
