// #461 Sending an answer from the Wish Desk: the button that is pressed, and what is known about the answer since.
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Check, LoaderCircle } from 'lucide-react'
import { rpc } from '../lib/api.js'
import { CONFIRM_MS } from '../lib/card-motion.js'
import { isReducedMotion } from '../lib/motion.js'

/**
 * What this desk has sent and whether the kernel has said yes to it yet. The tick on a row, and on the pressed button of
 * a phone, is drawn from this and from nothing else.
 *
 * A phone shows one card and no list, so its tick needs a moment on screen: the card stays for CONFIRM_MS after the yes,
 * also when the pushed event has taken it off the list before. With the list in sight the next card comes up at once.
 */
export function useDeckReceipts() {
  const [receipts, setReceipts] = useState({}) // card id -> 'sent' | 'done'
  const [held, setHeld] = useState(null) // the card that stays on screen although it may have left the list
  const holdRef = useRef(null) // the same hold: { id, answered, timer, end }

  /** Lets the next card come up now: the tick has been seen, nothing was accepted, or the user went elsewhere. */
  const release = useCallback(() => {
    const hold = holdRef.current
    if (!hold) return
    holdRef.current = null
    clearTimeout(hold.timer)
    setHeld(null)
    hold.end()
  }, [])
  useEffect(() => release, [release])

  /** Sends one answer about `card`. `keep`: no list is in sight, so the card itself has to show the tick. */
  const send = useCallback(async (card, name, payload, { keep = false } = {}) => {
    setReceipts(prev => ({ ...prev, [card.id]: 'sent' }))
    let hold = null
    let ended = null
    if (keep && !isReducedMotion()) {
      release()
      ended = new Promise(resolve => { hold = { id: card.id, answered: false, timer: 0, end: resolve } })
      holdRef.current = hold
      setHeld(card)
    }
    let res
    try {
      res = await rpc(name, payload)
    } catch (err) {
      if (hold && hold === holdRef.current) release()
      throw err
    }
    setReceipts(prev => ({ ...prev, [card.id]: 'done' }))
    if (hold && hold === holdRef.current) {
      hold.answered = true
      clearTimeout(hold.timer)
      hold.timer = setTimeout(release, CONFIRM_MS)
      await ended
    }
    return res
  }, [release])

  /** The held card is no longer listed. Its answer follows in a moment, or it was somebody else: wait no longer than a tick. */
  const holdLeft = useCallback(() => {
    const hold = holdRef.current
    if (hold && !hold.answered && !hold.timer) hold.timer = setTimeout(release, CONFIRM_MS)
  }, [release])

  /** Everything about this card has been dealt with. A later change of it is news again. */
  const forget = useCallback(cardId => setReceipts(prev => {
    if (!prev[cardId]) return prev
    const { [cardId]: _, ...rest } = prev
    return rest
  }), [])

  return { receipts, held, send, holdLeft, release, forget }
}

/**
 * A button of the Wish Desk that sends something. `phase`: '' | 'busy' while the answer is on its way | 'done' once
 * the kernel has said yes. The mark takes the place of the icon, or lies over the label of a button without one, so the
 * button is as wide as before. `locked` is not `disabled`: a disabled button drops the focus to the page. The press is
 * refused here instead, for the pointer, Enter and Space alike.
 */
export function DeckSendButton({ icon: Icon = null, iconSize = 13, phase = '', locked = false, className = '', onClick, children, after = null, ...rest }) {
  return (
    <button
      type="button"
      className={`ic-btn${className ? ` ${className}` : ''}`}
      aria-busy={phase === 'busy' || undefined}
      aria-disabled={locked || undefined}
      data-phase={phase || undefined}
      onClick={() => { if (!locked) onClick() }}
      {...rest}
    >
      <span className={`ic-deck-mark${Icon ? '' : ' is-over'}`} style={Icon ? { width: iconSize, height: iconSize } : undefined} aria-hidden="true">
        {Icon && <span className={phase ? '' : 'is-on'}><Icon size={iconSize} /></span>}
        <span className={phase === 'busy' ? 'is-on' : ''}>{phase && <LoaderCircle size={iconSize} className="ic-spin" />}</span>
        <span className={`ic-deck-mark-tick${phase === 'done' ? ' is-on' : ''}`}><Check size={12} strokeWidth={3} /></span>
      </span>
      <span>{children}</span>
      {after}
    </button>
  )
}
