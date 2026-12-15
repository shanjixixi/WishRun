# 多引擎调度与恢复验收

## 本机原生引擎复测

基线 `ad44fbc`。工作台沿用用户在本机 CLI 的登录。接入方式参考 [T3 Code 的 ACP 供应商](https://github.com/pingdotgg/t3code/blob/main/docs/user/providers-acp.md)，通过每个引擎公布的选项设置模型和思考等级，用实际工具回合和任务卡验收。见脱敏的协议与任务结果。

| 大总管与主程 | 本机模型目录数 | 两轮对话验证模型 | 独立审查 | 全流程耗时 |
| --- | ---: | --- | --- | ---: |
| DeepSeek Harness | 3 | `deepseek-account / deepseek-flash` | Kimi Code | 103 秒 |
| Kimi Code | 6 | `kimi-code/k3.1-pro` | DeepSeek Harness | 152 秒 |
| Antigravity | 8 | `gemini-4-neon` | Kimi Code | 227 秒 |
| Codex | 9 | `gpt-6.3-astra` | Antigravity | 242 秒 |

每行均独立建立临时 Git 仓库、数据库和工作目录。只发一条需求，大总管创建一张卡并调用派工、审查、合并工具。主程写入待审记忆，审查者读取记忆。校验测试门禁、批准版本、合入提交和最终文件。另用脚本推进反重力开发、Codex 审查的组合，用时 113 秒。Codex 首次自主验收按脚本传了无效的 `action="add"`，代码已合入但记忆写入失败。修正为工具契约中的 `action="create"` 和 `scope="project"` 后，整组重新通过。各次耗时受任务与账号影响。

四个引擎分别通过 L1–L6，覆盖安装版本、双会话 MCP 隔离、串行排队、取消、进程意外退出后下一轮恢复、握手能力核对。`frames.jsonl` 只保留实测的工具状态、回合结束与上游返回的用量字段，替换会话和调用标识，去掉内容与参数。Kimi 的回合结束结果未提供 token 明细，保持空值。

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/acp/acp/README.md) 的交互登录入口是 `dsh`，工作台使用 `dsh --profile acp`。同一登录下，原始 API 默认线路要求密钥，账号线路可用。[上游讨论](https://github.com/deepseek-ai/deepseek-harness/discussions/15060)也记录了这一区别。未固定模型和供应商、没有 API 环境变量且 ACP 公布了账号 Flash 时，工作台仅对采用原厂 API 默认值的新会话选择账号线路并核对回读。显式 API 线路失败时提示切换供应商。
- [Codex 模型目录](https://developers.openai.com/codex/app-server/)和适配器版本需要同时核验。本机原生 CLI 可用 `gpt-6.3-astra`，旧适配器 2.13.0 报拒绝，升级到 [2.14.1](https://github.com/agentclientprotocol/codex-acp/releases/tag/v2.14.1) 后已验证默认档和低档。模型权限以当前账号为准。
- [反重力](https://antigravity.google/docs/cli/reference/)和 [Kimi Code](https://moonshotai.github.io/kimi-code/en/reference/kimi-acp.html) 直接启动 `agy acp`、`kimi acp`。不再注册单独的 Gemini CLI。反重力目录中的 Gemini 名称是模型名。老的 `gemini-4-neon-medium` 和 `gpt-6.3-astra[low]` 会在对应引擎公布基础型号时拆分为模型和思考等级。
- 设置中的默认引擎供新建 Agent 和新增备用线路使用。已有团队配置不随默认值变化。当前总管话题可用输入框旁的模型选择器独立切换，原有备用顺序保持不变。

## 上一轮基线

上轮基线为 `8c7d13c`。实测在临时仓库、独立数据库和本地 MCP 端点中完成。引擎沿用本机 CLI 的正常登录状态，未改工作台的默认模型、备用顺序和线上任务。结果随版本、账号和可用额度变化，详见验收数据。

### 只给总管一条消息

对临时项目提出一次需求，要求添加 `greet(name)`、保留原接口、补测试、独立审查、合入临时仓库 main。关闭项目自动合入，避免由内核替总管完成最后一步。总管和开发主程使用不同的 Devin 会话，审查官使用 OpenCode。开发和审查均关闭自动换引擎。

| 驱动方式 | 开发 → 审查 | 耗时 | 临时仓库合入提交 |
| --- | --- | ---: | --- |
| 只调用一次 `send-topic-message` | Devin → OpenCode | 73.86 秒 | `373873c97b` |
| 并发与恢复修复后再次只发一条消息 | Devin → OpenCode | 50.03 秒 | `a2c9449e10` |
| 脚本推进阶段，交换两个引擎的职责 | OpenCode → Devin | 42.32 秒 | `445792130c` |

两次自主执行均只生成一张卡。核对总管会话成功调用 `create_todo`、`run_build`、`run_review`、`merge_build`，开发和审查会话分别成功调用 `manage_memory`、`list_memories`。三次均核对实际引擎、测试门禁退出码、独立审查的 APPROVED 与提交版本、合入记录与临时 main 一致。试验任务较小，耗时受模型响应影响。

### 上轮引擎实测范围

首轮要求调用只读 MCP 工具取随机值。次轮在原会话中复述，期间不得再次调用该工具。只有两轮都满足才记录通过。单独完成初始化或拿到模型列表不代表能执行任务。

| 引擎 | 本机结果 | 操作建议 |
| --- | --- | --- |
| Devin | 通过，`swe-2-flash-medium` | 另跑通 6 项真实协议测试，包含两会话隔离、排队、取消和引擎进程异常退出后的下一轮恢复 |
| OpenCode | 通过，`opencode/big-pickle` | 本机无全局命令。到设置中点「用 npx 检测」，成功后以本进程实测为准 |
| Codex | 显式选择 `gpt-6.2-sol[low]` 通过，引擎回报 `gpt-6.2-sol` | 本机默认 `gpt-6.3-astra[max]` 被当前账号拒绝。现在进入模型失败处理，能否切换取决于备用链和配置 |
| Claude、DeepSeek、Gemini、Qwen | CLI 提示需登录或缺少可用授权 | 在对应 CLI 完成配置后重测 |
| Auggie、Antigravity | 当前适配器无法向会话注入所需的 HTTP MCP 工具 | 保留不可用于工作台派工的提示 |
| Amp、Cursor、Qoder、ZCode、Cline | 启动命令或依赖不可用。Cline 首轮超时，复测启动失败 | 安装可用的本地命令或排查包环境后重测 |

## 修复与回归边界

- 话题模型和团队配置均可先选供应商，再搜索模型。保留引擎分组、原始模型 ID、预设、下一轮生效和手填模型 ID。供应商名称只用于筛选。浏览器在 1380×890 和 390×844 上验证了筛选、键盘选择及手填 ID，目录为测试样本，话题切换请求由隔离内核处理。
- 同会话按入队顺序和入队时的模型配置执行。等待结果改为终态落库后通知。停止、删除及关闭均释放等待者。重复工具事件不再导致卡住检测误判，无编号工具按启动顺序匹配。
- 引擎进程启动后等待完整握手。单个会话超时会保护同进程中其他正在创建或执行的会话。删除会话会释放适配器记录，关闭后迟到的环境初始化不会再拉起进程。
- 无指定人选时，总管以实测状态、额度暂停和负载选择合适角色。无通用主程时明确报错，避免借用其他项目专属主程。项目换目录时新开会话并携带近期摘要，原目录下角色与绑定变化在下一轮同步。恢复后先查已有卡和实际阶段，再决定续跑、送审或合入。
- 实机测试曾访问已移除的 `rig.kernel.runtime`。验收脚本曾读取旧的 `reviewVerdict` 和 `mergedSha`，会把已合入的卡误报失败。现在读取当前数据结构并校验审查与合入版本。

## 长期使用的性能

在同一份合成数据的两份副本上各运行 21 次。共 1,000 张卡、1,000 个话题、50,000 条话题消息。两版均返回 616 张活跃卡。总管只读活跃卡所需列，首次会话和热更新共用同一份数据，依赖检查也跳过历史大字段。

| 进程内测量 | 基线中位数 | 修复后中位数 | 基线 P95 | 修复后 P95 |
| --- | ---: | ---: | ---: | ---: |
| 总管读取活跃卡 | 640.37 ms | 9.92 ms | 867.70 ms | 11.79 ms |
| 获取工作台状态 | 43.70 ms | 48.38 ms | 53.78 ms | 52.90 ms |
| 看门狗巡检 | 0.37 ms | 0.38 ms | 0.43 ms | 0.44 ms |

收益集中在总管读取活跃卡。工作台状态读取的中位数略升，P95 接近。数据不含模型推理、网络和页面渲染，长期稳定性仍需结合真实使用观察。

## 复测

真实引擎测试会启动指定的 CLI，可能下载清单锁定的包并消耗模型额度。只查启动可加 `--initialize-only`。第 5 项协议测试会主动终止测试自己创建的引擎子进程。

```sh
npm test
node scripts/smoke-harness.mjs opencode-acp
node scripts/smoke-harness.mjs codex-acp --model gpt-6.3-astra --effort low
node scripts/smoke-harness.mjs dsh-acp
node scripts/smoke-harness.mjs kimi-acp --model kimi-code/k3.1-pro --effort low
node scripts/smoke-harness.mjs antigravity-cli --model gemini-4-neon --effort medium
for harness in codex-acp dsh-acp kimi-acp antigravity-cli; do
  INFINITE_CODE_LIVE_HARNESS="$harness" node --test --test-name-pattern='^live L' test/harness-contract.test.mjs
done
INFINITE_CODE_LIVE_HARNESS=devin-acp node --test --test-name-pattern='^live L' test/harness-contract.test.mjs

scratch="$(mktemp -d)"
INFINITE_CODE_HOME="$scratch/native" node scripts/smoke-card.mjs --autopilot \
  --harness dsh-acp --reviewer-harness kimi-acp --timeout 300 --evidence-dir "$scratch/native-card"
INFINITE_CODE_HOME="$scratch/home" node scripts/smoke-card.mjs --autopilot \
  --harness devin-acp --reviewer-harness opencode-acp --timeout 300 --evidence-dir "$scratch/card"
node scripts/bench-scale.mjs seed --data-dir "$scratch/seed"
node scripts/bench-scale.mjs copy --from "$scratch/seed" --data-dir "$scratch/after"
node scripts/bench-scale.mjs inproc --repo "$PWD" --data-dir "$scratch/after" --runs 21 --out "$scratch/after.json"
```

基线复测时用同一份 seed 另复制一份副本，使用当前版本的 `bench-scale.mjs` 并将 `--repo` 指向基线检出目录。测试目录中的原始对话与日志留在本机，提交汇总数据即可。
