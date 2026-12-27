// #472 Shared by the render tests and the screenshot script: a phone's quota page with pauses on record, settings with a
// long project name, and a board whose toolbar has a four-digit count to carry. All of it is fictional.
import { openCoreDb } from '../../src/core/db.mjs'
import { seedFonts } from './k460-font-scale.mjs'

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR
const LONG_REASON = 'Internal error: API Error: Request rejected (429) · upstream gateway: rate_limit_exceeded for organization org-demo-0000000000000000000000000000 on tokens per 5h window, retry after 2026-12-18T00:30:00Z'

/** Data for the whole run. `paused: true` also leaves two agents in a quota pause. */
export function seedMobile(dataDir, { paused = false } = {}) {
  seedFonts(dataDir)
  const db = openCoreDb({ dataDir })
  try {
    const now = Date.now()
    db.updateSettings({ quotaAutoRefreshMin: 0, quotaAutoResume: false })
    for (let i = 0; i < 104; i++) db.createTodo({ id: 'td-old-' + i, projectId: 'atlas', topicId: 'tp-atlas', phase: 'done', title: '星区校对 ' + (i + 1), kind: 'code', agentId: 'agent-builder' })
    db.createProject({ id: 'survey', name: 'deep-sky-survey', displayName: '深空巡天观测与数据归档平台', githubRepo: 'example/deep-sky-survey', repoPath: '/srv/demo/deep-sky-survey', defaultBranch: 'main', autoDispatch: false })
    db.createProject({ id: 'notes', name: 'Observatory field notes', displayName: 'Observatory field notes', mode: 'workspace', githubRepo: 'example/field-notes', repoPath: '/srv/demo/field-notes', autoDispatch: false })
    const row = (id, provider, label, windows, rest = {}) => db.saveQuotaProvider({ id, provider, label, enabled: true, lastCheckedAt: now, status: { status: 'ok', plan: '订阅', windows, checkedAt: now, ...rest } })
    db.db.exec('DELETE FROM quota_providers')
    row('q-kimi', 'kimi', 'Kimi 订阅', [{ name: '5h', remainingPct: 98 }, { name: '周', remainingPct: 64 }])
    row('q-deepseek', 'deepseek', 'DeepSeek 余额', [], { plan: '可用', balance: '¥20.83', balanceDetail: '¥20.83' })
    row('q-codex', 'codex', 'Codex 订阅', [{ name: '5h', remainingPct: 41 }])
    row('q-grok', 'grok', 'Grok 订阅', [{ id: 'grok-7d', name: '7 天窗口', windowMinutes: 10080, remainingPct: 82 }])
    for (let i = 0; i < 60; i++) {
      db.recordUsage({ topicId: 'tp-atlas', projectId: 'atlas', agentId: 'agent-builder', harness: 'demo', model: 'demo-large', inputTokens: 9_000 * (i % 7 + 1), outputTokens: 1_200 * (i % 5 + 1), cacheReadTokens: 30_000, recordedAt: now - i * 2.7 * HOUR })
    }
    db.setKv('maintenance.daily', {
      at: now - 5 * HOUR,
      retention: { cutoff: now - 30 * DAY, documentsDeleted: 12, documentsBytesFreed: 1_482_000, documentsSkipped: 9, documentsSkippedReasons: { meta_unreadable: 0, pinned: 2, manual_note: 1, active_todo: 3, active_topic: 2, referenced: 1 } },
    })
    const past = [
      ['agent-builder', 9 * DAY, 2 * HOUR, 'chief', LONG_REASON],
      ['agent-reviewer', 6 * DAY, 5 * HOUR, 'auto_probe', '额度耗尽：5 小时窗口剩余 0%，等待窗口重置'],
      ['agent-builder', 3 * DAY, 40 * MIN, 'user', 'quota exceeded'],
    ]
    for (const [agentId, ago, lasted, by, reason] of past) {
      db.openQuotaPause({ agentId, reason, configCount: 2, pausedAt: now - ago, untilMs: now - ago + 5 * HOUR })
      db.closeQuotaPause(agentId, { by, at: now - ago + lasted, note: '额度探测确认窗口已经重置' })
    }
    if (paused) pauseAgents(db, now)
  } finally {
    db.close()
  }
}

function pauseAgents(db, now) {
  for (const [id, minutes] of [['agent-builder', 25], ['agent-reviewer', 70]]) {
    const agent = db.getAgent(id)
    const modelConfigs = ['a', 'b'].map(key => ({ id: `${id}-${key}`, label: key.toUpperCase(), harness: 'hermes-acp', model: 'demo-' + key }))
    db.saveAgent({ ...agent, modelConfigs })
    for (const cfg of modelConfigs) db.recordConfigCooldown({ agentId: id, configId: cfg.id, category: 'quota_spent', reason: LONG_REASON, failedAt: now - minutes * MIN })
    db.openQuotaPause({ agentId: id, reason: LONG_REASON, configCount: 2, pausedAt: now - minutes * MIN, untilMs: now + (300 - minutes) * MIN })
  }
}
