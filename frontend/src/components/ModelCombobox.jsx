import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, RefreshCw, X } from 'lucide-react'
import { formatContextWindowLabel, formatModelDisplayName } from '../lib/api.js'
import { imeGuardProps, isImeComposing } from '../lib/ime.js'
import ModelProviderSelect from './ModelProviderSelect.jsx'
import { configIds, modelIdentity, uniqueModels } from '../lib/model-picker.js'
import { modelProviderLabel, providerChoices } from '../lib/model-providers.js'
import { usePresence, useRetainedValue } from '../lib/motion.js'

const MAX_MENU_HEIGHT = 264
const MIN_SPACE_BELOW = 190
const VIEWPORT_MARGIN = 10
const MENU_GAP = 4

function normalizeOption(raw) {
  if (!raw) return null
  if (typeof raw === 'string') {
    const id = raw.trim()
    if (!id) return null
    const title = formatModelDisplayName(id) || id
    return {
      id,
      title,
      subtitle: '',
      providerLabel: modelProviderLabel({ id }),
      provider: '',
      description: '',
      contextWindow: null,
      searchText: [id, title].filter(Boolean).join(' ').toLowerCase(),
    }
  }
  const id = String(raw.id || raw.model || '').trim()
  if (!id) return null
  const parsed = formatModelDisplayName(id) || id
  const name = String(raw.name || '').trim()
  const title = (id.startsWith('[') && name && name !== id)
    ? name
    : (name && name.toLowerCase() === parsed.toLowerCase() ? name : (parsed || name))
  const provider = String(raw.provider || '').trim()
  const providerLabel = modelProviderLabel({ id, provider })
  const subtitleParts = []
  if (providerLabel && providerLabel !== translate('models.engineDefault')) subtitleParts.push(providerLabel)
  if (name && name !== id && name.toLowerCase() !== title.toLowerCase()) subtitleParts.push(name)
  if (!subtitleParts.length && !id.startsWith('[') && id !== title) subtitleParts.push(id)
  return {
    id,
    title,
    subtitle: subtitleParts.join(' · '),
    providerLabel,
    provider,
    description: String(raw.description || '').trim(),
    contextWindow: raw.contextWindow ?? raw._meta?.totalContextTokens ?? null,
    searchText: [id, parsed, name, provider, providerLabel, raw.description].filter(Boolean).join(' ').toLowerCase(),
  }
}

/**
 * Searchable, height-capped custom model dropdown for AgentsView.
 * Unlike native <datalist>, clicking or focusing always opens the full list of models for the active
 * engine (even when a model is already chosen), flips upward near the viewport bottom via fixed coords,
 * caps scroll area height cleanly, and still allows free-form custom model IDs.
 *
 * One row per model: the saved id may be the other spelling of a listed one, or leave the provider to its own field
 * (`provider`, `harness`: the rest of the saved route). That row is then the current one, shown under the saved id, and
 * choosing it changes nothing.
 */
export default function ModelCombobox({
  value = '',
  provider: savedProvider = '',
  harness = '',
  models = [],
  placeholder = translate('models.selectOrEnterAModelBlank'),
  refreshing = false,
  refreshDisabled = false,
  onChange,
  onOpen,
  onRefresh,
  testId = 'model-combobox',
}) {
  const listId = useId()
  const anchorRef = useRef(null)
  const inputRef = useRef(null)
  const menuRef = useRef(null)
  const itemRefs = useRef([])
  const [open, setOpen] = useState(false)
  const [filtering, setFiltering] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [coords, setCoords] = useState(null)

  const [provider, setProvider] = useState('')
  const options = useMemo(() => uniqueModels(models).map(normalizeOption).filter(Boolean), [localeTag(), models])
  const choices = useMemo(() => providerChoices(options), [options])
  const selected = choices.length > 1 && choices.some(c => c.key === provider) ? provider : ''
  const selectedOpt = useMemo(() => {
    const { idOf } = modelIdentity(models)
    return configIds({ harness, provider: savedProvider, model: value })
      .map(id => options.find(o => idOf(harness, o.id) === idOf(harness, id))).find(Boolean) || null
  }, [options, models, harness, savedProvider, value])
  const shownId = useCallback(o => (o === selectedOpt ? value : o.id), [selectedOpt, value])

  const filtered = useMemo(() => {
    const q = filtering ? String(query || '').trim().toLowerCase() : ''
    const tokens = q.split(/\s+/).filter(Boolean)
    return options.filter(o => (!selected || o.providerLabel.toLowerCase() === selected)
      && tokens.every(t => `${o.searchText} ${shownId(o).toLowerCase()}`.includes(t)))
  }, [options, shownId, selected, filtering, query])

  const trimmedQuery = filtering ? String(query || '').trim() : ''
  const entries = useMemo(() => {
    const list = []
    if (!trimmedQuery && !selected) {
      list.push({ kind: 'default', id: '', isCurrent: !value, title: translate('models.useEngineDefault'), subtitle: translate('models.followsTheCurrentEngineDefault') })
    }
    for (const o of filtered) list.push({ kind: 'model', ...o, isCurrent: o === selectedOpt })
    if (!selected && trimmedQuery && !options.some(o => shownId(o) === trimmedQuery)) {
      list.push({ kind: 'custom', id: trimmedQuery, title: translate('models.useCustomModel', { trimmedQuery }), subtitle: trimmedQuery })
    }
    return list
  }, [filtered, options, selectedOpt, shownId, value, trimmedQuery, selected])

  const computeCoords = useCallback(() => {
    const el = anchorRef.current?.querySelector('.ic-combobox-control')
    if (!el) return null
    const rect = el.getBoundingClientRect()
    const vw = window.innerWidth || document.documentElement.clientWidth || 0
    const vh = window.innerHeight || document.documentElement.clientHeight || 0
    if (rect.bottom < 0 || rect.top > vh) return null
    const width = Math.min(Math.max(rect.width, 260), Math.max(220, vw - VIEWPORT_MARGIN * 2))
    const left = Math.min(Math.max(VIEWPORT_MARGIN, rect.left), Math.max(VIEWPORT_MARGIN, vw - width - VIEWPORT_MARGIN))
    const spaceBelow = vh - rect.bottom - VIEWPORT_MARGIN - MENU_GAP
    const spaceAbove = rect.top - VIEWPORT_MARGIN - MENU_GAP
    const openUp = spaceBelow < MIN_SPACE_BELOW && spaceAbove > spaceBelow
    const available = Math.max(120, openUp ? spaceAbove : spaceBelow)
    const maxListHeight = Math.min(MAX_MENU_HEIGHT, available - 36)
    return openUp
      ? { left, bottom: vh - rect.top + MENU_GAP, width, maxListHeight }
      : { left, top: rect.bottom + MENU_GAP, width, maxListHeight }
  }, [])

  const openMenu = useCallback(({ empty = false } = {}) => {
    onOpen?.()
    setFiltering(false)
    setQuery('')
    setCoords(computeCoords())
    setOpen(true)
    setActiveIndex(empty ? 0 : options.indexOf(selectedOpt) + 1) // 0 is "engine default", also for an id that is not listed
  }, [computeCoords, options, selectedOpt, onOpen])

  const closeMenu = useCallback(() => {
    setOpen(false)
    setProvider('')
    setFiltering(false)
    setQuery('')
  }, [])

  const commitEntry = useCallback(entry => {
    if (!entry.isCurrent) onChange?.(entry.id)
    closeMenu()
  }, [onChange, closeMenu])

  useLayoutEffect(() => {
    if (!open) return undefined
    const update = e => {
      if (e?.type === 'scroll' && menuRef.current?.contains(e.target)) return
      const next = computeCoords()
      if (!next) closeMenu()
      else setCoords(next)
    }
    update()
    const onDown = e => {
      if (anchorRef.current?.contains(e.target) || menuRef.current?.contains(e.target)) return
      closeMenu()
    }
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, true)
    document.addEventListener('mousedown', onDown)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
      document.removeEventListener('mousedown', onDown)
    }
  }, [open, computeCoords, closeMenu])

  useEffect(() => {
    if (provider && !selected) setProvider('')
  }, [provider, selected])

  useEffect(() => {
    if (!open) return
    if (activeIndex >= entries.length) setActiveIndex(entries.length > 0 ? 0 : -1)
  }, [open, activeIndex, entries.length])

  useEffect(() => {
    if (!open || activeIndex < 0) return
    itemRefs.current[activeIndex]?.scrollIntoView?.({ block: 'nearest' })
  }, [open, activeIndex])

  const closedLabel = selectedOpt && value.startsWith('[') ? selectedOpt.title : value
  const displayInputValue = open ? query : closedLabel
  const inputPlaceholder = selected ? translate('models.typeToFilterModels') : (open && closedLabel ? translate('models.currentTypeToFilter', { closedLabel }) : placeholder)

  const handleKeyDown = e => {
    if (isImeComposing(e)) return
    if (e.key === 'Tab' && open) {
      closeMenu()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!open) { openMenu(); return }
      if (entries.length > 0) setActiveIndex(i => (i + 1) % entries.length)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) { openMenu(); return }
      if (entries.length > 0) setActiveIndex(i => (i - 1 + entries.length) % entries.length)
      return
    }
    if (e.key === 'Enter' && open) {
      e.preventDefault()
      const pick = entries[activeIndex]
      if (pick) commitEntry(pick)
      return
    }
    if (e.key === 'Escape' && open) {
      e.preventDefault()
      e.stopPropagation()
      closeMenu()
    }
  }

  itemRefs.current = []
  const menuOpen = Boolean(open && coords)
  const menuPresence = usePresence(menuOpen, 125, 'ic-pop-exit')
  const shownCoords = useRetainedValue(coords, menuOpen)
  const menuStyle = shownCoords
    ? {
        left: `${shownCoords.left}px`,
        width: `${shownCoords.width}px`,
        ...(shownCoords.top !== undefined ? { top: `${shownCoords.top}px` } : { bottom: `${shownCoords.bottom}px` }),
      }
    : undefined

  return (
    <div className={`ic-combobox${open ? ' is-open' : ''}`} ref={anchorRef} data-testid={testId}>
      <ModelProviderSelect choices={choices} value={selected} testId={`${testId}-provider`}
        onChange={next => {
          setProvider(next)
          inputRef.current?.focus()
          openMenu({ empty: true })
        }} />
      <div className="ic-combobox-control">
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          className="ic-input ic-combobox-input ic-mono"
          value={displayInputValue}
          placeholder={inputPlaceholder}
          title={selectedOpt ? `${selectedOpt.title}${selectedOpt.provider ? ` · ${selectedOpt.provider}` : ''}` : value}
          spellCheck={false}
          onFocus={() => { if (!open) openMenu() }}
          onClick={() => { if (!open) openMenu() }}
          onChange={e => {
            const v = e.target.value
            setFiltering(true)
            setQuery(v)
            if (!open) {
              setCoords(computeCoords())
              setOpen(true)
            }
            setActiveIndex(0)
          }}
          data-testid={`${testId}-input`}
          {...imeGuardProps(handleKeyDown)}
        />
        {value && (
          <button
            type="button"
            className="ic-combobox-btn"
            aria-label={translate('models.clearModel')}
            title={translate('models.restoreEngineDefault')}
            onMouseDown={e => e.preventDefault()}
            onClick={() => {
              onChange?.('')
              inputRef.current?.focus?.()
              openMenu({ empty: true })
            }}
            data-testid={`${testId}-clear`}
          >
            <X size={13} />
          </button>
        )}
        <button
          type="button"
          className="ic-combobox-btn ic-combobox-caret"
          aria-label={open ? translate('models.hideModelList') : translate('models.showAllModels')}
          title={open ? translate('models.hideModelList') : translate('models.showAllModels2', { count: options.length })}
          onMouseDown={e => e.preventDefault()}
          onClick={() => {
            if (open) closeMenu()
            else {
              inputRef.current?.focus?.()
              openMenu()
            }
          }}
          data-testid={`${testId}-toggle`}
        >
          <ChevronDown size={14} />
        </button>
      </div>

      {menuPresence.mounted && shownCoords && typeof document !== 'undefined' && createPortal(
        <div
          ref={menuRef}
          className={`ic-combobox-menu${menuPresence.closing ? ' is-closing' : ''}`}
          style={menuStyle}
          data-testid={`${testId}-menu`}
          data-presence={menuPresence.closing ? 'closing' : 'open'}
          inert={menuPresence.closing ? true : undefined}
          onAnimationEnd={menuPresence.onAnimationEnd}
        >
          <div className="ic-combobox-menu-head">
            <span>
              {trimmedQuery || selected
                ? translate('models.ofModelsMatch', { count: filtered.length, count2: options.length })
                : (options.length > 0 ? translate('models.availableModels', { count: options.length }) : translate('models.noModelsDiscoveredEnterAnId'))}
            </span>
            {onRefresh && (
              <button
                type="button"
                className="ic-btn ghost sm ic-inline-refresh"
                disabled={refreshing || refreshDisabled}
                onMouseDown={e => e.preventDefault()}
                onClick={() => onRefresh?.()}
              >
                <RefreshCw size={11} className={refreshing ? 'ic-spin' : ''} />
                <span>{refreshing ? translate('models.scanning') : translate('agents.refresh')}</span>
              </button>
            )}
          </div>
          <div
            id={listId}
            role="listbox"
            className="ic-combobox-list"
            style={{ maxHeight: `${shownCoords.maxListHeight}px` }}
            data-testid={`${testId}-list`}
          >
            {entries.length === 0 && (
              <div className="ic-combobox-empty">{translate('models.noMatchingModels')}</div>
            )}
            {entries.map((entry, idx) => {
              const selected = Boolean(entry.isCurrent)
              const highlighted = idx === activeIndex
              const ctxText = entry.contextWindow ? formatContextWindowLabel(entry.contextWindow) : ''
              return (
                <button
                  key={`${entry.kind}:${entry.id}`}
                  ref={el => { itemRefs.current[idx] = el }}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`ic-combobox-option${selected ? ' is-selected' : ''}${highlighted ? ' is-active' : ''}`}
                  title={[entry.isCurrent ? value : entry.id, entry.description].filter(Boolean).join(' · ') || entry.title}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => commitEntry(entry)}
                  data-testid={`${testId}-option`}
                >
                  <span className="ic-combobox-check" aria-hidden="true">
                    {selected ? <Check size={13} /> : null}
                  </span>
                  <span className="ic-combobox-opt-body">
                    <span className="ic-combobox-opt-title">{entry.title}</span>
                    {entry.subtitle && <span className="ic-combobox-opt-sub ic-mono">{entry.subtitle}</span>}
                  </span>
                  {ctxText && <span className="ic-combobox-opt-ctx ic-mono">{ctxText}</span>}
                </button>
              )
            })}
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
