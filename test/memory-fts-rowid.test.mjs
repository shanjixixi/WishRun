// @tier integration @area knowledge
// Keeping the memory index up to date must not poison the kernel's database connection.
// FTS5 stores a contentless delete as a tombstone page with a rowid of 2^53 or more, and SQLite reports that as the
// connection's last_insert_rowid. On Node 26 every later run() that inserts nothing then throws ERR_OUT_OF_RANGE.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openCoreDb } from '../src/core/index.mjs'
import { hasFts5 } from './helpers/fts5.mjs'
import { tempDir } from './helpers/temp-dir.mjs'

// Without FTS5 (Node 22.13) there is no index and no tombstone page. The same steps then check only that the kernel
// reports the fallback and that ordinary writes work; they cannot show the error above there.
const FTS5 = hasFts5()
const indexStatus = documents => (FTS5
  ? { available: true, reason: '', documents }
  : { available: false, reason: 'no such module: fts5', documents: 0 })

const ids = Array.from({ length: 24 }, (_, i) => `mem-${String(i).padStart(2, '0')}`)

function seeded(t) {
  if (!FTS5) t.diagnostic('SQLite without FTS5: the fallback and ordinary writes are checked, the tombstone page is not')
  const { root, defer } = tempDir(t, 'ic-fts-rowid-')
  const state = { file: join(root, 'infinite-code.sqlite'), open: () => (state.db = openCoreDb({ dataDir: root })) }
  state.open()
  defer(() => state.db.close())
  for (const id of ids) {
    state.db.saveMemory({ id, scope: 'project', scopeId: 'proj-a', category: 'pitfall', title: `渲染锁 ${id}`, content: '用 HARBOR_RENDER_SLOTS 调整槽位。' })
  }
  state.db.rebuildMemoryFts() // a single segment: from the second delete on, only its tombstone page is written
  return state
}

function healthy(db, documents, label) {
  // An ordinary kernel write the index does not watch: run() reports last_insert_rowid without having set it.
  const { changes } = db.db.prepare('UPDATE memories SET updated_at = updated_at WHERE id = ?').run(ids[0])
  assert.equal(changes, 1, label)
  assert.deepEqual(db.memoryFtsStatus(), indexStatus(documents), label)
}

test('archiving memories one after another keeps the index in use', t => {
  const { db } = seeded(t)
  healthy(db, 24, 'seeded')
  for (const [i, id] of ids.slice(1, 9).entries()) {
    db.setMemoryArchived(id)
    healthy(db, 23 - i, `archived ${id}`)
  }
})

test('an open that clears out entries leaves the connection writable', t => {
  const state = seeded(t)
  state.db.close()
  const other = new DatabaseSync(state.file)
  other.exec(`UPDATE memories SET archived_at = 1 WHERE id IN ('${ids.slice(1, 9).join("','")}')`)
  other.close()
  healthy(state.open(), 16, 'reopened')
})
