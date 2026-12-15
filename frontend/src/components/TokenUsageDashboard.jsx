import { usageWeekday, usageBucketLabel } from '../lib/usage-labels.js'
import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useMemo, useState } from 'react'
import { BarChart3 } from 'lucide-react'
import { formatModelDisplayName, formatTokens } from '../lib/api.js'
import { formatHarnessLabel } from '../lib/agent-avatar.js'
import {
  TOKEN_DIMENSIONS,
  TOKEN_RANGES,
  buildDonutSegments,
  buildNiceAxisTicks,
  formatCompactTokens,
  formatPercent,
  heatLevel,
  usageBreakdown,
} from '../lib/quota-view.js'
import { AgentAvatar } from './AgentAvatar.jsx'

const SERIES_META = Object.freeze([
  { key: 'cacheReadTokens', get label() { return translate('usage.cacheRead') }, cls: 'is-cache-read' },
  { key: 'inputTokens', get label() { return translate('usage.input') }, cls: 'is-input' },
  { key: 'outputTokens', get label() { return translate('usage.output') }, cls: 'is-output' },
  { key: 'cacheWriteTokens', get label() { return translate('usage.cacheWrite') }, cls: 'is-cache-write' },
])

const SVG_W = 560
const SVG_H = 212
const PAD = { top: 14, right: 12, bottom: 28, left: 46 }
const PLOT_W = SVG_W - PAD.left - PAD.right
const PLOT_H = SVG_H - PAD.top - PAD.bottom
const DONUT_RADIUS = 54
const DONUT_SIZE = 144
const DONUT_CENTER = DONUT_SIZE / 2
const HEAT_HOURS = Array.from({ length: 24 }, (_, i) => i)
const HEAT_TICK_HOURS = new Set([0, 6, 12, 18, 23])

function shouldShowXLabel(index, total, range) {
  if (total <= 8) return true
  if (range === 'today') return index % 4 === 0 || index === total - 1
  const step = Math.max(2, Math.ceil(total / 6))
  return index === 0 || index === total - 1 || index % step === 0
}

export default function TokenUsageDashboard({
  usage,
  range = '7d',
  loading = false,
  onChangeRange,
  agents = [],
  projects = [],
  harnesses = [],
}) {
  const [dimension, setDimension] = useState('model')
  const [hiddenSeries, setHiddenSeries] = useState(() => ({}))
  const [hoverBarIdx, setHoverBarIdx] = useState(-1)
  const [hoverSliceKey, setHoverSliceKey] = useState('')
  const [hoverHeat, setHoverHeat] = useState(null)

  const agentById = useMemo(() => {
    const map = new Map()
    for (const a of agents || []) if (a?.id) map.set(a.id, a)
    return map
  }, [agents])

  const projectById = useMemo(() => {
    const map = new Map()
    for (const p of projects || []) if (p?.id) map.set(p.id, p)
    return map
  }, [projects])

  const activeSeries = useMemo(
    () => SERIES_META.filter(s => !hiddenSeries[s.key]),
    [hiddenSeries],
  )

  const series = useMemo(
    () => (Array.isArray(usage?.series) ? usage.series.map(b => ({ ...b, label: usageBucketLabel(b.label) })) : []),
    [localeTag(), usage?.series],
  )

  const barScale = useMemo(() => {
    let peak = 0
    for (const b of series) {
      let sum = 0
      for (const s of activeSeries) sum += Math.max(0, Number(b?.[s.key] || 0))
      if (sum > peak) peak = sum
    }
    return buildNiceAxisTicks(peak, 4)
  }, [series, activeSeries])

  const dimRows = useMemo(() => {
    const sourceMap = dimension === 'model'
      ? usage?.byModel
      : dimension === 'agent'
        ? usage?.byAgent
        : dimension === 'project'
          ? usage?.byProject
          : dimension === 'provider'
            ? usage?.byProvider
            : usage?.byHarness
    return usageBreakdown(sourceMap, Infinity).map(([rawKey, value]) => {
      if (dimension === 'model') {
        const clean = formatModelDisplayName(rawKey) || rawKey
        return { key: rawKey, label: clean, title: rawKey, value }
      }
      if (dimension === 'agent') {
        const ag = agentById.get(rawKey)
        const label = rawKey === 'unassigned' ? translate('sidebar.unassigned') : (ag?.name || rawKey)
        return { key: rawKey, label, title: ag ? `${ag.name} (${ag.id})` : rawKey, value, agent: ag || null }
      }
      if (dimension === 'project') {
        const proj = projectById.get(rawKey)
        const label = rawKey === 'unassigned' ? translate('board.noProject') : (proj?.displayName || proj?.name || rawKey)
        return { key: rawKey, label, title: label, value }
      }
      if (dimension === 'harness') {
        const label = rawKey === 'unknown' ? translate('usage.unlabeled') : formatHarnessLabel(rawKey, harnesses)
        return { key: rawKey, label, title: rawKey, value }
      }
      const label = rawKey === 'unknown' ? translate('usage.unlabeled') : rawKey
      return { key: rawKey, label, title: rawKey, value }
    })
  }, [localeTag(), usage, dimension, agentById, projectById, harnesses])

  const donut = useMemo(
    () => buildDonutSegments(dimRows, { maxSlices: 5, radius: DONUT_RADIUS }),
    [localeTag(), dimRows],
  )

  const activeSlice = useMemo(
    () => donut.segments.find(s => s.key === hoverSliceKey) || null,
    [donut.segments, hoverSliceKey],
  )

  const hoveredBar = hoverBarIdx >= 0 && hoverBarIdx < series.length ? series[hoverBarIdx] : null
  const inputOutTotal = (Number(usage?.inputTokens || 0) + Number(usage?.outputTokens || 0)) || 0
  const inputPct = inputOutTotal > 0 ? Math.round((Number(usage?.inputTokens || 0) / inputOutTotal) * 100) : 0
  const outputPct = inputOutTotal > 0 ? 100 - inputPct : 0
  const cacheHitRate = Number(usage?.cacheHitRate || 0)
  const heatmap = Array.isArray(usage?.heatmap) ? usage.heatmap : []
  const heatmapMax = Number(usage?.heatmapMax || 0)
  const hasAnyHistory = Number(usage?.allTimeCount ?? usage?.count ?? 0) > 0
  const hasRangeData = Number(usage?.count || 0) > 0

  const toggleSeries = key => {
    setHiddenSeries(prev => {
      const next = { ...prev, [key]: !prev[key] }
      const remaining = SERIES_META.filter(s => !next[s.key]).length
      if (remaining === 0) return prev
      return next
    })
  }

  const slotW = series.length > 0 ? PLOT_W / series.length : PLOT_W
  const barW = Math.max(4, Math.min(30, slotW * 0.62))

  return (
    <div className="ic-card ic-usage-card" data-testid="quota-usage-card">
      <div className="ic-usage-head">
        <div className="ic-usage-head-left">
          <div className="ic-card-title">
            <BarChart3 size={16} aria-hidden="true" />
            <span>{translate('usage.tokenUsage')}</span>
          </div>
          <span className="ic-badge ic-mono" data-testid="quota-usage-total">
            {formatTokens(usage?.totalTokens)} · {translate('usage.callCount', { count: usage?.count ?? 0 })}
          </span>
        </div>
        <div className="ic-tab-group ic-usage-range-tabs" role="tablist" aria-label={translate('usage.timeRange')}>
          {TOKEN_RANGES.map(item => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={range === item.id}
              className={`ic-tab-btn ${range === item.id ? 'active' : ''}`}
              disabled={loading}
              onClick={() => {
                setHoverBarIdx(-1)
                setHoverSliceKey('')
                onChangeRange?.(item.id)
              }}
              data-testid={`token-range-${item.id}`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {!hasAnyHistory ? (
        <div className="ic-usage-empty">
          <BarChart3 size={22} aria-hidden="true" />
          <div>{translate('usage.noLocalUsageYetStartA')}</div>
        </div>
      ) : (
        <div className={`ic-usage-body ${loading ? 'is-loading' : ''}`}>
          {!hasRangeData && (
            <div className="ic-usage-range-empty" role="status">
              <span>{translate('usage.noCallsInThisPeriod')} {usage?.allTimeCount} {translate('usage.recentCalls')}</span>
              <button
                type="button"
                className="ic-btn sm ghost"
                disabled={loading}
                onClick={() => {
                  setHoverBarIdx(-1)
                  setHoverSliceKey('')
                  onChangeRange?.('all')
                }}
              >
                {translate('usage.viewAllRecords')}
              </button>
            </div>
          )}

          {/* 4-Card KPI Strip */}
          <div className="ic-usage-kpi-grid" data-testid="token-kpi-grid">
            <div className="ic-usage-kpi">
              <span className="ic-usage-kpi-label">{translate('usage.totalTokens')}</span>
              <strong className="ic-usage-kpi-value ic-mono" title={Number(usage?.totalTokens || 0).toLocaleString()}>
                {formatCompactTokens(usage?.totalTokens)}
              </strong>
              <span className="ic-usage-kpi-sub ic-mono">
                {translate('usage.avgPerCall')} {formatCompactTokens(usage?.avgPerRun)}
              </span>
            </div>

            <div className="ic-usage-kpi">
              <span className="ic-usage-kpi-label">{translate('usage.inputOutput')}</span>
              <strong className="ic-usage-kpi-value ic-mono">
                {formatCompactTokens(usage?.inputTokens)}
                <span className="ic-usage-kpi-sep">/</span>
                {formatCompactTokens(usage?.outputTokens)}
              </strong>
              <div className="ic-usage-io-bar" aria-hidden="true">
                <span className="ic-usage-io-in" style={{ width: `${inputPct}%` }} />
                <span className="ic-usage-io-out" style={{ width: `${outputPct}%` }} />
              </div>
              <span className="ic-usage-kpi-sub ic-mono">
                {translate('usage.in')} {inputPct}{translate('usage.out')} {outputPct}%
              </span>
            </div>

            <div className="ic-usage-kpi">
              <span className="ic-usage-kpi-label">{translate('usage.cacheHitRate')}</span>
              <strong className="ic-usage-kpi-value ic-mono">{formatPercent(cacheHitRate)}</strong>
              <span className="ic-usage-kpi-sub ic-mono">
                {translate('usage.read')} {formatCompactTokens(usage?.cacheReadTokens)} {translate('usage.write')} {formatCompactTokens(usage?.cacheWriteTokens)}
              </span>
            </div>

            <div className="ic-usage-kpi">
              <span className="ic-usage-kpi-label">{translate('usage.calls')}</span>
              <strong className="ic-usage-kpi-value ic-mono">{Number(usage?.count || 0).toLocaleString()}</strong>
              <span className="ic-usage-kpi-sub ic-mono">
                {usage?.peakBucket
                  ? translate('usage.peak', { label: usageBucketLabel(usage.peakBucket.label), second: formatCompactTokens(usage.peakBucket.totalTokens) })
                  : translate('usage.peak2')}
              </span>
            </div>
          </div>

          {/* Trend Stacked Bar + KPI Donut */}
          <div className="ic-usage-charts-grid">
            <section className="ic-usage-panel" aria-label={translate('usage.usageTrend')}>
              <div className="ic-usage-panel-head">
                <span className="ic-usage-panel-title">
                  {range === 'today' ? translate('usage.hourlyTodayBeijing') : translate('usage.usageTrend')}
                </span>
                <div className="ic-usage-legend" role="group" aria-label={translate('usage.toggleSeries')}>
                  {SERIES_META.map(s => {
                    const off = Boolean(hiddenSeries[s.key])
                    return (
                      <button
                        key={s.key}
                        type="button"
                        className={`ic-usage-legend-btn ${off ? 'is-off' : ''}`}
                        aria-pressed={!off}
                        onClick={() => toggleSeries(s.key)}
                      >
                        <span className={`ic-usage-dot ${s.cls}`} aria-hidden="true" />
                        <span>{s.label}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              <div
                className="ic-usage-trend-wrap"
                data-testid="token-trend-chart"
                onMouseLeave={() => setHoverBarIdx(-1)}
              >
                <svg
                  className="ic-usage-svg"
                  viewBox={`0 0 ${SVG_W} ${SVG_H}`}
                  role="img"
                  aria-label={translate('usage.stackedTokenUsageChart')}
                >
                  {barScale.ticks.map(tick => {
                    const y = PAD.top + PLOT_H - (tick / barScale.max) * PLOT_H
                    return (
                      <g key={tick}>
                        <line
                          x1={PAD.left}
                          x2={SVG_W - PAD.right}
                          y1={y}
                          y2={y}
                          className={tick === 0 ? 'ic-chart-axis' : 'ic-chart-grid'}
                        />
                        <text x={PAD.left - 8} y={y + 3.5} textAnchor="end" className="ic-chart-tick">
                          {formatCompactTokens(tick)}
                        </text>
                      </g>
                    )
                  })}

                  {series.map((b, idx) => {
                    const cx = PAD.left + slotW * idx + slotW / 2
                    const x = cx - barW / 2
                    const active = hoverBarIdx === idx
                    let accH = 0
                    const visibleTotal = activeSeries.reduce((sum, s) => sum + Math.max(0, Number(b?.[s.key] || 0)), 0)
                    return (
                      <g
                        key={b.key}
                        data-bar-idx={idx}
                        data-total={visibleTotal}
                        className={`ic-chart-bar-col ${active ? 'is-hover' : ''}`}
                        tabIndex={0}
                        aria-label={translate('usage.calls2', { label: b.label, second: formatTokens(b.totalTokens), count: b.count })}
                        onMouseEnter={() => setHoverBarIdx(idx)}
                        onFocus={() => setHoverBarIdx(idx)}
                        onBlur={() => setHoverBarIdx(cur => (cur === idx ? -1 : cur))}
                      >
                        <rect
                          x={PAD.left + slotW * idx}
                          y={PAD.top}
                          width={slotW}
                          height={PLOT_H}
                          className="ic-chart-hit"
                        />
                        {activeSeries.map(s => {
                          const val = Math.max(0, Number(b?.[s.key] || 0))
                          if (val <= 0) return null
                          const remainingH = Math.max(0, PLOT_H - accH)
                          if (remainingH <= 0) return null
                          const rawH = (val / barScale.max) * PLOT_H
                          const drawH = Math.min(remainingH, Math.max(1.5, rawH))
                          const y = PAD.top + PLOT_H - accH - drawH
                          accH += drawH
                          return (
                            <rect
                              key={s.key}
                              x={x}
                              y={y}
                              width={barW}
                              height={drawH}
                              rx={1.5}
                              className={`ic-chart-seg ${s.cls}`}
                            />
                          )
                        })}
                        {shouldShowXLabel(idx, series.length, range) && (
                          <text x={cx} y={SVG_H - 7} textAnchor="middle" className="ic-chart-tick">
                            {range === 'today' ? b.label.slice(0, 2) : b.label}
                          </text>
                        )}
                      </g>
                    )
                  })}
                </svg>

                {hoveredBar && (() => {
                  const anchorPct = ((PAD.left + slotW * (hoverBarIdx + 0.5)) / SVG_W) * 100
                  const placeLeft = anchorPct > 55
                  const tipStyle = placeLeft
                    ? { right: `calc(${Math.max(2, 100 - anchorPct).toFixed(2)}% + 10px)` }
                    : { left: `calc(${Math.max(8, anchorPct).toFixed(2)}% + 10px)` }
                  return (
                    <div
                      className="ic-usage-tooltip"
                      style={tipStyle}
                      role="status"
                      data-testid="token-trend-tooltip"
                    >
                      <div className="ic-usage-tooltip-head">
                        <span className="ic-mono">{hoveredBar.label}</span>
                        <span className="ic-mono">{translate('usage.callCount', { count: hoveredBar.count })}</span>
                      </div>
                      <div className="ic-usage-tooltip-total ic-mono">
                        {translate('usage.total')} {formatTokens(hoveredBar.totalTokens)}
                      </div>
                      {SERIES_META.map(s => (
                        <div key={s.key} className="ic-usage-tooltip-row">
                          <span className="ic-usage-tooltip-key">
                            <span className={`ic-usage-dot ${s.cls}`} aria-hidden="true" />
                            {s.label}
                          </span>
                          <span className="ic-mono">{formatCompactTokens(hoveredBar[s.key])}</span>
                        </div>
                      ))}
                    </div>
                  )
                })()}
              </div>
            </section>

            <section className="ic-usage-panel" aria-label={translate('usage.usageBreakdown')} data-testid="token-donut-chart">
              <div className="ic-usage-panel-head">
                <span className="ic-usage-panel-title">{translate('usage.breakdown')}</span>
                <div className="ic-usage-dim-tabs" role="tablist" aria-label={translate('usage.groupBy')}>
                  {TOKEN_DIMENSIONS.map(d => (
                    <button
                      key={d.id}
                      type="button"
                      role="tab"
                      aria-selected={dimension === d.id}
                      className={`ic-usage-dim-btn ${dimension === d.id ? 'is-active' : ''}`}
                      onClick={() => {
                        setDimension(d.id)
                        setHoverSliceKey('')
                      }}
                      data-testid={`token-dim-${d.id}`}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
              </div>

              {donut.segments.length === 0 ? (
                <div className="ic-usage-panel-empty">{translate('usage.noUsageForThisGroup')}</div>
              ) : (
                <div className="ic-usage-donut-layout">
                  <div className="ic-usage-donut-box" onMouseLeave={() => setHoverSliceKey('')}>
                    <svg
                      width={DONUT_SIZE}
                      height={DONUT_SIZE}
                      viewBox={`0 0 ${DONUT_SIZE} ${DONUT_SIZE}`}
                      className="ic-usage-donut-svg"
                      role="img"
                      aria-label={translate('usage.tokenUsageDonutChart')}
                    >
                      <circle
                        cx={DONUT_CENTER}
                        cy={DONUT_CENTER}
                        r={DONUT_RADIUS}
                        className="ic-donut-track"
                      />
                      {donut.segments.map(seg => {
                        const isFocused = hoverSliceKey === seg.key
                        const isDimmed = Boolean(hoverSliceKey) && !isFocused
                        return (
                          <circle
                            key={seg.key}
                            cx={DONUT_CENTER}
                            cy={DONUT_CENTER}
                            r={DONUT_RADIUS}
                            strokeDasharray={seg.dashArray}
                            strokeDashoffset={seg.dashOffset}
                            transform={`rotate(-90 ${DONUT_CENTER} ${DONUT_CENTER})`}
                            className={`ic-donut-slice is-tone-${seg.tone} ${isFocused ? 'is-hover' : ''} ${isDimmed ? 'is-dim' : ''}`}
                            onMouseEnter={() => setHoverSliceKey(seg.key)}
                          />
                        )
                      })}
                    </svg>
                    <div className="ic-usage-donut-center">
                      <strong className="ic-mono">
                        {activeSlice ? formatPercent(activeSlice.share) : formatCompactTokens(donut.total)}
                      </strong>
                      <span title={activeSlice ? activeSlice.title : ''}>
                        {activeSlice ? activeSlice.label : translate('usage.items', { count: dimRows.length })}
                      </span>
                    </div>
                  </div>

                  <div className="ic-usage-rank-list" onMouseLeave={() => setHoverSliceKey('')}>
                    {donut.segments.map(seg => {
                      const isFocused = hoverSliceKey === seg.key
                      return (
                        <div
                          key={seg.key}
                          className={`ic-usage-rank-row ${isFocused ? 'is-hover' : ''}`}
                          onMouseEnter={() => setHoverSliceKey(seg.key)}
                          title={translate('usage.tokens', { title: seg.title || seg.label, second: Number(seg.value).toLocaleString(), third: formatPercent(seg.share) })}
                        >
                          <div className="ic-usage-rank-top">
                            <span className="ic-usage-rank-name">
                              <span className={`ic-usage-dot is-tone-${seg.tone}`} aria-hidden="true" />
                              {dimension === 'agent' && seg.agent && (
                                <AgentAvatar agent={seg.agent} size={18} />
                              )}
                              <span className="ic-usage-rank-label">{seg.label}</span>
                            </span>
                            <span className="ic-usage-rank-val ic-mono">
                              {formatCompactTokens(seg.value)}
                              <span className="ic-usage-rank-pct">{formatPercent(seg.share)}</span>
                            </span>
                          </div>
                          <div className="ic-usage-rank-track" aria-hidden="true">
                            <span
                              className={`ic-usage-rank-fill is-tone-${seg.tone}`}
                              style={{ width: `${Math.max(2, seg.share * 100)}%` }}
                            />
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
            </section>
          </div>

          {/* 7-Day × 24-Hour Activity Heatmap */}
          {heatmap.length > 0 && (
            <section className="ic-usage-panel ic-usage-heat-panel" aria-label={translate('usage.activityOverTheLast7Days')} data-testid="token-heatmap">
              <div className="ic-usage-panel-head">
                <span className="ic-usage-panel-title">{translate('usage.weekBeijing')}</span>
                <span className="ic-usage-heat-readout ic-mono">
                  {hoverHeat
                    ? `${hoverHeat.label} (${usageWeekday(hoverHeat.weekday)}) ${String(hoverHeat.hour).padStart(2, '0')}:00 · ${formatTokens(hoverHeat.value)}`
                    : translate('usage.hoverToSeeHourlyUsage')}
                </span>
              </div>
              <div className="ic-usage-heat-scroll">
                <div className="ic-usage-heat-grid" onMouseLeave={() => setHoverHeat(null)}>
                  <div className="ic-usage-heat-axis">
                    <span />
                    {HEAT_HOURS.map(h => (
                      <span key={h} className="ic-mono">
                        {HEAT_TICK_HOURS.has(h) ? String(h).padStart(2, '0') : ''}
                      </span>
                    ))}
                  </div>
                  {heatmap.map(day => (
                    <div key={day.key} className="ic-usage-heat-row">
                      <span className="ic-usage-heat-day ic-mono" title={translate('usage.total2', { key: day.key, second: formatTokens(day.total) })}>
                        {usageWeekday(day.weekday)} {day.label}
                      </span>
                      {day.hours.map((val, hour) => {
                        const lv = heatLevel(val, heatmapMax)
                        const cellLabel = `${usageWeekday(day.weekday)} ${day.label} ${String(hour).padStart(2, '0')}:00 · ${formatTokens(val)}`
                        return (
                          <button
                            key={hour}
                            type="button"
                            className={`ic-usage-heat-cell lv-${lv}`}
                            aria-label={cellLabel}
                            title={cellLabel}
                            onMouseEnter={() => setHoverHeat({ label: day.label, weekday: day.weekday, hour, value: val })}
                            onFocus={() => setHoverHeat({ label: day.label, weekday: day.weekday, hour, value: val })}
                            onBlur={() => setHoverHeat(cur => (cur && cur.label === day.label && cur.hour === hour ? null : cur))}
                          />
                        )
                      })}
                    </div>
                  ))}
                </div>
              </div>
              <div className="ic-usage-heat-scale" aria-hidden="true">
                <span>{translate('usage.less')}</span>
                {[0, 1, 2, 3, 4].map(lv => (
                  <span key={lv} className={`ic-usage-heat-swatch lv-${lv}`} />
                ))}
                <span>{translate('usage.more')}</span>
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  )
}
