import { createContext, createElement, useContext, useLayoutEffect, useSyncExternalStore } from 'react'
import zh from './zh.js'
import en from './en.js'

export const LOCALE_KEY = 'infinite-code:locale'
const normalize = value => value === 'en' ? 'en' : 'zh'

export function readLocale(storage) {
  try {
    return normalize((storage ?? globalThis.window?.localStorage)?.getItem(LOCALE_KEY))
  } catch {
    return 'zh'
  }
}

// One workbench per document. Pure formatters and React read the same snapshot.
let current = 'zh'
const listeners = new Set()
const subscribe = listener => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
function applyLocale(next) {
  if (current === next) return
  current = next
  for (const listener of listeners) listener()
}

export function writeLocale(value, storage) {
  let next = normalize(value)
  try {
    (storage ?? globalThis.window?.localStorage)?.setItem(LOCALE_KEY, next)
  } catch {
    next = 'zh'
  }
  applyLocale(next)
  return next
}

export const localeTag = () => current === 'en' ? 'en' : 'zh-CN'
const warned = new Set()

function format(messages, key, vars) {
  let message = Object.hasOwn(messages, key) ? messages[key] : undefined
  if (message == null) {
    if (!warned.has(key)) {
      warned.add(key)
      console.warn('[i18n] Missing translation', key)
    }
    if (!Object.hasOwn(zh, key)) return key
    message = zh[key]
  }
  if (!vars) return message
  return message.replace(/(?<![{$])\{([A-Za-z_][A-Za-z0-9_]*)\}(?!\})/g,
    (token, name) => Object.hasOwn(vars, name) ? String(vars[name]) : token)
}

export const t = (key, vars) => format(current === 'en' ? en : zh, key, vars)
// Fixed protocol text (card references, kernel metadata) must survive language changes.
export const tZh = (key, vars) => format(zh, key, vars)

const LocaleContext = createContext({ locale: 'zh', t: tZh, setLocale: writeLocale })
export const useI18n = () => useContext(LocaleContext)

export function LocaleProvider({ children }) {
  const locale = useSyncExternalStore(subscribe, () => current, () => 'zh')
  useLayoutEffect(() => { applyLocale(readLocale()) }, [])
  useLayoutEffect(() => {
    document.documentElement.lang = localeTag()
    document.title = [t('brand.name'), t('brand.slogan')].join(' · ')
  }, [locale])
  return createElement(LocaleContext.Provider, { value: { locale, t, setLocale: writeLocale } }, children)
}
