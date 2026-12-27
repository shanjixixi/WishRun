import React from 'react'
import { ChevronDown, ChevronUp, Layers } from 'lucide-react'
import { decisionTitle, reviewQuestion } from '../lib/i18n/kernel.js'
import { t as translate } from '../lib/i18n/index.js'
import { isDecisionPutAside } from '../lib/card-deck.js'

/**
 * #346 An open decision outside the Wish Desk: what is asked, how many questions, and the way to its card. It never
 * submits an answer. Only the desk shows every question and names the version that is answered.
 */
export default function DecisionNotice({
  question, cards, heading, fallbackTitle, className, onOpenDeck, folded = false, onToggleFold, ...rest
}) {
  const shown = reviewQuestion(question)
  const questions = Array.isArray(question.questions) ? question.questions : []
  const first = questions[0]?.prompt || ''
  const brief = first && first !== question.title ? first : shown.why
  const putAside = isDecisionPutAside(question, cards)
  const isFolded = Boolean(onToggleFold && folded)
  const prefix = putAside ? translate('decision.putAside') : heading
  const title = decisionTitle(shown.title) || fallbackTitle
  const count = <span className="ic-badge">{translate('decision.questionCount', { count: questions.length || 1 })}</span>
  const toggleLabel = isFolded ? translate('decision.expand') : translate('decision.collapse')
  const Chevron = isFolded ? ChevronDown : ChevronUp
  return (
    <div
      {...rest}
      className={`${className} ic-decision-notice${putAside ? ' is-put-aside' : ''}${isFolded ? ' is-folded' : ''}`}
      data-testid="decision-notice"
      data-card-id={question.cardId || ''}
      data-folded={onToggleFold ? isFolded : undefined}
    >
      <div className="ic-decision-notice-head">
        {isFolded ? (
          <button
            type="button"
            className="ic-decision-fold-main"
            onClick={onToggleFold}
            aria-expanded="false"
            title={prefix + title}
            data-testid="decision-fold-main"
          >
            <span className="ic-decision-fold-dot" aria-hidden="true" />
            <strong><span>{prefix}</span>{title}</strong>
            {count}
          </button>
        ) : (
          <><strong>{prefix}{title}</strong>{count}</>
        )}
        {onToggleFold && (
          <button
            type="button"
            className="ic-btn sm ghost ic-decision-fold"
            onClick={onToggleFold}
            aria-expanded={!isFolded}
            aria-label={toggleLabel}
            title={isFolded ? translate('decision.expandHint') : translate('decision.collapseHint')}
            data-testid="decision-fold-toggle"
          >
            <Chevron size={13} aria-hidden="true" />
            <span>{toggleLabel}</span>
          </button>
        )}
      </div>
      {!isFolded && brief && <div className="ic-decision-notice-brief">{brief}</div>}
      <button
        type="button"
        className={`ic-btn sm${putAside ? '' : ' primary'}`}
        onClick={() => onOpenDeck?.(question.cardId || '')}
        data-testid="decision-open-desk"
      >
        <Layers size={13} aria-hidden="true" />
        {translate('decision.openDesk')}
      </button>
    </div>
  )
}
