import { useLayoutEffect } from 'react'
import { watchKeyboard } from '../lib/keyboard-viewport.js'

// Scroll only the first scrollable ancestor inside the dialog. scrollIntoView would also move the page underneath.
function revealField(dialog) {
  const field = document.activeElement
  if (!dialog.contains(field) || !field.matches('input, textarea')) return
  for (let area = field.parentElement; area && area !== dialog; area = area.parentElement) {
    if (area.scrollHeight <= area.clientHeight || !/^(auto|scroll)$/.test(getComputedStyle(area).overflowY)) continue
    const bounds = area.getBoundingClientRect()
    const input = field.getBoundingClientRect()
    if (input.top < bounds.top || input.bottom > bounds.bottom) {
      area.scrollTop += input.top - bounds.top - (bounds.height - input.height) / 2
    }
    break
  }
}

// A fixed backdrop sets the available space. Its child can be a centered form or a full-height sheet.
function fitBackdrop(dialog) {
  const layer = dialog.parentElement
  if (!layer?.classList.contains('ic-backdrop')) return
  const phone = window.matchMedia('(max-width: 860px)')
  const reveal = () => revealField(dialog)
  // Measure again once the browser has applied the new layout (including a footer that wrapped).
  const sizes = new ResizeObserver(reveal)
  let stop
  const sync = () => {
    stop?.()
    if (!phone.matches) return
    stop = watchKeyboard(left => {
      layer.classList.toggle('is-above-keyboard', Boolean(left))
      if (left) {
        layer.style.setProperty('--keyboard-top', `${left.top}px`)
        layer.style.setProperty('--keyboard-height', `${left.height}px`)
        dialog.addEventListener('focusin', reveal)
        sizes.observe(dialog.querySelector('.ic-modal-body') || dialog)
        reveal()
      } else {
        sizes.disconnect()
        dialog.removeEventListener('focusin', reveal)
        layer.style.removeProperty('--keyboard-top')
        layer.style.removeProperty('--keyboard-height')
      }
    })
  }
  sync()
  phone.addEventListener('change', sync)
  return () => {
    phone.removeEventListener('change', sync)
    stop?.()
  }
}

/**
 * A phone's keyboard covers the page without making it shorter. While `active`, the layer in `ref` ends above the
 * keyboard, and the field being typed in moves to the middle of what is left (#459). The chat page fits itself the same
 * way (WorkbenchView.jsx).
 */
export default function useAboveKeyboard(ref, active, { backdrop = false } = {}) {
  useLayoutEffect(() => {
    const viewport = window.visualViewport
    const el = ref.current
    if (!active || !viewport || !el) return undefined
    if (backdrop) return fitBackdrop(el)
    const stop = watchKeyboard(left => {
      el.style.height = left ? `${left.height}px` : ''
      el.style.marginTop = left ? `${left.top}px` : ''
    })
    // After watchKeyboard's own listener: the layer already has its new height.
    const onResize = () => {
      const field = document.activeElement
      if (el.contains(field) && field.matches('textarea, input')) field.scrollIntoView({ block: 'center' })
    }
    viewport.addEventListener('resize', onResize)
    return () => {
      viewport.removeEventListener('resize', onResize)
      stop()
    }
  }, [ref, active, backdrop])
}
