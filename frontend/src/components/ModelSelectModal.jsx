// The one centred model dialog: the topic picker (ModelPicker) and the agent form (ModelCombobox) both render it, so
// search, provider chips, keyboard handling and visibility management are the same.
//
// Two modes. Selecting (default) lists visible models only; the current / queued model stays listed even when hidden.
// Managing lists every model and a row only toggles its visibility: `onSelect` is unreachable from there.
import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { Check, Eye, EyeOff, RefreshCw, Search, X } from 'lucide-react'
import ModelProviderSelect from './ModelProviderSelect.jsx'
import useDialogFocus from './useDialogFocus.js'
import { formatContextWindowLabel } from '../lib/api.js'
import { isImeComposing } from '../lib/ime.js'
import { flattenPickerItems, movePickerIndex } from '../lib/model-picker.js'
import { filterPickerProviders, providerChoices } from '../lib/model-providers.js'
import { hiddenModels, manageableModelGroups, selectableModelGroups } from '../lib/model-visibility.js'

const SHORT_FRAME = 480

/**
 * The part of the page that is really visible. A fixed overlay follows the layout viewport, which an on-screen keyboard
 * does not shrink; the visual viewport does (skipped while pinch-zoomed), and on phones .ic-shell already tracks it.
 */
function visibleFrame() {
  const page = window.innerHeight
  const view = window.visualViewport
  let top = 0
  let bottom = page
  if (view && view.scale === 1) {
    top = view.offsetTop
    bottom = Math.min(bottom, view.offsetTop + view.height)
  }
  const shell = document.querySelector('.ic-shell')?.getBoundingClientRect()
  if (shell?.height > 0) {
    top = Math.max(top, shell.top)
    bottom = Math.min(bottom, shell.bottom)
  }
  return { top, below: Math.max(0, page - bottom), short: bottom - top < SHORT_FRAME }
}

function useVisibleFrame() {
  const [frame, setFrame] = useState(visibleFrame)
  useLayoutEffect(() => {
    const update = () => setFrame(prev => {
      const next = visibleFrame()
      return next.top === prev.top && next.below === prev.below && next.short === prev.short ? prev : next
    })
    update()
    const view = window.visualViewport
    const shell = document.querySelector('.ic-shell')
    const observer = shell && typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null
    observer?.observe(shell)
    window.addEventListener('resize', update)
    view?.addEventListener('resize', update)
    view?.addEventListener('scroll', update)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', update)
      view?.removeEventListener('resize', update)
      view?.removeEventListener('scroll', update)
    }
  }, [])
  return frame
}

/**
 * `getGroups(query)` returns the picker groups of model-picker.js. Items carry harness, fullModel, short, sub, tooltip,
 * providerLabel, contextWindow, isCurrent and isPending. `allowCustom` offers the typed text as a model id.
 */
export default function ModelSelectModal({
  testId,
  title,
  subtitle = '',
  label,
  getGroups,
  allowCustom = false,
  notices = null,
  tail = null,
  footer = '',
  refreshing = false,
  refreshDisabled = false,
  onRefresh,
  busyId = '',
  onSelect,
  onClose,
  overlayRef,
  closing = false,
  onAnimationEnd,
}) {
  const listId = useId()
  const dialogRef = useRef(null)
  const searchRef = useRef(null)
  const optionRefs = useRef([])
  const [query, setQuery] = useState('')
  const [provider, setProvider] = useState('')
  const [managing, setManaging] = useState(false)
  const [active, setActive] = useState(-1)
  const frame = useVisibleFrame()
  const hidden = useSyncExternalStore(hiddenModels.subscribe, hiddenModels.getSnapshot)

  const typed = query.trim()
  const allGroups = useMemo(() => getGroups(''), [localeTag(), getGroups])
  const matches = useMemo(() => (typed ? getGroups(typed) : allGroups), [getGroups, typed, allGroups])
  const everything = useMemo(() => manageableModelGroups(allGroups, hidden), [allGroups, hidden])
  const listed = useMemo(
    () => (managing ? everything : selectableModelGroups(allGroups, hidden).groups),
    [managing, everything, allGroups, hidden],
  )
  const choices = useMemo(
    () => providerChoices(flattenPickerItems(listed).filter(item => item.providerLabel)),
    [listed],
  )
  const selected = choices.length > 1 && choices.some(c => c.key === provider) ? provider : ''
  const hiddenHere = flattenPickerItems(everything).filter(item => item.isHidden).length

  const inProvider = filterPickerProviders(matches, selected)
  const { groups: selectable, omitted } = selectableModelGroups(inProvider, hidden)
  const groups = managing ? manageableModelGroups(inProvider, hidden) : [...selectable]
  // An id that is discovered but hidden may still be typed in full: hiding filters lists, it does not forbid a model.
  if (!managing && allowCustom && typed && !flattenPickerItems(selectable).some(item => item.fullModel === typed)) {
    groups.push({
      harness: 'custom-id',
      items: [{ id: `custom:${typed}`, fullModel: typed, short: translate('models.useCustomModel', { trimmedQuery: typed }), sub: typed, isCustom: true }],
    })
  }
  const items = flattenPickerItems(groups)
  const modelsListed = items.some(item => item.harness)
  const listedKeys = managing ? items.map(item => item.visibilityKey) : []

  const onDismiss = () => onClose?.(true)
  useDialogFocus(dialogRef, { open: !closing, onEscape: onDismiss })
  useEffect(() => { setActive(-1) }, [query, selected, managing])
  useEffect(() => { if (provider && !selected) setProvider('') }, [provider, selected])
  useEffect(() => { if (active >= 0) optionRefs.current[active]?.focus?.() }, [active])
  useEffect(() => {
    dialogRef.current?.querySelector('[role="option"][aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [managing])

  const onKeyDown = e => {
    if (isImeComposing(e)) return
    // Handled here as well as in useDialogFocus: page-level Esc handlers must not see it.
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onDismiss()
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next = movePickerIndex(active, e.key === 'ArrowDown' ? 1 : -1, items.length)
      setActive(next)
      if (next < 0) searchRef.current?.focus?.()
      return
    }
    if (e.key === 'Enter' && e.target === searchRef.current) {
      e.preventDefault()
      if (managing || busyId) return
      // Nothing typed or filtered: Enter confirms the current model instead of taking whatever is listed first.
      const pick = typed || selected ? items[0] : items.find(item => item.isCurrent)
      if (pick) onSelect?.(pick)
    }
  }

  const renderRow = (item, index) => {
    const context = item.contextWindow ? formatContextWindowLabel(item.contextWindow) : ''
    const main = (
      <span className="ic-model-option-main">
        <span className="ic-model-option-name">{item.short}</span>
        {item.sub && <span className="ic-model-option-sub">{item.sub}</span>}
      </span>
    )
    const badge = item.isHidden
      ? <span className="ic-badge ic-model-select-hidden" data-testid={`${testId}-hidden-badge`}>{translate('modelSelect.hidden')}</span>
      : null
    const shared = {
      type: 'button',
      ref: el => { optionRefs.current[index] = el },
      onFocus: () => setActive(index),
      'data-model': item.fullModel || '',
      'data-harness': item.harness || '',
    }
    if (managing) {
      return (
        <button
          key={item.visibilityKey}
          {...shared}
          role="switch"
          aria-checked={!item.isHidden}
          className={`ic-model-option ic-model-select-row${item.isCurrent ? ' is-current' : ''}${item.isHidden ? ' is-hidden-model' : ''}`}
          data-testid={`${testId}-visibility`}
          title={[item.fullModel, item.isHidden ? translate('modelSelect.clickToShow') : translate('modelSelect.clickToHide')].join(' · ')}
          onClick={() => hiddenModels.setHidden([item.visibilityKey], !item.isHidden)}
        >
          {main}
          {badge}
          <span className="ic-model-select-eye" aria-hidden="true">{item.isHidden ? <EyeOff size={15} /> : <Eye size={15} />}</span>
        </button>
      )
    }
    return (
      <button
        key={item.id}
        {...shared}
        role="option"
        aria-selected={Boolean(item.isCurrent)}
        className={`ic-model-option${item.isCurrent ? ' is-current' : ''}${item.isPending ? ' is-pending' : ''}${item.source === 'catalog' ? ' is-catalog' : ''}`}
        data-testid={`${testId}-option`}
        data-config-id={item.id}
        data-source={item.source || undefined}
        disabled={Boolean(busyId)}
        title={item.tooltip || item.fullModel || item.short}
        onClick={() => onSelect?.(item)}
      >
        <span className="ic-model-option-check" aria-hidden="true">{item.isCurrent ? <Check size={13} /> : null}</span>
        {main}
        {badge}
        {context && busyId !== item.id && <span className="ic-model-option-ctx ic-mono">{context}</span>}
        {busyId === item.id && <span className="ic-model-option-busy">{translate('models.switching')}</span>}
      </button>
    )
  }

  optionRefs.current = []
  let index = -1
  const noMatch = typed
    ? `${translate('models.noModelsMatch')}${typed}${translate('models.noMatchesEnd')}`
    : translate(allowCustom ? 'models.noModelsDiscoveredEnterAnId' : 'models.noMatchingModels')
  return createPortal(
    <div
      ref={overlayRef}
      className={`ic-backdrop ic-model-select-backdrop${closing ? ' is-closing' : ''}`}
      style={{ '--ic-model-select-top': `${frame.top}px`, '--ic-model-select-below': `${frame.below}px` }}
      data-testid={`${testId}-backdrop`}
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onClick={e => {
        e.stopPropagation() // React events cross the portal: the page underneath must not see them
        if (e.target === e.currentTarget) onDismiss()
      }}
    >
      <div
        ref={dialogRef}
        className={`ic-modal ic-model-select${closing ? ' is-closing' : ''}${frame.short ? ' is-short' : ''}${managing ? ' is-managing' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={label || title}
        tabIndex={-1}
        data-testid={testId}
        data-presence={closing ? 'closing' : 'open'}
        onAnimationEnd={onAnimationEnd}
        onKeyDown={onKeyDown}
      >
        <div className="ic-modal-head">
          <div className="ic-model-picker-title">
            <strong>{managing ? translate('modelSelect.manageDialogTitle') : title}</strong>
            {managing
              ? <span className="ic-hint" data-testid={`${testId}-hidden-count`}>{translate('modelSelect.hiddenHere', { count: hiddenHere })}</span>
              : subtitle && <span className="ic-hint">{subtitle}</span>}
          </div>
          {onRefresh && (
            <button
              type="button"
              className="ic-btn icon sm ghost"
              disabled={refreshing || refreshDisabled}
              onClick={() => onRefresh()}
              aria-label={translate('models.refreshModels')}
              title={translate('models.refreshModelsForInstalledEngines')}
              data-testid={`${testId}-refresh`}
            >
              <RefreshCw size={14} className={refreshing ? 'ic-spin' : ''} />
            </button>
          )}
          <button type="button" className="ic-btn icon sm ghost" onClick={onDismiss} aria-label={translate('common.close')} title={translate('models.closeEsc')} data-testid={`${testId}-close`}>
            <X size={14} />
          </button>
        </div>
        <div className="ic-modal-body">
          {notices}
          <div className="ic-model-filters">
            <label className="ic-model-picker-search">
              <Search size={14} aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                data-autofocus
                value={query}
                onChange={e => setQuery(e.target.value)}
                placeholder={translate(allowCustom ? 'modelSelect.searchOrEnterId' : 'models.searchModelsOrEngines')}
                aria-label={translate('models.searchModels')}
                aria-controls={listId}
                spellCheck={false}
                autoComplete="off"
                data-testid={`${testId}-search`}
              />
            </label>
            <button
              type="button"
              className={`ic-chip-btn ic-model-select-manage${managing ? ' active' : ''}`}
              aria-pressed={managing}
              title={translate('modelSelect.manageTitle', { count: hiddenHere })}
              onClick={() => setManaging(!managing)}
              data-testid={`${testId}-manage`}
            >
              {managing ? <Check size={14} aria-hidden="true" /> : <EyeOff size={14} aria-hidden="true" />}
              <span>{managing ? translate('modelSelect.done') : translate('modelSelect.manage')}</span>
              {!managing && hiddenHere > 0 && <span className="ic-model-select-count" data-testid={`${testId}-hidden-count`}>{hiddenHere}</span>}
            </button>
          </div>
          <ModelProviderSelect choices={choices} value={selected} testId={`${testId}-provider`} onChange={setProvider} />
          {managing && (
            <div className="ic-model-select-bulk" data-testid={`${testId}-bulk`}>
              <button type="button" className="ic-btn sm" disabled={!items.some(item => item.isHidden)} onClick={() => hiddenModels.setHidden(listedKeys, false)} data-testid={`${testId}-show-listed`}>
                {translate('modelSelect.showListed')}
              </button>
              <button type="button" className="ic-btn sm" disabled={!items.some(item => !item.isHidden)} onClick={() => hiddenModels.setHidden(listedKeys, true)} data-testid={`${testId}-hide-listed`}>
                {translate('modelSelect.hideListed')}
              </button>
              <button type="button" className="ic-btn sm ghost" disabled={!hidden.size} onClick={() => hiddenModels.clear()} title={translate('modelSelect.restoreAllTitle')} data-testid={`${testId}-restore-all`}>
                {translate('modelSelect.restoreAll', { count: hidden.size })}
              </button>
            </div>
          )}
          <div className="ic-model-picker-list">
            <div id={listId} className="ic-model-select-groups" role={managing ? 'group' : 'listbox'} aria-label={translate('models.modelSettings')}>
              {groups.map(group => (
                <div key={group.harness} className="ic-model-picker-group" role="group" aria-label={group.label} data-testid={`${testId}-group`}>
                  {group.label && (
                    <div className="ic-model-picker-group-label">
                      {group.state && <span className={`ic-engine-dot is-${group.state}`} aria-hidden="true" />}
                      <span>{group.label}</span>
                      <span className="ic-model-picker-group-count">{group.items.length}</span>
                    </div>
                  )}
                  {group.items.map(item => {
                    index += 1
                    return renderRow(item, index)
                  })}
                </div>
              ))}
            </div>
            {!managing && omitted > 0 && (typed || !modelsListed) ? (
              <div className="ic-model-select-omitted" role="status" data-testid={`${testId}-omitted`}>
                <span>{translate(typed ? 'modelSelect.hiddenMatches' : 'modelSelect.allHidden', { count: omitted })}</span>
                <button type="button" className="ic-btn sm" onClick={() => {
                  setManaging(true)
                  searchRef.current?.focus?.() // this button is about to go away
                }} data-testid={`${testId}-omitted-manage`}>
                  {translate('modelSelect.manageHidden')}
                </button>
              </div>
            ) : !modelsListed && !(allowCustom && typed && !managing) && (
              <div className="ic-model-picker-empty" role="status">{noMatch}</div>
            )}
            {!managing && !selected && !typed && tail}
          </div>
        </div>
        {(managing || footer) && (
          <div className="ic-model-picker-foot ic-hint">{managing ? translate('modelSelect.manageHint') : footer}</div>
        )}
      </div>
    </div>,
    document.body,
  )
}
