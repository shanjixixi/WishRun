// @tier render @area cards shell todos
// #468 The Wish Desk opened on one card (`?card=<id>`, a notification) asks the kernel where that card is. However late the
// answer comes, and whatever the user did before it, the desk reads its own page of cards, once. A late answer only no longer
// decides which card is shown. Fixture data is fictional.
import assert from 'node:assert/strict'
import { DECK_PAGE_SIZES } from '../frontend/src/lib/card-deck.js'
import { createDeferredGate, settleFrames } from './helpers/deterministic.mjs'
import { withDesk } from './helpers/k461-desk.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'

const skip = !findChromium() && '未找到 Chromium 或 Chrome'
const q = JSON.stringify
const PENDING = ['离线包按什么切分', '观测点图标用哪一套', '数据源换不换']
const NOTES = ['第 1 批观测点已合入主干', '第 2 批观测点已合入主干']
const FIRST_PAGE = { statuses: ['open'], page: 1, locateCardId: '' }

const deskTest = (name, body) => renderTest(name, { skip, timeout: 90_000 }, async signal => {
  assert.deepEqual(await withDesk(signal, async kit => {
    const { core, calls, evaluate, wait } = kit
    await kit.size(1280, 800)
    await body({
      ...kit,
      /** The pages of cards the desk has asked for. The top bar reads its pending cards without an `order`. */
      pages: () => calls('list-cards').filter(c => c.input.order === 'desk').map(c => ({ statuses: c.input.statuses, page: c.input.page, locateCardId: c.input.locateCardId || '' })),
      /** Keeps back the answer to where `id` is. The details of the card on screen are another request, which goes on. */
      late: (id, failure = '') => {
        const gate = createDeferredGate()
        const { dispatchRpc } = core
        core.dispatchRpc = async (name, input, ...rest) => {
          if (name !== 'get-card' || input.cardId !== id || input.includeObservations) return dispatchRpc(name, input, ...rest)
          await gate.enter()
          if (failure) throw Object.assign(new Error(failure), { statusCode: 503 })
          return dispatchRpc(name, input, ...rest)
        }
        return {
          waitEntered: () => gate.waitEntered(),
          /** Lets the answer go and returns once the page has worked with it. */
          release: async () => {
            const answered = `window.__icRpcLog.filter(r => r.name === 'get-card').length`
            const before = await evaluate(answered)
            gate.release()
            await wait(`${answered} > ${before}`, 'the late get-card answer')
            await settleFrames(evaluate)
            await evaluate("fetch('/api/system/info').then(r => r.ok)") // a request that was sent before this one has arrived
          },
        }
      },
    })
  }), [], '页面没有报错')
})

deskTest('#468 深链到待拍板卡：顶栏先读完、卡已显示，get-card 后到，许愿台仍读自己的一页，摘要卡的行出现', async ({ cards, late, pages, evaluate, wait, open, click }) => {
  const pending = cards(PENDING)
  const notes = cards(NOTES, { kind: 'note' })
  const target = pending[1]
  const answer = late(target)
  await open({ card: target })
  await answer.waitEntered()
  await wait(`shown() === ${q(target)} && rows().length === ${pending.length}`, 'the card is up before the kernel said where it is')
  assert.deepEqual([await evaluate('rows()'), pages()], [pending, []])

  await answer.release()
  await wait(`rows().length === ${pending.length + notes.length}`, 'the rows of the notes')
  assert.deepEqual(await evaluate('[rows(), shown()]'), [[...pending, ...notes], target])
  assert.deepEqual(pages(), [FIRST_PAGE], '只读一次')
  await click(`deck-row-${notes[0]}`)
  await wait(`shown() === ${q(notes[0])} && !!byId('deck-action-acknowledge')`)
})

for (const [how, failure] of [['get-card 晚到', ''], ['get-card 晚到且失败', '数据库忙，请稍后再试']]) {
  deskTest(`#468 深链到摘要卡、${how}：期间用户点了另一行，选中不被改掉，列表照样读全`, async ({ cards, late, pages, evaluate, wait, open, click }) => {
    const pending = cards(PENDING)
    const notes = cards(NOTES, { kind: 'note' })
    const answer = late(notes[1], failure)
    await open({ card: notes[1] })
    await answer.waitEntered()
    await click(`deck-row-${pending[2]}`)
    await wait(`shown() === ${q(pending[2])}`)
    assert.deepEqual(pages(), [])

    await answer.release()
    await wait(`rows().length === ${pending.length + notes.length}`, 'the rows of the notes')
    assert.deepEqual(await evaluate('[rows(), shown(), toasts()]'), [[...pending, ...notes], pending[2], []])
    assert.deepEqual(pages(), [FIRST_PAGE], '只读一次，读的是首页')
  })
}

deskTest('#468 深链到不在第一页的摘要卡：get-card 晚到，仍只读它所在的那一页并选中它', async ({ cards, late, pages, evaluate, wait, open }) => {
  cards(PENDING)
  const notes = cards(Array.from({ length: DECK_PAGE_SIZES[0] }, (_, i) => `第 ${i + 1} 批观测点已合入主干`), { kind: 'note' })
  const target = notes.at(-1)
  const answer = late(target)
  await open({ card: target })
  await answer.waitEntered()
  await wait(`rows().length === ${PENDING.length}`)
  assert.equal(await evaluate('shown()'), '', '不拿别的卡顶替')

  await answer.release()
  await wait(`shown() === ${q(target)} && rows().includes(${q(target)})`)
  assert.deepEqual(await evaluate('rows()'), notes.slice(-PENDING.length), '第二页')
  assert.deepEqual(pages(), [{ statuses: ['open'], page: 1, locateCardId: target }])
})

deskTest('#468 get-card 晚到时：已经读过别的页就不再读，许愿台已关也不读，再打开时照常读', async ({ cards, late, pages, evaluate, wait, open, click }) => {
  const pending = cards(PENDING)
  const notes = cards(NOTES, { kind: 'note' })
  const target = pending[1]
  const turned = late(target)
  await open({ card: target })
  await turned.waitEntered()
  await wait(`shown() === ${q(target)}`)
  await click('deck-tab-closed')
  await wait("byId('card-deck-stage').dataset.deckTab === 'closed' && !!byId('deck-empty-state')")
  await turned.release()
  assert.deepEqual(pages().map(p => p.statuses), [['resolved', 'declined']], '不打断用户自己翻到的页')
  assert.equal(await evaluate("byId('card-deck-stage').dataset.deckTab"), 'closed')

  const closed = late(target)
  await open({ card: target })
  await closed.waitEntered()
  await wait(`shown() === ${q(target)}`)
  await click('deck-close-btn')
  await wait("!byId('card-deck-stage')")
  await closed.release()
  assert.equal(pages().length, 1, '关着的时候不读')
  await click('approval-inbox-btn')
  await wait(`rows().length === ${pending.length + notes.length}`)
  assert.equal(pages().length, 2)
})
