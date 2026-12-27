// #463 A button for something that takes a moment: it keeps its width and the focus while the answer is on its way.
import React, { useRef } from 'react'
import { LoaderCircle } from 'lucide-react'

/**
 * With an `icon` the spinner takes the place of the icon and the label stays; a screen reader hears `busyLabel`. Without
 * one, both labels lie in one cell that is as wide as the longer of them (`.ic-busy-slot`). A button that never shows
 * `busyLabel` leaves it out and keeps no room for it.
 *
 * `busy` is not `disabled`: a disabled button drops the focus to the page. The press is refused here instead, for the
 * pointer, Enter and Space alike, and for a submit button also what Enter in a field of the form does. `disabled` stays
 * for a button that cannot be used at all.
 */
export default function BusyButton({ busy = false, icon: Icon = null, iconSize = 13, strokeWidth, label, busyLabel, type = 'button', className = '', onClick, ...rest }) {
  // `busy` arrives with the next render. Until then the promise of `onClick` tells that the first press is still at work.
  const runningRef = useRef(false)
  const press = e => {
    if (busy || runningRef.current) {
      e.preventDefault()
      return
    }
    const run = onClick?.(e)
    if (typeof run?.finally !== 'function') return
    runningRef.current = true
    run.finally(() => { runningRef.current = false })
  }
  return (
    <button
      type={type}
      className={`ic-btn${className ? ` ${className}` : ''}`}
      aria-busy={busy}
      aria-disabled={busy || undefined}
      aria-label={Icon && busy ? busyLabel : undefined}
      onClick={press}
      {...rest}
    >
      {Icon && (busy
        ? <LoaderCircle size={iconSize} strokeWidth={strokeWidth} className="ic-spin" aria-hidden="true" />
        : <Icon size={iconSize} strokeWidth={strokeWidth} aria-hidden="true" />)}
      {Icon || !busyLabel ? <span>{label}</span> : (
        <span className="ic-busy-slot">
          <span aria-hidden={busy || undefined}>{label}</span>
          <span aria-hidden={!busy || undefined}>{busyLabel}</span>
        </span>
      )}
    </button>
  )
}
