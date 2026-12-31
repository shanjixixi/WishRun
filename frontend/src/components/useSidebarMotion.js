import { useLayoutEffect, useRef, useState } from 'react'
import { isReducedMotion } from '../lib/motion.js'
import {
  SIDEBAR_WIDTH_DEFAULT, SIDEBAR_WIDTH_MIN, clampSidebarWidth, readSidebarWidth, sidebarWidthBounds, writeSidebarWidth,
} from '../lib/pane-resize.js'
import { SIDEBAR_RAIL_WIDTH } from '../lib/sidebar.js'
import { dragFrame, readSidebarStyle, sidebarFrame, writeSidebarStyle } from '../lib/sidebar-motion.js'

// Dragging uses the real flex width down to the expanded minimum. Below it, and in a timed
// fold, the layout is frozen and the contents are counter-scaled so text and icons stay sharp
// while the panel clips them.
function bindLayers(body) {
  const side = body.querySelector('.ic-sidebar')
  const edge = body.querySelector('.ic-sidebar-resize')
  const main = body.querySelector('.ic-main')
  const boxes = [...side.querySelectorAll(':scope > :not(.ic-skip-link)')]
  const labels = [
    side.querySelector('.ic-sb-head-title'), side.querySelector('.ic-sb-top .ic-sb-label'),
    ...side.querySelectorAll('.ic-sb-section'), ...side.querySelectorAll('.ic-sb-foot .ic-sb-label'),
  ]
  const rail = side.querySelector('.ic-sb-railmid')
  const caret = side.querySelector('.ic-sb-new-caret')
  const viewport = window.innerWidth
  return {
    draw({ width, main: left, hidden }, slide, { base = left, fadeOnly = false } = {}) {
      const mode = fadeOnly ? 'fade' : 'move'
      if (body.dataset.sidebarMotion !== mode) body.dataset.sidebarMotion = mode
      // Scope the preview to the two consumers. App owns the persisted width on .ic-body.
      const size = fadeOnly ? '' : `${base}px`
      side.style.setProperty('--sidebar-w', size)
      edge.style.setProperty('--sidebar-w', size)
      const scale = !fadeOnly && width !== base
      side.style.transform = scale ? `scaleX(${width / base})` : ''
      for (const box of boxes) box.style.transform = scale ? `scaleX(${base / width})` : ''
      edge.style.transform = scale ? `translateX(${width - base}px)` : ''
      main.style.transform = !fadeOnly && left !== base
        ? `translateX(${left - base}px) scaleX(${(viewport - left) / (viewport - base)})` : ''
      for (const [i, label] of labels.entries()) {
        const q = hidden[Math.min(i, 9)]
        label.style.opacity = 1 - q
        const x = slide ? `translateX(${-10 * q}px)` : ''
        if (i === 2 || i === 3) label.style.setProperty('--label-shift', x)
        else label.style.transform = x
      }
      // Delay the two flyout buttons until the list beneath them has cleared.
      rail.style.opacity = Math.max(0, hidden[3] * 4 - 3)
      caret.style.opacity = 0.75 * (1 - hidden[1])
    },
    clear() {
      delete body.dataset.sidebarMotion
      side.style.removeProperty('--sidebar-w')
      edge.style.removeProperty('--sidebar-w')
      for (const node of [side, edge, main, ...boxes, ...labels, rail, caret]) {
        node.style.removeProperty('transform')
        node.style.removeProperty('opacity')
        node.style.removeProperty('--label-shift')
      }
    },
  }
}

/** `scale` is the display scale (lib/ui-scale.js): the rail and a sidebar that was never dragged follow it. */
export default function useSidebarMotion(bodyRef, isMobile, rail, onRail, scale = 1) {
  const railWidth = SIDEBAR_RAIL_WIDTH * scale
  const defaultWidth = SIDEBAR_WIDTH_DEFAULT * scale
  const [pref, setPref] = useState(readSidebarWidth)
  const [style, setStyle] = useState(readSidebarStyle)
  const active = useRef(null)
  const gesture = useRef(null)
  const expanded = () => clampSidebarWidth(pref ?? defaultWidth, window.innerWidth)
  const width = () => rail ? railWidth : expanded()

  function clear() {
    const run = active.current
    if (!run) return
    cancelAnimationFrame(run.raf)
    run.layers.clear()
    active.current = null
  }

  useLayoutEffect(() => {
    const cancel = () => {
      gesture.current = null
      clear()
    }
    window.addEventListener('resize', cancel)
    return () => {
      window.removeEventListener('resize', cancel)
      cancel()
    }
  }, [isMobile])

  function takeOver() {
    if (!active.current) {
      active.current = {
        layers: bindLayers(bodyRef.current),
        frame: dragFrame(width(), style),
        rail,
      }
    }
    cancelAnimationFrame(active.current.raf)
    return active.current
  }

  function paint(run, frame, reduced, layout) {
    run.frame = frame
    run.layers.draw(frame, !reduced && style === 'cascade', layout)
  }

  function animate(next, options) {
    const run = takeOver()
    const from = run.frame
    const target = next ? railWidth : expanded()
    const reduced = isReducedMotion()
    const layout = { base: options?.release || options?.detach ? from.main : expanded(), fadeOnly: reduced }
    const start = performance.now()
    run.rail = next
    onRail(next)
    function tick(now) {
      const frame = sidebarFrame(from, target, Math.max(0, now - start), style, { ...options, reduced })
      if (frame.done) return clear()
      paint(run, frame, reduced, layout)
      run.raf = requestAnimationFrame(tick)
    }
    tick(start)
  }

  function resize(next) {
    gesture.current = null
    clear()
    onRail(false)
    setPref(writeSidebarWidth(next))
  }

  function toggle() {
    gesture.current = null
    animate(!(active.current?.rail ?? rail))
  }

  function preview(w, { initial } = {}) {
    if (initial) {
      gesture.current = { expanded: w >= SIDEBAR_WIDTH_MIN, interrupted: active.current && takeOver().frame }
      return
    }
    const drag = gesture.current
    if (!drag) return
    // A rail can be pulled out. Once expanded, the main area stays at the minimum while
    // the panel follows the pointer below it. Reversing before release cancels the fold.
    if (w >= SIDEBAR_WIDTH_MIN) drag.expanded = true
    const run = takeOver()
    const frame = dragFrame(w, style, { expanded: drag.expanded })
    const reduced = isReducedMotion()
    if (!drag.interrupted) return paint(run, frame, reduced)
    // The button can still be hiding labels above 160px. Keep the edge under the pointer
    // immediately and blend the current labels and main area back onto the drag curve.
    drag.started ??= performance.now()
    function resume(now) {
      const t = Math.max(0, (now - drag.started) / 100)
      if (t >= 1) {
        drag.interrupted = null
        return paint(run, frame, reduced)
      }
      const blend = (to, from) => to * t + from * (1 - t)
      const hidden = frame.hidden.map((q, i) => blend(q, drag.interrupted.hidden[i]))
      paint(run, { ...frame, main: blend(frame.main, drag.interrupted.main), hidden }, reduced, { base: frame.main })
      run.raf = requestAnimationFrame(resume)
    }
    resume(performance.now())
  }

  return {
    width: !isMobile && pref != null ? clampSidebarWidth(pref) : null,
    toggle,
    settings: {
      style,
      isDefault: !rail && (pref == null || pref === Math.round(defaultWidth)),
      select(value) {
        setStyle(value)
        writeSidebarStyle(value)
      },
      reset: () => resize(null),
    },
    handle: {
      valueNow: width(),
      valueMin: railWidth,
      valueMax: sidebarWidthBounds(window.innerWidth).max,
      getStart: () => active.current?.frame.width ?? width(),
      clamp: w => Math.max(railWidth, Math.min(w, sidebarWidthBounds(window.innerWidth).max)),
      onPreview: preview,
      onCommit(w) {
        const drag = gesture.current
        gesture.current = null
        if (!drag) return
        if (w < SIDEBAR_WIDTH_MIN) animate(true, style === 'ease' ? { detach: true } : { release: true })
        else resize(clampSidebarWidth(w, window.innerWidth))
      },
      onCancel() {
        if (gesture.current && active.current) animate(active.current.rail)
        gesture.current = null
      },
      onStep(delta) {
        if (rail) {
          if (delta > 0) animate(false)
        } else if (width() + delta < SIDEBAR_WIDTH_MIN) animate(true)
        else resize(clampSidebarWidth(width() + delta, window.innerWidth))
      },
      onReset: () => resize(null),
    },
  }
}
