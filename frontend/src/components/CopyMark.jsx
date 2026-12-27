// #464 What a copy button shows once the text is on the clipboard. `notify` says it to a screen reader: the toasts are a
// live region, so the button itself does not announce anything.
import { t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import Swap from './Swap.jsx'

export const COPY_RESET_MS = 1600

/** `[copied, markCopied]`: what was copied last (`true` unless a value is passed), or `false` once COPY_RESET_MS are over. */
export function useCopied() {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef(0)
  useEffect(() => () => clearTimeout(timerRef.current), [])
  const markCopied = useCallback((what = true) => {
    clearTimeout(timerRef.current)
    setCopied(what)
    timerRef.current = setTimeout(() => setCopied(false), COPY_RESET_MS)
  }, [])
  return [copied, markCopied]
}

/** The icon fades into a tick in its place. A `label` shares its cell with 「Copied」, so the button keeps its width. */
export default function CopyMark({ copied, size = 12, icon: Icon = Copy, doneIcon: Done = Check, label = '' }) {
  return (
    <>
      <Swap
        value={copied ? 'copied' : 'copy'}
        className="ic-icon-swap"
        draw={state => (state === 'copied' ? <Done size={size} aria-hidden="true" /> : <Icon size={size} aria-hidden="true" />)}
      />
      {label && (
        <span className="ic-busy-slot">
          <span aria-hidden={copied || undefined}>{label}</span>
          <span aria-hidden={!copied || undefined}>{translate('common.copied')}</span>
        </span>
      )}
    </>
  )
}
