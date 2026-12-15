import React from 'react'
import { Folder } from 'lucide-react'
import { projectAvatarModel } from '../lib/project-avatar.js'

// #57 Project avatar: rounded block, background = project.accent, the first letter of displayName || name.
// Text colour is --avatar-ink or --avatar-paper, whichever contrasts better with the accent in both themes;
// no / invalid accent falls back to --accent-block + --text-on-accent; an empty name draws a folder glyph.
// Logic lives in lib/project-avatar.js so it can be unit-tested without a JSX toolchain.
export default function ProjectAvatar({ project, size = 'sm', className = '' }) {
  const m = projectAvatarModel(project, size)
  return (
    <span
      className={`ic-project-avatar ${className}`.trim()}
      style={{ '--pa-size': `${m.size}px`, background: m.background, color: m.color }}
      data-tone={m.tone}
      data-size={m.size}
      aria-hidden="true"
    >
      {m.initial
        ? <span className="ic-project-avatar-glyph">{m.initial}</span>
        : <Folder size={Math.round(m.size * 0.6)} strokeWidth={1.8} />}
    </span>
  )
}
