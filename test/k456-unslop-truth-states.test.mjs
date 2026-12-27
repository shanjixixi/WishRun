// @tier render @area shell cards todos board topics projects schedules knowledge
// #456 A page never presents a guess as a fact. Every list says apart whether it is still being read, could not be read or
// is empty; a reload keeps the project of the topic it opens on; an action is reported in words; a phone names a topic that
// failed and a stream that broke. Fixture data is fictional.
import assert from 'node:assert/strict'
import en from '../frontend/src/lib/i18n/en.js'
import zh from '../frontend/src/lib/i18n/zh.js'
import { settleFrames } from './helpers/deterministic.mjs'
import { FAILURE, installIntercept, seedTruth } from './helpers/k456-truth.mjs'
import { gone, shows, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest, rpc } from './helpers/real-render.mjs'

const skip = !findChromium() && 'no Chromium/Chrome binary found'
const options = { skip, timeout: 110_000 }

const byId = id => `document.querySelector('[data-testid="${id}"]')`
const withText = (sel, label) => `[...document.querySelectorAll('${sel}')].find(el => el.textContent.includes('${label}'))`
const says = words => `document.body.innerText.includes('${words}')`
const count = id => `${byId(id)}?.textContent`

/** What a page says when there really is nothing. None of it may show up before a read has said so. */
const EMPTY = ['deck.emptyOpenTitle', 'workbench.noArchivedCards', 'schedules.noSchedulesYet', 'knowledge.noMemoriesYet',
  'knowledge.noDocumentsYet', 'card.cardNotFound', 'commands.noResultsFor'].map(key => zh[key])

const HOME = '&welcome=0&topic=tp-aurora'

/** Runs `body` on an isolated kernel with the page helpers and the ones below. */
const truthTest = (name, body) => renderTest(name, options, signal => withPhonePage(signal, seedTruth, async page => {
  await installIntercept(page.send)
  const { evaluate, wait } = page
  const click = async expr => { await wait(`!!(${expr})`, expr); await evaluate(`(${expr}).click()`) }
  const nav = label => click(`document.querySelector('.ic-sidebar [aria-label="${label}"]')`)
  await body({ ...page, click, nav })
}))

/** One entry per read: how to get to its page, what its data looks like, and how the page reads it again. */
const reads = ({ click, nav, wait, send }) => [
  {
    rpc: 'list-cards', failed: 'deck-load-failed', loading: 'deck-loading', data: '周四多云，要不要换到周五？',
    open: () => click(byId('approval-inbox-btn')), again: () => click(byId('deck-refresh-btn')),
    counts: ['deck-count-open', 'deck-count-put-aside', 'deck-count-closed'],
  },
  {
    rpc: 'list-archived-todos', failed: 'archive-load-failed', loading: 'archive-loading', data: '旧版星历',
    open: () => click(withText('.ic-tab-btn', '已归档')),
    again: async () => { await click(withText('.ic-tab-btn', '看板')); await click(withText('.ic-tab-btn', '已归档')) },
  },
  {
    rpc: 'list-schedules', failed: 'schedules-load-failed', loading: 'schedules-loading', data: '每周一汇总图层进度',
    open: () => nav('定时调度'), again: () => click(withText('.ic-page-scroll button', '刷新')),
  },
  {
    rpc: 'list-memories', failed: 'memories-load-failed', loading: 'memories-loading', data: '水深单位统一用米',
    open: () => nav('知识库'), again: () => click(byId('kb-btn-refresh')),
    counts: ['kb-count-memories'],
  },
  {
    rpc: 'list-documents', failed: 'documents-load-failed', loading: 'documents-loading', data: '水深图层说明',
    open: async () => { await nav('知识库'); await click(byId('kb-tab-documents')) },
    again: () => click(byId('kb-btn-refresh')),
    counts: ['kb-count-documents'],
  },
  {
    rpc: 'get-todo-detail', query: '&todo=td-window', failed: 'drawer-load-failed', data: '核对观测窗口',
    open: () => wait("!!document.querySelector('.ic-drawer')"),
    again: () => click(`document.querySelector('.ic-drawer [aria-label="${zh['card.refreshDetails']}"]')`),
    inside: '.ic-drawer',
  },
  {
    rpc: 'search-workspace', failed: 'command-palette-failed', data: '核对观测窗口', inside: '.ic-cmd-body',
    open: async () => {
      await click(byId('topbar-search-trigger'))
      await wait(`document.activeElement === ${byId('command-palette-input')}`)
      await send('Input.insertText', { text: '观测窗口' })
    },
  },
]
const shown = read => `(document.querySelector('${read.inside || 'body'}')?.innerText || '').includes('${read.data}')`

truthTest('#456 a read that fails says so with a retry, never looks like an empty list, and keeps what was read before', async page => {
  const { evaluate, wait, size, go, click } = page
  await size(1280, 800)
  const facts = read => evaluate(`({
    empty: ${JSON.stringify(EMPTY)}.filter(words => document.body.innerText.includes(words)),
    reason: ${byId(read.failed)}?.innerText.includes(${JSON.stringify(FAILURE)}) || false,
    counts: ${JSON.stringify(read.counts || [])}.map(id => document.querySelector('[data-testid="' + id + '"]')?.textContent),
  })`)
  for (const read of reads(page)) {
    await go(`${HOME}${read.query || ''}&fail=${read.rpc}`)
    await read.open()
    await wait(`k456.asked['${read.rpc}'] > 0`)
    await settleFrames(evaluate, 3)
    assert.deepEqual((await facts(read)).empty, [], `${read.rpc}: a failure is not an empty list`)
    await wait(shows(read.failed), `${read.rpc}: the failure is on the page`)
    assert.deepEqual(await facts(read), { empty: [], reason: true, counts: (read.counts || []).map(() => '—') }, read.rpc)
    assert.equal(await evaluate(shown(read)), false, `${read.rpc}: nothing was read yet`)
    await evaluate('k456.fail.clear()')
    await click(byId(read.failed + '-retry'))
    await wait(`${gone(read.failed)} && ${shown(read)}`, `${read.rpc}: the retry shows the data`)
    if (read.counts) assert.ok((await facts(read)).counts.every(n => /^\d+$/.test(n)), `${read.rpc}: the counts are back`)

    if (!read.again) continue
    await evaluate(`k456.fail.add('${read.rpc}')`)
    await read.again()
    await wait(shows(read.failed), `${read.rpc}: the second failure is on the page`)
    assert.deepEqual((await facts(read)).empty, [], read.rpc)
    assert.equal(await evaluate(shown(read)), true, `${read.rpc}: what was read before is still there`)
    assert.ok(await evaluate(`${byId(read.failed)}.innerText.includes('${zh['load.stale']}')`), `${read.rpc}: and is called old`)
  }

  // Only the kernel's own answer makes a card 「not found」.
  await go(`${HOME}&todo=td-nobody`)
  await wait(says(zh['card.cardNotFound']))
  assert.equal(await evaluate(gone('drawer-load-failed')), true)

  // The top bar does not claim that nothing waits while it cannot know.
  await go(`${HOME}&fail=list-cards`)
  await wait(`${byId('approval-inbox-btn')}?.getAttribute('aria-label') === '${zh['approvalInbox.readFailed']}'`)
  assert.match(await evaluate(count('approval-inbox-btn')), /—$/)
})

truthTest('#456 a read that is on its way never looks like an empty list, and the workbench does not wait for the cards', async page => {
  const { evaluate, wait, size, go, click } = page
  await size(1280, 800)
  const empty = () => evaluate(`${JSON.stringify(EMPTY)}.filter(words => document.body.innerText.includes(words))`)
  for (const read of reads(page)) {
    await go(`${HOME}${read.query || ''}&hold=${read.rpc}`)
    await read.open()
    await wait(`k456.asked['${read.rpc}'] > 0`)
    await settleFrames(evaluate, 3)
    assert.deepEqual(await empty(), [], `${read.rpc}: reading is not an empty list`)
    if (read.loading) await wait(shows(read.loading), `${read.rpc}: says that it is reading`)
    for (const id of read.counts || []) assert.equal(await evaluate(count(id)), '—', `${read.rpc}: ${id} is not known yet`)
    await evaluate('k456.release()')
    await wait(shown(read), `${read.rpc}: the data arrives`)
  }

  // go() waits for the shell to be ready: with the cards still on their way, that alone needs the main state only.
  await go(`${HOME}&hold=list-cards`)
  assert.equal(await evaluate(says(zh['app.starting'])), false)
  assert.equal(await evaluate(`${byId('approval-inbox-btn')}.getAttribute('aria-label')`), zh['approvalInbox.reading'])
  assert.equal(await evaluate(count('approval-inbox-btn')), '', 'no number before there is one')
  await click(byId('topic-row-tp-harbor'))
  await wait(says('已经拆成两张卡'), 'the workbench can be used')
  await evaluate('k456.release()')
  await wait(`${count('approval-inbox-btn')}?.endsWith('2')`, 'the number arrives later')
})

truthTest('#456 a reload keeps the project of the open topic, for the top bar and for a new card, until the user picks another', async ({ evaluate, wait, size, go, send, click, kernel }) => {
  await size(1280, 800)
  const topBar = "document.querySelector('.ic-topbar-title')?.textContent"
  const first = (await rpc(kernel.base, 'get-state', {})).result.projects[0].id
  const [other, otherName, firstName] = first === 'proj-harbor' ? ['aurora', '极光实验室', '海图工坊'] : ['harbor', '海图工坊', '极光实验室']
  await go(`&welcome=0&topic=tp-${other}`)
  await evaluate("window.beforeReload = true")
  await send('Page.reload')
  await wait("!window.beforeReload && !!document.querySelector('.ic-shell[data-ic-ready=\"true\"]')")
  assert.equal(await evaluate(topBar), otherName)
  await click(byId('sidebar-new-btn'))
  await click(withText('[data-testid=sidebar-new-menu] [role=menuitem]', '任务卡'))
  await wait("!!document.querySelector('.ic-modal select')?.value")
  assert.equal(await evaluate("document.querySelector('.ic-modal select').value"), `proj-${other}`)

  // A snapshot that comes in later does not take the user's own choice back.
  await go(`&welcome=0&topic=tp-${other}`)
  await click(withText('#sidebar-projects .ic-nav-item', firstName))
  await wait(`${topBar} === '${firstName}'`)
  await rpc(kernel.base, 'update-topic', { topicId: 'tp-plain', title: '周报素材（新）' })
  await wait(says('周报素材（新）'))
  assert.equal(await evaluate(topBar), firstName)

  // The first answer was made for another view and lacks the topic: the project follows once the topic is in a snapshot.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${firstAnswerWithout})('tp-${other}')` })
  await go(`&welcome=0&topic=tp-${other}`)
  assert.equal(await evaluate(topBar), firstName)
  await rpc(kernel.base, 'update-topic', { topicId: `tp-${other}`, title: '迟到的话题' })
  await wait(`${topBar} === '${otherName}'`, 'the project follows the topic')
  await click(withText('#sidebar-projects .ic-nav-item', firstName))
  await wait(`${topBar} === '${firstName}'`)
  await rpc(kernel.base, 'update-topic', { topicId: `tp-${other}`, title: '又改了名的话题' })
  await wait(says('又改了名的话题'))
  assert.equal(await evaluate(topBar), firstName, 'and only once')
})

function firstAnswerWithout(topicId) {
  const fetch0 = window.fetch
  let first = true
  window.fetch = async (...args) => {
    const res = await fetch0(...args)
    if (String(args[0]) !== '/api/rpc/get-state' || !first) return res
    first = false
    const data = await res.json()
    data.result.topics = data.result.topics.filter(t => t.id !== topicId)
    data.result.page.topics.activeTopicId = 'tp-plain'
    return Response.json(data)
  }
}

truthTest('#456 the drawer reports an action in words; a phone names a failed topic and a broken stream', async ({ evaluate, wait, size, go, tap, click }) => {
  for (const [locale, words] of [['zh', zh], ['en', en]]) {
    await size(1280, 800)
    await go(`${HOME}&todo=td-window`, locale)
    const [action, done] = locale === 'zh' ? ['card.closeCard', 'card.doneClose'] : ['card.reopen', 'card.doneReopen']
    await click(`[...document.querySelectorAll('.ic-drawer button')].find(el => el.textContent.trim() === ${JSON.stringify(words[action])})`)
    await wait("!!document.querySelector('.ic-toast-text')")
    assert.equal(await evaluate("document.querySelector('.ic-toast-text').textContent"), words[done])
    // An action nobody has described gets a general sentence, without its internal name.
    assert.doesNotMatch(words['card.actionComplete'], /\{/)

    await size(390, 844)
    await go('&welcome=0', locale)
    await wait(shows('mobile-home'))
    assert.deepEqual(await evaluate(`[...document.querySelectorAll('.ic-phone-row')].filter(row => row.textContent.includes('${words['mobile.topicFault']}')).map(row => row.dataset.testid)`), ['mobile-topic-tp-fault'])
    await tap('[data-testid="mobile-topic-tp-harbor"]')
    await wait(shows('chat-back'))
    const status = "document.querySelector('.ic-chat-topic-status').innerText"
    const reconnecting = words['stream.reconnecting']
    await wait(`${byId('chat-stream-status')}?.textContent === ''`, 'connected')
    assert.equal(await evaluate(`${status}.includes('${reconnecting}')`), false)
    await evaluate('k456.cut()')
    await wait(`${status}.includes('${reconnecting}')`, 'the broken stream is named')
    assert.equal(await evaluate(`${byId('chat-stream-status')}.textContent`), reconnecting)
    assert.equal(await evaluate('document.documentElement.scrollWidth > innerWidth'), false)
  }
})
