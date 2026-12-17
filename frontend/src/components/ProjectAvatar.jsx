import React, { useState } from 'react'
import { Folder } from 'lucide-react'
import { projectAvatarModel } from '../lib/project-avatar.js'

// #57 / #170 Project avatar: rounded block; renders a custom raster image when configured,
// falling back to project.accent + the first letter of displayName || name (or a folder glyph) when unset or on load error.
// Logic lives in lib/project-avatar.js so it can be unit-tested without a JSX toolchain.
export default function ProjectAvatar({
  project,
  size = 'sm',
  className = '',
  previewSrc = '',
  decorative = true,
  testId = undefined,
}) {
  const m = projectAvatarModel(project, size, { previewSrc })
  const [failedSrc, setFailedSrc] = useState('')
  const showImage = Boolean(m.imageUrl) && failedSrc !== m.imageUrl
  return (
    <span
      className={`ic-project-avatar ${showImage ? 'is-image' : ''} ${className}`.trim()}
      style={{
        '--pa-size': `${m.size}px`,
        background: showImage ? 'var(--surface-row)' : m.background,
        color: m.color,
      }}
      data-tone={m.tone}
      data-size={m.size}
      data-avatar-kind={showImage ? 'image' : 'color'}
      data-testid={testId}
      aria-hidden={decorative ? 'true' : undefined}
    >
      {showImage ? (
        <img
          className="ic-project-avatar-img"
          src={m.imageUrl}
          alt={decorative ? '' : m.label}
          draggable={false}
          onError={() => setFailedSrc(m.imageUrl)}
        />
      ) : m.initial
        ? <span className="ic-project-avatar-glyph">{m.initial}</span>
        : <Folder size={Math.round(m.size * 0.6)} strokeWidth={1.8} />}
    </span>
  )
}
