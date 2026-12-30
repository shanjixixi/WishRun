// @tier render @area topics board projects cards
// #577 「本项目」 is the project of the open topic, whatever way led into the topic. The fixture has the shape that hid it: a
// topic of one project that also holds cards of a second one, and both projects have a #20 and a #21. Names are fictional.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { topicProject } from '../frontend/src/lib/topic-ownership.js'
import { openCoreDb } from '../src/core/db.mjs'
import { settleFrames } from './helpers/deterministic.mjs'
import { withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest, rpc, waitFor } from './helpers/real-render.mjs'

const skip = !findChromium() && 'no Chromium/Chrome binary found'

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    // The project of the main topic is not the first one: that one is what a page falls back to.
    for (const [id, displayName] of [['empty', '空项目'], ['third', '星历馆'], ['home', '海图工坊'], ['sister', '极光实验室']]) {
      db.createProject({ id: `proj-${id}`, name: id, displayName, autoDispatch: false })
    }
    const topic = (id, projectId, title) => db.createTopic({ id, projectId, title, autopilot: false })
    topic('tp-old', 'proj-sister', '极光旧档')
    db.updateTopic('tp-old', { archived: true })
    topic('tp-plain', '', '周报素材')
    topic('tp-third', 'proj-third', '星历换算')
    topic('tp-main', 'proj-home', '海图总排查')
    const card = (id, projectId, topicId, number, phase) => {
      db.createTodo({ id, projectId, topicId, title: `${id} 的任务`, kind: 'research', phase })
      db.db.prepare('UPDATE todos SET number = ? WHERE id = ?').run(number, id)
    }
    card('td-home-20', 'proj-home', 'tp-main', 20, 'done')
    card('td-home-21', 'proj-home', 'tp-main', 21, 'todo')
    card('td-sister-20', 'proj-sister', 'tp-main', 20, 'done')
    card('td-sister-21', 'proj-sister', 'tp-main', 21, 'todo')
    card('td-third-5', 'proj-third', 'tp-third', 5, 'todo')
  } finally {
    db.close()
  }
}

test('#577 topicProject: the project of a topic, none for an unassigned topic or a project that is gone', () => {
  const projects = ['a', 'b'].map(id => ({ id, name: id }))
  assert.equal(topicProject({ projectId: 'b' }, projects), projects[1])
  for (const topic of [{ projectId: 'gone' }, { projectId: '' }, {}, null]) assert.equal(topicProject(topic, projects), null)
  assert.equal(topicProject({ projectId: 'a' }, undefined), null)
})

/** What the page says about the project, in every place that says it, and which cards the board shows. */
const READ = `(() => {
  const text = sel => document.querySelector(sel)?.textContent.trim() ?? null
  return {
    topBar: text('.ic-topbar-title'),
    selected: text('#sidebar-projects .ic-nav-item.active .ic-nav-item-label'),
    board: text('.ic-board-scope [aria-pressed="true"]'),
    side: text('[data-testid="topic-scope-project"] .ic-topic-scope-label'),
    cards: [...document.querySelectorAll('.ic-todo-card')].map(el => el.dataset.testid.slice('todo-card-'.length)).sort(),
  }
})()`

const on = (name, cards, board = '本项目') => ({ topBar: name, selected: name, board, side: '本项目', cards })
const HOME = on('海图工坊', ['td-home-20', 'td-home-21'])
const THIRD = on('星历馆', ['td-third-5'])
const SISTER = on('极光实验室', ['td-sister-20', 'td-sister-21'])
const ALL_CARDS = ['td-home-20', 'td-home-21', 'td-sister-20', 'td-sister-21', 'td-third-5']

/** Notes which topic and which project each state request asked for. */
function recordViews() {
  window.views = []
  const fetch0 = window.fetch
  window.fetch = (...args) => {
    if (String(args[0]) === '/api/rpc/get-state') {
      const view = JSON.parse(args[1].body).view
      if (view) window.views.push(`${view.activeTopicId} ${view.projectId}`)
    }
    return fetch0(...args)
  }
}

const byId = id => `document.querySelector('[data-testid="${id}"]')`

const pageTest = (name, body) => renderTest(name, { skip, timeout: 110_000 }, signal => withPhonePage(signal, seed, async page => {
  const { evaluate, wait, send } = page
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${recordViews})()` })
  const click = async expr => { await wait(`!!(${expr})`, expr); await evaluate(`(${expr}).click()`) }
  const sees = async (step, want) => {
    let seen
    const same = async () => isDeepStrictEqual(seen = await evaluate(READ), want)
    try { await waitFor(same, step) } catch { assert.deepEqual(seen, want, step) }
  }
  await body({
    ...page, click, sees,
    open: id => click(byId(`topic-row-${id}`)),
    pick: name => click(`[...document.querySelectorAll('#sidebar-projects .ic-nav-item')].find(el => el.querySelector('.ic-nav-item-label').textContent === '${name}')`),
    badge: id => click(byId(`todo-card-topic-${id}`)),
    async palette(words, title) {
      await click(byId('topbar-search-trigger'))
      await wait(`document.activeElement === ${byId('command-palette-input')}`)
      await send('Input.insertText', { text: words })
      await click(`[...document.querySelectorAll('.ic-cmd-item')].find(el => el.querySelector('.ic-nav-item-label').textContent === '${title}')`)
    },
  })
}))

pageTest('#577 every way into a topic brings its project: the board and the sidebar never show the twin #20 / #21 as 「本项目」', async page => {
  const { evaluate, wait, size, go, click, sees, open, pick, badge, palette, kernel } = page
  await size(1440, 900)
  await go('&welcome=0&topic=tp-third')
  await click(byId('board-scope-project'))
  await sees('a link to a topic', THIRD)
  await open('tp-main')
  await sees('the sidebar', HOME)

  // A project picked by hand is shown everywhere, and holds until a topic is opened.
  await pick('极光实验室')
  await sees('a project picked by hand', SISTER)
  await rpc(kernel.base, 'update-topic', { topicId: 'tp-plain', title: '周报素材（新）' })
  await wait("document.body.innerText.includes('周报素材（新）')")
  await sees('a later snapshot does not take the choice back', SISTER)
  await click(byId('todo-card-td-sister-21'))
  await click(byId('btn-drawer-reference-card'))
  await wait("!document.querySelector('.ic-drawer')")
  await sees('mentioning a card in the open chat opens no topic', SISTER)
  await open('tp-main')
  await sees('opening the topic again', HOME)

  // The way it was reported: a card of the other project leads into the topic.
  await open('tp-third')
  await pick('极光实验室')
  await sees('another topic is open', SISTER)
  await evaluate('window.views.length = 0')
  await badge('td-sister-21')
  await sees('the topic badge of a card', HOME)
  await click(byId('topic-scope-project'))
  await wait(`${byId('topic-list')}.dataset.topicScope === 'project'`)
  assert.deepEqual(await evaluate("[...document.querySelectorAll('[data-testid^=\"topic-row-\"]')].map(el => el.dataset.testid.slice(10)).sort()"),
    ['tp-main', 'tp-plain'], 'the open topic is among the topics of 「本项目」')
  // A request for the view before the jump may still go out. One that mixes the two views may not.
  await wait("window.views.includes('tp-main proj-home')")
  assert.deepEqual(await evaluate("window.views.filter(v => ['tp-main proj-sister', 'tp-third proj-home'].includes(v))"), [])
  await click(byId('topic-scope-all'))

  await open('tp-third')
  await sees('back', THIRD)
  await palette('海图', '海图总排查')
  await sees('⌘K', HOME)
  // The snapshot does not hold an archived topic until it is open: the project comes with it. Its number finds it.
  await palette('T-1', '极光旧档')
  await sees('a topic that arrives later', SISTER)

  await open('tp-third')
  await sees('back again', THIRD)
  await open('tp-plain')
  await wait(`${byId('topic-row-tp-plain')}.classList.contains('active')`)
  await settleFrames(evaluate, 3)
  await sees('a topic without a project leaves the project alone', THIRD)

  await open('tp-main')
  await sees('before a reload', HOME)
  await go('&welcome=0&topic=tp-main')
  await sees('a reload', HOME)

  // Another client deletes the project picked by hand, then the open topic.
  await pick('空项目')
  await wait("document.querySelector('.ic-topbar-title').textContent === '空项目'")
  await rpc(kernel.base, 'delete-project', { id: 'proj-empty' })
  await sees('the open topic\'s project takes the place of one that is gone', HOME)
  await open('tp-third')
  await sees('before the topic is deleted', THIRD)
  // A deletion by another client shows up with the next change that is announced.
  const remove = async id => {
    await rpc(kernel.base, 'delete-topic', { id })
    await rpc(kernel.base, 'update-topic', { topicId: 'tp-main', title: `海图总排查（${id} 已删）` })
  }
  await remove('tp-plain')
  await wait(`!${byId('topic-row-tp-plain')}`)
  await remove('tp-third')
  await wait(`${byId('topic-row-tp-main')}.classList.contains('active')`)
  await sees('the topic that takes its place', HOME)
})

pageTest('#577 「全部项目」 keeps its cards on a jump and names the project of each, so the twins can be told apart', async page => {
  const { evaluate, size, go, click, sees, pick, badge } = page
  await size(1440, 900)
  await go('&welcome=0&topic=tp-third')
  await sees('the default scope', on('星历馆', ALL_CARDS, '全部项目'))
  await pick('极光实验室')
  await sees('a pick does not filter 「全部项目」', on('极光实验室', ALL_CARDS, '全部项目'))
  const scrolled = await evaluate("document.querySelector('.ic-kanban-wrap').scrollTop")
  await badge('td-sister-21')
  await sees('the jump', on('海图工坊', ALL_CARDS, '全部项目'))
  assert.equal(await evaluate("document.querySelector('.ic-kanban-wrap').scrollTop"), scrolled)
  const names = await evaluate(`Object.fromEntries([...document.querySelectorAll('.ic-todo-card')].map(el => [el.dataset.testid.slice(10), el.querySelector('.ic-todo-card-num').textContent + ' ' + el.querySelector('[data-testid="card-project"]').title]))`)
  assert.deepEqual([names['td-home-20'], names['td-sister-20'], names['td-home-21'], names['td-sister-21']],
    ['#20 海图工坊', '#20 极光实验室', '#21 海图工坊', '#21 极光实验室'])
  await click(byId('board-scope-project'))
  await sees('「本项目」 after the jump', HOME)
})

pageTest('#577 on a phone the topic badge of a card brings the project too', async page => {
  const { evaluate, wait, size, go, click, badge } = page
  await size(390, 844)
  await go('&welcome=0&topic=tp-third')
  const board = async () => {
    if (!await evaluate(`${byId('mobile-tab-board')}?.offsetHeight > 0`)) await click(byId('chat-back'))
    await wait(`${byId('mobile-tab-board')}?.offsetHeight > 0`)
    await click(byId('mobile-tab-board'))
  }
  await board()
  await badge('td-sister-21')
  await wait(`location.search.includes('topic=tp-main')`)
  await board()
  await click(byId('board-scope-project'))
  await wait(`${byId('board-scope-project')}.getAttribute('aria-pressed') === 'true' && !${byId('todo-card-td-sister-21')}`)
  assert.deepEqual((await evaluate(READ)).cards, ['td-home-21'], 'a phone shows one lane at a time')
})
