// @tier render @area cards todos shell
import assert from 'node:assert/strict'
import { en } from '../frontend/src/lib/i18n/en.js'
import { zh } from '../frontend/src/lib/i18n/zh.js'
import { waitCssSettled } from './helpers/deterministic.mjs'
import { withDesk } from './helpers/k461-desk.mjs'
import { findChromium, renderTest, waitFor } from './helpers/real-render.mjs'

const q = JSON.stringify
const drawer = "document.querySelector('.ic-drawer:not(.is-closing)')"
const desk = "byId('card-deck-stage')"
const note = "byId('drawer-desk-deploy')"
const depth = 'history.state?.icDepth'
const meta = 4, shift = 8

function check(name, body) {
  renderTest(name, { skip: !findChromium() && '未找到 Chromium 或 Chrome' }, async signal => {
    const errors = await withDesk(signal, async page => {
      const { core, db, project, topic, open, evaluate, send, wait, press } = page
      const ask = async (title, kind = 'research', questions) => {
        const todo = db.createTodo({ projectId: project.id, topicId: topic.id, title, kind })
        const { card } = await core.orchestrator.askUser({
          todoId: todo.id, title, caller: 'chief', ...(questions ? { questions } : { options: ['今天', '周一'] }),
        })
        return { todo, card }
      }
      const key = async (key, code, windowsVirtualKeyCode, modifiers = meta | shift) => {
        for (const type of ['rawKeyDown', 'keyUp']) {
          await send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers })
        }
      }
      const toggle = () => key('d', 'KeyD', 68)
      const esc = () => press('Escape', { vk: 27 })
      // Start at a task link with no other phone layers underneath it.
      let origin
      const go = async ({ todo, card }) => {
        if (!origin) {
          await open({ card: card.id })
          origin = await evaluate('location.origin')
        }
        await send('Page.navigate', { url: `${origin}/?welcome=0&theme=light&todo=${todo.id}` })
        await wait(`document.querySelector('.ic-drawer [data-testid="decision-notice"]')?.dataset.cardId === ${q(card.id)}`)
        await waitCssSettled(evaluate, '.ic-drawer')
      }
      await body({ ...page, ask, key, toggle, esc, go })
    })
    assert.deepEqual(errors, [])
  })
}

check('桌面抽屉上用 ⌘⇧D 和 ⌘K 打开许愿台，切卡不误答，Esc 每次只关一层', async ({
  ask, go, size, toggle, key, esc, press, wait, evaluate, settle, calls, db,
}) => {
  const first = await ask('校对星图')
  const second = await ask('更新日历')
  await size(1440, 900)
  await go(first)
  assert.equal(await evaluate(`!!${note}`), false, '普通卡')
  await toggle()
  await wait('shown() && rows().length === 2')
  await settle()
  assert.ok(await evaluate(`!!${drawer}`), '打开许愿台时保留原抽屉')
  const before = await evaluate('shown()')
  await key('}', 'BracketRight', 221)
  await wait(`shown() && shown() !== ${q(before)}`)
  await key('{', 'BracketLeft', 219)
  await wait(`shown() === ${q(before)}`)
  await esc()
  await wait(`!${desk}`)
  assert.ok(await evaluate(`${drawer}?.contains(document.activeElement)`), '焦点回到抽屉')
  assert.equal(calls('resolve-card').length, 0)
  for (const { card } of [first, second]) assert.equal(db.getCard(card.id).status, 'open')

  await key('k', 'KeyK', 75, meta)
  await wait("document.activeElement === byId('command-palette-input')")
  await press('Enter', { vk: 13 })
  await wait("!!shown() && !byId('command-palette')")
  await settle()
  assert.ok(await evaluate(`!!${drawer}`))
  await esc()
  await wait(`!${desk} && !!${drawer}`)
  await esc()
  await wait("!document.querySelector('.ic-drawer')")
})

check('上层预览、确认框和通用模态拦住许愿台的切卡、快答和提交', async ({
  ask, go, size, toggle, wait, settle, evaluate, calls, key, click, db,
}) => {
  const first = await ask('选择配色')
  await ask('选择星区')
  await size(1280, 800)
  await go(first)
  await toggle()
  await wait('shown() && rows().length === 2')
  await settle()
  await click('deck-opt-q-1-opt-1')
  await wait("!byId('deck-btn-submit').disabled")
  // Exercise each selector separately, including the dialog/backdrop contract for #485 ModelSelectModal.
  for (const marker of ['ic-drawer-backdrop', 'ic-drawer-backdrop ic-att-preview-backdrop', 'ic-file-preview-backdrop',
    'ic-lightbox-backdrop', 'ic-confirm-backdrop', 'alertdialog', 'dialog', 'ic-modal-backdrop', 'ic-backdrop']) {
    const handled = await evaluate(`(() => {
      const layer = document.createElement('div'), marker = ${q(marker)}
      if (marker.endsWith('dialog')) layer.role = marker
      else layer.className = marker
      document.body.append(layer)
      try {
        return ['}', '1', 'Enter'].map(key => !document.activeElement.dispatchEvent(new KeyboardEvent('keydown',
          { key, metaKey: true, shiftKey: key === '}', bubbles: true, cancelable: true })))
      } finally { layer.remove() }
    })()`)
    assert.deepEqual(handled, [false, false, false], marker)
  }
  assert.equal(calls('resolve-card').length, 0)
  const active = await evaluate('shown()')
  await key('2', 'Digit2', 50, meta)
  await waitFor(() => db.getCard(active).status === 'resolved', '快答仅提交当前卡')
  assert.equal(db.getCard(active).resolution.optionId, 'opt-2')
  assert.equal(calls('resolve-card').length, 1)
  assert.equal(calls('resolve-card')[0].input.cardId, active)
})

check('未放行部署卡才提示答复即放行，⌘1–4 多选后 ⌘Enter 才提交人工批准', async ({
  ask, go, db, size, wait, evaluate, click, shortcut, calls, toggle, key,
}) => {
  const approved = await ask('已放行的部署', 'deploy')
  db.updateTodo(approved.todo.id, { deployApprovedAt: Date.now() })
  const deploy = await ask('部署窗口', 'deploy', [
    { id: 'days', prompt: '哪些日期可以发布？', multiSelect: true, options: ['周一', '周二', '周三', '周四'] },
  ])
  await size(1440, 900)
  await go(approved)
  assert.equal(await evaluate(`!!${note}`), false, '已放行')
  await click('decision-open-desk')
  await wait(`shown() === ${q(approved.card.id)} && !${drawer}`)
  await go(deploy)
  assert.match(zh['card.deskDeployNote'], /同时放行部署/)
  assert.match(en['card.deskDeployNote'], /also approves/)
  assert.doesNotMatch(en['card.deskDeployNote'], /\p{Script=Han}/u)
  assert.equal(await evaluate(`${note}?.innerText`), zh['card.deskDeployNote'])
  await toggle()
  await click('deck-row-' + deploy.card.id)
  await wait(`shown() === ${q(deploy.card.id)} && !!${drawer}`)
  for (const n of [1, 2, 3, 4]) {
    await key(String(n), 'Digit' + n, 48 + n, meta)
    await wait(`byId('deck-opt-days-opt-${n}')?.dataset.selected === 'true'`)
  }
  await wait("!byId('deck-btn-submit').disabled")
  assert.equal(db.getTodo(deploy.todo.id).deployApprovedAt, 0)
  assert.equal(await shortcut('Enter'), true)
  await waitFor(() => db.getCard(deploy.card.id).status === 'resolved', '部署答复已入库')
  assert.equal(calls('resolve-card')[0].input.humanApproved, true)
  assert.ok(db.getTodo(deploy.todo.id).deployApprovedAt > 0)
  await wait(`!!${drawer} && !${note}`, '答复后原抽屉不再提示放行')
  assert.equal(db.getCard(approved.card.id).status, 'open')
})

check('390px 手机返回先退许愿台详情和列表，Esc 保留抽屉草稿，返回抽屉仍需确认', async ({
  ask, go, size, toggle, key, esc, click, evaluate, send, wait, calls,
}) => {
  const deploy = await ask('部署窗口', 'deploy')
  await size(390, 844)
  await go(deploy)
  await wait(`${depth} === 1`)
  // The same visual viewport left by the phone keyboard as in #479.
  await evaluate("Object.defineProperty(visualViewport, 'height', { configurable: true, value: 508 }); visualViewport.dispatchEvent(new Event('resize'))")
  await waitCssSettled(evaluate, '.ic-drawer', { extraExpr: `${drawer}.clientHeight === 508` })
  assert.ok(await evaluate(`(el => {
    const r = el.getBoundingClientRect()
    return r.top >= 0 && r.bottom <= 508 && el.scrollWidth <= el.clientWidth && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
  })(${note})`), '部署提示没有被键盘遮住')
  await evaluate("delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize'))")
  await evaluate("byId('drawer-note').focus()")
  await send('Input.insertText', { text: '保留草稿' })
  const draft = "byId('drawer-note')?.value === '保留草稿'"
  await wait(draft)
  await toggle()
  await wait(`!!byId('deck-list') && ${depth} === 2`)
  await click('deck-row-' + deploy.card.id)
  await wait(`byId('deck-body').dataset.pane === 'detail' && ${depth} === 3`)
  await evaluate('history.back()')
  await wait(`byId('deck-body').dataset.pane === 'list' && ${depth} === 2`)
  await evaluate('history.back()')
  await wait(`!${desk} && ${depth} === 1 && ${draft}`)
  await toggle()
  await wait(`!!byId('deck-list') && ${depth} === 2`)
  await esc()
  await wait(`!${desk} && ${depth} === 1 && ${draft}`)
  await evaluate('history.back()')
  await wait(`!!byId('confirm-discard-changes') && ${depth} === 2`)
  await toggle()
  await key('k', 'KeyK', 75, meta)
  assert.equal(await evaluate(`!!${desk} || !!byId('command-palette')`), false, '确认框上不能再开许愿台或命令面板')
  await esc()
  await wait(`!byId('confirm-discard-changes') && ${depth} === 1 && ${draft}`)
  assert.equal(calls('resolve-card').length, 0)
})
