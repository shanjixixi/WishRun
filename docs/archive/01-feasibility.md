# 论证报告：旧插件独立成 WebUI 多 Agent 工作台（脱离旧平台）

> **历史归档：2026-12 之前口径，可能含已废设计。** 本文记录 infinite-code 从旧插件宿主过渡到独立内核阶段的调研与实测，现役行为以 [docs/ARCHITECTURE.md](../ARCHITECTURE.md)、[harnesses/README.md](../../harnesses/README.md) 与源码为准。文中「旧插件」「旧平台」指本项目的前身插件及其宿主；提交号指本仓开发历史，在导出的公开仓中可能无法解析；`evidence/` 下的取证件不随公开树发布。品牌现名 WishRun，文中旧品牌名保留原文。

> **TL;DR**
> - **结论等级：有条件可行。** 条件有四条，见 §11。
> - 理由 1：业务核心全在本仓（server 32 个模块共 29,159 行，`wc -l src/server/*.mjs`），对宿主的调用全部经 `run.host` / `ctx.*` 这一层，主入口 `src/server/index.mjs:29-180` 只接收一个 `ctx`。只要造一个与 SDK 同形的 Host Kernel，`apply(ctx)` 能原样跑。
> - 理由 2：难点不在那 14 个接口本身，而在 Studio 替插件承担的「会话运行时」职责：运行 ID、终态、消息持久化、审批与权限（`docs/ARCHITECTURE.md:126`），外加多引擎接入（`orchestrator.mjs:3077` 把引擎名直接当 `agent` 交给宿主）。Kernel 要自建会话库、事件总线和 harness 适配器，这是主要工作量。
> - 理由 3：前端改造比预想小。前端对宿主只用了 `ctx.rpc.call`（`src/client` 全部文件合计 45 处）、`ctx.host.sessions.connect`（`App.jsx:852`）和 `ctx.ui.selectModel`（`SettingsPanel.jsx:949`）；CSS 对宿主主题变量都有兜底值（`styles.css:75`、`styles.css:277`）。
> - **最短路径：** 新建 kernel 仓，实现同形 `ctx` + 一个 Hermes ACP 适配器 + 内建 MCP Streamable HTTP 服务 + 前端 `ctx` 垫片，把本仓 `dist/server.mjs` / `dist/client.mjs` 当第一个插件原样加载；用复制出来的数据目录跑通「建卡 → 派工 → 门禁 → 审查 → 合并」全链路即为 A 阶段完成。

---

## 0. 阅读说明

- 所有 `file:line` 指旧插件仓当时 HEAD 的内容，可用 §附录 C 的命令复核。
- 标注「推测」的是估算或未实测的判断；未标注的是本仓源码、官方文档或本机命令输出。
- 代码量级是「新增/改动行数的数量级」，依据本仓同类模块的实际行数类比，均为推测，不是排期承诺。
- 本报告不改仓库任何文件，附件只落在本机临时目录。
- 文中 283 处 `file:line` 已用脚本逐条核对文件存在且行号不越界（附录 C 末尾给出脚本思路）。
- 许可证与仓库状态取自 2026-12-09 的 GitHub API，之后可能变化。

---

## 1. 现状事实与对任务描述的三处纠偏

### 1.1 已复核的现状

| 事实 | 出处 |
| --- | --- |
| 包名 `<旧插件包名>`，版本 0.9.98，`private: true` | `package.json:2-3,7` |
| Node 基线 `>=22.13.0` | `package.json:8-10` |
| SDK 以 `file:./sdk` 内嵌，MIT | `package.json:24`，`sdk/package.json` 的 `license: MIT`，`sdk/LICENSE` |
| 开发命令依赖 Studio CLI：`<旧平台 CLI> plugins dev .` | `package.json:12` |
| 入口 `apply(ctx)`：建库 → 建编排器 → 注册 RPC → 注册 MCP 工具 → 钩子 → 事件 → 4 个 action + 4 条循环 → 启动自检 | `src/server/index.mjs:29-180` |
| 数据层用 Node 内置 `node:sqlite`，WAL + `busy_timeout=5000` | `src/server/db.mjs:2`，`db.mjs:252` |
| 契约：71 个 RPC、36 个工具、84 个模型、3 个 action 声明 | `contracts/plugin.json`（`python3` 读键计数，见附录 C） |
| server 模块 32 个、29,159 行；`orchestrator.mjs` 12,923 行，`db.mjs` 4,355 行 | `wc -l src/server/*.mjs` |
| 前端 `App.jsx` 2,186 行，`components/` 35 个文件 16,706 行，`styles.css` 324,335 字节 | `wc -l` / `wc -c` |
| `tests/` 下 203 个 `*.test.mjs` | `ls tests/*.test.mjs \| wc -l` |

### 1.2 纠偏

1. **`rpc-gate.js` 不是认证桥。** 它是页面级忙锁：同一时刻只跑一个占锁 RPC，重复点击丢弃（`src/client/rpc-gate.js:1-7`，`createRpcGate` 在 `:29`）。真正的认证桥是 Studio 注入的 `ctx.rpc.call`，宿主在桥上校验 manifest 权限、真实用户和 Profile（`docs/ARCHITECTURE.md` 「页面与桥接」节末尾）。`rpc-retry.js` 只是给 `ctx.rpc.call` 外面包一层边缘 404/502/429 重试（`src/client/rpc-retry.js:36-41`）。所以前端改直连，改的是「`ctx.rpc.call` 由谁提供」，`rpc-gate`/`rpc-retry` 原样保留。
2. **宿主依赖不止 14 项。** `host-compat.mjs:88-103` 的 14 项是自检清单，代码实际还用到：`ctx.extensions.rpc.register`（`sdk/harness/contracts.mjs:96`，`rpc-handlers.mjs:66`）、`run.messages.emit`（`orchestrator.mjs:980`）、`run.identity.{userId,profile,sessionId,runId}`、`run.signal`、`host.models.list/respond`、`host.agents.list/models`（`orchestrator.mjs:1385-1405`、`:1506-1526`）、`host.sessions.archive`、`ctx.paths/config/log/plugin/lifecycle`（`index.mjs:30-48,178`），以及前端的 `ctx.ui.selectModel`、`ctx.host.sessions.connect`。§2.2 逐项补齐。
3. **测试文件是 203 个，不是 81+。** 其中 105 个文件自己拼了 `sessions: {` 形状的假宿主（`grep -lE "sessions: \{" tests/*.test.mjs | wc -l`），例如 `tests/mcp-selfheal.test.mjs:330-338` 直接造了 `paths/extensions/events/scheduler`。这些假宿主就是 Kernel 的「最低行为规格」，是可复用的验收资产。

### 1.3 Studio 现在替插件做了什么（独立化要接手的部分）

`docs/ARCHITECTURE.md:126`：「宿主负责运行 ID、终态、消息持久化、审批界面及权限；插件负责引擎协议适配、进程和连接清理。」对应到旧插件：

- **会话与消息存储**：`sessions.messages` 是结算与转录的唯一来源（`orchestrator.mjs:5690` 分页读转录；`safeHostSessionCall(..., 'messages')` 共 12 处）。
- **多引擎接入**：`ensureSessionForConfig` 把 `cfg.engine`（hermes / codex / claude-code …）原样当 `agent` 传给 `sessions.create`（`orchestrator.mjs:3076-3082`），由 Studio 去起对应运行时。引擎清单来自 `host.agents.list`（`orchestrator.mjs:1392`）。
- **事件流**：`chat.*` 事件由宿主从各引擎协议翻译而来（`index.mjs:93`）。代码消费的事件类型：`chat.run.queued/started/completed/failed/stopped/usage`、`chat.message.created`、`chat.tool.started/completed/failed`、`chat.clarification.requested`（`grep -ohE "chat\.(run|tool|message|...)\.[a-z]+" orchestrator.mjs`）。
- **MCP 托管**：36 个工具通过 `ctx.extensions.tools.register` 挂到宿主的旧插件 MCP 服务器（`mcp-tools.mjs:24,208,226`），由宿主把这个服务器配进每个引擎会话，并在调用上盖 `run.identity.sessionId`（`mcp-tools.mjs:1327`）。
- **登录与 Profile**：`run.identity.profile`（39 处）和 `userId`（27 处）全部由宿主给出，浏览器传来的不可信（`docs/ARCHITECTURE.md:110`）。

结论：Kernel ≈「一个最小 Studio 插件宿主」+「一个会话运行时」。前者薄，后者厚。

---

## 2. 可行性：14 个能力点在 Host Kernel 中怎么实现

### 2.1 主线假设

实现 `PluginContext`（`sdk/src/contexts.ts:92-108`）、`RunContext`（`contexts.ts:30-43`）、`HostApi` 子集（`sdk/src/host.ts:18-37`）、`HostSession`（`sdk/src/sessions.ts:11-23`）同形对象，本仓业务代码零改。SDK 是 MIT，类型和 `createHostApi` 的路由表（`host.ts:58-151`）可以直接作为 Kernel 的接口规格。

### 2.2 逐项表

工作量为新增代码量级（推测）。风险等级：低 / 中 / 高。

| # | 能力点 | 业务代码怎么用 | Kernel 实现方式 | 量级 | 风险 |
| --- | --- | --- | --- | --- | --- |
| 1 | `sessions.create` | 建会话，取 `created.session.id \|\| id \|\| session_id`（`orchestrator.mjs:3082-3083`），`agent` = 引擎名 | 会话库插一行（id、agent、mode、title、profile、workspace、model），按 `agent` 选 harness 适配器并调用 `adapter.createSession`；返回 `{ session: { id } }` | 150–250 行 | 中：返回形状须兼容三种取 id 方式 |
| 2 | `sessions.run` | 必需能力（`orchestrator.mjs:1259`），默认 wait=false 立刻返回 accepted/queued（`docs/HOST_API.md:46`） | 每会话一个串行队列；空闲则立刻起 `adapter.run`，否则排队，返回 `{ status:'accepted'\|'queued', session_id, run_id, queue_id }`；运行在后台推事件 | 250–400 行 | 高：排队、并发、终态是全链路正确性的根 |
| 3 | `sessions.get` | 读详情（id/title/agent/model/workspace，`HOST_API.md:44`） | 查会话库 + 运行态（running / queueLength） | 50–80 行 | 低 |
| 4 | `sessions.messages` | 分页转录，兼容 `{messages,total,hasMore}`；代码还防宿主忽略 limit（`orchestrator.mjs:5703-5710`） | Kernel 自存消息：适配器发出的事件归并成 `role/content/tool_calls/tool_call_id/timestamp/id` 行（代码读这些字段，`grep m.role` 等 19/10/6/5 处）；SQL `LIMIT/OFFSET` 分页 | 300–500 行 | 高：消息形状要与 Studio 一致，否则结算读不到总管回复 |
| 5 | `sessions.stop` | 11 处可选调用 | 调 `adapter.stop`（ACP `session/cancel`、CLI 发 SIGINT 后 SIGTERM），写终态 `stopped` 并发 `chat.run.stopped` | 60–120 行 | 中：子进程树要杀干净 |
| 6 | `sessions.setModel` | `{model, provider?, reasoning_effort?}`（`orchestrator.mjs:3069-3073`） | 存会话库；适配器支持热切则转发，不支持则下次 `run` 生效；完全不支持时方法照样存在但返回 `{ok:false, unsupported:true}`（见 §5.4） | 40–80 行 | 中：语义随 harness 不同 |
| 7 | `sessions.setWorkspace` | 绑工作区（worktree 路径）（`orchestrator.mjs:3065,3084`） | 存会话库并校验路径在允许根内；作为适配器 `cwd`。ACP 的 cwd 在 `session/new` 时给定，改动后需新建底层会话（推测，需按 ACP 规范实测） | 40–80 行 | 中 |
| 8 | `sessions.connect` | 服务端探活（`orchestrator.mjs:1321-1340,10984-10990`）+ 前端实时流（`App.jsx:852`），事件名为 `transport.connected`、`run.started`、`message.delta`、`reasoning.delta`、`status.update` 等（`stream-events.js` 头注释） | 进程内：订阅会话事件总线，返回 `HostSession`（`run/stop/resume/queue/interactions/close`）；浏览器：WebSocket `/ws/sessions/:id`，首帧补发快照，再推增量 | 300–500 行 | 高：重连补发、`turn_id/segment/offset` 去重语义要照搬（`stream-events.js` 头注释 v0.9.53 段） |
| 9 | `host.request` | 只用到 5 个路径：`/<旧平台接口>/sessions/:id/category`（`orchestrator.mjs:1039,1051`）、`/<旧平台接口>/sessions/context-length`（`:3289,:3733`）、`/api/hermes/config?section=compression`（`:3734`）、`/api/hermes/mcp/servers` 与 `/reload`（`mcp-selfheal.mjs:12-13`） | 内部路由表：category 写会话库；context-length 由适配器给 `contextWindow`；hermes config 读本机 `~/.hermes/config.yaml` 的 compression 段（推测可行，需实测字段）；MCP servers 返回 Kernel 自托管服务器 `tools>0`，让自愈逻辑立即 `stop`（`mcp-selfheal.mjs:58`）；其余路径 404（调用方都包了 `valueWithin(...,null)`） | 100–200 行 | 低 |
| 10 | `events.on('chat.*')` | 唯一订阅点（`index.mjs:93`）；字段从 `data/payload/subject` 取 session_id（`orchestrator.mjs:10922-10935`） | 进程内 EventEmitter，按通配匹配；每次回调新建带 120 秒预算的 `RunContext`（见 §8 坑 2） | 100–150 行 | 中：必须保持「内存观察流、不保证恰好一次」（`ARCHITECTURE.md:114` 前后段） |
| 11 | `scheduler.every` | 4 条循环：retention 15 分、reconcile 2–60 秒、settle 2 秒、run-end 2 秒（`index.mjs:152-158`） | `setInterval` + 同 id 不重入（上一 tick 未完成则跳过）+ 每 tick 新 `RunContext`，身份 = 激活管理员（`ARCHITECTURE.md:114`）；返回 disposer | 80–120 行 | 低 |
| 12 | `extensions.actions.register` | 4 个 action（`index.mjs:105-151`） | Map 存 action；scheduler tick 调用 `execute(input, run)`；可加 `/admin/actions/:name` 手动触发 | 40–60 行 | 低 |
| 13 | `extensions.tools.register` | 36 个 MCP 工具（`mcp-tools.mjs:208,226`） | Kernel 自托管 MCP Streamable HTTP 服务器：`tools/list` 列已注册工具，`tools/call` 时把 URL 中的会话令牌解析成 `run.identity.sessionId` 后调 `execute`；适配器在建会话时把该 URL 写进各 harness 的 MCP 配置 | 300–500 行（不含 SDK） | 高：调用者身份（见 §8 坑 4） |
| 14 | `extensions.hooks.register('tool.before')` | 总管记忆调用事前拦截；Studio 只在自家旧平台自带 agent 引擎触发（`host-compat.mjs:238-245`，`index.mjs:70-72`） | 对经 Kernel MCP 服务器的调用，可在 `tools/call` 前跑钩子；对 harness 自带工具（如 Hermes 内建 memory），只有 harness 提供事前钩子（Claude Code 有 hooks 机制，推测可接）才能做到，否则保持现在的「事后提醒」降级 | 60–150 行 | 中：现状本就降级，不会更差 |

**14 项合计（推测）：** 约 1,900–3,200 行 Kernel 代码，其中 #2、#4、#8、#13 四项占六成以上。

### 2.3 清单外的隐含依赖（必须一起实现）

| 依赖 | 证据 | Kernel 做法 | 量级（推测） |
| --- | --- | --- | --- |
| `extensions.rpc.register` | `sdk/harness/contracts.mjs:96`；`rpc-handlers.mjs:66`（get-state 直挂） | HTTP `POST /api/rpc/:name`，body 即 input，鉴权后构造 `RunContext` 调 handler；保持 120 秒预算与 `AbortSignal` | 100–150 |
| `run.messages.emit('board.updated')` | `orchestrator.mjs:978-984` | 前端当前不订阅（`grep messages.on src/client` 无结果，靠 `state-poller.js` 轮询），MVP 可做空实现；后续经 WebSocket 推送降低轮询 | 10（MVP） |
| `run.identity` | `identity.profile` 39 处、`userId` 27 处、`sessionId` 24 处 | 登录会话 → userId；配置选定 profile；MCP 调用 → sessionId；scheduler → 管理员身份 | 并入鉴权 |
| `host.agents.list / models`、`host.models.list / respond` | `orchestrator.mjs:1392,1506-1526` | `agents.list` = 已注册适配器 + `detect()` 结果；`models` = 适配器 `listModels`；`models.respond`（自动起名）无网关时返回 unsupported，代码已有「标题改本地截取」降级（`host-compat.mjs:265`） | 150–250 |
| `sessions.archive` | `host-compat.mjs:181,255-261` | 会话库 `archived` 标记 | 20 |
| 前端 `ctx.ui.selectModel` | `SettingsPanel.jsx:949` | 垫片里实现一个最小模型选择弹层（读 `agents.models`） | 100–200 |
| 前端 `ctx.host.sessions.connect` | `App.jsx:852`；`chief-commands.js:5` 用 `connect(...).run('/compress')` | 垫片用 WebSocket 实现 `HostSession`，`run/stop` 转回 RPC | 150–250 |
| `ctx.paths/config/log/plugin/lifecycle/signal` | `index.mjs:30-48,178` | 配置文件 + 结构化日志（脱敏）+ 关停时逆序执行 disposer | 80–120 |

### 2.4 真实改动面（业务代码）

- **服务端：0 行为前提。** `apply(ctx)` 与 orchestrator 只依赖 `ctx`/`run` 形状；Kernel 形状对齐即可。例外是两处硬编码的 Studio/Hermes 知识，MVP 不必改，B 阶段再看：
  - `orchestrator.mjs:1982` 引擎兜底列表写死 `hermes`。
  - `session-usage.mjs:13-19` 直接读 `~/.hermes/[profiles/<p>/]state.db` 做 Token 账本；本机独立部署仍然有效，Docker 部署需挂载该目录或降级（`host-compat.mjs:298-305` 已有降级文案）。
- **前端：约 0–30 行。** `index.jsx:55-63` 的 `mount(root, ctx)` 不改；新增一个独立 `index.html` + 垫片模块构造 `ctx` 再调 `mount`。CSS 在无宿主变量时走兜底值（`styles.css:75` 亮色 `#ffffff`，`:277` 暗色 `#1a1a1a`），只需在垫片里设一次主题变量或接受默认。
- **构建：** `scripts/build.mjs`（81 行）产出的 `dist/client.mjs` 是 ES 模块，Studio 以 Blob 模块加载（`ARCHITECTURE.md` 「页面与桥接」）；Kernel 直接 `<script type="module">` 引入同一文件即可（推测，需实测 bundle 是否依赖 Blob 上下文）。

**可行度判断：** 形状上可行，证据是 105 个测试文件已经在用手写假宿主驱动同一套业务代码。真正决定成败的是会话运行时（#2/#4/#8）与 MCP 身份（#13）的行为保真度。


### 2.5 四个高风险能力点的实现细节

#### 2.5.1 `sessions.run`：每会话串行队列与终态机

业务层期望（`docs/HOST_API.md:46,56-60`）：

- `wait:false` 立即返回 `accepted`（空闲）或 `queued`（有运行在跑），带 `session_id`、可用的 `run_id`/`queue_id`。
- `wait:true` 返回终态，`timeout_ms` 范围 1–1,800,000，HTTP 等待默认 300,000。
- `session_id`/`input` 由位置参数固定，options 不能覆盖；profile 不可改。

Kernel 状态机（推测设计）：

```
idle ──run()──► running ──harness run.completed──► idle
  ▲               │  └──harness run.failed────────► idle（发 chat.run.failed）
  │               └──stop()──► stopping ──进程退出──► idle（发 chat.run.stopped）
  └──────────── queued ◄──run() while running（发 chat.run.queued，出队时发 chat.run.started）
```

要点：

1. 终态只发一次。适配器可能既报 `run.failed` 又因进程退出再报一次，Kernel 以 `run_id` 去重。
2. Kernel 进程重启时，会话库里 `running` 的行一律改为 `failed`（原因写「Kernel 重启」）并发 `chat.run.failed`。业务层 reconcile 网（`orchestrator.mjs:11963`）会按已有逻辑处理；这是 Studio 重启时的同类行为（推测，需对照 Studio 重启后的事件实测）。
3. 队列长度上限做成配置，超限返回错误而不是静默丢弃。

#### 2.5.2 `sessions.messages`：消息形状

业务层读取的字段（按出现次数）：`role` 19、`id` 15、`content` 10、`timestamp` 6、`tool_calls` 5、`tool_call_id` 2、`reasoning` 1、`finish_reason` 1（`grep -ohE "\bm(sg)?\.(role|...)\b" orchestrator.mjs`）。返回体兼容 `{ session, messages, total, offset, limit, hasMore }`（`docs/HOST_API.md:53`），`normalizeHostMessages` 会再做一次归一（`orchestrator.mjs:5702`）。

Kernel 归并规则（推测设计）：

| HarnessEvent | 落库为 |
| --- | --- |
| 用户输入（`run()` 入参） | `{ role:'user', content, timestamp }` |
| `text.delta*` + `message.completed` | 一行 `{ role:'assistant', content, reasoning?, finish_reason, timestamp }`；delta 只进流，不逐条落库 |
| `tool.started` + `tool.completed/failed` | assistant 行的 `tool_calls[]` + 一行 `{ role:'tool', tool_call_id, content }` |
| `run.failed` | 一行 `{ role:'assistant', content:'', finish_reason:'error' }`（推测，需对照 Studio 失败轮的历史形状） |

#### 2.5.3 `sessions.connect`：事件名映射

服务端与浏览器两类订阅者看到的是同一套 `SessionEvent`（`sdk/src/sessions.ts:4-8`）。业务代码与前端已消费的事件名（`App.jsx:858-870`、`stream-events.js` 头注释）：

| HarnessEvent | SessionEvent.event（connect 流） | 插件事件 type（`events.on`） |
| --- | --- | --- |
| （订阅建立） | `transport.connected` | 无 |
| （订阅断开） | `transport.disconnected` / `transport.closed` | 无 |
| 出队排队 | `run.queued` | `chat.run.queued` |
| `run.started` | `run.started` | `chat.run.started` |
| `text.delta` | `message.start`（首段）/ `message.delta`（带 `turn_id/segment/offset`） | 无（插件侧不需要 delta） |
| `reasoning.delta` | `reasoning.delta` | 无 |
| `status` | `status.update`（`{kind,text}`）或 `thinking.delta` | 无 |
| `tool.started/completed/failed` | `tool.started/completed/failed` | `chat.tool.started/completed/failed` |
| `message.completed` | `message.completed` | `chat.message.created` |
| `usage` | `run.usage` | `chat.run.usage` |
| `clarification.requested` | `clarification.requested` | `chat.clarification.requested` |
| `run.completed/failed/stopped` | 同名 | `chat.run.completed/failed/stopped` |

`chat.*` 事件的字段放在 `data.session_id`/`data.run_id`，与 `readHostEventFields` 的取值顺序一致（`orchestrator.mjs:10922-10935`）。

#### 2.5.4 `extensions.tools.register`：MCP 服务器

| 步骤 | 做法 |
| --- | --- |
| 注册 | `tools.register(def)` 存 `{name, description, inputSchema, readOnly, execute}`，返回 disposer |
| 暴露 | 路由 `/mcp/:sessionToken`，Streamable HTTP；`tools/list` 返回全部已注册工具 |
| 身份 | 令牌 → `{ sessionId, userId, profile }`；构造 `RunContext.identity`，`tools/call` 调 `execute(input, run)` |
| 变更通知 | 注册或注销后发 `notifications/tools/list_changed`（MCP 规范能力；推测各 harness 是否响应需实测） |
| 结果 | `ToolResult {ok, content, data?, error?}`（`contexts.ts:29`）转为 MCP `content[]`；`ok:false` 设 `isError:true` |
| 预算 | 每次调用 120 秒，同 §8 坑 2 |

---

## 3. 工程分期（A–D）

总原则：同一条线逐段上线，每段带配置回滚开关；不做影子并行（§9）。

### 3.1 阶段 A：单机内核 + 单 harness（Hermes）+ 前端直连

**目标：** 用户在浏览器打开 `http://127.0.0.1:<port>`，看到与 Studio 内一致的看板，能完成一张卡的全流程。

**改动模块清单（全部在新 kernel 仓，本仓零改）：**

| 模块 | 职责 | 量级（推测） | 类比依据 |
| --- | --- | --- | --- |
| `kernel/plugin-loader` | 读 `plugin.json`，`import(dist/server.mjs)` 调 `apply(ctx)`，收集 disposer | 150 | Studio 加载语义见 `ARCHITECTURE.md` 「包与加载」 |
| `kernel/ctx` | `PluginContext`/`RunContext` 工厂，120 秒预算 + `AbortSignal` | 200 | `contexts.ts:30-43,92-108` |
| `kernel/session-store` | 会话、运行、消息、队列四张表（独立 SQLite 文件，不碰插件库） | 400–600 | `db.mjs` 的 WAL/PRAGMA 写法（`db.mjs:252`） |
| `kernel/session-runtime` | run 队列、终态机、事件归并成消息 | 500–800 | `run-end-queue.mjs`（78 行）、`state-machine.mjs`（138 行）的写法 |
| `kernel/event-bus` + `scheduler` + `actions` | §2.2 #10–#12 | 250 | |
| `kernel/mcp-server` | Streamable HTTP，`tools/list/call`，会话令牌 → identity | 300–500 | 依赖官方 TS SDK（许可证见 §7） |
| `kernel/http` | 静态文件、`/api/rpc/:name`、`/ws/sessions/:id`、单用户登录 | 300–400 | |
| `adapters/hermes-acp` | 起 `hermes acp`（本机 `hermes --help` 有 `acp` 子命令），ACP JSON-RPC over stdio | 500–800 | ACP TS SDK（Apache-2.0） |
| `web/shim` | 前端 `ctx`：`rpc.call`、`host.sessions.connect`、`ui.*`、`identity`、`locale` | 300–450 | §2.3 |

**合计：** 约 2,900–4,350 行（推测）。对照：本仓 `orchestrator.mjs` 一个文件 12,923 行，Kernel 规模约为它的四分之一到三分之一。

**可验证里程碑：**

1. A1：Kernel 起动后 `apply(ctx)` 返回，日志出现 `[host-compat] 启动自检通过 (v0.9.98, tools=36)`（`host-compat.mjs:139`）。不过则看 `missingRequired`。
2. A2：本仓 `get-host-capabilities` RPC（`rpc-handlers.mjs:77`）返回的 14 项里 `sessions_lifecycle / sessions_read / events_scheduler / mcp_bridge / local_storage` 为 `available`。
3. A3：浏览器打开看板，首屏 `get-state` 成功，截图取证。
4. A4：一张 Hermes 卡走完 `queued → building → 门禁 → reviewing → 合并`，MCP 工具调用里 `run.identity.sessionId` 正确（总管能 `merge_build`，worker 写记忆被正确识别为 build 身份）。
5. A5：把本仓 `tests/` 里的假宿主行为整理成 Kernel 合约测试（对 Kernel 真实对象跑），至少覆盖 create/run/messages/stop/connect/events/scheduler。

**主要风险：** 消息形状不一致导致 `settlePendingTopics`（`orchestrator.mjs:6050`）读不到回复；ACP 事件与 `chat.*` 的映射遗漏（如 usage、clarification）；MCP 身份错配导致越权或 `CALLER_AMBIGUOUS`（`mcp-tools.mjs:195-199` 注释）。

**回滚开关：** 数据目录是副本，回滚 = 停 Kernel，Studio 插件仍用原数据目录（从未被 Kernel 写过）。

### 3.2 阶段 B：多 harness 适配器

**目标：** Codex CLI、Claude Code、通用 HTTP/SSE 端点作为引擎可选，与 Studio 当前多引擎能力对齐。

| 模块 | 量级（推测） | 说明 |
| --- | --- | --- |
| `adapters/sdk`（接口 + 能力协商 + 合约测试套件） | 300–500 | §5 |
| `adapters/codex` | 500–800 | 本机 `codex-cli 0.138.0`：`codex exec --json`（非交互 JSONL）与 `app-server`（标注 experimental）两条路；先 exec，后评估 app-server |
| `adapters/claude-code` | 500–800 | 本机 `2.1.304 (Claude Code)`：`--print --output-format=stream-json`、`--input-format`、`--resume <id>`、`--mcp-config` 均在 `claude --help` 中出现 |
| `adapters/http-sse` | 300–500 | 通用 OpenAI 兼容或自定义 SSE 端点；无工具执行能力时只作「对话型」引擎 |
| `kernel/engine-registry` | 150–250 | 替代 `host.agents.list`：适配器 `detect()` → `{installed, version}`（对齐 `orchestrator.mjs:1395-1402` 的映射字段） |
| `kernel/credential` | 0–100 | `credential-paths.mjs` 已按 CLI 官方路径读 Codex/Claude/Gemini/Grok/Kimi 凭证（`credential-paths.mjs:5-11`），配额面板可直接复用，不新增 |

**合计：** 约 1,750–2,950 行（推测）。

**里程碑：** B1 每个适配器通过同一套合约测试；B2 设置页「引擎目录」显示真实安装状态；B3 同一张卡分别用 Codex 与 Claude Code 跑通构建；B4 `failover.mjs`（344 行）的备选引擎切换在 Kernel 上生效。

**风险：** CLI 输出格式随版本变（Codex `app-server` 本机帮助明确写 experimental）；CLI 类引擎的「会话」是进程 + resume id，不是常驻连接，排队与 stop 语义要在适配器里补；各 CLI 的 MCP 注入方式不同。

### 3.3 阶段 C：功能插件体系

**目标：** 后续新功能和新 harness 以插件形式加，不改 Kernel。

**倾向方案：Kernel 本身就是「Studio 插件 API 的最小兼容宿主」，旧插件是 1 号插件。** 理由：插件格式（`plugin.json` + `server.apply(ctx)` + `client.mount(root, ctx)` + `contracts/plugin.json` 契约校验）已存在、已被 203 个测试覆盖、SDK 为 MIT；另起一套插件格式会让本仓第一个就不兼容。

| 模块 | 量级（推测） | 说明 |
| --- | --- | --- |
| `kernel/plugin-registry` | 300–500 | 多插件安装、启停、版本目录、`dataDir` 按插件分配（对齐 `ctx.paths.dataDir` 语义「升级/卸载保留」，`ARCHITECTURE.md` 「权限与数据」节） |
| `kernel/permissions` | 200–300 | 按 manifest `permissions`（本仓为 `ui, api.read, api.write, tools, events, hooks, automation`）裁剪 `ctx` |
| `kernel/contributions` | 200–400 | 视图、导航、设置页、工具、action、harness 适配器的声明式注册 |
| `web/host-shell` | 400–800 | 顶栏、插件导航、iframe 或同文档挂载 |
| 插件打包/签名 | 100–200 | 借 Dify 插件签名思路（§7） |

**里程碑：** C1 第二个最小插件（例如「配额面板」拆出）装上不重启 Kernel；C2 harness 适配器以插件形式安装后出现在引擎目录；C3 停用插件时其 disposer 全部执行、调度器无残留 tick。

**风险：** 进程内插件无隔离（Studio 同样如此：「后端是可信 Node.js 代码…不是操作系统沙箱」，`ARCHITECTURE.md:107`），第三方插件需另议；插件 API 版本演进。

### 3.4 阶段 D：生产部署

| 模块 | 量级（推测） | 说明 |
| --- | --- | --- |
| `kernel/auth` | 300–600 | 单管理员口令 + HttpOnly Cookie + CSRF；可选反代头信任（OIDC 交给 oauth2-proxy / Cloudflare Access 等外部） |
| `kernel/profiles` | 150–300 | Profile 列表、切换、与 Hermes profile 映射 |
| 部署件 | 200–400 | Dockerfile、launchd plist、systemd unit、反代样例（nginx/Caddy 的 WebSocket 升级头） |
| 运维 | 200–300 | 健康检查 `/healthz`、单实例锁、备份（SQLite `VACUUM INTO`）、日志轮转 |

**里程碑：** D1 反代 + HTTPS 下 WebSocket 流不断；D2 未登录访问所有 `/api/*` 与 `/mcp/*` 返回 401；D3 第二个实例启动被单实例锁拒绝；D4 Docker 镜像中 Hermes/Codex/Claude 引擎可用（或明确标注仅本机部署支持 CLI 引擎）。

**风险：** Docker 内跑本机 CLI 引擎需挂载凭证目录与工作区，权限面扩大；macOS launchd 默认 FD 上限 256 时多会话子进程易耗尽（本机运维经验，推测适用）。

### 3.5 汇总

| 阶段 | Kernel 新增（推测） | 本仓改动 | 关键证据点 |
| --- | --- | --- | --- |
| A | 2,900–4,350 行 | 0（服务端）/ 0–30（前端入口外） | `index.mjs:29-180`，`host-compat.mjs:88-104` |
| B | 1,750–2,950 行 | 0–50（引擎兜底列表 `orchestrator.mjs:1982`，可选） | `orchestrator.mjs:3076-3082,1385-1405` |
| C | 1,200–2,200 行 | 0 | `contracts.mjs:96`，`plugin.json` |
| D | 850–1,600 行 | 0 | `ARCHITECTURE.md:110` |

---

## 4. 主线方案的架构图（文字版）

```
浏览器
 ├─ index.html（Kernel 提供）
 │    └─ web/shim 构造 ClientContext ──► dist/client.mjs 的 mount(root, ctx)   ← 本仓原样
 │         ├─ ctx.rpc.call      ──HTTP POST /api/rpc/:name──┐
 │         └─ host.sessions.connect ──WS /ws/sessions/:id───┤
                                                            ▼
Kernel 进程（Node ≥22.13）
 ├─ http（鉴权、静态、RPC、WS）
 ├─ plugin-loader ──► dist/server.mjs 的 apply(ctx)                          ← 本仓原样
 ├─ ctx 工厂（PluginContext / RunContext，120s 预算）
 ├─ event-bus（chat.*）  scheduler  actions  hooks
 ├─ session-runtime + session-store（kernel.sqlite）
 ├─ mcp-server（/mcp/:sessionToken，Streamable HTTP）◄── harness 回调 36 个工具
 └─ engine-registry
      ├─ adapters/hermes-acp   （stdio JSON-RPC）
      ├─ adapters/codex        （codex exec --json）
      ├─ adapters/claude-code  （claude -p --output-format stream-json）
      └─ adapters/http-sse
插件数据目录：dataDir/<旧插件库>.sqlite（本仓 db.mjs 自管）
```

---

## 5. harness 插件化设计

### 5.1 设计原则

1. 业务层只认一个对象：Kernel 的 `host.sessions`（与 `sdk/src/host.ts:25-37` 同形）。适配器在它下面，业务代码不感知 harness 差异。
2. 事件规范沿用 `SessionEvent`（`sdk/src/sessions.ts:4-8`：`{ event, session_id, ...}`）与插件侧 `chat.*` 观察事件（`contexts.ts:15-26`）。适配器只产出一种中间事件，Kernel 负责翻成这两种。
3. 能力缺失走现有降级通道：方法存在性 + `HOST_CAPABILITY_MISSING`（`host-compat.mjs:35-54`），不新造错误体系。
4. 适配器的中间事件尽量对齐 SDK 已有的 `AgentEvent`（`sdk/src/agents.ts:51-55`），因为 Studio 自己的插件 Agent 运行时就是这个形状，日后同一个适配器有机会双向复用（推测）。

### 5.2 接口草案（TypeScript）

```ts
// adapters/sdk/src/index.ts  —— 草案，字段可选即省略，不传 undefined（AGENTS.md 约定）
import type { Json } from '<旧平台插件 SDK>'

export type HarnessCapability =
  | 'session.create' | 'session.run' | 'session.stop'
  | 'session.setModel' | 'session.setWorkspace' | 'session.messages'
  | 'stream.text' | 'stream.reasoning' | 'stream.tools' | 'usage'
  | 'resume' | 'queue' | 'interactions.approval' | 'interactions.clarify'
  | 'mcp.http' | 'mcp.stdio' | 'hooks.toolBefore' | 'slashCommands'

export interface HarnessManifest {
  id: string                       // 'hermes' | 'codex' | 'claude-code' | 'http-sse:<name>'
  name: string
  vendor: string
  adapterApiVersion: 1
  transport: 'acp-stdio' | 'cli-jsonl' | 'http-sse' | 'custom'
  modes: Array<'scoped' | 'global'> // 对齐 orchestrator.mjs:1401 的 modes 字段
  capabilities: HarnessCapability[] // 声明值；运行时仍以方法存在性为准
}

export interface HarnessStatus { installed: boolean; version: string; path?: string; error?: string }

export interface HarnessModel {
  id: string; name: string; provider?: string
  contextWindow?: number; reasoningEfforts?: string[]; isDefault?: boolean
}

export interface CreateSessionInput {
  sessionId: string                // Kernel 分配，业务层看到的就是它
  profile: string
  title?: string
  mode: 'scoped' | 'global'
  workspace?: string               // cwd
  model?: { model: string; provider?: string; reasoningEffort?: string }
  mcpServers: Record<string, { url: string; headers?: Record<string, string> }> // 含 Kernel 的 /mcp/:sessionToken
  resume?: { nativeId: string }    // CLI 类 harness 的 resume id
  signal: AbortSignal
}

export interface HarnessRunInput {
  input: string | Array<Record<string, Json>>
  instructions?: string
  options?: Record<string, Json>   // 透传 HOST_API.md 的 run options（agent_id/model/workspace…）
}

/** 适配器只产出这一种事件；Kernel 负责翻成 SessionEvent 与 chat.* */
export type HarnessEvent =
  | { type: 'run.started'; runId: string }
  | { type: 'text.delta'; runId: string; text: string; turnId?: string; segment?: number; offset?: number }
  | { type: 'reasoning.delta'; runId: string; text: string }
  | { type: 'status'; runId: string; phase: 'thinking' | 'working' | 'compressing' | 'retrying'; message?: string }
  | { type: 'tool.started'; runId: string; callId: string; name: string; input: Record<string, Json> }
  | { type: 'tool.completed'; runId: string; callId: string; result: Json }
  | { type: 'tool.failed'; runId: string; callId: string; error: string }
  | { type: 'message.completed'; runId: string; role: 'assistant'; content: string; reasoning?: string }
  | { type: 'usage'; runId: string; inputTokens: number | null; outputTokens: number | null; cacheReadTokens?: number | null; isEstimated: boolean }
  | { type: 'clarification.requested'; runId: string; id: string; question: string; choices?: string[] }
  | { type: 'approval.requested'; runId: string; id: string; title: string; details: string }
  | { type: 'run.completed' | 'run.failed' | 'run.stopped'; runId: string; error?: string; nativeId?: string }

export interface HarnessSession {
  readonly sessionId: string
  run(input: HarnessRunInput, emit: (e: HarnessEvent) => void, signal: AbortSignal): Promise<{ runId: string }>
  stop?(): Promise<void>
  setModel?(model: { model: string; provider?: string; reasoningEffort?: string }): Promise<void>
  setWorkspace?(workspace: string): Promise<void>
  /** 仅当 harness 自己持久化历史（如 ACP session/load）时提供；否则 Kernel 用自存消息 */
  messages?(query: { limit?: number; offset?: number }): Promise<{ messages: Json[]; total: number }>
  interactions?: {
    approve?(id: string, choice: string): Promise<void>
    clarify?(id: string, response: string): Promise<void>
  }
  dispose(): Promise<void>         // 杀进程、关连接；Kernel 关停或会话删除时必调
}

export interface HarnessAdapter {
  readonly manifest: HarnessManifest
  detect(): Promise<HarnessStatus>
  listModels?(opts: { profile: string; refresh: boolean }): Promise<HarnessModel[]>
  createSession(input: CreateSessionInput): Promise<HarnessSession>
}

export interface HarnessRegistry {
  register(adapter: HarnessAdapter): () => void   // 返回 disposer，与 ctx.extensions.* 一致
}
```

Kernel 侧把它包成业务层熟悉的 `host.sessions`：

```ts
// kernel/src/host-sessions.ts —— 草案
export function createHostSessions(registry, store, bus): HostApi['sessions'] {
  return {
    create: async (input) => { /* 选适配器 → adapter.createSession → store.insert → { session: { id } } */ },
    run: async (id, input, options = {}) => { /* 入队，返回 { status: 'accepted'|'queued', session_id, run_id, queue_id } */ },
    get, messages, stop, archive, list, remove, rename,
    // 能力缺失 → 该键不挂载（见 5.4）
    ...(anyAdapterSupports('session.setModel') ? { setModel } : {}),
    ...(anyAdapterSupports('session.setWorkspace') ? { setWorkspace } : {}),
    connect,
  }
}
```

### 5.3 四类 harness 怎么接同一接口

| harness | 传输 | createSession | run / 流 | stop | setModel | MCP 注入 | 消息来源 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Hermes（ACP） | `hermes acp` 子进程，stdio JSON-RPC（本机 `hermes --help` 有 `acp`；用户环境记录 `agent-client-protocol==0.9.0`） | `initialize` + `session/new`（cwd、mcpServers 按 ACP 规范在此传入，推测，需对 0.9 实测） | `session/prompt`；`session/update` 通知 → `text.delta / tool.* / reasoning.delta` | `session/cancel` | ACP 有会话模式/模型扩展字段则热切；否则下次 `session/new` 生效（推测） | `session/new.mcpServers` | Kernel 自存；ACP 有 `session/load` 时可补 |
| Hermes（CLI 兜底） | `hermes chat -q` 一类单发命令（推测，需查 hermes-agent skill） | 生成本地会话 id | 单次运行，无流或行级流 | SIGINT/SIGTERM | 命令行参数 | Hermes `config.yaml` 的 mcp_servers（全局，粒度粗） | Kernel 自存 |
| Codex CLI | `codex exec --json`（本机帮助可见 `--json`）；后续可评估 `codex app-server`（experimental） | 记录 cwd/model；首次 run 拿 native thread id | JSONL 事件 → HarnessEvent；`resume` 续会话（推测，需按 0.138 实测参数） | 杀进程树 | 每次 run 带 `-m` | `-c mcp_servers.<name>...` 覆盖或 `~/.codex/config.toml`（推测） | Kernel 自存 |
| Claude Code | `claude -p --output-format stream-json [--input-format stream-json]`（本机帮助可见） | 记录 cwd/model | stream-json 行 → HarnessEvent；`--resume <session-id>` 续会话（本机帮助可见） | 杀进程 | 每次 run 带 `--model` | `--mcp-config`（本机帮助可见） | Kernel 自存 |
| 通用 HTTP/SSE | `POST` + `text/event-stream` | 无状态，Kernel 自存历史并每次附带 | SSE `data:` 帧 → `text.delta`；无工具则不发 `tool.*` | `AbortController` | 请求体 `model` 字段 | 端点不支持则标 `mcp.http` 缺失 | Kernel 自存 |

要点：除 ACP 外，CLI 型 harness 的「会话」本质是「native resume id + Kernel 自存历史」，所以 Kernel 的 session-store 不能省。

### 5.4 能力降级策略（对齐 `HOST_CAPABILITY_MISSING`）

现有做法分两层，Kernel 原样复用：

1. **方法存在性层。** 业务代码先判 `typeof host.sessions[method] === 'function'`（`host-compat.mjs:20-27`）。缺失时：`required:true` 抛 `code:'HOST_CAPABILITY_MISSING'`、`capability:'sessions.<m>'`（`:40-43`），`required:false` 返回 `{supported:false}`（`:45`）。
2. **报告层。** `buildHostCapabilitiesReport` 把每项映射成 `available / degraded / unavailable` 与 25 字内中文说明（`host-compat.mjs:157-375`）。

问题：Kernel 的 `host.sessions` 是全局一个对象，而能力因 harness 而异（Hermes 会话能热切模型，HTTP 端点不能）。方案：

| 情形 | Kernel 行为 | 业务层看到的 |
| --- | --- | --- |
| 所有已注册适配器都不支持某能力 | `host.sessions` 上**不挂**该方法 | 方法不存在 → 走现有 `supported:false` / 报告 `degraded` |
| 部分适配器支持 | 方法存在；对不支持该能力的会话，方法 resolve 为 `{ ok:false, unsupported:true, capability:'sessions.setModel', engine:'http-sse:x' }`，**不抛错**（`safeHostSessionCall` 对 resolve 值不报错，`host-compat.mjs:57-60`） | 调用成功但无效果；Kernel 记一条 `warn` 日志，下次 `run` 时把模型作为 run option 带上（能带就带） |
| 必需能力缺失（create/run） | 适配器注册时即拒绝（`adapterApiVersion`/`capabilities` 校验） | 不进入引擎目录 |
| 无流式（`stream.*` 缺失） | Kernel 在运行结束时一次性发 `message.completed`，并合成 `run.started`/`run.completed`；`connect` 仍可用，只是没有增量 | 前端只看到「运行中 → 完成」，与 `host-compat.mjs:235` 的「无实时流，退回轮询同步」文案一致 |
| 无 usage | 不发 `chat.run.usage`；Token 账本走 `session-usage.mjs` 或「仅计插件记录」（`host-compat.mjs:303-305`） | 现有降级 |
| 无 `hooks.toolBefore` | 钩子只对经 Kernel MCP 的调用生效 | 与现在的「事后提醒」一致（`host-compat.mjs:242-245`） |

建议补一个只读 RPC 字段：报告层按「当前总管引擎」显示该引擎的能力（`buildHostCapabilitiesReport` 已有 `chiefEngine` 参数，`host-compat.mjs:159,168`），Kernel 只需在 `agents.list` 结果里带上 `capabilities`。这是 B 阶段唯一可能动本仓的地方，属于可选。

### 5.5 manifest 声明式注册 vs 代码注册

| 维度 | 纯 manifest | 纯代码 `register()` | 倾向：manifest 声明元数据 + 代码实现行为 |
| --- | --- | --- | --- |
| 未加载代码即可展示引擎目录、能力、图标 | 能 | 不能 | 能 |
| 能力真实性 | 声明可能与实现不符 | 以实现为准 | 声明用于展示，运行时以方法存在性为准（同 `hasHostMethod`） |
| 懒加载（未选该引擎不起进程） | 天然支持 | 需额外约定 | 支持（VS Code `activationEvents` 思路） |
| 契约校验 | 可用 JSON Schema 校验 | 难 | manifest 进 `contracts/plugin.json` 同类契约 |
| 适合的扩展 | 通用 HTTP/SSE 端点（零代码，只填 URL/头/字段映射） | ACP/CLI 类（需要进程管理） | 两类都覆盖 |

结论：harness 插件包 = `harness.json`（`HarnessManifest`）+ 可选 `adapter.mjs`（导出 `HarnessAdapter`）。纯 HTTP/SSE 端点允许只有 manifest（Kernel 内置通用 http-sse 适配器读配置）；ACP/CLI 必须有代码。


### 5.6 新 harness 出现时的接入流程（回应「后续 harness 不断出新产品」）

1. **判断传输类型。** 支持 ACP → 直接用通用 ACP 适配器，只写 `harness.json`（启动命令、参数、环境变量白名单）；只有 CLI JSONL → 写一个 CLI 适配器（参照 codex/claude-code 两个样板）；只有 HTTP → 用通用 http-sse 适配器加字段映射配置。
2. **跑适配器合约测试。** `adapter-sdk` 提供同一套用例：建会话、单轮运行、流式顺序、工具回调、stop 中断、并发 run 排队、进程崩溃后的终态、MCP 身份。用例结果自动生成 `capabilities` 实测值，与 manifest 声明比对，不一致则拒绝注册。
3. **能力报告自动出现。** `agents.list` 带上实测能力，设置页的「宿主能力自检」按总管引擎显示（`host-compat.mjs:157-375` 现有渲染）。
4. **不改 Kernel、不改本仓。** 适配器以 C 阶段的插件包形式安装。

经验估计：ACP 型新 harness 0–100 行配置；CLI 型 500–800 行；HTTP 型 50–200 行配置（推测，按 §3.2 类比）。

### 5.7 通用 ACP 适配器的价值

ACP 生态里已有多个 agent 实现（Hermes 的 `acp` 子命令在本机可见；Goose 支持 ACP，按其文档，推测）。把「ACP 客户端」做成一个通用适配器，以后每接入一个支持 ACP 的 harness，工作量从写一个适配器降为写一份 manifest。这是 B 阶段投入产出比最高的一项，建议排在 Codex/Claude Code 之前。

### 5.8 Hermes ACP 适配器时序（A 阶段唯一适配器）

```
Kernel                         hermes acp（子进程，stdio）
  │ spawn(hermes, ['acp'], {cwd, env: HERMES_HOME=<profile>})   ← profile 映射，推测按 HERMES_HOME
  │ ── initialize {protocolVersion, clientCapabilities} ──►
  │ ◄─ result {agentCapabilities, authMethods} ─────────────
  │ ── session/new {cwd, mcpServers:[{type:'http', url:'/mcp/<tok>'}]} ──►   ← 字段名按 ACP 规范，推测
  │ ◄─ result {sessionId: <native>} ────────────────────────
  │   （Kernel 记 native id ↔ Kernel sessionId）
  │ ── session/prompt {sessionId, prompt:[{type:'text', text}]} ──►
  │ ◄─ notification session/update {agent_message_chunk} ──  → text.delta
  │ ◄─ notification session/update {tool_call / tool_call_update} → tool.started / tool.completed
  │ ◄─ request session/request_permission ────────────────  → approval.requested（MVP：按配置自动允许或拒绝）
  │ ◄─ result {stopReason} ──────────────────────────────── → message.completed + run.completed
  │ ── session/cancel {sessionId} ──►                        ← sessions.stop
```

实现注意（推测，均需在 `agent-client-protocol 0.9` 与当前 Hermes 版本上实测）：

1. 一个 Hermes 子进程可承载多个 ACP 会话；为了 stop 时能干净回收，MVP 建议「一个 Kernel 会话一个子进程」，代价是进程数，所以要配合 §3.4 的 FD 上限设置。
2. 子进程 stderr 只进 Kernel 日志并做脱敏，不进消息库。
3. `session/request_permission` 在 Studio 下由宿主审批界面处理；Kernel MVP 没有审批界面，默认策略做成配置（全部允许 / 全部拒绝 / 转成看板澄清卡）。转澄清卡可复用 `redirectHostClarification`（`orchestrator.mjs:11033-11036` 对 `chat.clarification.requested` 的处理），但审批与澄清语义不同，MVP 只做前两种。
4. 子进程意外退出 → 该会话当前运行发 `run.failed`，下次 `run()` 重新 spawn 并尝试 `session/load`（若 agent 声明支持）。

---

---

## 6. 功能插件体系（C 阶段）设计要点

1. **插件格式 = 现有 Studio 插件格式。** `plugin.json` 字段（本仓为 `id, name, version, repository, apiVersion, icon, license, keywords, description, i18n, server, client, permissions, mcp, configSchema, views, navigation`）原样接受；Kernel 不支持的字段（如 `agents`、`compression`、`http` 拦截）在加载时记 `missingOptional`，与 `runHostStartupCheck` 同一口径。
2. **契约优先。** 继续用 `sdk/harness/contracts.mjs` 的 `registerRpc` / `validateModel` 校验 RPC 输入输出与存储（`rpc-handlers.mjs:1,64`）。
3. **扩展点清单（Kernel 提供）：** `rpc`、`tools`、`actions`、`hooks`、`events`、`scheduler`、`views/navigation`、新增 `harness`。新增扩展点一律进 SDK 类型，不让插件 import Kernel 内部路径（与 `AGENTS.md`「UI、工具及 Agent 使用已声明的 Studio 通道；不依赖宿主源码」一致）。
4. **数据隔离：** 每插件一个 `dataDir`；Kernel 自己的会话库独立文件；插件不得读 Kernel 库（对齐 AGENTS.md「不读宿主 DB」）。
5. **生命周期：** `apply` 返回 disposer + `ctx.lifecycle.add`（`index.mjs:170-179`）；停用插件 = 逆序执行；调度器 tick 在停用后不得再触发。
6. **前端挂载：** MVP 用同文档挂载（只有 1 个插件）；多插件时改 iframe，复用 Studio 的「同源、无 sandbox、按可信代码执行」模型（`ARCHITECTURE.md` 「页面与桥接」），主题变量由 Kernel 壳注入 `--theme-card-bg / --bg-card` 等（`styles.css:75`）。

---

## 7. 开源借鉴清单

许可证由 GitHub API `license.spdx_id` 与 LICENSE 原文核对（命令见附录 C），日期 2026-12-09。

| # | 产品/标准 | 许可证（实测） | 借什么 | 不借什么 | 许可证风险 |
| --- | --- | --- | --- | --- | --- |
| 1 | **ACP**（agentclientprotocol/agent-client-protocol；TS SDK 同组织） | Apache-2.0 / Apache-2.0 | Hermes 与 Goose 等 agent 的首选接入协议：`initialize → session/new(cwd, mcpServers) → session/prompt → session/update → session/cancel`、权限请求 | 编辑器侧的文件系统/终端客户端能力（Kernel 不当编辑器） | 低，保留 NOTICE |
| 2 | **MCP**（modelcontextprotocol） | 规范仓 LICENSE 写明「MIT → Apache-2.0 过渡中，新贡献 Apache-2.0」；TS SDK 仓 API 返回 NOASSERTION | Kernel 用 Streamable HTTP 对外暴露 36 个工具；`tools/list_changed` 通知可顺带根治 Studio 下「0 工具」问题（`mcp-selfheal.mjs:4-7` 注释描述的故障） | stdio 传输给浏览器场景 | 低；打包前按 SDK 实际 LICENSE 文件生成 notices（本仓已有 `scripts/third-party-notices.mjs`） |
| 3 | **A2A**（a2aproject/A2A） | Apache-2.0 | Agent Card（能力自描述）的字段思路，可用于 `HarnessManifest` | MVP 不实现 A2A 服务端/客户端；本场景是「编排者调 harness」，不是对等 agent 网络 | 低 |
| 4 | **AG-UI**（ag-ui-protocol/ag-ui） | MIT | 事件分类（运行开始/结束、文本消息开始/内容/结束、工具调用开始/参数/结束、状态快照/增量）作为 `HarnessEvent` 命名与补全的核对表；「快照 + 增量」的重连模式 | 不替换现有 `SessionEvent`；前端已围绕 `SessionEvent` 写了 460 行归并逻辑（`stream-events.js`） | 低 |
| 5 | **LangGraph / LangGraph Platform** | 库 MIT；Platform 为商业服务（推测，按官网定价页） | thread / run / checkpoint / interrupt（人工介入）概念，对照本仓 `clarification`/审批卡 | Python 运行时、图 DSL；Platform 本体 | 库低；Platform 不可用 |
| 6 | **CrewAI** | MIT | 基本不借；角色/任务/流程抽象本仓已有更具体的实现（总管/worker/审查） | 全部 | 低 |
| 7 | **AutoGen / AutoGen Studio** | GitHub API：仓库 `archived=true`，spdx 显示 CC-BY-4.0（文档许可，代码为 MIT，推测按其 LICENSE-CODE） | 不借；已归档 | 全部，不应在归档项目上建设 | 低，但无维护 |
| 8 | **OpenHands**（OpenHands/OpenHands） | MIT（仓库内 enterprise 目录另有许可，推测，需看目录 LICENSE） | 事件流（Action/Observation）持久化与回放思路；每任务独立运行时（Docker sandbox）作为 D 阶段可选隔离 | 整个 agent 实现、前端 | 低；勿复制 enterprise 目录 |
| 9 | **Goose**（现为 aaif-goose/goose） | Apache-2.0 | 「扩展 = MCP 服务器」的统一模型；Goose 支持 ACP，可直接作为 harness 目标 | 其桌面 UI | 低 |
| 10 | **VS Code Extension API** | MIT | `contributes`（声明式）+ `activationEvents`（懒加载）+ `activate()` 返回 Disposable；正好对应 §5.5 的混合注册 | Extension Host 独立进程的完整实现（MVP 过重） | 低 |
| 11 | **Grafana plugin SDK** | Grafana 本体 AGPL-3.0；`grafana-plugin-sdk-go` Apache-2.0 | `plugin.json` + 后端插件作为独立进程经 gRPC 通信的隔离模型（用于 C 阶段第三方插件） | 不读、不复制 Grafana 服务端代码 | 本体 AGPL 高，只借思路 |
| 12 | **Backstage** | Apache-2.0 | 新后端系统的 extension point + service ref 依赖注入：插件声明需要哪些 Kernel 服务，Kernel 按权限注入（对应 `permissions` 裁剪 ctx） | 整个框架与 catalog 模型 | 低 |
| 13 | **Open WebUI Pipelines / Functions** | Pipelines 仓 MIT 且 `archived=true`；Open WebUI 主仓为「Open WebUI License」（BSD-3 加品牌条款：超过 50 名终端用户不得去除品牌） | Pipe / Filter / Action 三类功能插件的分类，作为 C 阶段插件类型参考 | 不复制主仓任何代码与界面 | 主仓品牌条款中；Pipelines 已归档 |
| 14 | **Dify 插件** | Dify 主仓为「修改版 Apache-2.0」（禁未授权多租户、禁改前端 LOGO）；`dify-plugin-daemon` Apache-2.0 | 插件 manifest 的权限声明、插件分类（tool/model/agent strategy/extension）、包签名校验 | 主仓代码 | 主仓高（多租户条款），daemon 低 |
| 15 | **Temporal** | MIT | 只借「工作流确定性 + 活动幂等 + 心跳」的原则；本仓 run-end 队列（`run-end-queue.mjs`）+ reconcile 网（`orchestrator.mjs:11963`）已在做同类事 | 不引入：需要独立服务端与数据库，单机工作台成本过高 | 低，但不该学 |
| 16 | **Windmill** | AGPLv3 + 专有企业特性（LICENSE 原文） | 不借 | 全部 | 高 |
| 17 | **Kestra** | Apache-2.0 | 不借；YAML 流水线与本仓「卡 → 派工」模型不匹配 | 全部 | 低，但不该学 |

**倾向结论：**

- **接入层：ACP 为主、MCP 为工具回调通道、CLI JSONL 为兜底。** 不做 A2A。AG-UI 只做事件命名核对，不替换 `SessionEvent`。
- **插件层：沿用 Studio 插件格式（自家 MIT SDK），声明/激活机制学 VS Code，服务注入学 Backstage，第三方隔离学 Grafana 的独立进程模型（C 阶段后段才做）。** Dify/Open WebUI 只借分类和签名思路，代码一行不碰。
- **耐久执行：不引入 Temporal/Windmill/Kestra。** 现有「SQLite 持久化 + 幂等 run-end 队列 + 定时 reconcile 兜底」已满足单机工作台；引入外部编排服务会把一个 Node 进程变成三件套。
- **编排产品（LangGraph/CrewAI/AutoGen/OpenHands）都不作为依赖。** 旧插件的编排逻辑（12,923 行 orchestrator）已经比它们的通用抽象更贴业务；只借 OpenHands 的事件流持久化与沙箱思路。

---

## 8. 真正的坑

### 坑 1：`node:sqlite` 仍是实验特性

- **事实：** Node 文档 History 表：v22.5.0 加入；v22.13.0 / v23.4.0「不再需要 `--experimental-sqlite`，但仍是实验特性」；v25.7.0「成为 release candidate」（nodejs.org/api/sqlite.html）。本机 v22.23.2 实测 `require('node:sqlite')` 打印 `ExperimentalWarning: SQLite is an experimental feature and might change at any time`。
- **本仓依赖：** `db.mjs:2` 主库，`session-usage.mjs:11` 读 Hermes `state.db`，`host-compat.mjs:308-312` 把它列为 `local_storage` 能力。`package.json:9` 的 `>=22.13.0` 正是「免 flag」的最低版本。
- **对独立部署的影响：** 在 Studio 内这个风险由 Studio 选的 Node 承担；独立后由 Kernel 承担。实验 API 在小版本间可能变；`ExperimentalWarning` 会进日志与 Docker stderr。
- **处置：** Kernel 锁定 Node 主版本（`.nvmrc` + Docker 基础镜像固定到 22.x 或 24.x 的具体小版本）；启动加 `--disable-warning=ExperimentalWarning`（Node 21.3 起有此 flag，推测，需在锁定版本实测）；CI 在锁定版本上跑全量 203 个测试。不建议为此换 `better-sqlite3`：那是原生模块，跨平台构建与 Docker 多架构的麻烦更大，而且要改 `db.mjs`（4,355 行）。

### 坑 2：120 秒调用生命周期是业务代码的结构性前提，Kernel 必须保留

- **事实：** `docs/STUDIO_CTX.md:10`：RPC、命令、工具、钩子或动作每次调用最长 120 秒。`index.mjs:86-88`：事件回调的句柄随回调结束收回，所以 run end 只记录，交给 `run-end` action 用新句柄结算；`deferRunEnd:false` 是回滚开关。`index.mjs:59-61`：在 RPC/事件回调里起的定时器会在回调返回后失去宿主。`orchestrator.mjs:7039`：「calling handle ended」时保留排队。`orchestrator.mjs:624`：`RUN_END_BATCH_MS` 默认 60 秒的单 tick 预算。
- **为什么不能「放宽成无限句柄」：** 业务代码大量逻辑是围绕「句柄会死」设计的重试与兜底（run-end 队列重试、reconcile 网）。Kernel 给永不过期的句柄，代码表面能跑，但两类问题会出现：① 长任务卡住时没有 `signal.aborted` 把它切断，单个慢调用会阻塞调度 tick；② 测试与线上语义分叉，Studio 下能复现的问题在 Kernel 下复现不了。
- **处置：** Kernel 的 `RunContext` 默认 120 秒到期即 `abort()` 并让后续 `run.host.*` 调用抛「handle ended」；预算做成配置项但默认等于 Studio；事件回调、scheduler tick、RPC 各自新建句柄。这样 `deferRunEnd` 开关在 Kernel 下语义不变。

### 坑 3：前端直连的真实成本在「实时流 + 认证」，不在 CSS

- **事实：** 前端唯一的宿主业务桥是 `ctx.rpc.call`（45 处）与 `ctx.host.sessions.connect`（`App.jsx:852`）；`rpc-gate.js` 是忙锁（`:1-7`），`rpc-retry.js` 只识别边缘 404/502/429（`:7`）。CSS 主题变量全部带兜底（`styles.css:75,277`）。
- **真成本：** ① WebSocket 流要复刻 Studio 的事件名与 `turn_id/segment/offset` 去重语义（`stream-events.js` 头注释 v0.9.53、#81 段），否则重连后回复重复或丢段；② `rpc.call` 走 HTTP 后要有 CSRF 防护与 401 处理（Studio 下由宿主承担）；③ `rpc-retry.js:7` 的边缘重试只认 Go 风格「404 page not found」与 502/429，Kernel 自己的 404 要避免同文案，否则真错误会被重试（推测，需看 Kernel 错误文案设计）。
- **处置：** Kernel 的 RPC 错误统一返回 JSON `{ error, code }`；WS 首帧发快照再发增量；把 `stream-events.js` 已有测试当作 WS 层验收用例。

### 坑 4：MCP 调用者身份

- **事实：** 36 个工具按调用会话判身份：`mcp-tools.mjs:1327` 注释「from the session id the host set on the call (run.identity.sessionId) and nothing the caller declares」；无 session id 时按 `CALLER_AMBIGUOUS` 拒绝（`mcp-tools.mjs:195-199`）。项目记忆记录：Studio 下 Hermes 会话的 MCP 调用拿不到 sessionId，闸门因此失效。
- **Kernel 的机会与风险：** Kernel 自托管 MCP，可以给每个会话签发一个 URL 令牌（`/mcp/<sessionToken>`），`tools/call` 时由令牌反查 sessionId，填进 `run.identity`。这比 Studio 现状更严格。风险在于令牌泄漏（写进 harness 配置文件、日志或 worker 提示词）。
- **处置：** 令牌只放 URL 路径或请求头，不进提示词；复用 `memory-token.mjs` 的脱敏正则思路（`memory-token.mjs:17-34`）扩展到 MCP 令牌；会话结束即作废；日志打印时截断。对只能读全局 MCP 配置的 harness（Hermes CLI 兜底路径），无法做到每会话令牌，这种情况下身份降级为「profile 级」，必须在能力报告里标 `degraded`。

### 坑 5：数据目录复用与多实例

- **事实：** 插件库开 WAL + `busy_timeout=5000`（`db.mjs:252`），多进程写不会立刻坏库；但编排器有大量进程内状态（`lastRunIdBySession`、`stallSessions`、run-end 队列，见 `orchestrator.mjs:11013-11030`、`:11454-11470`）。卡片里存的会话 ID 是 Studio 的会话 ID（`ensureSessionForConfig` 返回宿主 id，`orchestrator.mjs:3083`）。
- **风险：** ① Studio 插件与 Kernel 同时指向同一 `dataDir` = 两个编排器对同一批卡 reconcile/派工，等同双轨并跑，会重复起会话；② Kernel 接手旧库后，进行中卡片引用的 Studio 会话在 Kernel 里不存在，reconcile 可能判失败或重派（推测，需看 `reconcileActiveRuns` 对「会话不存在」的分支）。
- **处置：** Kernel 启动时在 `dataDir` 放单实例锁（`O_EXCL` 锁文件 + pid 存活检查）；迁移只复制库，且要求复制时所有卡处于终态或空闲；Kernel 首次启动前把非终态卡标为「需人工续派」（这一步需要写迁移脚本，属 Kernel 仓，不改本仓）。

### 坑 6：鉴权与 Profile 语义从「继承」变「自建」

- **事实：** `run.identity` 由宿主给，浏览器传来的 userId/profile 不可信（`ARCHITECTURE.md:110`）；定时任务用激活管理员身份全局跑一次（`ARCHITECTURE.md:114`）；`profile` 在服务端出现 39 次，是数据分区键。`hermesStateDbPath(profile)` 直接映射到 `~/.hermes/profiles/<p>/state.db`（`session-usage.mjs:13-19`）。
- **风险：** 多用户时 `userId` 分区 + 每个用户各自的 Hermes/Codex 凭证，单机 CLI 凭证天然是单用户的（`credential-paths.mjs:5-11` 读的是进程 HOME 下的文件）。
- **处置：** 第一个独立版本明确为「单用户、多 Profile」：一个管理员登录，Profile 从配置列表选；多用户放到 D 之后，且需要「每用户一个 OS 用户或容器」才能让 CLI 凭证隔离（推测）。

### 坑 7：引擎差异会冒出 Studio 替你吞掉的边角

- **事实：** 代码里有不少「宿主行为」补丁：宿主忽略 `limit`（`orchestrator.mjs:5703-5710`）、`status.update` 在重试时被缓冲丢弃（`stream-events.js` #81 段）、会话「scoped/global」模式分支（`orchestrator.mjs:2731-2734,3079-3081`），`scoped` 依赖宿主注入的模型代理与短期 token（`ARCHITECTURE.md:124`）。
- **风险：** Kernel 没有 Studio 的模型代理，`scoped` 模式失去含义；Hermes 在 Kernel 下就是 `global`（用自己的 config.yaml）。
- **处置：** Kernel 对 Hermes 适配器的 `modes` 只声明 `['global']`，并让 `agents.list` 如实返回；本仓 `chiefEngine === 'hermes' ? 'scoped' : 'global'`（`orchestrator.mjs:2734`）会把 `mode:'scoped'` 传给 create，Kernel 接收后按 global 处理并记日志（不改本仓的前提下的兼容做法）。

---

## 9. 不建议的做法

1. **在 Studio 内做双宿主适配层 / 双轨并跑 / 影子结算。** 用户明确拒绝影子与双轨机制，原因是它增加系统不确定性。技术上也有直接证据：同一数据目录被两个编排器同时 reconcile 会重复派工（§8 坑 5）。正确做法：同一套业务包，任一时刻只有一个宿主持有 `dataDir`；切换 = 停一个、起另一个；回滚 = 反向操作，Studio 侧原数据目录在切换期间不被写。
2. **重写业务层或「借机重构」。** orchestrator 12,923 行 + 203 个测试是当前最值钱的资产。主线方案的价值就在于业务零改；任何「顺便拆分 orchestrator」都会让 A 阶段失去「原样跑通」这一验证标准。
3. **另造一套与 Studio 不兼容的插件格式。** 会让旧插件自己成为第一个不兼容插件，且丢掉 MIT SDK 的现成契约校验。
4. **引入 Temporal / Windmill / Kestra 做耐久执行。** 单机工作台不需要独立编排服务；Windmill 还有 AGPL。
5. **把 Open WebUI 或 Dify 当底座二开。** 许可证有品牌条款或多租户限制（§7 #13、#14），且它们的数据模型与卡片/派工模型不匹配。
6. **为消除 ExperimentalWarning 换原生 SQLite 驱动。** 改 4,355 行的 `db.mjs`，换来跨平台原生编译问题，得不偿失（§8 坑 1）。
7. **给 Kernel 的句柄设成永不过期。** 会让 `deferRunEnd` 等回滚开关和 run-end 队列失去意义（§8 坑 2）。
8. **MVP 就做多用户。** CLI 凭证天然单用户，多用户需要 OS 级隔离（§8 坑 6）。

---

## 10. MVP 边界

### 10.1 第一个独立版本必须有

| 项 | 验收方式 |
| --- | --- |
| Kernel 加载本仓 `dist/server.mjs` 原样 `apply(ctx)`，启动自检 0 个 `missingRequired` | 日志 `host-compat.mjs:139` 那一行 |
| 14 项能力全部挂载（setModel/setWorkspace 可为 Hermes 专属实现） | `get-host-capabilities` RPC 返回 |
| `extensions.rpc.register` + HTTP RPC，71 个 RPC 可调 | 抽测 get-state、建卡、派工 |
| 会话库：会话/运行/消息/队列，`messages` 分页形状兼容 | `settlePendingTopics` 能把总管回复写进话题 |
| 事件总线 `chat.*` 与 WebSocket `connect`，含重连快照 | 前端总管对话流式显示、刷新不重复 |
| 4 条调度循环 + 4 个 action，120 秒句柄语义 | 停掉 Kernel 再启动，进行中卡被 reconcile 正确续上 |
| 内建 MCP Streamable HTTP，每会话令牌 → `identity.sessionId` | worker 写记忆被识别为 build 身份；总管 `merge_build` 不报 `CALLER_AMBIGUOUS` |
| 一个 harness：Hermes ACP | 一张卡走完全流程 |
| 前端垫片：`rpc.call`、`host.sessions.connect`、`ui.notify/confirm/prompt/selectModel`、`identity`、`locale` | 看板、设置页、模型选择可用，截图取证 |
| 单用户登录（口令 + HttpOnly Cookie）、默认只听 `127.0.0.1` | 未登录 401 |
| `dataDir` 单实例锁；迁移只用库副本 | 第二实例被拒 |
| Node 版本锁定 + 全量测试在锁定版本通过 | `npm test` 输出 |

### 10.2 可以没有

- Codex / Claude Code / HTTP-SSE 适配器（B 阶段）。
- 多插件安装、权限裁剪、插件市场、签名（C 阶段）。
- 多用户、OIDC、Docker 镜像、反代样例（D 阶段；MVP 用本机 launchd 或前台进程）。
- `tool.before` 事前钩子（现状本就降级，`host-compat.mjs:242-245`）。
- `models.respond` 自动起名（已有本地截取降级，`host-compat.mjs:265`）。
- `board.updated` 服务端推送（前端靠 `state-poller.js` 轮询，`orchestrator.mjs:978-984` 可空实现）。
- `groupChats`、`workflows`、`bots`、`browser`、`files`（本仓服务端未调用；`grep host\??\.(groupChats|workflows|bots|browser)` 无结果）。
- 斜杠命令全集（`chief-commands.js:5` 的 `/compress` 依赖 harness 支持，Hermes ACP 是否支持需实测，推测）。

### 10.3 MVP 之后第一批要补的（按依赖顺序）

1. 通用 ACP 适配器抽离（让 Hermes 适配器变成它的一份配置），见 §5.7。
2. Claude Code 适配器：`--mcp-config` 可做每会话 MCP，身份最容易做严（本机 `claude --help` 可见该参数）。
3. Codex 适配器：先 `exec --json`，`app-server` 稳定后再评估。
4. 审批界面：把 `approval.requested` 显示到看板，替代 MVP 的配置式默认策略。
5. `board.updated` 推送，降低 `state-poller.js` 轮询频率。
6. Docker 镜像与反代样例（D 阶段起点）。

### 10.4 MVP 的「完成」判定

- 同一版本号的本仓产物，在 Studio 与 Kernel 上分别通过 `get-host-capabilities` 检查，Kernel 侧 `unavailable=0`。
- 一张真实卡在 Kernel 上完成合并，`git log` 可见合并提交。
- 浏览器截图：看板首屏、总管对话流式、设置页能力自检。
- Kernel 合约测试（§13）全绿，命令与输出附在交付里。
- 以上任何一项拿不到实证，即判定 MVP 未完成。

---

## 11. 结论等级

**有条件可行。** 条件：

1. **会话运行时保真：** Kernel 的 `sessions.run/messages/connect` 行为通过从本仓 105 个假宿主测试提炼的合约测试，且一张 Hermes 卡在 Kernel 上端到端跑通（§3.1 A4）。达不到这条，业务零改的前提就不成立。
2. **保留 120 秒句柄语义与 `deferRunEnd` 回滚开关**（§8 坑 2）。
3. **MCP 每会话身份可落地：** 至少 Hermes ACP 能在 `session/new` 时接受每会话 MCP 地址（需对 `agent-client-protocol 0.9` 实测）。若不能，身份降为 profile 级，总管/worker 权限闸门要重新评估，结论降为「不建议在多人或公网场景使用」。
4. **单写者：** 任一时刻只有一个宿主持有 `dataDir`，迁移用副本，非终态卡迁移前清零（§8 坑 5）。

满足以上条件时，A 阶段新增约 2,900–4,350 行（推测）Kernel 代码、本仓服务端零改即可得到第一个独立版本；B/C/D 是在同一 Kernel 上的增量，不需要回头改业务层。

---

## 12. 风险登记表

| ID | 风险 | 阶段 | 可能性 | 影响 | 早期信号 | 缓解 | 证据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| R1 | 消息形状不兼容，总管回复进不了话题 | A | 中 | 高 | 话题里只有用户消息 | 合约测试覆盖 `normalizeHostMessages` 输入 | `orchestrator.mjs:5702,6050` |
| R2 | 终态重复或丢失，卡片卡在 building | A | 中 | 高 | stall 看门狗频繁告警 | `run_id` 去重；重启时 running→failed | `orchestrator.mjs:11013-11030` |
| R3 | MCP 身份错配 | A | 中 | 高 | `CALLER_AMBIGUOUS` 或越权写记忆 | 每会话令牌；令牌脱敏 | `mcp-tools.mjs:195-199,1327` |
| R4 | `node:sqlite` API 在小版本变动 | A–D | 低 | 高 | 升级 Node 后测试失败 | 锁 Node 小版本，升级走 CI | Node 文档 History 表 |
| R5 | 句柄语义与 Studio 不同 | A | 中 | 中 | Kernel 下复现不了 Studio 问题 | 默认 120 秒 abort | `STUDIO_CTX.md:10`，`index.mjs:86-88` |
| R6 | CLI 输出格式随版本变化 | B | 高 | 中 | 适配器解析报错 | 版本探测 + 合约测试 + 解析容错 | `codex --help` 标 experimental 的 app-server |
| R7 | 同一 dataDir 两个宿主并写 | 迁移 | 低 | 高 | 同卡出现两个 build 会话 | 单实例锁；副本迁移 | `db.mjs:252`（WAL 只防坏库，不防双编排） |
| R8 | 第三方插件拖垮进程 | C | 中 | 中 | Kernel 内存/事件循环延迟上升 | 第三方插件独立进程（学 Grafana） | `ARCHITECTURE.md:107` |
| R9 | 反代下 WebSocket 断流 | D | 中 | 中 | 前端「实时流断开」提示 | 反代样例写全 Upgrade 头与超时 | `rpc-retry.js:1-6` 记录的边缘故障 |
| R10 | 凭证与 token 泄露到日志 | A–D | 低 | 高 | 日志出现 `mct.`/`Bearer` | 日志脱敏，复用 `redactMemoryTokens` 思路 | `memory-token.mjs:27-34` |

---

## 13. Kernel 合约测试清单（A 阶段验收用，从现有测试提炼）

| 组 | 用例 | 来源参照 |
| --- | --- | --- |
| ctx | `apply(ctx)` 返回 cleanup；cleanup 执行全部 disposer；`lifecycle.add` 生效 | `index.mjs:170-179` |
| ctx | 缺 `scheduler.every` 时 `deferRunEnd` 自动为 false | `index.mjs:89-90` |
| ctx | 启动自检日志恰好一行 | `host-compat.mjs:128-143` |
| rpc | 契约校验拒绝非法输入；`get-state` 直挂不走契约 | `contracts.mjs:96`，`rpc-handlers.mjs:66` |
| rpc | 120 秒到期 `signal.aborted=true` | `STUDIO_CTX.md:10` |
| sessions | create 返回体三种 id 取法任一可用 | `orchestrator.mjs:3083` |
| sessions | run 空闲返回 accepted，忙时返回 queued | `HOST_API.md:46` |
| sessions | messages 分页 `total/hasMore` 正确；limit 生效 | `orchestrator.mjs:5686-5712` |
| sessions | stop 后只发一次 `chat.run.stopped` | — |
| sessions | setModel/setWorkspace 在不支持的会话上 resolve `{ok:false,unsupported:true}` 不抛 | `host-compat.mjs:57-60` |
| events | `chat.*` 通配；回调抛错不影响其他订阅者 | `index.mjs:93-100` |
| events | 字段位于 `data.session_id` | `orchestrator.mjs:10922-10935` |
| scheduler | 同 id 不重入；dispose 后不再 tick | `index.mjs:152-158` |
| mcp | `tools/list` 36 项；令牌错误 401；`execute` 拿到正确 sessionId | `mcp-tools.mjs:24,1327` |
| mcp | `/api/hermes/mcp/servers` 返回 tools>0，自愈立即 stop | `mcp-selfheal.mjs:52-69` |
| connect | 重连首帧快照，delta 按 `turn_id/segment/offset` 去重 | `stream-events.js` 头注释 |
| 前端 | 垫片下 `mount` 成功，get-state 首屏渲染，截图 | `index.jsx:55-63` |

---

## 14. 对用户四个问题的直接回答

| 用户的问题 | 回答 | 依据章节 |
| --- | --- | --- |
| 可行性 | 有条件可行。业务代码可以原样运行在自建 Kernel 上，条件是会话运行时保真、保留 120 秒句柄语义、MCP 每会话身份落地、单写者 | §2、§11 |
| 工程难度 | 难度集中在 Kernel 的会话运行时（run 队列、消息库、实时流、MCP），A 阶段新增约 2,900–4,350 行（推测），本仓服务端零改；B/C/D 是增量 | §3 |
| 借鉴开源 | 接入层 ACP + MCP，插件层沿用 Studio 插件格式并学 VS Code / Backstage / Grafana 的机制；不引入 Temporal 类编排服务；Dify / Open WebUI 只借分类，不碰代码 | §7 |
| 插件化与新 harness | harness = `harness.json` + 可选 `adapter.mjs`，能力以实测为准，缺失走现有 `HOST_CAPABILITY_MISSING` 降级；ACP 型新 harness 只需 manifest | §5 |

---

## 附录 A：目录结构提案（新仓 `standalone-workbench`，推测）

```
standalone-workbench/
├─ package.json                  # engines.node 锁定小版本；workspaces
├─ packages/
│  ├─ kernel/
│  │  ├─ src/
│  │  │  ├─ main.mjs             # 读配置、单实例锁、起 http、加载插件
│  │  │  ├─ ctx/plugin-context.mjs
│  │  │  ├─ ctx/run-context.mjs  # 120s 预算 + AbortSignal
│  │  │  ├─ host/host-api.mjs    # 与 sdk/src/host.ts 同形
│  │  │  ├─ host/host-sessions.mjs
│  │  │  ├─ host/request-routes.mjs   # §2.2 #9 的 5 个路径
│  │  │  ├─ runtime/session-store.mjs # kernel.sqlite
│  │  │  ├─ runtime/session-runtime.mjs
│  │  │  ├─ runtime/event-bus.mjs
│  │  │  ├─ runtime/scheduler.mjs
│  │  │  ├─ mcp/server.mjs       # Streamable HTTP + 会话令牌
│  │  │  ├─ http/server.mjs      # 静态、/api/rpc、/ws、/healthz
│  │  │  ├─ http/auth.mjs
│  │  │  └─ plugins/loader.mjs
│  │  └─ tests/contract/*.test.mjs   # 从旧插件 tests 的假宿主提炼
│  ├─ adapter-sdk/               # §5.2 接口 + 合约测试套件
│  ├─ adapter-hermes-acp/
│  ├─ adapter-codex/             # B
│  ├─ adapter-claude-code/       # B
│  ├─ adapter-http-sse/          # B
│  └─ web-shell/
│     ├─ index.html
│     └─ shim.mjs                # ClientContext 垫片
├─ plugins/
│  └─ legacy-plugin/                # 本仓发布产物（plugin.json + dist/ + contracts/），不是源码拷贝
└─ deploy/                       # D：Dockerfile、launchd、systemd、nginx/Caddy 样例
```

## 附录 B：与现有插件复用的具体做法

1. **复用方式是「加载产物」，不是「拷贝源码」。** Kernel 读本仓发布物（`plugin.json:213-214` 声明的 `dist/server.mjs`、`dist/client.mjs`）。本仓继续按现有门禁（`npm run harness:check`、`npm test`、`npm run build`）发版，Studio 与 Kernel 用同一个版本号的同一份产物。
2. **最小验证脚本（Kernel 仓内，推测）：**

```js
// packages/kernel/scripts/smoke-apply.mjs
import { createKernel } from '../src/main.mjs'
const kernel = await createKernel({ dataDir: process.env.DATA_DIR, plugins: ['../../plugins/legacy-plugin'] })
const report = await kernel.rpc('legacy-plugin', 'get-host-capabilities', {})
console.log(report.summary)          // 期望 unavailable = 0
await kernel.close()                 // 期望所有 disposer 执行，进程无残留定时器
```

3. **数据迁移：** `sqlite3 <studio dataDir>/... ".backup <kernel dataDir>/..."` 一类在线备份复制（具体文件名以 `db.mjs` 的 `createDatabase` 为准，推测），复制前确认所有卡终态或空闲。
4. **回滚：** 停 Kernel；Studio 插件从未停用其原数据目录，直接继续使用。Kernel 期间产生的新卡不会回流（单写者设计的代价，需在切换前告知）。

## 附录 C：复核命令

```bash
cd <worktree>
git status --short                                   # 应为空：本报告未改仓库
wc -l src/server/*.mjs | tail -1                     # 29159 total
wc -l src/client/App.jsx src/client/components/*.jsx | tail -1
wc -c src/client/styles.css                          # 324335
ls tests/*.test.mjs | wc -l                          # 203
grep -lE "sessions: \{" tests/*.test.mjs | wc -l     # 105
sed -n 88,104p src/server/host-compat.mjs            # 14 项 + requiredKeys
sed -n 86,102p src/server/index.mjs                  # 120s 注释与 chat.* 订阅
sed -n 3076,3083p src/server/orchestrator.mjs        # agent = cfg.engine
grep -cE "ctx\.rpc\.call" src/client/*.js src/client/*.jsx src/client/components/*.jsx   # 合计 45
sed -n 1,7p src/client/rpc-gate.js                   # 忙锁，不是认证
sed -n 96p sdk/harness/contracts.mjs                 # ctx.extensions.rpc.register
python3 -c "import json;c=json.load(open('contracts/plugin.json'));print({k:len(v) for k,v in c.items() if hasattr(v,'__len__')})"
node -e "require('node:sqlite')"                     # ExperimentalWarning
for r in agentclientprotocol/agent-client-protocol a2aproject/A2A ag-ui-protocol/ag-ui microsoft/autogen open-webui/pipelines grafana/grafana; do gh api repos/$r --jq '[.full_name,.license.spdx_id,.archived]|@tsv'; done
codex --help | grep -E "exec|app-server"; claude --help | grep -E "output-format|mcp-config|resume"; hermes --help | grep acp
# 行号越界检查：提取正文中的 path:line，逐个比较 wc -l（本次 283 处，0 越界）
```
