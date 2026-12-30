import React from 'react'
import { resolveEngineLogoSpec } from '../lib/engine-logos.js'
import { t as translate } from '../lib/i18n/index.js'

// The SVG supplies one accessible name in either theme. Only unknown engines need a drawn glyph.
export default function EngineLogo({
  harnessId = '',
  id = '',
  engine = '',
  vendor = '',
  name = '',
  size = 24,
  missing = false,
  className = '',
  testId = '',
}) {
  const spec = resolveEngineLogoSpec({ harnessId, id, engine, vendor })
  const displayName = String(name || spec.brand || harnessId || id || engine || '').trim() || spec.brand
  const alt = translate('harnessMatrix.logoAlt', { name: displayName })
  const px = Math.max(16, Number(size) || 24)
  const keyId = String(harnessId || id || engine || spec.key)
  const cls = [
    'ic-engine-logo',
    missing ? 'is-missing' : '',
    spec.isFallback ? 'is-fallback' : '',
    className,
  ].filter(Boolean).join(' ')

  return (
    <span
      className={cls}
      style={{ width: px, height: px }}
      data-testid={testId || `engine-logo-${keyId}`}
      data-engine-logo={spec.key}
      data-fallback={spec.isFallback ? 'true' : undefined}
    >
      <svg
        width={px - 4}
        height={px - 4}
        viewBox="0 0 24 24"
        fill="none"
        role="img"
        aria-label={alt}
        focusable="false"
        className="ic-engine-logo-svg"
      >
        <title>{alt}</title>
        {spec.isFallback && (
          <g stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3.6" y="4.8" width="16.8" height="14.4" rx="3.2" />
            <path d="M7.6 9.6L10.8 12L7.6 14.4M12.6 14.4H16.4" />
          </g>
        )}
      </svg>
    </span>
  )
}
