# WishRun

English | [简体中文](README.md)

**Wish it. Run it.**<br>
<sub>念起，即行。</sub>

WishRun sets up **a one-person AI engineering team** on your machine: several Agents break down requirements, split the coding, run the tests and review each other independently, while you sign off on delivery. From idea to project, one WishRun does it.

`No third-party backend dependencies`　`Harness-agnostic`　`Isolated worktrees in repo mode`　`Cross-engine independent review`

> The detailed documentation under `docs/` is currently written mainly in Chinese. The links below point to those documents.

![Light-mode workbench: starred Star Atlas topics on the left, six task cards spread across four lanes on the right](docs/assets/readme/board-light.png)

<sub>Demo data is fictional. Discuss requirements with the Lead on the left and track tasks from To do to Done on the right.</sub>

[Quick start](#quick-start) · [Feature overview](#feature-overview) · [Task acceptance](#task-acceptance) · [Brand and visuals](#brand-and-visuals) · [Documentation index](#documentation-index)

## What it is / what it isn't

WishRun is a **local, single-user, multi-Agent autonomous coding workbench**. You state the goal in a topic, add constraints and check progress, while the Lead splits the work into cards and dispatches them. When a trade-off needs your judgment, a task can pause and wait for your answer. When you add a project, you first choose how it works.

- In **Git repository (`repo`) mode**, the Developer implements each code card in its own worktree, and the Reviewer can give a verdict on a specific commit.
- In **folder (`workspace`) mode**, Agents work directly in the chosen directory and never create a worktree, even if the directory contains `.git`. Code cards are accepted by their list of changed files, without worktree isolation or the safety of Git merge and rollback.

Who it is for:

- **AI founders**: just wish for what you want, no tech jargon. The chief asks to fill in the edges, then runs the whole project.
- **Solo developers**: drop wish cards, let DeepSeek, Qoder, Claude and Codex work in parallel, and wake up to review.
- **Maintainers**: a wish is not a blind run. Isolated branches, deterministic test gates and SHA-bound independent review keep main safe at speed.

Take the Star Atlas in the screenshot as an example. "Remember the last viewed sky region" can move forward alongside the gesture research. "Add an empty state to the favorites list" depends on the favorites filter, so it waits for the upstream card to finish. Open the filter card to check which files changed, whether the tests passed and which commit the review covers.

The workbench is not a SaaS. It offers no cloud multi-user collaboration and bundles no model subscription. Orchestration, session records and the task database stay on your machine, and the actual inference comes from external engines you configure and sign in to. When you use remote models, decide which code you can hand over according to the data policies of the engine and the provider.

## Feature overview

| Feature | Usage | UI or implementation |
| --- | --- | --- |
| Four-lane board | Track cards across "To do", "In progress", "Attention" and "Done". Cards fly between columns, and fade in when reduced motion is on. Hover the "Board" label with a mouse, or tap it on a phone, to see a summary. | [Light board](docs/assets/readme/board-light.png) |
| Task cards | New cards can be code `code`, Q&A `question`, writing `content` or deploy `deploy`. The kernel also accepts research `research` and ops `ops`. | [New card](frontend/src/components/CreateTodoModal.jsx) · [Kind definitions](src/core/text-deliverable.mjs) |
| Dependencies and concurrency | Name prerequisite cards with `dependsOn` in RPC or `depends_on` in MCP. A build is dispatched only after its prerequisites finish and a slot is free. | [Orchestrator](src/core/orchestrator.mjs) |
| Isolated Git worktree | In `repo` mode every code card has its own branch and working directory, and changes can be inspected file by file. | [Diff tab](docs/assets/readme/card-diff.png) |
| Deterministic test gate | A code card runs the project's configured test command in its own worktree or the chosen folder, and records the exit code, duration and an output summary. | [Gate runner](src/core/gate-runner.mjs) |
| Cross-engine independent review | The Reviewer can use a different engine from the Developer. For `repo` code cards the verdict is bound to a commit, and a regular merge checks HEAD and uncommitted changes. | [Card overview](docs/assets/readme/card-detail.png) |
| Auto-merge | `repo` projects can merge automatically after approval, and auto-merges in the same repository run one at a time. Deployments that require human approval still need confirmation. | [Merge logic](src/core/orchestrator.mjs) |
| Multiple engines | Command-line engines from the ACP and stream-json families plug in through Harness manifests, and the adapter is chosen per session. | [Engine list](harnesses/README.md) |
| Agent team and models | Configure preferred and fallback models for the Lead, Developer and Reviewer. Reasoning levels follow the capabilities each model reports. | [Model picker](docs/assets/readme/composer-model.png) |
| Topics and the Lead | Each topic keeps its conversation, brief and linked tasks. With AUTO on, card progress can wake the Lead to keep going. | [Lead workspace](frontend/src/components/WorkbenchView.jsx) |
| Shared knowledge base | With memory enabled, a new session loads the active global, current-project and current-Agent memories within a budget. You can read the source text and merge duplicate entries. | [Knowledge base](frontend/src/components/DocsMemoriesView.jsx) · [Memory home](src/core/memory-home.mjs) |
| External notifications | Under "Settings → Notifications", enable the Feishu custom bot or ServerChan (enter a SendKey to push to WeChat). Both channels share the event switches: decision needed, build failed, gate failed, merge failed, merged or deployment approval. | [Notifications and dedup](docs/ARCHITECTURE.md#外部通知) · [ServerChan channel](docs/notifications-serverchan.md) |
| Schedules | Under "Schedules", set one-off, hourly, daily or weekly triggers in Beijing time. A trigger can start a task card or send a wake-up message to a topic. When a topic has AUTO off, the message is only recorded. | [Schedule form](frontend/src/components/SchedulesView.jsx) · [Schedule engine](src/core/schedule-engine.mjs) |
| Quota monitoring and diagnostics | Detects quota sources that can be added on this machine and refreshes usage per source. See why dispatching paused under "Quota & usage → Quota pauses → Pause history", and check the runtime environment under "Settings → Advanced & diagnostics". | [Quota & usage](frontend/src/components/QuotaView.jsx) · [Advanced & diagnostics](frontend/src/components/SettingsView.jsx) |
| Optional login and security boundary | Listens on the local machine only by default. Single-user login can be enabled, and the MCP bridge always stays on the loopback address. | [Security policy](SECURITY.md) |

## Task acceptance

In **Git repository (`repo`) mode**, open a code card's "Overview & checks". The SHA next to the independent review verdict identifies the commit the review covers. If the worktree has uncommitted changes or HEAD has moved, a regular merge cannot reuse the earlier approval.

When checking the gate, read the summary, the output and the exit code together. Both modes can run the project tests. Without a test command, the summary shows `Skipped`, and `exit=0` then means the gate was skipped. In folder mode, accept the work by its list of changed files.

![Star Atlas favorites task detail showing the Developer, the Reviewer, a commit-bound review verdict and the test gate](docs/assets/readme/card-detail.png)

<sub>Demo data is fictional. The review verdict is an example; the gate output comes from tests actually run in a temporary repository.</sub>

Switch to "Diff" to compare the implementation and the tests of the same card. Here a favorites filter is added, with checks for an empty list, favorites only, and restoring the full list.

![Diff tab of the same task card, expanding the filter function and its test file](docs/assets/readme/card-diff.png)

<sub>Demo data is fictional. The diff of both files comes from a temporary Git worktree.</sub>

## Switching models in a topic

Click the model name in the Lead's input box to search models or filter by provider. If the results include the current model, it and its engine group are pinned to the top, while the Agent's fallback order stays unchanged. The switch takes effect on the next turn and does not interrupt a running session. Reasoning levels keep the upstream English values, and `default` is available when a model reports none.

![Model picker in a Lead session: the current fallback model sky-pro is pinned to the top, with reasoning levels high, medium, low and xhigh](docs/assets/readme/composer-model.png)

<sub>Demo data is fictional. After searching for sky, the current model labeled "Fallback #2" still ranks first.</sub>

## Quick start

You need **Node.js ≥ 22.13**, npm and Git. The backend uses only Node.js built-in modules and the Git CLI. Frontend dependencies are installed separately in `frontend/`; the repository root needs no `npm install`.

macOS is the primary development platform. The `launchd` service guide applies only to macOS. CI runs only on Linux (`ubuntu-latest`).

**Windows support is best-effort.** WishRun retains its Windows compatibility code. CI no longer tests Windows.

On Windows, after installing frontend dependencies, run `npm run init` in PowerShell and start WishRun with `node main.mjs` or `npm start`. The engine CLI must itself support Windows. Use Git Bash or WSL for `scripts/*.sh` and the temporary directory example below. There is no Windows service setup guide.

```bash
npm ci --prefix frontend
npm run init
npm start
```

Open `http://127.0.0.1:47100` in a browser. `web/dist/` is built on demand at startup.

WishRun checks GitHub Releases after startup and every 24 hours thereafter. When a new version is available, click the sidebar notice to open the release page. Go to "Settings → General → Version updates" to check now or turn checks off. WishRun caches the result and never downloads updates or rewrites source files automatically. To update, run `git pull` in the source directory and restart WishRun.

To just try the UI, install the frontend dependencies and start with a temporary directory, so your existing tasks and topics stay untouched.

```bash
demo_home=$(mktemp -d) && INFINITE_CODE_HOME="$demo_home" node main.mjs --no-engine --data-dir "$demo_home/data"
```

### Run your first code card

1. Install and sign in to the CLI of your choice by following the [engine guide](harnesses/README.md). Under "Agent team", choose an engine and a model for the Lead, the Developer and the Reviewer. The default engine is `hermes-acp`.
2. For a first try, use a temporary Git repository. In the sidebar choose "New → New project → Local repo", and confirm the default main branch, the dedicated Developer, the Reviewer and the project test command. Leaving the test command empty at creation may let it be detected automatically.
3. Choose "New → New topic" and give the Lead a small change with checkable acceptance criteria. If you want to accept it yourself, tell the Lead explicitly: "after the review passes, wait for my confirmation before merging".

Projects have the kernel's "Merge automatically after approval" off by default. **Turning this switch off does not enforce manual approval.** New topics have AUTO on by default, and the Lead can still call `merge_build` to merge after the review passes.

### Initialization and diagnostics

`npm run init` is safe to repeat and creates `~/.infinite-code/{data,logs,workspace}` by default. `npm run doctor` checks the environment read-only. To self-check before the first start, run `npm run build:web` to produce the frontend build first.

**`--no-engine` and `--rpc` still run startup recovery.** Even a single `get-diagnostics` call may make the kernel mark interrupted tasks as failed, reset topic run states, or restore queue entries. A one-off RPC also takes the data directory lock, so stop any service that uses the same directory first.

```bash
node main.mjs --init --json
node main.mjs --doctor --json
node main.mjs --no-engine --rpc get-diagnostics
```

## Core architecture

One Node.js process hosts the workbench, task orchestration and sessions. External engines receive tasks through adapters and call kernel tools through a separate MCP identity per session.

```text
Browser          frontend/ → web/dist/     React 19 + esbuild
   ↕ HTTP / SSE
Server           src/server.mjs            static assets, RPC, session streams and file browsing
   ↕
Orchestration    src/core/                 SQLite state machine, queue, worktrees, gates, review and merge
   ↕                                       infinite-code.sqlite stores projects, topics and tasks
Sessions         src/session-runtime.mjs   kernel.sqlite stores sessions and run history
   ↕             src/mcp-bridge.mjs        loopback HTTP MCP bridge that verifies the caller of each tool call per session
Adapters         src/harness/registry.mjs  loads harnesses/*/harness.json
   ↕             src/harness/{acp,stream-json}/adapter.mjs
External procs   coding engine CLIs        11 ACP + 4 stream-json
```

The 15 manifests in the registry describe the engines that can be plugged in; actual availability depends on local installation and sign-in. See the [multi-engine audit](docs/engine-audit.md).

Requests within one session run serially, and every run emits its final state exactly once. A tool call handle has a budget of **120 seconds**. The project test gate is timed separately: 300 seconds by default, configurable per project from 30 to 3600 seconds, or 0 to inherit. See the [runtime invariants](docs/ARCHITECTURE.md#关键运行期不变量).

## Brand and visuals

**Wish it. Run it.** (念起，即行。)

Wish-first entry with 30 years of big-tech engineering delivery. Not sure how to write a spec? The AI chief interviews your wild idea, sharpens it, and ships launchable code. WishRun gives a single developer an "AI engineering team". In **Git repository (`repo`) mode**, code cards are isolated per task, you can verify the test output and the commit a review covers, and you can roll back with Git yourself after a merge.

The [star-ring logo](web/logo.svg) comes with its own light backing plate. Use it as is on light backgrounds; on dark backgrounds keep the plate and outer rim so the outline stands out. When it should follow the text color, inline the [monochrome version](web/logo-mono.svg), whose color is controlled by `currentColor`. The [planet icon](frontend/src/components/BrandIllustrations.jsx) inside the workbench follows the theme colors.

| Brand design reference | Usage |
| --- | --- |
| Cream `#FCFFE7` × leaf green `#67B970` | Cream is kept for large background areas; leaf green is for buttons, selected states and accent blocks. Text on a green fill must be dark. |
| Text | Body text uses ink green `#16261A`, secondary text uses `#4E6B55`. Avoid setting body text in leaf green on cream. |
| Dark mode | Background `#10190F`, card surface `#17231A`, text `#F3F8E0`. Neutrals keep a warm or green tint; pure white and pure black are not used. |
| Typography and space | Headings use a serif face, body text a sans-serif face. Large containers have a 16px radius, controls 8–12px, and layers are separated by soft warm shadows and generous whitespace. |

The brand name exists only in English, `WishRun`, and all UI copy comes from the i18n `brand.*` keys. The package name, repository directory, MCP server name, the `INFINITE_CODE_*` environment variable prefix and the `~/.infinite-code` data directory keep the original identifier `infinite-code`, so the rename does not affect existing data or scripts.

The UI uses the [Moon palette](frontend/src/lib/theme.js) by default. The first screenshot and the one below show its light and dark themes; the actual colors are defined in the [theme styles](frontend/src/styles/tokens.css).

![Dark board with the Star Atlas favorites conversation and four-lane task progress on one screen](docs/assets/readme/board-dark.png)

<sub>Demo data is fictional. The dark board uses the same tasks as the light one at the top.</sub>

## Command-line flags and environment variables

| Flag or environment variable | Default | Description |
| --- | --- | --- |
| `INFINITE_CODE_HOME` | `~/.infinite-code` | Root directory for data, logs and the workspace |
| `--host` / `INFINITE_CODE_HOST` | `127.0.0.1` | HTTP listen address; setting `0.0.0.0` explicitly listens on all IPv4 interfaces |
| `--allowed-hosts` / `INFINITE_CODE_ALLOWED_HOSTS` | empty | Comma-separated extra host names, merged with the Host allowlist in Settings. Add a custom domain here to access through it; allowlist changes in Settings take effect after a restart |
| `--port` / `INFINITE_CODE_PORT` | `47100` | HTTP workbench port |
| `--mcp-port` / `INFINITE_CODE_MCP_PORT` | `port + 1` | The MCP bridge listens on `127.0.0.1` only. If the HTTP port is 0, MCP also defaults to 0 and the OS assigns a port |
| `--data-dir` / `INFINITE_CODE_DATA_DIR` | `~/.infinite-code/data` | Directory for the two SQLite databases and the worktrees |
| `--workspace` / `INFINITE_CODE_WORKSPACE` | `~/.infinite-code/workspace` | Default working directory for sessions |
| `--harness` / `INFINITE_CODE_HARNESS` | `hermes-acp` | Registered Harness ID or engine name, see the [engine list](harnesses/README.md) |
| `--no-build-web` / `INFINITE_CODE_SKIP_WEB_BUILD=1` | off | Skip the automatic build before startup; only warn if the build is missing or stale |
| `--no-engine` | off | Mount no external engine adapter and do not listen on the MCP bridge. [Startup recovery](#initialization-and-diagnostics) still runs, so use a temporary data directory to try the UI |
| `--rpc <name> [--input '<json>']` | none | Run [startup recovery](#initialization-and-diagnostics), call one workbench RPC, print JSON and exit, without listening on the MCP bridge |
| `--init [--json]` | off | Idempotently initialize the directories |
| `--doctor [--json]` | off | Read-only self-check of Node.js, the build output, the data directory, the registry and the CLIs |
| `--check-update [--json]` | off | Check once for a stable release if checks are enabled. Skips the frontend build and service startup. Exits with 1 if the check fails |
| `--set-password [--username <name>] [--enable-auth]` | off | Set the password and invalidate old sessions. The password is read only from stdin or `IC_PASSWORD`; in a terminal it is entered twice without echo. Passing a password on the command line is refused with exit code 2 |
| `--disable-auth` | off | If you forget the password, turn off login locally; the username and password hash are kept |
| `--trust-proxy` / `INFINITE_CODE_TRUST_PROXY=1` | off | Trust the proxy's `X-Forwarded-Proto` and `X-Forwarded-For`; enable only behind a trusted proxy |

## Development and testing

```bash
npm ci --prefix frontend
npm run build:web
node --check main.mjs
npm test
node scripts/redact-evidence.mjs
```

`web/dist/` is not committed. The [build check](scripts/ensure-web-dist.mjs) runs before the kernel starts listening and in the `pretest` step of `npm test`. When `index.html`, `app.js` or `app.css` is missing, empty, or older than the frontend sources, the build config, the lockfile or `src/shared/`, the check rebuilds synchronously with the current Node.js and exits on failure. One-off CLI commands do not trigger a build.

### Reproducing the README screenshots

After installing the frontend dependencies, you need a local Chromium or Chrome, Chinese fonts, and Python 3 with Pillow. Pillow is used only for PNG palette compression. If no browser is detected, set `INFINITE_CODE_CHROMIUM` to the absolute path of the executable.

```bash
node scripts/readme-shots.mjs
```

The [screenshot script](scripts/readme-shots.mjs) uses a random loopback port, a fresh browser profile, a temporary `--data-dir` and `--no-engine`. It first checks the database path the kernel reports, then configures 3 sample Agents over HTTP RPC and creates 1 project, 2 topics and 6 task cards. The card phases, conversations and review examples needed for the offline demo are written only to the temporary database, and no model is called. The Git diffs and test output come from the temporary project.

The script drives the real UI at 1440×900 with 2× scaling and checks page text, dimensions and file sizes. The 5 PNGs are first written to a temporary directory on the same file system, and only after all pass do they replace [docs/assets/readme/](docs/assets/readme/) in one step. Updating an existing gallery requires a macOS or Linux file system that supports atomic directory exchange. The target directory is re-checked before the exchange, and if the old directory turns out to contain unexpected files afterwards, the script first tries to roll back. If the new images are published but cleaning up the old ones fails, the script reports the path of the full backup.

Times, commit hashes and font rendering may vary with the environment. By default the redaction script scans only text in `evidence/`; check every image by hand before committing.

The existing [general rendering check](scripts/a3-screenshot.py) uses Python Playwright and can be run on its own with `python3 scripts/a3-screenshot.py --spawn --themes light,dark --out-dir /tmp/ic-ui`.

## Security boundaries and known limitations

- **Network and login**　By default the workbench listens on the local machine only and login is off. On first use, set a username and password, then turn on "Settings → Security & data → Login protection → Require login". The same area lets you change the password, adjust the session lifetime or sign out all sessions, and saving takes effect immediately. Login is no substitute for a network boundary. LAN mode still validates Host and Origin and is meant for trusted networks only; do not expose it directly to the public internet. See the [security policy](SECURITY.md).
- **Sessions**　With login on, every `/api/*` route except `POST /api/login`, `POST /api/logout` and `GET /api/auth/state` requires a valid signed cookie, while static pages stay publicly reachable. Passwords are stored as salted scrypt hashes, and 5 consecutive failures for the same IP and username lock it for 60 seconds. See the [login implementation](src/auth.mjs). Login adds no transport encryption to plain HTTP.
- **Engines and tools**　By default `hermes-acp` inherits the model configuration and global `mcp_servers` of the current Hermes profile (`HERMES_HOME`, default `~/.hermes`); when an Agent sets a non-empty `profile`, `hermes-acp` launches an isolated child process for that Hermes profile so skills, memory, and global MCP stay separated. The kernel additionally injects a separate tool token into each session and revokes it when the session is removed. Check an engine's existing permissions before starting a task; a Git worktree only isolates code changes.
- **Local data**　Each data directory is limited to a single instance by `kernel.lock`. `--data-dir` and `--init` refuse to write into `~/.hermes-web-ui/plugins/**`. Protect the local databases and backups, especially the channel credentials stored after enabling external notifications.

## Documentation index

| Document | What to look up |
| --- | --- |
| [CHANGELOG.md](CHANGELOG.md) | Recent changes and past versions |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Development environment, build, tests and commit requirements |
| [SECURITY.md](SECURITY.md) | Network boundary, credential handling and private reporting channel |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Runtime invariants, kernel modules, tools, knowledge base and notifications |
| [README fact-check list](docs/readme-fact-check.md) | Item-by-item check of UI entry points, scope, commands and screenshot sources |
| [harnesses/README.md](harnesses/README.md) | How engines plug in, sign-in, capabilities and timeouts |
| [docs/engine-audit.md](docs/engine-audit.md) | Multi-engine tests, failure recovery and retest steps |
| [docs/errors.md](docs/errors.md) | Registry of JSON-RPC and internal error codes |
| [docs/local-launchd-ops.md](docs/local-launchd-ops.md) | macOS LaunchAgent residency, logs, self-check and shutdown |

### Historical archive

[docs/archive/](docs/archive/) holds phase documents from before 2026-12 and may contain abandoned designs. For how things run today, the architecture document and the engine list are authoritative.

| Document | Content |
| --- | --- |
| [01-feasibility.md](docs/archive/01-feasibility.md) | Feasibility study for running standalone |
| [02-kernel-minimal.md](docs/archive/02-kernel-minimal.md) | Minimal kernel and per-session MCP injection tests |
| [03-a4-spec.md](docs/archive/03-a4-spec.md) | Unbuilt A4 phase specification |
| [04-mcp-isolation.md](docs/archive/04-mcp-isolation.md) | Abandoned Hermes profile isolation approach |
| [04-oss-alignment.md](docs/archive/04-oss-alignment.md) | Open-source benchmarking, the harness.json field table (§4.2) and the K6 build spec |
| [05-k5-contracts.md](docs/archive/05-k5-contracts.md) | K5 contract tests and fixes |

## License

[Apache-2.0](LICENSE). For the sources and redaction scope of historical evidence, see the [security policy](SECURITY.md).
