import React, { useId } from 'react'

/**
 * Shared Orbital Saturn ambient halo & subtle celestial reference track for WishRun empty-state emblems.
 * Strictly semantic CSS custom properties, per-instance SVG ids via useId(), zero hardcoded color literals.
 */
function useSvgUid(prefix) {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, '')
  return name => `ic-${prefix}-${name}-${uid}`
}

function OrbitalBackdrop({ glowId, tone = 'brand' }) {
  const isDanger = tone === 'danger'
  return (
    <>
      <defs>
        <radialGradient id={glowId} cx="46%" cy="42%" r="54%">
          <stop
            offset="0%"
            stopColor={isDanger ? 'var(--status-danger)' : 'var(--brand-core)'}
            stopOpacity={isDanger ? 0.16 : 0.17}
          />
          <stop
            offset="55%"
            stopColor={isDanger ? 'var(--status-danger-bg)' : 'var(--brand-plate)'}
            stopOpacity={isDanger ? 0.24 : 0.36}
          />
          <stop
            offset="100%"
            stopColor={isDanger ? 'var(--status-danger)' : 'var(--brand-core)'}
            stopOpacity="0"
          />
        </radialGradient>
      </defs>
      <circle cx="48" cy="48" r="41" fill={`url(#${glowId})`} />
      <g transform="rotate(-22 48 48)">
        <ellipse
          cx="48"
          cy="48"
          rx="39"
          ry="14.5"
          stroke={isDanger ? 'var(--status-danger)' : 'var(--illust-ink)'}
          strokeOpacity={isDanger ? 0.18 : 0.15}
          strokeWidth="1"
          strokeDasharray="2.2 4.8"
        />
      </g>
      <circle cx="15" cy="30" r="1.15" fill="var(--illust-ink)" fillOpacity="0.26" />
      <circle cx="83" cy="67" r="1.15" fill="var(--illust-ink)" fillOpacity="0.22" />
    </>
  )
}

function BeaconMoon({ cx, cy, r = 3.1, halo = 6.2, tone = 'brand' }) {
  const core = tone === 'danger' ? 'var(--status-danger)' : 'var(--brand-core)'
  return (
    <g>
      <circle cx={cx} cy={cy} r={halo} fill={core} fillOpacity="0.16" />
      <circle cx={cx} cy={cy} r={r} fill={core} />
      <circle cx={cx - r * 0.22} cy={cy - r * 0.22} r={Math.max(1, r * 0.36)} fill="var(--brand-planet-spec)" fillOpacity="0.9" />
    </g>
  )
}

function EmptyIllustrationFrame({ size, name, className = '', viewBox = '0 0 96 96', height, children }) {
  const cls = className ? `ic-empty-illust ${className}` : 'ic-empty-illust'
  return (
    <svg
      width={size}
      height={height ?? size}
      viewBox={viewBox}
      fill="none"
      aria-hidden="true"
      focusable="false"
      className={cls}
      data-illust={name}
    >
      {children}
    </svg>
  )
}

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
 * Dual-pane code diff comparator encircled by WishRun's tilted orbital ring (card detail Diff empty state).
 */
export function NoDiffIllustration({ size = 84, className = '' }) {
  const id = useSvgUid('nodiff')
  const glowId = id('glow')
  const arcId = id('arc')
  return (
    <EmptyIllustrationFrame size={size} name="no-diff" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      <defs>
        <linearGradient id={arcId} x1="12" y1="62" x2="84" y2="34" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--illust-ink)" stopOpacity="0.22" />
          <stop offset="52%" stopColor="var(--brand-core)" stopOpacity="0.86" />
          <stop offset="100%" stopColor="var(--brand-core)" stopOpacity="0.34" />
        </linearGradient>
      </defs>
      {/* Back base-branch file pane */}
      <rect
        x="17"
        y="21"
        width="39"
        height="46"
        rx="8"
        fill="var(--brand-plate)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.2"
        strokeWidth="1.25"
      />
      <path d="M23.5 31H41.5M23.5 38H36.5M23.5 45H43.5M23.5 52H34.5" stroke="var(--illust-ink)" strokeOpacity="0.24" strokeWidth="1.5" strokeLinecap="round" />

      {/* Front isolated-worktree diff pane */}
      <rect
        x="36"
        y="27"
        width="43"
        height="48"
        rx="9"
        fill="var(--surface-raised)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.28"
        strokeWidth="1.35"
      />
      <path d="M36.5 36.5H78.5" stroke="var(--illust-ink)" strokeOpacity="0.14" strokeWidth="1.1" />
      <circle cx="42.5" cy="31.8" r="1.3" fill="var(--brand-core)" fillOpacity="0.65" />
      <circle cx="47.2" cy="31.8" r="1.3" fill="var(--illust-ink)" fillOpacity="0.22" />
      <circle cx="51.9" cy="31.8" r="1.3" fill="var(--illust-ink)" fillOpacity="0.16" />

      {/* Clean delta rows (+ / -) inside the worktree pane */}
      <rect x="42" y="42.5" width="31" height="9" rx="3.5" fill="var(--brand-plate)" />
      <path d="M46.5 47H50.5M48.5 45V49" stroke="var(--brand-core)" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M54.5 47H68.5" stroke="var(--brand-core)" strokeOpacity="0.72" strokeWidth="1.6" strokeLinecap="round" />

      <path d="M46.5 58.5H50.5" stroke="var(--illust-ink)" strokeOpacity="0.44" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M54.5 58.5H66" stroke="var(--illust-ink)" strokeOpacity="0.34" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M46.5 66H62" stroke="var(--illust-ink)" strokeOpacity="0.2" strokeWidth="1.5" strokeLinecap="round" />

      {/* Foreground WishRun orbital sweep & moon beacon */}
      <g transform="rotate(-22 48 48)">
        <path
          d="M84.5 49.5 A37.5 13.8 0 0 1 13.5 52.5"
          stroke={`url(#${arcId})`}
          strokeWidth="1.75"
          strokeLinecap="round"
        />
      </g>
      <BeaconMoon cx={77.5} cy={27.5} r={3.1} halo={6.2} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Architectural Git repository & branch plate with orbital ring (unlinked repo / project empty state).
 */
export function NoProjectsIllustration({ size = 84, className = '' }) {
  const id = useSvgUid('noproj')
  const glowId = id('glow')
  return (
    <EmptyIllustrationFrame size={size} name="no-projects" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      {/* Layered repository workspace frame */}
      <path
        d="M17 31C17 26.6 20.6 23 25 23H39.5L44.5 28.5H71C75.4 28.5 79 32.1 79 36.5V65C79 69.4 75.4 73 71 73H25C20.6 73 17 69.4 17 65V31Z"
        fill="var(--surface-raised)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.26"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <rect x="24" y="36" width="48" height="30" rx="6" fill="var(--brand-plate)" fillOpacity="0.72" />
      {/* Branch & merge trajectory inside */}
      <path d="M36 43V60" stroke="var(--illust-ink)" strokeOpacity="0.45" strokeWidth="1.65" strokeLinecap="round" />
      <path d="M36 55C36 49.5 43.5 49.5 49 49.5H57" stroke="var(--brand-core)" strokeWidth="1.75" strokeLinecap="round" />
      <circle cx="36" cy="43" r="3" fill="var(--surface-raised)" stroke="var(--illust-ink)" strokeOpacity="0.52" strokeWidth="1.5" />
      <circle cx="36" cy="60" r="2.8" fill="var(--surface-raised)" stroke="var(--illust-ink)" strokeOpacity="0.42" strokeWidth="1.5" />
      <circle cx="58.5" cy="49.5" r="3.4" fill="var(--brand-core)" />
      <circle cx="57.7" cy="48.7" r="1.15" fill="var(--brand-planet-spec)" fillOpacity="0.9" />
      {/* Subtle front orbital arc */}
      <g transform="rotate(-22 48 48)">
        <path d="M84 51 A37 13.5 0 0 1 18 55" stroke="var(--brand-core)" strokeOpacity="0.56" strokeWidth="1.6" strokeLinecap="round" />
      </g>
      <BeaconMoon cx={76} cy={27} r={2.8} halo={5.6} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Wide Orbital Saturn workspace constellation plate (kept exported for canvas empty states).
 */
export function WorkspaceCanvasIllustration({ size = 148, className = '' }) {
  const id = useSvgUid('wscanvas')
  const glowId = id('glow')
  const bodyId = id('body')
  const height = Math.round(size * 0.72)
  return (
    <EmptyIllustrationFrame size={size} height={height} viewBox="0 0 180 130" name="workspace" className={className}>
      <defs>
        <radialGradient id={glowId} cx="50%" cy="46%" r="52%">
          <stop offset="0%" stopColor="var(--brand-core)" stopOpacity="0.22" />
          <stop offset="60%" stopColor="var(--brand-plate)" stopOpacity="0.32" />
          <stop offset="100%" stopColor="var(--brand-core)" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={bodyId} cx="32%" cy="28%" r="74%">
          <stop offset="0%" stopColor="var(--brand-planet-lit)" />
          <stop offset="50%" stopColor="var(--brand-planet-mid)" />
          <stop offset="100%" stopColor="var(--brand-planet-dark)" />
        </radialGradient>
      </defs>
      <ellipse cx="90" cy="66" rx="68" ry="48" fill={`url(#${glowId})`} />
      <g transform="rotate(-20 90 66)">
        <ellipse cx="90" cy="66" rx="64" ry="22" stroke="var(--illust-ink)" strokeOpacity="0.16" strokeWidth="1" strokeDasharray="2.5 5" />
        <path d="M36 66 A54 18 0 0 1 144 66" stroke="var(--brand-core)" strokeOpacity="0.46" strokeWidth="1.6" strokeLinecap="round" />
      </g>
      {/* Left and right floating workspace node cards */}
      <rect x="20" y="72" width="38" height="24" rx="7" fill="var(--surface-raised)" stroke="var(--illust-ink)" strokeOpacity="0.22" strokeWidth="1.25" />
      <path d="M28 81H47M28 87.5H41" stroke="var(--illust-ink)" strokeOpacity="0.3" strokeWidth="1.5" strokeLinecap="round" />
      <rect x="122" y="34" width="38" height="24" rx="7" fill="var(--surface-raised)" stroke="var(--illust-ink)" strokeOpacity="0.22" strokeWidth="1.25" />
      <path d="M130 43H149M130 49.5H143" stroke="var(--brand-core)" strokeOpacity="0.58" strokeWidth="1.5" strokeLinecap="round" />
      {/* Central WishRun sculpted planet */}
      <circle cx="90" cy="66" r="20" fill={`url(#${bodyId})`} stroke="var(--brand-core)" strokeOpacity="0.42" strokeWidth="1.1" />
      <path d="M74 55.5 A20 20 0 0 1 101 50" stroke="var(--brand-planet-spec)" strokeOpacity="0.8" strokeWidth="1.5" strokeLinecap="round" />
      <g transform="rotate(-20 90 66)">
        <path d="M144 66 A54 18 0 0 1 36 66" stroke="var(--surface-base)" strokeOpacity="0.72" strokeWidth="4.6" strokeLinecap="round" />
        <path d="M144 66 A54 18 0 0 1 36 66" stroke="var(--brand-core)" strokeWidth="2.1" strokeLinecap="round" />
      </g>
      <BeaconMoon cx={136} cy={46} r={3.2} halo={6.4} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Twin orbital dialogue capsules bridged by WishRun's Saturn arc (no topic selected empty state).
 */
export function NoTopicsIllustration({ size = 80, className = '' }) {
  const id = useSvgUid('notopic')
  const glowId = id('glow')
  return (
    <EmptyIllustrationFrame size={size} name="no-topics" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      {/* Rear tinted lead capsule */}
      <rect
        x="15"
        y="21"
        width="47"
        height="31"
        rx="10"
        fill="var(--brand-plate)"
        stroke="var(--brand-core)"
        strokeOpacity="0.34"
        strokeWidth="1.3"
      />
      <path d="M24 52L19 59.5L31 52" fill="var(--brand-plate)" stroke="var(--brand-core)" strokeOpacity="0.34" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M25 33H49M25 41H41" stroke="var(--brand-core)" strokeOpacity="0.72" strokeWidth="1.75" strokeLinecap="round" />

      {/* Foreground crisp response capsule */}
      <rect
        x="35"
        y="42"
        width="46"
        height="31"
        rx="10"
        fill="var(--surface-raised)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.28"
        strokeWidth="1.35"
      />
      <path d="M70 73L75 80.5L63 73" fill="var(--surface-raised)" stroke="var(--illust-ink)" strokeOpacity="0.28" strokeWidth="1.35" strokeLinejoin="round" />
      <circle cx="45.5" cy="54.5" r="2.2" fill="var(--brand-core)" />
      <path d="M52 54.5H70M45 62.5H64" stroke="var(--illust-ink)" strokeOpacity="0.34" strokeWidth="1.65" strokeLinecap="round" />

      {/* Connecting WishRun orbital sweep */}
      <g transform="rotate(-22 48 48)">
        <path d="M84 49 A37 13.5 0 0 1 17 54" stroke="var(--brand-core)" strokeOpacity="0.58" strokeWidth="1.6" strokeLinecap="round" />
      </g>
      <BeaconMoon cx={76} cy={29} r={2.9} halo={5.8} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Layered architectural task cards on an orbital plane (empty archive / card not found).
 */
export function NoCardsIllustration({ size = 76, className = '' }) {
  const id = useSvgUid('nocards')
  const glowId = id('glow')
  return (
    <EmptyIllustrationFrame size={size} name="no-cards" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      {/* Back stacked card */}
      <rect
        x="24"
        y="20"
        width="48"
        height="32"
        rx="8"
        fill="var(--brand-plate)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.18"
        strokeWidth="1.25"
      />
      {/* Front main task card */}
      <rect
        x="17"
        y="31"
        width="62"
        height="41"
        rx="10"
        fill="var(--surface-raised)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.28"
        strokeWidth="1.35"
      />
      {/* Status pill & card content lines */}
      <rect x="25" y="40" width="16" height="5.5" rx="2.75" fill="var(--brand-core)" fillOpacity="0.24" />
      <circle cx="28" cy="42.75" r="1.4" fill="var(--brand-core)" />
      <path d="M25 52.5H61M25 59.5H49" stroke="var(--illust-ink)" strokeOpacity="0.34" strokeWidth="1.65" strokeLinecap="round" />
      <circle cx="67.5" cy="59.5" r="3.5" fill="var(--brand-plate)" stroke="var(--illust-ink)" strokeOpacity="0.22" strokeWidth="1.2" />

      {/* Front WishRun orbital arc */}
      <g transform="rotate(-22 48 48)">
        <path d="M84 50.5 A37 13.5 0 0 1 16 54" stroke="var(--brand-core)" strokeOpacity="0.62" strokeWidth="1.65" strokeLinecap="round" />
      </g>
      <BeaconMoon cx={76} cy={27.5} r={2.9} halo={5.8} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Editorial orbital folio with celestial memory constellation (empty knowledge memories).
 */
export function NoMemoriesIllustration({ size = 80, className = '' }) {
  const id = useSvgUid('nomem')
  const glowId = id('glow')
  return (
    <EmptyIllustrationFrame size={size} name="no-memories" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      {/* Open editorial folio echoing OrbitKnowledgeIcon */}
      <path
        d="M17 34C17 30.7 19.7 28 23 28H42C45.3 28 48 30.7 48 34V70C48 67.2 45.3 65 42 65H23C19.7 65 17 62.3 17 59V34Z"
        fill="var(--surface-raised)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.28"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <path
        d="M79 34C79 30.7 76.3 28 73 28H54C50.7 28 48 30.7 48 34V70C48 67.2 50.7 65 54 65H73C76.3 65 79 62.3 79 59V34Z"
        fill="var(--brand-plate)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.24"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <path d="M25 40H39M25 47H37M25 54H34" stroke="var(--illust-ink)" strokeOpacity="0.3" strokeWidth="1.55" strokeLinecap="round" />
      {/* Celestial constellation arc over right folio */}
      <path d="M55 54C58 46 65 41 72 41" stroke="var(--brand-core)" strokeOpacity="0.6" strokeWidth="1.45" strokeLinecap="round" />
      <circle cx="55.5" cy="54" r="2" fill="var(--brand-core)" fillOpacity="0.72" />
      <circle cx="63.5" cy="44.5" r="2.2" fill="var(--brand-core)" />
      {/* WishRun polar star above folio spine */}
      <path
        d="M48 14.5L49.9 20.1L55.5 22L49.9 23.9L48 29.5L46.1 23.9L40.5 22L46.1 20.1L48 14.5Z"
        fill="var(--brand-core)"
        fillOpacity="0.9"
      />
      <BeaconMoon cx={74} cy={25} r={2.4} halo={5} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Layered precision editorial document sheets with orbital bookmark beacon (empty documents).
 */
export function NoDocumentsIllustration({ size = 80, className = '' }) {
  const id = useSvgUid('nodoc')
  const glowId = id('glow')
  return (
    <EmptyIllustrationFrame size={size} name="no-documents" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      {/* Rear offset sheet */}
      <rect
        x="21"
        y="24"
        width="40"
        height="52"
        rx="8"
        fill="var(--brand-plate)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.18"
        strokeWidth="1.25"
      />
      {/* Front main document */}
      <rect
        x="30"
        y="18"
        width="44"
        height="56"
        rx="9"
        fill="var(--surface-raised)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.28"
        strokeWidth="1.35"
      />
      {/* Bookmark beacon ribbon */}
      <path d="M61 18.5V31.5L57 28.5L53 31.5V18.5" fill="var(--brand-core)" fillOpacity="0.22" stroke="var(--brand-core)" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M39 36H56M39 44.5H65M39 51.5H61M39 58.5H52" stroke="var(--illust-ink)" strokeOpacity="0.34" strokeWidth="1.6" strokeLinecap="round" />
      <g transform="rotate(-22 48 48)">
        <path d="M84 50 A37 13.5 0 0 1 17 54" stroke="var(--brand-core)" strokeOpacity="0.58" strokeWidth="1.6" strokeLinecap="round" />
      </g>
      <BeaconMoon cx={77} cy={28} r={2.8} halo={5.6} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Architectural artifact vault tray with emerging blueprint sheet (empty artifact center).
 */
export function NoArtifactsIllustration({ size = 80, className = '' }) {
  const id = useSvgUid('noart')
  const glowId = id('glow')
  return (
    <EmptyIllustrationFrame size={size} name="no-artifacts" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      {/* Peeking blueprint artifact card */}
      <rect
        x="27"
        y="20"
        width="42"
        height="34"
        rx="7"
        fill="var(--brand-plate)"
        stroke="var(--brand-core)"
        strokeOpacity="0.36"
        strokeWidth="1.3"
      />
      <path d="M35 30H53M35 37H47" stroke="var(--brand-core)" strokeOpacity="0.7" strokeWidth="1.6" strokeLinecap="round" />
      {/* Sculpted front artifact tray */}
      <path
        d="M17 44C17 41.2 19.2 39 22 39H34L38.5 45H57.5L62 39H74C76.8 39 79 41.2 79 44V66C79 70.4 75.4 74 71 74H25C20.6 74 17 70.4 17 66V44Z"
        fill="var(--surface-raised)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.28"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
      <path d="M36 58.5H60" stroke="var(--illust-ink)" strokeOpacity="0.22" strokeWidth="1.6" strokeLinecap="round" />
      <g transform="rotate(-22 48 48)">
        <path d="M84 51 A37 13.5 0 0 1 17 55" stroke="var(--brand-core)" strokeOpacity="0.56" strokeWidth="1.6" strokeLinecap="round" />
      </g>
      <BeaconMoon cx={76} cy={27} r={2.9} halo={5.8} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Orbital astrolabe cadence dial echoing OrbitScheduleIcon & BrandMark (empty schedules).
 */
export function NoSchedulesIllustration({ size = 80, className = '' }) {
  const id = useSvgUid('nosched')
  const glowId = id('glow')
  return (
    <EmptyIllustrationFrame size={size} name="no-schedules" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      {/* Outer precision dial plate */}
      <circle
        cx="48"
        cy="49"
        r="26"
        fill="var(--surface-raised)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.28"
        strokeWidth="1.35"
      />
      <circle
        cx="48"
        cy="49"
        r="19.5"
        fill="var(--brand-plate)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.16"
        strokeWidth="1.1"
        strokeDasharray="2.5 3.8"
      />
      {/* Cadence arc sweep */}
      <path
        d="M48 23 A26 26 0 0 1 71.5 38"
        stroke="var(--brand-core)"
        strokeWidth="2.3"
        strokeLinecap="round"
      />
      {/* Cardinal ticks */}
      <path d="M48 26.5V29.5M48 68.5V71.5M25.5 49H28.5M67.5 49H70.5" stroke="var(--illust-ink)" strokeOpacity="0.32" strokeWidth="1.4" strokeLinecap="round" />
      {/* Precision hands & pivot */}
      <path d="M48 49V36.5M48 49L57.5 54.5" stroke="var(--illust-ink)" strokeOpacity="0.72" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="48" cy="49" r="3.2" fill="var(--brand-core)" />
      <circle cx="47.3" cy="48.3" r="1.05" fill="var(--brand-planet-spec)" fillOpacity="0.92" />
      {/* Top crown bar echoing OrbitScheduleIcon */}
      <path d="M39 17.5H57" stroke="var(--illust-ink)" strokeOpacity="0.36" strokeWidth="1.8" strokeLinecap="round" />
      <BeaconMoon cx={74} cy={31} r={3} halo={6} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Orbital telemetry stream monitor (empty run log / transcript).
 */
export function NoLogsIllustration({ size = 64, className = '' }) {
  const id = useSvgUid('nologs')
  const glowId = id('glow')
  return (
    <EmptyIllustrationFrame size={size} name="no-logs" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      <rect
        x="16"
        y="24"
        width="64"
        height="48"
        rx="10"
        fill="var(--surface-raised)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.26"
        strokeWidth="1.35"
      />
      <path d="M16.5 34.5H79.5" stroke="var(--illust-ink)" strokeOpacity="0.14" strokeWidth="1.1" />
      <circle cx="23.5" cy="29.3" r="1.4" fill="var(--brand-core)" fillOpacity="0.7" />
      <circle cx="28.5" cy="29.3" r="1.4" fill="var(--illust-ink)" fillOpacity="0.22" />
      <circle cx="33.5" cy="29.3" r="1.4" fill="var(--illust-ink)" fillOpacity="0.16" />
      {/* Restrained telemetry trace */}
      <path
        d="M24 53H35.5L40.5 43.5L46.5 59.5L52 48L56.5 53H72"
        stroke="var(--brand-core)"
        strokeOpacity="0.82"
        strokeWidth="1.85"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <g transform="rotate(-22 48 48)">
        <path d="M84 50.5 A37 13.5 0 0 1 18 54.5" stroke="var(--brand-core)" strokeOpacity="0.46" strokeWidth="1.5" strokeLinecap="round" />
      </g>
      <BeaconMoon cx={75} cy={27} r={2.6} halo={5.2} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Vertical orbital meridian timeline with milestone beacons (empty card timeline).
 */
export function NoTimelineIllustration({ size = 64, className = '' }) {
  const id = useSvgUid('notime')
  const glowId = id('glow')
  return (
    <EmptyIllustrationFrame size={size} name="no-timeline" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      <rect
        x="20"
        y="19"
        width="56"
        height="58"
        rx="10"
        fill="var(--surface-raised)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.24"
        strokeWidth="1.3"
      />
      {/* Vertical meridian rail */}
      <path d="M33.5 31V65" stroke="var(--illust-ink)" strokeOpacity="0.24" strokeWidth="1.6" strokeLinecap="round" />
      <circle cx="33.5" cy="34" r="3.4" fill="var(--brand-core)" />
      <circle cx="33.5" cy="48" r="2.6" fill="var(--brand-plate)" stroke="var(--illust-ink)" strokeOpacity="0.42" strokeWidth="1.4" />
      <circle cx="33.5" cy="62" r="2.6" fill="var(--brand-plate)" stroke="var(--illust-ink)" strokeOpacity="0.32" strokeWidth="1.4" />
      {/* Event bars */}
      <rect x="42" y="31.5" width="24" height="5" rx="2.5" fill="var(--brand-core)" fillOpacity="0.24" />
      <path d="M42.5 48H63M42.5 62H57" stroke="var(--illust-ink)" strokeOpacity="0.32" strokeWidth="1.8" strokeLinecap="round" />
      <BeaconMoon cx={74} cy={26} r={2.6} halo={5.2} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Precision orbital arc gauge echoing OrbitQuotaIcon (empty quota monitors).
 */
export function NoQuotaIllustration({ size = 68, className = '' }) {
  const id = useSvgUid('noquota')
  const glowId = id('glow')
  return (
    <EmptyIllustrationFrame size={size} name="no-quota" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      <circle cx="48" cy="52" r="26" fill="var(--surface-raised)" stroke="var(--illust-ink)" strokeOpacity="0.22" strokeWidth="1.3" />
      {/* Gauge track & accent progress arc */}
      <path
        d="M28.5 63.5 A22.5 22.5 0 1 1 67.5 63.5"
        stroke="var(--illust-ink)"
        strokeOpacity="0.22"
        strokeWidth="3.2"
        strokeLinecap="round"
      />
      <path
        d="M28.5 63.5 A22.5 22.5 0 0 1 56 31"
        stroke="var(--brand-core)"
        strokeWidth="3.2"
        strokeLinecap="round"
      />
      {/* Needle & center hub */}
      <path d="M48 53.5L59 41.5" stroke="var(--illust-ink)" strokeOpacity="0.72" strokeWidth="2.1" strokeLinecap="round" />
      <circle cx="48" cy="53.5" r="3.6" fill="var(--brand-core)" />
      <circle cx="47.2" cy="52.7" r="1.1" fill="var(--brand-planet-spec)" fillOpacity="0.9" />
      <BeaconMoon cx={74} cy={29} r={2.7} halo={5.4} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Minimalist orbital telemetry columns beneath an orbital trajectory (empty token usage).
 */
export function NoUsageIllustration({ size = 64, className = '' }) {
  const id = useSvgUid('nousage')
  const glowId = id('glow')
  return (
    <EmptyIllustrationFrame size={size} name="no-usage" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      <rect
        x="17"
        y="22"
        width="62"
        height="52"
        rx="10"
        fill="var(--surface-raised)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.24"
        strokeWidth="1.3"
      />
      <path d="M25 63.5H71" stroke="var(--illust-ink)" strokeOpacity="0.2" strokeWidth="1.3" strokeLinecap="round" />
      <rect x="27" y="49" width="7.5" height="14.5" rx="3" fill="var(--brand-plate)" stroke="var(--illust-ink)" strokeOpacity="0.2" strokeWidth="1.1" />
      <rect x="38.5" y="42" width="7.5" height="21.5" rx="3" fill="var(--brand-plate)" stroke="var(--illust-ink)" strokeOpacity="0.22" strokeWidth="1.1" />
      <rect x="50" y="45.5" width="7.5" height="18" rx="3" fill="var(--brand-plate)" stroke="var(--illust-ink)" strokeOpacity="0.22" strokeWidth="1.1" />
      <rect x="61.5" y="34" width="7.5" height="29.5" rx="3" fill="var(--brand-core)" fillOpacity="0.26" stroke="var(--brand-core)" strokeWidth="1.35" />
      {/* Trajectory arc */}
      <path d="M29 44C39 36 51 35 65 29" stroke="var(--brand-core)" strokeOpacity="0.65" strokeWidth="1.45" strokeDasharray="2.5 3.5" strokeLinecap="round" />
      <BeaconMoon cx={65.2} cy={29} r={2.6} halo={5.2} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Optical search lens framing an empty orbit (command palette / filter no-match states).
 */
export function NoSearchIllustration({ size = 60, className = '' }) {
  const id = useSvgUid('nosearch')
  const glowId = id('glow')
  return (
    <EmptyIllustrationFrame size={size} name="no-search" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      <circle
        cx="43"
        cy="43"
        r="20.5"
        fill="var(--surface-raised)"
        stroke="var(--illust-ink)"
        strokeOpacity="0.34"
        strokeWidth="1.65"
      />
      <circle cx="43" cy="43" r="14.5" fill="var(--brand-plate)" fillOpacity="0.72" />
      <g transform="rotate(-22 43 43)">
        <ellipse cx="43" cy="43" rx="12" ry="4.5" stroke="var(--brand-core)" strokeOpacity="0.68" strokeWidth="1.45" />
      </g>
      <path d="M32 34.5 A14 14 0 0 1 45 29.5" stroke="var(--brand-planet-spec)" strokeOpacity="0.7" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M58.5 58.5L73.5 73.5" stroke="var(--illust-ink)" strokeOpacity="0.56" strokeWidth="2.4" strokeLinecap="round" />
      <BeaconMoon cx={71} cy={28} r={2.5} halo={5} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Twin orbital collaborator nodes linked to a center lead ring (empty agent team collaborators).
 */
export function NoAgentsIllustration({ size = 64, className = '' }) {
  const id = useSvgUid('noagents')
  const glowId = id('glow')
  return (
    <EmptyIllustrationFrame size={size} name="no-agents" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      {/* Center orbital core echoing OrbitAgentsIcon */}
      <circle cx="48" cy="48" r="14" fill="var(--surface-raised)" stroke="var(--illust-ink)" strokeOpacity="0.28" strokeWidth="1.35" />
      <circle cx="48" cy="48" r="6.5" fill="var(--brand-plate)" stroke="var(--brand-core)" strokeWidth="1.6" />
      {/* Flanking collaborator orbit slots */}
      <circle cx="24" cy="56" r="7.5" fill="var(--surface-raised)" stroke="var(--illust-ink)" strokeOpacity="0.24" strokeWidth="1.25" />
      <circle cx="24" cy="54.2" r="2.1" fill="var(--illust-ink)" fillOpacity="0.34" />
      <path d="M20.2 60.2C21.2 58.6 22.5 58 24 58C25.5 58 26.8 58.6 27.8 60.2" stroke="var(--illust-ink)" strokeOpacity="0.32" strokeWidth="1.35" strokeLinecap="round" />

      <circle cx="72" cy="40" r="7.5" fill="var(--surface-raised)" stroke="var(--brand-core)" strokeOpacity="0.36" strokeWidth="1.25" />
      <circle cx="72" cy="38.2" r="2.1" fill="var(--brand-core)" fillOpacity="0.72" />
      <path d="M68.2 44.2C69.2 42.6 70.5 42 72 42C73.5 42 74.8 42.6 75.8 44.2" stroke="var(--brand-core)" strokeOpacity="0.65" strokeWidth="1.35" strokeLinecap="round" />

      <g transform="rotate(-22 48 48)">
        <path d="M83 49.5 A36 13 0 0 1 18 54" stroke="var(--brand-core)" strokeOpacity="0.58" strokeWidth="1.6" strokeLinecap="round" />
      </g>
      <BeaconMoon cx={76} cy={26.5} r={2.7} halo={5.4} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Orbital verification crest (approval inbox all-clear empty state).
 */
export function AllClearIllustration({ size = 52, className = '' }) {
  const id = useSvgUid('allclear')
  const glowId = id('glow')
  return (
    <EmptyIllustrationFrame size={size} name="all-clear" className={className}>
      <OrbitalBackdrop glowId={glowId} />
      <circle
        cx="48"
        cy="48"
        r="23"
        fill="var(--surface-raised)"
        stroke="var(--brand-core)"
        strokeOpacity="0.42"
        strokeWidth="1.5"
      />
      <circle cx="48" cy="48" r="17.5" fill="var(--brand-plate)" />
      <path
        d="M39.5 48.5L45.3 54.3L57.5 41.8"
        stroke="var(--brand-core)"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <g transform="rotate(-22 48 48)">
        <path d="M81 49.5 A34 12.2 0 0 1 20 53.5" stroke="var(--brand-core)" strokeOpacity="0.52" strokeWidth="1.5" strokeLinecap="round" />
      </g>
      <BeaconMoon cx={74} cy={27} r={2.6} halo={5.2} />
    </EmptyIllustrationFrame>
  )
}

/**
 * Animated Orbital Saturn loading emblem (keeps export name `LoadingSproutIllustration` for compatibility,
 * also exported as `LoadingOrbitalIllustration`; respects prefers-reduced-motion in CSS).
 */
export function LoadingSproutIllustration({ size = 64, className = '' }) {
  const id = useSvgUid('loading')
  const bodyId = id('body')
  const haloId = id('halo')
  const cls = className ? `ic-loading-sprout ic-loading-orbital ${className}` : 'ic-loading-sprout ic-loading-orbital'
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 72 72"
      fill="none"
      className={cls}
      aria-hidden="true"
      focusable="false"
      data-illust="loading"
    >
      <defs>
        <radialGradient id={haloId} cx="46%" cy="42%" r="54%">
          <stop offset="0%" stopColor="var(--brand-core)" stopOpacity="0.22" />
          <stop offset="100%" stopColor="var(--brand-core)" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={bodyId} cx="32%" cy="26%" r="76%">
          <stop offset="0%" stopColor="var(--brand-planet-lit)" />
          <stop offset="50%" stopColor="var(--brand-planet-mid)" />
          <stop offset="100%" stopColor="var(--brand-planet-dark)" />
        </radialGradient>
      </defs>
      <circle cx="36" cy="36" r="30" fill={`url(#${haloId})`} />
      <circle cx="36" cy="36" r="24" stroke="var(--illust-ink)" strokeOpacity="0.14" strokeWidth="1.25" />
      {/* Smoothly orbiting arc + companion moon */}
      <g className="ic-loading-ring">
        <path d="M36 12 A24 24 0 0 1 60 36" stroke="var(--brand-core)" strokeWidth="2.1" strokeLinecap="round" />
        <path d="M36 60 A24 24 0 0 1 15.2 48" stroke="var(--brand-core)" strokeOpacity="0.34" strokeWidth="1.5" strokeLinecap="round" />
        <circle cx="60" cy="36" r="5" fill="var(--brand-core)" fillOpacity="0.18" />
        <circle cx="60" cy="36" r="2.8" fill="var(--brand-core)" />
        <circle cx="59.3" cy="35.3" r="1" fill="var(--brand-planet-spec)" fillOpacity="0.9" />
      </g>
      {/* Center sculpted WishRun mini-planet */}
      <circle cx="36" cy="36" r="11" fill={`url(#${bodyId})`} stroke="var(--illust-ink)" strokeOpacity="0.22" strokeWidth="0.9" />
      <path d="M27.5 30 A11 11 0 0 1 41.5 26.8" stroke="var(--brand-planet-spec)" strokeOpacity="0.78" strokeWidth="1.25" strokeLinecap="round" />
      <g transform="rotate(-24 36 36)">
        <path d="M53.5 36 A17.5 5.8 0 0 1 18.5 36" stroke="var(--brand-core)" strokeWidth="1.8" strokeLinecap="round" />
      </g>
    </svg>
  )
}

export const LoadingOrbitalIllustration = LoadingSproutIllustration

/**
 * Interrupted orbital signal emblem for error / offline states (keeps export name `ErrorWiltIllustration`
 * for compatibility, also exported as `ErrorOrbitalIllustration`).
 */
export function ErrorWiltIllustration({ size = 84, className = '' }) {
  const id = useSvgUid('error')
  const glowId = id('glow')
  const bodyId = id('body')
  return (
    <EmptyIllustrationFrame size={size} name="error" className={className}>
      <OrbitalBackdrop glowId={glowId} tone="danger" />
      <defs>
        <radialGradient id={bodyId} cx="32%" cy="28%" r="76%">
          <stop offset="0%" stopColor="var(--surface-control-hover)" />
          <stop offset="55%" stopColor="var(--brand-planet-mid)" />
          <stop offset="100%" stopColor="var(--brand-planet-dark)" />
        </radialGradient>
      </defs>
      {/* Rear interrupted orbital arc */}
      <g transform="rotate(-22 48 50)" strokeLinecap="round">
        <path d="M16 50 A32 10.8 0 0 1 46 39.2" stroke="var(--illust-ink)" strokeOpacity="0.3" strokeWidth="1.7" />
        <path d="M58 40 A32 10.8 0 0 1 80 50" stroke="var(--status-danger)" strokeOpacity="0.5" strokeWidth="1.7" />
      </g>
      {/* Sculpted dormant planet */}
      <circle cx="48" cy="50" r="15.5" fill={`url(#${bodyId})`} stroke="var(--illust-ink)" strokeOpacity="0.26" strokeWidth="1.1" />
      <path d="M36 42 A15.5 15.5 0 0 1 56 37.5" stroke="var(--brand-planet-spec)" strokeOpacity="0.56" strokeWidth="1.3" strokeLinecap="round" />
      {/* Front disconnected orbital arcs conveying signal break */}
      <g transform="rotate(-22 48 50)" strokeLinecap="round">
        <path d="M80 50 A32 10.8 0 0 1 56 60.4" stroke="var(--status-danger)" strokeOpacity="0.82" strokeWidth="2.1" />
        <path d="M40 60.4 A32 10.8 0 0 1 16 50" stroke="var(--illust-ink)" strokeOpacity="0.46" strokeWidth="2.1" />
      </g>
      {/* Semantic danger alert beacon */}
      <circle cx="70" cy="28" r="11" fill="var(--status-danger-bg)" stroke="var(--status-danger)" strokeWidth="1.7" />
      <path d="M70 22.8V29.2M70 33V33.6" stroke="var(--status-danger)" strokeWidth="2.2" strokeLinecap="round" />
    </EmptyIllustrationFrame>
  )
}

export const ErrorOrbitalIllustration = ErrorWiltIllustration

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

const CHIEF_CROWN_PATH = 'M 7.8 19.6 C 6.6 16.0, 5.8 12.6, 5.5 9.4 C 8.6 11.4, 11.0 13.4, 13.3 13.0 C 15.7 12.5, 17.9 8.8, 20 5.0 C 22.1 8.8, 24.3 12.5, 26.7 13.0 C 29.0 13.4, 31.4 11.4, 34.5 9.4 C 34.2 12.6, 33.4 16.0, 32.2 19.6 Q 20 15.1 7.8 19.6 Z'

/**
 * WishRun Orbital Crown Emblem (星环王冠徽饰):
 * Sculpted three-spire sovereign diadem for the Chief agent avatar, echoing the Orbital Saturn
 * BrandMark's curved horizon band, 4-point polar star beacon, and companion moon orbs.
 * Strictly driven by semantic tokens (zero hardcoded colors, adapts cleanly across all palettes & themes).
 */
export function ChiefCrownEmblem({ width = 34, height = 21, className = '' }) {
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, '')
  const bodyGradId = `ic-chief-crown-body-${uid}`
  const cls = className ? `ic-chief-crown-svg ${className}` : 'ic-chief-crown-svg'

  return (
    <svg
      width={width}
      height={height}
      viewBox="0 0 40 24"
      fill="none"
      className={cls}
      aria-hidden="true"
      focusable="false"
      data-brand-emblem="chief-crown"
    >
      <defs>
        <linearGradient id={bodyGradId} x1="6" y1="3" x2="34" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--brand-core)" />
          <stop offset="68%" stopColor="var(--brand-core)" />
          <stop offset="100%" stopColor="var(--illust-leaf)" />
        </linearGradient>
      </defs>
      {/* Die-cut surface halo separates the crown cleanly from avatar hair and card surfaces */}
      <g
        stroke="var(--surface-raised)"
        strokeWidth="3.2"
        strokeLinejoin="round"
        strokeLinecap="round"
        data-part="crown-halo"
      >
        <path d={CHIEF_CROWN_PATH} fill="var(--surface-raised)" />
        <circle cx="20" cy="4.2" r="2.0" fill="var(--surface-raised)" />
        <circle cx="5.2" cy="8.4" r="1.55" fill="var(--surface-raised)" />
        <circle cx="34.8" cy="8.4" r="1.55" fill="var(--surface-raised)" />
      </g>
      {/* Sculpted sovereign crown body */}
      <path
        d={CHIEF_CROWN_PATH}
        fill={`url(#${bodyGradId})`}
        stroke="var(--brand-core)"
        strokeWidth="0.9"
        strokeLinejoin="round"
        data-part="crown-body"
      />
      {/* Subtle upper ridge catchlight */}
      <path
        d="M 14.6 12.2 C 16.6 11.2, 18.2 8.7, 19.7 6.0"
        stroke="var(--brand-planet-spec)"
        strokeOpacity="0.48"
        strokeWidth="0.95"
        strokeLinecap="round"
        data-part="crown-specular"
      />
      {/* WishRun 4-point polar command star at the crown's heart */}
      <path
        d="M 20 8.9 L 20.8 10.95 L 22.8 11.75 L 20.8 12.55 L 20 14.6 L 19.2 12.55 L 17.2 11.75 L 19.2 10.95 Z"
        fill="var(--illust-cream)"
        data-part="crown-star"
      />
      {/* Flanking constellation nodes along the diadem */}
      <circle cx="12.2" cy="14.7" r="0.85" fill="var(--illust-cream)" fillOpacity="0.82" data-part="crown-node-left" />
      <circle cx="27.8" cy="14.7" r="0.85" fill="var(--illust-cream)" fillOpacity="0.82" data-part="crown-node-right" />
      {/* Curved orbital horizon band echoing the Orbital Saturn ring */}
      <path
        d="M 9.8 17.5 Q 20 13.8 30.2 17.5"
        stroke="var(--illust-cream)"
        strokeOpacity="0.88"
        strokeWidth="1.2"
        strokeLinecap="round"
        data-part="crown-orbit-band"
      />
      {/* Three celestial peak beacon orbs (central hub + twin collaborator satellites) */}
      <g data-part="crown-beacons">
        <circle cx="20" cy="4.2" r="2.0" fill="var(--brand-core)" />
        <circle cx="19.45" cy="3.7" r="0.68" fill="var(--illust-cream)" fillOpacity="0.92" />
        <circle cx="5.2" cy="8.4" r="1.55" fill="var(--brand-core)" />
        <circle cx="34.8" cy="8.4" r="1.55" fill="var(--brand-core)" />
      </g>
    </svg>
  )
}
