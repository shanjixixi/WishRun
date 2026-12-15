import React from 'react'
import { useI18n } from '../lib/i18n/index.js'
import zh from '../lib/i18n/zh.js'
import en from '../lib/i18n/en.js'

const languages = { zh, en }

export default function LanguageSwitch({ compact = false }) {
  const { locale, setLocale, t } = useI18n()
  if (compact) {
    const next = locale === 'zh' ? 'en' : 'zh'
    return (
      <button
        type="button"
        className="ic-btn icon ic-locale-toggle"
        aria-label={t('locale.switch')}
        title={languages[next]['locale.native']}
        data-testid="topbar-locale"
        onClick={() => setLocale(next)}
      >
        {languages[next]['locale.short']}
      </button>
    )
  }

  return (
    <div className="ic-tab-group" role="group" aria-label={t('locale.label')}>
      {Object.entries(languages).map(([id, messages]) => (
        <button key={id} type="button" lang={id === 'zh' ? 'zh-CN' : 'en'}
          className={`ic-tab-btn ${locale === id ? 'active' : ''}`}
          aria-pressed={locale === id} data-testid={`locale-${id}`} onClick={() => setLocale(id)}>
          {messages['locale.native']}
        </button>
      ))}
    </div>
  )
}
