const DOTS = { completed: 'completed', in_progress: 'current', pending: 'pending' }

/**
 * #467 The worker's own plan (write_todos) as a row of dots for a building card; null when there is nothing to draw.
 * `done` / `total` are always the real counts. `current` is the step in progress. With none in progress, `next` is the
 * first step still waiting, so a card never claims work nobody is doing. Plans longer than `maxDots` are drawn in
 * `maxDots` groups of neighbouring steps: a group is filled only once every step in it is done.
 */
export function buildPlanTrack(agentTodos, { maxDots = 12 } = {}) {
  const items = (Array.isArray(agentTodos) ? agentTodos : [])
    .filter(item => typeof item?.content === 'string' && item.content.trim() && Object.hasOwn(DOTS, item.status))
  const total = items.length
  if (!total) return null
  const compact = total > maxDots
  const size = compact ? total / maxDots : 1
  const dots = Array.from({ length: compact ? maxDots : total }, (_, i) => {
    const group = items.slice(Math.floor(i * size), Math.floor((i + 1) * size))
    if (group.some(item => item.status === 'in_progress')) return DOTS.in_progress
    return group.every(item => item.status === 'completed') ? DOTS.completed : DOTS.pending
  })
  const current = items.find(item => item.status === 'in_progress') || null
  return {
    done: items.filter(item => item.status === 'completed').length,
    total,
    current,
    next: current ? null : items.find(item => item.status === 'pending') || null,
    dots,
    compact,
  }
}
