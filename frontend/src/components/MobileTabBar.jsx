import { t as translate } from '../lib/i18n/index.js'
import React, { useLayoutEffect, useRef } from 'react'
import { isReducedMotion } from '../lib/motion.js'
import { countLabel } from '../lib/phone-nav.js'
import { inkAt, inkCover, inkFrames, inkTo, restingInk } from '../lib/tab-ink.js'

const PRESS_MS = 200

/** Middle of an element inside the bar, or null while the bar has no box (hidden while typing on a short screen). */
function centreIn(nav, el) {
  const r = el?.getBoundingClientRect()
  if (!r?.width) return null
  const box = nav.getBoundingClientRect()
  return { x: r.x + r.width / 2 - box.x - nav.clientLeft, y: r.y + r.height / 2 - box.y - nav.clientTop, w: r.width }
}

/**
 * Keeps the one drop under the current icon (#452). Its place is measured, never derived from slot widths: tabs share
 * the width unevenly with long labels, and the landscape bar puts the label beside the icon.
 * - Another tab: the drop flows there (lib/tab-ink.js). Icons take their inverse colour from how far the drop covers
 *   them in each frame, so none is ever light on light, the ones it passes included.
 * - Any other change of place (first paint, rotation, font, language) and reduced motion: it is simply there.
 */
function useInkDrop(current) {
  const navRef = useRef(null)
  const dropRef = useRef(null)
  const ink = useRef({ move: null, y: 0, slide: null, tints: [], press: null, sizes: null }).current

  const place = flow => {
    const nav = navRef.current
    const drop = dropRef.current
    const at = centreIn(nav, nav.querySelector('[aria-current=page] .ic-tabbar-icon'))
    if (!at) {
      // Observed anew, the bar reports its next box even if it is back before the observer saw it gone.
      if (flow) {
        ink.sizes?.unobserve(nav)
        ink.sizes?.observe(nav)
      }
      return
    }
    if (!flow && ink.move && Math.abs(at.x - ink.move.to) < 0.5 && Math.abs(at.y - ink.y) < 0.5) return
    const css = ({ x, scaleX, scaleY }) => `translate3d(${x.toFixed(2)}px, ${at.y.toFixed(2)}px, 0) scale(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)})`
    const before = [ink.slide, ...ink.tints]
    const pose = ink.move && inkAt(ink.move, ink.slide?.currentTime ?? Infinity)
    ink.move = flow && pose && !isReducedMotion() ? inkTo(pose, at.x) : restingInk(at.x)
    ink.y = at.y
    ink.slide = null
    ink.tints = []
    drop.style.transform = css(inkAt(ink.move, Infinity))
    if (ink.move.ms) {
      const frames = inkFrames(ink.move)
      const timing = { duration: ink.move.ms }
      ink.slide = drop.animate(frames.map(f => ({ transform: css(f) })), { ...timing, id: 'ic-tab-ink' })
      for (const icon of nav.querySelectorAll('.ic-tabbar-icon')) {
        const spot = centreIn(nav, icon)
        const cover = frames.map(f => inkCover(f, drop.offsetWidth / 2, spot))
        if (cover.some(Boolean)) {
          ink.tints.push(icon.animate(cover.map(c => ({ color: `color-mix(in srgb, var(--text-on-accent) ${Math.round(c * 100)}%, var(--text-secondary))` })), timing))
        }
      }
    }
    before.forEach(animation => animation?.cancel())
  }

  useLayoutEffect(() => place(true), [current])

  useLayoutEffect(() => {
    const nav = navRef.current
    if (typeof ResizeObserver !== 'function') return undefined
    ink.sizes = new ResizeObserver(() => place(false))
    // Labels too: a wider one beside its icon moves the icon while its tab keeps its size.
    for (const el of [nav, ...nav.querySelectorAll('.ic-tabbar-item, .ic-tabbar-label')]) ink.sizes.observe(el)
    return () => ink.sizes.disconnect()
  }, [])

  /** The current tab again: the drop gives way under the finger and stays where it is, or on its way. */
  const press = () => {
    if (isReducedMotion() || ink.press?.playState === 'running') return
    ink.press = dropRef.current.animate(
      [{ transform: 'scale(1)', easing: 'ease-out' }, { transform: 'scale(0.9)', offset: 0.4, easing: 'ease-in-out' }, { transform: 'scale(1)' }],
      { duration: PRESS_MS, composite: 'add', id: 'ic-tab-press' },
    )
  }
  return { navRef, dropRef, press }
}

/**
 * Bottom tab bar of the phone shell (<= 860px, #372 / #423): a capsule (#452) in a flex row under .ic-body, not a fixed
 * overlay, so page content, save bars and the chat composer end above it by layout.
 * `current` is the one highlighted tab (phoneTabOf). 更多 opens a sheet: `sheetOpen` is its expanded state, and
 * opening it does not move the highlight.
 * `badges[id]` = { count, title, tone }; a zero count draws nothing. A number asks for attention, so a tab only gets
 * one for things its page lets the user deal with. Work in progress is a state, not a request: it has no badge.
 */
export default function MobileTabBar({ items, current, sheetOpen = false, badges = {}, onSelect }) {
  const { navRef, dropRef, press } = useInkDrop(current)
  return (
    <nav ref={navRef} className="ic-tabbar" aria-label={translate('mobile.tabs')} data-testid="mobile-tabbar">
      <div className="ic-tabbar-capsule">
        {items.map(({ id, label, shortLabel = label, icon: Icon }) => {
          const active = id === current
          const badge = badges[id]?.count > 0 ? badges[id] : null
          return (
            <button
              key={id}
              type="button"
              className={`ic-tabbar-item${active ? ' is-active' : ''}`}
              aria-current={active ? 'page' : undefined}
              aria-haspopup={id === 'more' ? 'dialog' : undefined}
              aria-expanded={id === 'more' ? sheetOpen : undefined}
              aria-label={badge ? translate('mobile.tabWithBadge', { label, badge: badge.title }) : label}
              title={badge?.title}
              onClick={() => { if (active) press(); onSelect(id) }}
              data-testid={`mobile-tab-${id}`}
            >
              <span className="ic-tabbar-icon">
                <Icon size={22} strokeWidth={1.7} />
                {badge && <span className={`ic-tabbar-badge is-${badge.tone}`} data-testid={`mobile-tab-badge-${id}`}>{countLabel(badge.count)}</span>}
              </span>
              <span className="ic-tabbar-label">{shortLabel}</span>
            </button>
          )
        })}
      </div>
      <span ref={dropRef} className="ic-tabbar-indicator" aria-hidden="true" />
    </nav>
  )
}
