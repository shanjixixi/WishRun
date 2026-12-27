// #463 The five buttons that wait for an answer, how a user gets to them, and what is read off them. Shared by the render
// test and the screenshot script, so that the widths on the pictures are the ones the test asserts. `k456.hold` and
// `k456.fail` (k456-truth.mjs) decide when the answer comes and which; the login has its own answers here.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import en from '../../frontend/src/lib/i18n/en.js'
import zh from '../../frontend/src/lib/i18n/zh.js'
import { settleFrames } from './deterministic.mjs'
import { REPO_ROOT } from './evidence-out.mjs'
import { installIntercept } from './k456-truth.mjs'

export const WORDS = { zh, en }
const byId = id => `document.querySelector('[data-testid="${id}"]')`
const HOME = '&welcome=0&topic=tp-harbor'

/** Renders a BusyButton with these props to HTML, to be put on a page that has the styles of the workbench. */
export async function buttonMarkup() {
  const frontend = join(REPO_ROOT, 'frontend')
  const { build } = createRequire(join(frontend, 'package.json'))('esbuild')
  const { outputFiles: [bundle] } = await build({
    stdin: {
      contents: `import React from 'react'
        import { renderToStaticMarkup } from 'react-dom/server'
        import { Save } from 'lucide-react'
        import BusyButton from './src/components/BusyButton.jsx'
        export const markup = ({ icon, ...props }) => renderToStaticMarkup(React.createElement(BusyButton, { ...props, ...(icon && { icon: Save }) }))`,
      resolveDir: frontend, loader: 'jsx',
    },
    bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', logLevel: 'silent',
  })
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', bundle.text)(mod, mod.exports, createRequire(import.meta.url))
  return mod.exports.markup
}

// `&login=1`: a kernel that asks for a password. Counts, holds and refuses like the RPCs of k456, under the name `login`.
function loginGate() {
  if (!new URLSearchParams(location.search).has('login')) return
  const fetch0 = window.fetch
  let signedIn = false
  window.fetch = async (...args) => {
    if (args[0] === '/api/auth/state') {
      return Response.json({ enabled: true, authenticated: signedIn, username: signedIn ? 'demo' : '', hasPassword: true, sessionDays: 30 })
    }
    if (args[0] !== '/api/login') return fetch0(...args)
    k456.asked.login = (k456.asked.login || 0) + 1
    if (k456.hold.has('login')) {
      await new Promise(open => {
        const release = k456.release
        k456.release = () => { release(); open() }
      })
    }
    if (k456.fail.has('login')) return Response.json({ ok: false, error: '用户名或密码错误', code: 'AUTH_INVALID_CREDENTIALS' }, { status: 401 })
    signedIn = true
    return Response.json({ ok: true, expiresAt: Date.now() + 86_400_000 })
  }
}

/** What the buttons need on top of `withPhonePage`: requests that wait, real keys, real clicks, and one way to each. */
export async function busyPage(page) {
  const { send, evaluate, wait, go, kernel } = page
  await installIntercept(send)
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(${loginGate})()` })
  const key = async (name, code, text) => {
    const event = { key: name, code: name === ' ' ? 'Space' : name, windowsVirtualKeyCode: code }
    await send('Input.dispatchKeyEvent', { type: 'keyDown', ...event, ...(text && { text }) })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event })
  }
  const press = { tab: () => key('Tab', 9), enter: () => key('Enter', 13, '\r'), space: () => key(' ', 32, ' '), esc: () => key('Escape', 27) }
  const click = async expr => { await wait(`!!(${expr})`, expr); await evaluate(`(${expr}).click()`) }
  /** Types into a field the way a user does. */
  const type = async (expr, text) => {
    await wait(`!!(${expr})`, expr)
    await evaluate(`(${expr}).focus(); (${expr}).select()`)
    await send('Input.insertText', { text })
    await wait(`(${expr}).value === ${JSON.stringify(text)}`)
  }
  const settings = async (locale, tab) => {
    await click(`document.querySelector('nav.ic-sb-foot button[aria-label="${WORDS[locale]['nav.settings']}"]')`)
    await click(tab)
  }

  /** `open(locale)` ends with the button on screen and ready to be pressed. */
  const sites = {
    create: {
      rpc: 'create-todo', words: ['newCard.createCard', 'newCard.creating'], label: '新建任务卡',
      button: `document.querySelector('.ic-modal form button[type="submit"]')`,
      open: async locale => {
        await go(HOME, locale)
        await wait(`!!${byId('btn-board-new')}`)
        await evaluate(`${byId('btn-board-new')}.focus()`)
        await press.enter()
        await wait("document.activeElement?.id === 'ic-card-project'", 'focus moves into the form')
        await type("document.getElementById('ic-card-title')", '补齐潮汐图例')
      },
    },
    remove: {
      rpc: 'todo-action', words: ['card.deleteCard', 'confirmDialog.working'], label: '确认弹窗：删除任务卡',
      button: byId('confirm-delete-todo-confirm'),
      open: async (locale, card = 'td-layer') => {
        await go(`${HOME}&todo=${card}`, locale)
        await wait(`document.activeElement === ${byId('drawer-close')} && !!${byId('btn-delete-todo')}`, 'focus moves into the drawer')
        await evaluate(`${byId('btn-delete-todo')}.focus()`)
        await press.enter()
        await wait(`document.activeElement === ${byId('confirm-delete-todo-cancel')}`, 'focus moves into the question')
      },
    },
    settings: {
      rpc: 'save-settings', words: ['common.save', 'common.saving'], icon: true, label: '设置：未保存修改',
      button: byId('btn-save-settings'),
      open: async locale => {
        await go(HOME, locale)
        await settings(locale, byId('settings-tab-diagnostics'))
        await click(byId('adv-nav-config'))
        await type(byId('input-chief-reply-max-chars'), '2400')
        await wait(`!!${byId('btn-save-settings')}`)
      },
    },
    project: {
      rpc: 'update-project', words: ['common.save', 'common.saving'], icon: true, label: '设置：项目信息',
      button: byId('btn-save-project-proj-harbor'),
      open: async locale => {
        await go(HOME, locale)
        await settings(locale, byId('settings-tab-projects'))
        await click(byId('btn-edit-project-proj-harbor'))
        await type(`${byId('project-editor-proj-harbor')}.querySelector('.ic-project-editor-grid input')`, '海图工坊二期')
      },
    },
    login: {
      rpc: 'login', words: ['login.signIn', 'login.signingIn'], icon: true, label: '登录',
      button: byId('login-submit'),
      open: async locale => {
        await evaluate(`localStorage.setItem('infinite-code:locale', '${locale}')`).catch(() => {})
        await send('Page.navigate', { url: `${kernel.base}/?theme=light&welcome=0&login=1&n=${Math.random()}` })
        await wait(`!!${byId('login-page')} && document.documentElement.lang.startsWith('${locale}')`, 'login page')
        await type(byId('login-username'), 'demo')
        await type(byId('login-password'), 'correct horse')
      },
    },
  }

  /** What a user sees and hears of the button, and where the focus is. */
  const read = expr => evaluate(`(el => {
    const svg = el.querySelector('svg')
    const r = el.getBoundingClientRect()
    return {
      width: r.width, height: r.height, text: el.innerText.trim(), name: el.getAttribute('aria-label') || el.innerText.trim(),
      busy: el.getAttribute('aria-busy'), ariaDisabled: el.getAttribute('aria-disabled'), disabled: el.disabled,
      spinner: !!svg?.classList.contains('ic-spin'), icon: svg ? [svg.getBoundingClientRect().x - r.x, svg.clientWidth] : null,
      focus: document.activeElement === el ? 'button' : document.activeElement.dataset.testid || document.activeElement.tagName,
    }
  })(${expr})`)
  /** The button gets the focus by a real Tab from the stop before it. */
  const tabTo = async expr => {
    await evaluate(`(el => {
      const root = el.closest('[aria-modal="true"], form, .ic-project-editor, .ic-set-savebar') || document.body
      const stops = [...root.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])')].filter(e => e.getClientRects().length)
      stops[stops.indexOf(el) - 1].focus()
    })(${expr})`)
    await press.tab()
    await wait(`document.activeElement === ${expr}`, 'Tab reaches the button')
  }
  const asked = rpc => evaluate(`k456.asked['${rpc}'] || 0`)
  const answer = {
    hold: rpc => evaluate(`k456.hold.add('${rpc}'); true`),
    refuse: (rpc, on) => evaluate(`k456.fail.${on ? 'add' : 'delete'}('${rpc}'); true`),
    release: () => evaluate('k456.release(); true'),
  }
  return { ...page, ...press, sites, read, tabTo, click, asked, answer, settle: () => settleFrames(evaluate, 2) }
}
