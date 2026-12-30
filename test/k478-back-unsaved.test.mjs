// @tier render @area shell settings topics board quota knowledge schedules
// #478 Back is a real history traversal. Taps are measured and delivered by Chromium, including over the floating bar.
import assert from 'node:assert/strict'
import { openCoreDb } from '../src/core/db.mjs'
import { settleFrames } from './helpers/deterministic.mjs'
import { atRest } from './helpers/page-at-rest.mjs'
import { gone, shows, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const skip = !findChromium() && '未找到 Chromium 或 Chrome'
const sel = id => `[data-testid="${id}"]`
const el = selector => `document.querySelector(${JSON.stringify(selector)})`
const depth = 'history.state?.icDepth'
const view = id => `!!document.querySelector('[data-view-panel="${id}"]')`
const board = "document.querySelector('.ic-workbench')?.dataset.phonePanel === 'board'"
const chat = `${shows('chat-back')} && new URL(location.href).searchParams.get('topic') === 'moon'`
const leave = 'confirm-leave-dirty-view'
const discard = 'confirm-discard-changes'
const prompt = sel('input-agent-system-prompt')
const scheduleNote = sel('schedule-modal') + ' input[placeholder]:not(.ic-mono)'
const draft = '保留上次观测的星区。'

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true, quotaAutoRefreshMin: 0 })
    db.createProject({ id: 'atlas', name: 'star-atlas', displayName: '星图手册', autoDispatch: false })
    db.saveAgent({ id: 'weaver', name: '织光 · 月相日历与离线星图数据校对员', role: 'builder' })
    db.createTopic({ id: 'moon', title: '月相日历', projectId: 'atlas' })
    db.appendTopicMessage('moon', { role: 'user', content: '今晚观星，能在日历上标出月相吗？' })
    db.appendTopicMessage('moon', { role: 'assistant', content: '可以。我会在每天的日期旁画出月相，点开日期还能查看月出和月落时间。' })
    db.createTopic({ id: 'other', title: '星图配色', projectId: 'atlas' })
    db.createTodo({ id: 'one', title: '在日历中显示月相', projectId: 'atlas', topicId: 'moon', kind: 'research', phase: 'todo' })
    db.saveMemory({ scope: 'global', title: '观测记录', content: '保留观测地点。', status: 'approved' })
    db.saveQuotaProvider({ id: 'demo', provider: 'kimi', label: '观测站', enabled: false })
  } finally {
    db.close()
  }
}

function check(name, body) {
  renderTest('#478 ' + name, { skip, timeout: 110_000 }, signal => withPhonePage(signal, seed, async phone => {
    const page = await atRest(phone)
    const { evaluate, send, tap, key, size, go, wait, look } = page
    const press = id => tap(sel(id))
    const tab = id => press('mobile-tab-' + id)
    const more = async id => {
      await tab('more')
      await press('more-' + id)
      await wait(`${view(id)} && ${gone('more-sheet')}`, 'more: ' + id)
    }
    const load = async (width = 390, height = 844, query = '') => {
      await size(width, height)
      await go('&welcome=0' + query)
    }
    const back = () => evaluate('history.back()')
    const Escape = () => key('Escape')
    const type = async (selector, text = draft, wait = page.wait) => {
      await wait(`!!${el(selector)}`, selector)
      await evaluate(`(e => { e.scrollIntoView({ block: 'center' }); e.focus(); e.select() })(${el(selector)})`)
      if (text) await send('Input.insertText', { text })
      else await key('Backspace', 8)
      await wait(`${el(selector)}?.value === ${JSON.stringify(text)}`, selector + ' typed')
    }
    const bottom = async () => {
      const pane = el(sel('agents-view'))
      assert.ok(await look(sel('agents-view'), `(e => e.scrollTop > 0 && e.scrollHeight - e.scrollTop - e.clientHeight < 1)(${pane})`, `${pane}.scrollTop = 100000`))
    }
    const agent = async () => {
      await tab('agents')
      await press('agent-list-item-weaver')
      await wait(`${shows('btn-delete-agent-trigger')} && ${depth} === 1`, 'agent')
      await bottom()
    }
    /** The question is on top with the focus on its cancel button. A tap on it waits for it to come to rest. */
    const asked = (id, level) => wait(`${shows(id)} && ${depth} === ${level} && document.activeElement === ${el(sel(id + '-cancel'))}`, id + ' focused on cancel')
    await body({ ...page, poll: phone.wait, load, press, tab, more, back, Escape, type, bottom, agent, asked })
  }))
}

check('团队在页尾改字后按返回，取消保留原稿，确认才回到团队列表', async ({ load, agent, type, bottom, back, wait, asked, press, evaluate }) => {
  await load()
  await agent()
  await press('agent-policy-toggle')
  await type(prompt)
  await bottom()
  await back()
  await wait("!!document.querySelector('[role=alertdialog], .ic-agent-leave-confirm')")
  assert.equal(await evaluate("!!document.querySelector('.ic-agent-leave-confirm')"), false)
  await asked(leave, 2)
  await press(leave + '-cancel')
  await wait(`${gone(leave)} && ${depth} === 1`)
  assert.equal(await evaluate(el(prompt) + '.value'), draft)
  await back()
  await asked(leave, 2)
  await press(leave + '-confirm')
  await wait(`${shows('agents-overview')} && ${depth} === 0`)
  await press('agent-list-item-weaver')
  await press('agent-policy-toggle')
  await wait(shows('input-agent-system-prompt'))
  assert.equal(await evaluate(el(prompt) + '.value'), '')
})

// The bar in the page that used to ask before a dialog did.
const INLINE = "!!document.querySelector('.ic-delete-confirm-bar')"
// The question where it can be tapped: the whole button on the screen, over the bar, and nothing on top of it.
const ASKED = `(() => {
  const button = ${el(sel('confirm-delete-agent-confirm'))}
  const r = button.getBoundingClientRect(), target = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
  const bar = document.querySelector('.ic-tabbar').getBoundingClientRect()
  return { top: r.top, bottom: r.bottom, whole: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight,
    own: target?.closest('button') === button, bar: r.bottom > bar.top || !!target?.closest('.ic-tabbar'),
    inline: ${INLINE}, text: ${el(sel('confirm-delete-agent'))}.innerText }
})()`

/** In the page: deletions are counted, and answered when the test says so. */
function holdDeletes() {
  const original = window.fetch
  window.deletes = []
  window.fetch = (url, opts) => {
    if (url !== '/api/rpc/delete-agent') return original(url, opts)
    window.deletes.push(JSON.parse(opts.body).input.id)
    return new Promise(resolve => { window.release = () => resolve(Response.json({ ok: true, result: { deleted: true } })) })
  }
}

check('删除 Agent 的确认键没有被底栏遮挡，取消、Esc、返回都不删，确认只发一次请求', async ({ load, agent, press, evaluate, wait, look, asked, back, Escape }) => {
  const id = 'confirm-delete-agent'
  const cancel = () => press(id + '-cancel')
  for (const [width, height] of [[390, 844], [375, 667], [320, 568]]) {
    await load(width, height)
    await agent()
    await evaluate(`(${holdDeletes})()`)
    const open = async how => {
      const where = `${width}×${height} ${how}`
      await press('btn-delete-agent-trigger')
      await wait("!!document.querySelector('[role=alertdialog], .ic-delete-confirm-bar')", where)
      assert.equal(await evaluate(INLINE), false, where)
      await asked(id, 2)
      const hit = await look(sel(id), ASKED)
      assert.ok(hit.whole && hit.own && !hit.bar && !hit.inline, `${where} ${JSON.stringify(hit)}`)
      assert.match(hit.text, /织光/)
    }
    for (const close of [cancel, Escape, back]) {
      await open(close.name)
      await close()
      const deletes = await wait(`${gone(id)} && ${depth} === 1 && ${shows('agents-detail-pane')} && window.deletes`, `${width} ${close.name}`)
      assert.deepEqual(deletes, [], close.name)
    }
    await open('confirm')
    await press(id + '-confirm')
    await wait('!!window.release')
    await evaluate(`${el(sel(id + '-confirm'))}.click(); window.release()`)
    await wait(`${shows('agents-overview')} && ${depth} === 0`)
    assert.deepEqual(await evaluate('window.deletes'), ['weaver'])
  }
})

// Where the form is, what opens it, the field to type into, and its own close button.
const FORMS = [
  ['添加记忆', 'knowledge', 'kb-btn-add-memory', sel('kb-memory-modal') + ' textarea', sel('kb-memory-modal') + ' .ic-modal-head button'],
  ['新建定时', 'schedules', 'btn-new-schedule', scheduleNote, sel('schedule-modal') + ' .ic-modal-foot button'],
  ['编辑额度', 'quota', 'quota-provider-edit-demo', sel('quota-form-label'), sel('quota-provider-modal') + ' .ic-modal-head button'],
  ['追发指令', 'board', 'todo-card-one', sel('drawer-note'), sel('drawer-close')],
]

for (const [name, page, trigger, field, close] of FORMS) {
  check(name + '未改直接关，有改动时返回只关一层，取消保留，确认丢弃', async ({ load, more, tab, press, wait, evaluate, type, back, Escape, asked, tap }) => {
    await load()
    if (page === 'quota' || page === 'board') await tab(page)
    else await more(page)
    const level = await evaluate(depth)
    const value = el(field) + '.value'
    const open = async () => {
      await press(trigger)
      await wait(`!!${el(field)} && ${depth} === ${level + 1}`, name + ' open')
      return evaluate(value)
    }
    const closed = () => wait(`!${el(field)} && ${depth} === ${level} && ${gone(discard)}`, name + ' closed')
    const x = () => tap(close)
    const cancel = () => press(discard + '-cancel')

    const original = await open()
    await back()
    await closed()
    await open()
    await type(field)
    // Every way to leave asks first, and every way to answer "keep it" leaves the form as it was.
    for (const [ask, keep] of [[back, back], [Escape, cancel], [x, Escape]]) {
      const how = `${name} ${ask.name} → ${keep.name}`
      await ask()
      await wait(`!${el(field)} || ${shows(discard)}`, how)
      assert.ok(await evaluate(shows(discard)), how + ': closed without asking')
      await asked(discard, level + 2)
      await keep()
      await wait(`${gone(discard)} && ${depth} === ${level + 1}`, how)
      assert.equal(await evaluate(value), draft, how)
    }
    await back()
    await asked(discard, level + 2)
    await press(discard + '-confirm')
    await closed()
    assert.equal(await open(), original)
  })
}

check('定时表单的首帧晚于返回确认，焦点仍停在取消', async ({ load, more, type, back, evaluate, wait, poll }) => {
  await load()
  await more('schedules')
  await wait(shows('btn-new-schedule'))
  // Reproduce opening the form, typing and pressing back before its deferred initial focus runs.
  await evaluate(`(() => {
    const frame = window.requestAnimationFrame, pending = []
    window.requestAnimationFrame = fn => -pending.push(fn)
    window.resumeFrames = () => {
      window.requestAnimationFrame = frame
      pending.forEach(fn => frame(fn))
    }
    ${el(sel('btn-new-schedule'))}.click()
  })()`)
  // The waits of the page itself need its frames: ask from here while they are held.
  await poll(`${shows('schedule-modal')} && ${depth} === 2`)
  await type(scheduleNote, draft, poll)
  await back()
  const focus = `document.activeElement === ${el(sel(discard + '-cancel'))}`
  await poll(`${shows(discard)} && ${depth} === 3 && ${focus}`)
  await evaluate('window.resumeFrames()')
  await settleFrames(evaluate, 3)
  assert.ok(await evaluate(focus), await evaluate('document.activeElement.outerHTML.slice(0, 140)'))
})

check('编辑已有记忆以打开时为准，确认在编辑框和详情之上', async ({ load, more, tap, type, wait, back, asked, press }) => {
  await load()
  await more('knowledge')
  await tap('[data-memory-id] .ic-kb-row')
  const edit = () => tap('.ic-kb-actions button:has(.lucide-pencil)')
  const field = sel('kb-memory-modal') + ' textarea'
  const detail = `${shows('kb-detail-drawer')} && ${gone('kb-memory-modal')} && ${depth} === 2`
  await edit()
  await wait(`${el(field)}?.value === '保留观测地点。' && ${depth} === 3`)
  await type(field, '')
  await back()
  await asked(discard, 4)
  await press(discard + '-confirm')
  await wait(detail)
  await edit()
  await wait(`${el(field)}?.value === '保留观测地点。' && ${depth} === 3`)
  await back()
  await wait(detail)
  await back()
  await wait(`${gone('kb-detail-drawer')} && ${depth} === 1 && ${view('knowledge')}`)
})

check('更多返回原聊天、看板和团队，设置保留保存条，子页和弹窗先返回', async ({ load, press, tab, more, wait, type, back, asked, evaluate }) => {
  await load()
  await press('mobile-topic-moon')
  await wait(`${chat} && ${depth} === 1`)
  await more('settings')
  await press('settings-tab-security')
  await type(sel('input-retention-days'), '35')
  await wait(shows('settings-savebar'))
  assert.ok(await evaluate(`${depth} > 0`), 'settings must handle back')
  await back()
  await asked(leave, 3)
  await press(leave + '-cancel')
  await wait(`${gone(leave)} && ${depth} === 2 && ${shows('settings-savebar')}`)
  assert.equal(await evaluate(el(sel('input-retention-days')) + '.value'), '35')
  await press('more-page-back')
  await asked(leave, 3)
  await press(leave + '-confirm')
  await wait(`${chat} && ${depth} === 1`)
  await more('settings')
  await press('settings-tab-diagnostics')
  await wait(`${shows('btn-settings-back-from-advanced')} && ${depth} === 3`)
  await back()
  await wait(`${gone('btn-settings-back-from-advanced')} && ${view('settings')} && ${depth} === 2`)
  await back()
  await wait(`${chat} && ${depth} === 1`)
  await back()
  await wait(`${shows('mobile-home')} && ${depth} === 0`)
  // A root tab, the pages opened on top of it, and what each step back shows. The last step is the button of the page.
  const agents = shows('agents-overview')
  const button = () => press('more-page-back')
  for (const [root, shown, pages, steps] of [
    ['board', board, ['knowledge'], [[back, board, 0]]],
    ['agents', agents, ['schedules'], [[back, agents, 0]]],
    ['quota', view('quota'), ['settings', 'schedules'], [[back, view('settings'), 1], [button, view('quota'), 0]]],
  ]) {
    await tab(root)
    await wait(`${shown} && ${depth} === 0`, root)
    for (const page of pages) await more(page)
    for (const [leave, expected, level] of steps) {
      await leave()
      await wait(`${expected} && ${depth} === ${level}`, `${root}: ${leave.name} to ${level}`)
    }
  }
})

check('嵌套的更多页保留知识库页签、团队成员，横竖屏切换不丢来源', async ({ load, agent, more, press, wait, back, size }) => {
  await load()
  await agent()
  await more('knowledge')
  await press('kb-tab-documents')
  await more('settings')
  await size(980, 560)
  await wait(gone('mobile-tabbar'))
  await size(390, 844)
  await wait(`${shows('more-page-back')} && ${depth} === 3`)
  await back()
  await wait(`${el(sel('kb-tab-documents'))}?.ariaSelected === 'true' && ${depth} === 2`)
  await back()
  await wait(`${el(sel('input-agent-name'))}?.value.startsWith('织光') && ${depth} === 1`)
  await back()
  await wait(`${shows('agents-overview')} && ${depth} === 0`)
})

check('桌面团队同样确认，打开和关闭都不新增历史', async ({ size, go, send, tap, wait, press, key, type, evaluate }) => {
  await size(1280, 800)
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  await go('&welcome=0', 'en')
  const length = await evaluate('history.length')
  await tap('.ic-sb-foot button:has([data-brand-icon="agents"])')
  await press('agent-list-item-weaver')
  await type(prompt)
  await press('btn-agent-back')
  await wait(`document.activeElement === ${el(sel(leave + '-cancel'))}`)
  await key('Escape')
  await wait(gone(leave))
  assert.equal(await evaluate(el(prompt) + '.value'), draft)
  await press('btn-agent-back')
  await press(leave + '-confirm')
  await wait(shows('agents-overview'))
  assert.equal(await evaluate('history.length'), length)
})

check('切主标签清空更多来源，无来源时落在话题列表，下一次返回交还浏览器', async ({ load, send, press, tab, more, wait, back, evaluate }) => {
  // A same-document entry outside the app's stack lets us observe the browser taking over without closing the test page.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `{
    const url = new URL(location.href)
    history.replaceState({ previous: true }, '', '#previous')
    history.pushState(null, '', url)
    const view = url.searchParams.get('resume')
    if (view) sessionStorage.setItem('infinite-code:resume', JSON.stringify({ view, at: Date.now() }))
  }` })
  await load()
  for (const id of ['board', 'agents', 'quota', 'topics']) {
    await tab(id)
    await wait(`${el(sel('mobile-tab-' + id))}?.ariaCurrent === 'page' && ${depth} === 0`)
  }
  await press('mobile-topic-moon')
  await wait(chat)
  await more('settings')
  await wait(`${depth} === 2`)
  await tab('board')
  await wait(`${board} && ${depth} === 0`)
  await back()
  await wait('history.state?.previous')
  assert.ok(await evaluate(board))
  for (const id of ['settings', 'knowledge', 'schedules']) {
    await load(390, 844, '&resume=' + id)
    await wait(`${view(id)} && ${depth} === 1`)
    await back()
    await wait(`${shows('mobile-home')} && ${depth} === 0`)
    await back()
    await wait('history.state?.previous')
    assert.ok(await evaluate(shows('mobile-home')))
  }
})
