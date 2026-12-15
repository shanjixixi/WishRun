# Adversarial bug audit, round 1 (#73)

Scope: the whole repository on top of the #70 / #71 / #72 / #75 merges (audit base `67e9747`, rebased onto
`0607f53` after the #79 / #80 rename landed). Method: read-only audit first, then one regression test per confirmed bug, run red on
the unmodified code, then the minimal fix. Nothing in this round refactors, adds dependencies, renames RPCs or
changes a response shape.

Severity scale: **P0** data loss / privilege escalation / deadlock; **P1** wrong behaviour; **P2** edge case or
experience. P0/P1 are fixed in this round; P2 items are reported and scheduled.

Evidence lives in `evidence/k73-adversarial-audit/` (red/green logs, mutation log, probe scripts and their output).

## 1. Coverage

| Dimension | What was read or probed | Result |
|---|---|---|
| State machine & concurrency | `state-machine.mjs` (full); `orchestrator.mjs` startBuild / hasBuildSlot / takeDispatchableQueueItem / drainTodoQueue / withTodoFinalization / mergeBuildLocked / completeTodoLocked / cancelBuild / stopAndResetTodo / deleteTodoSafely / askUser / confirmPlan / answerQuestion / requestChanges / unlockDependentTodos / handleRuntimeEvent (terminal dedupe, watchdog-stop suppression) | no new defect; see §3 |
| Persistence & migration | `db.mjs` ensureColumn block, safeParseJson users, every `JSON.parse` outside a `try` (repo-wide grep), retention cleanup, `listAttachmentReferenceColumns` / `isAttachmentReferenced` / `referencedAttachmentIds`, `deleteTodoCascade`, memory history / undo | **F1 (P0)** |
| Security & paths | `server.mjs` (all routes), `http.mjs` (Host/Origin guards, safeJoin), `local-files.mjs` (read roots, sensitive list, symlink/TOCTOU), `attachments.mjs` (load/remove/multipart/repo asset), `auth.mjs` (scrypt, cookie, limiter, proxy headers), `mcp-bridge.mjs` (token resolution, loopback guard, call timeout), `git-engine.mjs` read-only browsing (`--` / `--end-of-options` / ref checks) | **F2 (P1)**, P2-1 |
| RPC & error codes | `dispatchRpc` switch (106 cases) read end to end; live probe of 19 malformed / missing-entity inputs (`probes/probe-rpc.mjs`) | P2-2 |
| Frontend | `lib/api.js` (rpc, both SSE clients, reconnect, auth probe), `App.jsx` bootstrap + SSE + reconnect refresh, `TodoDetailDrawer.jsx` action buttons, `WorkbenchView.jsx` send path (per-topic in-flight set, draft reconcile), all `JSON.parse` call sites | no new defect; see §3 |
| Processes & resources | `gate-runner.mjs` (process group kill, timeout, abort, shim cleanup), `acp/client.mjs` (exit handling, pending rejection, dispose escalation), `session-runtime.mjs` (serial queue, single terminal event, stop/remove), `lock.mjs`, `log-retention.mjs` | P2-3 |
| CLI / cross-platform | `main.mjs` exit paths (`flushAndExit`), `auth-cli.mjs`, `cli/exit.mjs`; grep for `/usr/bin/sh` and for APIs newer than Node 22.13 | no defect |

Not covered in this round (time-boxed, listed again in §5): the 11 files under `src/harness/` (ACP and
stream-json adapters, registry, model discovery; only `src/acp/client.mjs` was read), `quota-engine.mjs` probes, `schedule-engine.mjs` cron arithmetic, and a rendered-browser pass of the
frontend.

## 2. Findings and verdicts

| ID | Verdict | Severity | Location | Status |
|---|---|---|---|---|
| F1 | real bug | P0 | `src/core/db.mjs:4148` | fixed |
| F2 | real bug | P1 | `src/auth.mjs:285` | fixed |
| P2-1 | real bug | P2 | `src/auth.mjs:213-222` | scheduled |
| P2-2 | real bug | P2 | `src/core/orchestrator.mjs` (35 `X not found` throws) | scheduled |
| P2-3 | real bug | P2 | `src/lock.mjs:132` | scheduled |
| N1–N9 | not a bug | — | see §3 | — |

### F1 (P0) Attachment reference scan skips `memory_history`; retention deletes images that "undo" restores

- **Wrong line:** `src/core/db.mjs:4148` filtered `name !== 'memory_history'` out of the schema-driven scan. The
  project rule (any text column anywhere keeps an attachment alive, never a hand-picked list) was broken by this
  one exclusion.
- **Why it matters:** `memory_history.prev_json` keeps the full previous content of a memory, and
  `undoMemoryHistory` writes it back. Edit a memory that embedded `/api/attachments/<id>`, wait past
  `retentionDays`, and the daily maintenance tick (`tickMaintenance → runRetentionCleanup`) deletes the row and
  the file. A later undo then restores a link to an image that no longer exists. `DELETE /api/attachments/<id>`
  had the same gap (200 instead of 409). Deletion is irreversible.
- **Reproduction (stable):** `probes/probe-p1.mjs` part A → `attachmentsDeleted=1`, undo restores
  `see /api/attachments/att-…`, attachment row `false`, file `false`.
- **Fix:** remove the exclusion (one line). The scan now covers `memory_history` like every other table.
- **Tests:** `test/adversarial-audit-round1.test.mjs` F1 direct (calls `isAttachmentReferenced` and
  `referencedAttachmentIds`), F1 retention (with a reverse guard: the never-referenced orphan in the same pass is
  still deleted), F1 HTTP (DELETE → 409 `ATTACHMENT_IN_USE`).
- **Side effect, deliberate:** an attachment stays referenced while any of the newest 1000 history rows mention
  it (`MEMORY_HISTORY_LIMIT`). That is the "keep rather than wrongly delete" direction the reference rule asks for.
  The existing table-driven test `attachments-markdown-copy.test.mjs` cleared its memory case with
  `deleteMemory()`, which itself writes an undoable history row; its clear step now also purges that memory's
  history rows. The change is fixture-only: on the old source the updated file is still 10/10 green
  (`mutation.txt`, third block).

### F2 (P1) Behind `--trust-proxy`, the login limiter keys on a client-controlled header value

- **Wrong line:** `src/auth.mjs:285` used `firstHeader(x-forwarded-for)`, the left-most entry. With nginx's
  standard `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for`, the left-most entry is whatever the
  client sent; the proxy appends the real peer at the end.
- **Effect:** the documented limit (5 failures per `ip|username`, then a 60 s lock) does not apply to a client
  that changes the first hop on every request. Probe: 8 consecutive wrong passwords from the same real client,
  all answered 401, never 429 (`probes/probe-p1.mjs` part B). The concurrency cap (8 scrypt runs at once) still
  bounds CPU, so this is a bypass of the brute-force limit, not a crash.
- **Fix:** key on the right-most entry (`lastForwardedHop`, the address the trusted proxy itself appended).
  `X-Forwarded-Proto` handling is unchanged.
- **Tests:** F2 direct (rotating first hop → 429 after 5), F2 reverse guards (two real clients behind the same
  proxy are limited separately; without `trustProxy` the header is ignored and the socket address is the key).
- **Not changed:** `README.md` still says the flag trusts `X-Forwarded-For`, which remains true.

### P2-1 Limiter eviction lets one IP clear its own lock

`createLoginLimiter` evicts the oldest entry when 1000 keys exist (`src/auth.mjs:216-219`), including keys that
are currently locked. The key includes the username, so one address can fail 1000 times against random usernames
and evict its own `ip|admin` lock. Probe (`probe-p2.txt`): locked before the flood `true`, after `false`. Cost to
the attacker: 1000 extra failed requests per 5 guesses; each runs scrypt, bounded by the 8-concurrent cap.
Minimal fix for scheduling: prefer evicting unlocked entries, or cap entries per IP. Not fixed here because the
cap and eviction order are part of #72's specified design and have their own test (`k72-auth.test.mjs:193`).

### P2-2 Missing entities return HTTP 500 instead of 404 / 400

Probe (`probe-rpc-errors.txt`): `get-todo-detail`, `todo-action` (valid action, unknown id), `update-project`,
`send-topic-message`, `update-topic`, `delete-memory`, `undo-memory-history` with an unknown id all answer
`500 RPC_INTERNAL_ERROR`; `project-tree` on a project without a path and `save-schedule {}` likewise. The
throws are plain `new Error('… not found')` without `status` (35 sites, most in `orchestrator.mjs`). `docs/errors.md`
describes `RPC_INTERNAL_ERROR` as the fallback for unexpected errors, so these are mislabelled, but the client
still shows the message and nothing hangs. Fixing it means touching dozens of throw sites and the first-seen
line numbers of the error registry, which is a refactor; scheduled as its own card.

### P2-3 A stale `kernel.lock` whose PID was reused blocks start-up

`acquireDataDirLock` treats any live PID as the holder (`src/lock.mjs:132`). After a crash, if the OS reuses that
PID for an unrelated process, the kernel refuses to start with `KERNEL_DATADIR_LOCKED` until someone deletes the
file. Probe: a lock naming PID 1 is reported as held. Low likelihood (PIDs cycle slowly on macOS, launchd retries
every 2 s), clear remedy in the error text. Scheduled; a fix would compare the process start time with
`acquiredAt`.

## 3. Candidates that are not bugs

| ID | Candidate | Why it is not a bug |
|---|---|---|
| N1 | `/api/messages` SSE uses `req.on('close')`, which fires when the request body ends on Node ≥ 18 | `res.on('close')` is also registered and the probe (`probe-sse-close.txt`) shows the stream stays open and receives a broadcast after 800 ms. A GET has no body, so `req` 'close' only fires on a real disconnect. |
| N2 | `unlockDependentTodos` only appends a timeline line, never starts the dependent card | Dependents wait in `todo_queue`; `withTodoFinalization` drains the queue in its `finally` after every merge/complete, and `takeDispatchableQueueItem` re-checks `getUnmetDependencies`. Unlock and start happen in the same call. |
| N3 | `deleteTodoCascade` deletes candidate attachments without the 1 h age guard used by DELETE | Candidates are only ids found in the deleted card's own rows, then checked with the full-database scan and `reuse_count = 0`; the age guard protects unsent composer uploads, which by definition are not in a card row. |
| N4 | `listDependentTodos` uses `LIKE %id%` | It is a prefilter; the result is re-filtered with `dependsOn.includes(target)`. |
| N5 | `webhook-notify.mjs:323` `JSON.parse(previous.failure_codes)` without try | The column is `NOT NULL DEFAULT '[]'` and only written by `JSON.stringify` in the same module; the SQL itself already ran `json_each` on it, which would fail first on bad JSON. |
| N6 | `db.mjs:2499` `JSON.parse(row.entry_json)` without try | Only written by `appendWorkJournal` via `JSON.stringify`; called inside `syncWorkJournal`, whose maintenance caller catches and logs. |
| N7 | MCP bridge accepts `tools/call` without a token when `requireToken` is false | `main.mjs:219` never passes `requireToken`, so the default `true` applies; the bridge listens on 127.0.0.1 only and checks loopback Host/Origin. |
| N8 | `searchProjectFiles` passes the user query after `--` to `git grep` | Verified in this repository: `git grep -n -I -F -- --version` returns content matches for the literal `--version`, so the value after `--` is the pattern and a query starting with `-` cannot become an option. Output is bounded by `limit`. |
| N9 | Drawer action buttons could double-submit | Every `runAction` button is `disabled={Boolean(busyAction)}` and `busyAction` is reset in `finally`; the composer uses a synchronous per-topic `pendingSends` ref set before the first await. |

## 4. Verification

| Check | Command | Result |
|---|---|---|
| New tests on old code | `node --test test/adversarial-audit-round1.test.mjs` | 4 fail / 1 pass (the reverse guard), `red-before-fix.txt` |
| New tests on fixed code | same | 5 / 5 pass, `green-after-fix.txt` |
| One fix reverted at a time | `git stash push -- <file>` then the same command | reverting `db.mjs` turns only F1 red; reverting `auth.mjs` turns only F2 direct red (`mutation.txt`) |
| Error registry line numbers | `node --test test/errors-registry.test.mjs` | 7 / 7 pass (no registered code moved) |
| Full gate, base `67e9747` | `npm test` | 1179 tests, 1173 pass, 0 fail, 6 skipped, rc=0 |
| Full gate, fixed | `npm test` | 1184 tests, 1178 pass, 0 fail, 6 skipped, rc=0 |
| Full gate, rebased onto `main` `0607f53` (#79/#80 rename) | `npm test` | 1185 tests, 1179 pass, 0 fail, 6 skipped, rc=0 |

The skip count (6) is unchanged.

## 5. Residual risks and schedule

1. P2-1 limiter self-eviction: schedule a card that changes eviction order, with a test that a locked key survives
   1000 other failures.
2. P2-2 HTTP status of missing entities: one card that adds `status: 404` to the `not found` throws and
   recalculates the error registry first-seen lines.
3. P2-3 PID reuse in `kernel.lock`: compare process start time with `acquiredAt` before treating the holder as alive.
4. F1 side effect: attachments referenced only by history are kept until that history row ages out of the newest
   1000. Disk use grows by at most those images; no automatic trim of history is added here.
5. Not audited this round: the 11 `src/harness/` files, `quota-engine.mjs`, `schedule-engine.mjs`
   cron arithmetic, and a real-browser pass (no frontend file was changed, so no rendering evidence is attached).
