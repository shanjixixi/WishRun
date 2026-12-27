import { usageWeekday, usageBucketLabel } from '../lib/usage-labels.js'
import { localeTag, t as translate } from '../lib/i18n/index.js'
import React, { useCallback, useLayoutEffect, useMemo, useState } from 'react'
import { BarChart3 } from 'lucide-react'
import { formatModelDisplayName, formatShanghaiTime } from '../lib/api.js'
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
import { NoUsageIllustration } from './BrandIllustrations.jsx'

const TREND_METRICS = Object.freeze([
  { key: 'totalTokens', get label() { return translate('usage.metricTotal') }, cls: 'is-total', isCount: false },
  { key: 'inputTokens', get label() { return translate('usage.input') }, cls: 'is-input', isCount: false },
  { key: 'outputTokens', get label() { return translate('usage.output') }, cls: 'is-output', isCount: false },
  { key: 'count', get label() { return translate('usage.metricCalls') }, cls: 'is-calls', isCount: true },
])

// Proportions of the trend chart. It is drawn at the width of its card, not scaled to it, so the labels keep their size.
const CHART_W = 560
const CHART_H = 212
const CHART_MIN_H = 150
const PAD = { top: 14, right: 12, bottom: 28, left: 46 }
const TICK_CHAR_W = 7.3 // one character of .ic-chart-tick
const DONUT_RADIUS = 54
const DONUT_SIZE = 144
const DONUT_CENTER = DONUT_SIZE / 2
const HEAT_HOURS = Array.from({ length: 24 }, (_, i) => i)
const HEAT_TICK_HOURS = new Set([0, 6, 12, 18, 23])

const barLabel = (bar, range) => range === 'today' ? bar.label.slice(0, 2) : bar.label

/** Which bars are named: about six, the last one always, and never two whose names would touch. */
function shouldShowXLabel(index, total, range, slotW, labelW) {
  const sparse = total <= 8 ? 1 : range === 'today' ? 4 : Math.max(2, Math.ceil(total / 6))
  if (index === total - 1) return true
  return index % Math.max(sparse, Math.ceil(labelW / slotW)) === 0 && (total - 1 - index) * slotW >= labelW
}

/** [ref, width] of the element the ref is on. */
function useWidth(initial) {
  const [node, ref] = useState(null)
  const [width, setWidth] = useState(initial)
  useLayoutEffect(() => {
    if (!node || typeof ResizeObserver !== 'function') return undefined
    const ro = new ResizeObserver(([entry]) => { if (entry.contentRect.width) setWidth(entry.contentRect.width) })
    ro.observe(node)
    return () => ro.disconnect()
  }, [node])
  return [ref, width]
}

function formatAxisTick(value, isCount) {
  if (!isCount) return formatCompactTokens(value)
  const n = Math.max(0, Math.round(Number(value) || 0))
  return n >= 1_000 ? formatCompactTokens(n) : String(n)
}

export default function TokenUsageDashboard({
  usage,
  range = '7d',
  loading = false,
  onChangeRange,
  agents = [],
  projects = [],
  harnesses = [],
  phone = false,
}) {
  const [dimension, setDimension] = useState('model')
  const [trendMetric, setTrendMetric] = useState('totalTokens')
  const [hoverBarIdx, setHoverBarIdx] = useState(-1)
  const [hoverSliceKey, setHoverSliceKey] = useState('')
  const [hoverHeat, setHoverHeat] = useState(null)
  const [heatMore, setHeatMore] = useState(false) // more hours past the right edge
  const syncHeat = ({ currentTarget: el }) => setHeatMore(el.scrollLeft + el.clientWidth < el.scrollWidth - 2)
  const heatRef = useCallback(el => {
    const watch = new ResizeObserver(() => syncHeat({ currentTarget: el }))
    watch.observe(el)
    return () => watch.disconnect()
  }, [])
  const [chartRef, chartW] = useWidth(CHART_W)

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

  const activeMetric = useMemo(
    () => TREND_METRICS.find(m => m.key === trendMetric) || TREND_METRICS[0],
    [trendMetric],
  )

  const series = useMemo(
    () => (Array.isArray(usage?.series) ? usage.series.map(b => ({ ...b, label: usageBucketLabel(b.label) })) : []),
    [localeTag(), usage?.series],
  )

  const barScale = useMemo(() => {
    let peak = 0
    for (const b of series) {
      const val = Math.max(0, Number(b?.[activeMetric.key] || 0))
      if (val > peak) peak = val
    }
    return buildNiceAxisTicks(peak, 4)
  }, [series, activeMetric])

  const dimRows = useMemo(() => {
    const detailMap = usage?.breakdown?.[dimension]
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
      const detail = detailMap && Object.hasOwn(detailMap, rawKey) ? detailMap[rawKey] : null
      const count = Number(detail?.count || 0)
      if (dimension === 'model') {
        const clean = rawKey === 'default' ? translate('usage.unlabeled') : (formatModelDisplayName(rawKey) || rawKey)
        return { key: rawKey, label: clean, title: rawKey === 'default' ? clean : rawKey, value, count }
      }
      if (dimension === 'agent') {
        const ag = agentById.get(rawKey)
        const label = rawKey === 'unassigned' ? translate('sidebar.unassigned') : (ag?.name || rawKey)
        return { key: rawKey, label, title: ag ? `${ag.name} (${ag.id})` : rawKey, value, count, agent: ag || null }
      }
      if (dimension === 'project') {
        const proj = projectById.get(rawKey)
        const label = rawKey === 'unassigned' ? translate('board.noProject') : (proj?.displayName || proj?.name || rawKey)
        return { key: rawKey, label, title: label, value, count }
      }
      if (dimension === 'harness') {
        const label = rawKey === 'unknown' ? translate('usage.unlabeled') : formatHarnessLabel(rawKey, harnesses)
        return { key: rawKey, label, title: rawKey, value, count }
      }
      const label = rawKey === 'unknown' ? translate('usage.unlabeled') : rawKey
      return { key: rawKey, label, title: rawKey, value, count }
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
  const totalTokens = Number(usage?.totalTokens || 0)
  const inputTokens = Number(usage?.inputTokens || 0)
  const outputTokens = Number(usage?.outputTokens || 0)
  const cacheReadTokens = Number(usage?.cacheReadTokens || 0)
  const cacheWriteTokens = Number(usage?.cacheWriteTokens || 0)
  const ioExactSum = Boolean(usage?.ioExactSum)
  const inputPct = ioExactSum && totalTokens > 0 ? Math.round((inputTokens / totalTokens) * 100) : 0
  const outputPct = ioExactSum && totalTokens > 0 ? 100 - inputPct : 0
  const hasObservedCache = cacheReadTokens > 0 || cacheWriteTokens > 0
  const heatmap = Array.isArray(usage?.heatmap) ? usage.heatmap : []
  const heatmapMax = Number(usage?.heatmapMax || 0)
  const hasAnyHistory = Number(usage?.allTimeCount ?? usage?.count ?? 0) > 0
  const hasRangeData = Number(usage?.count || 0) > 0
  const latestRecordedAt = Number((hasRangeData ? usage?.latestRecordedAt : 0) || usage?.allTimeLatestRecordedAt || 0)
  const estimatedCount = Number(usage?.estimatedCount || 0)
  const unreportedCount = Number(usage?.unreportedCount || 0)
  const allTimeUnreportedCount = Number(usage?.allTimeUnreportedCount || 0)
  const displayedUnreported = hasAnyHistory ? unreportedCount : allTimeUnreportedCount
  const sessionCount = Number(usage?.sessionCount || 0)
  const activeDays = Number(usage?.activeDays || 0)
  const activeHours = Number(usage?.activeHours || 0)
  const modelCount = Object.keys(usage?.byModel || {}).length

  const callsSubParts = []
  if (sessionCount > 0) callsSubParts.push(translate('usage.sessionsCount', { count: sessionCount }))
  if (range === 'today' && activeHours > 0) {
    callsSubParts.push(translate('usage.activeHoursCount', { count: activeHours }))
  } else if (activeDays > 0) {
    callsSubParts.push(translate('usage.activeDaysCount', { count: activeDays }))
  }
  if (callsSubParts.length === 0 && modelCount > 0) {
    callsSubParts.push(translate('usage.modelsCount', { count: modelCount }))
  }

  let ioSubText = ''
  if (ioExactSum) {
    ioSubText = `${translate('usage.in')} ${inputPct}${translate('usage.out')} ${outputPct}%`
  } else if (cacheReadTokens > 0 && cacheWriteTokens > 0) {
    ioSubText = translate('usage.cacheReadWrite', {
      read: formatCompactTokens(cacheReadTokens),
      write: formatCompactTokens(cacheWriteTokens),
    })
  } else if (cacheReadTokens > 0) {
    ioSubText = translate('usage.cacheReadOnly', { read: formatCompactTokens(cacheReadTokens) })
  } else if (cacheWriteTokens > 0) {
    ioSubText = translate('usage.cacheWriteOnly', { write: formatCompactTokens(cacheWriteTokens) })
  } else if (totalTokens > 0) {
    ioSubText = translate('usage.outputShareOfTotal', { pct: formatPercent(outputTokens / totalTokens) })
  }

  const chartH = Math.round(Math.max(CHART_MIN_H, chartW * CHART_H / CHART_W))
  const plotW = chartW - PAD.left - PAD.right
  const plotH = chartH - PAD.top - PAD.bottom
  const slotW = series.length > 0 ? plotW / series.length : plotW
  const labelW = Math.max(0, ...series.map(bar => barLabel(bar, range).length)) * TICK_CHAR_W + 6
  const barW = Math.max(4, Math.min(30, slotW * 0.62))

  return (
    <div className="ic-card ic-usage-card" data-testid="quota-usage-card">
      <div className="ic-usage-head">
        <div className="ic-usage-head-left">
          <div className="ic-card-title">
            <BarChart3 size={16} aria-hidden="true" />
            <span>{translate('usage.tokenUsage')}</span>
          </div>
          <span
            className="ic-badge ic-mono"
            data-testid="quota-usage-total"
            title={hasRangeData ? totalTokens.toLocaleString() : undefined}
          >
            {hasRangeData
              ? `${formatCompactTokens(totalTokens)} · ${translate('usage.callCount', { count: usage?.count ?? 0 })}`
              : hasAnyHistory
                ? translate('usage.noRangeCallsBadge')
                : translate('usage.noRecordsBadge')}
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

      {((hasAnyHistory && (latestRecordedAt > 0 || estimatedCount > 0)) || displayedUnreported > 0) && (
        <div className="ic-usage-meta-row ic-mono">
          {hasAnyHistory && latestRecordedAt > 0 && (
            <span data-testid="token-usage-updated">
              {translate('usage.lastUpdated', { time: formatShanghaiTime(latestRecordedAt) })}
            </span>
          )}
          {displayedUnreported > 0 && (
            <span data-testid="token-usage-unreported">
              {translate('usage.unreportedExcluded', { count: displayedUnreported.toLocaleString() })}
            </span>
          )}
          {hasAnyHistory && estimatedCount > 0 && (
            <span className="ic-usage-meta-note">
              {translate('usage.estimatedCalls', { count: estimatedCount })}
            </span>
          )}
        </div>
      )}

      {!hasAnyHistory ? (
        <div className="ic-usage-empty ic-empty-state" data-testid="token-usage-empty">
          <NoUsageIllustration size={64} />
          <div className="ic-dashed-desc">{translate('usage.noLocalUsageYetStartA')}</div>
        </div>
      ) : (
        <div className={`ic-usage-body ${loading ? 'is-loading' : ''}`}>
          {!hasRangeData ? (
            <div className="ic-usage-range-empty" role="status" data-testid="token-usage-range-empty">
              <span>
                {translate('usage.rangeEmptySummary', {
                  count: Number(usage?.allTimeCount || 0).toLocaleString(),
                  tokens: formatCompactTokens(usage?.allTimeTotalTokens),
                })}
              </span>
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
          ) : (
            <>
              {/* 4-Card Verifiable KPI Strip */}
              <div className="ic-usage-kpi-grid" data-testid="token-kpi-grid">
                <div className="ic-usage-kpi" data-testid="token-kpi-total">
                  <span className="ic-usage-kpi-label">{translate('usage.totalTokens')}</span>
                  <strong className="ic-usage-kpi-value ic-mono" title={totalTokens.toLocaleString()}>
                    {formatCompactTokens(totalTokens)}
                  </strong>
                  <span className="ic-usage-kpi-sub ic-mono" title={Number(usage?.avgPerRun || 0).toLocaleString()}>
                    {translate('usage.avgPerCall')} {formatCompactTokens(usage?.avgPerRun)}
                  </span>
                </div>

                <div className="ic-usage-kpi" data-testid="token-kpi-io">
                  <span className="ic-usage-kpi-label">{translate('usage.inputOutput')}</span>
                  <strong
                    className="ic-usage-kpi-value ic-mono"
                    title={translate('usage.ioDetailTitle', {
                      input: inputTokens.toLocaleString(),
                      output: outputTokens.toLocaleString(),
                    })}
                  >
                    {formatCompactTokens(inputTokens)}
                    <span className="ic-usage-kpi-sep">/</span>
                    {formatCompactTokens(outputTokens)}
                  </strong>
                  {ioExactSum && (
                    <div className="ic-usage-io-bar" aria-hidden="true">
                      <span className="ic-usage-io-in" style={{ width: `${inputPct}%` }} />
                      <span className="ic-usage-io-out" style={{ width: `${outputPct}%` }} />
                    </div>
                  )}
                  {ioSubText && (
                    <span
                      className="ic-usage-kpi-sub ic-mono"
                      title={hasObservedCache
                        ? `${cacheReadTokens.toLocaleString()} / ${cacheWriteTokens.toLocaleString()}`
                        : undefined}
                    >
                      {ioSubText}
                    </span>
                  )}
                </div>

                <div className="ic-usage-kpi" data-testid="token-kpi-calls">
                  <span className="ic-usage-kpi-label">{translate('usage.calls')}</span>
                  <strong className="ic-usage-kpi-value ic-mono">{Number(usage?.count || 0).toLocaleString()}</strong>
                  {callsSubParts.length > 0 && (
                    <span className="ic-usage-kpi-sub ic-mono">{callsSubParts.join(' · ')}</span>
                  )}
                </div>

                <div className="ic-usage-kpi" data-testid="token-kpi-peak">
                  <span className="ic-usage-kpi-label">{translate('usage.peakPeriod')}</span>
                  <strong
                    className="ic-usage-kpi-value ic-mono"
                    title={usage?.peakBucket ? Number(usage.peakBucket.totalTokens).toLocaleString() : undefined}
                  >
                    {usage?.peakBucket ? formatCompactTokens(usage.peakBucket.totalTokens) : '—'}
                  </strong>
                  <span className="ic-usage-kpi-sub ic-mono">
                    {usage?.peakBucket
                      ? translate('usage.peakPeriodSub', {
                          label: usageBucketLabel(usage.peakBucket.label),
                          count: Number(usage.peakBucket.count || 0).toLocaleString(),
                        })
                      : translate('usage.noPeriodData')}
                  </span>
                </div>
              </div>

              {/* Trend Bar Chart + Breakdown Donut */}
              <div className="ic-usage-charts-grid">
                <section className="ic-usage-panel" aria-label={translate('usage.usageTrend')}>
                  <div className="ic-usage-panel-head">
                    <span className="ic-usage-panel-title">
                      {range === 'today' ? translate('usage.hourlyTodayBeijing') : translate('usage.usageTrend')}
                    </span>
                    <div className="ic-usage-dim-tabs" role="tablist" aria-label={translate('usage.trendMetricGroup')}>
                      {TREND_METRICS.map(m => (
                        <button
                          key={m.key}
                          type="button"
                          role="tab"
                          aria-selected={activeMetric.key === m.key}
                          className={`ic-usage-dim-btn ${activeMetric.key === m.key ? 'is-active' : ''}`}
                          onClick={() => {
                            setTrendMetric(m.key)
                            setHoverBarIdx(-1)
                          }}
                          data-testid={`token-trend-metric-${m.key}`}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div
                    ref={chartRef}
                    className="ic-usage-trend-wrap"
                    data-testid="token-trend-chart"
                    onMouseLeave={() => setHoverBarIdx(-1)}
                  >
                    <svg
                      className="ic-usage-svg"
                      viewBox={`0 0 ${chartW} ${chartH}`}
                      role="img"
                      aria-label={translate('usage.trendChartLabel')}
                    >
                      {barScale.ticks.map(tick => {
                        const y = PAD.top + plotH - (tick / barScale.max) * plotH
                        return (
                          <g key={tick}>
                            <line
                              x1={PAD.left}
                              x2={chartW - PAD.right}
                              y1={y}
                              y2={y}
                              className={tick === 0 ? 'ic-chart-axis' : 'ic-chart-grid'}
                            />
                            <text x={PAD.left - 8} y={y + 4} textAnchor="end" className="ic-chart-tick">
                              {formatAxisTick(tick, activeMetric.isCount)}
                            </text>
                          </g>
                        )
                      })}

                      {series.map((b, idx) => {
                        const cx = PAD.left + slotW * idx + slotW / 2
                        const x = cx - barW / 2
                        const active = hoverBarIdx === idx
                        const val = Math.max(0, Number(b?.[activeMetric.key] || 0))
                        const rawH = barScale.max > 0 ? (val / barScale.max) * plotH : 0
                        const drawH = val > 0 ? Math.min(plotH, Math.max(2, rawH)) : 0
                        const y = PAD.top + plotH - drawH
                        return (
                          <g
                            key={b.key}
                            data-bar-idx={idx}
                            data-total={val}
                            className={`ic-chart-bar-col ${active ? 'is-hover' : ''}`}
                            tabIndex={0}
                            aria-label={translate('usage.calls2', { label: b.label, second: formatCompactTokens(b.totalTokens), count: b.count })}
                            onMouseEnter={() => setHoverBarIdx(idx)}
                            onFocus={() => setHoverBarIdx(idx)}
                            onBlur={() => setHoverBarIdx(cur => (cur === idx ? -1 : cur))}
                          >
                            <rect
                              x={PAD.left + slotW * idx}
                              y={PAD.top}
                              width={slotW}
                              height={plotH}
                              className="ic-chart-hit"
                            />
                            {drawH > 0 && (
                              <rect
                                x={x}
                                y={y}
                                width={barW}
                                height={drawH}
                                rx={2}
                                className={`ic-chart-seg ${activeMetric.cls}`}
                              />
                            )}
                            {shouldShowXLabel(idx, series.length, range, slotW, labelW) && (
                              <text x={cx} y={chartH - 7} textAnchor="middle" className="ic-chart-tick">
                                {barLabel(b, range)}
                              </text>
                            )}
                          </g>
                        )
                      })}
                    </svg>

                    {hoveredBar && (() => {
                      const anchorPct = ((PAD.left + slotW * (hoverBarIdx + 0.5)) / chartW) * 100
                      const placeLeft = anchorPct > 55
                      const tipStyle = placeLeft
                        ? { right: `calc(${Math.max(2, 100 - anchorPct).toFixed(2)}% + 10px)` }
                        : { left: `calc(${Math.max(8, anchorPct).toFixed(2)}% + 10px)` }
                      const bucketCr = Math.max(0, Number(hoveredBar.cacheReadTokens || 0))
                      const bucketCw = Math.max(0, Number(hoveredBar.cacheWriteTokens || 0))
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
                            {translate('usage.total')} {formatCompactTokens(hoveredBar.totalTokens)}
                          </div>
                          <div className="ic-usage-tooltip-row">
                            <span className="ic-usage-tooltip-key">
                              <span className="ic-usage-dot is-input" aria-hidden="true" />
                              {translate('usage.input')}
                            </span>
                            <span className="ic-mono">{formatCompactTokens(hoveredBar.inputTokens)}</span>
                          </div>
                          <div className="ic-usage-tooltip-row">
                            <span className="ic-usage-tooltip-key">
                              <span className="ic-usage-dot is-output" aria-hidden="true" />
                              {translate('usage.output')}
                            </span>
                            <span className="ic-mono">{formatCompactTokens(hoveredBar.outputTokens)}</span>
                          </div>
                          {bucketCr > 0 && (
                            <div className="ic-usage-tooltip-row">
                              <span className="ic-usage-tooltip-key">
                                <span className="ic-usage-dot is-cache-read" aria-hidden="true" />
                                {translate('usage.cacheRead')}
                              </span>
                              <span className="ic-mono">{formatCompactTokens(bucketCr)}</span>
                            </div>
                          )}
                          {bucketCw > 0 && (
                            <div className="ic-usage-tooltip-row">
                              <span className="ic-usage-tooltip-key">
                                <span className="ic-usage-dot is-cache-write" aria-hidden="true" />
                                {translate('usage.cacheWrite')}
                              </span>
                              <span className="ic-mono">{formatCompactTokens(bucketCw)}</span>
                            </div>
                          )}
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
                          const segCount = Number(seg.count || 0)
                          const rowTitle = segCount > 0
                            ? translate('usage.rankRowTitle', {
                                title: seg.title || seg.label,
                                tokens: Number(seg.value).toLocaleString(),
                                share: formatPercent(seg.share),
                                count: segCount.toLocaleString(),
                              })
                            : translate('usage.tokens', {
                                title: seg.title || seg.label,
                                second: Number(seg.value).toLocaleString(),
                                third: formatPercent(seg.share),
                              })
                          return (
                            <div
                              key={seg.key}
                              className={`ic-usage-rank-row ${isFocused ? 'is-hover' : ''}`}
                              onMouseEnter={() => setHoverSliceKey(seg.key)}
                              title={rowTitle}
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
                                  {segCount > 0 && (
                                    <span className="ic-usage-rank-calls">
                                      {translate('usage.rankCalls', { count: segCount })}
                                    </span>
                                  )}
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
            </>
          )}

          {/* 7-Day × 24-Hour Activity Heatmap (rendered only when real activity exists) */}
          {heatmap.length > 0 && heatmapMax > 0 && (
            <section className="ic-usage-panel ic-usage-heat-panel" aria-label={translate('usage.activityOverTheLast7Days')} data-testid="token-heatmap">
              <div className="ic-usage-panel-head">
                <span className="ic-usage-panel-title">{translate('usage.weekBeijing')}</span>
                <span className="ic-usage-heat-readout ic-mono">
                  {hoverHeat
                    ? `${hoverHeat.label} (${usageWeekday(hoverHeat.weekday)}) ${String(hoverHeat.hour).padStart(2, '0')}:00 · ${formatCompactTokens(hoverHeat.value)}`
                    : translate(phone ? 'usage.tapToSeeHourlyUsage' : 'usage.hoverToSeeHourlyUsage')}
                </span>
              </div>
              <div ref={heatRef} className={`ic-usage-heat-scroll${heatMore ? ' has-more' : ''}`} onScroll={syncHeat}>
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
                      <span className="ic-usage-heat-day ic-mono" title={translate('usage.total2', { key: day.key, second: formatCompactTokens(day.total) })}>
                        {usageWeekday(day.weekday)} {day.label}
                      </span>
                      {day.hours.map((val, hour) => {
                        const lv = heatLevel(val, heatmapMax)
                        const cellLabel = `${usageWeekday(day.weekday)} ${day.label} ${String(hour).padStart(2, '0')}:00 · ${formatCompactTokens(val)}`
                        return (
                          <button
                            key={hour}
                            type="button"
                            className={`ic-usage-heat-cell lv-${lv}`}
                            aria-label={cellLabel}
                            title={cellLabel}
                            onClick={() => setHoverHeat({ label: day.label, weekday: day.weekday, hour, value: val })}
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
