import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { countCutOff } from '../lib/chip-overflow.js'
import { isReducedMotion } from '../lib/motion.js'

/** Provider filter of the model dialog: one chip per provider plus "all".
 *  Three rows show at once. Edges that cut chips off fade out, and a button below says how many are left. */
export default function ModelProviderSelect({ choices, value, onChange, testId }) {
  const barRef = useRef(null)
  const [cut, setCut] = useState({ top: 0, bottom: 0, left: 0, right: 0 })
  const shown = choices.length > 1

  const measure = useCallback(() => {
    const bar = barRef.current
    if (!bar) return
    const next = countCutOff(bar.getBoundingClientRect(), [...bar.children].map(chip => chip.getBoundingClientRect()))
    setCut(prev => (Object.keys(next).every(edge => next[edge] === prev[edge]) ? prev : next))
  }, [])
  // After every commit, before paint: other providers, the bold selected chip and the language all change the rows.
  useLayoutEffect(measure)
  useEffect(() => {
    if (!shown || typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(measure)
    observer.observe(barRef.current)
    return () => observer.disconnect()
  }, [shown, measure])

  if (!shown) return null
  const total = choices.reduce((sum, c) => sum + c.count, 0)
  const fades = Object.keys(cut).filter(edge => cut[edge] > 0).map(edge => ` has-fade-${edge}`).join('')
  /** The first chip that is not fully shown becomes the top row, so no row is skipped. */
  const showMore = () => {
    const chips = barRef.current.children
    const top = chips[chips.length - cut.bottom].offsetTop - chips[0].offsetTop
    barRef.current.scrollTo({ top, behavior: isReducedMotion() ? 'auto' : 'smooth' })
  }
  return (
    <>
      <div ref={barRef} className={`ic-model-select-providers${fades}`} role="group" aria-label={translate('modelProviderSelect.filterModelProviders')} onScroll={measure} data-testid={testId}>
        {[{ key: '', label: translate('modelProviderSelect.allProviders'), count: total }, ...choices].map(c => (
          <button
            key={c.key}
            type="button"
            className={`ic-chip-btn${value === c.key ? ' active' : ''}`}
            aria-pressed={value === c.key}
            title={c.label}
            data-provider={c.key}
            onClick={() => onChange(c.key)}
          >
            <span className="ic-model-select-provider">{c.label}</span>
            <span className="ic-model-select-provider-count">{c.count}</span>
          </button>
        ))}
      </div>
      {/* The strip stays while the chips can scroll, so reaching the end does not move the models under the pointer. */}
      {(cut.top > 0 || cut.bottom > 0) && (
        <div className="ic-model-select-more">
          {cut.bottom > 0 && (
            // Not a tab stop and never focused: Tab already brings every chip into view, and this goes away at the end.
            <button type="button" tabIndex={-1} onMouseDown={e => e.preventDefault()} onClick={showMore} data-testid={`${testId}-more`}>
              <span>{translate('modelProviderSelect.moreBelow', { count: cut.bottom })}</span>
              <ChevronDown size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </>
  )
}
