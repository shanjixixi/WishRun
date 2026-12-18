// #187 Run-log table: the run rows of a card (role 'run', src/shared/run-log.mjs) live in todo_run_log, one SQL row
// per entry, instead of inside todos.build_chat_json.
//
// Why: a card row carries its diff and conversation JSON (~55 KB in production) and SQLite rewrites the whole row on
// every change. The run log grew that row by up to 240 entries and was appended every 1.5 s while a card ran, so each
// flush rewrote ~100 KB. Here a flush inserts a few small rows and never touches the card row; every other card
// write (updateTodo, timeline, phase) rewrites a row that no longer contains the run log.
//
// Layout
//   todos.build_chat_json   the conversation rows only (role user / assistant / …), same JSON array as before
//   todo_run_log            (todo_id, pos) → entry_json, removed with the card (ON DELETE CASCADE). `pos` is the
//                           append order inside the card. A plain table with (todo_id, pos) as its unique index, not
//                           one clustered by card (WITHOUT ROWID): that form keeps at most ~1 KB of a row in the
//                           b-tree page and gives every longer row (a text row can reach 6 KB) a 4 KB overflow page
//                           of its own. Measured on the same rows with 5 % / 30 % / 100 % of them over 1 KB, the
//                           clustered file was 1.2× / 1.6× / 2.2× the size and a flush wrote 1.2× / 1.4× / 1.6× the
//                           WAL pages, while reading a card stayed within 10 % either way.
//     entry_json = '{…}'    one run row, byte for byte the JSON the row had inside build_chat_json. Kept whole
//                           rather than split into columns: a row distinguishes `ms: null` from a missing `ms`, and
//                           key order is part of the JSON the API returns; neither survives a column round trip.
//     entry_json IS NULL    marker: «a conversation row sits here». buildChat interleaves both kinds in append
//                           order (a note sent mid-run lands between run rows whose `at` is older), so the position
//                           is stored, not derived from timestamps. Markers pair with the conversation rows from the
//                           newest backwards; conversation rows older than the first run row need no marker.
//   seq / at / type / src / run_id / call_id / tool / status / text are VIRTUAL generated columns over entry_json:
//   queryable, never stored, cannot drift from the row. SQLite evaluates them when a row is written (about 1 µs a
//   row), so text that is not JSON is refused by the table itself.
//
// A card row that still holds run rows («not split»: a database from before #187, or a row an older build wrote
// after a rollback) is read as before and split by the migration at the next open, or by the first write that
// appends to it, whichever comes first. This build never adds table rows to such a card without splitting it, so
// table rows next to an unsplit row can only be older than the run rows in the row; mergeBuildChat relies on that.
//
// Reading (mergeBuildChat) returns exactly the list the single JSON array used to hold; the two caps
// (MAX_CHAT_ENTRIES / MAX_RUN_LOG_ENTRIES, clampBuildChat) are enforced on write as before, so the table holds at
// most 240 run rows + 24 markers per card.
import { RUN_LOG_ROLE } from '../shared/run-log.mjs'
import { MAX_CHAT_ENTRIES, MAX_RUN_LOG_ENTRIES } from './diff-budget.mjs'

export const RUN_LOG_TABLE = 'todo_run_log'
export const RUN_LOG_PENDING_INDEX = 'idx_todos_chat_unsplit'
// Cards whose build_chat_json still holds run rows (a database from before #187, or one an older build wrote to
// after a rollback). The partial index is empty once they are moved, so the check at every open costs nothing, and
// SQLite keeps it current whichever build writes the row. Must stay textually identical in the index and the query.
const PENDING_WHERE = `instr(build_chat_json, '"role":"${RUN_LOG_ROLE}"') > 0`

const virtual = (name, type, path) => `${name} ${type} GENERATED ALWAYS AS (json_extract(entry_json, '$.${path}')) VIRTUAL`
export const RUN_LOG_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS ${RUN_LOG_TABLE} (
    todo_id TEXT NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
    pos INTEGER NOT NULL,
    entry_json TEXT,
    ${virtual('seq', 'INTEGER', 'seq')},
    ${virtual('at', 'INTEGER', 'at')},
    ${virtual('type', 'TEXT', 'type')},
    ${virtual('src', 'TEXT', 'src')},
    ${virtual('run_id', 'TEXT', 'runId')},
    ${virtual('call_id', 'TEXT', 'callId')},
    ${virtual('tool', 'TEXT', 'name')},
    ${virtual('status', 'TEXT', 'status')},
    ${virtual('text', 'TEXT', 'text')},
    PRIMARY KEY (todo_id, pos)
  );
  CREATE INDEX IF NOT EXISTS ${RUN_LOG_PENDING_INDEX} ON todos(id) WHERE ${PENDING_WHERE};
`

/** Same test clampBuildChat uses to tell the two budgets apart. */
export const isRunRow = entry => entry?.role === RUN_LOG_ROLE

const EMPTY = Object.freeze([])

/**
 * buildChat as stored before #187: the rows of todos.build_chat_json (`stored`) and the table rows of the card
 * (`slots`, in pos order; null = marker) interleaved in append order. Without table rows it is `stored` itself.
 * `stored` is the conversation rows; if the row was not split yet, everything from its first run row on was
 * appended after the table rows and follows them.
 */
export function mergeBuildChat(stored, slots) {
  if (!slots || !slots.length) return stored
  const all = Array.isArray(stored) ? stored : []
  const cut = all.findIndex(isRunRow)
  if (cut >= 0) return [...mergeBuildChat(all.slice(0, cut), slots), ...all.slice(cut)]
  const list = all
  let marks = 0
  for (const slot of slots) if (slot === null) marks += 1
  // Markers pair with the newest conversation rows. More markers than rows (the row list was cut from outside):
  // the oldest markers have nothing left to place.
  const lead = Math.max(0, list.length - marks)
  let stale = Math.max(0, marks - list.length)
  const out = list.slice(0, lead)
  let next = lead
  for (const slot of slots) {
    if (slot !== null) out.push(slot)
    else if (stale > 0) stale -= 1
    else out.push(list[next++])
  }
  return out
}

// "3,4,7" strictly ascending?
function ascending(csv) {
  let prev = -1
  let cur = 0
  for (let i = 0; i <= csv.length; i += 1) {
    const c = i < csv.length ? csv.charCodeAt(i) : 44
    if (c === 44) {
      if (cur <= prev) return false
      prev = cur
      cur = 0
    } else {
      cur = cur * 10 + (c - 48)
    }
  }
  return true
}

/** Statements over todo_run_log for one connection. The table must exist (RUN_LOG_SCHEMA_SQL). */
export function createRunLogStore(db) {
  // One result row per card: SQLite concatenates the entries and JS parses once, as it did with the single JSON
  // column. The range scan on the primary-key index yields pos order; `p` proves it (an aggregate without ORDER BY
  // promises no order, and its ORDER BY form sorts through a temp b-tree on every read).
  const AGG = "group_concat(pos, ',') AS p, group_concat(COALESCE(entry_json, 'null'), ',') AS j"
  const readOne = db.prepare(`SELECT ${AGG} FROM ${RUN_LOG_TABLE} WHERE todo_id = ?`)
  const readMany = db.prepare(`SELECT todo_id, ${AGG} FROM ${RUN_LOG_TABLE} WHERE todo_id IN (SELECT value FROM json_each(?)) GROUP BY todo_id`)
  const readRows = db.prepare(`SELECT entry_json FROM ${RUN_LOG_TABLE} WHERE todo_id = ? ORDER BY pos`)
  const topPos = db.prepare(`SELECT MAX(pos) AS top FROM ${RUN_LOG_TABLE} WHERE todo_id = ?`)
  const insert = db.prepare(`INSERT INTO ${RUN_LOG_TABLE} (todo_id, pos, entry_json) VALUES (?, ?, ?)`)
  // First statement of a flush: takes the write lock, places the row after the card's last one and inserts nothing
  // when the card is gone.
  const insertNext = db.prepare(`
    INSERT INTO ${RUN_LOG_TABLE} (todo_id, pos, entry_json)
    SELECT t.id, COALESCE((SELECT MAX(pos) FROM ${RUN_LOG_TABLE} WHERE todo_id = t.id), 0) + 1, ? FROM todos t WHERE t.id = ?
    RETURNING pos
  `)
  const clear = db.prepare(`DELETE FROM ${RUN_LOG_TABLE} WHERE todo_id = ?`)
  // Answered from the partial index alone (empty once every card is split); the card row is not read.
  const unsplit = db.prepare(`SELECT 1 AS hit FROM todos INDEXED BY ${RUN_LOG_PENDING_INDEX} WHERE id = ? AND ${PENDING_WHERE}`)
  // Keep the newest N rows of one kind: delete from the row N places behind the newest on down.
  const evict = kind => db.prepare(`
    DELETE FROM ${RUN_LOG_TABLE} WHERE todo_id = ? AND entry_json ${kind} AND pos <= (
      SELECT pos FROM ${RUN_LOG_TABLE} WHERE todo_id = ? AND entry_json ${kind} ORDER BY pos DESC LIMIT 1 OFFSET ?)
  `)
  const evictRuns = evict('IS NOT NULL')
  const evictMarkers = evict('IS NULL')

  function parse(todoId, row) {
    if (!row || row.j === null || row.j === undefined) return EMPTY
    if (ascending(String(row.p))) {
      try { return JSON.parse(`[${row.j}]`) } catch {}
    }
    // Out of order or one unreadable row: read row by row; a row that does not parse is left out.
    const out = []
    for (const r of readRows.all(todoId)) {
      if (r.entry_json === null) { out.push(null); continue }
      try { out.push(JSON.parse(r.entry_json)) } catch {}
    }
    return out
  }

  /** Table rows of one card in pos order (run row objects, null = marker). */
  function slots(todoId) {
    return parse(todoId, readOne.get(todoId))
  }

  /** The same for many cards in one query: Map(todoId → slots), cards without rows are absent. */
  function slotsOf(todoIds) {
    const out = new Map()
    if (!todoIds.length) return out
    for (const row of readMany.all(JSON.stringify(todoIds))) out.set(row.todo_id, parse(row.todo_id, row))
    return out
  }

  /**
   * Writes `entries` (buildChat rows in order, both kinds) behind the card's existing table rows, or as its only
   * rows with `replace`. A run row becomes a table row; a conversation row becomes a marker, unless the card has no
   * table row yet (then it simply precedes them all). The caller stores the conversation rows themselves and runs
   * inside its own transaction.
   */
  function write(todoId, entries, { replace = false } = {}) {
    if (replace) clear.run(todoId)
    let top = replace ? 0 : Number(topPos.get(todoId)?.top || 0)
    for (const entry of entries) {
      if (isRunRow(entry)) insert.run(todoId, top += 1, JSON.stringify(entry))
      else if (top > 0) insert.run(todoId, top += 1, null)
    }
  }

  /** Both caps after an append (clampBuildChat keeps the newest rows of each kind; so does this). */
  function trim(todoId) {
    evictRuns.run(todoId, todoId, MAX_RUN_LOG_ENTRIES)
    evictMarkers.run(todoId, todoId, MAX_CHAT_ENTRIES)
  }

  /** Does the card row still hold run rows (see «not split» above)? */
  function pending(todoId) {
    return Boolean(unsplit.get(todoId))
  }

  /**
   * Appends run rows only; false when the card does not exist. Atomic, safe inside an open transaction. The first
   * statement is the insert, so the write lock is taken before anything is read. Not for a pending card.
   */
  function appendRuns(todoId, rows) {
    db.exec('SAVEPOINT run_log_append')
    try {
      let stored = true
      let top = 0
      for (const row of rows) {
        if (top > 0) { insert.run(todoId, top += 1, JSON.stringify(row)); continue }
        const first = insertNext.get(JSON.stringify(row), todoId)
        if (!first) { stored = false; break }
        top = Number(first.pos)
      }
      if (stored && top > 0) evictRuns.run(todoId, todoId, MAX_RUN_LOG_ENTRIES)
      db.exec('RELEASE run_log_append')
      return stored
    } catch (err) {
      try { db.exec('ROLLBACK TO run_log_append; RELEASE run_log_append') } catch {}
      throw err
    }
  }

  /** Run rows + markers of one card as stored (pos, entry_json), for backups. */
  function rawRows(todoId) {
    return db.prepare(`SELECT todo_id, pos, entry_json FROM ${RUN_LOG_TABLE} WHERE todo_id = ? ORDER BY pos`).all(todoId)
  }

  return { slots, slotsOf, write, trim, pending, appendRuns, rawRows }
}

const parseList = raw => { try { const v = JSON.parse(raw); return Array.isArray(v) ? v : null } catch { return null } }

/**
 * Moves the run rows still inside todos.build_chat_json into todo_run_log. Runs at every open of the core
 * database; after the first pass the pending index is empty and nothing is read.
 *  - One transaction: either every pending card is moved or none is; a failure leaves the rows where they were.
 *  - Layout only: buildChat reads the same before and after (nothing is clamped, updated_at is not touched).
 *  - Repeatable: a moved card no longer matches. Run rows an older build appended to build_chat_json after a
 *    rollback are moved behind the card's table rows on the next open.
 *  - Not required for the kernel to work: an unsplit card reads the same, and the first append splits it
 *    (db.mjs writeTodo), so a failed pass only postpones the move.
 * Returns { cards, rows } actually moved.
 */
export function migrateRunLogRows(db, store = createRunLogStore(db)) {
  const pending = db.prepare(`SELECT id FROM todos WHERE ${PENDING_WHERE}`).all().map(r => r.id)
  const moved = { cards: 0, rows: 0 }
  if (!pending.length) return moved
  const read = db.prepare('SELECT build_chat_json FROM todos WHERE id = ?')
  const setConv = db.prepare('UPDATE todos SET build_chat_json = ? WHERE id = ?')
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const id of pending) {
      const stored = parseList(read.get(id)?.build_chat_json)
      if (!stored || !stored.some(isRunRow)) continue // the text only looks like a run row (nested value); nothing to move
      const chat = mergeBuildChat(stored, store.slots(id))
      // The card row first: its freed pages are reused by the table rows written next.
      setConv.run(JSON.stringify(chat.filter(entry => !isRunRow(entry))), id)
      store.write(id, chat, { replace: true })
      moved.cards += 1
      moved.rows += chat.reduce((n, entry) => n + (isRunRow(entry) ? 1 : 0), 0)
    }
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    throw err
  }
  return moved
}

/**
 * The reverse layout change, for rolling back to a build from before #187: every card's table rows go back into
 * build_chat_json (the list buildChat returns) and the table is emptied. One transaction. A build with this module
 * moves them out again at its next open. Returns { cards, rows }.
 */
export function restoreRunLogRows(db, store = createRunLogStore(db)) {
  const ids = db.prepare(`SELECT DISTINCT todo_id AS id FROM ${RUN_LOG_TABLE}`).all().map(r => r.id)
  const restored = { cards: 0, rows: 0 }
  if (!ids.length) return restored
  const read = db.prepare('SELECT build_chat_json FROM todos WHERE id = ?')
  const setChat = db.prepare('UPDATE todos SET build_chat_json = ? WHERE id = ?')
  const clear = db.prepare(`DELETE FROM ${RUN_LOG_TABLE} WHERE todo_id = ?`)
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const id of ids) {
      const row = read.get(id)
      const slots = store.slots(id)
      if (row) {
        setChat.run(JSON.stringify(mergeBuildChat(parseList(row.build_chat_json) || [], slots)), id)
        restored.cards += 1
        restored.rows += slots.reduce((n, slot) => n + (slot === null ? 0 : 1), 0)
      }
      clear.run(id)
    }
    db.exec('COMMIT')
  } catch (err) {
    try { db.exec('ROLLBACK') } catch {}
    throw err
  }
  return restored
}
