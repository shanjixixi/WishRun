// @tier render @area shell topics
// #452 The capsule tab bar of the phone shell and its one drop behind the current icon, in a real browser: where the
// drop lies, how it moves, what a second tap does, and its colours in every palette. Fixture data is fictional.
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { openCoreDb } from '../src/core/db.mjs'
import zh from '../frontend/src/lib/i18n/zh.js'
import { PALETTES } from '../frontend/src/lib/theme.js'
import { settleFrames, waitUntil } from './helpers/deterministic.mjs'
import { gone, shows, withPhonePage } from './helpers/phone-page.mjs'
import { findChromium, renderTest } from './helpers/real-render.mjs'
import { useWideFont } from './helpers/render-matrix.mjs'

const skip = !findChromium() && 'no Chromium/Chrome binary found'
const tab = id => `[data-testid=mobile-tab-${id}]`
const currentIs = id => `String([...document.querySelectorAll('.ic-tabbar [aria-current=page]')].map(el => el.dataset.testid)) === 'mobile-tab-${id}'`

function seed(dataDir) {
  const db = openCoreDb({ dataDir })
  try {
    db.updateSettings({ onboardingCompleted: true })
    db.createProject({ id: 'atlas', name: 'star-atlas', displayName: '星图手册', autoDispatch: false })
    db.createTopic({ id: 'moon', title: '月相日历小组件', projectId: 'atlas' })
  } finally {
    db.close()
  }
}

// Runs in the page. Records what is animated on the drop, and holds it still while `ink.hold` is set, so that a frame
// is chosen by currentTime and not by how fast the machine is.
function instrument() {
  const middle = el => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, left: r.left, right: r.right } }
  const drop = () => document.querySelector('.ic-tabbar-indicator')
  const animate = Element.prototype.animate
  window.ink = {
    hold: false,
    calls: [],
    held: [],
    middle,
    drop: () => middle(drop()),
    icon: () => middle(document.querySelector('.ic-tabbar [aria-current=page] .ic-tabbar-icon')),
    off: () => Math.hypot(ink.drop().x - ink.icon().x, ink.drop().y - ink.icon().y),
    moving: () => drop().getAnimations().map(a => a.id),
    seek: ms => ink.held.forEach(a => { if (a.playState !== 'idle') a.currentTime = ms }),
    release: () => { ink.hold = false; ink.held.splice(0).forEach(a => { if (a.playState !== 'idle') a.finish() }) },
    take: () => ink.calls.splice(0),
    rgb: css => { paint.fillStyle = css; paint.fillRect(0, 0, 1, 1); return [...paint.getImageData(0, 0, 1, 1).data].slice(0, 3) },
    token: name => ink.rgb(getComputedStyle(tokens[name]).color),
  }
  // Interpolated colours come back in other colour spaces: a canvas turns them all into the pixel on screen.
  const paint = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })
  const tokens = Object.fromEntries(['--text-on-accent', '--text-secondary', '--text-accent', '--accent-block', '--surface-raised'].map(name => {
    const el = document.body.appendChild(document.createElement('i'))
    el.style.color = `var(${name})`
    return [name, el]
  }))
  Element.prototype.animate = function (frames, options) {
    const animation = animate.call(this, frames, options)
    if (!this.closest('.ic-tabbar')) return animation
    if (ink.hold) { animation.pause(); ink.held.push(animation) }
    if (this === drop()) {
      const resolved = animation.effect.getKeyframes()
      ink.calls.push({ id: options.id, ms: options.duration, composite: options.composite, frames: resolved.map(f => f.transform),
        props: [...new Set(resolved.flatMap(f => Object.keys(f)))].filter(k => !['offset', 'computedOffset', 'easing', 'composite'].includes(k)) })
    }
    return animation
  }
}
const translateOf = css => css.match(/translate3d\(([-\d.]+)px, ([-\d.]+)px, 0(?:px)?\)/).slice(1).map(Number)
const scaleOf = css => css.match(/scale\(([\d.]+), ([\d.]+)\)/).slice(1).map(Number)

const withBar = (signal, body) => withPhonePage(signal, seed, async page => {
  const { send, evaluate, wait, go } = page
  const motion = value => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] })
  const start = async (query, locale) => {
    await go(query, locale)
    await wait(shows('mobile-home'))
    await evaluate('document.fonts.ready.then(() => true)')
    await settleFrames(evaluate)
    await evaluate(`(${instrument})()`)
  }
  const click = id => evaluate(`document.querySelector('${tab(id)}').click()`)
  const select = async id => { await click(id); await wait(currentIs(id), id) }
  const inPlace = async what => {
    await settleFrames(evaluate)
    const off = await evaluate('ink.off()')
    assert.ok(off < 0.6, `${what}: the drop is ${off}px off the icon`)
  }
  await body({ ...page, motion, start, click, select, inPlace })
})

renderTest('#452 one drop flows to the tapped tab: transform only, stretched on the way, round and centred at the end', { skip, timeout: 110_000 },
  signal => withBar(signal, async ({ evaluate, wait, size, tap, key, motion, start, click, select, inPlace }) => {
    await size(390, 844)
    await motion('no-preference')
    await start()
    assert.deepEqual(await evaluate(`(() => { const all = document.querySelectorAll('.ic-tabbar-indicator'); return [all.length, all[0].ariaHidden, all[0].parentElement.localName, all[0].textContent] })()`), [1, 'true', 'nav', ''])
    await inPlace('first paint')
    assert.deepEqual(await evaluate('ink.moving()'), [], 'the first place is not a move')

    // Real taps. Each is one move, from the last icon to the tapped one.
    for (const id of ['board', 'quota', 'agents', 'topics']) {
      const from = await evaluate('ink.drop()')
      await evaluate('ink.hold = true')
      await tap(tab(id))
      await wait(`${currentIs(id)} && ink.calls.length > 0`, id)
      const [move, ...more] = await evaluate('ink.take()')
      const goal = await evaluate('ink.icon()')
      const bar = await evaluate("ink.middle(document.querySelector('.ic-tabbar'))")
      assert.deepEqual([more, move.id, move.props], [[], 'ic-tab-ink', ['transform']], id)
      assert.ok(move.ms >= 380 && move.ms <= 460, `${id}: ${move.ms} ms`)
      const [x0] = translateOf(move.frames[0])
      const [x1] = translateOf(move.frames.at(-1))
      assert.ok(Math.abs(bar.left + x0 - from.x) < 0.6 && Math.abs(bar.left + x1 - goal.x) < 0.6, JSON.stringify({ id, x0, x1, from, goal }))
      assert.deepEqual([scaleOf(move.frames[0]), scaleOf(move.frames.at(-1))], [[1, 1], [1, 1]], id)
      const peak = Math.max(...move.frames.map(f => scaleOf(f)[0]))
      assert.ok(peak >= 1.35 && peak <= 1.65, `${id}: stretched to ${peak}`)

      // On the way: an icon under the drop has the inverse colour, an icon off it the plain one, the passed ones too.
      for (const part of [0.05, 0.12, 0.2, 0.3, 0.45, 0.7, 0.999]) {
        await evaluate(`ink.seek(${move.ms * part})`)
        const wrong = await evaluate(`(() => {
          const [on, plain] = [ink.token('--text-on-accent'), ink.token('--text-secondary')]
          const like = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 16)
          const drop = ink.drop()
          return [...document.querySelectorAll('.ic-tabbar-icon')].flatMap(el => {
            const m = ink.middle(el), gap = Math.abs(m.x - drop.x), color = ink.rgb(getComputedStyle(el).color)
            const want = gap + m.w / 2 < drop.w / 2 - 2 ? on : gap - m.w / 2 > drop.w / 2 + 2 ? plain : null
            return want && !like(color, want) ? [el.parentElement.dataset.testid + ' ' + color] : []
          })
        })()`)
        assert.deepEqual(wrong, [], `${id} at ${part}`)
        assert.equal(await evaluate("document.querySelector('.ic-tabbar').scrollWidth > innerWidth || document.documentElement.scrollWidth > innerWidth"), false)
      }
      await evaluate('ink.release()')
      await inPlace(id)
    }

    // The current tab again: it gives way and comes back on the spot, by finger and by keyboard.
    await select('board')
    await wait("ink.moving().length === 0", 'at rest')
    await evaluate('ink.take()')
    const rest = await evaluate("({ css: document.querySelector('.ic-tabbar-indicator').style.transform, at: ink.drop() })")
    for (const again of [() => tap(tab('board')), async () => { await evaluate(`document.querySelector('${tab('board')}').focus()`); await key('Enter', 13); await evaluate(`ink.calls.length || document.activeElement.click()`) }]) {
      await evaluate('ink.hold = true')
      await again()
      await wait('ink.calls.length > 0', 'press')
      const calls = await evaluate('ink.take()')
      assert.deepEqual(calls.map(c => [c.id, c.ms, c.composite, c.props, c.frames]), [['ic-tab-press', 200, 'add', ['transform'], ['scale(1)', 'scale(0.9)', 'scale(1)']]])
      await evaluate('ink.seek(80)')
      const pressed = await evaluate('ink.drop()')
      assert.ok(Math.hypot(pressed.x - rest.at.x, pressed.y - rest.at.y) < 0.1 && Math.abs(pressed.w / rest.at.w - 0.9) < 0.01, JSON.stringify({ pressed, rest }))
      await evaluate('ink.release()')
      assert.equal(await evaluate("document.querySelector('.ic-tabbar-indicator').style.transform"), rest.css)
      await inPlace('after the press')
    }

    // 更多 opens over the page: the highlight and the drop stay. On a page behind it, the drop is on 更多.
    await click('more')
    await wait(shows('more-sheet'))
    await settleFrames(evaluate)
    assert.ok(await evaluate(`${currentIs('board')} && ink.calls.length === 0 && document.querySelector('${tab('more')}').ariaExpanded === 'true'`))
    await inPlace('sheet open')
    await evaluate("document.querySelector('[data-testid=more-settings]').click()")
    await wait(`${currentIs('more')} && ${gone('more-sheet')} && ink.moving().length === 0`, 'settings')
    await inPlace('settings')
  }))

renderTest('#452 taps in mid-flight take over from where the drop is; other changes of place and reduced motion do not animate', { skip, timeout: 110_000 },
  signal => withBar(signal, async ({ send, evaluate, wait, size, motion, start, click, select, inPlace }) => {
    await size(390, 844)
    await motion('no-preference')
    await start()
    const bar = await evaluate("ink.middle(document.querySelector('.ic-tabbar'))")
    await evaluate('ink.hold = true')
    await select('quota')
    await evaluate('ink.take()')
    for (const [ms, id] of [[70, 'board'], [40, 'agents'], [120, 'topics'], [25, 'quota']]) {
      await evaluate(`ink.seek(${ms})`)
      const seen = await evaluate('ink.drop()')
      await select(id)
      await wait('ink.calls.length > 0', id)
      const [move, ...more] = await evaluate('ink.take()')
      assert.deepEqual([more, await evaluate('ink.moving()')], [[], ['ic-tab-ink']], 'one move at a time')
      const [x] = translateOf(move.frames[0])
      const [sx] = scaleOf(move.frames[0])
      // The screen shows straight lines between 60 Hz keyframes, the next move starts from the curve itself.
      assert.ok(Math.abs(bar.left + x - seen.x) < 1 && Math.abs(sx * 38 - seen.w) < 1, JSON.stringify({ id, x, sx, seen }))
      assert.ok(Math.abs(bar.left + translateOf(move.frames.at(-1))[0] - (await evaluate('ink.icon()')).x) < 0.6, id)
    }
    // The current tab again on the way there: the press lies on top of the move and does not stop it.
    await evaluate('ink.seek(60)')
    const before = await evaluate('ink.drop()')
    await click('quota')
    await wait('ink.calls.length > 0', 'press')
    assert.deepEqual((await evaluate('ink.take()')).map(c => c.id), ['ic-tab-press'])
    await evaluate("document.querySelector('.ic-tabbar-indicator').getAnimations().find(a => a.id === 'ic-tab-press').currentTime = 80")
    const both = await evaluate('ink.drop()')
    assert.ok(Math.abs(both.x - before.x) < 0.1 && Math.abs(both.w / before.w - 0.9) < 0.01, JSON.stringify({ before, both }))
    await evaluate('ink.release()')
    await inPlace('after a row of quick taps')

    // Without holding it: taps faster than the drop still end on the last one.
    await evaluate(`(async () => { for (const id of ['topics', 'agents', 'board', 'topics', 'quota', 'board']) { document.querySelector('[data-testid=mobile-tab-' + id + ']').click(); await new Promise(r => setTimeout(r, 45)) } })()`)
    await wait(`${currentIs('board')} && ink.moving().length === 0`, 'quick taps')
    await inPlace('quick taps')

    // Width, font, a bar that was hidden while the tab changed: the drop is there at once.
    await evaluate('ink.take()')
    await size(360, 800)
    await inPlace('360px')
    await useWideFont(evaluate)
    await inPlace('wide font')
    for (const [id, frames] of [['agents', 0], ['topics', 3]]) { // back within the frame, or after a while
      await evaluate("document.querySelector('.ic-tabbar').style.display = 'none'")
      if (frames) await settleFrames(evaluate, frames)
      await select(id)
      await evaluate("document.querySelector('.ic-tabbar').style.display = ''")
      await inPlace('shown again ' + id)
    }
    // Landscape: the label sits beside the icon and stays clear of the drop, which fits into the capsule.
    await size(844, 390)
    await inPlace('landscape')
    const wide = await evaluate("({ drop: ink.drop(), label: ink.middle(document.querySelector('.ic-tabbar .is-active .ic-tabbar-label')), capsule: ink.middle(document.querySelector('.ic-tabbar-capsule')) })")
    assert.ok(wide.label.left - wide.drop.right >= 4 && wide.drop.h <= wide.capsule.h - 8, JSON.stringify(wide))
    await size(390, 844)
    await inPlace('portrait')
    assert.deepEqual(await evaluate('ink.take()'), [], 'none of these is a move')

    // The keyboard hides the home indicator: the bar gets lower, the drop goes with it.
    await send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 47, bottom: 34 } })
    await inPlace('home indicator')
    await send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 0 } })

    // Reduced motion: state changes, nothing moves.
    await motion('reduce')
    for (const id of ['agents', 'agents', 'quota']) {
      await select(id)
      assert.ok(await evaluate('ink.off() < 0.6'), `${id}: the drop is there with the state, not a frame later`)
    }
    assert.deepEqual(await evaluate("[ink.take(), document.querySelector('.ic-tabbar').getAnimations({ subtree: true }).length]"), [[], 0])
  }))

renderTest('#452 drop, icon, label and badge take their colours from the palette and stay readable; the badge lies on top', { skip, timeout: 110_000 },
  signal => withBar(signal, async ({ evaluate, wait, size, start, select, inPlace }) => {
    await size(390, 844)
    await start('&counts=0,0,3')
    await wait(shows('mobile-tab-badge-board'))
    await select('board')
    await inPlace('board')
    assert.equal(await evaluate(`document.querySelector('${tab('board')}').ariaLabel`), `${zh['mobile.board']}，${zh['approvalInbox.decisionsNeeded'].replace('{count}', 3)}`)
    // Hit testing skips the drop, so it is made hittable for this one look at the paint order.
    assert.deepEqual(await evaluate(`(() => {
      const drop = document.querySelector('.ic-tabbar-indicator'), names = (x, y) => document.elementsFromPoint(x, y).map(el => ['ic-tabbar-badge', 'ic-tabbar-icon', 'ic-tabbar-indicator', 'ic-tabbar-capsule'].find(c => el.classList.contains(c))).filter(Boolean)
      const badge = ink.middle(document.querySelector('[data-testid=mobile-tab-badge-board]')), icon = ink.icon()
      const through = names(icon.x, icon.y)
      drop.style.pointerEvents = 'auto'
      const seen = [names(badge.left + 4, badge.y), names(icon.x - 6, icon.y), through.includes('ic-tabbar-indicator')]
      drop.style.pointerEvents = ''
      return seen
    })()`), [['ic-tabbar-badge', 'ic-tabbar-icon', 'ic-tabbar-indicator', 'ic-tabbar-capsule'], ['ic-tabbar-icon', 'ic-tabbar-indicator', 'ic-tabbar-capsule'], false])

    for (const { id: palette } of PALETTES) {
      for (const theme of ['light', 'dark']) {
        await evaluate(`(() => {
          const root = document.documentElement
          Object.assign(root.dataset, { palette: '${palette}', theme: '${theme}' })
          root.classList.toggle('dark', ${theme === 'dark'})
        })()`)
        const read = () => evaluate(`(() => {
          const css = (s, key = 'color') => ink.rgb(getComputedStyle(document.querySelector(s))[key])
          const lum = rgb => { const [r, g, b] = rgb.map(v => v / 255).map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * r + 0.7152 * g + 0.0722 * b }
          const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((p, q) => q - p); return (hi + 0.05) / (lo + 0.05) }
          const [on, off] = ['.ic-tabbar-item.is-active ', '.ic-tabbar-item:not(.is-active) ']
          const got = { drop: css('.ic-tabbar-indicator', 'backgroundColor'), icon: css(on + '.ic-tabbar-icon > svg'), label: css(on + '.ic-tabbar-label'),
            plainIcon: css(off + '.ic-tabbar-icon > svg'), plainLabel: css(off + '.ic-tabbar-label'), capsule: css('.ic-tabbar-capsule', 'backgroundColor') }
          const want = { drop: ink.token('--accent-block'), icon: ink.token('--text-on-accent'), label: ink.token('--text-accent'),
            plainIcon: ink.token('--text-secondary'), plainLabel: ink.token('--text-secondary'), capsule: ink.token('--surface-raised') }
          return { got, want, ratios: { icon: ratio(got.icon, got.drop), drop: ratio(got.drop, got.capsule), label: ratio(got.label, got.capsule), plain: ratio(got.plainLabel, got.capsule) } }
        })()`)
        // Inherited colours follow a frame or two after the palette.
        let c
        await waitUntil(async () => isDeepStrictEqual((c = await read()).got, c.want), { timeoutMs: 3000 }).catch(() => {})
        assert.deepEqual(c.got, c.want, `${palette} ${theme}`)
        assert.ok(c.ratios.icon >= 4.5 && c.ratios.label >= 4.5 && c.ratios.plain >= 4.5, `${palette} ${theme} ${JSON.stringify(c.ratios)}`)
        assert.ok(c.ratios.drop >= 3, `${palette} ${theme}: drop on the capsule ${c.ratios.drop}`)
      }
    }
  }))
