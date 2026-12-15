# 05 · K5 合约测试网与五条修复（Todo #4）

> **历史归档：2026-12 之前口径，可能含已废设计。** 本文记录 infinite-code 从旧插件宿主过渡到独立内核阶段的调研与实测，现役行为以 [docs/ARCHITECTURE.md](../ARCHITECTURE.md)、[harnesses/README.md](../../harnesses/README.md) 与源码为准。文中「旧插件」「旧平台」指本项目的前身插件及其宿主；提交号指本仓开发历史，在导出的公开仓中可能无法解析；`evidence/` 下的取证件不随公开树发布。品牌现名 WishRun，文中旧品牌名保留原文。

> 用户原话：「infinite-code，推进把旧插件项目作为独立的不依赖旧平台，参考成熟开源项目」
>
> 基线 main `ef75cad`，`npm test` 22/22。本卡后 57/57（新增 35 条：`test/contracts/` 30 条 + `test/k5-fixes.test.mjs` 5 条）。
> 插件仓 `旧插件仓` 只读，引用的行号对应其 当时 HEAD。

## 1. 覆盖面对照表

所有合约用例都经 `createPluginContext`（与 `main.mjs` 同一个工厂）调用 `host.sessions.*`、`ctx.events.on`、`ctx.scheduler.every`，
只有 harness 适配器是假的（`test/contracts/helpers.mjs` 的 `makeHeldAdapter`：prompt 挂起，测试决定何时完成、失败或被 cancel）。
每条用例自建内核与临时数据目录，可单独跑：`node --test --test-name-pattern '<用例名>' test/contracts/<面>.test.mjs`。

| 面 | 文件 | 用例数 | 断言要点 | 来源（插件仓） |
| --- | --- | --- | --- | --- |
| create | `test/contracts/create.test.mjs` | 3 | `{session,id}`、空会话不起 run、title ≤ 500、`get` 返 `is_running`（顶层与 `session.` 两处）、未知 id 404 | `docs/HOST_API.md:43`；`orchestrator.mjs:1367-1373` |
| run | `test/contracts/run.test.mjs` | 6 | `wait:false` 空闲 → `accepted`+`session_id`+`run_id`，返回前零事件；忙 → `queued`+`queue_id`，`chat.run.queued` 同 id；串行（同会话最多 1 个 prompt、按提交顺序）；`wait:true` 只在终态返回（completed 带 usage / failed 带 error）；未知会话 404 | `HOST_API.md:44`；`orchestrator.mjs:3546,7114` |
| messages | `test/contracts/messages.test.mjs` | 3 | 顶层键恰为 `{session,messages,total,offset,limit,hasMore}` 且类型对；offset/limit 翻页不重叠、末页 `hasMore:false`；timestamp 为 Unix 秒；默认值；404 | `HOST_API.md:51,61`；`orchestrator.mjs:7262` |
| stop | `test/contracts/stop.test.mjs` | 4 | 活动 run：恰 1 个 `chat.run.stopped` + 1 个 `abort.completed`，无 `run.stopped`（G1）；排队 run：每个 run_id 恰 1 对终态，不进 harness，二次 stop 不重发（G5）；排队的 `wait:true` 返回 `stopped`；停后可再跑 | `run-end-queue.mjs:13`；`App.jsx:912` |
| connect | `test/contracts/connect.test.mjs` | 5 | 首帧 `resumed` 同步送达，带 `isWorking/runStartedAt/queueLength/session_id`（空闲与运行中各一）；句柄方法全集、`close()` 只停投递不停 run；完成流事件序列，`usage.updated` 带 `isEstimated`（G3）；失败流恰 1 个 `run.failed` | `orchestrator.mjs:1327-1356`；`App.jsx:880-912`；`stream-events.js:377,451`；`STUDIO_RETURNS.md` HostSession 段 |
| events | `test/contracts/events.test.mjs` | 5 | 每个 `chat.*` 事件是 PluginEvent 形状、`data.session_id` 等于其 run 的会话、按插件的 `readHostEventFields` 解析结果一致；completed/failed/stopped 混合场景每个 run_id 恰 1 个终态；`chat.usage.updated` 形状（G3）；无用量不编造；**读插件源码核对事件名**（终态集、usage 名、RUN_END_TYPES） | `index.mjs:93`；`orchestrator.mjs:10922-10935,11038,11190`；`sdk/src/contexts.ts:5-13` |
| scheduler | `test/contracts/scheduler.test.mjs` | 4 | `every()` 返回 disposer、每 tick 新 RunContext（独立 runId、120 s signal、可达 host）；上一 tick 未完不重入；disposer / shutdown 停表；缺失或抛错的 action 不外泄；间隔下限 100 ms | `index.mjs:86-88,153-157`；`host-compat.mjs:99` |

验收清单第 2–4 项的断言位置：

| 要求 | 断言 |
| --- | --- |
| `wait:false` 返 accepted/queued + session_id/run_id/queue_id | `run.test.mjs` 前两条 |
| `wait:true` 返终态 | `run.test.mjs`「wait:true → resolves only with a terminal result」「… status failed」；`stop.test.mjs`「queued wait:true caller resolves with status stopped」 |
| `sessions.get` 返 `is_running` | `create.test.mjs`「get/list」；`stop.test.mjs` 活动 run 停后为 false |
| connect 首帧 `resumed` 带 `isWorking` | `connect.test.mjs` 前两条 |
| 每 run_id 终态只发一次 | `events.test.mjs` 第二条；`stop.test.mjs` 前两条；`run.test.mjs` 串行条；`connect.test.mjs` 完成/失败流 |
| messages 分页形状 | `messages.test.mjs` 前两条 |
| 事件 `data.session_id` 正确 | `events.test.mjs` 第一条（两会话并发，逐事件核对） |

## 2. 五条修复

| ID | 位置 | 修法 | 锁住它的用例 |
| --- | --- | --- | --- |
| G1 | `src/session-runtime.mjs:29`（`CONNECT_EVENTS.stopped`）、`:307-310`（`emitStopped`） | connect 流的停止终态由 `run.stopped` 改为 `abort.completed`；业务事件仍是 `chat.run.stopped` | `stop.test.mjs` 第 1、2 条；`events.test.mjs` 末条（读 `App.jsx` 终态行） |
| G3 | `src/session-runtime.mjs:29,33`（事件名）、`:39-48`（`normalizeUsage`）、`:256`、`:285-286` | connect 流 `run.usage` → `usage.updated`；业务事件 `chat.run.usage` → `chat.usage.updated`；usage 补 `isEstimated:false`，非法计数置 null，harness 无用量就不发 | `connect.test.mjs` 第 4 条；`events.test.mjs` 第 3、4、5 条 |
| G5 | `src/session-runtime.mjs:350-365`（`stop`） | 排队 run 在 `await adapter.cancel` **之前**同步改为 stopped 并各发一次 `abort.completed` + `chat.run.stopped`，所以 `pump()` 不会在中间把它捡起来；排队中的 `wait:true` 因状态变终态而返回 | `stop.test.mjs` 第 2、3 条；`events.test.mjs` 第 2 条 |
| G15 | `src/shared/limits.mjs:5`（唯一常量）、`src/ctx.mjs:9-11`（改为 re-export）、`src/mcp-bridge.mjs:19,47-49,97-125,135-141` | `CALL_TIMEOUT_MS = RUN_TIMEOUT_MS`（120000，原 180000）；可选 `callTimeoutMs` 只能缩短、超过 120 s 被钳回；同时监听 `makeRun()` 给的 signal，句柄过期或插件关闭时调用立即结束；失败且无内容时把错误文本回给 agent（原来回空串，超时对 agent 不可见） | `k5-fixes.test.mjs` 前 3 条（含「src/ 无 180000 字面量」） |
| G17（含 G27） | `src/shared/redact.mjs`（新）、`src/acp/client.mjs:10,42-46,89,117-118`、`scripts/redact-evidence.mjs:19-20` | 帧日志每行写盘前 `redactText`（MCP 令牌整段 → `mcp_<redacted>`，记忆令牌、Bearer 值）；新建帧日志 600；harness stderr 与不可解析行进日志前同样脱敏；证据脚本改为 import 同一组正则 | `k5-fixes.test.mjs` 后 2 条（真子进程：磁盘帧日志 0 处令牌、2 处 `mcp_<redacted>`、权限 600、stderr 日志已脱敏）；`evidence-redaction.test.mjs` 2 条照旧通过 |

修前对照（RED）：把 `src/session-runtime.mjs`、`src/mcp-bridge.mjs`、`src/acp/client.mjs` stash 回 `ef75cad` 版本再跑新用例，
`connect` 流 usage 用例与 `run` 的 queued / wait:true usage 用例失败，`k5-fixes` 因缺 `CALL_TIMEOUT_MS` 导出失败（4 fail / 12）。

## 3. 合约来源冲突与取舍

| 冲突 | 取舍 | 理由 |
| --- | --- | --- |
| 停止的 connect 事件：K4 发 `run.stopped`；`STUDIO_RETURNS.md:122,128` 写 `abort`；`App.jsx:912` 认 `abort.completed` 与 `abort` | 发 `abort.completed` | 两者前端都认；`abort` 在 Studio 里还是「停止指令」的名字（「显式 stop 发出原有 abort 指令」），用 `abort.completed` 表示「已停」不会被误读成指令 |
| 业务用量事件：SDK `PLUGIN_EVENT_TYPES` 没有任何 usage 名；orchestrator 读 `chat.usage.updated` / `chat.run.usage.updated` | 发 `chat.usage.updated` | 以插件实际消费为准；与 connect 流的 `usage.updated` 同词干 |
| 卡片要求断言 `payload.session_id`；SDK `PluginEvent`（`contexts.ts:5-13`）没有 `payload` 字段 | 只发 `data.session_id`；断言「若有 payload，必须与 data 一致」并用插件的 `readHostEventFields` 解析 | 插件优先读 `data.session_id`，`payload` 只是兜底；凭空加一个 SDK 没有的字段等于另造形状 |
| `queue_id`：卡片写「accepted/queued + session_id/run_id/queue_id」；`HOST_API.md:44` 写「可用 run_id/queue_id」 | `accepted` 返 `session_id/run_id`，`queued` 另加 `queue_id`（= run_id） | Studio 的 queue_id 指排队项；插件统一读 `run_id \|\| queue_id`（`orchestrator.mjs:3546` 等 5 处），两种形状都能用 |
| connect 首帧是同步回调还是异步 | 同步，在 `connect()` resolve 前送达 | orchestrator 的探针 1.8 s 超时；同步送达最保守 |

## 4. 没做的（K5 范围内另有差距，未在本卡要求中）

G2（`message.created`）、G4（`run.completed.output` 与真实 StopReason）、G6（`wait:true` 的 `timeout_ms`）、G12、G16、G18、G22–G25
仍按 `docs/04-oss-alignment.md` §2 的状态。G17 修复前写下的 `~/.infinite-code/logs/*.jsonl` 仍含明文令牌 URL，本卡不改写本机历史日志。
`src/mcp-bridge.mjs` 的调用日志仍记令牌前 10 个字符（`mcp_` + 6 hex，`7f6a719` 的既有做法与其用例），没有改。
