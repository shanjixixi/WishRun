// Fictional data shared by the phone probes and before/after captures.
import { openCoreDb } from '../../src/core/db.mjs'
import { seedFonts } from './k460-font-scale.mjs'
import { seedMobile } from './k472-mobile.mjs'
import { seedTail } from './k474-copy-tail.mjs'
import { atRest } from './page-at-rest.mjs'
import { openPhonePage } from './phone-page.mjs'

export function seedPolish(dataDir) {
  seedFonts(dataDir)
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ quotaAutoRefreshMin: 0 })
    db.updateProject('atlas', { githubRepo: 'example/star-atlas', defaultBranch: 'main' })
    db.updateTodo('td-review', {
      dependsOn: ['td-plan', 'td-export'],
      diffs: [{ path: 'src/atlas/tiles.js', status: 'modified', additions: 4, deletions: 1,
        hunk: '@@ -1,3 +1,6 @@\n-const cache = null\n+const cache = openCache()\n+const region = lastSky()\n+const tiles = read(region)\n+drawSky(tiles)\n export default cache\n' }],
    })
    db.createCard({
      id: 'card-plan', kind: 'plan', projectId: 'atlas', topicId: 'tp-atlas', todoId: 'td-plan',
      title: '分三步替换旧缓存', summary: '先双写再切读，最后删除旧层。', body: '1. 新增索引\n2. 切换读取\n3. 清理旧层',
      actions: [{ id: 'confirm_plan', label: '确认方案' }, { id: 'request_changes', label: '要求修改' }],
    })
    db.createCard({
      id: 'card-long', kind: 'note', projectId: 'atlas', topicId: 'tp-atlas', title: '观测手册',
      body: Array.from({ length: 25 }, (_, i) => (i + 1) + '. 星区观测记录').join('\n'),
    })
    db.saveSchedule({ id: 'sch-week', frequency: 'daily', note: '每天汇总离线星图进度，列出卡住的任务和需要拍板的事项。' })
    db.appendScheduleRun({ scheduleId: 'sch-week', target: 'topic', targetId: 'tp-atlas', result: 'sent' })
    const agent = db.getAgent('agent-builder')
    const modelConfigs = ['large', 'small'].map(id => ({ id, harness: 'hermes-acp', model: 'demo-' + id }))
    db.saveAgent({ ...agent, description: '负责离线星图与观测记录。', modelConfigs })
    db.recordConfigCooldown({ agentId: agent.id, configId: 'large', category: 'quota_spent', reason: 'quota', failedAt: Date.now() })
  } finally {
    db.close()
  }
}

// 00:00 is one of the widest values in the old proportional clock. Pin it in Beijing time.
export function seedMidnight(dataDir) {
  seedMobile(dataDir, { paused: true })
  const db = openCoreDb({ dataDir })
  try {
    const next = new Date()
    next.setUTCHours(16, 0, 0, 0)
    if (next.getTime() <= Date.now() + 60000) next.setUTCDate(next.getUTCDate() + 1)
    for (const agentId of ['agent-reviewer', 'agent-builder']) {
      db.openQuotaPause({ agentId, configCount: 2, untilMs: next.getTime() })
    }
  } finally {
    db.close()
  }
}

export function seedChat(dataDir) {
  seedTail(dataDir)
  const db = openCoreDb({ dataDir })
  try {
    db.updateTopic('tp-aurora', { brief: { goal: '核对极光观测窗口与天气情况。'.repeat(24) } })
    db.appendTopicMessage('tp-harbor', { role: 'assistant', id: 'wide', content: [
      '### 近岸水深与潮位', '',
      '| 观测站点名称 | 观测时间（北京） | 海面实测水深（米） | 当日最低水位（米） | 观测站编号 |',
      '| --- | --- | --- | --- | --- |', '| 东码头 | 09:00 | 23.4 | 19.2 | EAST-01 |', '| 西航标 | 11:30 | 18.7 | 14.3 | WEST-02 |', '',
      '```js', 'const readings = stations.map(station => station.depthAt(highTide))',
      'const minimum = Math.min(...readings.filter(Number.isFinite))', '```',
    ].join('\n') })
  } finally {
    db.close()
  }
}

// Keep external CLI state out of screenshots. A passing doctor exit code can include warnings.
function install() {
  const request = window.fetch
  window.fetch = async (url, opts) => {
    if (url === '/api/rpc/list-github-repos') return Response.json({ ok: true, result: { ok: true, repos: [], total: 0 } })
    if (url === '/api/rpc/get-diagnostics') {
      const checks = ['Node.js', 'web/dist', 'SQLite', 'Harness', 'CLI'].map((title, i) => ({
        id: 'item-' + i, title, status: i >= 5 - window.warnings ? 'warn' : 'pass',
        summary: i >= 5 - window.warnings ? '可选引擎尚未登录' : title,
      }))
      return Response.json({ ok: true, result: { doctor: { ok: true, checks } } })
    }
    const response = await request(url, opts)
    if (url !== '/api/rpc/get-state' || !response.ok) return response
    const data = await response.json()
    for (const engine of data.result.harnesses || []) {
      engine.status = { state: 'needs-auth', installed: true }
    }
    return Response.json(data)
  }
  window.warnings = 1
  window.one = selector => document.querySelector(selector)
  window.all = selector => [...document.querySelectorAll(selector)]
  window.box = el => el.getBoundingClientRect()
  window.hit = el => {
    const r = box(el)
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
  }

  // The live hit area, including transparent padding outside a swatch.
  const area = el => {
    const b = box(el), extra = getComputedStyle(el, '::after')
    return { x: b.x + b.width / 2, y: b.y + b.height / 2, w: Math.max(b.width, parseFloat(extra.width) || 0), h: Math.max(b.height, parseFloat(extra.height) || 0) }
  }
  // The centre and both ends of each axis must hit this control and no neighbour.
  const target = (el, _, peers) => {
    const { x, y, w, h } = area(el)
    const miss = [[0, 0], [-19, 0], [19, 0], [0, -19], [0, 19]].filter(([a, b]) => !el.contains(document.elementFromPoint(x + a, y + b)))
    const overlap = peers.some(peer => {
      if (peer === el) return false
      const next = area(peer)
      return Math.abs(next.x - x) < (w + next.w) / 2 && Math.abs(next.y - y) < (h + next.h) / 2
    })
    return { ok: w >= 40 && h >= 40 && !overlap && !miss.length, miss, overlap, x, y, w, h }
  }
  /**
   * Every control behind `selector`, in its order. The first one left is scrolled to the middle, and one reading takes
   * in all that can be touched from there. A control only counts as failed where it was in the middle itself.
   */
  window.targets = async selector => {
    const found = []
    let count = 1
    for (let i = 0; i < count; i++) {
      if (found[i]) continue
      const seen = await look(selector, () => {
        all(selector)[i].scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
        return all(selector).map(target)
      })
      count = seen.length
      seen.forEach((one, at) => { if (at === i || one.ok) found[at] ||= one })
    }
    return found
  }
}

export const id = name => '[data-testid="' + name + '"]'
export const shown = selector => 'one(' + JSON.stringify(selector) + ')?.getClientRects().length'
export async function setup(phone) {
  const page = await atRest(phone, install)
  const { evaluate, wait, go, tap } = page
  const open = async (view, { scale = false, locale = 'zh', dark = false } = {}) => {
    const routes = { chat: 'topic=tp-harbor', brief: 'topic=tp-aurora', drawer: 'todo=td-review', plan: 'card=card-plan', long: 'card=card-long', decision: 'card=card-tiles' }
    await go('&welcome=0&' + (routes[view] || ''), locale)
    if (scale) await evaluate(`(() => {
      const root = document.documentElement, css = getComputedStyle(root)
      for (const step of ['xs','sm','md','lg','xl','2xl']) {
        const key = '--fs-' + step
        root.style.setProperty(key, parseFloat(css.getPropertyValue(key)) * 1.3 + 'px')
      }
    })()`)
    if (dark) await evaluate("document.documentElement.dataset.scheme = document.documentElement.dataset.theme = 'dark'")
    if (view === 'palette') await tap(id('topbar-search-trigger'))
    else if (view === 'project') {
      await openPhonePage(page, 'projects')
      await tap(id('sidebar-new-btn'))
      await tap(id('new-menu-project'))
    } else if (!routes[view]) await openPhonePage(page, view)
  }
  const ready = selector => wait(shown(selector), selector)
  return { ...page, ready, open, press: name => tap(id(name)) }
}
