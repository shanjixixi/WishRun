// 所有 uiCopy.* 键只在本模块引用，组件通过下面的函数取文案（k36 共享键审计）。
import { t as translate } from './i18n/index.js'

export function memoryCountSummary(overview) {
  const total = Math.max(0, Math.floor(Number(overview?.total)) || 0)
  const archived = Math.min(total, Math.max(0, Math.floor(Number(overview?.archived)) || 0))
  return { total, archived, visible: total - archived }
}

export function memoryTotalsTitle(overview) {
  return translate('uiCopy.memoryTotalsTitle', memoryCountSummary(overview))
}
