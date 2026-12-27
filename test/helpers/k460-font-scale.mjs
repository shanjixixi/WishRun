// #460 Shared by the render test and the screenshot script of the type scale: a board, a chat, a desk and lists with
// something in every small label there is, the pages they are seen on, and what is measured there. All of it is fictional.
import { openCoreDb } from '../../src/core/db.mjs'
import { seedAskFirst } from './k459-askfirst.mjs'
import { openPhonePage } from './phone-page.mjs'

const DAY = 86_400_000
const REPLY = `## 离线星图可以验收了

断网后能打开**上次看过的星区**，缩放和搜索都照常。改动在 \`src/atlas/tiles.js\`，缓存上限 \`128 MB\`。

### 还差两件事

- 重新联网后补齐缺失的图块
- 页脚写明更新时间，例如「3 分钟前」

| 项目 | 改动前 | 改动后 |
| --- | --- | --- |
| 首次打开 | 1.8 秒 | 0.6 秒 |
| 断网打开 | 打不开 | 可以 |`

export function seedFonts(dataDir) {
  seedAskFirst(dataDir)
  const db = openCoreDb({ dataDir })
  try {
    db.createProject({ id: 'tide', name: 'tide-table', displayName: '潮汐表', autoDispatch: false })
    db.createTopic({ id: 'tp-fault', projectId: 'atlas', title: '星表导入', autopilot: false })
    db.createTopic({ id: 'tp-tide', projectId: 'tide', title: '港口列表与搜索', autopilot: false })
    for (let i = 0; i < 12; i++) db.createTopic({ id: 'tp-old-' + i, projectId: i % 2 ? 'tide' : 'atlas', title: ['观测清单模板', '月相小组件', '封面与目录', '亮度图例'][i % 4] + ' ' + (i + 1), autopilot: false })
    db.appendTopicMessage('tp-fault', { role: 'system', content: '运行失败：引擎连接中断', meta: { kind: 'run_failed', error: '引擎连接中断', errorCode: 'ENGINE_DISCONNECTED' } })
    db.appendTopicMessage('tp-atlas', { role: 'user', content: '离线星图做到哪一步了？断网时能不能直接打开上次的星区？' })
    db.appendTopicMessage('tp-atlas', { role: 'assistant', content: REPLY })
    db.appendTopicMessage('tp-atlas', { role: 'user', content: '好，先把更新时间补上。' })
    db.updateTodo('td-review', { diffs: [{ path: 'src/atlas/tiles.js', status: 'modified', additions: 12, deletions: 3, hunk: '@@ -1,2 +1,2 @@\n-const cache = null\n+const cache = openCache()\n export default cache\n' }] })
    db.createCard({
      id: 'card-tiles', kind: 'decision', projectId: 'atlas', topicId: 'tp-atlas', title: '离线图块最多存多少？',
      summary: '决定断网时能看多大一片星空，也决定占用多少空间。', recommendation: '先按 128 MB 上线，够存三个星区。',
      questions: [{
        id: 'size', prompt: '缓存上限', why: '存得越多，断网时能看的星区越多。',
        options: [
          { id: 's', label: '128 MB', description: '大约三个星区。', pro: '手机上也放得下', con: '走远了要重新下载', recommended: true },
          { id: 'l', label: '512 MB', description: '大约十二个星区。', pro: '整晚观测不用联网', con: '旧手机可能提示空间不足' },
        ],
      }],
    })
    db.createCard({ id: 'card-note', kind: 'note', projectId: 'atlas', topicId: 'tp-atlas', title: '星等换算说明已经更新' })
    db.saveSchedule({ id: 'sch-week', target: 'topic', topicId: 'tp-atlas', frequency: 'weekly', weekday: 1, hour: 9, minute: 0, enabled: true, nextRunAt: Date.now() + DAY, note: '每周一汇总观测进度' })
    db.saveMemory({ id: 'mem-unit', scope: 'project', scopeId: 'atlas', category: 'convention', title: '星等保留一位小数', content: '列表与图例都保留一位小数，导出时再取整。', status: 'approved' })
    db.saveDocument({ id: 'doc-atlas', title: '离线星图说明', projectId: 'atlas', topicId: 'tp-atlas', kind: 'report', content: `# 离线星图说明\n\n${REPLY}\n\n#### 备注\n\n图块按星区存放。` })
    for (let day = 0; day < 9; day++) {
      for (const [model, share] of [['demo-large', 3], ['demo-small', 1]]) {
        db.recordUsage({ topicId: 'tp-atlas', projectId: 'atlas', agentId: 'agent-builder', harness: 'demo', model, inputTokens: 61_000 * share * (day % 4 + 1), outputTokens: 7_300 * share * (day % 3 + 1), cacheReadTokens: 240_000 * share, recordedAt: Date.now() - day * DAY })
      }
    }
  } finally {
    db.close()
  }
}

const byId = id => `document.querySelector('[data-testid="${id}"]')`
const HOME = '&welcome=0&topic=tp-atlas'

/** Opens a page by name on the current screen size. `page` is what withPhonePage hands over. */
export async function openView(page, name, { locale = 'zh' } = {}) {
  const { evaluate, wait, go } = page
  const click = async expr => { await wait(`!!(${expr})`, expr); await evaluate(`(${expr}).click()`) }
  // Asked after the first load: the blank start page has no viewport meta and is wider than the phone it is on.
  const home = async () => { await go(HOME, locale); return evaluate('innerWidth > 860') }
  const nav = async (id, label, shown) => {
    if (!await home()) { await go('&welcome=0', locale); await openPhonePage(page, id) }
    else await click(`document.querySelector('.ic-sidebar [aria-label="${label}"]')`)
    await wait(`!!document.querySelector('${shown}')`, name)
  }
  await ({
    // A phone starts on the list of topics; the address of a topic opens its chat.
    topics: async () => { await go('&welcome=0', locale); await openPhonePage(page, 'topics'); await wait("!!document.querySelector('.ic-phone-row')") },
    chat: async () => { await go(HOME, locale); await wait("!!document.querySelector('.ic-msg-bubble table')") },
    board: async () => {
      if (!await home()) { await go('&welcome=0', locale); await openPhonePage(page, 'board') }
      await wait(`!!${byId('lane-review')} && !!${byId('todo-card-td-review')}`)
    },
    drawer: async () => {
      await go(`&welcome=0&todo=${locale === 'en' ? 'td-review-en' : 'td-review'}`, locale)
      await wait("!!document.querySelector('.ic-drawer .ic-drawer-note-actions')")
    },
    desk: async () => { await go('&welcome=0&card=card-tiles', locale); await wait("!!document.querySelector('.ic-deck-option-label')") },
    agents: () => nav('agents', 'Agent 团队', '.ic-agent-tile-name'),
    quota: () => nav('quota', '额度与用量', '.ic-usage-kpi-value'),
    knowledge: () => nav('knowledge', '知识库', '.ic-kb-row-title'),
    schedules: () => nav('schedules', '定时调度', '.ic-sched-table'),
    settings: () => nav('settings', '设置', '.ic-set-section-title'),
    more: async () => { await go('&welcome=0', locale); await click(byId('mobile-tab-more')); await wait(`!!${byId('more-sheet')}`) },
    form: async () => { await go(HOME, locale); await click(byId('sidebar-new-btn')); await click(byId('new-menu-todo')); await wait("!!document.querySelector('.ic-modal .ic-label')") },
    search: async () => { await go(HOME, locale); await click(byId('topbar-search-trigger')); await wait(`!!${byId('command-palette-input')}`) },
  })[name]()
}

/**
 * Every piece of text on the page that a person can see: { text, cls, size, left, right, w, clip }. Text for screen
 * readers only (cut down to a pixel) is left out; text in a drawing counts as large as it is drawn. `clip` is how it is
 * cut off: 'x' or 'y' by a box that hides what sticks out, 'ellipsis' where that is on purpose, 'out' where it only
 * reaches past the padding of its own badge or button.
 */
export const TEXTS = `(() => {
  const seen = []
  const add = (el, text, box) => {
    const css = getComputedStyle(el), own = el.getBoundingClientRect()
    let clip = ''
    for (let p = el; p && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p), r = p.getBoundingClientRect()
      if (s.clipPath !== 'none' && r.width <= 2) return
      if (s.overflowX === 'visible' && s.overflowY === 'visible') continue
      if (r.width <= 2 || r.height <= 2) return
      if (s.overflowX === 'hidden' || s.overflowX === 'clip') {
        if (box.right > r.right + 1 || box.left < r.left - 1) clip ||= s.textOverflow === 'ellipsis' ? 'ellipsis' : 'x'
      }
      // Glyphs are about a third smaller than their line box, so a box that is a little lower cuts nothing.
      if ((s.overflowY === 'hidden' || s.overflowY === 'clip') && s.webkitLineClamp === 'none' && Math.min(box.bottom, box.top + parseFloat(css.fontSize) * 1.5) > r.bottom + 3 && box.top < r.bottom) clip ||= 'y'
      if (/auto|scroll/.test(s.overflowX + s.overflowY)) break
    }
    // A badge or button that was squeezed: its text reaches into the padding.
    const inset = side => parseFloat(css['padding' + side]) + parseFloat(css['border' + side + 'Width'])
    if (!clip && css.display !== 'inline' && (box.right > own.right - inset('Right') + 1 || box.left < own.left + inset('Left') - 1 || box.height > own.height + 6)) clip = 'out'
    seen.push({ text: text.slice(0, 40), cls: el.getAttribute('class') || el.parentElement.getAttribute('class') + ' > ' + el.tagName.toLowerCase(), size: Math.round(parseFloat(css.fontSize) * (el.getScreenCTM?.().a ?? 1) * 100) / 100, left: box.left, right: box.right, w: box.width, clip })
  }
  const range = document.createRange()
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  while (walk.nextNode()) {
    const node = walk.currentNode, el = node.parentElement
    if (!node.data.trim() || el.closest('script, style, option, .ic-toast')) continue
    if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue
    range.selectNodeContents(node)
    const box = range.getBoundingClientRect()
    if (box.width && box.height) add(el, node.data.trim(), box)
  }
  for (const el of document.querySelectorAll('input:not([type=checkbox], [type=radio], [type=range], [type=file], [type=color]), textarea, select')) {
    if (el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) add(el, el.value || el.placeholder || el.tagName, el.getBoundingClientRect())
  }
  return seen
})()`
