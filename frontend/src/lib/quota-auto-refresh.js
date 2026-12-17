// Membership and configuration come from the list. Refresh responses only advance probe data.
export function mergeQuotaRows(rows, { providers = [], probes = [] }) {
  const incoming = new Map(providers.map(row => [row.id, row]))
  const byId = new Map(probes.map(probe => [probe.id, probe]))
  return rows.map(row => {
    const other = incoming.get(row.id)
    const probe = byId.get(row.id)
    const at = row.status?.checkedAt || row.lastCheckedAt || 0
    const storedAt = other?.status?.checkedAt || other?.lastCheckedAt || 0
    if (probe?.checkedAt > at && probe.checkedAt >= storedAt) {
      return { ...row, status: probe, lastCheckedAt: probe.checkedAt }
    }
    if (other?.status && storedAt > at) {
      return { ...row, status: other.status, lastCheckedAt: storedAt }
    }
    return row
  })
}

// One lock per workbench. Cleanup invalidates this generation but cannot release its pending RPC.
export function createQuotaAutoRefresh({ intervalMin, lock, refresh, onSuccess, onError,
  page = document, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const generation = ++lock.generation
  if (!Number.isInteger(intervalMin) || intervalMin < 5 || intervalMin > 30) return
  let timer = null
  let disposed = false
  const current = () => !disposed && generation === lock.generation
  const visible = () => page.visibilityState === 'visible'
  function schedule() {
    if (timer !== null) clearTimer(timer)
    timer = null
    if (current() && visible()) timer = setTimer(tick, intervalMin * 60000)
  }
  async function tick() {
    timer = null
    if (!current() || !visible()) return
    schedule()
    if (lock.busy) return
    lock.busy = true
    try {
      const result = await refresh()
      if (current()) onSuccess(result)
    } catch (error) {
      if (current()) onError(error)
    } finally {
      lock.busy = false
    }
  }
  page.addEventListener('visibilitychange', schedule)
  schedule()
  return () => {
    disposed = true
    page.removeEventListener('visibilitychange', schedule)
    if (timer !== null) clearTimer(timer)
  }
}
