// Shared SQLite `dbstat` virtual-table helpers for tests.
// Node 22.13's bundled SQLite 3.47.2 omits ENABLE_DBSTAT_VTAB, while newer Node 22 builds compile it in.
// Keep all test-side `dbstat` queries behind this module so no test queries `dbstat` without probing first.

function unwrapSqlite(db) {
  const sqlite = typeof db?.prepare === 'function' ? db : db?.db
  if (typeof sqlite?.prepare !== 'function') {
    throw new TypeError('dbstat helper requires a DatabaseSync or openCoreDb handle')
  }
  return sqlite
}

/**
 * Probe whether the SQLite `dbstat` virtual table is available on `db`.
 * Executes `SELECT 1 FROM dbstat LIMIT 1` and returns `false` on any SQLite error.
 * Accepts either a raw `DatabaseSync` instance or an `openCoreDb()` handle (`{ db }`).
 *
 * @param {{ prepare?: Function, db?: { prepare?: Function } }} db
 * @returns {boolean}
 */
export function hasDbstat(db) {
  const sqlite = unwrapSqlite(db)
  try {
    sqlite.prepare('SELECT 1 FROM dbstat LIMIT 1').all()
    return true
  } catch {
    return false
  }
}

/**
 * Sum on-disk page bytes (`SUM(pgsize)`) across the given table(s) and their indexes via `dbstat`.
 * Callers must check `hasDbstat(db)` before calling this helper.
 *
 * @param {{ prepare?: Function, db?: { prepare?: Function } }} db
 * @param {string | string[]} tableNames
 * @returns {number}
 */
export function dbstatTableBytes(db, tableNames) {
  const sqlite = unwrapSqlite(db)
  const names = Array.isArray(tableNames) ? tableNames : [tableNames]
  if (names.length === 0) return 0
  const placeholders = names.map(() => '?').join(', ')
  const row = sqlite.prepare(
    `SELECT SUM(pgsize) AS b FROM dbstat WHERE name IN (SELECT name FROM sqlite_master WHERE tbl_name IN (${placeholders}))`,
  ).get(...names)
  return Number(row?.b || 0)
}
