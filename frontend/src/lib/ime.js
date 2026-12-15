// IME (Chinese/Japanese input method) composition guard for inputs that react to Enter.
// While the user is picking a candidate, Enter commits the candidate; it must not submit the form or
// trigger an Enter handler. Chrome reports `isComposing`; Safari fires compositionend *before* the Enter
// keydown (isComposing=false, keyCode 229), so we also remember the last compositionend for a short window.

const SAFARI_COMMIT_WINDOW_MS = 80

/** True when this Enter keydown belongs to an IME candidate commit rather than a real submit. */
export function isImeComposing(e, now = Date.now()) {
  if (!e) return false
  const native = e.nativeEvent || e
  if (native.isComposing) return true
  if (native.keyCode === 229 || e.keyCode === 229) return true
  const el = e.currentTarget || e.target
  const ds = el && el.dataset
  if (ds) {
    if (ds.imeComposing === '1') return true
    const endedAt = Number(ds.imeEndedAt || 0)
    if (endedAt && now - endedAt < SAFARI_COMMIT_WINDOW_MS) return true
  }
  return false
}

/**
 * Props to spread onto an <input>/<textarea>: tracks composition on the element and swallows the
 * Enter that commits an IME candidate (prevents implicit form submit on inputs; textareas keep the IME
 * default and only stop the event from reaching outer Enter handlers). An optional onKeyDown still runs
 * for every non-composing key.
 */
export function imeGuardProps(onKeyDown) {
  return {
    onCompositionStart: e => {
      if (e.currentTarget?.dataset) e.currentTarget.dataset.imeComposing = '1'
    },
    onCompositionEnd: e => {
      if (e.currentTarget?.dataset) {
        e.currentTarget.dataset.imeComposing = '0'
        e.currentTarget.dataset.imeEndedAt = String(Date.now())
      }
    },
    onKeyDown: e => {
      if (e.key === 'Enter' && isImeComposing(e)) {
        const tag = String(e.currentTarget?.tagName || '').toUpperCase()
        if (tag !== 'TEXTAREA') e.preventDefault()
        e.stopPropagation()
        return
      }
      onKeyDown?.(e)
    },
  }
}

/**
 * App-wide safety net for inputs that did not opt into imeGuardProps (settings forms, modals …):
 * a capture-phase listener on the document marks composing elements and stops the IME-commit Enter
 * before React's root listener sees it. Returns an uninstall function.
 */
export function installGlobalImeGuard(doc = globalThis.document) {
  if (!doc?.addEventListener) return () => {}
  const isField = el => el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')
  const onStart = e => { if (isField(e.target) && e.target.dataset) e.target.dataset.imeComposing = '1' }
  const onEnd = e => {
    if (isField(e.target) && e.target.dataset) {
      e.target.dataset.imeComposing = '0'
      e.target.dataset.imeEndedAt = String(Date.now())
    }
  }
  const onKey = e => {
    if (e.key !== 'Enter' || !isField(e.target)) return
    if (!isImeComposing({ nativeEvent: e, currentTarget: e.target, keyCode: e.keyCode })) return
    if (e.target.tagName !== 'TEXTAREA') e.preventDefault()
    e.stopPropagation()
  }
  doc.addEventListener('compositionstart', onStart, true)
  doc.addEventListener('compositionend', onEnd, true)
  doc.addEventListener('keydown', onKey, true)
  return () => {
    doc.removeEventListener('compositionstart', onStart, true)
    doc.removeEventListener('compositionend', onEnd, true)
    doc.removeEventListener('keydown', onKey, true)
  }
}
