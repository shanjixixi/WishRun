#!/usr/bin/env node
// Read-only migration CLI: copies projects, agents (+ modelConfigs), memories, topics,
// topic_messages, todos (with budget clamping), documents, quota_providers, settings,
// todo_counters, active todo_watches, and config_cooldowns from the legacy plugin database into
// infinite-code.sqlite via idempotent upserts. Zero third-party dependencies.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import {
  DEFAULT_DATA_DIR,
  STUDIO_PLUGINS_ROOT,
  canonicalPath,
  isInsideStudioPlugins,
} from '../src/config.mjs'
import { DB_FILENAME, DEFAULT_BUILTIN_AGENT_IDS, DEFAULT_CHIEF_AGENT_ID, normalizeQuotaAutoRefreshMin, openCoreDb } from '../src/core/db.mjs'
import { flushAndExit } from '../src/cli/exit.mjs'
import {
  DIFF_JSON_BUDGET,
  MAX_CHARTER_CHARS,
  MAX_CLONE_ROOT_CHARS,
  MAX_DOCUMENT_CONTENT_CHARS,
  MAX_LAST_ERROR_CHARS,
  MAX_MEMORY_CONTENT_CHARS,
  MAX_MEMORY_TITLE_CHARS,
  MAX_PLAN_BYTES,
  MAX_SPEC_CHARS,
  MAX_SYSTEM_PROMPT_CHARS,
  MAX_TITLE_CHARS,
  MAX_TOPIC_MESSAGE_CHARS,
  MAX_TOPIC_TITLE_CHARS,
  MODEL_CONFIG_LIMITS,
  PROJECT_TEXT_LIMITS,
  applyDiffBudget,
  clampBrief,
  clampBuildChat,
  clampQuestion,
  clampTags,
  clampText,
  clampTimeline,
  clampUtf8,
} from '../src/core/diff-budget.mjs'
import {
  normalizeCooldownMinutes,
  normalizeModelConfigs,
  normalizeQuotaCooldownMinutes,
} from '../src/core/failover.mjs'
import { isValidPhase } from '../src/core/state-machine.mjs'

/** Legacy plugin database to read. No built-in default: pass --src or set INFINITE_CODE_LEGACY_DB. */
export const DEFAULT_SOURCE_DB = String(process.env.INFINITE_CODE_LEGACY_DB || '').trim()

export const MIGRATABLE_TABLES = Object.freeze([
  'agents',
  'settings',
  'projects',
  'memories',
  'topics',
  'topic_messages',
  'todos',
  'todo_counters',
  'todo_watches',
  'documents',
  'quota_providers',
  'config_cooldowns',
])

const MIGRATABLE_SET = new Set(MIGRATABLE_TABLES)

export const ACCENT_HEX_MAP = Object.freeze({
  blue: '#3b82f6',
  teal: '#14b8a6',
  violet: '#8b5cf6',
  amber: '#f59e0b',
  emerald: '#10b981',
  green: '#22c55e',
  rose: '#f43f5e',
  red: '#ef4444',
  orange: '#f97316',
  indigo: '#6366f1',
  cyan: '#06b6d4',
  sky: '#0ea5e9',
  pink: '#ec4899',
  purple: '#a855f7',
  slate: '#64748b',
  gray: '#6b7280',
  yellow: '#eab308',
})

const DEFAULT_ACCENT_HEX = '#3b82f6'

// #138: the target injects only these memory scopes. The legacy 'chief' scope (read by the chief alone)
// has no counterpart, so those rows become the chief agent's own memories.
const LEGACY_CHIEF_MEMORY_SCOPE = 'chief'
const TARGET_MEMORY_SCOPES = new Set(['global', 'project', 'agent'])
const MAX_REPORTED_SCOPE_CHARS = 64

const KNOWN_MESSAGE_ROLES = new Set([
  'user',
  'chief',
  'assistant',
  'system',
  'agent',
  'tool',
  'builder',
  'reviewer',
])

const MAPPED_EVIDENCE_KEYS = new Set([
  'mergedSha',
  'mergeVerifiedSha',
  'filesChanged',
  'additions',
  'deletions',
  'testCmd',
  'testRc',
  'testSummary',
  'testFailures',
  'testFailureCount',
  'reviewVerdict',
  'reviewSummary',
  'acceptance',
])

export function mapAccentToHex(raw) {
  const s = String(raw || '').trim()
  if (!s) return DEFAULT_ACCENT_HEX
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(s)) return s.toLowerCase()
  const hit = ACCENT_HEX_MAP[s.toLowerCase()]
  return hit || DEFAULT_ACCENT_HEX
}

export function mapEngineToHarness(rawEngine) {
  const originalEngine = String(rawEngine || '').trim()
  const lower = originalEngine.toLowerCase()
  const base = lower.replace(/\/(scoped|global)$/, '')
  if (!base || base === 'hermes' || base === 'hermes-acp') {
    return { harness: 'hermes-acp', fallback: false, originalEngine }
  }
  if (base === 'codex' || base === 'codex-acp') {
    return { harness: 'codex-acp', fallback: false, originalEngine }
  }
  if (base === 'claude' || base === 'claude-code' || base === 'claude-acp') {
    return { harness: 'claude-acp', fallback: false, originalEngine }
  }
  return { harness: 'hermes-acp', fallback: true, originalEngine }
}

export function inferQuotaHarness(providerType) {
  const p = String(providerType || '').trim().toLowerCase()
  if (p === 'hermes') return 'hermes-acp'
  if (p === 'codex') return 'codex-acp'
  if (p === 'claude' || p === 'claude-code') return 'claude-acp'
  return ''
}

export function mapTopicMessageKindToRole(kind) {
  const k = String(kind || '').trim().toLowerCase()
  if (k === 'human') return 'user'
  if (KNOWN_MESSAGE_ROLES.has(k)) return k
  return 'system'
}

export function sha256File(filePath) {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex')
}

function safeParseJson(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

function tableExists(db, tableName) {
  const row = db.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
  ).get(String(tableName))
  return Boolean(row)
}

function getTableColumns(db, tableName) {
  if (!tableExists(db, tableName)) return new Set()
  const rows = db.prepare(`PRAGMA table_info("${tableName}")`).all()
  return new Set(rows.map(r => r.name))
}

function countTableRows(db, tableName) {
  if (!tableExists(db, tableName)) return 0
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM "${tableName}"`).get()?.n || 0)
}

// #138: the chief the kernel will resolve once this run is written, by the rule of db.mjs
// repairLegacyChiefMemoryScope: the agent whose id (never its name) is settings.chief_agent_id, else the first
// role=chief agent in listAgents order (is_builtin DESC, created_at ASC). Built from the target as it is before
// the run (an absent target, or an empty agents table, = what openCoreDb seeds) plus the agents / settings rows
// this run writes, so a dry-run and the real run name the same chief. '' = the target ends up with no chief.
function resolveTargetChiefId({ targetDb, writesAgents, writesSettings, srcAgentsRows, migratedChiefId, pruneSeededBuiltins, now }) {
  const agents = new Map()
  const targetAgents = targetDb && tableExists(targetDb, 'agents')
    ? targetDb.prepare('SELECT * FROM agents ORDER BY rowid').all()
    : []
  for (const r of targetAgents) {
    agents.set(String(r.id), { role: String(r.role || ''), isBuiltin: Number(r.is_builtin || 0), createdAt: Number(r.created_at || 0) })
  }
  if (!agents.size) {
    for (const id of DEFAULT_BUILTIN_AGENT_IDS) {
      agents.set(id, { role: id === DEFAULT_CHIEF_AGENT_ID ? 'chief' : '', isBuiltin: 1, createdAt: 0 })
    }
  }
  const targetSettings = targetDb && tableExists(targetDb, 'settings')
    ? targetDb.prepare('SELECT * FROM settings WHERE id = 1').get()
    : null
  let settingsChief = targetSettings ? String(targetSettings.chief_agent_id || '').trim() : DEFAULT_CHIEF_AGENT_ID

  if (writesAgents) {
    const sourceIds = new Set()
    for (const row of srcAgentsRows) {
      const id = String(row.id)
      sourceIds.add(id)
      agents.set(id, {
        role: String(row.role || 'builder').trim() || 'builder',
        isBuiltin: id === migratedChiefId ? 1 : 0,
        createdAt: Number(row.created_at || now),
      })
    }
    if (pruneSeededBuiltins) {
      for (const seedId of DEFAULT_BUILTIN_AGENT_IDS) {
        if (!sourceIds.has(seedId)) agents.delete(seedId)
      }
    }
  }
  if (writesSettings) settingsChief = migratedChiefId

  if (settingsChief && agents.has(settingsChief)) return settingsChief
  const ordered = [...agents].map(([id, a], i) => ({ id, ...a, i }))
    .sort((a, b) => b.isBuiltin - a.isBuiltin || a.createdAt - b.createdAt || a.i - b.i)
  return ordered.find(a => a.role === 'chief')?.id || ''
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`
}

function valuesEqual(a, b) {
  if (a === b) return true
  if (a === null || a === undefined) return b === null || b === undefined
  return false
}

function upsertRow(db, tableName, pkCols, rowObj, targetCols, missingTargetCols, { dryRun = false } = {}) {
  const cols = []
  for (const col of Object.keys(rowObj)) {
    if (targetCols.has(col)) {
      cols.push(col)
    } else {
      missingTargetCols.add(col)
    }
  }
  const activePks = pkCols.filter(pk => targetCols.has(pk))
  if (!activePks.length) {
    throw new Error(`Target table "${tableName}" is missing primary key columns: ${pkCols.join(', ')}`)
  }
  const whereClause = activePks.map(pk => `${quoteIdent(pk)} = ?`).join(' AND ')
  const pkVals = activePks.map(pk => rowObj[pk])

  const existing = db
    ? db.prepare(`SELECT ${cols.map(quoteIdent).join(', ')} FROM ${quoteIdent(tableName)} WHERE ${whereClause}`).get(...pkVals)
    : null

  if (!existing) {
    if (!dryRun && db) {
      const colList = cols.map(quoteIdent).join(', ')
      const placeholders = cols.map(() => '?').join(', ')
      const nonPkCols = cols.filter(c => !activePks.includes(c))
      const conflictClause = nonPkCols.length
        ? `ON CONFLICT(${activePks.map(quoteIdent).join(', ')}) DO UPDATE SET ${nonPkCols.map(c => `${quoteIdent(c)} = excluded.${quoteIdent(c)}`).join(', ')}`
        : `ON CONFLICT(${activePks.map(quoteIdent).join(', ')}) DO NOTHING`
      db.prepare(`INSERT INTO ${quoteIdent(tableName)} (${colList}) VALUES (${placeholders}) ${conflictClause}`)
        .run(...cols.map(c => rowObj[c]))
    }
    return 'inserted'
  }

  let identical = true
  for (const col of cols) {
    if (!valuesEqual(existing[col], rowObj[col])) {
      identical = false
      break
    }
  }
  if (identical) return 'unchanged'

  if (!dryRun && db) {
    const nonPkCols = cols.filter(c => !activePks.includes(c))
    if (nonPkCols.length) {
      const setClause = nonPkCols.map(c => `${quoteIdent(c)} = ?`).join(', ')
      db.prepare(`UPDATE ${quoteIdent(tableName)} SET ${setClause} WHERE ${whereClause}`)
        .run(...nonPkCols.map(c => rowObj[c]), ...pkVals)
    }
  }
  return 'updated'
}

function usageText() {
  return [
    'Usage:',
    '  node scripts/migrate-from-legacy.mjs --src <legacy.sqlite> [options]',
    '',
    'Options:',
    `  --src <path>            Source legacy plugin database (default: $INFINITE_CODE_LEGACY_DB${DEFAULT_SOURCE_DB ? ` = ${DEFAULT_SOURCE_DB}` : ', unset'})`,
    `  --data-dir <dir>        Target data directory for ${DB_FILENAME} (default: ${DEFAULT_DATA_DIR})`,
    '  --dry-run               Inspect source and compute plan without writing target DB',
    '  --force                 Required when target infinite-code.sqlite already exists (idempotent upsert, never deletes DB)',
    '  --json                  Output machine-readable JSON report',
    `  --only <t1,t2,...>      Migrate subset of tables (${MIGRATABLE_TABLES.join(',')})`,
    '  --limit-todos <N>       Migrate only the N most recently updated todos (default: all)',
    '  -h, --help              Show this help message',
  ].join('\n')
}

export function parseMigrateArgs(argv) {
  const opts = {
    src: DEFAULT_SOURCE_DB,
    dataDir: process.env.INFINITE_CODE_DATA_DIR || DEFAULT_DATA_DIR,
    dryRun: false,
    force: false,
    json: false,
    only: null,
    limitTodos: null,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
      continue
    }
    if (arg === '--dry-run') { opts.dryRun = true; continue }
    if (arg === '--force') { opts.force = true; continue }
    if (arg === '--json') { opts.json = true; continue }
    if (arg === '--src' || arg === '--data-dir' || arg === '--only' || arg === '--limit-todos') {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`)
      }
      i += 1
      if (arg === '--src') opts.src = next
      else if (arg === '--data-dir') opts.dataDir = next
      else if (arg === '--only') {
        const list = next.split(',').map(s => s.trim()).filter(Boolean)
        if (!list.length) throw new Error('--only requires at least one table name')
        for (const t of list) {
          if (!MIGRATABLE_SET.has(t)) {
            throw new Error(`Unknown table in --only: "${t}". Allowed: ${MIGRATABLE_TABLES.join(', ')}`)
          }
        }
        opts.only = list
      } else if (arg === '--limit-todos') {
        const n = Number(next)
        if (!Number.isInteger(n) || n <= 0) {
          throw new Error(`--limit-todos must be a positive integer, got "${next}"`)
        }
        opts.limitTodos = n
      }
      continue
    }
    throw new Error(`Unknown argument: ${arg}`)
  }
  return opts
}

function clampConfigFields(cfg) {
  const out = { ...cfg }
  for (const [k, max] of Object.entries(MODEL_CONFIG_LIMITS)) {
    if (typeof out[k] === 'string' && out[k].length > max) {
      out[k] = clampText(out[k], max)
    }
  }
  return out
}

function normalizeReviewVerdict(raw) {
  const s = String(raw || '').trim()
  if (!s || s.toLowerCase() === 'none') return ''
  const lower = s.toLowerCase()
  if (lower === 'approved') return 'APPROVED'
  if (lower === 'changes_requested') return 'CHANGES_REQUESTED'
  return s.toUpperCase()
}

function mapTodoPlan(rawPlan) {
  const s = String(rawPlan || '').trim()
  if (!s) return null
  const parsed = safeParseJson(s, null)
  if (parsed && typeof parsed === 'object') {
    const serialized = JSON.stringify(parsed)
    if (Buffer.byteLength(serialized, 'utf8') <= MAX_PLAN_BYTES) return serialized
    return JSON.stringify({ text: clampUtf8(serialized, MAX_PLAN_BYTES - 128), truncated: true })
  }
  return JSON.stringify({ text: clampUtf8(s, MAX_PLAN_BYTES - 128) })
}

function mapTodoQuestion(rawQuestionJson, updatedAt) {
  const parsed = safeParseJson(rawQuestionJson, null)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const title = String(parsed.title || '').trim()
  const answeredText = String(parsed.answeredText || '').trim()
  const active = Boolean(parsed.active)
  if (!active && !title && !answeredText) return null
  const clamped = clampQuestion(parsed)
  if (!active && !clamped.answeredAt) {
    clamped.answeredAt = Number(updatedAt || 0) || 1
  }
  return JSON.stringify(clamped)
}

function mapTodoTimeline(rawTimelineJson) {
  const parsed = safeParseJson(rawTimelineJson, [])
  if (!Array.isArray(parsed)) return '[]'
  const normalized = parsed.map(entry => {
    if (!entry || typeof entry !== 'object') return entry
    if (entry.at === undefined && entry.time !== undefined) {
      const { time, ...rest } = entry
      return { ...rest, at: Number(time || 0) }
    }
    return entry
  })
  return JSON.stringify(clampTimeline(normalized))
}

function recordSkipped(skippedList, seenKeys, table, field, reason) {
  const key = `${table}:${field}`
  if (seenKeys.has(key)) return
  seenKeys.add(key)
  skippedList.push({ table, field, reason })
}

function recordSourceOnlyColumns(srcCols, mappedSourceCols, tableName, reasonByField, skippedList, seenKeys, tableSkippedFields) {
  for (const col of srcCols) {
    if (mappedSourceCols.has(col)) continue
    const reason = reasonByField[col] || '目标 schema 无对应列'
    tableSkippedFields.add(col)
    recordSkipped(skippedList, seenKeys, tableName, col, reason)
  }
}

export function migrateFromLegacy(rawOptions = {}) {
  const opts = {
    src: rawOptions.src || DEFAULT_SOURCE_DB,
    dataDir: rawOptions.dataDir || process.env.INFINITE_CODE_DATA_DIR || DEFAULT_DATA_DIR,
    dryRun: Boolean(rawOptions.dryRun),
    force: Boolean(rawOptions.force),
    only: rawOptions.only ? [...rawOptions.only] : null,
    limitTodos: rawOptions.limitTodos ?? null,
    studioPluginsRoot: rawOptions.studioPluginsRoot || STUDIO_PLUGINS_ROOT,
  }

  if (!String(opts.src || '').trim()) {
    throw new Error('Source database not specified: pass --src <path> or set INFINITE_CODE_LEGACY_DB')
  }
  const srcPath = resolve(String(opts.src))
  const dataDir = resolve(String(opts.dataDir))
  const targetPath = join(dataDir, DB_FILENAME)

  if (!existsSync(srcPath)) {
    throw new Error(`Source database not found: ${srcPath}`)
  }

  // Guard: never write inside Studio plugins directory or overwrite source DB
  if (!opts.dryRun && isInsideStudioPlugins(dataDir, opts.studioPluginsRoot)) {
    throw new Error(`Refusing to write inside read-only Studio plugins directory: ${dataDir}`)
  }
  if (!opts.dryRun && canonicalPath(targetPath) === canonicalPath(srcPath)) {
    throw new Error(`Target database resolves to source database: ${targetPath}`)
  }

  const targetExistedBefore = existsSync(targetPath)
  if (!opts.dryRun && targetExistedBefore && !opts.force) {
    throw new Error(
      `Target database already exists: ${targetPath}. Re-run with --force to apply idempotent upsert (existing DB will NOT be deleted) or use --dry-run to preview.`,
    )
  }

  const selectedTables = opts.only
    ? MIGRATABLE_TABLES.filter(t => opts.only.includes(t))
    : [...MIGRATABLE_TABLES]
  const selectedSet = new Set(selectedTables)

  const sourceSha256Before = sha256File(srcPath)
  const sourceBytes = statSync(srcPath).size

  const srcDb = new DatabaseSync(srcPath, { readOnly: true })
  let targetCore = null
  let dryTargetDb = null

  const skipped = []
  const skippedSeen = new Set()
  const engineFallbacks = []
  // #138: how memory scopes were normalised (legacy 'chief' -> the chief the target resolves after this run,
  // see resolveTargetChiefId) and which values stayed unrecognised. chiefDeferred = chief rows kept as 'chief'
  // because the target has no chief; the kernel's open-time repair moves them once one exists.
  const memoryScopes = { chiefAgentId: '', sourceChiefId: '', chiefMappedToAgent: 0, chiefDeferred: 0, unknown: [] }
  const warnings = []
  const quotaSecretsSummary = []
  const tableStats = {}
  const budgetMetrics = {
    diffsBytesBefore: 0,
    diffsBytesAfter: 0,
    buildChatBytesBefore: 0,
    buildChatBytesAfter: 0,
    timelineBytesBefore: 0,
    timelineBytesAfter: 0,
  }
  const sourceRowCountsBefore = {}
  const sourceRowCountsAfter = {}

  const initStat = (name, sourceCount = 0) => {
    tableStats[name] = {
      table: name,
      source: sourceCount,
      target: 0,
      inserted: 0,
      updated: 0,
      unchanged: 0,
      skippedRows: 0,
      skippedRowReasons: {},
      skippedFields: [],
    }
    return tableStats[name]
  }
  const addSkippedRow = (stat, reason) => {
    stat.skippedRows += 1
    stat.skippedRowReasons[reason] = (stat.skippedRowReasons[reason] || 0) + 1
  }

  try {
    for (const t of MIGRATABLE_TABLES) {
      sourceRowCountsBefore[t] = countTableRows(srcDb, t)
    }

    // Resolve target DB connection
    let writeDb = null
    if (!opts.dryRun) {
      targetCore = openCoreDb({ dataDir, defaultHarness: 'hermes-acp' })
      writeDb = targetCore.db
    } else if (targetExistedBefore) {
      dryTargetDb = new DatabaseSync(targetPath, { readOnly: true })
      writeDb = dryTargetDb
    }

    // Determine target columns for every table (when dry-run with no target DB yet, use canonical infinite-code schema columns)
    const CANONICAL_TARGET_COLS = {
      settings: new Set(['id', 'chief_agent_id', 'max_concurrent_builds', 'default_harness', 'default_clone_root', 'charter', 'memory_enabled', 'onboarding_completed', 'retention_days', 'updated_at']),
      projects: new Set(['id', 'name', 'display_name', 'accent', 'description', 'repo_path', 'github_repo', 'remote_url', 'default_branch', 'test_command', 'owner_agent_id', 'reviewer_agent_id', 'auto_dispatch', 'auto_answer_routine', 'auto_merge_after_review', 'created_at', 'updated_at']),
      agents: new Set(['id', 'name', 'role', 'role_label', 'avatar', 'description', 'harness', 'auth_mode', 'profile', 'provider', 'model', 'effort', 'sandbox', 'approval_policy', 'base_url', 'custom_model', 'system_prompt', 'model_configs_json', 'auto_fallback', 'model_cooldown_minutes', 'quota_cooldown_minutes', 'is_builtin', 'created_at', 'updated_at']),
      memories: new Set(['id', 'scope', 'scope_id', 'category', 'title', 'content', 'status', 'source_todo_id', 'source_topic_id', 'author_agent_id', 'review_note', 'created_at', 'updated_at']),
      topics: new Set(['id', 'title', 'project_id', 'chief_agent_id', 'session_id', 'active_config_id', 'autopilot', 'brief_json', 'waiting_json', 'running', 'active_run_id', 'last_message_at', 'archived', 'created_at', 'updated_at']),
      topic_messages: new Set(['seq', 'id', 'topic_id', 'role', 'content', 'meta_json', 'run_id', 'created_at']),
      todos: new Set(['id', 'project_id', 'number', 'title', 'spec', 'kind', 'phase', 'topic_id', 'agent_id', 'reviewer_agent_id', 'active_config_id', 'session_id', 'review_session_id', 'worktree_path', 'branch_name', 'base_branch', 'base_sha', 'review_sha', 'merge_commit_sha', 'plan_json', 'acceptance_json', 'question_json', 'diffs_json', 'diff_stat_json', 'test_gate_json', 'review_json', 'timeline_json', 'build_chat_json', 'tags_json', 'last_error', 'rework_count', 'failed_count', 'archived', 'created_at', 'updated_at']),
      todo_counters: new Set(['project_id', 'next_number']),
      todo_watches: new Set(['todo_id', 'topic_id', 'reason', 'created_at', 'updated_at']),
      documents: new Set(['id', 'project_id', 'topic_id', 'todo_id', 'title', 'kind', 'content', 'meta_json', 'created_at', 'updated_at']),
      quota_providers: new Set(['id', 'provider', 'label', 'harness', 'auth_mode', 'credential_path', 'api_key', 'base_url', 'enabled', 'status_json', 'last_checked_at', 'created_at', 'updated_at']),
      config_cooldowns: new Set(['agent_id', 'config_id', 'category', 'reason', 'failed_at', 'updated_at']),
    }
    const targetColsFor = t => (writeDb ? getTableColumns(writeDb, t) : CANONICAL_TARGET_COLS[t])

    // Pre-read helper maps from source DB
    const srcSettingsRows = tableExists(srcDb, 'settings') ? srcDb.prepare('SELECT * FROM settings').all() : []
    const srcSettingsRow = srcSettingsRows[0] || null
    const srcAgentsRows = tableExists(srcDb, 'agents') ? srcDb.prepare('SELECT * FROM agents ORDER BY created_at ASC, id ASC').all() : []
    const srcProjectsRows = tableExists(srcDb, 'projects') ? srcDb.prepare('SELECT * FROM projects ORDER BY created_at ASC, id ASC').all() : []

    // Determine migrated chief_agent_id
    const sourceChiefFromSettings = String(srcSettingsRow?.chief_agent_id || '').trim()
    const sourceChiefByRole = srcAgentsRows.find(a => a.role === 'chief')?.id || ''
    const migratedChiefId = sourceChiefFromSettings || sourceChiefByRole || 'agent-chief'
    const hasMigratedChief = Boolean(sourceChiefFromSettings || sourceChiefByRole)
    // Shared by the prune below and resolveTargetChiefId, so the prediction matches what the agents step does.
    const pruneSeededBuiltins = !targetExistedBefore && srcAgentsRows.length > 0 && hasMigratedChief

    const projectBranchById = new Map()
    for (const p of srcProjectsRows) {
      projectBranchById.set(String(p.id), String(p.default_branch || 'main').trim() || 'main')
    }

    // Topic last_message_at map from source topic_messages
    const topicLastMsgMap = new Map()
    if (tableExists(srcDb, 'topic_messages')) {
      for (const r of srcDb.prepare('SELECT topic_id, MAX(created_at) AS last_at FROM topic_messages GROUP BY topic_id').all()) {
        topicLastMsgMap.set(String(r.topic_id), Number(r.last_at || 0))
      }
    }

    const now = Date.now()
    // #138 Read before any write: the dry-run and the real run both start from the untouched target.
    memoryScopes.sourceChiefId = migratedChiefId
    memoryScopes.chiefAgentId = resolveTargetChiefId({
      targetDb: writeDb,
      writesAgents: selectedSet.has('agents'),
      writesSettings: selectedSet.has('settings') && Boolean(srcSettingsRow),
      srcAgentsRows,
      migratedChiefId,
      pruneSeededBuiltins,
      now,
    })
    const inTx = !opts.dryRun && Boolean(writeDb)
    if (inTx) writeDb.exec('BEGIN')

    try {
      // 1. AGENTS
      if (selectedSet.has('agents')) {
        const srcCols = getTableColumns(srcDb, 'agents')
        const targetCols = targetColsFor('agents')
        const stat = initStat('agents', srcAgentsRows.length)
        const tableSkipped = new Set()
        const missingTargetCols = new Set()
        let skippedDataUrlAvatars = 0
        let sawConfigMode = false
        let sawConfigApiMode = false

        const sourceAgentIds = new Set(srcAgentsRows.map(r => String(r.id)))

        for (const row of srcAgentsRows) {
          const engMap = mapEngineToHarness(row.engine)
          if (engMap.fallback) {
            engineFallbacks.push({
              agentId: String(row.id),
              name: String(row.name || ''),
              originalEngine: engMap.originalEngine,
              mappedHarness: engMap.harness,
              scope: 'agent',
            })
          }

          const sandbox = String(row.sandbox_mode || 'workspace-write').trim() || 'workspace-write'
          const rawAvatar = String(row.avatar || '').trim()
          let avatar = rawAvatar
          if (rawAvatar.toLowerCase().startsWith('data:')) {
            avatar = ''
            skippedDataUrlAvatars += 1
          }

          const rawConfigs = safeParseJson(row.model_configs_json, [])
          const mappedConfigs = []
          if (Array.isArray(rawConfigs)) {
            for (const cfg of rawConfigs) {
              if (!cfg || typeof cfg !== 'object') continue
              if (cfg.mode !== undefined && cfg.mode !== '') sawConfigMode = true
              if (cfg.apiMode !== undefined && cfg.apiMode !== '') sawConfigApiMode = true
              const cfgEng = mapEngineToHarness(cfg.engine || row.engine)
              if (cfgEng.fallback) {
                engineFallbacks.push({
                  agentId: String(row.id),
                  name: String(row.name || ''),
                  configId: String(cfg.id || ''),
                  originalEngine: cfgEng.originalEngine,
                  mappedHarness: cfgEng.harness,
                  scope: 'modelConfig',
                })
              }
              mappedConfigs.push(clampConfigFields({
                id: String(cfg.id || '').trim(),
                label: String(cfg.label || '').trim(),
                harness: cfgEng.harness,
                authMode: 'native',
                profile: '',
                provider: String(cfg.provider || '').trim(),
                model: String(cfg.model || '').trim(),
                effort: String(cfg.effort ?? cfg.reasoningEffort ?? '').trim(),
                sandbox: String(cfg.sandbox ?? cfg.sandboxMode ?? sandbox).trim() || sandbox,
                baseUrl: String(cfg.baseUrl || '').trim(),
                customModel: Boolean(cfg.customModel),
              }))
            }
          }

          const fallbackPrimary = clampConfigFields({
            harness: engMap.harness,
            authMode: 'native',
            profile: '',
            provider: String(row.provider || '').trim(),
            model: String(row.model || '').trim(),
            effort: String(row.reasoning_effort || '').trim(),
            sandbox,
            baseUrl: String(row.base_url || '').trim(),
            customModel: Boolean(row.custom_model),
          })

          const normalizedConfigs = normalizeModelConfigs(mappedConfigs, fallbackPrimary, { enforceLimits: true })
          const primary = normalizedConfigs[0]
          const isBuiltin = (String(row.id) === migratedChiefId) ? 1 : 0
          const createdAt = Number(row.created_at || now)
          const updatedAt = Number(row.updated_at || createdAt)

          const mapped = {
            id: String(row.id),
            name: clampText(String(row.name || '').trim() || String(row.id), 80),
            role: String(row.role || 'builder').trim() || 'builder',
            role_label: String(row.role_label || '').trim(),
            avatar,
            description: clampText(String(row.description || ''), 500),
            harness: primary.harness,
            auth_mode: 'native',
            profile: '',
            provider: primary.provider,
            model: primary.model,
            effort: primary.effort,
            sandbox: primary.sandbox || sandbox,
            approval_policy: String(row.approval_policy || 'on-request').trim() || 'on-request',
            base_url: primary.baseUrl,
            custom_model: primary.customModel ? 1 : 0,
            system_prompt: clampText(String(row.system_prompt || ''), MAX_SYSTEM_PROMPT_CHARS),
            model_configs_json: JSON.stringify(normalizedConfigs),
            auto_fallback: row.auto_fallback === 0 ? 0 : 1,
            model_cooldown_minutes: normalizeCooldownMinutes(row.model_cooldown_minutes),
            quota_cooldown_minutes: normalizeQuotaCooldownMinutes(row.quota_cooldown_minutes),
            is_builtin: isBuiltin,
            created_at: createdAt,
            updated_at: updatedAt,
          }

          const res = upsertRow(writeDb, 'agents', ['id'], mapped, targetCols, missingTargetCols, { dryRun: opts.dryRun })
          stat[res] += 1
        }

        // Prune freshly-seeded placeholder DEFAULT_BUILTINS on brand-new DB so target agents match source cleanly
        if (!opts.dryRun && writeDb && pruneSeededBuiltins) {
          for (const seedId of DEFAULT_BUILTIN_AGENT_IDS) {
            if (!sourceAgentIds.has(seedId)) {
              writeDb.prepare('DELETE FROM agents WHERE id = ?').run(seedId)
            }
          }
        }

        const mappedSrcCols = new Set([
          'id', 'name', 'role', 'role_label', 'avatar', 'description', 'engine',
          'provider', 'model', 'reasoning_effort', 'sandbox_mode', 'approval_policy',
          'base_url', 'custom_model', 'system_prompt', 'model_configs_json',
          'auto_fallback', 'model_cooldown_minutes', 'quota_cooldown_minutes',
          'created_at', 'updated_at',
        ])
        recordSourceOnlyColumns(srcCols, mappedSrcCols, 'agents', {
          user_id: 'Studio 多租户字段，独立工作台单机无此列',
          profile: 'Studio profile 租户字段，独立工作台统一使用当前默认 Hermes profile',
          mode: 'Studio scoped/global 模式已废止，目标统一写入 auth_mode=native',
          api_mode: '目标 agents 表无 api_mode 列',
          read_only: '目标 agents 表无 read_only 列（已由 sandbox=read-only 表达）',
          memory_enabled: '目标 agents 表无 memory_enabled 列（全局由 settings.memory_enabled 控制）',
          max_turns: '目标 agents 表无 max_turns 列',
        }, skipped, skippedSeen, tableSkipped)
        if (skippedDataUrlAvatars > 0) {
          tableSkipped.add('avatar(data-url)')
          recordSkipped(skipped, skippedSeen, 'agents', 'avatar(data-url)', `跳过 ${skippedDataUrlAvatars} 条 data URL 头像以避免撑爆库`)
        }
        if (sawConfigMode) {
          tableSkipped.add('model_configs_json[].mode')
          recordSkipped(skipped, skippedSeen, 'agents', 'model_configs_json[].mode', 'Studio scoped/global 模式已废止，统一写 authMode=native')
        }
        if (sawConfigApiMode) {
          tableSkipped.add('model_configs_json[].apiMode')
          recordSkipped(skipped, skippedSeen, 'agents', 'model_configs_json[].apiMode', '目标 normalizeModelConfigs 无 apiMode 字段')
        }
        for (const col of missingTargetCols) {
          tableSkipped.add(col)
          recordSkipped(skipped, skippedSeen, 'agents', col, '目标表缺少该列，已跳过写入')
        }
        stat.skippedFields = [...tableSkipped]
      }

      // 2. SETTINGS
      if (selectedSet.has('settings')) {
        const srcCols = getTableColumns(srcDb, 'settings')
        const targetCols = targetColsFor('settings')
        const stat = initStat('settings', srcSettingsRows.length)
        const tableSkipped = new Set()
        const missingTargetCols = new Set()

        if (srcSettingsRow) {
          const mapped = {
            id: 1,
            chief_agent_id: migratedChiefId,
            max_concurrent_builds: Math.max(1, Math.min(16, Number(srcSettingsRow.max_concurrent_builds || 2))),
            default_harness: 'hermes-acp',
            default_clone_root: clampText(String(srcSettingsRow.default_clone_root || '').trim(), MAX_CLONE_ROOT_CHARS),
            charter: clampText(String(srcSettingsRow.charter || ''), MAX_CHARTER_CHARS),
            memory_enabled: 1,
            onboarding_completed: srcSettingsRow.onboarding_completed ? 1 : 0,
            quota_auto_refresh_min: normalizeQuotaAutoRefreshMin(srcSettingsRow.quota_auto_refresh_min),
            retention_days: 30,
            updated_at: Number(srcSettingsRow.updated_at || now),
          }
          const res = upsertRow(writeDb, 'settings', ['id'], mapped, targetCols, missingTargetCols, { dryRun: opts.dryRun })
          stat[res] += 1
        }

        const mappedSrcCols = new Set([
          'chief_agent_id', 'max_concurrent_builds', 'default_clone_root',
          'charter', 'onboarding_completed', 'quota_auto_refresh_min', 'updated_at',
        ])
        recordSourceOnlyColumns(srcCols, mappedSrcCols, 'settings', {
          user_id: 'Studio 多租户字段，目标为单例 id=1',
          profile: 'Studio 多租户字段，目标为单例 id=1',
          chief_authority_json: '目标 settings 表无 chief_authority_json 列',
          session_isolation_mode: 'Studio 会话隔离模式已下线，目标无此列',
          session_category_name: 'Studio 会话分类名，目标无此列',
          confirm_unreviewed_merge: '目标 settings 表无 confirm_unreviewed_merge 列',
          github_pat: '敏感凭据且目标 settings 表无 github_pat 列（不打印）',
        }, skipped, skippedSeen, tableSkipped)
        for (const col of missingTargetCols) {
          tableSkipped.add(col)
          recordSkipped(skipped, skippedSeen, 'settings', col, '目标表缺少该列，已跳过写入')
        }
        stat.skippedFields = [...tableSkipped]
      }

      // 3. PROJECTS
      if (selectedSet.has('projects')) {
        const srcCols = getTableColumns(srcDb, 'projects')
        const targetCols = targetColsFor('projects')
        const stat = initStat('projects', srcProjectsRows.length)
        const tableSkipped = new Set()
        const missingTargetCols = new Set()

        for (const row of srcProjectsRows) {
          const name = clampText(String(row.name || '').trim() || String(row.id), PROJECT_TEXT_LIMITS.name)
          const displayName = clampText(String(row.display_name || '').trim() || name, PROJECT_TEXT_LIMITS.displayName)
          const createdAt = Number(row.created_at || now)
          const updatedAt = Number(row.updated_at || createdAt)
          const mapped = {
            id: String(row.id),
            name,
            display_name: displayName,
            accent: mapAccentToHex(row.accent),
            description: clampText(String(row.description || ''), PROJECT_TEXT_LIMITS.description),
            repo_path: clampText(String(row.repo_path || '').trim(), PROJECT_TEXT_LIMITS.repoPath),
            github_repo: clampText(String(row.github_repo || '').trim(), PROJECT_TEXT_LIMITS.githubRepo),
            remote_url: clampText(String(row.remote_url || '').trim(), PROJECT_TEXT_LIMITS.remoteUrl),
            default_branch: clampText(String(row.default_branch || 'main').trim() || 'main', PROJECT_TEXT_LIMITS.defaultBranch),
            test_command: clampText(String(row.test_command || '').trim(), PROJECT_TEXT_LIMITS.testCommand),
            owner_agent_id: String(row.owner_agent_id || '').trim(),
            reviewer_agent_id: String(row.reviewer_agent_id || '').trim(),
            auto_dispatch: row.auto_dispatch === 0 ? 0 : 1,
            auto_answer_routine: row.auto_answer_routine ? 1 : 0,
            auto_merge_after_review: row.auto_merge_after_review ? 1 : 0,
            created_at: createdAt,
            updated_at: updatedAt,
          }
          const res = upsertRow(writeDb, 'projects', ['id'], mapped, targetCols, missingTargetCols, { dryRun: opts.dryRun })
          stat[res] += 1
        }

        const mappedSrcCols = new Set([
          'id', 'name', 'display_name', 'accent', 'description', 'repo_path',
          'github_repo', 'remote_url', 'default_branch', 'test_command',
          'owner_agent_id', 'reviewer_agent_id', 'auto_dispatch',
          'auto_answer_routine', 'auto_merge_after_review', 'created_at', 'updated_at',
        ])
        recordSourceOnlyColumns(srcCols, mappedSrcCols, 'projects', {
          user_id: 'Studio 多租户字段，目标无此列',
          profile: 'Studio 多租户字段，目标无此列',
          monogram: '目标 projects 表无 monogram 列',
          require_human_for_deploy: '目标 projects 表无 require_human_for_deploy 列',
          source_type: '目标 projects 表无 source_type 列',
          is_private: '目标 projects 表无 is_private 列',
          avatar: '目标 projects 表无 avatar 列',
        }, skipped, skippedSeen, tableSkipped)
        for (const col of missingTargetCols) {
          tableSkipped.add(col)
          recordSkipped(skipped, skippedSeen, 'projects', col, '目标表缺少该列，已跳过写入')
        }
        stat.skippedFields = [...tableSkipped]
      }

      // 4. MEMORIES
      if (selectedSet.has('memories')) {
        const srcCols = getTableColumns(srcDb, 'memories')
        const targetCols = targetColsFor('memories')
        const srcRows = tableExists(srcDb, 'memories')
          ? srcDb.prepare('SELECT * FROM memories ORDER BY created_at ASC, id ASC').all()
          : []
        const stat = initStat('memories', srcRows.length)
        const tableSkipped = new Set()
        const missingTargetCols = new Set()
        const unknownScopeCounts = new Map()

        for (const row of srcRows) {
          const createdAt = Number(row.created_at || now)
          const updatedAt = Number(row.updated_at || createdAt)
          const sourceScope = String(row.scope || 'global').trim() || 'global'
          let scope = sourceScope
          let scopeId = String(row.scope_id || '').trim()
          if (sourceScope === LEGACY_CHIEF_MEMORY_SCOPE) {
            if (memoryScopes.chiefAgentId) {
              // The chief the target resolves after this run (not blindly the source chief id: with --only the
              // source agents / settings may never reach the target).
              scope = 'agent'
              scopeId = memoryScopes.chiefAgentId
              memoryScopes.chiefMappedToAgent += 1
            } else {
              // No chief to own them: never a dangling agent id. Kept as 'chief' for the open-time repair.
              memoryScopes.chiefDeferred += 1
            }
          } else if (!TARGET_MEMORY_SCOPES.has(sourceScope)) {
            // Kept verbatim (never dropped, never widened to global); counted so the report can say so.
            unknownScopeCounts.set(sourceScope, (unknownScopeCounts.get(sourceScope) || 0) + 1)
          }
          const mapped = {
            id: String(row.id),
            scope,
            scope_id: scopeId,
            category: String(row.category || 'general').trim() || 'general',
            title: clampText(String(row.title || '').trim() || String(row.id), MAX_MEMORY_TITLE_CHARS),
            content: clampText(String(row.content || ''), MAX_MEMORY_CONTENT_CHARS),
            status: String(row.status || 'approved').trim() || 'approved',
            source_todo_id: String(row.source_todo_id || '').trim(),
            source_topic_id: '',
            author_agent_id: '',
            review_note: '',
            created_at: createdAt,
            updated_at: updatedAt,
          }
          const res = upsertRow(writeDb, 'memories', ['id'], mapped, targetCols, missingTargetCols, { dryRun: opts.dryRun })
          stat[res] += 1
        }

        if (memoryScopes.chiefDeferred) {
          warnings.push({
            table: 'memories',
            field: 'scope',
            value: LEGACY_CHIEF_MEMORY_SCOPE,
            count: memoryScopes.chiefDeferred,
            reason: '迁移后目标库没有可用总管：这些记忆保留 chief 作用域，不写入悬空的 Agent ID；内核打开数据库且已有总管时会自动改为该总管的 agent 作用域',
          })
        }
        memoryScopes.unknown = [...unknownScopeCounts]
          .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          .map(([value, count]) => ({ scope: clampText(value, MAX_REPORTED_SCOPE_CHARS), count }))
        for (const u of memoryScopes.unknown) {
          warnings.push({
            table: 'memories',
            field: 'scope',
            value: u.scope,
            count: u.count,
            reason: '未识别的记忆作用域：原值保留，目标只注入 global / project / agent，需人工改作用域后才会进入会话',
          })
        }

        const mappedSrcCols = new Set([
          'id', 'scope', 'scope_id', 'category', 'title', 'content',
          'status', 'source_todo_id', 'created_at', 'updated_at',
        ])
        recordSourceOnlyColumns(srcCols, mappedSrcCols, 'memories', {
          user_id: 'Studio 多租户字段，目标无此列',
          profile: 'Studio 多租户字段，目标无此列',
          pinned: '目标 memories 表无 pinned 列',
          enabled: '目标 memories 表无 enabled 列',
          source: '目标 memories 表无 source 列',
          promoted_from: '目标 memories 表无 promoted_from 列',
          promote_reason: '目标 memories 表无 promote_reason 列',
          promoted_by: '目标 memories 表无 promoted_by 列',
          promoted_at: '目标 memories 表无 promoted_at 列',
        }, skipped, skippedSeen, tableSkipped)
        for (const col of missingTargetCols) {
          tableSkipped.add(col)
          recordSkipped(skipped, skippedSeen, 'memories', col, '目标表缺少该列，已跳过写入')
        }
        stat.skippedFields = [...tableSkipped]
      }

      // 5. TOPICS
      const migratedTopicIds = new Set()
      if (selectedSet.has('topics')) {
        const srcCols = getTableColumns(srcDb, 'topics')
        const targetCols = targetColsFor('topics')
        const srcRows = tableExists(srcDb, 'topics')
          ? srcDb.prepare('SELECT * FROM topics ORDER BY created_at ASC, id ASC').all()
          : []
        const stat = initStat('topics', srcRows.length)
        const tableSkipped = new Set()
        const missingTargetCols = new Set()

        for (const row of srcRows) {
          const id = String(row.id)
          migratedTopicIds.add(id)
          const createdAt = Number(row.created_at || now)
          const updatedAt = Number(row.updated_at || createdAt)
          const briefObj = clampBrief(safeParseJson(row.brief_json, {}))
          const lastMessageAt = topicLastMsgMap.get(id) || updatedAt
          const mapped = {
            id,
            title: clampText(String(row.title || '新话题').trim() || '新话题', MAX_TOPIC_TITLE_CHARS),
            project_id: String(row.project_id || '').trim(),
            chief_agent_id: migratedChiefId,
            session_id: '',
            active_config_id: String(row.active_config_id || '').trim(),
            autopilot: row.autopilot ? 1 : 0,
            brief_json: JSON.stringify(briefObj && typeof briefObj === 'object' ? briefObj : {}),
            waiting_json: null,
            running: 0,
            active_run_id: '',
            last_message_at: lastMessageAt,
            archived: row.archived ? 1 : 0,
            created_at: createdAt,
            updated_at: updatedAt,
          }
          const res = upsertRow(writeDb, 'topics', ['id'], mapped, targetCols, missingTargetCols, { dryRun: opts.dryRun })
          stat[res] += 1
        }

        const mappedSrcCols = new Set([
          'id', 'title', 'project_id', 'active_config_id', 'autopilot',
          'brief_json', 'archived', 'created_at', 'updated_at',
        ])
        recordSourceOnlyColumns(srcCols, mappedSrcCols, 'topics', {
          user_id: 'Studio 多租户字段，目标无此列',
          profile: 'Studio 多租户字段，目标无此列',
          chief_session_id: '旧宿主运行态会话 ID，不迁移',
          active_run_id: '旧宿主运行态 run ID，不迁移',
          is_running: '旧宿主运行态标记，目标置 0',
          last_digest_at: '旧宿主摘要运行态，目标无此列',
          chief_idle_json: '旧宿主运行态，目标无此列',
          chief_context_json: '旧宿主运行态，目标无此列',
          is_user_named: '目标 topics 表无 is_user_named 列',
          pinned: '目标 topics 表无 pinned 列',
          last_error: '目标 topics 表无 last_error 列',
        }, skipped, skippedSeen, tableSkipped)
        for (const col of missingTargetCols) {
          tableSkipped.add(col)
          recordSkipped(skipped, skippedSeen, 'topics', col, '目标表缺少该列，已跳过写入')
        }
        stat.skippedFields = [...tableSkipped]
      }

      // 6. TOPIC_MESSAGES
      if (selectedSet.has('topic_messages')) {
        const srcCols = getTableColumns(srcDb, 'topic_messages')
        const targetCols = targetColsFor('topic_messages')
        const orderCols = srcCols.has('seq') ? 'created_at ASC, seq ASC, id ASC' : 'created_at ASC, id ASC'
        const srcRows = tableExists(srcDb, 'topic_messages')
          ? srcDb.prepare(`SELECT * FROM topic_messages ORDER BY ${orderCols}`).all()
          : []
        const stat = initStat('topic_messages', srcRows.length)
        const tableSkipped = new Set()
        const missingTargetCols = new Set()

        const existingTopicIds = new Set(migratedTopicIds)
        if (writeDb && tableExists(writeDb, 'topics')) {
          for (const r of writeDb.prepare('SELECT id FROM topics').all()) {
            existingTopicIds.add(String(r.id))
          }
        } else if (opts.dryRun && !selectedSet.has('topics') && !targetExistedBefore) {
          // Dry-run with --only topic_messages on empty target: no topics exist yet
        }

        for (const row of srcRows) {
          const topicId = String(row.topic_id || '')
          if (!existingTopicIds.has(topicId)) {
            addSkippedRow(stat, 'missing_parent_topic')
            continue
          }
          const meta = { kind: String(row.kind || '') }
          const tools = safeParseJson(row.tools_json, [])
          if (Array.isArray(tools) && tools.length) meta.tools = tools
          const attachments = safeParseJson(row.attachments_json, [])
          if (Array.isArray(attachments) && attachments.length) meta.attachments = attachments
          if (Number(row.duration_ms || 0) > 0) meta.durationMs = Number(row.duration_ms)
          if (row.todo_id) meta.todoId = String(row.todo_id)
          if (row.question_todo_id) meta.questionTodoId = String(row.question_todo_id)
          if (row.progress_notice) meta.progressNotice = String(row.progress_notice)
          if (row.host_message_id) meta.hostMessageId = String(row.host_message_id)
          if (row.client_nonce) meta.clientNonce = String(row.client_nonce)
          if (row.send_error) meta.sendError = String(row.send_error)

          const mapped = {
            id: String(row.id),
            topic_id: topicId,
            role: mapTopicMessageKindToRole(row.kind),
            content: clampText(String(row.text ?? ''), MAX_TOPIC_MESSAGE_CHARS),
            meta_json: JSON.stringify(meta),
            run_id: '',
            created_at: Number(row.created_at || now),
          }
          const res = upsertRow(writeDb, 'topic_messages', ['id'], mapped, targetCols, missingTargetCols, { dryRun: opts.dryRun })
          stat[res] += 1
        }

        const mappedSrcCols = new Set([
          'id', 'topic_id', 'kind', 'text', 'duration_ms', 'todo_id',
          'question_todo_id', 'progress_notice', 'tools_json', 'host_message_id',
          'created_at', 'attachments_json', 'client_nonce', 'send_error',
        ])
        recordSourceOnlyColumns(srcCols, mappedSrcCols, 'topic_messages', {
          user_id: 'Studio 多租户字段，目标无此列',
          profile: 'Studio 多租户字段，目标无此列',
          seq: '目标 topic_messages.seq 由 AUTOINCREMENT 按 created_at 升序生成',
          pending_bind: '旧宿主运行态标记，目标无此列',
        }, skipped, skippedSeen, tableSkipped)
        for (const col of missingTargetCols) {
          tableSkipped.add(col)
          recordSkipped(skipped, skippedSeen, 'topic_messages', col, '目标表缺少该列，已跳过写入')
        }
        stat.skippedFields = [...tableSkipped]
      }

      // 7. TODOS
      const migratedTodoIds = new Set()
      if (selectedSet.has('todos')) {
        const srcCols = getTableColumns(srcDb, 'todos')
        const targetCols = targetColsFor('todos')
        const totalSrcTodos = countTableRows(srcDb, 'todos')
        const srcRows = tableExists(srcDb, 'todos')
          ? (opts.limitTodos
            ? srcDb.prepare('SELECT * FROM todos ORDER BY updated_at DESC, created_at DESC LIMIT ?').all(opts.limitTodos)
            : srcDb.prepare('SELECT * FROM todos ORDER BY created_at ASC, id ASC').all())
          : []
        const stat = initStat('todos', totalSrcTodos)
        if (opts.limitTodos && totalSrcTodos > srcRows.length) {
          stat.skippedRows += (totalSrcTodos - srcRows.length)
          stat.skippedRowReasons.limit_todos_truncated = totalSrcTodos - srcRows.length
        }
        const tableSkipped = new Set()
        const missingTargetCols = new Set()
        const unmappedEvidenceKeys = new Set()

        for (const row of srcRows) {
          const id = String(row.id)
          migratedTodoIds.add(id)
          const createdAt = Number(row.created_at || now)
          const updatedAt = Number(row.updated_at || createdAt)

          const rawDiffsStr = String(row.diffs_json || '[]')
          const rawChatStr = String(row.build_chat_json || '[]')
          const rawTimelineStr = String(row.timeline_json || '[]')
          budgetMetrics.diffsBytesBefore += Buffer.byteLength(rawDiffsStr, 'utf8')
          budgetMetrics.buildChatBytesBefore += Buffer.byteLength(rawChatStr, 'utf8')
          budgetMetrics.timelineBytesBefore += Buffer.byteLength(rawTimelineStr, 'utf8')

          const clampedDiffs = applyDiffBudget(safeParseJson(rawDiffsStr, []), DIFF_JSON_BUDGET)
          const clampedChat = clampBuildChat(safeParseJson(rawChatStr, []))
          const clampedDiffsJson = JSON.stringify(clampedDiffs)
          const clampedChatJson = JSON.stringify(clampedChat)
          const clampedTimelineJson = mapTodoTimeline(rawTimelineStr)

          budgetMetrics.diffsBytesAfter += Buffer.byteLength(clampedDiffsJson, 'utf8')
          budgetMetrics.buildChatBytesAfter += Buffer.byteLength(clampedChatJson, 'utf8')
          budgetMetrics.timelineBytesAfter += Buffer.byteLength(clampedTimelineJson, 'utf8')

          const ev = safeParseJson(row.evidence_json, {})
          const evObj = ev && typeof ev === 'object' && !Array.isArray(ev) ? ev : {}
          for (const k of Object.keys(evObj)) {
            if (!MAPPED_EVIDENCE_KEYS.has(k)) unmappedEvidenceKeys.add(k)
          }

          const diffStat = {}
          if (typeof evObj.filesChanged === 'number') diffStat.filesChanged = evObj.filesChanged
          if (typeof evObj.additions === 'number') diffStat.additions = evObj.additions
          if (typeof evObj.deletions === 'number') diffStat.deletions = evObj.deletions

          let testGateJson = null
          if (evObj.testCmd || evObj.testSummary || typeof evObj.testRc === 'number') {
            testGateJson = JSON.stringify({
              executed: Boolean(evObj.testSummary || typeof evObj.testRc === 'number'),
              command: String(evObj.testCmd || ''),
              exitCode: typeof evObj.testRc === 'number' ? evObj.testRc : null,
              summary: clampText(String(evObj.testSummary || ''), 2000),
              ...(Array.isArray(evObj.testFailures) ? { failures: evObj.testFailures.slice(0, 50) } : {}),
              ...(typeof evObj.testFailureCount === 'number' ? { failureCount: evObj.testFailureCount } : {}),
            })
          }

          const verdict = normalizeReviewVerdict(evObj.reviewVerdict)
          const reviewSummary = String(evObj.reviewSummary || '').trim()
          let reviewJson = null
          if (verdict || reviewSummary) {
            reviewJson = JSON.stringify({
              verdict: verdict || 'PENDING',
              summary: clampText(reviewSummary, 8000),
              ...(row.reviewed_sha ? { headSha: String(row.reviewed_sha) } : {}),
              reviewedAt: updatedAt,
            })
          }

          const acceptance = Array.isArray(evObj.acceptance) ? evObj.acceptance : []
          const mergeCommitSha = String(evObj.mergedSha || evObj.mergeVerifiedSha || '').trim()
          const phase = isValidPhase(row.phase) ? String(row.phase) : 'todo'
          const tags = clampTags(safeParseJson(row.tags_json, []))
          const projectId = String(row.project_id || '')

          const mapped = {
            id,
            project_id: projectId,
            number: Number(row.number || 0),
            title: clampText(String(row.title || '未命名任务').trim() || '未命名任务', MAX_TITLE_CHARS),
            spec: clampText(String(row.spec || ''), MAX_SPEC_CHARS),
            kind: String(row.kind || 'feature').trim() || 'feature',
            phase,
            topic_id: String(row.topic_id || '').trim(),
            agent_id: String(row.agent_id || '').trim(),
            reviewer_agent_id: String(row.reviewer_id || '').trim(),
            active_config_id: String(row.active_config_id || '').trim(),
            session_id: '',
            review_session_id: '',
            worktree_path: String(row.worktree_path || '').trim(),
            branch_name: String(row.branch || '').trim(),
            base_branch: projectBranchById.get(projectId) || 'main',
            base_sha: String(row.base_commit || '').trim(),
            review_sha: String(row.reviewed_sha || '').trim(),
            merge_commit_sha: mergeCommitSha,
            plan_json: mapTodoPlan(row.plan),
            acceptance_json: JSON.stringify(acceptance),
            question_json: mapTodoQuestion(row.question_json, updatedAt),
            diffs_json: clampedDiffsJson,
            diff_stat_json: JSON.stringify(diffStat),
            test_gate_json: testGateJson,
            review_json: reviewJson,
            timeline_json: clampedTimelineJson,
            build_chat_json: clampedChatJson,
            tags_json: JSON.stringify(tags),
            last_error: clampText(String(row.last_error || ''), MAX_LAST_ERROR_CHARS),
            rework_count: 0,
            failed_count: 0,
            archived: 0,
            created_at: createdAt,
            updated_at: updatedAt,
          }
          const res = upsertRow(writeDb, 'todos', ['id'], mapped, targetCols, missingTargetCols, { dryRun: opts.dryRun })
          stat[res] += 1
        }

        const mappedSrcCols = new Set([
          'id', 'project_id', 'topic_id', 'number', 'title', 'kind', 'phase',
          'agent_id', 'reviewer_id', 'branch', 'worktree_path', 'base_commit',
          'reviewed_sha', 'spec', 'plan', 'evidence_json', 'question_json',
          'diffs_json', 'build_chat_json', 'timeline_json', 'last_error',
          'active_config_id', 'tags_json', 'created_at', 'updated_at',
        ])
        recordSourceOnlyColumns(srcCols, mappedSrcCols, 'todos', {
          user_id: 'Studio 多租户字段，目标无此列',
          profile: 'Studio 多租户字段，目标无此列',
          gate_owner: '目标 todos 表无 gate_owner 列',
          gate_kind: '目标 todos 表无 gate_kind 列',
          with_plan: '目标 todos 表无 with_plan 列（仅在 todo_queue 使用）',
          engine: '目标 todos 表无 engine 列（由分配 Agent 的 harness 决定）',
          snapshot_sha: '目标 todos 表无 snapshot_sha 列',
          build_session_id: '旧宿主构建会话 ID，不迁移',
          build_run_id: '旧宿主运行态 run ID，不迁移',
          review_session_id: '旧宿主审查会话 ID，不迁移',
          review_run_id: '旧宿主审查运行态 run ID，不迁移',
          revision: '目标 todos 表无 revision 列',
          fallback_history_json: '目标 todos 表无 fallback_history_json 列',
          created_by: '目标 todos 表无 created_by 列',
        }, skipped, skippedSeen, tableSkipped)
        for (const k of [...unmappedEvidenceKeys].sort()) {
          const field = `evidence_json.${k}`
          tableSkipped.add(field)
          recordSkipped(skipped, skippedSeen, 'todos', field, 'evidence_json 子字段在目标 todos 表无无损对应列，已跳过')
        }
        for (const col of missingTargetCols) {
          tableSkipped.add(col)
          recordSkipped(skipped, skippedSeen, 'todos', col, '目标表缺少该列，已跳过写入')
        }
        stat.skippedFields = [...tableSkipped]
      }

      // 8. TODO_COUNTERS
      if (selectedSet.has('todo_counters')) {
        const srcCols = getTableColumns(srcDb, 'todo_counters')
        const targetCols = targetColsFor('todo_counters')
        const srcRows = tableExists(srcDb, 'todo_counters')
          ? srcDb.prepare('SELECT * FROM todo_counters ORDER BY project_id ASC').all()
          : []
        const stat = initStat('todo_counters', srcRows.length)
        const tableSkipped = new Set()
        const missingTargetCols = new Set()

        // Never lower the target counter: max(source last+1, target counter, target MAX(number)+1). A --force
        // re-run after native cards were created used to rewind it, so the next card reused a number.
        const targetCounterStmt = writeDb && tableExists(writeDb, 'todo_counters')
          ? writeDb.prepare('SELECT next_number FROM todo_counters WHERE project_id = ?')
          : null
        const targetMaxStmt = writeDb && tableExists(writeDb, 'todos')
          ? writeDb.prepare('SELECT COALESCE(MAX(number), 0) AS m FROM todos WHERE project_id = ?')
          : null
        for (const row of srcRows) {
          const pid = String(row.project_id)
          const mapped = {
            project_id: pid,
            next_number: Math.max(
              1,
              Number(row.last_number || 0) + 1,
              Number(targetCounterStmt?.get(pid)?.next_number || 0),
              Number(targetMaxStmt?.get(pid)?.m || 0) + 1,
            ),
          }
          const res = upsertRow(writeDb, 'todo_counters', ['project_id'], mapped, targetCols, missingTargetCols, { dryRun: opts.dryRun })
          stat[res] += 1
        }

        const mappedSrcCols = new Set(['project_id', 'last_number'])
        recordSourceOnlyColumns(srcCols, mappedSrcCols, 'todo_counters', {
          user_id: 'Studio 多租户字段，目标无此列',
          profile: 'Studio 多租户字段，目标无此列',
        }, skipped, skippedSeen, tableSkipped)
        for (const col of missingTargetCols) {
          tableSkipped.add(col)
          recordSkipped(skipped, skippedSeen, 'todo_counters', col, '目标表缺少该列，已跳过写入')
        }
        stat.skippedFields = [...tableSkipped]
      }

      // 9. TODO_WATCHES (only active = 1)
      if (selectedSet.has('todo_watches')) {
        const srcCols = getTableColumns(srcDb, 'todo_watches')
        const targetCols = targetColsFor('todo_watches')
        const srcRows = tableExists(srcDb, 'todo_watches')
          ? srcDb.prepare('SELECT * FROM todo_watches ORDER BY created_at DESC, id ASC').all()
          : []
        const stat = initStat('todo_watches', srcRows.length)
        const tableSkipped = new Set()
        const missingTargetCols = new Set()

        const existingTodoIds = new Set(migratedTodoIds)
        if (writeDb && tableExists(writeDb, 'todos')) {
          for (const r of writeDb.prepare('SELECT id FROM todos').all()) {
            existingTodoIds.add(String(r.id))
          }
        }

        const seenWatchTodoIds = new Set()
        for (const row of srcRows) {
          if (!Number(row.active)) {
            addSkippedRow(stat, 'inactive_watch')
            continue
          }
          const todoId = String(row.todo_id || '')
          if (seenWatchTodoIds.has(todoId)) {
            addSkippedRow(stat, 'duplicate_active_watch_todo_id')
            continue
          }
          if (!existingTodoIds.has(todoId)) {
            addSkippedRow(stat, 'missing_parent_todo')
            continue
          }
          seenWatchTodoIds.add(todoId)
          const createdAt = Number(row.created_at || now)
          const mapped = {
            todo_id: todoId,
            topic_id: String(row.topic_id || ''),
            reason: clampText(String(row.reason || ''), 300),
            created_at: createdAt,
            updated_at: createdAt,
          }
          const res = upsertRow(writeDb, 'todo_watches', ['todo_id'], mapped, targetCols, missingTargetCols, { dryRun: opts.dryRun })
          stat[res] += 1
        }

        const mappedSrcCols = new Set(['todo_id', 'topic_id', 'reason', 'created_at'])
        recordSourceOnlyColumns(srcCols, mappedSrcCols, 'todo_watches', {
          id: '目标 todo_watches 以 todo_id 为主键，无单独 id 列',
          user_id: 'Studio 多租户字段，目标无此列',
          profile: 'Studio 多租户字段，目标无此列',
          wake_on_json: '目标 todo_watches 表无 wake_on_json 列',
          active: '仅迁移 active=1 行，目标表无 active 列',
        }, skipped, skippedSeen, tableSkipped)
        for (const col of missingTargetCols) {
          tableSkipped.add(col)
          recordSkipped(skipped, skippedSeen, 'todo_watches', col, '目标表缺少该列，已跳过写入')
        }
        stat.skippedFields = [...tableSkipped]
      }

      // 10. DOCUMENTS
      if (selectedSet.has('documents')) {
        const srcCols = getTableColumns(srcDb, 'documents')
        const targetCols = targetColsFor('documents')
        const srcRows = tableExists(srcDb, 'documents')
          ? srcDb.prepare('SELECT * FROM documents ORDER BY created_at ASC, id ASC').all()
          : []
        const stat = initStat('documents', srcRows.length)
        const tableSkipped = new Set()
        const missingTargetCols = new Set()

        for (const row of srcRows) {
          const createdAt = Number(row.created_at || now)
          const updatedAt = Number(row.updated_at || createdAt)
          const meta = {}
          if (row.agent_id) meta.agentId = String(row.agent_id)
          if (row.agent_name) meta.agentName = String(row.agent_name)
          if (row.base_dir) meta.baseDir = String(row.base_dir)
          if (row.chars !== undefined && row.chars !== null) meta.chars = Number(row.chars)
          if (row.truncated !== undefined && row.truncated !== null) meta.truncated = Boolean(row.truncated)

          const mapped = {
            id: String(row.id),
            project_id: String(row.project_id || '').trim(),
            topic_id: '',
            todo_id: String(row.todo_id || '').trim(),
            title: clampText(String(row.title || '未命名文档').trim() || '未命名文档', 200),
            kind: String(row.kind || 'note').trim() || 'note',
            content: clampText(String(row.text || ''), MAX_DOCUMENT_CONTENT_CHARS),
            meta_json: JSON.stringify(meta),
            created_at: createdAt,
            updated_at: updatedAt,
          }
          const res = upsertRow(writeDb, 'documents', ['id'], mapped, targetCols, missingTargetCols, { dryRun: opts.dryRun })
          stat[res] += 1
        }

        const mappedSrcCols = new Set([
          'id', 'project_id', 'todo_id', 'agent_id', 'agent_name', 'kind',
          'title', 'text', 'chars', 'truncated', 'base_dir', 'created_at', 'updated_at',
        ])
        recordSourceOnlyColumns(srcCols, mappedSrcCols, 'documents', {
          user_id: 'Studio 多租户字段，目标无此列',
          profile: 'Studio 多租户字段，目标无此列',
        }, skipped, skippedSeen, tableSkipped)
        for (const col of missingTargetCols) {
          tableSkipped.add(col)
          recordSkipped(skipped, skippedSeen, 'documents', col, '目标表缺少该列，已跳过写入')
        }
        stat.skippedFields = [...tableSkipped]
      }

      // 11. QUOTA_PROVIDERS
      if (selectedSet.has('quota_providers')) {
        const srcCols = getTableColumns(srcDb, 'quota_providers')
        const targetCols = targetColsFor('quota_providers')
        const srcRows = tableExists(srcDb, 'quota_providers')
          ? srcDb.prepare('SELECT * FROM quota_providers ORDER BY sort_order ASC, created_at ASC, id ASC').all()
          : []
        const stat = initStat('quota_providers', srcRows.length)
        const tableSkipped = new Set()
        const missingTargetCols = new Set()

        for (const row of srcRows) {
          const createdAt = Number(row.created_at || now)
          const updatedAt = Number(row.updated_at || createdAt)
          const provider = String(row.provider_type || row.id || 'custom').trim() || 'custom'
          const secretVal = String(row.secret_value || '')
          quotaSecretsSummary.push({
            id: String(row.id),
            provider,
            hasApiKey: secretVal.length > 0,
            apiKeyLength: secretVal.length,
          })

          const parsedSnap = safeParseJson(row.last_snapshot_json, {})
          const statusJson = JSON.stringify(parsedSnap && typeof parsedSnap === 'object' ? parsedSnap : {})

          const mapped = {
            id: String(row.id),
            provider,
            label: String(row.name || provider).trim() || provider,
            harness: inferQuotaHarness(provider),
            auth_mode: 'native',
            credential_path: '',
            api_key: secretVal,
            base_url: String(row.endpoint || '').trim(),
            enabled: row.enabled ? 1 : 0,
            status_json: statusJson,
            last_checked_at: Number(row.last_checked_at || 0),
            created_at: createdAt,
            updated_at: updatedAt,
          }
          const res = upsertRow(writeDb, 'quota_providers', ['id'], mapped, targetCols, missingTargetCols, { dryRun: opts.dryRun })
          stat[res] += 1
        }

        const mappedSrcCols = new Set([
          'id', 'provider_type', 'name', 'enabled', 'endpoint',
          'secret_value', 'last_snapshot_json', 'last_checked_at',
          'created_at', 'updated_at',
        ])
        recordSourceOnlyColumns(srcCols, mappedSrcCols, 'quota_providers', {
          user_id: 'Studio 多租户字段，目标无此列',
          profile: 'Studio 多租户字段，目标无此列',
          kind: '目标 quota_providers 表无 kind 列',
          subtitle: '目标 quota_providers 表无 subtitle 列',
          accent: '目标 quota_providers 表无 accent 列',
          pinned: '目标 quota_providers 表无 pinned 列',
          sort_order: '目标 quota_providers 表无 sort_order 列',
          source_mode: '目标 quota_providers 表无 source_mode 列',
          credential_label: '目标 quota_providers 表无 credential_label 列',
          credential_placeholder: '目标 quota_providers 表无 credential_placeholder 列',
        }, skipped, skippedSeen, tableSkipped)
        for (const col of missingTargetCols) {
          tableSkipped.add(col)
          recordSkipped(skipped, skippedSeen, 'quota_providers', col, '目标表缺少该列，已跳过写入')
        }
        stat.skippedFields = [...tableSkipped]
      }

      // 12. CONFIG_COOLDOWNS
      if (selectedSet.has('config_cooldowns')) {
        const srcCols = getTableColumns(srcDb, 'config_cooldowns')
        const targetCols = targetColsFor('config_cooldowns')
        const srcRows = tableExists(srcDb, 'config_cooldowns')
          ? srcDb.prepare('SELECT * FROM config_cooldowns ORDER BY failed_at ASC, agent_id ASC, config_id ASC').all()
          : []
        const stat = initStat('config_cooldowns', srcRows.length)
        const tableSkipped = new Set()
        const missingTargetCols = new Set()

        const existingAgentIds = new Set(selectedSet.has('agents') ? srcAgentsRows.map(r => String(r.id)) : [])
        if (writeDb && tableExists(writeDb, 'agents')) {
          for (const r of writeDb.prepare('SELECT id FROM agents').all()) {
            existingAgentIds.add(String(r.id))
          }
        }

        for (const row of srcRows) {
          const agentId = String(row.agent_id || '')
          if (!existingAgentIds.has(agentId)) {
            addSkippedRow(stat, 'missing_parent_agent')
            continue
          }
          const failedAt = Number(row.failed_at || 0)
          const mapped = {
            agent_id: agentId,
            config_id: String(row.config_id || ''),
            category: String(row.category || 'unknown').trim() || 'unknown',
            reason: clampText(String(row.error_text || ''), 500),
            failed_at: failedAt,
            updated_at: failedAt,
          }
          const res = upsertRow(writeDb, 'config_cooldowns', ['agent_id', 'config_id'], mapped, targetCols, missingTargetCols, { dryRun: opts.dryRun })
          stat[res] += 1
        }

        const mappedSrcCols = new Set(['agent_id', 'config_id', 'failed_at', 'category', 'error_text'])
        recordSourceOnlyColumns(srcCols, mappedSrcCols, 'config_cooldowns', {}, skipped, skippedSeen, tableSkipped)
        for (const col of missingTargetCols) {
          tableSkipped.add(col)
          recordSkipped(skipped, skippedSeen, 'config_cooldowns', col, '目标表缺少该列，已跳过写入')
        }
        stat.skippedFields = [...tableSkipped]
      }

      if (inTx) writeDb.exec('COMMIT')
    } catch (err) {
      if (inTx) {
        try { writeDb.exec('ROLLBACK') } catch {}
      }
      throw err
    }

    // Read post-migration target row counts
    for (const t of selectedTables) {
      const stat = tableStats[t]
      if (!stat) continue
      const target = opts.dryRun ? dryTargetDb : writeDb
      // The kernel seeds system projects independently of the imported user projects.
      stat.target = target && t === 'projects' && getTableColumns(target, t).has('system_key')
        ? Number(target.prepare('SELECT COUNT(*) AS n FROM projects WHERE system_key IS NULL').get().n)
        : target ? countTableRows(target, t) : 0
    }

    for (const t of MIGRATABLE_TABLES) {
      sourceRowCountsAfter[t] = countTableRows(srcDb, t)
    }
  } finally {
    try { srcDb.close() } catch {}
    try { dryTargetDb?.close() } catch {}
    try { targetCore?.close() } catch {}
  }

  const sourceSha256After = sha256File(srcPath)
  const sha256Unchanged = sourceSha256Before === sourceSha256After
  const rowCountsUnchanged = MIGRATABLE_TABLES.every(
    t => sourceRowCountsBefore[t] === sourceRowCountsAfter[t],
  )
  const targetExistsAfter = existsSync(targetPath)
  const targetBytes = targetExistsAfter ? statSync(targetPath).size : 0

  return {
    ok: true,
    dryRun: opts.dryRun,
    sourcePath: srcPath,
    sourceBytes,
    sourceReadOnly: true,
    sourceSha256Before,
    sourceSha256After,
    sourceSha256Unchanged: sha256Unchanged,
    sourceRowCountsUnchanged: rowCountsUnchanged,
    sourceRowCountsBefore,
    sourceRowCountsAfter,
    targetPath,
    targetExistedBefore,
    targetExistsAfter,
    targetBytes,
    selectedTables,
    limitTodos: opts.limitTodos,
    tables: selectedTables.map(t => tableStats[t]),
    engineFallbacks,
    memoryScopes,
    warnings,
    quotaSecretsSummary,
    budgetMetrics,
    skipped,
  }
}

export function formatHumanReport(report) {
  const lines = []
  lines.push(`=== WishRun 数据迁移报告 (${report.dryRun ? 'DRY-RUN 演练' : 'APPLY 已执行'}) ===`)
  lines.push(`源库 (只读): ${report.sourcePath} (${report.sourceBytes.toLocaleString('en-US')} B)`)
  lines.push(`目标库:      ${report.targetPath} (${report.targetBytes.toLocaleString('en-US')} B${report.dryRun ? ' [未写入]' : ''})`)
  lines.push(`源库 SHA256 (前): ${report.sourceSha256Before}`)
  lines.push(`源库 SHA256 (后): ${report.sourceSha256After}`)
  lines.push(`源库零写入断言: sha256Unchanged=${report.sourceSha256Unchanged}, rowCountsUnchanged=${report.sourceRowCountsUnchanged}`)
  lines.push('')
  lines.push('表计数对照:')
  const header = [
    'table'.padEnd(18),
    'source'.padStart(7),
    'target'.padStart(7),
    'ins'.padStart(6),
    'upd'.padStart(6),
    'unchg'.padStart(6),
    'skipRow'.padStart(8),
    'skipFields'.padStart(10),
  ].join('  ')
  lines.push(header)
  lines.push('-'.repeat(header.length))
  for (const t of report.tables) {
    lines.push([
      t.table.padEnd(18),
      String(t.source).padStart(7),
      String(t.target).padStart(7),
      String(t.inserted).padStart(6),
      String(t.updated).padStart(6),
      String(t.unchanged).padStart(6),
      String(t.skippedRows).padStart(8),
      String(t.skippedFields.length).padStart(10),
    ].join('  '))
  }

  lines.push('')
  lines.push(`引擎回退清单 (engineFallbacks: ${report.engineFallbacks.length}):`)
  if (!report.engineFallbacks.length) {
    lines.push('  (无)')
  } else {
    for (const f of report.engineFallbacks) {
      const loc = f.scope === 'modelConfig' ? `modelConfig:${f.configId || '?'}` : 'agent'
      lines.push(`  - [${loc}] ${f.agentId} (${f.name}): ${f.originalEngine} -> ${f.mappedHarness}`)
    }
  }

  lines.push('')
  lines.push('记忆作用域 (memoryScopes):')
  lines.push(`  - chief -> agent:${report.memoryScopes.chiefAgentId || '(无可用总管)'}: ${report.memoryScopes.chiefMappedToAgent} 条 (源库总管 ${report.memoryScopes.sourceChiefId})`)
  lines.push(`  - chief 暂留待内核修复: ${report.memoryScopes.chiefDeferred} 条`)
  lines.push(`  - 未识别作用域: ${report.memoryScopes.unknown.reduce((n, u) => n + u.count, 0)} 条 (${report.memoryScopes.unknown.length} 种，见告警)`)

  lines.push('')
  lines.push(`告警 (warnings: ${report.warnings.length}):`)
  if (!report.warnings.length) {
    lines.push('  (无)')
  } else {
    for (const w of report.warnings) {
      lines.push(`  - ${w.table}.${w.field}=${w.value} x${w.count}: ${w.reason}`)
    }
  }

  if (report.quotaSecretsSummary.length) {
    lines.push('')
    lines.push('额度凭据摘要 (仅长度，不打印明文):')
    for (const q of report.quotaSecretsSummary) {
      lines.push(`  - ${q.id} (${q.provider}): hasApiKey=${q.hasApiKey}, length=${q.apiKeyLength}`)
    }
  }

  if (report.budgetMetrics.diffsBytesBefore > 0 || report.budgetMetrics.buildChatBytesBefore > 0 || report.budgetMetrics.timelineBytesBefore > 0) {
    lines.push('')
    lines.push('任务卡大字段预算裁剪:')
    lines.push(`  - diffs_json:      ${report.budgetMetrics.diffsBytesBefore.toLocaleString('en-US')} B -> ${report.budgetMetrics.diffsBytesAfter.toLocaleString('en-US')} B`)
    lines.push(`  - build_chat_json: ${report.budgetMetrics.buildChatBytesBefore.toLocaleString('en-US')} B -> ${report.budgetMetrics.buildChatBytesAfter.toLocaleString('en-US')} B`)
    lines.push(`  - timeline_json:   ${report.budgetMetrics.timelineBytesBefore.toLocaleString('en-US')} B -> ${report.budgetMetrics.timelineBytesAfter.toLocaleString('en-US')} B`)
  }

  lines.push('')
  lines.push(`跳过字段清单 (skipped: ${report.skipped.length}):`)
  if (!report.skipped.length) {
    lines.push('  (无)')
  } else {
    for (const s of report.skipped) {
      lines.push(`  - ${s.table}.${s.field}: ${s.reason}`)
    }
  }
  return lines.join('\n')
}

async function runCli() {
  let opts
  try {
    opts = parseMigrateArgs(process.argv.slice(2))
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n\n${usageText()}\n`)
    return await flushAndExit(2)
  }

  if (opts.help) {
    process.stdout.write(`${usageText()}\n`)
    return await flushAndExit(0)
  }

  try {
    const report = migrateFromLegacy(opts)
    const output = opts.json ? JSON.stringify(report, null, 2) : formatHumanReport(report)
    process.stdout.write(`${output}\n`)
    if (!report.sourceSha256Unchanged) {
      process.stderr.write('Warning: source DB sha256 changed during migration (external writer/WAL checkpoint).\n')
    }
    return await flushAndExit(0)
  } catch (err) {
    process.stderr.write(`Migration failed: ${err?.message || err}\n`)
    return await flushAndExit(2)
  }
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isDirectRun) {
  runCli()
}
