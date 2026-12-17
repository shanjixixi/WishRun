// Unified diff body for the task drawer: old / new line-number columns, a separate +/- sign column, the raw git
// header folded away and an optional long-line wrap. Line numbers and signs are not selectable, so copying a
// selection copies code only.
import React, { useMemo } from 'react'
import { t as translate } from '../lib/i18n/index.js'
import { parseDiffLines } from '../lib/diff-view.js'

export default function DiffLines({ hunk, wrap = true }) {
  const { meta, rows, maxLineNo } = useMemo(() => parseDiffLines(hunk), [hunk])
  const digits = Math.max(2, String(maxLineNo || 0).length)
  return (
    <div
      className={`ic-diff-body${wrap ? ' is-wrap' : ''}`}
      style={{ '--ic-diff-ln-ch': digits }}
      data-testid="diff-body"
      data-wrap={wrap ? '1' : '0'}
    >
      {meta.length > 0 && (
        <details className="ic-diff-meta" data-testid="diff-git-header">
          <summary>{translate('diffView.gitHeader', { count: meta.length })}</summary>
          <pre>{meta.join('\n')}</pre>
        </details>
      )}
      <div className="ic-diff-pre ic-diff-rows">
        {rows.map((row, i) => (
          <div key={i} className={`ic-diff-row ${row.kind}`}>
            <span className="ic-diff-ln" aria-hidden="true">{row.oldNo ?? ''}</span>
            <span className="ic-diff-ln" aria-hidden="true">{row.newNo ?? ''}</span>
            <span className="ic-diff-sign" aria-hidden="true">{row.sign}</span>
            <span className="ic-diff-code">{row.text || ' '}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
