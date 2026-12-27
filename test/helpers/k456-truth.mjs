// #456 Data and page setup shared by the render test and the screenshot script of the honest loading, failure and empty
// states: two projects whose topics must not be mixed up, and RPCs that fail or stay on their way for as long as wanted.
import { openCoreDb } from '../../src/core/db.mjs'

export const FAILURE = '数据库暂时不可用'

export function seedTruth(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'proj-aurora', name: 'aurora-labs', displayName: '极光实验室', autoDispatch: false })
    db.createProject({ id: 'proj-harbor', name: 'harbor-map', displayName: '海图工坊', autoDispatch: false })
    const topic = (id, projectId, title) => db.createTopic({ id, projectId, title, autopilot: false })
    topic('tp-aurora', 'proj-aurora', '观测排期')
    topic('tp-harbor', 'proj-harbor', '近岸水深图层')
    topic('tp-fault', 'proj-harbor', '离线底图导出')
    topic('tp-plain', '', '周报素材')
    db.appendTopicMessage('tp-aurora', { role: 'user', content: '下周的观测窗口帮我排一下。' })
    db.appendTopicMessage('tp-aurora', { role: 'assistant', content: '排好了：周二、周四晚上各一场。' })
    db.appendTopicMessage('tp-harbor', { role: 'user', content: '把近岸水深做成可以开关的图层。' })
    db.appendTopicMessage('tp-harbor', { role: 'assistant', content: '已经拆成两张卡：先做图层开关，再补颜色图例。' })
    db.appendTopicMessage('tp-fault', { role: 'user', content: '导出一份离线底图。' })
    db.appendTopicMessage('tp-fault', { role: 'system', content: '运行失败：引擎连接中断', meta: { kind: 'run_failed', error: '引擎连接中断', errorCode: 'ENGINE_DISCONNECTED' } })
    const todo = (id, projectId, topicId, title, phase) => db.createTodo({ id, projectId, topicId, title, kind: 'research', phase })
    todo('td-layer', 'proj-harbor', 'tp-harbor', '水深图层开关', 'todo')
    todo('td-legend', 'proj-harbor', 'tp-harbor', '水深颜色图例', 'done')
    todo('td-window', 'proj-aurora', 'tp-aurora', '核对观测窗口', 'todo')
    for (const [id, projectId, title] of [['td-old-harbor', 'proj-harbor', '旧版潮汐表'], ['td-old-aurora', 'proj-aurora', '旧版星历']]) {
      todo(id, projectId, '', title, 'done')
      db.updateTodo(id, { archived: true })
    }
    db.createCard({
      id: 'card-layer', kind: 'decision', projectId: 'proj-harbor', topicId: 'tp-harbor', title: '水深图层默认打开吗？', summary: '决定第一次打开地图时看到什么。',
      questions: [{ id: 'q', prompt: '默认状态', options: [{ id: 'on', label: '默认打开' }, { id: 'off', label: '默认关闭' }] }],
    })
    db.createCard({
      id: 'card-window', kind: 'decision', projectId: 'proj-aurora', topicId: 'tp-aurora', title: '周四多云，要不要换到周五？',
      questions: [{ id: 'q', prompt: '改期', options: [{ id: 'keep', label: '保持周四' }, { id: 'move', label: '换到周五' }] }],
    })
    db.saveSchedule({ id: 'sch-weekly', target: 'topic', topicId: 'tp-harbor', frequency: 'weekly', weekday: 1, hour: 9, minute: 0, enabled: true, nextRunAt: Date.now() + 86_400_000, note: '每周一汇总图层进度' })
    db.saveMemory({ id: 'mem-depth', scope: 'project', scopeId: 'proj-harbor', category: 'convention', title: '水深单位统一用米', content: '所有图层与图例的水深都用米，保留一位小数。', status: 'approved' })
    db.saveMemory({ id: 'mem-window', scope: 'project', scopeId: 'proj-aurora', category: 'decision', title: '观测窗口按本地时间记录', content: '排期只写本地时间，导出时再换算。', status: 'approved' })
    db.saveDocument({ id: 'doc-layer', title: '水深图层说明', projectId: 'proj-harbor', topicId: 'tp-harbor', kind: 'report', content: '图层开关与图例的使用说明。' })
  } finally {
    db.close()
  }
}

/**
 * Runs before the page's own scripts. `&fail=a,b` answers these RPCs with 503, `&hold=a,b` keeps them on their way until
 * `k456.release()`. `k456.fail` and `k456.hold` can change later.
 */
export function interceptRpc(failure) {
  const q = new URLSearchParams(location.search)
  const names = key => new Set((q.get(key) || '').split(',').filter(Boolean))
  const gates = []
  const k456 = window.k456 = {
    fail: names('fail'), hold: names('hold'), asked: {},
    release: () => { k456.hold.clear(); for (const open of gates.splice(0)) open() },
    // The live stream breaks and every attempt to open it again fails.
    cut: () => {
      k456.offline = true
      for (const stream of streams) { stream.close(); stream.dispatchEvent(new Event('error')) }
    },
  }
  const streams = []
  const Stream = window.EventSource
  window.EventSource = class extends Stream {
    constructor(url) { super(k456.offline ? '/api/k456-offline' : url); streams.push(this) }
  }
  const fetch0 = window.fetch
  window.fetch = async (...args) => {
    const name = /^\/api\/rpc\/([\w-]+)$/.exec(String(args[0]))?.[1]
    if (name) {
      k456.asked[name] = (k456.asked[name] || 0) + 1
      if (k456.hold.has(name)) await new Promise(open => gates.push(open))
      if (k456.fail.has(name)) return Response.json({ ok: false, error: failure, code: 'K456_UNAVAILABLE' }, { status: 503 })
    }
    return fetch0(...args)
  }
}

/** Installs the setup above on a page that has not loaded the workbench yet. */
export const installIntercept = send => send('Page.addScriptToEvaluateOnNewDocument', { source: `(${interceptRpc})(${JSON.stringify(FAILURE)})` })
