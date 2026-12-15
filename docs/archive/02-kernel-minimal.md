# Kernel 最小验证（#253）：A1–A3 与 Hermes ACP 每会话 MCP 注入实测

> **历史归档：2026-12 之前口径，可能含已废设计。** 本文记录 infinite-code 从旧插件宿主过渡到独立内核阶段的调研与实测，现役行为以 [docs/ARCHITECTURE.md](../ARCHITECTURE.md)、[harnesses/README.md](../../harnesses/README.md) 与源码为准。文中「旧插件」「旧平台」指本项目的前身插件及其宿主；提交号指本仓开发历史，在导出的公开仓中可能无法解析；`evidence/` 下的取证件不随公开树发布。品牌现名 WishRun，文中旧品牌名保留原文。

实测日期 2026-12-09（北京时间），Node `v22.23.2`，Hermes ACP `agentInfo.version = 1.0.0`（protocolVersion 1）。
当时 kernel 的用法与原始产物在前一阶段仓库的 `kernel/README.md` 与 `kernel/evidence/`（本仓 `evidence/` 保留副本，不随公开树发布）；本文件只记结论和证据，其中家目录已替换为 `~`，令牌都是测试用假值。

## 结论

| 项 | 结论 | 证据 |
| --- | --- | --- |
| ACP `session/new` 能否带每会话 `mcpServers` | **支持**（stdio 与 HTTP 两种都通，HTTP 带自定义 header） | §1 |
| MCP 身份闸门在 Hermes ACP 下能否做严 | **能。** 每个会话用自己的 `Authorization` header（HTTP）或 env 令牌（stdio）连自己的 MCP 端点，工具名按会话加哈希隔离，别的会话看不到也调不到 | §1.3 |
| A1 `apply(ctx)` 自检 | 通过：`[host-compat] 启动自检通过 (v0.9.98, tools=36)`，SIGINT 后退出码 0 | §2 |
| A2 `get-host-capabilities` | 五组全 available，14 项中 unavailable = 0 | §3 |
| A3 看板首屏 | Chromium 153 真实渲染，`get-state` 3 次均 200/ok，截图 1440×900 | §4 |

## 1. Hermes ACP：session/new 携带每会话 MCP

### 1.1 做法

`kernel/acp-probe/acp-mcp-probe.mjs` 起真实 `hermes acp --accept-hooks` 子进程，手写 ACP JSON-RPC 帧（stdio，一行一帧），
不用官方 TS SDK。原因：SDK 会按 `initialize` 返回的 `agentCapabilities.mcpCapabilities` 决定能否发 HTTP 型 MCP；
Hermes 没有宣告这一项（见下面 1.2 的 initialize 响应），用 SDK 反而测不到它实际支持 HTTP。手写帧也让报文原样可查。

探针 MCP 服务 `kernel/acp-probe/mcp-probe-server.mjs` 只有一个工具 `whoami`，原样返回本连接收到的凭据
（HTTP 取 `Authorization` 头，stdio 取环境变量 `PROBE_MCP_TOKEN`），并把每个请求写进日志。

场景：
- 会话 S1：HTTP `probe_a`（端口 47811，`Bearer tok-S1`）+ stdio `probe_sa`（env `PROBE_MCP_TOKEN`）。
- 会话 S2：**同名** HTTP `probe_a`（端口 47812，`Bearer tok-S2`）+ HTTP `probe_b_s2`（端口 47813，`Bearer tok-S2b`）。
- 然后在 S2 里让模型调 `probe_a` 与 `probe_b_s2` 的 `whoami`；在 S1 里让模型调 `probe_sa` 与 `probe_b_s2` 的 `whoami`。

### 1.2 原始报文（摘自 kernel/evidence/acp-frames.jsonl）

initialize 请求与响应：

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},"clientInfo":{"name":"infinite-code-acp-probe","version":"0.0.1"}}}
{"jsonrpc":"2.0","id":1,"result":{"agentCapabilities":{"loadSession":true,"promptCapabilities":{"image":true},"sessionCapabilities":{"fork":{},"list":{},"resume":{}}},"agentInfo":{"name":"hermes-agent","version":"1.0.0"},"authMethods":[{"description":"Authenticate Hermes using the currently configured custom runtime credentials.","id":"custom","name":"custom runtime credentials"},{"args":["--setup"],"description":"Open Hermes' interactive model/provider setup in a terminal. Use this when Hermes has not been configured on this machine yet.","id":"hermes-setup","name":"Configure Hermes provider","type":"terminal"}],"protocolVersion":1}}
```

session/new（S1、S2）请求与响应。stdio 项的 `args` 是探针脚本路径和日志路径，这里缩写；env 值见证据文件第 3 行。
响应里的 `models/modes/configOptions/_meta` 是模型目录，与本题无关，证据文件里已省略：

```json
{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"<worktree>","mcpServers":[{"type":"http","name":"probe_a","url":"http://127.0.0.1:47811/mcp","headers":[{"name":"Authorization","value":"Bearer tok-S1"}]},{"name":"probe_sa","command":"~/.hermes/node/bin/node","args":["…/mcp-probe-server.mjs","stdio","s1","…/mcp-requests.jsonl"],"env":[{"name":"PROBE_MCP_TOKEN","value":"…"}]}]}}
{"jsonrpc":"2.0","id":2,"result":{"sessionId":"local-f4500a9a…474779c", "models":"…", "modes":"…"}}
{"jsonrpc":"2.0","id":3,"method":"session/new","params":{"cwd":"<worktree>","mcpServers":[{"type":"http","name":"probe_a","url":"http://127.0.0.1:47812/mcp","headers":[{"name":"Authorization","value":"Bearer tok-S2"}]},{"type":"http","name":"probe_b_s2","url":"http://127.0.0.1:47813/mcp","headers":[{"name":"Authorization","value":"Bearer tok-S2b"}]}]}}
{"jsonrpc":"2.0","id":3,"result":{"sessionId":"local-9d2356df…4252b43", "models":"…", "modes":"…"}}
```

### 1.3 各 MCP 端点实际收到的请求（kernel/evidence/acp-mcp-requests.jsonl）

`session/new` 期间，每个端点各自完成一次发现：`initialize` → `notifications/initialized` → `tools/list`，随后 `DELETE` 断开。

| 端点 | 收到的凭据 | 发现阶段 | `tools/call whoami` |
| --- | --- | --- | --- |
| 47811（S1 `probe_a`） | `Bearer tok-S1` | 有 | 1 次，S1 调用 |
| stdio `probe_sa`（S1） | S1 的 env 令牌 | 有 | 1 次，S1 调用 |
| 47812（S2 同名 `probe_a`） | `Bearer tok-S2` | 有 | 1 次，S2 调用 |
| 47813（S2 `probe_b_s2`） | `Bearer tok-S2b` | 有 | 1 次，S2 调用 |

模型侧看到的工具名（`tool_call` 帧的 `title`）：S1 是 `mcp__editor_probe_a_feeee385__whoami`、
`mcp__editor_probe_sa_0c23ae40__whoami`；S2 是 `mcp__editor_probe_a_72b00d8a__whoami`、
`mcp__editor_probe_b_s2_5a39321c__whoami`。同名 `probe_a` 在两个会话里哈希不同，S2 调用返回
`credential=Bearer tok-S2`，没有串到 S1 的连接。S1 的工具表里没有 `probe_b_s2`，模型回答 `probe_b_s2: MISSING`，
端点 47813 也只收到 S2 的那一次调用。

S1 的最终回复把 `probe_sa` 也写成了 MISSING，这是模型复述出错：`tool_call_update` 帧（证据文件第 20 行）显示
`mcp__editor_probe_sa_0c23ae40__whoami` 已完成并返回 S1 的 env 令牌，stdio 端点日志也记录了这次 `tools/call`。
判断以端点日志和工具结果帧为准。

代码出处（只读）：`~/.hermes/hermes-agent/acp_adapter/server.py` 的 `new_session` → `_register_session_mcp_servers`，
`_mcp_server_config` 把 stdio 的 `env` 和 HTTP 的 `headers` 原样传给 `tools.mcp.manager.register_mcp_servers`；
`load_session` / `resume_session` / `fork_session` 同样接受 `mcp_servers`。

### 1.4 对 MCP 身份闸门的含义与限制

- 可以做到「一个会话一枚令牌」：kernel 建会话时生成令牌，放进该会话 `session/new` 的 HTTP header（或 stdio env），
  MCP 服务端按令牌认会话和角色。不需要再靠工具参数里自报的 `caller_topic_id`。
- 令牌由 Hermes 进程持有，模型看不到 header；本探针的 `whoami` 是故意把凭据回显出来的，正式工具不要这么做。
- Hermes 的 `initialize` 没有宣告 `mcpCapabilities.http`，但实际接受 HTTP 型条目。严格按规范的客户端（含官方 SDK）
  可能拒发 HTTP 条目；kernel 若用 SDK，要么改用 stdio 型（规范默认必须支持），要么绕过这项能力检查。
- 会话恢复（`session/load` / `session/resume`）必须重新带上 `mcpServers`，否则恢复出来的会话没有该 MCP。
- 本次只测了 Hermes。Claude Code / Codex 等引擎的 ACP 适配器是否同样按会话隔离，需要各自再测。

## 2. A1：apply(ctx) 启动自检

命令 `kernel/scripts/evidence.sh`（内部 `node kernel/main.mjs --port 47800`，3 秒后 Chromium 取证，然后 `kill -INT`）。
日志全文 kernel/evidence/a1-server.log：

```text
2026-12-09T02:31:43.583Z INFO  [legacy-plugin] [host-compat] 启动自检通过 (v0.9.98, tools=36)
2026-12-09T02:31:43.583Z INFO  [legacy-plugin] [kernel] loaded 旧插件 v0.9.98: rpc=71 tools=36 actions=4 hooks=1 dataDir=<旧内核数据目录>/data
(node:79960) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
2026-12-09T02:31:43.586Z INFO  [legacy-plugin] [kernel] listening on http://127.0.0.1:47800
2026-12-09T02:31:48.439Z INFO  [legacy-plugin] [kernel] shutting down
2026-12-09T02:31:48.441Z INFO  [legacy-plugin] [kernel] stopped
```

脚本输出 `A1_SERVER_EXIT_AFTER_SIGINT=0`。运行期间 `lsof` 只看到 `<旧内核数据目录>/data/<旧插件库>.sqlite{,-wal,-shm}`，
Studio 生产库 `plugin-data/<旧插件>/<旧插件库>.sqlite` 打开次数为 0。

## 3. A2：get-host-capabilities

经 kernel 自己的 HTTP RPC 路径：`curl -X POST -d '{}' http://127.0.0.1:47800/api/rpc/get-host-capabilities`，
handler 是 `src/server/rpc-handlers.mjs:77` 注册的原函数，走 `orchestrator.getHostCapabilities(run)` 和契约校验，
kernel 没有改写返回。全文 kernel/evidence/a2-host-capabilities.json，五组摘录：

```json
[
 {"id":"sessions_lifecycle","name":"会话创建与运行","category":"core","status":"available","note":"可正常创建并启动会话"},
 {"id":"sessions_read","name":"会话记录读取","category":"core","status":"available","note":"详情与分页消息接口齐备"},
 {"id":"events_scheduler","name":"事件总线与后台调度","category":"core","status":"available","note":"事件收口与定时巡检均已启用"},
 {"id":"mcp_bridge","name":"MCP 工具桥","category":"core","status":"available","note":"已向宿主注册 36 个工具"},
 {"id":"local_storage","name":"本地数据库与搜索","category":"local","status":"available","note":"内置 SQLite WAL 正常"}
]
```

`summary = {available: 12, degraded: 2, unavailable: 0, total: 14}`；两项 degraded 是 `hooks_tool_before`（Hermes 引擎不触发事前钩子）
和 `git_github`（kernel 启动后还没跑过 gh 探测）。注意：这份报告按宿主方法是否存在来打分，kernel 的 `sessions.*` 只是内存实现，
`available` 不代表背后有真实 Agent 引擎。

A2 最初失败过一次：kernel 把缺省 input 传成 `{}`，契约模型 `empty` 要求 `null`，报 `empty: expected null`。
改成缺省传 `null` 后通过；没有改契约，也没有改插件代码。

## 4. A3：看板首屏真实渲染

`python3 scripts/a3-screenshot.py`（Playwright 驱动 Chrome for Testing 153.0.8010.12，无头，视口 1440×900）。
结果全文 kernel/evidence/a3-render.json：

- `mountStatus = "mounted"`；页面 RPC 记录：`get-state` 200 ok ×3、`get-model-catalog` 200 ok、`complete-onboarding` 200 ok；浏览器控制台无报错，失败请求 0。
- 新数据目录首屏是「欢迎使用旧插件」引导弹窗盖在看板上：a3-board-first-screen.png（1440×900）。
- 脚本点「跳过引导，以后再说」（即 `complete-onboarding` RPC，只写 kernel 自己的数据目录）后的看板：
  a3-board.png（1440×900），四列「待开始 / 执行中 / 待处理 / 已完成」均已渲染。

**A3 实时流未验证**：浏览器侧 `host.sessions.connect` 返回 noop 句柄。

## 5. 是否需要改现有代码

不需要。`src/`、`dist/`、`package.json`、`contracts/`、`tests/` 均未改动，`dist/server.mjs` 与 `dist/client.mjs` 原样加载。
