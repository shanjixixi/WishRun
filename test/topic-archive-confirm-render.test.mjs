// @tier render @area topics schedules
// Archiving a topic from the sidebar while enabled schedules still point at it: asked first, in a real browser.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createCoreEngine } from '../src/core/index.mjs'
import { settleFrames, waitCssSettled } from './helpers/deterministic.mjs'
import { drawerOpen, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest, rpc } from './helpers/real-render.mjs'
import { useWideFont } from './helpers/render-matrix.mjs'
import { tempDir } from './helpers/temp-dir.mjs'
import { ASK, archivePage, seedTopicSchedules } from './helpers/topic-archive-page.mjs'

const skip = !findChromium() && 'no Chromium'
const [cancel, confirm] = ['cancel', 'confirm'].map(name => ASK.replace(']', `-${name}]`))
const archived = async (kernel, id) => (await rpc(kernel.base, 'list-topics-page', { includeArchived: true })).result.topics.find(t => t.id === id).archived

/** `body` gets the page tools and archivePage()'s, on a desktop window with the sidebar loaded. */
const sidebarTest = (name, body, query = '') => renderTest(name, { skip, timeout: 110_000 }, signal => withPhonePage(signal, seedTopicSchedules, async page => {
  const a = await archivePage(page, signal)
  await a.desktop()
  await page.go('&welcome=0&topic=tp-plain' + query)
  await body({ ...page, ...a })
}))

test('what the dialog promises is what the kernel does', async t => {
  const { root, defer } = tempDir(t, 'ic-topic-archive-')
  const quiet = { info() {}, warn() {}, error() {}, debug() {} }
  const engine = createCoreEngine({ dataDir: root + '/data', workspaceDir: root + '/ws', log: quiet })
  defer(() => engine.dispose())
  const { topic } = await engine.dispatchRpc('create-topic', { title: '潮汐巡检' })
  const { project } = await engine.dispatchRpc('add-project', { name: 'harbor', defaultBranch: 'main' })
  const { todo } = await engine.dispatchRpc('create-todo', { projectId: project.id, title: '导出海图', kind: 'research', spec: 'x', topicId: topic.id })
  const far = { frequency: 'once', runAtIso: '2099-01-05T09:00' }
  await engine.dispatchRpc('save-schedule', { target: 'topic', topicId: topic.id, ...far })
  await engine.dispatchRpc('save-schedule', { target: 'card', todoId: todo.id, ...far })
  const enabled = async () => Object.fromEntries((await engine.dispatchRpc('list-schedules', {})).schedules.map(s => [s.target, s.enabled]))
  await engine.dispatchRpc('archive-topic', { topicId: topic.id, archived: true })
  await engine.tickSchedules(Date.now())
  assert.deepEqual(await enabled(), { topic: false, card: true }, 'off at once, years before it is due; the card keeps its schedule')
  await engine.dispatchRpc('archive-topic', { topicId: topic.id, archived: false })
  await engine.tickSchedules(Date.now())
  assert.deepEqual(await enabled(), { topic: false, card: true }, 'restoring does not switch it on again')
})

sidebarTest('a topic with its own schedule: nothing is sent until the user says so', async ({ evaluate, wait, tap, key, mouse, row, archive, dialog, closed, calls, kernel }) => {
  await archive('tp-tide')
  assert.deepEqual(await dialog(), {
    title: '归档话题？',
    message: '话题「潮汐巡检」有 1 条已启用的定时。归档后会自动停用，不再唤醒这个话题；恢复话题后需要手动重新启用。',
    lines: ['话题定时 · 每天 09:00 · 核对今日潮位'],
    buttons: ['取消', '仍要归档'],
    focus: 'confirm-archive-topic-schedules-cancel',
  })
  assert.equal(await evaluate(`document.querySelector('${confirm}').classList.contains('primary') && !!document.querySelector('${ASK} .ic-confirm-icon.primary')`), true)

  const ways = {
    cancel: () => tap(cancel),
    Escape: () => key('Escape'),
    backdrop: () => mouse({ x: 8, y: 450 }, 'left'),
  }
  for (const [name, leave] of Object.entries(ways)) {
    if (name !== 'cancel') {
      await archive('tp-tide')
      await dialog()
    }
    await leave()
    await closed()
    await settleFrames(evaluate, 4)
    assert.deepEqual(await calls('archive-topic'), [], name)
    assert.equal(await archived(kernel, 'tp-tide'), false, name)
  }
  assert.equal(await evaluate('window.asked'), 3)

  await archive('tp-tide')
  await dialog()
  await tap(confirm)
  await wait(`!document.querySelector('${row('tp-tide')}')`, 'the row is gone')
  await closed()
  assert.deepEqual(await calls('archive-topic'), [{ topicId: 'tp-tide', archived: true }])
  assert.equal(await archived(kernel, 'tp-tide'), true)
  await wait("[...document.querySelectorAll('.ic-toast.success')].some(el => el.textContent.includes('已归档话题「潮汐巡检」'))", 'the toast')
})

sidebarTest('schedules on cards and both kinds together: each says what happens to it', async ({ key, archive, dialog, closed, calls }) => {
  await archive('tp-dock')
  const card = await dialog()
  assert.equal(card.message, '话题「泊位排期」下的任务卡有 1 条已启用的定时。归档后到点仍会执行，但执行结果不会再唤醒这个话题。')
  assert.match(card.lines.join(), /^任务卡定时 · 每周三 18:30 · #\d+ 更新泊位表$/)
  await key('Escape')
  await closed()

  await archive('tp-mixed')
  const both = await dialog()
  assert.match(both.message, /^话题「航标巡检」有 5 条已启用的定时。归档后，2 条话题定时会自动停用.*；3 条任务卡定时到点仍会执行/)
  assert.deepEqual(both.lines.map(line => line.replace(/#\d+/, '#n')), [
    '话题定时 · 每天 08:30 · 检查有没有熄灭的航标', '话题定时 · 每周一 09:00 · 汇总上周的巡检记录', '任务卡定时 · 每天 06:00 · #n 核对灯质与周期', '……等共 5 条已启用定时',
  ])
  await key('Escape')
  await closed()
  assert.deepEqual(await calls('archive-topic'), [])
})

sidebarTest('nothing enabled, and restoring: no dialog at all', async ({ evaluate, wait, tap, row, archive, calls, kernel }) => {
  for (const id of ['tp-plain', 'tp-quiet']) {
    await archive(id)
    await wait(`!document.querySelector('${row(id)}')`, `${id} is gone`)
    assert.equal(await archived(kernel, id), true)
  }
  const asked = (await calls('list-schedules')).length
  assert.equal(asked, 2)
  await tap('[data-testid=topic-show-archived]')
  await tap('[data-testid=topic-restore-tp-old]') // its schedule is still enabled: no scheduler runs here
  await wait(`document.querySelector('${row('tp-old')}') && !document.querySelector('[data-testid=topic-restore-tp-old]')`, 'restored')
  assert.equal(await archived(kernel, 'tp-old'), false)
  assert.equal((await calls('list-schedules')).length, asked, 'restoring does not even look')
  assert.deepEqual(await calls('archive-topic'), [
    { topicId: 'tp-plain', archived: true }, { topicId: 'tp-quiet', archived: true }, { topicId: 'tp-old', archived: false },
  ])
  assert.equal(await evaluate('window.asked'), 0)
})

sidebarTest('the kernel is asked first and the snapshot stands in when it does not answer', async ({ evaluate, tap, key, go, archive, dialog, closed, calls }) => {
  await evaluate("window.broken['list-schedules'] = true")
  await archive('tp-tide')
  assert.deepEqual((await dialog()).lines, ['话题定时 · 每天 09:00 · 核对今日潮位'])
  assert.equal((await calls('list-schedules')).length, 1)
  await tap(cancel)
  await closed()

  // A kernel that takes too long: the wait is over at once here, and the real request is given up with it.
  await evaluate("window.broken = {}, void (AbortSignal.timeout = ms => (window.patience = ms, AbortSignal.abort()))")
  await archive('tp-tide')
  assert.deepEqual((await dialog()).lines, ['话题定时 · 每天 09:00 · 核对今日潮位'])
  assert.equal(await evaluate('window.patience'), 5000)
  await tap(cancel)
  await closed()
  assert.deepEqual(await calls('archive-topic'), [])

  await go('&welcome=0&topic=tp-plain&stale=1') // a snapshot without the schedule, as from before it was made
  await archive('tp-tide')
  assert.deepEqual((await dialog()).lines, ['话题定时 · 每天 09:00 · 核对今日潮位'])
  await key('Escape')
  await closed()
  assert.deepEqual(await calls('archive-topic'), [])
})

sidebarTest('only schedules that are off and no answer from the kernel: archived without a question', async ({ evaluate, wait, row, archive, calls, kernel }) => {
  // An answer from the kernel has no schedules that are off. The snapshot has them all: one that ran once, two switched off by hand.
  const { schedules } = (await rpc(kernel.base, 'get-state', {})).result
  assert.deepEqual(['sch-quiet', 'sch-idle', 'sch-idle-card'].map(id => schedules.find(s => s.id === id)?.enabled), [false, false, false])

  const silence = {
    'tp-quiet': "window.broken['list-schedules'] = true",
    'tp-idle': "window.broken = {}, void (AbortSignal.timeout = () => AbortSignal.abort())",
  }
  for (const [id, begin] of Object.entries(silence)) {
    await evaluate(begin)
    await archive(id)
    await wait(`window.asked > 0 || !document.querySelector('${row(id)}')`, `${id} is gone, or asked about`)
    assert.equal(await evaluate('window.asked'), 0, `${id}: no dialog`)
    assert.equal(await archived(kernel, id), true, id)
  }
  assert.equal((await calls('list-schedules')).length, 2, 'the kernel was asked both times')
  assert.deepEqual(await calls('archive-topic'), [{ topicId: 'tp-quiet', archived: true }, { topicId: 'tp-idle', archived: true }])
})

sidebarTest('clicking again while the first click is checking or saving does nothing', async ({ evaluate, wait, tap, row, archive, dialog, closed, calls, hold, release }) => {
  await hold('list-schedules')
  await archive('tp-tide')
  await archive('tp-tide')
  await settleFrames(evaluate, 4)
  assert.equal((await calls('list-schedules')).length, 1)
  await release('list-schedules')
  await dialog()
  await hold('archive-topic')
  await tap(confirm)
  await closed()
  await archive('tp-tide')
  await settleFrames(evaluate, 4)
  assert.equal((await calls('list-schedules')).length, 1)
  await release('archive-topic')
  await wait(`!document.querySelector('${row('tp-tide')}')`, 'the row is gone')
  assert.equal((await calls('archive-topic')).length, 1)
  assert.equal(await evaluate('window.asked'), 1)
})

renderTest('on a phone and in English the whole dialog is on screen and its buttons can be pressed', { skip, timeout: 110_000 }, signal => withPhonePage(signal, seedTopicSchedules, async page => {
  const { evaluate, wait, size, go, tap } = page
  const { row, dialog, closed, calls } = await archivePage(page, signal)
  await size(390, 844)
  for (const [locale, want] of [['zh', ['取消', '仍要归档']], ['en', ['Cancel', 'Archive anyway']]]) {
    await go('&welcome=0&topic=tp-plain', locale)
    await tap('.ic-chat-header .ic-mobile-menu-btn')
    await wait(drawerOpen)
    await tap('[data-testid=topic-more-tp-mixed]')
    await tap('[data-testid=topic-ctx-archive]')
    const shown = await dialog()
    assert.deepEqual([shown.buttons, shown.focus, shown.lines.length], [want, 'confirm-archive-topic-schedules-cancel', 4])
    if (locale === 'en') assert.match(shown.message, /^Enabled schedules for “航标巡检”: 5\. .*topic schedules \(2\) are disabled automatically.*Card schedules \(3\) still run on time/)
    const fit = () => evaluate(`(box => {
      const r = box.getBoundingClientRect()
      const buttons = [...box.querySelectorAll('.ic-modal-foot button')].map(el => el.getBoundingClientRect())
      return { inside: r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, wide: box.scrollWidth - box.clientWidth, page: document.documentElement.scrollWidth - innerWidth, low: Math.min(...buttons.map(b => b.height)) }
    })(document.querySelector('${ASK}'))`)
    for (const font of ['the default font', 'a wider font']) {
      if (font === 'a wider font') {
        await useWideFont(evaluate)
        await waitCssSettled(evaluate, ASK, { signal })
      }
      const at = await fit()
      assert.deepEqual({ ...at, low: at.low >= 40 }, { inside: true, wide: 0, page: 0, low: true }, `${locale}, ${font}: ${JSON.stringify(at)}`)
    }
    await tap(cancel)
    await closed()
    assert.deepEqual(await calls('archive-topic'), [])
    if (locale === 'en') {
      if (!await evaluate(drawerOpen)) await tap('.ic-chat-header .ic-mobile-menu-btn')
      await tap('[data-testid=topic-more-tp-mixed]')
      await tap('[data-testid=topic-ctx-archive]')
      await dialog()
      await tap(confirm)
      await wait(`!document.querySelector('${row('tp-mixed')}')`, 'the row is gone')
      assert.deepEqual(await calls('archive-topic'), [{ topicId: 'tp-mixed', archived: true }])
    }
  }
}))
