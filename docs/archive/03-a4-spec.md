# A4 实施规格（未施工，转为新仓库的建设方案）

> **历史归档：2026-12 之前口径，可能含已废设计。** 本文记录 infinite-code 从旧插件宿主过渡到独立内核阶段的调研与实测，现役行为以 [docs/ARCHITECTURE.md](../ARCHITECTURE.md)、[harnesses/README.md](../../harnesses/README.md) 与源码为准。文中「旧插件」「旧平台」指本项目的前身插件及其宿主；提交号指本仓开发历史，在导出的公开仓中可能无法解析；`evidence/` 下的取证件不随公开树发布。品牌现名 WishRun，文中旧品牌名保留原文。

> 状态：**已停止施工**。按用户 2026-12-09 决定：本插件仓库不动，本项目只做调研与技术梳理；
> 若独立可行性通过，另开仓库与新项目后再实现。本文件是那次施工的任务书原文，保留作为未来新仓库的
> 第一份实施规格（其中的"已核实事实"仍然有效，可直接引用）。

原卡：#254，已取消，工作树与分支已清理。

---

# A4：接 Hermes ACP 适配器 + 每会话 MCP 桥，让一张真卡跑完整链路

## ① 目标（一句话）
把 #253 的空壳 host 换成真引擎：kernel 起 `hermes acp`，让插件派出的**真卡**在 Hermes 会话里干完活，走完 `queued → building → 门禁 → reviewing → 合并`，并证明 MCP 工具调用拿到的是**正确会话身份**。

## ② 已核实事实（勿重复调研，全部可复核）
1. 前序：#253 原型。`kernel/` 是零依赖 Node 壳：`main.mjs`、`src/{ctx,host,events,http,plugin-loader}.mjs`、`web/shim.mjs`、`acp-probe/`（探针，**已验证可起 hermes acp 并带每会话 mcpServers**）、`tests/kernel.test.mjs`。原型已归档到本目录 `../prototype/kernel/`。
2. 该壳 `host.sessions.run` 只记录输入返 `accepted`，**没有任何引擎**（`kernel/src/host.mjs` 注释写明 NO agent engine）。
3. ACP 实测结论（本目录 `02-KERNEL最小验证实测.md` §1，原始帧在 `../evidence/acp-frames.jsonl`）：
   - `session/new` 支持每会话 `mcpServers`：stdio（`env:[{name,value}]`）与 HTTP（`{type:'http',name,url,headers:[{name,value}]}`）。
   - **`initialize` 不宣告 `mcpCapabilities.http`，却接受 HTTP 条目 → 必须手写 JSON-RPC 帧（一行一帧），不能用官方 TS SDK。**
   - 恢复/加载会话须重新带 `mcpServers`。
   - 起进程命令是 `hermes acp --accept-hooks`；`initialize` 响应 `agentInfo={name:'hermes-agent',version:'1.0.0'}`、`agentCapabilities.sessionCapabilities={fork,list,resume}`，响应里还带 `models/modes/configOptions/_meta` 模型目录。
   - 模型调工具时 `session/update` 里出现 `kind:'other'` 的 tool 事件与 `content` 文本块；`session/prompt` 结束帧是 `{stopReason:'end_turn', usage:{cachedReadTokens,inputTokens,outputTokens,thoughtTokens,totalTokens}}`。**usage 在 prompt 响应的 `result.usage` 里**，这是 token 统计的取数点。
   - 探针实测：Hermes 会先发 `server/discover`，MCP 服务端不回会失败。
4. 插件侧真实行为（这些决定实现方式，别凭想象；行号指旧插件 0.9.98 版本）：
   - `run` 期望契约在 `docs/HOST_API.md:46,56-60`：`wait:false` 返 accepted/queued + session_id/run_id/queue_id；`wait:true` 返终态；`timeout_ms` 1–1800000。
   - **探活是硬约束**：`orchestrator.mjs:1340-1382` 先用 `host.sessions.connect` 等 `resumed`/`app.resumed` 读 `isWorking`；拿不到才退到 `sessions.get` 读 `is_running|running|isWorking|...`；两者都没有就 `{known:false, isWorking:true}`（fail-closed）。**如果 `get` 不返回 `is_running` 且 `connect` 首帧不发 `resumed`，整条流水线永远以为"还在跑"，卡死不动。**
   - 引擎目录：`orchestrator.mjs:1385-1407` 的 `probeLiveEngines` 用 `host.agents.list()` 取 `{id,name,vendor,status:{installed,version},modes}`；空数组 → `installedEngineCount:0`。
   - 模型目录：`getModelCatalog`（`orchestrator.mjs:1526-1570`）先打 `host.request('/api/hermes/available-models')`，期望 `{groups:[{provider,label,models:[{id,name}]}], default_provider, default}`；空则退 `host.models.list`。
   - 事件收口：`src/server/index.mjs:91-102` 订阅 `chat.*`，`deferRunEnd` 为真时走 `handleHostEventDeferred`；事件里的 session 由 `data.session_id`/`payload.session_id` 决定（`orchestrator.mjs:10922-10935`）。
   - 消息读取：`sessions.messages` 返 `{session, messages, total, offset, limit, hasMore}`，插件读 `role`/`id`/`content`/`timestamp`/`tool_calls`/`tool_call_id`。
   - 门禁命令来自 **project.testCommand**（`orchestrator.mjs:8387` 拼提示，`testGateImpl({cwd, command})`），不是自动探测。
5. MCP 工具身份：`src/server/mcp-tools.mjs:1327` 起明确用 `run.identity.sessionId` 判定调用者；`run.identity` 还带 `userId`(number)/`profile`。原型的 `makeRun(identityOverride)` 已支持传入 `sessionId`。
6. 硬环境：Node v22.23.2；本机**无 `/usr/bin/sh`**；`node:sqlite` 仍打 ExperimentalWarning；后台服务用 `lsof -ti tcp:<port> -sTCP:LISTEN` 取 PID。
7. 取证/日志必须放仓库外（仓库内会触发 `tests/contracts.test.mjs` 的个人路径扫描）。

## ③ 要做的事

### （一）`src/adapters/hermes-acp.mjs`
手写 ACP 客户端（stdio，一行一帧，禁止用官方 SDK）：
- `start()`：spawn `hermes acp --accept-hooks`，握手 `initialize`（protocolVersion 1），拿 `agentInfo`/`agentCapabilities`/模型目录。
- `createSession({ cwd, mcpServers })` → `session/new`，返回 `{ sessionId, models }`。
- `prompt(sessionId, text)` → `session/prompt`，返回 `{ stopReason, usage }`。
- `cancel(sessionId)` → `session/cancel`（不支持则杀子进程并在 README 标注）。
- 消费 `session/update` 帧：`content` 文本块、`kind:'other'` 的 tool 事件 → 中间事件 `{type:'text.delta'|'tool.started'|'tool.completed'|'status'}`。
- 一个 ACP 子进程可服务多会话；子进程死掉要把所有在跑的会话标 failed 且只发一次终态。
- 帧日志（可开关）写 `logs/acp-frames.jsonl` 供取证。

### （二）`src/mcp-bridge.mjs`（每会话令牌 → 身份）
Streamable HTTP，路径 `/mcp/<token>`：
- 支持 `initialize`、`notifications/initialized`、`tools/list`、`tools/call`、**`server/discover`**。
- token → `{sessionId, userId, profile}`（进程内签发，一会话一令牌，随会话销毁失效）。
- `tools/list` 来自 `registries.tools`（36 个），映射 `{name,description,inputSchema}`。
- `tools/call` 执行 `tool.execute(input, makeRun({sessionId}))` —— **必须把 sessionId 塞进 RunContext 的 identity**。`ToolResult{ok,content,data,error}` → MCP `content[]`，`ok:false` 置 `isError:true`。
- 每次调用写一行日志 `{at, token(截断), sessionId, profile, tool, ok, ms}`。

### （三）`src/session-runtime.mjs` + 改 `host.mjs`
- 每会话串行队列：跑着时新 run 返 `queued` + `queue_id`，出队时发 `chat.run.started`。
- 跑 run：`acp.prompt` → 中间事件同时分发给
  - `connect` 订阅者：`SessionEvent` 形状，**首帧必须是 `resumed` 且带 `isWorking:true`**；
  - 插件事件总线：`chat.run.started|completed|failed|stopped`、`chat.tool.*`、`chat.message.created`，`data.session_id`/`data.run_id` 必须正确。
- 终态只发一次（以 run_id 去重）：成功带 usage，失败带 error，stop 后发 `chat.run.stopped`。
- 消息落库形状可被插件读回：user 行 + assistant 行（含 `reasoning?`、`finish_reason`）+ tool 行；`sessions.messages` 分页返回 `{session,messages,total,offset,limit,hasMore}`。
- `sessions.get` 必须返回 `is_running`（实时从运行时读）；`sessions.stop` 真中止并把 `is_running` 置 false。
- `sessions.setModel` 走 ACP `session/set_model`（不支持则按 `host-compat.mjs` 降级约定返回不支持）。

### （四）引擎与模型目录
- `host.agents.list()` 返真实探测：`{id:'hermes', name:'Hermes', vendor:'hermes', status:{installed:true, version:<initialize 的 agentInfo>}, modes:['global','scoped']}`。探测不到返 `installed:false`，不许硬编码 true。
- `host.request('/api/hermes/available-models')` 返真实 `{groups, default_provider, default}`，数据源用 ACP `session/new` 的 `models` 字段或 Hermes 只读配置；**不许编造模型名**。
- `host.request('/api/hermes/config')` 返最小真实信息，没有就空对象但在报告说明模型如何选定。

### （五）跑通一张真卡（核心验收）
1. scratch demo 仓：`<home>/demo-repo`，`git init`，`package.json`（`scripts.test = "node --test"`）、一个源码文件、一个测试文件，初始提交，默认分支 main。
2. 数据目录里建 project（`testCommand` = `node --test`）、建话题、建卡。卡要小到一两次 prompt 能做完，例如：「给 `greet.js` 增加 `export function greet(name)` 返回 `Hello, <name>!`，并在 `greet.test.mjs` 加一条断言」。
3. 派工 → worker 在隔离工作树真干 → 门禁跑 `node --test` → 审查 → 合并进 demo 仓 main。
4. 取证：每阶段 `phase` + 时间戳、最终合并 SHA、门禁 rc、审查结论。
5. **MCP 身份取证**：桥日志里 worker 与 chief/reviewer 两个不同会话的工具调用各自身份正确，点名"哪个工具、哪个 sessionId、插件据此做了什么判定"。
6. token 用量：贴每次 `session/prompt` 的 `usage`，给总 token 与轮数。

> 允许的退化：真总管多轮不稳定时可改以 chief 身份走 kernel RPC 驱动 `create_todo`/`run_build`，但必须写明退化点、原因与 token 消耗；worker/reviewer 仍须是真会话。

### （六）测试
`node --test` 全绿，新增至少 3 条：ACP 帧解析（录制 fixture，不连网）、队列串行、MCP 令牌→身份映射。

## ④ 硬约束（新仓库里同样适用）
1. 业务层 `src/`、`contracts/`、`tests/` 不动；探索期只加新目录。
2. 生产数据目录只读；实验用自己的数据目录。
3. demo 仓独立于产品仓。
4. 不许伪造事件、usage、MCP 调用日志；日志必须由真实进程写。
5. 本机无 `/usr/bin/sh`。
6. token 要省：demo 卡要小，重跑整张卡不超过 3 次并写在报告里。

**非目标：** 多 harness（B 阶段）；鉴权/多用户；UI 打磨；完整合约测试套件；改业务层。

## ⑤ 开放问题
- ACP 子进程模型（一进程多会话 vs 一会话一进程）：实测稳者优先，写进 README。
- 中间事件复用 `sdk/src/agents.ts:51-55` 的 `AgentEvent` 形状（建议复用，便于 B 阶段多 harness 统一）。
- 模型选择：优先用 `session/new` 给的默认，不强行 `set_model`。
