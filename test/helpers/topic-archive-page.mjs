// A sidebar whose topics have schedules of every kind, and the tools to archive them. Shared by the render test and by
// screenshot scripts, so it relies only on test ids that the sidebar has always had. Fixture data is fictional.
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { openCoreDb } from '../../src/core/db.mjs'
import { waitCssSettled } from './deterministic.mjs'

export const ASK = '[data-testid=confirm-archive-topic-schedules]'

/** Topics: tide (own schedule), dock (on its card), mixed (five of both), quiet and idle (only ones that are off), plain, old. */
export function seedTopicSchedules(dataDir) {
  const db = openCoreDb({ dataDir })
  const now = Date.now()
  const due = days => now + days * 86_400_000 // no two of a topic's on the same day: the dialog lists the next one first
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'harbor', name: '港湾地图', autoDispatch: false })
    const topic = (id, title) => db.createTopic({ id, projectId: 'harbor', title, autopilot: false })
    const card = (id, topicId, title) => db.createTodo({ id, projectId: 'harbor', topicId, title, kind: 'research', phase: 'todo' })
    const on = (id, target, rule) => db.saveSchedule({ id, projectId: 'harbor', enabled: true, ...target, ...rule })

    topic('tp-old', '旧版海图')
    on('sch-old', { target: 'topic', topicId: 'tp-old' }, { frequency: 'daily', hour: 7, nextRunAt: due(1) })
    db.setTopicArchived('tp-old', true)

    topic('tp-plain', '海图校对')
    topic('tp-quiet', '开港提醒')
    on('sch-quiet', { target: 'topic', topicId: 'tp-quiet' }, { frequency: 'once', runAtIso: '2026-01-05T09:00', enabled: false, lastStatus: 'triggered' })

    topic('tp-idle', '旧航道巡视')
    card('td-idle', 'tp-idle', '核对旧航道水深')
    on('sch-idle', { target: 'topic', topicId: 'tp-idle' }, { frequency: 'daily', hour: 10, enabled: false })
    on('sch-idle-card', { todoId: 'td-idle' }, { frequency: 'weekly', weekday: 2, hour: 14, enabled: false })

    topic('tp-mixed', '航标巡检')
    card('td-lamp', 'tp-mixed', '核对灯质与周期')
    card('td-buoy', 'tp-mixed', '补拍北侧浮标')
    on('sch-m1', { todoId: 'td-lamp' }, { frequency: 'daily', hour: 6, nextRunAt: due(1) })
    on('sch-m2', { todoId: 'td-buoy' }, { frequency: 'hourly', minute: 15, nextRunAt: due(2) })
    on('sch-m3', { todoId: 'td-buoy' }, { frequency: 'weekly', weekday: 5, hour: 17, nextRunAt: due(3) })
    on('sch-m4', { target: 'topic', topicId: 'tp-mixed' }, { frequency: 'weekly', weekday: 1, hour: 9, note: '汇总上周的巡检记录', nextRunAt: due(4) })
    on('sch-m5', { target: 'topic', topicId: 'tp-mixed' }, { frequency: 'daily', hour: 8, minute: 30, note: '检查有没有熄灭的航标', nextRunAt: due(1) })

    topic('tp-dock', '泊位排期')
    card('td-dock', 'tp-dock', '更新泊位表')
    on('sch-dock', { todoId: 'td-dock' }, { frequency: 'weekly', weekday: 3, hour: 18, minute: 30, nextRunAt: due(2) })

    topic('tp-tide', '潮汐巡检')
    on('sch-tide', { target: 'topic', topicId: 'tp-tide' }, { frequency: 'daily', hour: 9, note: '核对今日潮位', nextRunAt: due(1) })
  } finally {
    db.close()
  }
  // Made within a millisecond. Apart, their order is the same every time.
  const raw = new DatabaseSync(join(dataDir, 'infinite-code.sqlite'))
  raw.exec('UPDATE topics SET updated_at = updated_at + rowid * 1000')
  raw.close()
}

// Runs in the page. Keeps what it asks of the kernel, and every time the dialog shows up, however short.
function watch() {
  const before = window.fetch
  Object.assign(window, { asked: 0, calls: [], hold: {}, broken: {}, noSnapshotSchedules: location.search.includes('stale=1') })
  window.fetch = async (...args) => {
    const name = /\/api\/rpc\/([\w-]+)$/.exec(String(args[0]))?.[1]
    if (name) window.calls.push([name, JSON.parse(args[1].body).input])
    if (window.hold[name]) await window.hold[name].promise
    if (window.broken[name]) return Response.json({ ok: false, error: 'out of order' }, { status: 500 })
    const res = await before(...args)
    if (name !== 'get-state' || !window.noSnapshotSchedules || !res.ok) return res
    const data = await res.json()
    data.result.schedules = []
    return Response.json(data)
  }
  new MutationObserver(list => {
    for (const { addedNodes } of list) for (const node of addedNodes) if (node.querySelector?.('[data-testid=confirm-archive-topic-schedules]')) window.asked++
  }).observe(document, { childList: true, subtree: true })
}

/** The tools of `withPhonePage` for archiving from the sidebar. */
export async function archivePage({ send, evaluate, wait, tap, size }, signal) {
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${watch})()` })
  const row = id => `[data-testid=topic-row-${id}]`
  const mouse = (at, button) => Promise.all(['mousePressed', 'mouseReleased'].map(type => send('Input.dispatchMouseEvent', { type, ...at, button, clickCount: 1 })))
  const tools = {
    row, mouse,
    /** A real right click on the row. */
    async menu(id) {
      await waitCssSettled(evaluate, row(id), { signal })
      const at = await wait(`(r => r && { x: Math.round(r.x + 60), y: Math.round(r.y + r.height / 2) })(document.querySelector('${row(id)}')?.getBoundingClientRect())`, `row ${id}`)
      await mouse(at, 'right')
      await waitCssSettled(evaluate, '[data-testid=topic-ctx-archive]', { signal })
    },
    async archive(id) {
      await tools.menu(id)
      await tap('[data-testid=topic-ctx-archive]')
    },
    /** What the dialog shows, once it stands still. */
    async dialog() {
      await wait(`!!document.querySelector('${ASK}[data-presence=open]')`, 'the dialog')
      await waitCssSettled(evaluate, ASK, { signal })
      return evaluate(`(box => ({
        title: box.querySelector('.ic-confirm-title').textContent,
        message: box.querySelector('.ic-confirm-message').firstChild.textContent,
        lines: [...box.querySelectorAll('.ic-confirm-detail > div')].map(el => el.textContent),
        buttons: [...box.querySelectorAll('.ic-modal-foot button')].map(el => el.innerText.trim()),
        focus: document.activeElement.dataset.testid,
      }))(document.querySelector('${ASK}'))`)
    },
    closed: () => wait(`!document.querySelector('${ASK}')`, 'the dialog is gone'),
    /** Inputs of every call of this name so far. */
    calls: name => evaluate(`window.calls.filter(call => call[0] === '${name}').map(call => call[1])`),
    hold: name => evaluate(`void (window.hold['${name}'] = Promise.withResolvers())`),
    release: name => evaluate(`window.hold['${name}'].resolve(), void delete window.hold['${name}']`),
    desktop: () => size(1440, 900),
  }
  return tools
}
