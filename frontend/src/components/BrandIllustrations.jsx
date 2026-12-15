import React, { useId } from 'react'

/**
 * Orbital Saturn BrandMark geometry (方案 A · 星环母星):
 * sculpted planet sphere crossed by a tilted -24° orbital ring with front/back occlusion cutout
 * and a primary companion moon beacon. Keep in sync with web/logo.svg and web/logo-mono.svg.
 */
const SATURN_RING_BACK = 'M8.5 32 A23.5 7.8 0 0 1 55.5 32'
const SATURN_RING_FRONT = 'M55.5 32 A23.5 7.8 0 0 1 8.5 32'
const SATURN_RING_TILT = 'rotate(-24 32 32)'

/**
 * Optical stroke compensation for the tilted orbital ring across favicon / topbar / login sizes.
 */
export function brandStrokeWidth(size) {
  const px = Number(size) || 32
  if (px <= 16) return 4.3
  if (px <= 20) return 3.9
  if (px <= 28) return 3.3
  return 3.0
}

/**
 * BrandMark (方案 A · 星环母星):
 * `color`: tinted squircle plate (`--brand-plate`), shaded planet sphere (`--brand-planet-*`),
 *          tilted occluded orbital ring & moon beacon (`--brand-core`), specular limb (`--brand-planet-spec`).
 * `mono`: `currentColor` plate with the planet, occluded ring, and moon knocked out via a per-instance `<mask>`.
 */
export function BrandMark({ size = 32, variant = 'color', className = '' }) {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, '')
  const maskId = `ic-brand-mask-${uid}`
  const gradId = `ic-brand-planet-${uid}`
  const px = Number(size) || 32
  const ringWidth = brandStrokeWidth(px)
  const gapWidth = px <= 18 ? ringWidth + 3.1 : ringWidth + 3.0
  const rimWidth = px <= 16 ? 2.9 : px <= 24 ? 2.1 : 1.7

  if (variant === 'mono') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 64 64"
        fill="none"
        className={className}
        role="img"
        aria-label="WishRun"
      >
        <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="64" height="64">
          <rect x="2" y="2" width="60" height="60" rx="17" fill="white" />
          <circle cx="32" cy="32" r="13.2" fill="black" />
          <g transform={SATURN_RING_TILT} strokeLinecap="round">
            <path d={SATURN_RING_FRONT} stroke="white" strokeWidth={px <= 18 ? 7.8 : 7.0} />
            <path d={SATURN_RING_BACK} stroke="black" strokeWidth={px <= 18 ? 3.8 : 3.2} />
            <path d={SATURN_RING_FRONT} stroke="black" strokeWidth={px <= 18 ? 4.3 : 3.6} />
          </g>
          <circle cx="50" cy="20.8" r="3.4" fill="black" />
        </mask>
        <rect x="2" y="2" width="60" height="60" rx="17" fill="currentColor" mask={`url(#${maskId})`} />
      </svg>
    )
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      className={className}
      role="img"
      aria-label="WishRun"
    >
      <defs>
        <radialGradient id={gradId} cx="32%" cy="26%" r="76%">
          <stop offset="0%" stopColor="var(--brand-planet-lit)" />
          <stop offset="48%" stopColor="var(--brand-planet-mid)" />
          <stop offset="100%" stopColor="var(--brand-planet-dark)" />
        </radialGradient>
      </defs>
      <rect
        x="2"
        y="2"
        width="60"
        height="60"
        rx="17"
        fill="var(--brand-plate)"
        stroke="var(--brand-core)"
        strokeOpacity={px <= 16 ? 0.78 : 0.48}
        strokeWidth={rimWidth}
      />
      <g transform={SATURN_RING_TILT} strokeLinecap="round">
        <path d={SATURN_RING_BACK} stroke="var(--brand-core)" strokeOpacity="0.62" strokeWidth={Math.max(2, ringWidth - 0.5)} />
      </g>
      <circle
        cx="32"
        cy="32"
        r="13.4"
        fill={`url(#${gradId})`}
        stroke="var(--illust-ink)"
        strokeOpacity="0.28"
        strokeWidth="0.9"
      />
      {px >= 20 && (
        <path
          d="M21 24.5 A13.4 13.4 0 0 1 39 20.5"
          stroke="var(--brand-planet-spec)"
          strokeOpacity="0.78"
          strokeWidth="1.35"
          strokeLinecap="round"
        />
      )}
      <g transform={SATURN_RING_TILT} strokeLinecap="round">
        <path d={SATURN_RING_FRONT} stroke="var(--brand-plate)" strokeWidth={gapWidth} />
        <path d={SATURN_RING_FRONT} stroke="var(--brand-core)" strokeWidth={ringWidth} />
      </g>
      <circle cx="49.5" cy="20.5" r={px <= 18 ? 3.5 : 2.9} fill="var(--brand-core)" />
      {px >= 20 && <circle cx="49.5" cy="20.5" r="1.15" fill="var(--brand-planet-spec)" fillOpacity="0.92" />}
    </svg>
  )
}

/**
 * Single sprouting seed-flower in a soft editorial planter (left dashed empty project panel).
 */
export function NoProjectsIllustration({ size = 84 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 96 96" fill="none" aria-hidden="true">
      {/* Ground ellipse */}
      <ellipse cx="48" cy="82" rx="26" ry="5" fill="var(--illust-tint)" stroke="var(--illust-ink)" strokeWidth="1.5" />
      {/* Stem */}
      <path d="M48 76 V42" stroke="var(--illust-ink)" strokeWidth="2.2" strokeLinecap="round" />
      {/* Lower leaves */}
      <path
        d="M48 64 C37 64, 30 57, 30 49 C38 49, 45 54, 48 62 Z"
        fill="var(--illust-leaf)"
        stroke="var(--illust-ink)"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path
        d="M48 58 C59 58, 66 51, 66 43 C58 43, 51 48, 48 56 Z"
        fill="var(--illust-deep)"
        stroke="var(--illust-ink)"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      {/* Five-petal botanical blossom */}
      <circle cx="48" cy="24" r="9" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.7" />
      <circle cx="59" cy="32" r="9" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.7" />
      <circle cx="55" cy="43" r="9" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.7" />
      <circle cx="41" cy="43" r="9" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.7" />
      <circle cx="37" cy="32" r="9" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.7" />
      <circle cx="48" cy="34" r="7.5" fill="var(--illust-cream)" stroke="var(--illust-ink)" strokeWidth="1.7" />
      <circle cx="48" cy="34" r="2.6" fill="var(--illust-deep)" />
      {/* Small editorial sparkles */}
      <path d="M21 24 L23 29 L28 31 L23 33 L21 38 L19 33 L14 31 L19 29 Z" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.2" strokeLinejoin="round" />
      <circle cx="75" cy="24" r="2.8" fill="var(--illust-deep)" />
    </svg>
  )
}

/**
 * Rich botanical seedling tray with buds & blooming flower (main canvas empty state).
 */
export function WorkspaceCanvasIllustration({ size = 148 }) {
  const height = Math.round(size * 0.72)
  return (
    <svg width={size} height={height} viewBox="0 0 180 130" fill="none" aria-hidden="true">
      {/* Ground shadow oval */}
      <ellipse cx="90" cy="116" rx="68" ry="7" fill="var(--illust-tint)" />
      {/* Left small sprout */}
      <path d="M46 78 V62" stroke="var(--illust-ink)" strokeWidth="2" strokeLinecap="round" />
      <path d="M46 65 C39 64, 35 58, 36 52 C42 53, 46 58, 46 65 Z" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M46 63 C53 62, 57 57, 56 51 C50 52, 46 57, 46 63 Z" fill="var(--illust-deep)" stroke="var(--illust-ink)" strokeWidth="1.6" strokeLinejoin="round" />
      {/* Center-left grass tuft */}
      <path d="M74 78 C72 67, 68 62, 65 59 M76 78 C77 65, 81 58, 84 54" stroke="var(--illust-ink)" strokeWidth="1.8" strokeLinecap="round" />
      {/* Center-right infinity vine bud */}
      <path d="M104 78 V44" stroke="var(--illust-ink)" strokeWidth="2" strokeLinecap="round" />
      <path d="M104 62 C95 62, 90 56, 90 49 C97 49, 102 54, 104 60 Z" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M104 54 C113 54, 118 48, 118 41 C111 41, 106 46, 104 52 Z" fill="var(--illust-deep)" stroke="var(--illust-ink)" strokeWidth="1.6" strokeLinejoin="round" />
      {/* Right blooming botanical flower */}
      <path d="M132 78 V38" stroke="var(--illust-ink)" strokeWidth="2.1" strokeLinecap="round" />
      <circle cx="132" cy="23" r="8" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.6" />
      <circle cx="142" cy="30" r="8" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.6" />
      <circle cx="138" cy="40" r="8" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.6" />
      <circle cx="126" cy="40" r="8" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.6" />
      <circle cx="122" cy="30" r="8" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.6" />
      <circle cx="132" cy="32" r="6.5" fill="var(--illust-cream)" stroke="var(--illust-ink)" strokeWidth="1.6" />
      <circle cx="132" cy="32" r="2.2" fill="var(--illust-deep)" />
      {/* 5 Mini pots inside planter */}
      {[42, 66, 90, 114, 138].map((cx, i) => (
        <rect
          key={cx}
          x={cx - 9}
          y="74"
          width="18"
          height="12"
          rx="3"
          fill={i % 2 === 0 ? 'var(--illust-cream)' : 'var(--illust-tint)'}
          stroke="var(--illust-ink)"
          strokeWidth="1.6"
        />
      ))}
      {/* Main elongated planter tray */}
      <path
        d="M28 84 H152 L144 114 C143 116, 141 117, 138 117 H42 C39 117, 37 116, 36 114 Z"
        fill="var(--illust-deep)"
        stroke="var(--illust-ink)"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <rect x="24" y="79" width="132" height="9" rx="4.5" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.8" />
      {/* Tray detail stripe */}
      <path d="M44 100 H136" stroke="var(--illust-cream)" strokeOpacity="0.45" strokeWidth="1.6" strokeLinecap="round" />
      {/* Floating sparkles */}
      <path d="M26 38 L28.5 44 L34.5 46.5 L28.5 49 L26 55 L23.5 49 L17.5 46.5 L23.5 44 Z" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M158 18 L160 22.5 L164.5 24.5 L160 26.5 L158 31 L156 26.5 L151.5 24.5 L156 22.5 Z" fill="var(--illust-cream)" stroke="var(--illust-ink)" strokeWidth="1.3" strokeLinejoin="round" />
    </svg>
  )
}

/**
 * Twin botanical conversation leaves (no topics / empty chat).
 */
export function NoTopicsIllustration({ size = 80 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 96 96" fill="none" aria-hidden="true">
      <rect x="14" y="20" width="46" height="34" rx="12" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.8" />
      <path d="M26 54 L20 64 L34 54" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.8" strokeLinejoin="round" />
      <line x1="25" y1="33" x2="49" y2="33" stroke="var(--illust-ink)" strokeWidth="2" strokeLinecap="round" />
      <line x1="25" y1="42" x2="42" y2="42" stroke="var(--illust-ink)" strokeWidth="2" strokeLinecap="round" />

      <rect x="38" y="42" width="44" height="32" rx="12" fill="var(--illust-cream)" stroke="var(--illust-ink)" strokeWidth="1.8" />
      <path d="M70 74 L76 83 L62 74" fill="var(--illust-cream)" stroke="var(--illust-ink)" strokeWidth="1.8" strokeLinejoin="round" />
      <path d="M52 58 C52 52, 57 48, 63 48 C63 54, 58 58, 52 58 Z" fill="var(--illust-deep)" stroke="var(--illust-ink)" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M62 64 C62 59, 66 56, 71 56 C71 61, 67 64, 62 64 Z" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  )
}

/**
 * Botanical greenhouse card tray (empty kanban / archived cards).
 */
export function NoCardsIllustration({ size = 76 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 96 96" fill="none" aria-hidden="true">
      <rect x="16" y="24" width="64" height="52" rx="12" fill="var(--illust-cream)" stroke="var(--illust-ink)" strokeWidth="1.8" />
      <rect x="24" y="34" width="22" height="18" rx="6" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.6" />
      <rect x="50" y="34" width="22" height="12" rx="5" fill="var(--illust-tint)" stroke="var(--illust-ink)" strokeWidth="1.5" strokeDasharray="3 3" />
      <rect x="24" y="57" width="48" height="10" rx="5" fill="var(--illust-tint)" stroke="var(--illust-ink)" strokeWidth="1.5" />
      <path d="M48 24 C48 15, 55 10, 62 11 C61 18, 55 23, 48 24 Z" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M48 24 C47 16, 41 12, 35 13 C36 19, 41 23, 48 24 Z" fill="var(--illust-deep)" stroke="var(--illust-ink)" strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  )
}

/**
 * Herbarium notebook with pressed leaf (empty memories / documents).
 */
export function NoMemoriesIllustration({ size = 80 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 96 96" fill="none" aria-hidden="true">
      <rect x="18" y="18" width="56" height="62" rx="10" fill="var(--illust-cream)" stroke="var(--illust-ink)" strokeWidth="1.8" />
      <path d="M30 18 V80" stroke="var(--illust-ink)" strokeWidth="1.6" />
      <rect x="18" y="18" width="12" height="62" rx="4" fill="var(--illust-deep)" stroke="var(--illust-ink)" strokeWidth="1.8" />
      <path d="M52 60 C42 54, 41 41, 52 32 C63 41, 62 54, 52 60 Z" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M52 36 V65" stroke="var(--illust-ink)" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M68 18 V32 L63 28 L58 32 V18" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  )
}

/**
 * Botanical sundial clock (empty schedules).
 */
export function NoSchedulesIllustration({ size = 80 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 96 96" fill="none" aria-hidden="true">
      <circle cx="48" cy="50" r="28" fill="var(--illust-cream)" stroke="var(--illust-ink)" strokeWidth="1.8" />
      <circle cx="48" cy="50" r="21" fill="var(--illust-tint)" stroke="var(--illust-ink)" strokeWidth="1.4" strokeDasharray="4 4" />
      <path d="M48 50 V35 M48 50 L59 56" stroke="var(--illust-ink)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="48" cy="50" r="3.5" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.5" />
      <path d="M48 22 C48 14, 56 10, 63 12 C62 18, 56 22, 48 22 Z" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.6" strokeLinejoin="round" />
      <path d="M48 22 C47 15, 41 11, 35 13 C36 18, 41 22, 48 22 Z" fill="var(--illust-deep)" stroke="var(--illust-ink)" strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  )
}

/**
 * Animated unfurling sprout for loading states (respects prefers-reduced-motion in CSS).
 */
export function LoadingSproutIllustration({ size = 64 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 72 72" fill="none" className="ic-loading-sprout" aria-hidden="true">
      <circle cx="36" cy="36" r="30" fill="var(--illust-tint)" stroke="var(--illust-ink)" strokeWidth="1.6" strokeDasharray="6 5" className="ic-loading-ring" />
      <path d="M36 52 V32" stroke="var(--illust-ink)" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M36 34 C36 24, 44 18, 52 19 C51 27, 45 33, 36 34 Z" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M36 38 C36 29, 28 24, 21 25 C22 32, 27 37, 36 38 Z" fill="var(--illust-deep)" stroke="var(--illust-ink)" strokeWidth="1.7" strokeLinejoin="round" />
      <circle cx="36" cy="52" r="3" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.5" />
    </svg>
  )
}

/**
 * Gently drooping botanical sprout for error states.
 */
export function ErrorWiltIllustration({ size = 84 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 96 96" fill="none" aria-hidden="true">
      <ellipse cx="48" cy="80" rx="28" ry="5.5" fill="var(--illust-tint)" stroke="var(--illust-ink)" strokeWidth="1.5" />
      <path d="M48 76 C48 56, 50 40, 62 34" stroke="var(--illust-ink)" strokeWidth="2.2" strokeLinecap="round" />
      <path d="M62 34 C69 34, 74 40, 72 48 C65 48, 60 42, 62 34 Z" fill="var(--illust-leaf)" stroke="var(--illust-ink)" strokeWidth="1.7" strokeLinejoin="round" />
      <path d="M49 56 C39 54, 32 58, 29 66 C37 67, 45 63, 49 56 Z" fill="var(--illust-deep)" stroke="var(--illust-ink)" strokeWidth="1.7" strokeLinejoin="round" />
      <circle cx="28" cy="30" r="11" fill="var(--status-danger-bg)" stroke="var(--status-danger)" strokeWidth="1.8" />
      <path d="M28 24 V31 M28 35 V36" stroke="var(--status-danger)" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  )
}

/**
 * Orbital Saturn new-topic Brand hero (方案 A · 星环母星):
 * Borderless sculpted planet hovering at zero gravity inside tilted (-23°) dual-layer rings with true
 * front/back occlusion. Dual moons follow exact ellipse geometry via `scaleY(ry/rx) · rotate(θ) · translate(rx,0)
 * · rotate(-θ) · scaleY(rx/ry)` so they stay circular and locked to the ring with zero offset-path drift across
 * Chromium, Safari/WebKit, and Firefox at every viewport scale. Pure CSS motion (zero SMIL, zero JS timers),
 * semantic tokens only, per-instance SVG ids via `useId()`, composer-focus `boosted` tempo, and clean frozen
 * composition under `prefers-reduced-motion: reduce`.
 */
const HERO_CSS = [
  '@keyframes ic-sat-float{0%,100%{transform:translateY(0px)}50%{transform:translateY(-3px)}}',
  '@keyframes ic-sat-halo{0%,100%{opacity:.78;transform:scale(.96)}50%{opacity:1;transform:scale(1.06)}}',
  '@keyframes ic-sat-pulse{0%{stroke-dashoffset:156;opacity:.12}22%{opacity:.96}78%{opacity:.92}100%{stroke-dashoffset:-156;opacity:.12}}',
  '@keyframes ic-sat-rot-f{0%{transform:rotate(0deg);opacity:.78}10%{opacity:1}40%{opacity:1}49.9%{transform:rotate(179.64deg);opacity:.78}50%{transform:rotate(180deg);opacity:0}100%{transform:rotate(360deg);opacity:0}}',
  '@keyframes ic-sat-rot-b{0%{transform:rotate(0deg);opacity:0}49.9%{transform:rotate(179.64deg);opacity:0}50%{transform:rotate(180deg);opacity:.72}75%{transform:rotate(270deg);opacity:.44}99.9%{transform:rotate(359.64deg);opacity:.72}100%{transform:rotate(360deg);opacity:0}}',
  '@keyframes ic-sat-unrot{from{transform:rotate(0deg)}to{transform:rotate(-360deg)}}',
  '.ic-brand-hero .ic-sat-float,.ic-brand-hero .ic-sat-halo{transform-box:view-box;transform-origin:80px 80px}',
  '.ic-brand-hero .ic-sat-float{animation:ic-sat-float 7.5s ease-in-out infinite}',
  '.ic-brand-hero .ic-sat-halo{animation:ic-sat-halo 6s ease-in-out infinite}',
  '.ic-brand-hero .ic-sat-ring-pulse{stroke-dasharray:28 128;animation:ic-sat-pulse 5.4s linear infinite}',
  '.ic-brand-hero .ic-sat-arm{transform-box:view-box;transform-origin:0px 0px}',
  '.ic-brand-hero .ic-sat-m1-f{animation:ic-sat-rot-f 13s linear -1.55s infinite}',
  '.ic-brand-hero .ic-sat-m1-b{animation:ic-sat-rot-b 13s linear -1.55s infinite}',
  '.ic-brand-hero .ic-sat-m1-u{animation:ic-sat-unrot 13s linear -1.55s infinite}',
  '.ic-brand-hero .ic-sat-m2-f{animation:ic-sat-rot-f 19s linear -11.2s infinite}',
  '.ic-brand-hero .ic-sat-m2-b{animation:ic-sat-rot-b 19s linear -11.2s infinite}',
  '.ic-brand-hero .ic-sat-m2-u{animation:ic-sat-unrot 19s linear -11.2s infinite}',
  '.ic-brand-hero.is-boosted .ic-sat-ring-pulse{animation-duration:2.2s}',
  '.ic-brand-hero.is-boosted .ic-sat-halo{animation-duration:2.8s}',
  '.ic-brand-hero.is-boosted .ic-sat-m1-f,.ic-brand-hero.is-boosted .ic-sat-m1-b,.ic-brand-hero.is-boosted .ic-sat-m1-u{animation-duration:5.5s}',
  '.ic-brand-hero.is-boosted .ic-sat-m2-f,.ic-brand-hero.is-boosted .ic-sat-m2-b,.ic-brand-hero.is-boosted .ic-sat-m2-u{animation-duration:8.2s}',
  '@media (prefers-reduced-motion: reduce){.ic-brand-hero .ic-sat-float,.ic-brand-hero .ic-sat-halo,.ic-brand-hero .ic-sat-ring-pulse,.ic-brand-hero .ic-sat-m1-f,.ic-brand-hero .ic-sat-m1-b,.ic-brand-hero .ic-sat-m1-u,.ic-brand-hero .ic-sat-m2-f,.ic-brand-hero .ic-sat-m2-b,.ic-brand-hero .ic-sat-m2-u{animation:none}.ic-brand-hero .ic-sat-ring-pulse{stroke-dashoffset:-48;opacity:.85}.ic-brand-hero .ic-sat-m1-f{transform:rotate(38deg);opacity:1}.ic-brand-hero .ic-sat-m1-u{transform:rotate(-38deg)}.ic-brand-hero .ic-sat-m1-b{opacity:0}.ic-brand-hero .ic-sat-m2-b{transform:rotate(208deg);opacity:.6}.ic-brand-hero .ic-sat-m2-u{transform:rotate(-208deg)}.ic-brand-hero .ic-sat-m2-f{opacity:0}}',
].join('')

function OrbitMoon({ rx, ry, armClass, unrotClass, part, children }) {
  const squash = (ry / rx).toFixed(6)
  const unsquash = (rx / ry).toFixed(6)
  return (
    <g transform={`translate(80 80) scale(1 ${squash})`}>
      <g className={`ic-sat-arm ${armClass}`}>
        <g transform={`translate(${rx} 0)`}>
          <g className={`ic-sat-arm ${unrotClass}`}>
            <g transform={`scale(1 ${unsquash})`} data-part={part}>
              {children}
            </g>
          </g>
        </g>
      </g>
    </g>
  )
}

export function BrandHeroIllustration({ size = 126, boosted = false }) {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, '')
  const haloId = `ic-sat-halo-${uid}`
  const bodyId = `ic-sat-body-${uid}`
  const ringId = `ic-sat-ring-${uid}`
  const clipId = `ic-sat-clip-${uid}`

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 160 160"
      fill="none"
      aria-hidden="true"
      className={`ic-brand-hero${boosted ? ' is-boosted' : ''}`}
      data-testid="brand-hero-illustration"
    >
      <defs>
        <radialGradient id={haloId} cx="44%" cy="40%" r="56%">
          <stop offset="0%" stopColor="var(--brand-core)" stopOpacity={boosted ? 0.42 : 0.28} />
          <stop offset="58%" stopColor="var(--illust-leaf)" stopOpacity={boosted ? 0.14 : 0.07} />
          <stop offset="100%" stopColor="var(--brand-core)" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={bodyId} cx="31%" cy="26%" r="76%">
          <stop offset="0%" stopColor="var(--brand-planet-lit)" />
          <stop offset="46%" stopColor="var(--brand-planet-mid)" />
          <stop offset="88%" stopColor="var(--brand-planet-dark)" />
          <stop offset="100%" stopColor="var(--brand-planet-dark)" />
        </radialGradient>
        <linearGradient id={ringId} x1="20" y1="80" x2="140" y2="80" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--illust-ink)" stopOpacity="0.34" />
          <stop offset="32%" stopColor="var(--brand-core)" stopOpacity="0.92" />
          <stop offset="68%" stopColor="var(--brand-planet-spec)" stopOpacity="0.94" />
          <stop offset="100%" stopColor="var(--brand-core)" stopOpacity="0.48" />
        </linearGradient>
        <clipPath id={clipId}>
          <circle cx="80" cy="80" r="29.4" />
        </clipPath>
      </defs>
      <style dangerouslySetInnerHTML={{ __html: HERO_CSS }} />
      <g className="ic-sat-float">
        <circle cx="80" cy="80" r={boosted ? 52 : 47} fill={`url(#${haloId})`} className="ic-sat-halo" />
        {/* Rear half of tilted orbital planes (occluded behind planet sphere) */}
        <g transform="rotate(-23 80 80)">
          <path
            d="M16 80 A64 20.5 0 0 1 144 80"
            stroke="var(--illust-ink)"
            strokeOpacity="0.24"
            strokeWidth="1"
            strokeDasharray="2.2 5.2"
            data-part="ring-outer"
          />
          <path
            d="M24 80 A56 18 0 0 1 136 80"
            stroke="var(--brand-core)"
            strokeOpacity="0.42"
            strokeWidth="1.65"
            strokeLinecap="round"
            data-part="ring-back"
          />
          <path
            d="M31.5 80 A48.5 14.2 0 0 1 128.5 80"
            stroke="var(--illust-ink)"
            strokeOpacity="0.18"
            strokeWidth="0.9"
          />
          <OrbitMoon rx={64} ry={20.5} armClass="ic-sat-m2-b" unrotClass="ic-sat-m2-u">
            <circle cx="0" cy="0" r="2.2" fill="var(--illust-ink)" fillOpacity="0.72" />
          </OrbitMoon>
          <OrbitMoon rx={56} ry={18} armClass="ic-sat-m1-b" unrotClass="ic-sat-m1-u">
            <circle cx="0" cy="0" r="5.6" fill="var(--brand-core)" fillOpacity="0.18" />
            <circle cx="0" cy="0" r="3.1" fill="var(--brand-core)" />
          </OrbitMoon>
        </g>
        {/* Sculpted flagship Chief planet */}
        <circle
          cx="80"
          cy="80"
          r="30"
          fill={`url(#${bodyId})`}
          stroke="var(--brand-core)"
          strokeOpacity={boosted ? 0.68 : 0.42}
          strokeWidth="1.1"
          data-part="planet-body"
        />
        <g clipPath={`url(#${clipId})`}>
          <ellipse cx="80" cy="76" rx="33" ry="10.5" transform="rotate(-23 80 80)" stroke="var(--brand-planet-spec)" strokeOpacity="0.16" strokeWidth="0.9" />
          <ellipse cx="80" cy="88" rx="31" ry="9" transform="rotate(-23 80 80)" stroke="var(--brand-core)" strokeOpacity="0.18" strokeWidth="0.8" />
        </g>
        <path
          d="M55 64 A30 30 0 0 1 97 55"
          stroke="var(--brand-planet-spec)"
          strokeOpacity="0.82"
          strokeWidth="1.7"
          strokeLinecap="round"
        />
        {/* Front half of tilted orbital planes passing cleanly in front of the sphere */}
        <g transform="rotate(-23 80 80)">
          <path
            d="M144 80 A64 20.5 0 0 1 16 80"
            stroke="var(--illust-ink)"
            strokeOpacity="0.28"
            strokeWidth="1"
            strokeDasharray="2.2 5.2"
          />
          <path
            d="M128.5 80 A48.5 14.2 0 0 1 31.5 80"
            stroke="var(--brand-core)"
            strokeOpacity="0.3"
            strokeWidth="0.95"
          />
          <path
            d="M136 80 A56 18 0 0 1 24 80"
            stroke="var(--surface-base)"
            strokeOpacity="0.7"
            strokeWidth="5"
            strokeLinecap="round"
          />
          <path
            d="M136 80 A56 18 0 0 1 24 80"
            stroke={`url(#${ringId})`}
            strokeWidth={boosted ? 2.55 : 2.15}
            strokeLinecap="round"
            data-part="ring-front"
          />
          <path
            d="M136 80 A56 18 0 0 1 24 80"
            stroke="var(--brand-planet-spec)"
            strokeOpacity={boosted ? 0.96 : 0.8}
            strokeWidth="1.6"
            strokeLinecap="round"
            className="ic-sat-ring-pulse"
            data-part="ring-pulse"
          />
          <OrbitMoon rx={64} ry={20.5} armClass="ic-sat-m2-f" unrotClass="ic-sat-m2-u" part="moon-secondary">
            <circle cx="0" cy="0" r="2.3" fill="var(--illust-ink)" fillOpacity="0.78" />
          </OrbitMoon>
          <OrbitMoon rx={56} ry={18} armClass="ic-sat-m1-f" unrotClass="ic-sat-m1-u" part="moon-primary">
            <circle cx="0" cy="0" r={boosted ? 8.0 : 6.6} fill="var(--brand-core)" fillOpacity={boosted ? 0.3 : 0.18} />
            <circle cx="0" cy="0" r="3.6" fill="var(--brand-core)" />
            <circle cx="0" cy="0" r="1.4" fill="var(--brand-planet-spec)" />
          </OrbitMoon>
        </g>
      </g>
    </svg>
  )
}
