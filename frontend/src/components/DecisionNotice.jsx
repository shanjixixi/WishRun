import React from 'react'
import { ChevronDown, ChevronUp, Layers } from 'lucide-react'
import { decisionTitle, reviewQuestion } from '../lib/i18n/kernel.js'
import { t as translate } from '../lib/i18n/index.js'
import { isDecisionPutAside } from '../lib/card-deck.js'

/**
 * #346 An open decision outside the Wish Desk: what is asked, how many questions, and the way to its card. It never
 * submits an answer. Only the desk shows every question and names the version that is answered.
 * With `onToggleFold` (topic chat) it folds into one bar and back. Folding is view only.
 */
export default function DecisionNotice({ question, cards, heading, fallbackTitle, className, onOpenDeck, folded = false, onToggleFold, ...rest }) {
  const shown = reviewQuestion(question)
  const questions = Array.isArray(question.questions) ? question.questions : []
  const first = questions[0]?.prompt || ''
  const brief = first && first !== question.title ? first : shown.why
  const putAside = isDecisionPutAside(question, cards)
  const title = <>{putAside ? translate('decision.putAside') : heading}{decisionTitle(shown.title) || fallbackTitle}</>
  const count = <span className="ic-badge">{translate('decision.questionCount', { count: questions.length || 1 })}</span>
  const toggle = onToggleFold && (
    <button
      type="button"
      className="ic-btn sm ghost ic-decision-fold"
      onClick={onToggleFold}
      aria-expanded={!folded}
      title={translate(folded ? 'decision.expandHint' : 'decision.collapseHint')}
      data-testid="decision-fold-toggle"
    >
      {folded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronUp size={13} aria-hidden="true" />}
      {translate(folded ? 'decision.expand' : 'decision.collapse')}
    </button>
  )
  const isFolded = Boolean(toggle && folded)
  return (
    <div
      {...rest}
      className={`${className} ic-decision-notice${putAside ? ' is-put-aside' : ''}${isFolded ? ' is-folded' : ''}`}
      data-testid="decision-notice"
      data-card-id={question.cardId || ''}
      data-folded={toggle ? String(isFolded) : undefined}
    >
      {isFolded ? (
        <button type="button" className="ic-decision-fold-main" onClick={onToggleFold} aria-expanded="false" data-testid="decision-fold-main">
          <span className="ic-decision-fold-dot" aria-hidden="true" />
          <strong>{title}</strong>
          {count}
        </button>
      ) : (
        <div className="ic-decision-notice-head">
          <strong>{title}</strong>
          {count}
          {toggle}
        </div>
      )}
      {!isFolded && brief && <div className="ic-decision-notice-brief">{brief}</div>}
      {isFolded && toggle}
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
