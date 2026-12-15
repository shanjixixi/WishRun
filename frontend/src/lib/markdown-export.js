import { t as translate } from './i18n/index.js'
// Export a task card's reply / deliverable as a Markdown file (zero dependencies: Blob + object URL).

import { PHASE_META, TODO_KIND_META, formatShanghaiTime } from './api.js'

/** Short, filesystem-safe title slug (keeps CJK, drops path/shell-hostile characters). */
export function titleSlug(title, max = 32) {
  const slug = String(title || '')
    .replace(/[\\/:*?"<>|#%&{}$!'`@=+^~\[\]\s]+/g, '-')
    .replace(/[.。，、；：！？（）()]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  const cut = Array.from(slug).slice(0, max).join('').replace(/-$/, '')
  return cut || translate('common.card')
}

/** "#42-抽屉排版与导出.md" */
export function exportFilename(todo) {
  const num = todo?.number != null && todo.number !== '' ? todo.number : 'x'
  return `#${num}-${titleSlug(todo?.title)}.md`
}

/** Last assistant message of the build conversation (the card's latest reply), if any. */
export function lastAssistantReply(todo) {
  const chat = Array.isArray(todo?.buildChat) ? todo.buildChat : []
  for (let i = chat.length - 1; i >= 0; i -= 1) {
    const e = chat[i]
    const text = String(e?.text ?? e?.content ?? '').trim()
    if (e?.role === 'assistant' && text) return text
  }
  return ''
}

/** The body worth exporting: the accepted deliverable text, else the latest reply. */
export function exportBody(todo) {
  const deliverable = String(todo?.deliverable?.text || '').trim()
  if (deliverable) return { label: translate('markdownExport.delivery'), text: deliverable }
  const reply = lastAssistantReply(todo)
  if (reply) return { label: translate('markdownExport.latestReply'), text: reply }
  return { label: '', text: '' }
}

export function canExportTodo(todo) {
  return Boolean(exportBody(todo).text || String(todo?.review?.summary || '').trim())
}

// Nest the body's own headings one level under the section heading (## 结论 → ### 结论), skipping code fences.
export function demoteHeadings(md) {
  let fence = false
  return String(md || '').split('\n').map(line => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence
    if (fence) return line
    return line.replace(/^(#{1,5})(\s)/, '#$1$2')
  }).join('\n')
}

function acceptanceText(item) {
  if (typeof item === 'string') return item
  return String(item?.text || item?.title || JSON.stringify(item))
}

/** Markdown document: title, a short facts list, the reply/deliverable, then review + acceptance. */
export function buildTodoMarkdown(todo, { builderName = '', reviewerName = '', now = Date.now() } = {}) {
  const lines = [`# #${todo?.number ?? ''} ${todo?.title || translate('common.card')}`.trim(), '']
  const facts = [
    [translate('board.stage'), PHASE_META[todo?.phase]?.label || todo?.phase],
    [translate('board.type'), TODO_KIND_META[todo?.kind]?.label || todo?.kind],
    [translate('card.developer'), builderName],
    [translate('card.reviewerRole'), reviewerName],
    [translate('markdownExport.branch'), todo?.branchName ? `\`${todo.branchName}\`` : ''],
    [translate('markdownExport.mergeCommit'), todo?.mergeCommitSha ? `\`${String(todo.mergeCommitSha).slice(0, 12)}\`` : ''],
    [translate('workbench.updated'), todo?.updatedAt ? translate('markdownExport.beijing', { value: formatShanghaiTime(todo.updatedAt) }) : ''],
    [translate('markdownExport.exported'), translate('markdownExport.beijing', { value: formatShanghaiTime(now) })],
  ].filter(([, v]) => v)
  for (const [k, v] of facts) lines.push(translate('markdownExport.fact', { first: k, second: v }))

  const body = exportBody(todo)
  if (body.text) lines.push('', `## ${body.label}`, '', demoteHeadings(body.text))

  const review = todo?.review
  if (review && (review.summary || review.verdict)) {
    lines.push('', translate('markdownExport.independentReview', { value: review.verdict ? translate('punctuation.parentheses', { text: review.verdict }) : '' }), '', demoteHeadings(review.summary || translate('card.noSummary')))
  }

  const acceptance = Array.isArray(todo?.acceptance) ? todo.acceptance : []
  if (acceptance.length) {
    lines.push('', translate('markdownExport.checklist', { count: acceptance.length }), '')
    acceptance.forEach((item, i) => lines.push(`${i + 1}. ${acceptanceText(item)}`))
  }
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`
}

/** Trigger a browser download of `text` as `filename`. Returns false when the browser cannot. */
export function downloadMarkdown(filename, text, doc = globalThis.document) {
  if (!doc || typeof Blob === 'undefined' || !globalThis.URL?.createObjectURL) return false
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = doc.createElement('a')
  a.href = url
  a.download = filename
  a.rel = 'noopener'
  a.style.display = 'none'
  doc.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  return true
}
