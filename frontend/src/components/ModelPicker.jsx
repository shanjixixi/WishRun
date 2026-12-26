import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, RefreshCw, Search, X } from 'lucide-react'
import ModelProviderSelect from './ModelProviderSelect.jsx'
import { filterPickerProviders, providerChoices } from '../lib/model-providers.js'
import { formatHarnessLabel } from '../lib/agent-avatar.js'
import { formatContextWindowLabel } from '../lib/api.js'
import {
  buildModelPickerGroups,
  catalogMissingHarnesses,
  flattenPickerItems,
  movePickerIndex,
} from '../lib/model-picker.js'

/**
 * #68 Composer model picker. Anchored above the composer box; shows Chief preset routes plus all
 * discovered models from installed local CLIs with instant search, engine status indicator, context
 * window tags, and zero-token refresh.
 */
export default function ModelPicker({
  place,
  agent,
  activeConfigId,
  pendingConfigId = '',
  harnesses = [],
  catalogModels = [],
  refreshing = false,
  onRefresh,
  running = false,
  unsupported = null,
  busyId = '',
  onSelect,
  onClose,
  panelRef,
  closing = false,
  onAnimationEnd,
}) {
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(-1)
  const searchRef = useRef(null)
  const optionRefs = useRef([])
  const [provider, setProvider] = useState('')
  const allGroups = useMemo(
    () => buildModelPickerGroups({ agent, activeConfigId, pendingConfigId, harnesses, catalogModels }),
    [localeTag(), agent, activeConfigId, pendingConfigId, harnesses, catalogModels],
  )
  const choices = useMemo(() => providerChoices(flattenPickerItems(allGroups)), [allGroups])
  const selected = choices.length > 1 && choices.some(c => c.key === provider) ? provider : ''
  const matches = useMemo(
    () => query.trim() ? buildModelPickerGroups({ agent, activeConfigId, pendingConfigId, harnesses, catalogModels, query }) : allGroups,
    [agent, activeConfigId, pendingConfigId, harnesses, catalogModels, query, allGroups],
  )
  const groups = filterPickerProviders(matches, selected)
  const missingHarnesses = useMemo(() => catalogMissingHarnesses(harnesses), [harnesses])
  const items = flattenPickerItems(groups)

  useEffect(() => { searchRef.current?.focus?.() }, [])
  useEffect(() => { setActive(-1) }, [query, selected])
  useEffect(() => { if (provider && !selected) setProvider('') }, [provider, selected])
  useEffect(() => {
    if (active >= 0) optionRefs.current[active]?.focus?.()
  }, [active])

  const onKeyDown = e => {
    if (e.nativeEvent?.isComposing || (e.target.tagName === 'SELECT' && e.key !== 'Tab' && e.key !== 'Escape')) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      onClose?.(true)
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
      const pick = items[active >= 0 ? active : 0]
      if (pick) onSelect?.(pick)
      return
    }
    if (e.key === 'Tab') {
      const root = panelRef?.current
      if (!root) return
      const focusables = [...root.querySelectorAll('input, select, button:not([disabled])')]
      if (!focusables.length) return
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
    }
  }

  optionRefs.current = []
  let flatIndex = -1
  return (
    <div
      ref={panelRef}
      className={`ic-model-picker${closing ? ' is-closing' : ''}`}
      role="dialog"
      aria-label={translate('models.changeModelForThisTopic')}
      data-testid="model-picker"
      data-presence={closing ? 'closing' : 'open'}
      inert={closing ? true : undefined}
      onAnimationEnd={onAnimationEnd}
      style={{ left: `${place.left}px`, bottom: `${place.bottom}px`, width: `${place.width}px`, maxHeight: `${place.maxHeight}px` }}
      onKeyDown={onKeyDown}
    >
      <div className="ic-model-picker-head">
        <div className="ic-model-picker-title">
          <strong>{translate('models.changeModel')}</strong>
          <span className="ic-hint">{translate('models.thisTopicOnly')}</span>
        </div>
        <div className="ic-row" style={{ gap: '2px' }}>
          {onRefresh && (
            <button
              type="button"
              className="ic-btn icon sm ghost"
              disabled={refreshing}
              onClick={() => onRefresh?.()}
              aria-label={translate('models.refreshModels')}
              title={translate('models.refreshModelsForInstalledEngines')}
              data-testid="model-picker-refresh"
            >
              <RefreshCw size={13} className={refreshing ? 'ic-spin' : ''} />
            </button>
          )}
          <button type="button" className="ic-btn icon sm ghost" onClick={() => onClose?.(true)} aria-label={translate('common.close')} title={translate('models.closeEsc')}>
            <X size={13} />
          </button>
        </div>
      </div>
      {running && (
        <div className="ic-model-picker-note is-info" role="status" data-testid="model-picker-running-hint">
          {translate('models.theLeadIsRunningChangesApply')}
        </div>
      )}
      {unsupported && (
        <div className="ic-model-picker-note is-warn" role="status" data-testid="model-picker-unsupported">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>{translate('models.modelSettingsDidNotTakeEffect')}{unsupported.reason ? translate('common.detail', { detail: unsupported.reason }) : translate('models.switchingUnsupportedUsingEngineDefault')}</span>
        </div>
      )}
      <div className="ic-model-filters">
        <ModelProviderSelect choices={choices} value={selected} testId="model-picker-provider"
          onChange={next => { setProvider(next); setQuery(''); setActive(-1) }} />
        <label className="ic-model-picker-search">
          <Search size={13} aria-hidden="true" />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder={translate('models.searchModelsOrEngines')}
            aria-label={translate('models.searchModels')}
            aria-controls="ic-model-picker-list"
            data-testid="model-picker-search"
          />
        </label>
      </div>
      <div className="ic-model-picker-list" id="ic-model-picker-list" role="listbox" aria-label={translate('models.modelSettings')}>
        {groups.length === 0 && <div className="ic-model-picker-empty">{translate('models.noModelsMatch')}{query}{translate('models.noMatchesEnd')}</div>}
        {groups.map(g => (
          <div key={g.harness} className="ic-model-picker-group" role="group" aria-label={g.label} data-testid="model-picker-group">
            <div className="ic-model-picker-group-label">
              <span className={`ic-engine-dot is-${g.state || 'unknown'}`} aria-hidden="true" />
              <span>{g.label}</span>
              <span className="ic-model-picker-group-count">{g.items.length}</span>
            </div>
            {g.items.map(item => {
              flatIndex += 1
              const i = flatIndex
              const ctxText = item.contextWindow ? formatContextWindowLabel(item.contextWindow) : ''
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={item.isCurrent}
                  ref={el => { optionRefs.current[i] = el }}
                  className={`ic-model-option${item.isCurrent ? ' is-current' : ''}${item.isPending ? ' is-pending' : ''}${item.source === 'catalog' ? ' is-catalog' : ''}`}
                  data-testid="model-picker-option"
                  data-config-id={item.id}
                  data-source={item.source || 'preset'}
                  disabled={Boolean(busyId)}
                  title={[
                    item.fullModel || translate('models.engineDefaultModel'),
                    item.label,
                    // The row shows the level in use; the preset's own one stays readable here.
                    item.configuredEffortLabel && `${item.role}${translate('common.detail', { detail: item.configuredEffortLabel })}`,
                    item.otherEngine && translate('models.changingEnginesStartsANewSession'),
                  ].filter(Boolean).join(' · ')}
                  onFocus={() => setActive(i)}
                  onClick={() => onSelect?.(item)}
                >
                  <span className="ic-model-option-check" aria-hidden="true">{item.isCurrent ? <Check size={13} /> : null}</span>
                  <span className="ic-model-option-main">
                    <span className="ic-model-option-name">{item.short}</span>
                    <span className="ic-model-option-sub">
                      {item.effortLabel} · {item.index < 0 && !item.effort ? item.providerLabel : item.role}
                      {item.pendingEffortLabel && ` → ${item.pendingEffortLabel}`}
                      {item.displayName ? ` · ${item.displayName}` : ''}
                      {item.isPending ? translate('models.nextTurn') : ''}
                      {item.otherEngine ? translate('models.changeEngine') : ''}
                    </span>
                  </span>
                  {ctxText && busyId !== item.id && <span className="ic-model-option-ctx ic-mono">{ctxText}</span>}
                  {busyId === item.id && <span className="ic-model-option-busy">{translate('models.switching')}</span>}
                </button>
              )
            })}
          </div>
        ))}
        {!selected && !query.trim() && missingHarnesses.length > 0 && (
          <div className="ic-model-picker-missing" data-testid="model-picker-missing">
            {translate('models.notInstalled')}{missingHarnesses.map(h => formatHarnessLabel(h.id, harnesses)).join(' · ')}
          </div>
        )}
      </div>
      <div className="ic-model-picker-foot ic-hint">
        {translate('models.appliesFromTheNextMessageFallback')}
      </div>
    </div>
  )
}
