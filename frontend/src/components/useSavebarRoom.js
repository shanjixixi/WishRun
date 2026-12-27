import { useLayoutEffect } from 'react'

/**
 * A phone's save bar floats over the end of the settings page (#472). While `active`, the row being typed in moves
 * clear of the bar, and with the keyboard up the page ends at the keyboard's upper edge, which lifts the bar onto it.
 * A phone's keyboard covers the page without making it shorter, see useAboveKeyboard.js.
 */
export default function useSavebarRoom(scrollRef, active) {
  useLayoutEffect(() => {
    const viewport = window.visualViewport
    const scroller = scrollRef.current
    if (!active || !viewport || !scroller) return undefined
    let lift = ''
    const fit = () => {
      if (viewport.scale !== 1) return
      const covered = document.documentElement.clientHeight - viewport.height > 120
      const under = scroller.getBoundingClientRect().bottom - viewport.offsetTop - viewport.height
      const next = covered && under > 0 ? `${Math.round(under)}px` : ''
      if (next === lift) return
      lift = next
      scroller.style.setProperty('--keyboard-lift', lift)
    }
    let frame = 0
    const revealNow = () => {
      const field = document.activeElement
      const bar = scroller.querySelector('.ic-set-savebar')
      if (!bar || !scroller.contains(field) || bar.contains(field) || !field.matches('input, textarea, select')) return
      const row = field.closest('.ic-set-row') || field
      const over = Math.min(
        row.getBoundingClientRect().bottom - bar.getBoundingClientRect().top + 8,
        // A row taller than what is left keeps the field itself on the screen.
        field.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 72,
      )
      if (over > 0) scroller.scrollTop += over
    }
    // After the browser's own scroll to the field.
    const reveal = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(revealNow)
    }
    const onResize = () => {
      fit()
      reveal()
    }
    onResize()
    viewport.addEventListener('resize', onResize)
    viewport.addEventListener('scroll', fit)
    scroller.addEventListener('focusin', reveal)
    return () => {
      cancelAnimationFrame(frame)
      viewport.removeEventListener('resize', onResize)
      viewport.removeEventListener('scroll', fit)
      scroller.removeEventListener('focusin', reveal)
      scroller.style.removeProperty('--keyboard-lift')
    }
  }, [scrollRef, active])
}
