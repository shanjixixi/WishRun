// Shared drag separator for the resizable desktop panes (sidebar width, composer height, card drawer width).
// Pointer moves are coalesced to one onPreview per animation frame (callers write a CSS variable directly, so a
// drag never re-renders the pane per move) and onCommit fires once on release; a press without movement calls
// onCancel instead. A native menu, a system screenshot or another app can swallow the release: the gesture then
// ends at the size last held, on the first sign that the button, the capture or the window focus is gone.
// Keyboard: arrow keys nudge by 16px (Shift: 64px), Home resets (Escape too, unless the separator sits in a
// dialog); double-click resets. Callers render it only above 860px, and CSS hides it below.
import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  PANE_DRAG_THRESHOLD,
  PANE_RESIZE_QUERY,
  clampDrawerWidth,
  drawerWidthBounds,
  drawerWidthCss,
  isNarrowDrawer,
  paneKeyAction,
  paneSizeFromDelta,
  readDrawerWidth,
  swallowNextClick,
  writeDrawerWidth,
} from '../lib/pane-resize.js'

export default function PaneResizeHandle({
  orientation = 'vertical',
  className = '',
  testId,
  label,
  title,
  hint,
  valueNow,
  valueMin,
  valueMax,
  sign = 1,
  escapeResets = true,
  getStart,
  clamp = v => v,
  onPreview,
  onCommit,
  onReset,
  onCancel,
  onDragChange,
  onStep,
}) {
  const cleanupRef = useRef(null)
  const [dragging, setDragging] = useState(false)
  // The parent re-renders during a drag (snapshots, resize observers); the gesture always calls the latest props.
  const latest = useRef(null)
  latest.current = { getStart, clamp, onPreview, onCommit, onReset, onCancel, onDragChange, onStep }
  useEffect(() => () => cleanupRef.current?.(), [])

  const vertical = orientation !== 'horizontal'
  const axis = useCallback(e => (vertical ? e.clientX : e.clientY), [vertical])

  const onPointerDown = e => {
    if (e.button !== 0) return
    e.preventDefault()
    cleanupRef.current?.()
    const handle = e.currentTarget
    const pointerId = e.pointerId
    const props = () => latest.current
    const origin = axis(e)
    const start = Number(props().getStart?.()) || 0
    let next = props().clamp(start)
    let moved = false
    let raf = 0
    // Captured pointer: moves over iframes or other panes still reach this gesture.
    try {
      handle.setPointerCapture?.(pointerId)
    } catch {
      // Synthetic or already released pointer: the window listeners below still follow it.
    }
    // The drag cursor lives on the root element, outside every view panel, instead of an overlay.
    const root = document.documentElement
    root.dataset.paneResizing = vertical ? 'col' : 'row'
    const flush = () => {
      raf = 0
      props().onPreview?.(next)
    }
    const onMove = ev => {
      if (ev.pointerId !== pointerId) return
      if (!(ev.buttons & 1)) return finish()
      const delta = axis(ev) - origin
      if (!moved && Math.abs(delta) < PANE_DRAG_THRESHOLD) return
      moved = true
      next = props().clamp(paneSizeFromDelta(start, delta, sign))
      if (!raf) raf = requestAnimationFrame(flush)
    }
    const detach = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      window.removeEventListener('blur', finish)
      handle.removeEventListener('lostpointercapture', finish)
      if (raf) cancelAnimationFrame(raf)
      raf = 0
      try {
        handle.releasePointerCapture?.(pointerId)
      } catch {
        // Already released (element removed or capture lost).
      }
      delete root.dataset.paneResizing
      cleanupRef.current = null
    }
    function onUp(ev) {
      if (ev.pointerId !== pointerId) return
      // The click that follows a drag lands on whatever is under the pointer (e.g. the drawer backdrop).
      if (moved) swallowNextClick()
      finish()
    }
    function finish() {
      detach()
      if (moved) {
        props().onPreview?.(next)
        props().onCommit?.(next)
      } else {
        props().onCancel?.()
      }
      setDragging(false)
      props().onDragChange?.(false)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    window.addEventListener('blur', finish)
    handle.addEventListener('lostpointercapture', finish)
    cleanupRef.current = detach
    props().onPreview?.(next, { initial: true }) // pin the current size before the first move
    setDragging(true)
    props().onDragChange?.(true)
  }

  const onKeyDown = e => {
    const action = paneKeyAction(e.key, e.shiftKey, vertical ? 'vertical' : 'horizontal', { escapeResets })
    if (!action) return
    e.preventDefault()
    e.stopPropagation()
    const props = latest.current
    if (action.type === 'reset') {
      props.onReset?.()
      return
    }
    if (props.onStep) return props.onStep(action.delta)
    const next = props.clamp(paneSizeFromDelta(Number(props.getStart?.()) || 0, action.delta, sign))
    props.onPreview?.(next)
    props.onCommit?.(next)
  }

  const follow = hint ? e => e.currentTarget.style.setProperty('--edge-y', `${e.nativeEvent.offsetY}px`) : undefined
  return (
    <div
      className={`ic-pane-resize ${vertical ? 'is-vertical' : 'is-horizontal'}${dragging ? ' is-dragging' : ''}${className ? ` ${className}` : ''}`}
      role="separator"
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      aria-label={label}
      aria-valuemin={Number.isFinite(valueMin) ? Math.round(valueMin) : undefined}
      aria-valuemax={Number.isFinite(valueMax) ? Math.round(valueMax) : undefined}
      aria-valuenow={Number.isFinite(valueNow) ? Math.round(valueNow) : undefined}
      tabIndex={0}
      title={title}
      data-testid={testId}
      onPointerDown={onPointerDown}
      onPointerEnter={follow}
      onPointerMove={follow}
      onClick={e => e.stopPropagation()}
      onDoubleClick={e => {
        e.preventDefault()
        e.stopPropagation()
        latest.current.onReset?.()
      }}
      onKeyDown={onKeyDown}
    >
      {hint && <span className="ic-sidebar-hint" aria-hidden="true">{hint}</span>}
    </div>
  )
}

/** True above 860px: the only widths where handles render and stored sizes apply. */
export function usePaneResizeEnabled() {
  const [enabled, setEnabled] = useState(() => (
    typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(PANE_RESIZE_QUERY).matches : true
  ))
  useEffect(() => {
    if (!window.matchMedia) return undefined
    const mq = window.matchMedia(PANE_RESIZE_QUERY)
    const onChange = () => setEnabled(mq.matches)
    onChange()
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [])
  return enabled
}

function applyDrawerWidth(el, width) {
  if (!el) return
  if (width == null) {
    el.classList.remove('has-custom-width', 'is-narrow')
    el.style.removeProperty('--ic-drawer-w')
    return
  }
  el.classList.add('has-custom-width')
  el.classList.toggle('is-narrow', isNarrowDrawer(width))
  el.style.setProperty('--ic-drawer-w', drawerWidthCss(width))
}

/**
 * Card detail drawer width. The state lives in the drawer component, not in its presence state, so the drawer
 * keeps its width through the exit animation and reopens at the same width. No stored width, or a window of
 * 860px or less, leaves the stylesheet width in charge.
 */
export function useDrawerWidth() {
  const enabled = usePaneResizeEnabled()
  const [pref, setPref] = useState(() => readDrawerWidth())
  const elRef = useRef(null)
  const width = enabled && pref != null ? clampDrawerWidth(pref) : null
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 0
  const bounds = drawerWidthBounds(viewportWidth)
  return {
    enabled,
    ref: elRef,
    width,
    className: width != null ? ` has-custom-width${isNarrowDrawer(width) ? ' is-narrow' : ''}` : '',
    style: width != null ? { '--ic-drawer-w': drawerWidthCss(width) } : undefined,
    handleProps: {
      valueNow: clampDrawerWidth(width ?? Math.min(bounds.default, viewportWidth), viewportWidth),
      valueMin: bounds.min,
      valueMax: bounds.max,
      sign: -1,
      escapeResets: false,
      getStart: () => elRef.current?.getBoundingClientRect().width || width || bounds.default,
      clamp: w => clampDrawerWidth(w, window.innerWidth),
      onPreview: w => applyDrawerWidth(elRef.current, w),
      onCommit: w => setPref(writeDrawerWidth(w)),
      // A press without movement: put back exactly what the last render applied.
      onCancel: () => applyDrawerWidth(elRef.current, width),
      onReset: () => {
        applyDrawerWidth(elRef.current, null)
        setPref(writeDrawerWidth(null))
      },
    },
  }
}
