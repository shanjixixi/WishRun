import { t as translate } from '../lib/i18n/index.js'
import React, { useEffect, useRef, useState } from 'react'
import { MoreHorizontal, Trash2 } from 'lucide-react'
import { usePresence } from '../lib/motion.js'
import { LAYER } from '../lib/phone-nav.js'
import useBackLayer from './useBackLayer.js'
import useDialogFocus from './useDialogFocus.js'

/**
 * What a phone's card drawer keeps out of the way of a thumb (#459): deleting the card. The menu is a layer of its own
 * for Esc and the back key, and hands the focus back to its button. It lies in the scrolling content, so it moves with it.
 */
export default function DrawerMoreMenu({ disabled, deleteLabel, onDelete }) {
  const [open, setOpen] = useState(false)
  const { mounted, closing, onAnimationEnd } = usePresence(open, 130, 'ic-pop-exit')
  const wrapRef = useRef(null)
  const menuRef = useRef(null)
  const close = () => setOpen(false)
  useBackLayer(open, LAYER.card, close)
  useDialogFocus(menuRef, { open, onEscape: close, trap: false })
  useEffect(() => {
    if (!open) return undefined
    const onDown = e => { if (!wrapRef.current?.contains(e.target)) setOpen(false) }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [open])

  return (
    <div className="ic-drawer-more" ref={wrapRef}>
      <button
        type="button"
        className="ic-btn icon ghost"
        disabled={disabled}
        onClick={() => setOpen(cur => !cur)}
        title={translate('card.moreActions')}
        aria-label={translate('card.moreActions')}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="btn-drawer-more"
      >
        <MoreHorizontal size={16} aria-hidden="true" />
      </button>
      {mounted && (
        <div
          ref={menuRef}
          className={`ic-rail-pop ic-topic-ctx-pop ic-drawer-more-pop${closing ? ' is-closing' : ''}`}
          role="menu"
          aria-label={translate('card.moreActions')}
          data-testid="drawer-more-menu"
          data-presence={closing ? 'closing' : 'open'}
          inert={closing ? true : undefined}
          onAnimationEnd={onAnimationEnd}
          onKeyDown={e => {
            // Tab leaves the menu; with one item the arrows have nowhere else to go, and must not scroll the drawer.
            if (e.key === 'Tab') close()
            else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') e.preventDefault()
          }}
        >
          <button
            type="button"
            role="menuitem"
            className="ic-nav-item ic-topic-ctx-danger"
            onClick={() => {
              close()
              onDelete()
            }}
            data-testid="btn-delete-todo"
          >
            <span className="ic-nav-item-left">
              <Trash2 size={14} aria-hidden="true" />
              <span className="ic-nav-item-label">{deleteLabel}</span>
            </span>
          </button>
        </div>
      )}
    </div>
  )
}
