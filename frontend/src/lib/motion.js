// Unified enter/exit presence hook for modals, drawers, and popovers.
// Mounts synchronously on `open === true` (so useLayoutEffect refs exist on the very first open render),
// keeps mounted during accelerating CSS exits, and handles rapid 60ms open/close toggles cleanly.
import { useCallback, useEffect, useRef, useState } from 'react'

export function isReducedMotion() {
  try {
    return Boolean(typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}

/**
 * Keeps an overlay mounted while its exit animation plays.
 * Attach `onAnimationEnd` to the slowest closing element (e.g. `.ic-drawer` / `.ic-modal` / popover panel),
 * optionally filtering by `exitAnimName` so faster backdrop or child animations never unmount early.
 * Returns `{ mounted, closing, onAnimationEnd }`.
 */
export function usePresence(open, exitMs = 150, exitAnimName = '') {
  const [exiting, setExiting] = useState(false)
  const wasOpenRef = useRef(Boolean(open))
  const timerRef = useRef(0)

  // Detect true -> false synchronously during render so the node does not unmount for a frame before exit starts.
  const justClosed = wasOpenRef.current && !open && exitMs > 0 && !isReducedMotion()
  if (open) {
    wasOpenRef.current = true
  } else if (!justClosed && !exiting) {
    wasOpenRef.current = false
  }

  useEffect(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = 0
    }
    if (open) {
      wasOpenRef.current = true
      if (exiting) setExiting(false)
      return undefined
    }
    if (!wasOpenRef.current && !exiting) return undefined
    if (exitMs <= 0 || isReducedMotion()) {
      wasOpenRef.current = false
      setExiting(false)
      return undefined
    }
    setExiting(true)
    timerRef.current = setTimeout(() => {
      timerRef.current = 0
      wasOpenRef.current = false
      setExiting(false)
    }, Math.max(exitMs * 6, exitMs + 240))
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = 0
      }
    }
  }, [open, exitMs])

  const onAnimationEnd = useCallback(e => {
    if (open || e.target !== e.currentTarget) return
    if (exitAnimName && e.animationName && e.animationName !== exitAnimName) return
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = 0
    }
    wasOpenRef.current = false
    setExiting(false)
  }, [open, exitAnimName])

  const closing = !open && (exiting || justClosed)
  const mounted = Boolean(open || closing)
  return { mounted, closing, onAnimationEnd }
}

/**
 * Retains the last non-empty value while an overlay is playing its closing animation so
 * controlled props cleared by the parent on close do not flash blank or default copy.
 */
export function useRetainedValue(value, active = Boolean(value)) {
  const ref = useRef(value)
  if (active) ref.current = value
  return active ? value : ref.current
}
