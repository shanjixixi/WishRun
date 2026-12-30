import React, { useLayoutEffect, useRef, useState } from 'react'
import { t as translate } from '../lib/i18n/index.js'
import { INSET, keyLevel, levelAt, levelPosition, pointerPosition } from '../lib/effort-slider.js'
import { mountEffortDrawing } from '../lib/effort-drawing.js'

export function UnlistedEffort({ effort, onReset, disabled = false }) {
  return (
    <div className="ic-hint">
      {translate('agents.unlistedEffort', { effort })}
      <button type="button" className="ic-btn ghost sm" disabled={disabled} onClick={onReset}>
        {translate('agents.resetEffort')}
      </button>
    </div>
  )
}

// Crossfade a fixed soft shadow and sharp glyphs. Only opacity changes, staggered left to right.
function LevelName({ text }) {
  const [pair, setPair] = useState([null, text])
  if (pair[1] !== text) setPair([pair[1], text])
  return (
    <span className="ic-effort-name" aria-hidden="true" title={text}>
      {pair.map((name, layer) => name && (
        <span key={name} className={layer ? 'is-current' : 'is-old'}>
          {pair[0] ? Array.from(name).map((letter, i) => (
            <span key={i} data-letter={letter} style={{ '--lag': `${32 * i / name.length}ms` }}>{letter}</span>
          )) : name}
        </span>
      ))}
    </span>
  )
}

export default function EffortSlider({ id, testId, label, options, value, onChange, onRefresh, onCommit, disabled = false }) {
  // Forms update locally on every step. The composer changes a live topic, so it only
  // commits on release (or a key press), keeping the preview until the reply arrives.
  const [preview, setPreview] = useState(null)
  const last = options.length - 1
  const index = Math.max(0, options.findIndex(option => option.value === (preview ?? value)))
  const text = options[index].optionText
  const track = useRef(null)
  const drawing = useRef(null)
  const drag = useRef(null)
  const current = useRef(index)
  const levels = JSON.stringify(options.map(option => option.value))

  useLayoutEffect(() => {
    setPreview(null)
    current.current = index
    if (!last) return
    drawing.current = mountEffortDrawing(track.current, levelPosition(index, last))
    return () => {
      drawing.current.dispose()
      drawing.current = null
      drag.current = null
    }
  }, [levels])

  function cancelPreview() {
    drag.current = null
    setPreview(null)
    const saved = Math.max(0, options.findIndex(option => option.value === value))
    drawing.current?.move(levelPosition(saved, last), false)
  }

  useLayoutEffect(() => {
    if (onCommit && drag.current) cancelPreview()
  }, [value, disabled])

  // A parent reset or catalog update must never launch a user burst.
  useLayoutEffect(() => {
    if (current.current === index) return
    current.current = index
    drawing.current?.move(levelPosition(index, last), false)
  }, [index, last])

  function choose(next, position = levelPosition(next, last)) {
    drawing.current?.move(next === last ? 1 : position)
    if (current.current === next) return
    current.current = next
    if (onCommit) setPreview(options[next].value)
    else onChange(options[next].value)
  }

  async function commit() {
    if (!onCommit) return
    const next = options[current.current].value
    try {
      if (next !== value) await onCommit(next)
    } finally {
      setPreview(null)
    }
  }

  function follow(event) {
    if (event.pointerId !== drag.current?.id) return
    const { left, width } = drag.current
    const position = pointerPosition(event.clientX - left, width)
    choose(levelAt(position, last), position)
  }

  function release(event, cancelled = false) {
    if (event.pointerId !== drag.current?.id) return
    if (onCommit && (cancelled || disabled)) return cancelPreview()
    drag.current = null
    choose(current.current)
    void commit()
  }

  return (
    <>
      <div className="ic-label-row">
        <label className="ic-label" id={`${id}-label`} htmlFor={id} onClick={() => track.current.focus()}>{label}</label>
        {last > 0 && <LevelName text={text} />}
      </div>
      <div
        ref={track}
        className="ic-effort-slider"
        id={id}
        data-testid={testId}
        data-value={options[index].value}
        role="slider"
        tabIndex={0}
        aria-labelledby={`${id}-label`}
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={index}
        aria-valuetext={text}
        aria-disabled={disabled || !last}
        onFocus={onRefresh}
        onKeyDown={event => {
          const next = keyLevel(event.key, current.current, last)
          if (next === null) return
          event.preventDefault()
          if (!last || disabled || drag.current || next === current.current) return
          choose(next)
          void commit()
        }}
        onPointerDown={event => {
          onRefresh?.()
          if (!last || disabled || drag.current || event.button !== 0) return
          const el = event.currentTarget
          el.setPointerCapture(event.pointerId)
          const { left, width } = el.querySelector('canvas').getBoundingClientRect()
          drag.current = { id: event.pointerId, left, width }
          follow(event)
        }}
        onPointerMove={follow}
        onPointerUp={event => { follow(event); release(event) }}
        onPointerCancel={event => release(event, true)}
        onLostPointerCapture={event => release(event, true)}
      >
        {last > 0 ? (
          <>
            <span className="ic-effort-rail" aria-hidden="true" style={{ marginInline: INSET, '--progress': levelPosition(index, last) }}>
              {options.map((option, i) => (
                <span key={option.value} data-level={option.value} title={option.optionText} className={i <= index ? 'is-passed' : ''} />
              ))}
            </span>
            <canvas aria-hidden="true" />
          </>
        ) : <span className="ic-effort-single" data-level={options[index].value} title={text}>{text}</span>}
      </div>
    </>
  )
}
