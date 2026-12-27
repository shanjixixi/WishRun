import React, { useEffect, useState } from 'react'
import { isReducedMotion } from '../lib/motion.js'
import { SWAP_REST_MS } from '../lib/phase-roll.js'

/**
 * #462 Old and new content in one grid cell: the old leaves while the new arrives (.ic-roll, .ic-icon-swap). At rest, and
 * always under reduced motion, only the current one is there, without an animation class.
 */
export default function Swap({ value, className, draw = v => v }) {
  const [swap, setSwap] = useState({ value, leaving: null })
  if (swap.value !== value) setSwap({ value, leaving: isReducedMotion() ? null : swap.value })
  const { leaving } = swap
  useEffect(() => {
    if (leaving === null) return undefined
    const id = setTimeout(() => setSwap(prev => ({ ...prev, leaving: null })), SWAP_REST_MS)
    return () => clearTimeout(id)
  }, [value, leaving])
  return (
    <span className={className}>
      {leaving !== null && <span key={leaving} className="is-out" aria-hidden="true">{draw(leaving)}</span>}
      <span key={value} className={leaving === null ? undefined : 'is-in'}>{draw(value)}</span>
    </span>
  )
}
