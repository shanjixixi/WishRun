import { t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useRef } from 'react'
import { Keyboard, X } from 'lucide-react'
import { SHORTCUTS } from '../lib/shortcuts.js'

/** ⌘/ cheat sheet of the global shortcuts. Esc or the backdrop closes it. */
export default function ShortcutsDialog({ open, onClose }) {
  const closeRef = useRef(null)

  useEffect(() => {
    if (!open) return undefined
    closeRef.current?.focus()
    const onKey = e => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        onClose?.()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, onClose])

  if (!open) return null
  return (
    <div
      className="ic-backdrop ic-confirm-backdrop"
      onClick={e => {
        e.stopPropagation()
        onClose?.()
      }}
    >
      <div
        className="ic-modal ic-shortcuts"
        role="dialog"
        aria-modal="true"
        aria-label={translate('app.keyboardShortcuts')}
        data-testid="shortcuts-dialog"
        onClick={e => e.stopPropagation()}
      >
        <div className="ic-modal-head">
          <div className="ic-modal-title">
            <Keyboard size={16} strokeWidth={1.7} />
            <span>{translate('shortcutsDialog.shortcuts')}</span>
          </div>
          <button type="button" ref={closeRef} className="ic-btn icon ghost" onClick={onClose} aria-label={translate('shortcutsDialog.closeShortcuts')}>
            <X size={16} />
          </button>
        </div>
        <div className="ic-shortcuts-list">
          {SHORTCUTS.map(s => (
            <div key={s.id} className="ic-shortcut-row" data-testid={`shortcut-${s.id}`}>
              <span className="ic-shortcut-label">{s.label}</span>
              <span className="ic-shortcut-keys">
                {s.keys.map((k, i) => <kbd key={i} className="ic-kbd">{k}</kbd>)}
              </span>
            </div>
          ))}
        </div>
        <div className="ic-shortcuts-foot">{translate('shortcutsDialog.onWindowsLinuxUseCtrlFor')}</div>
      </div>
    </div>
  )
}
