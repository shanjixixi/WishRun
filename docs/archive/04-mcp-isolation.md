# 04 · [历史归档 / 已废弃] 引擎 MCP 隔离：专用 Hermes profile

> **历史归档：2026-12 之前口径，可能含已废设计。** 本文记录 infinite-code 从旧插件宿主过渡到独立内核阶段的调研与实测，现役行为以 [docs/ARCHITECTURE.md](../ARCHITECTURE.md)、[harnesses/README.md](../../harnesses/README.md) 与源码为准。文中「旧插件」「旧平台」指本项目的前身插件及其宿主；提交号指本仓开发历史，在导出的公开仓中可能无法解析；`evidence/` 下的取证件不随公开树发布。品牌现名 WishRun，文中旧品牌名保留原文。

> **归档说明（Todo #25，已废弃）**：本方案（专用 Hermes profile `infinite-code` 隔离层）已于 Todo #25 彻底移除。
> 现役 `hermes-acp` 适配器直接使用当前默认 Hermes profile（继承进程 `HERMES_HOME`，未设置时为 `~/.hermes`），并继承该默认 profile 配置的全局 `mcp_servers`；`src/adapters/mcp-isolation.mjs`、`INFINITE_CODE_HERMES_MCP_ISOLATION`、`INFINITE_CODE_HERMES_PROFILE` 均已删除，不保留双轨开关。
> 本文及 `evidence/k6-mcp-isolation/` 仅保留为 K6 阶段的历史研究与实证归档，不再反映现役运行行为。

> Todo #6。K4 实测发现：内核起的 `hermes acp` 会话能看到 `~/.hermes/config.yaml` 的全局 `mcp_servers`，其中
> 旧插件条目指向 Studio 生产插件（`<旧平台 MCP 桥>` → 本机旧平台网关端口）。本文写明修法、隔离边界、回退方式。
> 证据目录：`evidence/k6-mcp-isolation/`。

## 1. 为什么不是「给子进程换 HERMES_HOME / 临时 config」

`hermes acp` 只是宿主网关的 viewer，会话在网关进程里执行（`acp_adapter/entry.py`：
“MCP discovery and execution belong to the gateway daemon; this process is a viewer.”）。网关按**服务该会话的 profile**
解析工具表。

实测（`evidence/k6-mcp-isolation/FINDINGS.md`）：给子进程一个叠加层 HERMES_HOME 并删掉 `mcp_servers` 后，Hermes 的解析器
确实读到 0 个 MCP（`resolver-before-after.txt`），但叠加层里软链过来的 `gateway.lock` 指向 `~/.hermes`，会话仍由 default
profile 服务，工具目录依旧是 `329 deferred`，全局 若干全局 MCP 都在。所以任务说明里的 a/b 两种做法对执行侧无效。

## 2. 方案：专用 profile `infinite-code`

宿主网关是 multiplex 网关（`gateway.multiplex_profiles: true`），每个 named profile 用自己的 `config.yaml`。
内核以 `HERMES_HOME=~/.hermes/profiles/infinite-code` 启动 `hermes acp`，会话就由这个 profile 服务。

| 项 | 内容 |
| --- | --- |
| 目录 | `~/.hermes/profiles/infinite-code/`，mode 700 |
| `config.yaml`（600） | 只有 `providers.<自定义 provider 别名>`（Studio 为该 profile 自动发放的模型凭证，`<旧平台 profile 请求头>: infinite-code`）+ `model`（`api.minimax.cn/MiniMax-M4`，与 default 同）+ `plugins.enabled: []`。无 `mcp_servers`、无平台段 |
| `.env`（600） | 只有注释，0 个键；模型 key 由 Studio 写在 `providers.<自定义 provider 别名>.api_key` |
| skills / memories | 未从 default 复制。`skills/` 里只有 `--no-skills` 仍会种下的内置 essentials（`autonomous-ai-agents`），`memories/` 为空 |
| 创建方式 | `hermes profile create infinite-code --no-credentials --no-skills --no-alias`，之后手改 `config.yaml` |
| 是否重启网关 | 否。创建时 Hermes 通知运行中的 multiplex 网关接管新 profile；网关 pid 68809 前后不变（`default-before-state.txt` / `default-after-state.txt`） |
| 全局配置 | `~/.hermes/config.yaml`、`~/.hermes/.env` sha256 前后一致（同上两文件） |

### 内核侧的 fail-closed 检查（`src/adapters/mcp-isolation.mjs`）

每次引擎启动（`adapter.start()`），在 spawn 之前：

1. profile 目录存在且 700；`config.yaml` 存在；`config.yaml`、`.env` 为 600；
2. `config.yaml` 没有非空的顶层 `mcp_servers`，`plugins.enabled` 为空（插件可以自带 MCP，`hermes mcp list` 不列这类）；
3. `HERMES_HOME=<profile> hermes mcp list --json` 必须返回 `[]`。

任一条不满足就抛错，`start()` 失败，不起子进程。没有「检查失败就退回 default」的分支。
对照实测：把同一检查指向 `~/.hermes`，直接拒绝并列出 16 个服务（`fail-closed-live.txt`）。

## 3. 隔离边界

在范围内：

- 引擎会话的工具表里没有任何全局 MCP。唯一的 MCP 是内核在 `session/new` 里按会话注入的
  `mcp__editor_<插件>_<hash>__*`。
- 实测数字（Hermes 自己写的 `tools.deferral` 日志行）：default profile `17 visible, 329 deferred`；
  engine profile `15 visible, 5 deferred`，带内核注入的 36 个工具时 `41 deferred`（`probe-*.json`、`profile-agent-log-excerpt.txt`）。

不在范围内（本卡非目标或无法由内核保证）：

- 模型调用仍经 Studio 模型代理 `<旧平台网关>/<旧平台模型代理路径>`。这是模型通道，不是 MCP，凭证是 Studio 发给
  `infinite-code` profile 的独立 key。
- 引擎内置工具（terminal、file、web、memory、session_search 等）照常可用；它们能做什么由会话 cwd 与 Hermes 自身权限决定。
  `memory` / `session_search` 读写的是 `infinite-code` profile 自己的库，不是 default 的。
- 同一网关进程同时服务 default 与 `infinite-code`。这是进程内的 profile 隔离，不是 OS 级隔离；多租户与网络层防火墙是非目标。
- Hermes 升级可能往 profile 里自动启用默认插件（实测出现过 `weixin` 被写进 `plugins.enabled`）。检查第 2 条会让内核拒绝启动，
  处理方法是把它移到 `plugins.disabled`。

## 4. 开关与回退

| 操作 | 做法 |
| --- | --- |
| 关闭隔离（临时排障） | `INFINITE_CODE_HERMES_MCP_ISOLATION=off`：子进程沿用调用方的 HERMES_HOME（default profile，带全局 MCP），启动日志打 WARN。只接受 `on/off/1/0/true/false`，其他值报错 |
| 换 profile 名 | `INFINITE_CODE_HERMES_PROFILE=<name>`（小写，不能是 `default`） |
| 彻底回退 | ① 设 `INFINITE_CODE_HERMES_MCP_ISOLATION=off`，或回滚本卡提交；② `hermes profile delete infinite-code`（或删除 `~/.hermes/profiles/infinite-code/`）|

回退后 default profile 与改动前一致：本方案没有改 `~/.hermes/config.yaml`、`~/.hermes/.env`，也没重启网关；
default 会话改动前后都是 `20 visible / 329 deferred`，能正常对话（`probe-default-before.json`、`probe-default-after.json`）。
注意：隔离开关只有「开」与「关」两态，关闭即明确接受全局 MCP，没有影子或双轨配置。

## 5. 补记（K5，Todo #4）

### 5.1 教训：叠加 HERMES_HOME 会改写全局启动器

#6 的首次尝试（§1 的叠加层做法）不只是无效，还伤到了全局安装：叠加层把 `installs/` 也软链进去后，Hermes 把叠加层当成
checkout 的 owner，自修复逻辑把**全局启动器** `~/.hermes/hermes-agent/.hermes/bin/hermes` 改写成 exec
`~/.infinite-code/hermes-home/tools/…/python3`（2026-12-08 23:51 PST 实测，`evidence/k6-mcp-isolation/FINDINGS.md:20-22`）。
这个文件不在 Hermes 仓的版本控制里（`git -C ~/.hermes/hermes-agent check-ignore -v .hermes/bin/hermes` →
`.gitignore:186:.hermes/`），所以 `git status` 看不出它被改过。

处置与现状：用默认 HOME 跑一次 `hermes --version`，启动器自愈回 `~/.hermes/tools/…`；叠加层目录 `~/.infinite-code/hermes-home`
已删除。2026-12-09 复核：`shasum ~/.hermes/hermes-agent/.hermes/bin/hermes` 前 8 位 `98ae5d0e`（与 FINDINGS 记录一致），
`grep -c '\.infinite-code'` 对 `bin/hermes` 与 `bin/hermes-acp` 都是 0，`ls ~/.infinite-code/hermes-home` 不存在。

规则：**不要再用「复制/软链一份 HERMES_HOME 再删 mcp_servers」的路子隔离引擎。** 它对执行侧无效（§1），还会让 Hermes
的自修复改写全局启动器，影响本机所有 Hermes 入口。要隔离就用 named profile（§2）。

### 5.2 引擎 profile 的 provider 可替换

`infinite-code` profile 现在用的模型通道是 `providers.<自定义 provider 别名>`：`base_url: http://<旧平台网关>/<旧平台模型代理路径>`
（Studio 模型代理），`model.provider: <自定义 provider 别名>`、`model.default: api.minimax.cn/MiniMax-M4`。default profile
（`~/.hermes/config.yaml:1-13`）用的是同一个 provider 名、同一个 base_url、同一个默认模型，两者同源；区别只在凭证：
引擎 profile 的 key 是 Studio 发给 `infinite-code` 的独立 key（请求头带 `<旧平台 profile 请求头>: infinite-code`）。

换成真实 provider（不经 Studio 代理）时，只改 `~/.hermes/profiles/infinite-code/config.yaml` 的 `providers` 段与
`model.provider/default`，key 放该 profile 的 `.env`（保持 600）。不改内核代码、不改 default profile。改完跑
`npm test` 与 §6 的 `probe-tool-table.mjs --label profile`：启动前检查（§2）不看 provider，只看 MCP 与插件，所以换 provider
不会让它误报，也不会让它放行带 MCP 的配置。

### 5.3 不能用的开关：`HERMES_ACP_SKIP_CONFIGURED_MCP`

tds（`@todos-dev/cli@0.1.75` `dist/index.js:16433`）给 `hermes acp` 传 `HERMES_ACP_SKIP_CONFIGURED_MCP=1`。在 Hermes 源码
（`~/.hermes/hermes-agent`，`1e801ff623d`）里全树搜索，这个变量只出现在 `tests/acp_adapter/`（3 个文件）和
`evals/acp_empty_session_wire.py`，生产代码没有读取点，设了不起作用。引擎 MCP 隔离只能靠 home / config，即本文的专用 profile。

复核：`grep -rIl HERMES_ACP_SKIP_CONFIGURED_MCP --include='*.py' ~/.hermes/hermes-agent | grep -v '/\.venv/'`

## 6. 复核命令

```bash
npm test                                                   # 含 test/mcp-isolation.test.mjs
node scripts/probe-tool-table.mjs --label profile           # 引擎 profile：看 deferralLog 的 deferred 数
INFINITE_CODE_HERMES_MCP_ISOLATION=off node scripts/probe-tool-table.mjs --label default   # 对照
node scripts/smoke-card.mjs --evidence-dir <dir>            # 真卡；<dir>/mcp-calls.jsonl 只应有内核注入工具
```
