# 04 · OSS 对标设计：0.2.0 架构、工程化基线与 K6 施工规格

> **历史归档：2026-12 之前口径，可能含已废设计。** 本文记录 infinite-code 从旧插件宿主过渡到独立内核阶段的调研与实测，现役行为以 [docs/ARCHITECTURE.md](../ARCHITECTURE.md)、[harnesses/README.md](../../harnesses/README.md) 与源码为准。文中「旧插件」「旧平台」指本项目的前身插件及其宿主；提交号指本仓开发历史，在导出的公开仓中可能无法解析；`evidence/` 下的取证件不随公开树发布。品牌现名 WishRun，文中旧品牌名保留原文。

> 用户原话：「infinite-code，推进把旧插件项目作为独立的不依赖旧平台，参考成熟开源项目」
>
> 本文只做设计，不改代码。所有外部事实的查询日期是 **2026-12-09**（北京时间），版本号是当天 GitHub API / npm / 官方仓库 main 分支的值，之后可能变化。
>
> **时点：** 首版（`347dd41`）按旧 main `b6584e4` 写成。本版（返工）先把 main `e96f5b7` 合进本分支（合并提交 `5c1542c`，无冲突），§0、§0.1、§2、§3 按合并后的文件重写。期间 main 新增 6 个提交：`4d15a12`、`4119198`、`7f6a719`、`f369597`、`85f2499`、`e96f5b7`，其中 `85f2499` 落地工程化基线、`e96f5b7` 合入 K4（`git log --oneline b6584e4..HEAD`）。

## 0. 结论先行

1. **接入层照搬 ACP 生态的现成格式，不另造。** `harness.json` 直接采用 ACP Registry 的 `agent.json` 字段（`id/name/version/distribution/license_url…`），本地启动段采用 Zed `agent_servers` 的 `{command,args,env}` 形状，内核私有字段只放进 ACP 约定的 `_meta` 扩展位。Codex 与 Claude 都已有 Apache-2.0 的 ACP 适配器（`@agentclientprotocol/codex-acp@2.13.0`、`@agentclientprotocol/claude-agent-acp@0.115.1`），所以 **K6 = 把 Hermes 适配器抽成通用 ACP 适配器 + 两份 harness.json + 合约测试**，不写 CLI JSONL 适配器。
2. **事件命名三方对齐：内部 HarnessEvent 跟 SDK `AgentEvent`，对插件的 connect 流跟 Studio `SessionEvent`，AG-UI 只当核对表。** K4 现状有 5 处名字或字段与插件前端实际消费的不一致（§2 G1–G5），其中「停止」和「用量」两类事件前端根本不认，属于 K5 必修。
3. **K4 已合入 main（`e96f5b7`），其中 3 处碰了铁律或安全要求，合入后仍然成立（发现，未修）**：MCP 工具超时 180 秒，超过 120 秒预算（G15，`src/mcp-bridge.mjs:16,96`）；ACP 帧日志写盘时不脱敏，每会话 MCP 令牌明文落进 `~/.infinite-code/logs/`（G17，`src/acp/client.mjs:40-48`；`7f6a719` 只截断了 MCP 调用日志里的令牌，提交进仓的 `evidence/k4-final/` 是脚本事后截断，写盘代码没变）；排队中的 run 被 stop 时一个终态都不发（G5）。这些由 K5 修。
4. **工程化基线六类文件已由 `85f2499` 落地**：`.nvmrc`、`.github/workflows/ci.yml`、`CHANGELOG.md`、`CONTRIBUTING.md`、`SECURITY.md`、`package.json` 的 `repository/bugs/homepage` 元数据（`git show --stat 85f2499`）。**仍未落地、留作 P0 的只剩三项**：帧日志与 stderr 脱敏（G17、G27）、错误码登记表（§3.4）、单一版本源（`'0.1.0'` 仍写死在 `src/acp/client.mjs:135`、`src/mcp-bridge.mjs:126`，G21）。另有一项小缺口：`CHANGELOG.md:8` 的 `[Unreleased]` 是空的，没记 K4 合入。
5. **许可证结论与 01 文档一致**，有 3 处补正（AutoGen 代码许可从「推测」升为实测 MIT；OpenHands 仓库根目录已没有 `enterprise/`；Windmill 的客户端 SDK 是 Apache-2.0），另新增 1 处风险：ACP Registry 把 `claude-acp` 标为 `proprietary`，与其仓库 LICENSE（Apache-2.0）不一致，见 §1.3。
6. **K4 合入后新增一条发现（G29）**：`hermes acp` 会加载 `~/.hermes/config.yaml` 的全局 `mcp_servers`，其中 `旧插件` 指向 Studio 生产插件，引擎会话一旦连上就能写生产看板（`README.md:97-100`，K4 真卡运行观察到）。这违反「不指向 Studio 生产数据目录」的红线，建议与 G15/G17 同批进 K5。

### 0.1 引用记号

| 记号 | 指向 | 怎么复核 |
| --- | --- | --- |
| `本仓:path:line` | 当时任务工作树（合并 main `e96f5b7` 后的提交 `5c1542c`）的已提交文件 | 在本工作树直接 `sed -n` |
| `K4:path:line` | K4 实现文件。首版写作时它们是主仓未提交改动，现已由 `4d15a12`/`7f6a719` 入仓、`e96f5b7` 合入 main，**与 `本仓:` 指同一份文件**，记号保留只为标出这是 K4 代码 | 在本工作树直接 `sed -n`；下表核对首版快照与合并后是否同一 blob |
| `旧插件@HEAD:path:line` | 插件仓 `旧插件仓` 当前 当时 HEAD（只读） | `在旧插件仓 `git show <HEAD>:path`` |
| `01:line` | `本仓:docs/01-feasibility.md`（与 `旧插件仓的同名可行性文档` 逐字节相同，`diff` 实测无差异） | — |

K4 文件：首版快照（主仓未提交，2026-12-09）与合并 `e96f5b7` 后的本工作树对比（`git hash-object` 前 12 位 / 行数）：

| 文件 | 首版快照 | 合并后 | 行号是否漂移 |
| --- | --- | --- | --- |
| `main.mjs` | `33def7c2f382` / 152 | 同 | 否 |
| `src/ctx.mjs` | `254740ddb384` / 259 | 同 | 否 |
| `src/host.mjs` | `cf0542d658dd` / 224 | 同 | 否 |
| `src/http.mjs` | `e171bf15b557` / 118 | 同 | 否 |
| `src/session-runtime.mjs` | `f28af921b346` / 381 | 同 | 否 |
| `src/mcp-bridge.mjs` | `400466dbbd3e` / 199 | `91586269699a` / 202 | **是**：`7f6a719` 在第 67-69、105-106 行加了令牌截断，之后的行号 +3；本文引用已按合并后改正 |
| `src/acp/client.mjs` | `6fdc9f1d978c` / 169 | 同 | 否 |
| `src/adapters/hermes-acp.mjs` | `347576fd24d8` / 189 | 同 | 否 |
| `web/shim.mjs` | `fa16d34fd49a` / 121 | 同 | 否 |
| `test/runtime.test.mjs` | `04f234a81927` / 224 | `4dc189ca4448` / 258 | 是（`7f6a719` 增加用例）；本文引用已改正 |
| `scripts/smoke-card.mjs` | （首版未登记） | `35bb5af9b2e8` / 281 | — |

复核命令（本工作树）：`for f in main.mjs src/*.mjs src/acp/client.mjs src/adapters/hermes-acp.mjs web/shim.mjs test/runtime.test.mjs scripts/smoke-card.mjs; do echo "$(git hash-object $f | cut -c1-12) $(wc -l <$f) $f"; done`

---

## 1. 借鉴落地表

### 1.1 01 文档 §7 的 17 家（01:526-544）

许可证列是 2026-12-09 用 `gh api repos/<repo>/license` 取 `spdx_id`，并 base64 解出 LICENSE 原文首段核对的结果；「与 01」列对照 01:526-544。

| # | 项目（版本/日期） | 许可证（LICENSE 原文） | 与 01 | 采用? | 借什么 / 理由 | 落到本仓 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | **ACP** `agentclientprotocol/agent-client-protocol`，schema-v1.36.1（2026-12-07）；TS SDK `@agentclientprotocol/sdk` 2.13.2 | Apache-2.0 / Apache-2.0（原文首行「Apache License Version 2.0」） | 一致 | **采用协议，不采用 SDK 运行时依赖** | 采用 v1 方法集（`initialize / session/new / session/prompt / session/cancel / session/load / session/resume / session/close`，见 `schema/v1/meta.json`）和 `SessionUpdate` 19 种 kind、`StopReason` 5 种、`ToolCallStatus` 4 种作为映射全集。SDK 不进运行时：Hermes 不宣告 `mcpCapabilities.http` 却接受 HTTP MCP，按能力位发帧的严格客户端会拒发（K4:src/acp/client.mjs:3-5，02 实测）。SDK 只在测试里拿类型/schema 做校验（可选） | `src/harness/acp/client.mjs`（现 K4:src/acp/client.mjs）、`src/harness/acp/map-update.mjs` |
| 2 | **MCP** `modelcontextprotocol/modelcontextprotocol`，schema 目录最新 `2026-07-28`；`typescript-sdk` v2.5.0（2026-12-08） | 两仓 LICENSE 原文相同：「MIT → Apache-2.0 过渡中，新贡献 Apache-2.0，文档 CC-BY-4.0」；API 显示 NOASSERTION | 一致（01 写 TS SDK「NOASSERTION」，原文核对为同一段过渡声明） | **采用协议，不采用 SDK** | 采用 Streamable HTTP + JSON 响应、`notifications/tools/list_changed`；补上 transports 规范的两条 MUST：校验 `Origin`、处理 `MCP-Protocol-Version` 头（`docs/specification/2025-11-25/basic/transports.mdx` 第 78-81、265-280 行）。零依赖策略不变（`本仓:README.md` 运行要求） | `src/mcp/bridge.mjs`（现 K4:src/mcp-bridge.mjs） |
| 3 | **A2A** `a2aproject/A2A`（main 2026-12-09） | Apache-2.0 | 一致 | **不采用实现；只借 Agent Card 思路** | 场景是编排者调 harness，不是对等 agent 网络（01:548）。能力自描述这件事已由 ACP Registry 的 `agent.json` 覆盖（§1.2 #18），不必再引入第二套 | 无代码；`harness.json` 字段设计参考 |
| 4 | **AG-UI** `ag-ui-protocol/ag-ui`，spec 1.0（`spec/1.0/schema.json`），`@ag-ui/core` 1.0.5，release/2026-12-08 | MIT | 一致 | **不采用为线协议；采用为命名核对表** | 31 个 `EventType`（RUN_STARTED…SUBAGENT_ERROR）用来查漏：发现内核缺「快照」（MESSAGES_SNAPSHOT）与「消息结束」两类，对应 Studio 的 `resumed.events` 与 `message.created`（§1.4）。不替换 `SessionEvent`：插件前端围绕它写了归并逻辑（`旧插件@HEAD:src/client/stream-events.js:367-460`） | `docs/harness.md` 事件对照表；`src/runtime/event-names.mjs` 注释 |
| 5 | **LangGraph** `langchain-ai/langgraph`（main 2026-12-09）；Platform | 库 MIT（原文「Copyright (c) 2024 LangChain, Inc.」）；Platform 为商业服务（推测，沿用 01:532，本次未核定价页） | 一致 | **不采用** | thread/run/checkpoint/interrupt 概念已被插件的卡片、澄清卡、run-end 队列覆盖；Python 运行时与本仓零依赖 Node 冲突 | 无 |
| 6 | **CrewAI** `crewAIInc/crewAI`（main 2026-12-09） | MIT（原文「Copyright (c) 2025 crewAI, Inc.」+ MIT 正文） | 一致 | **不采用** | 角色/任务抽象插件已有更具体实现（01:533） | 无 |
| 7 | **AutoGen** `microsoft/autogen`，`archived=true` | 仓库 LICENSE = CC-BY-4.0（文档）；**`LICENSE-CODE` 原文 = MIT**（「MIT License / Copyright (c) Microsoft Corporation.」） | 一致，且把 01:534 的「推测」升为实测 | **不采用** | 已归档，无维护 | 无 |
| 8 | **OpenHands** `OpenHands/OpenHands`（main 2026-12-09）；Agent 核心已在 `OpenHands/software-agent-sdk` v1.67.0（2026-12-08） | 两仓均 MIT（原文「Copyright © 2025 OpenHands contributors」/「Copyright (c) 2026 OpenHands contributors」） | **补正**：01:535 说「仓库内 enterprise 目录另有许可（推测）」；2026-12-09 根目录列表已无 `enterprise/`（`gh api repos/OpenHands/OpenHands/contents/enterprise` 返回 404） | **采用思路，不采用代码** | 借 `EventLog` 的「每事件一条、按序号落盘、可回放」（`openhands-sdk/openhands/sdk/conversation/event_store.py` 的 `class EventLog`、`append()`），对应把内核 connect 事件写进 SQLite 以支撑 `resumed.events` 快照（G24）。沙箱隔离留到 D 阶段 | `src/runtime/session-store.mjs`（新增 `events` 表） |
| 9 | **Goose** `aaif-goose/goose` v1.62.0（2026-12-04） | Apache-2.0 | 一致 | **采用两点** | ① 「扩展 = MCP 服务器」（`documentation/docs/getting-started/using-extensions.md` 第 12 行），与本仓「插件工具经 MCP 桥暴露」同构，证明路线主流；② Goose 可经 ACP 被驱动（`documentation/docs/oi-kit/acp/index.md`「Build an app over ACP」），是 K6 之后第三个 harness 的低成本候选（只需一份 harness.json）。它不在 ACP Registry 的 Codex/Claude 之前做，因为插件引擎表里没有 `goose`（`旧插件@HEAD:src/server/db.mjs:1470-1472` 只认 claude-code/codex/dsh/qwen/grok/hermes） | `harnesses/goose/harness.json`（K6 之后，可选） |
| 10 | **VS Code Extension API** `microsoft/vscode`（main 2026-12-09） | MIT（`LICENSE.txt`） | 一致 | **采用模式** | 声明式 `contributes` + 懒激活 `activationEvents` + `activate()` 返回 Disposable（https://code.visualstudio.com/api/references/contribution-points 、https://code.visualstudio.com/api/references/activation-events ）。本仓已有对应物：`plugin.json` 声明 + `apply(ctx)` 返回 disposer + 逆序释放（`本仓:src/plugin-loader.mjs:21-43`）。0.2.0 要补的是 harness 也走「声明在前、`detect()` 懒探测」：注册表读 `harness.json` 不起进程，首个会话才 spawn | `src/harness/registry.mjs` |
| 11 | **Grafana plugin SDK** `grafana/grafana-plugin-sdk-go`（main 2026-12-08）；Grafana 本体 | SDK Apache-2.0；本体 **AGPL-3.0**（原文「GNU AFFERO GENERAL PUBLIC LICENSE Version 3」） | 一致 | **只借思路，C 阶段后段才做** | `plugin.json` + 后端插件独立进程、经 RPC 通信的隔离模型（https://grafana.com/developers/plugin-tools/key-concepts/backend-plugins/ ）。0.2.0 只有一个可信插件，同进程加载够用；不读、不复制 Grafana 服务端代码 | 无（记入 C 阶段待办） |
| 12 | **Backstage** `backstage/backstage`（master 2026-12-08） | Apache-2.0 | 一致 | **采用模式** | 新后端系统的 service ref + extension point：插件声明依赖哪些服务，宿主按依赖注入（https://backstage.io/docs/backend-system/architecture/services 、…/extension-points ）。落到本仓：`ctx` 工厂按 `manifest.permissions` 裁剪注入面（现在 `K4:src/ctx.mjs:100` 只是原样透传 permissions，没有裁剪）；`harness` 作为新增 extension point 由内核提供，插件不 import 内核内部路径（01:515） | `src/kernel/ctx.mjs` |
| 13 | **Open WebUI** `open-webui/open-webui`；**Pipelines** `open-webui/pipelines`（`archived=true`） | 主仓「Open WebUI License」：BSD-3 + 第 4 条品牌条款（滚动 30 天内终端用户超过 50 人不得改动品牌）；Pipelines MIT | 一致 | **不采用代码** | 只借 Pipe/Filter/Action 三类插件分类作为 C 阶段命名参考 | 无 |
| 14 | **Dify** `langgenius/dify`；`langgenius/dify-plugin-daemon` | 主仓「modified Apache 2.0」：未授权不得多租户运营、不得改 `web/` 前端 LOGO；daemon Apache-2.0 | 一致 | **不采用代码** | 只借插件 manifest 权限声明与包签名思路；签名在 0.2.0 不做（单插件、本机可信） | 无 |
| 15 | **Temporal** `temporalio/temporal`（main 2026-12-09） | MIT（原文「Copyright (c) 2025 Temporal Technologies Inc.」） | 一致 | **不引入**（§5） | 只借原则：活动幂等、心跳、确定性重放。插件已有 run-end 队列 + reconcile 网在做（01:542）；内核侧对应「终态只发一次」与 120 秒句柄 | 无 |
| 16 | **Windmill** `windmill-labs/windmill` | LICENSE 原文：主体 AGPLv3，`enterprise` 编译开关下代码为专有许可；`python-client/ deno-client/ go-client/ powershell-client/` 与 OpenAPI 文件为 Apache-2.0 | 一致，**补正**：01:543 只写「AGPLv3 + 专有企业特性」，漏了客户端 SDK 是 Apache-2.0（不影响结论） | **不引入** | — | 无 |
| 17 | **Kestra** `kestra-io/kestra`（develop 2026-12-09） | Apache-2.0 | 一致 | **不引入** | YAML 流水线与「卡 → 派工」模型不匹配（01:544） | 无 |

### 1.2 补充的第三方参照（回答开放问题 ⑤）

01 §7 之后 ACP 生态出现了三样直接可用的东西，它们比 OpenHands 事件流、Goose 扩展模型更贴本仓的 K6，所以补进来；OpenHands 与 Goose 的取舍已写在 #8、#9。

| # | 项目（版本/日期） | 许可证 | 采用? | 借什么 / 理由 | 落到本仓 |
| --- | --- | --- | --- | --- | --- |
| 18 | **ACP Registry** `agentclientprotocol/registry`（main `b6f101c`，2026-12-09） | Apache-2.0 | **采用格式** | `agent.json` schema（`agent.schema.json`：必填 `id,name,version,description,distribution`；`id` 匹配 `^[a-z][a-z0-9-]*$`；`distribution` 只允许 `binary/npx/uvx` 且 `additionalProperties:false`；顶层不禁止额外字段）。Zed 的 External Agents 也以它为主安装渠道（https://zed.dev/docs/ai/external-agents 「Install from the ACP Registry」节）。`harness.json` 直接用它的字段名，K6 不另造格式 | `harnesses/<id>/harness.json`、`src/harness/manifest.mjs` |
| 19 | **acp-tck** `agentclientprotocol/acp-tck` v0.5.0（实验性） | Apache-2.0 | **采用为 K6 前置探针** | 它把 agent 当 stdio 子进程拉起，跑 initialize、会话生命周期、prompt、取消、错误处理，输出 `VERDICT` 与 `--report-json`。用它先证明目标 harness 本身合规，再跑本仓合约测试；README 自称实验性、非官方合规结论，所以只作证据，不作门禁 | `scripts/harness-tck.sh`（K6-0） |
| 20 | **Zed ACP 客户端** `zed-industries/zed`（main 2026-12-09） | 仓库根有 `LICENSE-GPL` 与 `LICENSE-APACHE`（API 显示 NOASSERTION），客户端实现按 GPL 处理 | **只借配置形状，不读不抄代码** | 自定义 agent 配置 `agent_servers.<id> = { type:"custom", command, args, env }`（上述 Zed 文档「Add Custom Agent」节）。`harness.json` 的本地启动段 `launch` 照这个形状；Zed 把 MCP 服务器经 ACP 转发给外部 agent，同时外部 agent 也可能读自己的原生 MCP 配置（同文档「MCP」节），这正是 K6 必须实测「每会话注入是否生效」的原因 | `harness.json` 的 `launch` 字段 |

两个 ACP 适配器本身：

| 适配器 | 版本（2026-12-09） | 许可证 | 备注 |
| --- | --- | --- | --- |
| `agentclientprotocol/codex-acp` → npm `@agentclientprotocol/codex-acp` | 2.13.0（release 2026-12-02），`bin: codex-acp` | Apache-2.0（LICENSE 原文「Copyright 2025 JetBrains s.r.o.」+ Apache 正文；npm `license: Apache-2.0`） | 旧仓 `zed-industries/codex-acp` 已 `archived=true`，README 写明迁到新仓、基于 Codex App Server。依赖 `@openai/codex ^0.172.0`，与本机 `codex-cli 0.138.0` 不同版（自带 Codex，不用本机二进制，凭证共用 `~/.codex`，推测，需 K6-0 实测） |
| `agentclientprotocol/claude-agent-acp` → npm `@agentclientprotocol/claude-agent-acp` | 0.115.1（release 2026-12-07），`bin: claude-agent-acp` | 仓库 LICENSE 与 npm 均 Apache-2.0；**但 Registry 的 `claude-acp/agent.json` 写 `"license": "proprietary"`** | 不一致的合理解释是二进制分发打包了 Anthropic 的 Claude Agent SDK（`anthropics/claude-code` 仓库 `LICENSE.md` 原文：「© Anthropic PBC. All rights reserved. Use is subject to Anthropic's Commercial Terms of Service」）。处置：只在运行时按用户环境 `npx` 拉起，本仓不 vendor、不再分发二进制 |

### 1.3 许可证与 01 文档的差异汇总

| 项 | 01 写法 | 本次实测 | 结论变化 |
| --- | --- | --- | --- |
| AutoGen 代码许可 | MIT（推测，01:534） | `LICENSE-CODE` 原文 MIT | 无，去掉「推测」 |
| OpenHands enterprise | 有 enterprise 目录另有许可（推测，01:535） | 根目录无 `enterprise/`（404） | 无，「勿复制 enterprise 目录」的提醒不再适用 |
| Windmill | AGPLv3 + 专有（01:543） | 另有 Apache-2.0 客户端 SDK | 无，仍不引入 |
| MCP TS SDK | NOASSERTION（01:529） | LICENSE 原文为 MIT→Apache 过渡声明 | 无 |
| claude-acp（01 未列） | — | 仓库 Apache-2.0，Registry 标 proprietary | 新增约束：不 vendor 二进制 |

### 1.4 事件命名三方对照（HarnessEvent ↔ AG-UI ↔ Studio SessionEvent）

来源：HarnessEvent = `本仓:src/adapters/README.md` 接口 + SDK `AgentEvent`（`旧插件@HEAD:sdk/src/agents.ts:51-55`）；ACP = `schema/v1/schema.json`（schema-v1.36.1）；AG-UI = `spec/1.0/schema.json` 的 `EventType`；Studio SessionEvent = `旧插件@HEAD:docs/STUDIO_RETURNS.md:121-128` 与插件前端实际消费处；`chat.*` = 插件服务端订阅的业务事件（01:52）。

| 语义 | ACP 源 | HarnessEvent（内部） | AG-UI 1.0 | Studio SessionEvent（connect 流） | 业务事件 | K4 现状 |
| --- | --- | --- | --- | --- | --- | --- |
| 入队 | — | — | — | `run.queued {run_id, queue_id}` | `chat.run.queued` | 一致（K4:src/session-runtime.mjs:289-290） |
| 开始 | 发出 `session/prompt` | — | `RUN_STARTED` | `run.started` | `chat.run.started` | 一致（:188,190） |
| 消息开始 | 首个 `agent_message_chunk` | — | `TEXT_MESSAGE_START` | `message.start {turn_id, segment, offset}` | — | 一致（:189） |
| 文本增量 | `agent_message_chunk` | `text.delta {text}` | `TEXT_MESSAGE_CONTENT` | `message.delta`，增量在 **`delta`** 字段（STUDIO_RETURNS.md:124） | — | 字段名用 `text`（:197）；前端两者都认（stream-events.js:377），K5 补发 `delta` |
| 消息落库 | `session/prompt` 返回 | `message.completed` | `TEXT_MESSAGE_END` | **`message.created`**（App.jsx:910） | `chat.message.created` | connect 流发 `message.completed`（:244），前端不认 → G2 |
| 推理增量 | `agent_thought_chunk` | **`reasoning.summary.delta`**（AgentEvent） | `REASONING_MESSAGE_CONTENT` | `reasoning.delta`（stream-events.js:391） | — | 内部名用 `reasoning.delta`（K4:src/adapters/hermes-acp.mjs:25）→ G7 |
| 状态 | `plan` / `compaction_update` / `current_mode_update` | `status {phase: thinking\|working\|compressing}` | `STEP_STARTED` / `ACTIVITY_*` | `status.update {kind, text}`（stream-events.js:398-417） | — | phase 发 `planning`（hermes-acp.mjs:47），越出 SDK 枚举 → G7 |
| 工具开始 | `tool_call` | `tool.started {callId,name,input}` | `TOOL_CALL_START` + `TOOL_CALL_ARGS` | `tool.started {call_id,name,input}` | `chat.tool.started` | 一致 |
| 工具完成 | `tool_call_update` status=`completed` | `tool.completed {callId,result}` | `TOOL_CALL_END` + `TOOL_CALL_RESULT` | `tool.completed` | `chat.tool.completed` | 一致 |
| 工具失败 | `tool_call_update` status=`failed` | `tool.failed {callId,error}` | 无专名（`TOOL_CALL_RESULT` 携错误内容） | `tool.failed` | `chat.tool.failed` | 映射里多认一个规范外的 `error`（hermes-acp.mjs:44） |
| 用量 | `usage_update`；`session/prompt` 结果的 `usage` | `usage {usage}` | 无标准事件（放 `RUN_FINISHED.result` 或 `CUSTOM`） | **`usage.updated` / `run.usage.updated`**（stream-events.js:451） | `chat.run.usage` | connect 流发 `run.usage`（:252），前端不认 → G3 |
| 完成 | StopReason `end_turn`/`max_tokens`/`max_turn_requests`/`refusal` | `run.completed` | `RUN_FINISHED` | `run.completed`，完整结果在 **`output`**（STUDIO_RETURNS.md:125） | `chat.run.completed` | 不带 `output`，`stop_reason` 写死 `end_turn`（:260）→ G4 |
| 失败 | JSON-RPC error / 进程退出 | `run.failed {error}` | `RUN_ERROR` | `run.failed` | `chat.run.failed` | 一致 |
| 停止 | StopReason `cancelled` | `run.stopped` | 无专名（`RUN_ERROR` / `RUN_FINISHED`） | **`abort` / `abort.completed`**（STUDIO_RETURNS.md:122,128；App.jsx:912） | `chat.run.stopped` | connect 流发 `run.stopped`（:263），前端不当终态 → G1 |
| 重连快照 | `session/load` 回放 | — | `MESSAGES_SNAPSHOT` / `STATE_SNAPSHOT` | `resumed {isWorking, runStartedAt, queueLength, events?, output?, reasoning?}`（App.jsx:880-907） | — | 只有前三项（:330）→ G24 |
| 审批 | `session/request_permission` | （01:495 草案 `approval.requested`） | 无 | `approval`（STUDIO_RETURNS.md:122） | — | 自动选最宽松项，不发事件（hermes-acp.mjs:52-60,100-104）→ G14 |
| 澄清 | `elicitation/create`（clientMethods） | — | 无 | `clarify` | `chat.clarification.requested` | 未实现（0.2.0 不做，列入 K5 之后） |

**命名决定：**
- 内部 HarnessEvent **以 SDK `AgentEvent` 为准**（`本仓:docs/ARCHITECTURE.md:63` 已定「复用 AgentEvent 形状」）：`reasoning.delta` 改名 `reasoning.summary.delta`，`status.phase` 只允许三值，其余 ACP kind 降为 `working` 并把原 kind 放 `message`。`usage` 与 `run.*` 是内核补充（AgentEvent 没有），保留。
- connect 流事件名**以插件前端实际消费为准**，集中定义在 `src/runtime/event-names.mjs`，测试从 `stream-events.js`/`App.jsx` 抽取的名字清单逐一断言（K5）。
- AG-UI 名字不进代码，只在 `docs/harness.md` 留这张表。

---

## 2. 现状差距清单（对照合并 `e96f5b7` 后的 K4 代码）

归属列：**K5** = 队列/终态/消息形状对齐（README 里程碑，`本仓:README.md:18`）；**K6** = 第二 harness（`本仓:README.md:19`）；**ENG** = §3 工程化基线；**SEC** = 安全，建议随 K5 一起修。

「e96f5b7 后」列：逐条在合并后的本工作树复核过。除 `src/mcp-bridge.mjs` 与 `test/runtime.test.mjs` 外，K4 文件与首版快照是同一 blob（§0.1），所以这些条目的代码事实原样成立。**本表全部是「发现」，没有一条已修**；修复由 K5（#4）及 K6 各卡负责。

**已删除或改写的旧判断**（依据 `git log --oneline b6584e4..HEAD`）：
- 首版 §0.1 写的「K4 是主仓未提交实现、本工作树看不到」：已不成立，K4 由 `4d15a12`、`7f6a719` 入仓，`e96f5b7` 合入 main。§0.1 已改写。
- 首版 G22、G26 和 §5 引用的 `README.md:59`、`README.md:84-90` 是 0.1.0 版 README 的行号，那时「已知限制」里写着「内核还没有引擎」「MCP 工具只注册进内存表、尚未对外暴露」。`f369597` 改写 README 后这两句已删除，本文改引合并后的 `README.md:70`、`README.md:95-104`。本文正文从未把这两句当作差距（`grep -n "没有引擎\|尚未对外" docs/04-oss-alignment.md` 只命中本段）。
- 首版 §2.4「K4 卡提交并通过后再搬目录」与 K6-0 的依赖「K4 合入」：前提已满足，已改写。

### 2.1 事件与终态（插件可见行为）

| ID | 现状（file:line） | 缺什么 | 依据 | 归属 | e96f5b7 后 |
| --- | --- | --- | --- | --- | --- |
| G1 | `K4:src/session-runtime.mjs:262-264` 停止时 connect 流发 `run.stopped` | 前端终态判断只认 `run.completed / run.failed / abort.completed / abort`（`旧插件@HEAD:src/client/App.jsx:912`），停止后界面一直显示「在跑」 | STUDIO_RETURNS.md:122,128 | K5 | 仍成立 |
| G2 | `K4:src/session-runtime.mjs:244` connect 流发 `message.completed` | 前端刷新转录靠 `message.created`（App.jsx:910） | 同上 | K5 | 仍成立 |
| G3 | `K4:src/session-runtime.mjs:252` 发 `run.usage` | 前端只认 `usage.updated / run.usage.updated`（`stream-events.js:451`）；usage 缺 `isEstimated`（STUDIO_RETURNS.md:80-81 要求 `inputTokens/outputTokens/isEstimated` 三项必填） | 同左 | K5 | 仍成立 |
| G4 | `K4:src/session-runtime.mjs:260-261` `run.completed` 不带 `output`、`stop_reason` 写死 `end_turn`、`model:''`；`wait:true` 返回也无 `output`（:301） | `output`（完整回复）与真实 StopReason（`max_tokens`/`refusal` 现在被吞成正常完成，:222-225） | STUDIO_RETURNS.md:125；`旧插件@HEAD:docs/HOST_API.md:60` | K5 | 仍成立 |
| G5 | `K4:src/session-runtime.mjs:318-319` `stop()` 把排队 run 改成 `stopped` 但**不发任何终态事件** | 每个排队 run 各发一次 `abort`/`chat.run.stopped`。现在是「终态零次」，与「每个 run_id 恰好一次」（`本仓:docs/ARCHITECTURE.md:22`）冲突，插件等这些 run_id 会等不到 | 铁律 ⑥ | K5 | 仍成立 |
| G6 | `K4:src/session-runtime.mjs:295-306` `wait:true` 每 250 ms 轮询，无超时 | 支持 `timeout_ms`（1–1800000，默认 300000），到时返回非终态结果而不是永挂 | `HOST_API.md:56`；`本仓:docs/03-a4-spec.md:27` | K5 | 仍成立 |
| G7 | `K4:src/adapters/hermes-acp.mjs:25` 内部名 `reasoning.delta`；`:47` `status.phase='planning'` | 内部名对齐 `AgentEvent`（`sdk/src/agents.ts:51-52`）；phase 只有 thinking/working/compressing（STUDIO_RETURNS.md:93） | §1.4 | K5 | 仍成立 |
| G8 | `K4:src/adapters/hermes-acp.mjs:18,23` 认 `agent_message_delta / agent_thought_delta`（ACP v1 schema 无此 kind）；`:44` 认 `status==='error'`（ToolCallStatus 只有 pending/in_progress/completed/failed）；`usage_update`、`compaction_update`、`current_mode_update` 等未映射 | 以 schema-v1.36.1 的 19 种 kind 为全集逐一决定映射或显式忽略，并在测试里列出「已忽略」清单 | ACP `schema/v1/schema.json` | K6-1 | 仍成立 |
| G24 | `K4:src/session-runtime.mjs:330` `resumed` 只带 `isWorking/runStartedAt/queueLength` | 运行中重连时带 `events`（本轮已发事件）与 `output/reasoning`，前端据此重放（App.jsx:893-907）；需要把 connect 事件持久化（借 OpenHands EventLog，§1.1 #8） | STUDIO_RETURNS.md:125,127 | K5 | 部分关闭（#70）：`resumed.snapshot` 带本轮已发生的工具列表与累积文本（内存态，不落库）；reasoning 与 connect 事件持久化仍未做 |
| G23 | `K4:src/session-runtime.mjs:337-339` `resume / queue.insert / queue.cancel / interactions.*` 全是静默成功的空函数 | 能做的实现（`queue.cancel` 可直接改 runs 表），不能做的 reject 并带 `HOST_CAPABILITY_MISSING`，不能假装已分发 | STUDIO_RETURNS.md:123（控制方法 resolve 表示「已分发」） | K5 | 仍成立 |
| G25 | `K4:web/shim.mjs:78` 浏览器侧 `sessions.connect` 返回空句柄 | 浏览器经 SSE/WS 接内核 connect 流；首帧快照再增量（01:574） | 01 坑 3 | K5 | 仍成立（K4 真卡由驱动脚本经 RPC 跑，未走浏览器 connect） |

### 2.2 harness 接口与多引擎

| ID | 现状（file:line） | 缺什么 | 依据 | 归属 | e96f5b7 后 |
| --- | --- | --- | --- | --- | --- |
| G9 | `K4:src/adapters/hermes-acp.mjs:120` 叫 `onUpdate(fn)`；`:147` `createSession` 多一个 `sessionId` 入参；`:161` 返回的是 ACP 原生 id | 与草案 `on('update', fn)`、`createSession({cwd, mcpServers})` 不一致（`本仓:docs/ARCHITECTURE.md:49-57`，`本仓:src/adapters/README.md` 接口段）。K6 抽通用适配器时以**代码现状为准**回改两份文档，接口冻结成 `src/harness/types.d.ts` | — | K6-1 | 仍成立 |
| G10 | `K4:main.mjs:59` 读 `INFINITE_CODE_HARNESS` 但只用于日志（`:102`），`:77-83` 写死 Hermes；`K4:src/session-runtime.mjs:63,171` 全局只有一个 adapter，`sessions.agent` 列（`:36,112`）存了但不参与路由；`K4:src/ctx.mjs:152-159` `agents.list` 只返回 `hermes` | harness 注册表 + 按 `sessions.agent` 路由；`agents.list` 返回注册表里每个 harness 的 `detect()` 结果，id 必须是插件认的引擎名（`codex`、`claude-code`，见 `旧插件@HEAD:src/server/db.mjs:1470-1472`） | 01:51 | K6-2/3 | 仍成立 |
| G11 | `K4:src/ctx.mjs:157` Hermes 声明 `modes: ['global','scoped']` | 只声明 `['global']`：内核没有 Studio 的模型代理，`scoped` 无意义 | 01:597-598 | K6-2 | 仍成立 |
| G12 | `K4:src/host.mjs:165` `setModel` 什么都不做却返回 `{ok:true, unsupported:false}` | 按降级规则返回 `{ok:false, unsupported:true}` | `本仓:docs/ARCHITECTURE.md:60-61` | K5 | 仍成立 |
| G13 | `K4:src/adapters/hermes-acp.mjs:125-127` 子进程退出后 `client` 仍非空，`start()` 直接返回；`:149-150` 旧会话映射不清；`K4:src/acp/client.mjs:116-125` 只把 pending 全部 reject | 进程退出 → 清会话表、置 `client=null`，下次 run 重新 spawn，agent 声明支持时走 `session/load`/`session/resume`（v1 方法集里都有）并重带 `mcpServers` | 01:505；02 实测「恢复须重带 mcpServers」 | K6-1 | 仍成立 |
| G14 | `K4:src/adapters/hermes-acp.mjs:52-60,100-104` 权限请求永远选最宽松项 | 策略可配置（`allow`/`reject`），默认值写进 harness.json，并发一条可见的 `status`/日志 | 01:504 | K6-1 | 仍成立 |
| G27 | `K4:src/acp/client.mjs:112-115` harness stderr 原样截 400 字进日志 | 先过脱敏再写 | 01:503 | SEC | 仍成立 |
| G28 | `K4:test/runtime.test.mjs:23-45` 只有假 adapter（`makeFakeAdapter`）；没有按 harness 参数化的合约测试 | §4.4 合约测试 | `本仓:src/adapters/README.md` 末段「不一致就拒绝注册」 | K6-4 | 仍成立（`7f6a719` 新增的用例仍用假 adapter；行号由首版 `:32-38` 改为合并后 `:23-45`） |

### 2.3 MCP 桥、HTTP 与安全

| ID | 现状（file:line） | 缺什么 | 依据 | 归属 | e96f5b7 后 |
| --- | --- | --- | --- | --- | --- |
| G15 | `K4:src/mcp-bridge.mjs:16` `CALL_TIMEOUT_MS = 180000`，`:94-97` 用它做竞速 | 改为 `RUN_TIMEOUT_MS`（120000，`K4:src/ctx.mjs:10`）同源常量；现在 `makeRun` 的 signal 120 秒就 abort，桥还在等到 180 秒，两套预算并存 | 铁律 ⑥；`本仓:docs/ARCHITECTURE.md:20` | SEC/K5 | 仍成立（竞速行号由 `:92-95` 移到 `:94-97`） |
| G16 | `K4:src/ctx.mjs:129-146` 令牌按会话缓存，永不作废；`revokeSession` 只在测试里调用（`K4:test/runtime.test.mjs:218`），`src/` 中只有定义（`src/mcp-bridge.mjs:62`）与导出（`:179`） | 会话删除/归档、run 终态后按策略作废；进程内令牌在重启后自然失效，但同一进程内长期有效 | 01:580 | SEC | 仍成立 |
| G17 | `K4:src/acp/client.mjs:40-48` 帧日志原样写入每一帧，包括 `session/new` 里带令牌的 MCP URL | 写盘前对 `/mcp/mcp_[0-9a-f]+` 与 header 值脱敏。**实测**：`~/.infinite-code/logs/card-acp-frames.jsonl` 含 5 处、`smoke-acp-frames.jsonl` 含 2 处令牌 URL（合计 7 处）（`grep -oE '/mcp/mcp_[0-9a-f]{8}' … \| wc -l`，未打印令牌本身），文件权限 644 | 01:579-580 | SEC（P0） | **仍成立**。`7f6a719` 只让 MCP 调用日志记前 10 个字符（`src/mcp-bridge.mjs:105-106`）；入仓的 `evidence/k4-final/acp-frames.jsonl` 是 `scripts/smoke-card.mjs:247-259` 复制时事后截断，`grep -oE '/mcp/mcp_[0-9a-f]{36}'` 计 0。写盘代码 `src/acp/client.mjs:40-48` 与首版是同一 blob，本机原始日志仍是明文 |
| G18 | `K4:src/mcp-bridge.mjs:141-152` 不校验 `Origin`；`:124` 原样回显客户端的 `protocolVersion`；不读 `MCP-Protocol-Version` 头 | Origin 存在且非本机 → 403；版本协商：支持列表内则回显，否则回服务端最新支持版本；头不支持 → 400 | MCP transports 2025-11-25 第 78-81、265-280 行 | SEC | 仍成立（行号由 `:138-149`、`:121` 移到 `:141-152`、`:124`） |
| G19 | `K4:src/http.mjs:85-96` `POST /api/rpc/*` 不校验 Origin；失败体是 `{ok:false, error}` 无 `code` | Origin/Host 校验（防 DNS rebinding 与跨站 POST）；错误体加 `code`（§3.4） | 01:573-574 | SEC/ENG | 仍成立 |
| G20 | `K4:src/acp/client.mjs:103` 所有客户端侧处理失败都回 `-32601`（method not found） | 未知方法 `-32601`，处理异常 `-32603`，能力拒绝用 `-32000..-32099` 段内的固定码 | JSON-RPC 2.0 §5.1 https://www.jsonrpc.org/specification | ENG | 仍成立 |
| G21 | `K4:src/acp/client.mjs:135`、`K4:src/mcp-bridge.mjs:126` 版本号写死 `'0.1.0'` | 从 `package.json` 读取单一版本源 | §3.3 | ENG | 仍成立（`85f2499` 只给 `package.json` 加了元数据，没加版本读取；MCP 行号由 `:123` 移到 `:126`） |
| G22 | `src/` 与 `main.mjs` 无单实例锁（`grep -rn "O_EXCL\|\.lock\|wx'" src main.mjs` 无输出） | `dataDir` 内 `O_EXCL` 锁文件 + pid 存活检查，第二个宿主以退出码 2 拒绝 | 01:586；`本仓:README.md:70`「一个数据目录只能有一个宿主持有」 | K5（P0） | 仍成立（合并后重跑 grep 仍无输出） |
| G26 | `K4:src/ctx.mjs:24-34,82-86` `state.*` 纯内存 | 落 SQLite（与会话库同文件不同表） | `本仓:README.md:103` 已知限制 | K5 之后 | 仍成立 |
| G29 | `K4:main.mjs:77-83` 起 `hermes acp` 时继承用户全局 Hermes 配置；README 记录 K4 真卡运行中 worker 与 reviewer 都先调用了全局 `mcp_servers` 里指向 Studio 生产插件的 `旧插件`（返回 not connected） | 给引擎进程一份去掉 `mcp_servers` 的 `HERMES_HOME` 叠加层，或用 Hermes 的按进程开关；K6 的 `envAllowlist`（§4.2）同时收紧 | `本仓:README.md:97-100`；红线「不指向 Studio 生产数据目录」 | SEC（P0，K5） | **合并后新增**，首版未列 |

### 2.4 0.2.0 模块边界建议

原则：目录即边界，依赖单向向下；harness 层不认识插件，插件不认识 harness（Backstage「服务注入」与 VS Code「声明 + 激活」的组合，§1.1 #10 #12）。K4 已合入 main（`e96f5b7`），搬目录的前提已满足；建议排在 K5 修完 G1–G5 之后，避免与 K5 同改 `session-runtime.mjs`。搬迁只改路径不改行为，同一 PR 里跑全量测试。

```
main.mjs                    装配：参数、Node 版本、生产目录护栏、单实例锁、信号；不含业务
src/kernel/                 插件宿主契约
  ctx.mjs                   PluginContext / RunContext（120 s 句柄）——现 src/ctx.mjs
  events.mjs  scheduler.mjs lifecycle.mjs
  plugin-loader.mjs
src/host/                   host.* 门面
  host.mjs  request-routes.mjs（HOST_REQUEST_PATHS）
src/runtime/                会话运行时（队列串行、终态一次、消息/事件持久化）
  session-runtime.mjs  session-store.mjs  event-names.mjs
src/harness/                引擎接入，只依赖 errors/config
  types.d.ts  manifest.mjs（harness.json 校验）  registry.mjs
  acp/client.mjs  acp/adapter.mjs（通用）  acp/map-update.mjs
src/mcp/                    每会话 MCP 桥
  bridge.mjs  tokens.mjs
src/http/server.mjs         页面壳、RPC、SSE
src/shared/                 叶子模块
  errors.mjs  redact.mjs  version.mjs  config.mjs
harnesses/<id>/harness.json 声明文件（hermes-acp、codex-acp、claude-acp）
```

依赖方向（箭头 = 可以 import）：

```
main ─→ kernel ─→ host ─→ runtime ─→ harness(接口) ─→ shared
  │        └────────────→ mcp ─────────────────────→ shared
  └─→ http ─→ kernel
```

- `harness/*` 不得 import `runtime/ kernel/ host/ mcp/`；MCP URL 由 runtime 以 `McpServerRef[]` 传入（现 `K4:src/session-runtime.mjs:155-165` 已是这个方向，保持）。
- `mcp/` 只拿注入的 `getTools` 与 `makeRun`（现 `K4:main.mjs:87-93` 已是注入，保持）。
- 用一条零依赖测试守住方向：遍历 `src/**` 的 `import` 语句，命中禁止边就失败（不引入 dependency-cruiser，保持零 npm 依赖）。

---

## 3. 工程化基线

### 3.1 已落地与最小待做清单

**已落地（`85f2499`，`git show --stat 85f2499`：6 个文件，+162 行）**：

| 项 | 文件（本仓） | 实际内容 | 与首版建议的差异与处置 |
| --- | --- | --- | --- |
| Node 版本锁定 | `.nvmrc:1` = `22`；`package.json` `engines.node` 仍是 `>=22.13.0` | 锁主版本 | 首版建议 `22.23.2`。保持 `22`：01:562 要求锁主版本，`CONTRIBUTING.md:5` 已按此说明，不再改 |
| CI | `.github/workflows/ci.yml:1-43` | push/PR 到 `main`；`ubuntu-latest`；Node `['22.13', '22']`（:25，下限 + 最新 22.x）；`node --check main.mjs`（:38）+ `npm test`（:43）；`permissions: contents: read`、`concurrency`、`timeout-minutes: 10` | 首版建议 `{ubuntu, macos} × {.nvmrc, 24.x}`。落地版覆盖了 engines 下限，比首版更贴近 engines 字段。macOS 格子降为 P2（§3.2） |
| CHANGELOG | `CHANGELOG.md:1-36` | Keep a Changelog 1.1.0 + SemVer 2.0.0（:5-6）；`[Unreleased]`（:8）与 `[0.1.0] - 2026-12-08`（:10）；底部比较链接（:35-36） | 规范已落地；`[Unreleased]` 是空的，K4 合入没记，见待做 E4 |
| CONTRIBUTING | `CONTRIBUTING.md:1-45` | 环境（Node、零依赖、`/bin/sh`，:3-7）、本地运行（:9-19）、提交前自检含 CHANGELOG 与 evidence（:21-29）、三条红线（:31-37）、120 秒句柄/终态一次/队列串行（:39-40）、PR 规则（:42-45） | 首版 §3.5 要求的节都有 |
| SECURITY | `SECURITY.md:1-29` | 支持版本（:3-8）、GitHub 私密漏洞报告（:10-18）、范围：只绑 127.0.0.1 与生产目录护栏（:20-24）、evidence 令牌说明（:26-29） | 缺 MCP 令牌与 Origin 两项威胁模型，见待做 E7 |
| package.json 元数据 | `package.json` 的 `repository` / `bugs` / `homepage` | `git diff b6584e4 HEAD -- package.json` 只新增这三个字段 | — |

**仍待做（只列合并后仍未落地的；不实施）**：

| 编号 | 优先级 | 项 | 产物 | 依据 |
| --- | --- | --- | --- | --- |
| E1 | **P0** | 帧日志与 stderr 写盘前脱敏 | `src/shared/redact.mjs` + 单测；`src/acp/client.mjs:40-48` 与 `:112-115` 调用它；`scripts/smoke-card.mjs:247-251` 的事后截断改为复用同一函数 | G17、G27（合并后仍成立） |
| E2 | **P0** | 错误码登记表 | `src/shared/errors.mjs` + `docs/errors.md` + 登记一致性测试 | §3.4；G19、G20。合并后 `git ls-files` 中无这两个文件 |
| E3 | **P0** | 单一版本源 | `src/shared/version.mjs` 读 `package.json` | G21：`src/acp/client.mjs:135`、`src/mcp-bridge.mjs:126` 仍写死 `'0.1.0'` |
| E4 | P1 | `CHANGELOG.md` 的 `[Unreleased]` 补 K4 条目 | 在 `CHANGELOG.md:8` 下记 K4（`e96f5b7`）的 Added 与 Known limitations（G29） | `CONTRIBUTING.md:26` 自己要求「在 `[Unreleased]` 下记一笔」 |
| E5 | P1 | evidence 目录治理 | `MANIFEST.json` + `scripts/evidence-check.mjs` | §3.6；`evidence/k4-final/` 已按里程碑分目录并带 README，清单与校验仍缺 |
| E6 | P1 | 依赖方向测试 | `test/layering.test.mjs` | §2.4 |
| E7 | P2 | SECURITY 补两条范围 | MCP 令牌不进提示词与日志、HTTP/MCP 的 Origin 校验；并修正 `SECURITY.md:28` 的说法：`evidence/k4-final/` 里的令牌是真实运行令牌的 10 字符前缀（`evidence/k4-final/README.md:6`），不是「测试用假值」。令牌只在进程内有效，前缀不能重放，风险低 | G17、G18、G19 |
| E8 | P2 | CI 增加 `macos-latest` 一格 | 生产目录护栏的大小写不敏感比较只在 darwin 分支生效（`本仓:src/config.mjs:29-34`），ubuntu 测不到 | 首版 §3.2 建议，降级保留 |
| E9 | P2 | Actions 版本 | 落地版用 `actions/checkout@v4`、`actions/setup-node@v4`（`ci.yml:27,29`），2026-12-09 最新 release 是 v7.0.1 / v7.2.0。v4 仍可用，随 Dependabot 或下次改 CI 时一起升 | GitHub API `releases/latest` |
| E10 | P2 | 发布自动化 | 暂不做，手工打 tag。需要时参照 OpenHands 根目录的 `release-please-config.json`（2026-12-09 列表可见） | YAGNI |
| — | 不做 | Docker 镜像 / CODE_OF_CONDUCT | 单用户本机工作台、私有仓 | 01:611 |

### 3.2 CI（已落地，记录现状与剩余建议）

现行 `本仓:.github/workflows/ci.yml` 是唯一 CI 定义，首版的 YAML 草案作废。记录几条与它配套的约定：

- 零 npm 依赖，不需要 `npm ci` 与缓存（`ci.yml:36` 注释已写明）。
- 依赖插件包的两条用例在 CI 自动 skip（`本仓:test/kernel.test.mjs:131,158` 的 `skip: !HAS_PLUGIN`；`ci.yml:40-41` 注释），不在 CI 拉插件仓（铁律 ①）。
- 真引擎测试（Hermes/Codex/Claude）不进 CI：需要本机凭证，归 §4.6 本机验收命令。
- 剩余建议只有 E8（macOS 格子）与 E9（Actions 版本），都是 P2；E5 落地后在 `npm test` 后加一步 `node scripts/evidence-check.mjs`。
- 脚本 shebang 只用 `#!/bin/bash` 或 `#!/usr/bin/env node`，不写 `/usr/bin/sh`（本机没有；`CONTRIBUTING.md:7` 已写明）。

### 3.3 版本号与 CHANGELOG

- **已落地**：SemVer 2.0.0 + Keep a Changelog 1.1.0（`CHANGELOG.md:5-6`），顶部常驻 `[Unreleased]`（`:8`）。
- **约定（沿用）**：0.x 期间 minor 可含破坏性变更，但要在 CHANGELOG 标 `BREAKING`。0.2.0 = K4+K5 收口；0.3.0 = K6。发版时把 `[Unreleased]` 改成 `## [0.2.0] - 2026-MM-DD` 并打 `v0.2.0` tag。
- **待做 E3**：唯一版本源 = `package.json` `version`。`src/shared/version.mjs` 读取后导出，ACP `clientInfo.version`、MCP `serverInfo.version`、`/api/kernel/info` 都用它。测试断言三处与 `package.json` 一致。
- **待做 E4**：`[Unreleased]` 补 K4。
- 提交信息沿用 Conventional Commits 1.0.0（`git log --oneline b6584e4..HEAD` 中 `feat(K4):`、`chore:`、`docs(K4):` 均符合，https://www.conventionalcommits.org/en/v1.0.0/ ），只作约定，不加 commitlint 依赖。

### 3.4 错误码规范（待做 E2）

| 面 | 形状 | 规则 |
| --- | --- | --- |
| 内核 HTTP RPC（`/api/rpc/*`） | `{ ok:false, error:<人读>, code:<串> }` + HTTP 状态 | 保留插件已依赖的 `{ok,error}`（`K4:src/http.mjs:94`），只**增加** `code`（01:574）。不改用 RFC 9457 `application/problem+json`：会改 content-type 与体形状，插件前端 `rpc-retry.js` 按现有文案判断重试（01:573） |
| JSON-RPC（ACP 客户端回包、MCP 桥） | `{ code:<整数>, message, data:{ code:<串> } }` | 整数只用 JSON-RPC 2.0 预留码（-32700/-32600/-32601/-32602/-32603）与实现自定义段 -32000..-32099；内核串码放 `data.code` |
| 内部抛错 | `Object.assign(new Error(msg), { code })` | 现有写法（`K4:src/acp/client.mjs:61,118`、`K4:src/mcp-bridge.mjs:96`）保持 |

串码命名 `域_原因`，全大写下划线。登记表初版（现有码原样保留，不改名）：

| 码 | 域 | 来源 |
| --- | --- | --- |
| `ACP_TIMEOUT` / `ACP_EXIT` | harness | K4:src/acp/client.mjs:61,118 |
| `UNSUPPORTED` → 建议别名 `HARNESS_UNSUPPORTED` | harness | K4:src/adapters/hermes-acp.mjs:107,109 |
| `TOOL_TIMEOUT` → 建议别名 `MCP_TOOL_TIMEOUT` | mcp | K4:src/mcp-bridge.mjs:96 |
| JSON-RPC `-32001`（未知/过期令牌） → `data.code: MCP_TOKEN_INVALID` | mcp | K4:src/mcp-bridge.mjs:132 |
| `HOST_CAPABILITY_MISSING`、`CALLER_AMBIGUOUS` | 插件定义，内核只透传 | 01:314、01:440；01:578 |
| 新增：`KERNEL_DATADIR_LOCKED`、`KERNEL_DATADIR_FORBIDDEN`、`RPC_NOT_FOUND`、`RPC_BAD_INPUT`、`HTTP_ORIGIN_FORBIDDEN`、`HARNESS_NOT_INSTALLED`、`HARNESS_MANIFEST_INVALID`、`RUNTIME_SESSION_NOT_FOUND` | — | G22、G19、G10 |

登记一致性测试：扫描 `src/**` 中 `code: '…'` / `code = '…'` 字面量，必须全部出现在 `src/shared/errors.mjs`；`docs/errors.md` 由同一表生成或人工同步并被测试比对。

### 3.5 文档结构

| 文件 | 必须有的节 | 现状（合并 `e96f5b7` 后） |
| --- | --- | --- |
| `README.md` | 一句话定位、里程碑表、快速开始、配置表、红线、架构图、文档索引、已知限制、License | 已具备；`f369597` 已把 K4 改为 ✅ 并改写「已知限制」（`本仓:README.md:17,95-104`）。本卡不动 |
| `CONTRIBUTING.md` | 环境（`.nvmrc`、零依赖、`/bin/sh`）、`npm test`、取证规则、提交规范、三条红线 | **已落地（`85f2499`）**，`CONTRIBUTING.md:1-45` |
| `SECURITY.md` | 支持的版本；私下报告渠道；威胁模型：只绑 127.0.0.1、MCP 令牌、Origin 校验、生产目录只读护栏 | **已落地（`85f2499`）**，`SECURITY.md:1-29`；MCP 令牌与 Origin 两条待补（E7） |
| `CHANGELOG.md` | §3.3 | **已落地（`85f2499`）**，`CHANGELOG.md:1-36`；`[Unreleased]` 待补 K4（E4） |
| `docs/errors.md` | §3.4 登记表 | 缺（E2，P0） |
| `docs/harness.md`（K6） | harness.json 规范（§4.2）、事件对照表（§1.4）、接入流程 | 缺；`本仓:src/adapters/README.md` 内容并入后保留跳转 |
| `docs/ARCHITECTURE.md` | 按 §2.4 更新目录与依赖方向；按 G9 回改接口 | K6-1 同步改 |

### 3.6 evidence 目录治理（待做 E5，部分已有）

现状（合并后）：
- K1–K3 的 8 个文件仍平铺在 `evidence/` 根下；`.gitignore` 写明 evidence 故意提交（`本仓:.gitignore`）。
- K4 已按里程碑分目录：`evidence/k4-final/` 有 15 个文件和一份 `README.md`。README 写明命令、起止时间、退出码与脱敏规则（`evidence/k4-final/README.md:3-6`），最大文件 `acp-frames.jsonl` 为 374,623 字节。这一项和下面规则 1、4 一致。
- 缺 `MANIFEST.json`（sha256 清单）与 `scripts/evidence-check.mjs`；脱敏只在 `scripts/smoke-card.mjs:247-251` 里做，没有统一入口。
- 原始日志在 `~/.infinite-code/logs/`（`card-acp-frames.jsonl` 783 KB，含明文令牌，见 G17）。

规则：
1. **目录**：`evidence/<k1…k6>/<YYYYMMDD-主题>/`。`k4-final/` 保留现名，不为改名重写已提交的引用；K1–K3 现有文件以后迁到 `evidence/k1-k3/20261208-baseline/`，同时统一改文档引用（单独一个提交）。
2. **清单**：每个目录一份 `MANIFEST.json`：`{ command, git_sha, node, harness:{id,version}, started_at, finished_at, files:[{path, sha256, bytes}] }`，由产生证据的脚本写出，人不手改（铁律 ③）。`k4-final/README.md` 已有前五项的文字版，MANIFEST 只需机读化。
3. **脱敏**：入库前统一跑 `redact.mjs`（E1）：MCP 令牌 → 前缀加 `…`（与 `src/mcp-bridge.mjs:106` 现行做法一致），记忆令牌 `mat/mct/mrt.*` → `<redacted>`（与 `scripts/smoke-card.mjs:249` 一致），家目录 → `~`，header 值 → `<redacted>`；`evidence-check.mjs` 对所有入库文件再扫一遍完整令牌，命中即失败。
4. **体积**：单文件 ≤ 1 MB，超出只提交头尾各 200 帧 + 全量 sha256，全量留本机 `~/.infinite-code/logs/`。
5. **校验**：`node scripts/evidence-check.mjs` 校验 manifest 里每个 sha256，CI 跑它（§3.2）。

---

## 4. K6 施工规格：第二 harness（Codex / Claude Code）

### 4.1 路线选择

| 方案 | 做法 | 代价 | 结论 |
| --- | --- | --- | --- |
| A. ACP 适配器 | 复用 ACP 客户端，拉起 `codex-acp` / `claude-agent-acp` | 每个 harness 一份 harness.json；前提是每会话 MCP 注入在这两个适配器上实测可用 | **首选** |
| B. CLI JSONL | `codex exec --json`、`claude -p --output-format stream-json` 各写一个适配器 | 每个约 500–800 行（`本仓:src/adapters/README.md`「加一个新 harness」节的估算） | 只在 A 的 K6-0 探针失败时启用 |

本机 2026-12-09：`codex-cli 0.138.0`、`Claude Code 2.1.304`、`gh` 已登录；两个 ACP 适配器 npm 包可解析（`npm view` 返回版本与 bin）。

### 4.2 `harness.json` 字段表

文件位置 `harnesses/<id>/harness.json`。顶层字段与 ACP Registry `agent.schema.json` 同名同义；`launch` 取 Zed `agent_servers` 形状；内核私有字段全部在 `_meta["infinite-code"]`（ACP 扩展约定，https://agentclientprotocol.com/protocol/v1/extensibility ）。

| 字段 | 类型 | 必填 | 来源 | 说明 / 校验 |
| --- | --- | --- | --- | --- |
| `id` | string | ✔ | Registry | `^[a-z][a-z0-9-]*$`；与 Registry id 一致（`codex-acp`、`claude-acp`）；Hermes 用 `hermes-acp` |
| `name` | string | ✔ | Registry | 展示名 |
| `version` | string | ✔ | Registry | 适配器版本，`X.Y.Z` 或带 semver 预发布后缀（`0.2.2-rc.5`，#58：DeepSeek Harness 只发 rc 版本），不允许 `+build`；与 `distribution` 里的固定版本相等 |
| `description` | string | ✔ | Registry | — |
| `repository` | string | | Registry | 上游仓库 URL |
| `license` | string | | Registry | SPDX 或 `proprietary`；`claude-acp` 照抄 Registry 的 `proprietary` |
| `license_url` | string | ✔（本仓加严） | Registry | 指向 LICENSE 原文 |
| `distribution` | object | 二选一 | Registry | 只允许 `npx` / `uvx` / `binary`，与 Registry 相同；`npx.package` 必须带 `@版本` |
| `launch` | `{command, args?, env?}` | 二选一 | Zed `agent_servers` | 本地已装命令（Hermes 无 Registry 条目，用它）；与 `distribution` 同时存在时 `launch` 优先 |
| `_meta["infinite-code"].engine` | string | ✔ | 本仓 | 插件里的引擎名，`sessions.create({agent})` 与 `agents.list[].id` 用它。#58 起**不再是枚举**：任意 `^[a-z][a-z0-9-]*$` 均可，注册表里有合法 manifest 即可识别、列出、选用；`hermes` / `codex` / `claude-code`（`BUILTIN_HARNESS_ENGINES`，`旧插件@HEAD:src/server/db.mjs:1470-1472`）照旧有效；同一 engine 只能被一份 manifest 声明（`HARNESS_REGISTRY_DUPLICATE`） |
| `….vendor` | string | ✔ | 本仓 | `agents.list[].vendor` |
| `….protocol` | `"acp"` | ✔ | 本仓 | 预留 `"jsonl"` 给方案 B |
| `….acpProtocolVersion` | `1` | ✔ | ACP | `initialize.protocolVersion` |
| `….modes` | `["global"]` | ✔ | 01:598 | 0.x 只允许 `global` |
| `….mcp.transport` | `"http"` \| `"stdio"` | ✔ | ACP `McpServer` | 每会话 MCP 的注入方式；`stdio` 时内核起一个转发到桥的 stdio 代理（K6-0 证明 http 不可用时才用） |
| `….mcp.ignoreAdvertisedCapability` | boolean | | 02 实测 | `true` = 不看 `mcpCapabilities.http` 也发 HTTP 条目（Hermes 需要）；默认 `false` |
| `….envAllowlist` | string[] | ✔ | 01:504 精神 | 传给子进程的环境变量白名单（例：`HOME, PATH, CODEX_HOME`）；默认不全量继承 `process.env`（现 `K4:src/acp/client.mjs:109` 全量继承） |
| `….permission` | `"allow"` \| `"reject"` | ✔ | G14 | 收到 `session/request_permission` 时的策略 |
| `….timeouts` | `{initializeMs?, sessionNewMs?, loadMs?, compactMs?, exitGraceMs?, mcpListedMs?, reattachRetries?, reattachRetryMs?}` | | K4 现值 + #32 实测 | 默认 `60000 / 120000 / 300000 / 300000 / 10000 / 10000 / 5 / 1000`（`src/harness/acp/adapter.mjs` `DEFAULT_TIMEOUTS`）；普通 `session/prompt` 不设超时，靠 `session/cancel`；`/compact` / `/compress` 走 `compactMs`；详见下方「每引擎阶段超时表与协议事实」与 `harnesses/README.md` |
| `….capabilities.{interject, checkpoint, compaction}` | `true` \| `false` \| `"version"` | | #58 / Todos 矩阵 | 能力矩阵三列（回合中插话 / 回退检查点 / 平台压缩）。**含义是「经本内核接入后可用」**：`true` = 实测可用，`false` = 未宣告或未实测，`"version"` = 取决于上游版本；缺省 = 未声明（`get-state.harnesses[].capabilities` 返回 `null`），旧 manifest 不写不报错。运行时已接线：`compaction: false` 且会话未宣告 `compact`/`compress` 时 `adapter.compact()` 返回 `unsupported`、不发斜杠命令（dsh 实测把 `/compact` 当普通聊天回复且上下文不降反升，`evidence/k58/kernel-probe/dsh-acp.compact-unguarded.json`）。内核队列串行，ACP v1 也无回合中插话 / 回退 RPC，故现役 10 个 harness 的 `interject` / `checkpoint` 全为 `false` |
| `….setup` | `{install?, login?, note?, docs?}` | | #58 | 未安装 / 未登录时设置页给出的可复制命令（`install` / `login` 只放命令，说明文字放 `note`，`docs` 为 URL）；npx/uvx 条目缺 `install` 时由 `src/harness/status.mjs` 推导 `npm install -g <pin>` |
| `….follow` | `{commands?: string[], companion?: {env, commands: string[]}}` | | #229 | 跟随本机安装（仅 ACP 族）。`commands` = 可替代 npx/uvx 固定包的本机命令名（装了就用它，参数取 distribution 的参数）；`companion` = 把本机命令通过环境变量 `env` 交给适配器（`claude-acp` 的 `CLAUDE_CODE_EXECUTABLE`、`codex-acp` 的 `CODEX_PATH`）。两者至少给一个；命令名不含路径；只有 `launch` 的清单不能写 `commands`。解析与切换见 `harnesses/README.md`「本机版本跟随」 |
| `….capabilities` | `{loadSession, resumeSession, usage, http_mcp}` 布尔 | ✔ | 本仓 | **声明值**；合约测试测出实际值，不一致拒绝注册（`本仓:src/adapters/README.md` 末段）。K6-0 实测（2026-12-09）：`codex-acp` 与 `claude-acp` 的 `http_mcp` 均为 `true`，stdio MCP 也通，见下方「K6-0 实测结论」表 |
| `….redact` | string[] 正则 | | §3.6 | 该 harness 特有的敏感串（如 API key 前缀） |

**K6-2 / K6-3 校验器与注册表的实现口径**（`src/harness/manifest.mjs`、`src/harness/registry.mjs`，与上表的差异只有这几处）：

- `envAllowlist` 暂为可选：通用适配器会强制执行它（给了就不再全量继承 `process.env`），`hermes-acp` 写上就改变 K4 行为；缺省 = 继承。
- `version` 与 `distribution`（npx/uvx）里固定的版本必须相等；只有 `launch` 的条目没有固定版本，`version` 记编写时对照的上游版本，不与 `detect()` 比较。#229 起固定版本是本机没有安装对应命令时的回退：声明了 `follow` 的条目优先启动本机命令，界面显示的版本取自本机安装（`status.installedVersion`），`version` 的清单语义不变。
- `mcp.verifyListed`（K6-1 工具清单自证）作为可选布尔接受；`mode`（K6-1 `session/set_mode`）作为可选非空字符串或 `null` 接受。
- `timeouts` 白名单（`src/harness/manifest.mjs` `TIMEOUT_KEYS`）接受 8 个可选正整数键：`initializeMs`（默认 `60000`）、`sessionNewMs`（默认 `120000`）、`loadMs`（#32，`session/load` 与 `session/resume` 含历史回放等待，默认 `300000`）、`compactMs`（#32，`/compact` / `/compress` 全上下文压缩，默认 `300000`）、`exitGraceMs`（#32，关闭 `stdin` 后等进程写盘自退出宽限，默认 `10000`）、`mcpListedMs`（K6-1 开会话后等待 `tools/list` 宽限，默认 `10000`）、`reattachRetries`（K6-3 恢复遇到 `session_busy` 时的重试上限，默认 `5`）与 `reattachRetryMs`（K6-3 每次重试间隔 ms，默认 `1000`）；未知键或非正整数一律以 `HARNESS_MANIFEST_INVALID` 拒绝并指名字段路径。

**每引擎阶段超时表与 K6-0 协议事实（#32，详见 `harnesses/README.md`）：**

三个已知 ACP 协议事实决定了不同阶段必须分开计时（参照本机 `@todos-dev/cli@0.1.75` 的阶段超时表与 K6-0 / K6-6 / 本机探针实测）：

1. **`session/new` 会先拉起 MCP server 再应答**：引擎在返回 `session/new` 之前需完成会话初始化、模型目录加载并连接全部 `mcpServers`（`claude-agent-acp` 返回后约 `28 ms` 再发 `tools/list`，由 `mcpListedMs` 兜底）。
2. **`session/load`（及 `session/resume`）会把整段会话当 `session/update` 通知回放完才应答**：恢复长会话期间历史消息逐条推送（适配器 `muted` 屏蔽这些历史帧），全部回放完才发响应，故 `loadMs` 需显著高于 `sessionNewMs`。
3. **`compact` 是一次全上下文模型调用**：ACP v1 无独立 `session/compact` RPC，压缩经 `session/prompt` 发斜杠命令触发（`codex-acp` / `claude-acp` 宣告 `/compact`，`hermes-acp` 宣告 `/compress`），需整段上下文送模型生成摘要后才返回，故单独设 `compactMs`。
4. **退出宽限（`exitGraceMs`）**：`src/acp/client.mjs` `dispose({ timeoutMs })` 先关闭 `stdin` 让引擎完成会话/rollout/SQLite 写盘并自行退出，超时未退再升级 `SIGTERM` → `SIGKILL`，避免丢尾盘写入或泄漏子进程。

| 键 | 默认值 | `hermes-acp` | `codex-acp` | `claude-acp` | 取数依据（实测与协议约束） |
| --- | ---: | ---: | ---: | ---: | --- |
| `initializeMs` | `60000` | `60000` | `60000` | `60000` | 保留 K4 默认值；实测 hermes 暖态 `860–1004 ms` / 冷态独立 `HERMES_HOME` `33.1 s`，codex 暖态 `29–998 ms`，claude 暖态 `13–759 ms` / 冷 `npx` `~9.4 s`。 |
| `sessionNewMs` | `120000` | `120000` | `60000` | `60000` | `session/new` 先拉起 MCP server 再应答。hermes 需建 Python agent + 连 MCP，K6-6 实测 `20.8–22.9 s`（无 MCP 亦 `11.8 s`），维持 K4 现值 `120 s`；codex 实测 `49–53 ms`、claude 实测 `167–615 ms`，取 `60 s`。 |
| `loadMs` | `300000` | `300000` | `300000` | `300000` | `session/load` / `session/resume` 须回放整段会话后才应答（短会话实测 `208–506 ms`，长会话可达数分钟），三引擎统一取 `300 s`。 |
| `compactMs` | `300000` | `300000` | `300000` | `300000` | `compact`（codex/claude 为 `/compact`，hermes 为 `/compress`）是全上下文模型摘要调用，三引擎统一取 `300 s`。 |
| `exitGraceMs` | `10000` | `15000` | `10000` | `10000` | 关闭 `stdin` 后自退出实测：hermes `197 ms`（叠加 SQLite `state.db` WAL/缓存刷盘余量，对标 `hermesExit` 取 `15 s`）；codex **`2021 ms`**（对标 `codexExit` 取 `10 s`）；claude `19 ms`（活跃回合刷盘余量取 `10 s`）。 |
| `mcpListedMs` | `10000` | `10000` | `10000` | `10000` | 保留 K6-1 默认值（实测 `claude-agent-acp` 在 `session/new` 返回后 ~28 ms 拉取 `tools/list`）。 |

调用面显式声明：三引擎的 `initialize` 均宣告 `loadSession: true` 与 `sessionCapabilities.resume: {}`（`adapter.mjs` `reattach()` 使用 `loadMs`）；三引擎均无独立 `session/compact` RPC，压缩经 `adapter.compact()` 或 `adapter.prompt('/compact' | '/compress')` 使用 `compactMs`（`hermes-acp` 实测宣告 `compress`、`codex-acp` 与 `claude-acp` 宣告 `compact`）；上层 runtime / orchestrator 暂未自动调度 `compact()`。

**上下文窗口与压缩阈值提示口径（#33，`src/shared/context-window.mjs`）：**

- **提取与未知口径**：`extractSessionModelMeta(result)` 兼容 `models.availableModels`、`_meta.modelState.availableModels`、`configOptions` 与数组形式，保留合法正整数 `_meta.totalContextTokens` 并在 `models[]` 条目新增 `contextWindow`（保留所有原有返回键）；缺失、为 `0`、负数、小数、字符串或畸形值一律视为未知（`contextWindow: undefined`，落库 `null`，前端显示「未知」），**绝不报错或写入 `0`**。
- **报送与展示粒度（模型级 + 会话级）**：
  - **模型级**：适配器暴露 `models[].contextWindow`，单库 `infinite-code.sqlite` 的 `kv_state` 表（键 `model_context_windows`，上限 200 条）持久化已观测到的合法模型窗口（单机单库，不做跨机缓存文件），随 `get-state`（`modelWindows`）与 `get-model-catalog`（`modelWindows`）返回；Agent 卡片与备选链按模型 ID 查询展示，未知显示「未知」。
  - **会话级**：会话创建与模型应用后，`contextWindow` 随 `model_state_json` 落入 `kernel.sqlite`（`sessions.model_state_json`）与 `infinite-code.sqlite`（`topics.model_state_json` / `todos.model_state_json`）；仅由回合 `usage_update`（`contextUsed` / `contextSize`）更新 `contextUsed`（不以回合累计 `inputTokens` 冒充上下文占用，未收到 `usage_update` 时占用量保持未知、状态停在 `known`），换模型或新建会话时自动清掉上一轮残留的 `contextUsed` / `contextUpdatedAt`；`get-state` 与 `get-todo-detail` 在 `modelState.contextWindow` / `modelState.contextAlert` 中直接投影并在话题头部、任务卡看板与详情抽屉展示。
- **阈值默认值与可配方式**：默认告警阈值 `contextWarnPercent = 80`（有效整数范围 `10–99`），持久化在 `settings.context_warn_percent`，可通过 `save-settings` RPC 与「工作台设置」页修改；占用率达到 `>= X%`（整数精确比较 `used * 100 >= window * X`）时展示压缩（`/compact` 或 `/compress`）或换模型/新开会话提示，并广播 `core.context.threshold.warn`，**绝不自动触发压缩**。
- 注册表扫描 `harnesses/<dir>/harness.json` 时校验目录名 `dir === manifest.id`，不匹配跳过并记入 `skipped()`（`field: "id"`）。

**#58 harness 状态与能力矩阵（`src/harness/status.mjs`、`get-state.harnesses`、`probe-harness` RPC）：**

- `get-state.harnesses[]` 每项：`id / name / engine / vendor / modes / version / description / repository / permission / capabilities{loadSession, resumeSession, usage, http_mcp, interject, checkpoint, compaction} / status{state, reason, stage, checkedAt, install, login, note, docs, command, via}`。
- `status.state` 五值，全部来自实测，不猜：`available`（本进程在该 harness 上 `session/new` 成功或一次 `session/prompt` 完成）、`not-installed`（启动命令不在 PATH、spawn `ENOENT`、或 npx 包装器 exit 127）、`needs-auth`（initialize / session/new / prompt 返回认证类错误，原文写进 `reason`）、`error`（其余失败，含内核 HTTP MCP 被拒 `HARNESS_MCP_UNSUPPORTED`、工具清单自证失败）、`unknown`（本进程尚未检测，或只完成 initialize 握手，**不冒充可用**）。`get-state` 本身不拉起引擎。
- `probe-harness {id}`（id 或 engine）：真跑 initialize → 内核 HTTP MCP 能力核对（只比对宣告，不联网）→ 无 MCP 的 `session/new` → 一句短 prompt（受 120 s 句柄约束，超时 `session/cancel`）→ 丢弃会话；结果写进适配器 `health()`，之后 `get-state` 报同一状态。
- 设置页「总管与章程 → 默认引擎」下的「引擎能力矩阵」按状态分组展示，`needs-auth / not-installed / error` 的引擎在默认引擎下拉里禁用（当前值除外），并给 `setup.login` / `setup.install` 可复制命令。
- 实测证据：`evidence/k58/probe-matrix.json`（由 `evidence/k58/build-probe-matrix.mjs` 从真实进程写出的文件派生）、`evidence/k58/unavailable.md`。
- 顶层与 `_meta["infinite-code"]` 里出现表外字段一律拒绝（私有字段只能放 `_meta`）。

示例（Codex）：

```json
{
  "id": "codex-acp",
  "name": "Codex",
  "version": "2.13.0",
  "description": "ACP adapter for OpenAI's coding assistant",
  "repository": "https://github.com/agentclientprotocol/codex-acp",
  "license": "Apache-2.0",
  "license_url": "https://github.com/agentclientprotocol/codex-acp/blob/main/LICENSE",
  "distribution": { "npx": { "package": "@agentclientprotocol/codex-acp@2.13.0" } },
  "_meta": {
    "infinite-code": {
      "engine": "codex",
      "vendor": "openai",
      "protocol": "acp",
      "acpProtocolVersion": 1,
      "modes": ["global"],
      "mcp": { "transport": "http", "ignoreAdvertisedCapability": false },
      "envAllowlist": ["HOME", "PATH", "CODEX_HOME"],
      "permission": "allow",
      "capabilities": { "loadSession": false, "resumeSession": false, "usage": true, "http_mcp": true }
    }
  }
}
```

示例里 `capabilities` 的 `loadSession`/`resumeSession` 仍是占位，K6-4/K6-5 写 harness.json 时按下表和合约测试取值。`harnesses/codex-acp/harness.json` 已在 K6-4 按下表实测回填为 `{ loadSession: true, resumeSession: true, usage: true, http_mcp: true }`，`mcp.verifyListed: true`，`envAllowlist: ["HOME", "PATH", "CODEX_HOME", "OPENAI_API_KEY"]`，`mode: null`（保留 `codex-acp` 默认 `agent` 自动审查模式），并附 OpenAI key 脱敏正则。首次在冷 `~/.npm/_npx` 缓存上跑 `node main.mjs --rpc get-host-capabilities` 时，`npx -y @agentclientprotocol/codex-acp@2.13.0` 拉包可能超过 `DETECT_WAIT_MS = 5000`；先执行一次 `npx -y @agentclientprotocol/codex-acp@2.13.0 --version` 暖缓存后，启动耗时降到 ~0.4 秒，`codex` 在 5 秒窗口内稳定返回 `installed: true, version: "2.13.0"`。

`harnesses/claude-acp/harness.json` 已在 K6-5 落盘：`@agentclientprotocol/claude-agent-acp@0.115.1`，`engine: "claude-code"`，`vendor: "anthropic"`，`license: "proprietary"`（照抄 Registry，遵循 §1.2 本仓不含其二进制或 vendor 包体，仅运行时由用户环境 `npx` 拉起），`mcp: { transport: "http", ignoreAdvertisedCapability: false, verifyListed: true }`，`envAllowlist: ["HOME", "PATH", "CLAUDE_CONFIG_DIR", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL"]`，`mode: null`（保留 `claude-agent-acp` 默认 `auto` 模式），`capabilities: { loadSession: true, resumeSession: true, usage: true, http_mcp: true }`，并附 Anthropic key 脱敏正则。冷 `~/.npm/_npx` 缓存下 `npx -y @agentclientprotocol/claude-agent-acp@0.115.1 </dev/null` 实测约 9.4 秒（超过 5 秒探测窗口，且若 `--rpc` 在 5 秒退出中断拉包，可能留下半成品 `~/.npm/_npx/<hash>` 子目录）；先执行一次 `npx -y @agentclientprotocol/claude-agent-acp@0.115.1 </dev/null` 暖缓存后，启动耗时降到 ~0.46 秒，`claude-code` 在 `get-host-capabilities` 的 5 秒窗口内稳定返回 `installed: true, version: "0.115.1"`。

**K6-0 实测结论（2026-12-09，`bash scripts/harness-tck.sh <id>` 写出，证据目录 `evidence/k6/20261209-probe/<id>/`）**

判定规则：`mcp-requests.jsonl` 里出现该传输的 `tools/call whoami`，且携带的身份等于本会话 `session/new` 条目里给的身份，才算通。只看 MCP 服务端日志，不看模型复述。

| harness（适配器版本） | `initialize` 声明 `mcpCapabilities` | HTTP MCP（每会话） | stdio MCP（每会话） | usage | 声明 `loadSession` / `sessionCapabilities.resume` | acp-tck v0.5.0 | 证据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `codex-acp`（`@agentclientprotocol/codex-acp@2.13.0`） | `{acp:true, http:true, sse:false}` | **通**：`mcp-requests.jsonl:10`；帧 `frames.jsonl:19`→`:22` completed | **通**：`mcp-requests.jsonl:11`；帧 `frames.jsonl:23`→`:26` completed | 有（`session/prompt` 应答 `usage` + `usage_update` 帧） | `true` / 有（仅声明，K6-0 未实测） | `CONFORMANT`：MANDATORY 39/39；ADVISORY 失败 3 项（ACP-ERROR-004、ACP-LIST-003、ACP-SCHEMA-002） | `MANIFEST.json`、`frames.jsonl`、`mcp-requests.jsonl`、`tck.json` |
| `claude-acp`（`@agentclientprotocol/claude-agent-acp@0.115.1`） | `{http:true, sse:true, acp:true}` | **通**：`mcp-requests.jsonl:12`；帧 `frames.jsonl:27`→`:31` completed | **通**：`mcp-requests.jsonl:13`；帧 `frames.jsonl:28`→`:33` completed | 有（同上） | `true` / 有（仅声明，K6-0 未实测） | `CONFORMANT`：MANDATORY 39/39；ADVISORY 失败 1 项（ACP-ERROR-004） | 同上 |

两个适配器都在 `initialize` 里如实声明 `mcpCapabilities.http:true`，所以 `….mcp.ignoreAdvertisedCapability` 对它们取默认值 `false` 即可（只有 Hermes 需要 `true`）。两者都不用走方案 B。

认证（写在各自 `MANIFEST.json` 的 `auth` 段）：本机原生登录跑不通 prompt。codex 的 `~/.codex/auth.json` 里存的 API key 被 api.openai.com 返回 401；Claude Code 显示 `loggedIn:false`。两者在 `session/new` 这一步都能成功，到 `session/prompt` 才返回 `-32000 Authentication required`，见 `native-auth/frames.jsonl`（codex 第 12 行、claude 第 10 行）。`codex-acp` 声明的 `authMethods` 是 `api-key` 和 `chat-gpt`；`claude-acp` 的 `authMethods` 为空。取证改用 relay 模式：脚本在临时目录里建独立的 `CODEX_HOME` / `CLAUDE_CONFIG_DIR`，把模型指向本机旧平台模型网关 `http://127.0.0.1:8648/<旧平台模型代理路径>`（同时兼容 OpenAI Responses 和 Anthropic Messages），模型用经自定义 provider 别名路由的 DeepSeek V4.1 Flash。key 只经子进程环境变量传入，写盘前会从全部证据里剔除。所以这张表证明的是适配器层的 MCP 传输能力，没有证明这两个 harness 用自家原生模型和原生登录也能跑通。

### 4.3 实现顺序（每步一张卡，可直接建卡）

| 步 | 卡名 | 内容 | 完成判据 | 依赖 |
| --- | --- | --- | --- | --- |
| K6-0 | harness 实测探针 | ① `scripts/harness-tck.sh <id>` 跑 acp-tck v0.5.0；② 复用 `acp-probe/acp-mcp-probe.mjs` 的思路，对 `codex-acp`、`claude-agent-acp` 各起一次 `session/new`，带每会话 HTTP MCP，让模型调一次 `whoami` 工具；③ 记录 `initialize` 返回的 `agentCapabilities`、`mcpCapabilities`、`authMethods` | `evidence/k6/<日期>-probe/<id>/{tck.json, frames.jsonl, mcp-requests.jsonl, MANIFEST.json}` 由脚本写出；结论表回填 §4.2 `capabilities`；任一 harness 的 HTTP 与 stdio MCP 都不通 → 该 harness 转方案 B，单独开卡 | K4 已合入（`e96f5b7`），已满足 |
| K6-1 | 抽通用 ACP 适配器 | `hermes-acp.mjs` → `src/harness/acp/adapter.mjs`（参数来自 manifest）+ `map-update.mjs`；修 G8、G13、G14、G27；接口按 G9 冻结并回改 `docs/ARCHITECTURE.md`、`src/adapters/README.md` | 现有 `test/runtime.test.mjs` 全绿；`mapSessionUpdate` 对 `evidence/acp-frames.jsonl` 的回放结果与改前逐条相等；Hermes 真卡冒烟（`scripts/smoke-card.mjs`）照旧通过 | K6-0 |
| K6-2 | harness 注册表 | `src/harness/manifest.mjs`（手写校验器，零依赖，规则同 §4.2）+ `registry.mjs`（扫 `harnesses/*/harness.json`）+ `harnesses/hermes-acp/harness.json`；`agents.list` 改为注册表驱动并修 G11 | 非法 manifest 以 `HARNESS_MANIFEST_INVALID` 拒绝；`node main.mjs --rpc get-host-capabilities` 输出里 agents 含全部已注册 harness 与真实 `installed/version` | K6-1 |
| K6-3 | 按会话路由 | runtime 按 `sessions.agent`（插件传的引擎名）选 adapter；多个 adapter 并存、各自懒启动；`INFINITE_CODE_HARNESS` 改为「未指定 agent 时的默认」 | 单测：两个假 adapter，两会话分别路由，事件不串、终态各一次；未注册引擎名 → `HARNESS_NOT_INSTALLED` 且 run 发一次 `run.failed` | K6-2 |
| K6-4 | Codex 接入 | `harnesses/codex-acp/harness.json` + 合约测试通过 | §4.4 两层全绿；§4.6 验收命令全部有真实输出 | K6-3 |
| K6-5 | Claude Code 接入 | `harnesses/claude-acp/harness.json`（`engine: "claude-code"`）+ 合约测试 | 同上；且确认本仓不含其二进制（§1.2） | K6-3（可与 K6-4 串行先后互换，不并行改同一文件） |
| K6-6 | 真卡跑通 | **已完成（2026-12-09）**：升级 `scripts/smoke-card.mjs` 支持 `--harness` / `--reviewer-harness`、多 adapter 与 `save-agent` 锁引擎及硬断言；Hermes 回归及 `codex-acp` / `claude-acp` 双引擎真卡均跑通 `building → review → reviewing → review(approved) → done` 并合并；脱敏证据入 `evidence/k6/20261209-k6-6/`（`redact-evidence.mjs` `unredacted=0`） | 卡走完 queued → building → 门禁 → reviewing → 合并；`mcp-calls.jsonl` 里工具调用的 `sessionId` 等于该卡会话；证据入 `evidence/k6/` | K6-4/5 |

施工约束（照抄进每张卡）：不改 `旧插件仓`；`dataDir` 不得指向 `~/.hermes-web-ui/plugins/**`；120 秒句柄、终态一次、队列串行不放宽；证据只能由真实进程写出；不开子代理。

### 4.4 合约测试口径

文件 `test/harness-contract.test.mjs`，对 `harnesses/*/harness.json` 每个 id 参数化。

**离线层（进 `npm test` 与 CI）**，输入是 K6-0 录下的真实帧 `evidence/k6/…/<id>/frames.jsonl`：

| 编号 | 断言 |
| --- | --- |
| C1 | manifest 通过校验；`engine` 在插件引擎名白名单内 |
| C2 | 回放帧经 `map-update` 只产出 §1.4 的 HarnessEvent；每个 ACP `sessionUpdate` kind 要么有映射，要么在显式忽略表里 |
| C3 | 同一 `callId`：每个 `tool.started` 恰好对应一个 `tool.completed` 或 `tool.failed`（STUDIO_RETURNS.md:92） |
| C4 | `status.phase` ∈ `{planning, working, compressing}`（以 G9 冻结接口 `src/harness/types.d.ts:8` 与 `src/harness/acp/map-update.mjs:88-96` 为准，原初稿误写 `thinking` 已更正） |
| C5 | usage：帧里有就原样带出并标 `isEstimated:false`；没有就是 `null`，不得编造（STUDIO_RETURNS.md:107-108） |
| C6 | 帧日志落盘后不含 `/mcp/mcp_[0-9a-f]+`（G17） |

**在线层（本机手动，`INFINITE_CODE_LIVE_HARNESS=<id>` 时才跑）**，真实子进程：

| 编号 | 断言 |
| --- | --- |
| L1 | `detect()` 返回 `installed:true` 与真实版本 |
| L2 | 每会话 MCP：两个会话各发一次「调用 whoami 工具」，MCP 桥日志里两次调用的 `sessionId` 分别等于各自会话，且不同 |
| L3 | 串行：同一会话连发两次 run，第二次返回 `queued`，两者终态各一次且按序 |
| L4 | 取消：run 中 `stop()` → harness 返回 `stopReason:"cancelled"` → connect 流恰好一个停止终态（K5 后名为 `abort`），业务事件恰好一个 `chat.run.stopped` |
| L5 | 进程被杀：`kill -9` 子进程 → 当前 run 恰好一个 `run.failed`；下一次 run 重新 spawn 成功（G13） |
| L6 | 能力实测值与 manifest `capabilities` 逐项相等，否则测试失败并提示回填 |

### 4.5 不做的事（K6 范围外）

- 方案 B 的 CLI JSONL 适配器（只在 K6-0 失败时另开卡）。
- `scoped` 模式、模型热切换（`setModel` 保持 `unsupported:true`，G12）。
- 审批界面与澄清（`permission` 只有 allow/reject 两值）。
- Goose 及 Registry 里其他 harness（K6 之后按需一份 harness.json）。

### 4.6 验收命令

全部在 infinite-code 仓根目录执行，输出与证据文件路径写进卡片回报：

```bash
# 0. 环境
node --version                                      # v22.23.2
npm view @agentclientprotocol/codex-acp@2.13.0 version
npm view @agentclientprotocol/claude-agent-acp@0.115.1 version

# 1. 离线（CI 同款）
npm test

# 2. 上游合规探针（K6-0）
uvx --from git+https://github.com/agentclientprotocol/acp-tck@v0.5.0 acp-tck \
  --report-json evidence/k6/<日期>-probe/codex-acp/tck.json \
  -- npx -y @agentclientprotocol/codex-acp@2.13.0
uvx --from git+https://github.com/agentclientprotocol/acp-tck@v0.5.0 acp-tck \
  --report-json evidence/k6/<日期>-probe/claude-acp/tck.json \
  -- npx -y @agentclientprotocol/claude-agent-acp@0.115.1

# 3. 注册表与能力自检
node main.mjs --rpc get-host-capabilities | grep -E '"(codex|claude-code|hermes)"'

# 4. 在线合约测试（原生登录态；无原生登录时 L1/L6 通过、L2–L5 会返回 -32000 Authentication required）
INFINITE_CODE_LIVE_HARNESS=codex-acp  node --test test/harness-contract.test.mjs
INFINITE_CODE_LIVE_HARNESS=claude-acp node --test test/harness-contract.test.mjs

# 4b. 隔离环境跑在线合约 L1–L6（不改 harness.json、不落盘秘钥；用临时目录 + 本机模型网关）
#   先暖 npx 缓存，避免首次探测超 5 秒：
#     npx -y @agentclientprotocol/codex-acp@2.13.0 --version
#     npx -y @agentclientprotocol/claude-agent-acp@0.115.1 </dev/null
#   Codex（临时 CODEX_HOME 指向兼容 OpenAI Responses 的本机网关；OPENAI_API_KEY 仅由当前 shell 注入）：
#     TMP_CODEX=$(mktemp -d "${TMPDIR:-/tmp}/ic-codex-live.XXXXXX") && chmod 700 "$TMP_CODEX"
#     cat > "$TMP_CODEX/config.toml" <<'EOF'
#     model = "<gateway-model-id>"
#     model_provider = "local_relay"
#     [model_providers.local_relay]
#     name = "local_relay"
#     base_url = "<local-gateway-base-url>/v1"
#     env_key = "OPENAI_API_KEY"
#     wire_api = "responses"
#     EOF
#     chmod 600 "$TMP_CODEX/config.toml"
#     CODEX_HOME="$TMP_CODEX" OPENAI_API_KEY="<local-gateway-key>" \
#       INFINITE_CODE_LIVE_HARNESS=codex-acp node --test test/harness-contract.test.mjs
#     rm -rf "$TMP_CODEX"
#   Claude Code（临时 CLAUDE_CONFIG_DIR 指向兼容 Anthropic Messages 的本机网关；不设 ANTHROPIC_API_KEY）：
#     TMP_CLAUDE=$(mktemp -d "${TMPDIR:-/tmp}/ic-claude-live.XXXXXX") && chmod 700 "$TMP_CLAUDE"
#     env -u ANTHROPIC_API_KEY \
#       CLAUDE_CONFIG_DIR="$TMP_CLAUDE" \
#       ANTHROPIC_BASE_URL="<local-gateway-base-url>" \
#       ANTHROPIC_AUTH_TOKEN="<local-gateway-key>" \
#       ANTHROPIC_MODEL="<gateway-model-id>" \
#       INFINITE_CODE_LIVE_HARNESS=claude-acp node --test test/harness-contract.test.mjs
#     rm -rf "$TMP_CLAUDE"

# 5. 真卡（K6-6；无原生登录时按上文 4b 方式注入隔离 CODEX_HOME / CLAUDE_CONFIG_DIR 与本机兼容网关，详见 evidence/k6/20261209-k6-6/README.md）
node scripts/smoke-card.mjs --harness hermes-acp
node scripts/smoke-card.mjs --harness codex-acp --evidence-dir evidence/k6/<YYYYMMDD>-k6-6/codex-acp
node scripts/smoke-card.mjs --harness claude-acp --evidence-dir evidence/k6/<YYYYMMDD>-k6-6/claude-acp

# 6. 证据与脱敏
node scripts/redact-evidence.mjs
grep -rEc '/mcp/mcp_[0-9a-f]{8}' evidence/ | grep -v ':0$' || echo "no token in evidence"
```

`scripts/smoke-card.mjs` 已在 K6-6 落地 `--harness <id|engine>` 与 `--reviewer-harness <id|engine>`（接入 `createHarnessRegistry` / `createHarnessAdapters`、`save-agent` 锁引擎、每会话 `agent` 与 MCP 调用硬断言，以及 `redactText` + manifest `redact` 规则落盘脱敏）；证据脱敏扫描脚本现名为 `scripts/redact-evidence.mjs`（原设计草稿写作 `scripts/evidence-check.mjs`，现已统一对齐）。

---

## 5. 「不引入」清单

| 不引入 | 理由 | 出处 |
| --- | --- | --- |
| Temporal / Windmill / Kestra 做耐久执行 | 单机工作台不需要独立编排服务；现有「SQLite 持久化 + 幂等 run-end 队列 + 定时 reconcile」已满足；引入会把一个 Node 进程变成三件套；Windmill 主体 AGPLv3 + 专有代码 | 01:550、01:607；§1.1 #15–#17 |
| Dify、Open WebUI 的任何代码或界面（含当底座二开） | Dify 修改版 Apache 禁未授权多租户、禁改前端 LOGO；Open WebUI 品牌条款（30 天内超 50 名终端用户不得改品牌）；数据模型与卡片/派工不匹配 | 01:549、01:608；§1.1 #13–#14 LICENSE 原文 |
| 双轨 / 影子机制（双宿主并跑、影子结算、影子账本、影子卡、并行双算） | 增加系统不确定性，用户明确拒绝；同一 `dataDir` 两个编排器会重复派工。切换只能「停一个、起另一个」，回滚为反向操作 | 01:604；`本仓:README.md:70`；G22 单实例锁是这条的技术兜底 |
| ACP / MCP 官方 SDK 作为运行时依赖 | 严格客户端按能力位拒发 HTTP MCP，Hermes 走不通；零 npm 依赖 | `K4:src/acp/client.mjs:3-5`；§1.1 #1 #2 |
| AG-UI 作为线协议、A2A 服务端/客户端 | AG-UI 不替换 `SessionEvent`，只做命名核对；A2A 场景不符 | 01:548；§1.1 #3 #4 |
| Grafana / Zed（GPL/AGPL）代码 | 只借模型与配置形状 | §1.1 #11、§1.2 #20 |
| 打包分发 `claude-agent-acp` 二进制 | Registry 标 `proprietary`，含 Anthropic 商业条款组件；只在运行时由用户环境拉起 | §1.2 |
| 为消除 ExperimentalWarning 换 `better-sqlite3` | 原生模块跨平台构建成本高；用 `--disable-warning=ExperimentalWarning` 与锁 Node 版本处理 | 01:562、01:609 |
| 永不过期的调用句柄、放宽 120 秒 | 会让 `deferRunEnd` 回滚开关与 run-end 队列失去意义；G15 要往回收紧而不是放宽 | 01:568、01:610；铁律 ⑥ |
| MVP 多用户 | CLI 凭证天然单用户，需要 OS 级隔离 | 01:592、01:611 |
| commitlint / release-please / dependency-cruiser 等工具依赖 | 当前规模用约定 + 零依赖测试即可；需要时再评估 | §3.1 P2、§2.4 |

---

## 附录：本文外部事实的取数命令（2026-12-09）

```bash
# 许可证 spdx + 原文首段
gh api repos/<owner>/<repo> --jq '[.full_name,(.license.spdx_id//"none"),(.archived|tostring),.pushed_at]|@tsv'
gh api repos/<owner>/<repo>/license --jq .content | base64 -d | head
gh api repos/microsoft/autogen/contents/LICENSE-CODE --jq .content | base64 -d | head -4
gh api repos/OpenHands/OpenHands/contents/enterprise          # 404

# ACP schema / 方法集 / Registry / TCK
curl -sL https://raw.githubusercontent.com/agentclientprotocol/agent-client-protocol/main/schema/v1/schema.json
curl -sL https://raw.githubusercontent.com/agentclientprotocol/agent-client-protocol/main/schema/v1/meta.json
gh api repos/agentclientprotocol/registry/contents/agent.schema.json --jq .content | base64 -d
gh api repos/agentclientprotocol/registry/contents/codex-acp/agent.json --jq .content | base64 -d
gh api repos/agentclientprotocol/registry/contents/claude-acp/agent.json --jq .content | base64 -d
gh api repos/agentclientprotocol/acp-tck/tags --jq '.[0].name'

# AG-UI 事件枚举
curl -sL https://raw.githubusercontent.com/ag-ui-protocol/ag-ui/main/spec/1.0/schema.json

# MCP 版本与传输要求
gh api repos/modelcontextprotocol/modelcontextprotocol/contents/schema --jq '.[].name'
curl -sL https://raw.githubusercontent.com/modelcontextprotocol/modelcontextprotocol/main/docs/specification/2025-11-25/basic/transports.mdx | grep -n 'Origin\|MCP-Protocol-Version'

# npm 包
npm view @agentclientprotocol/codex-acp version license bin dependencies
npm view @agentclientprotocol/claude-agent-acp version license bin

# Node 发布周期
curl -s https://raw.githubusercontent.com/nodejs/Release/main/schedule.json
```
