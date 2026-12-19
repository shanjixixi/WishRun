# README 事实核对清单

按 [README](../README.md) 的使用顺序核对。入口以中文界面的实际控件为准，行为以执行路径和测试为准。表中的行号指向对应源码或测试的起点。演示数据只用于确认画面和操作路径。

## 产品定位、看板和任务验收

| README 描述 | 核对结果与边界 | 实现或测试 |
| --- | --- | --- |
| 本机单用户、多 Agent | 单一登录配置，项目、话题、消息和任务保存在本机。推理需要另行配置引擎及其认证。 | [登录配置](../src/core/db.mjs#L584) · [本地表](../src/core/db.mjs#L201) · [适配器](../main.mjs#L230) · [引擎说明](../harnesses/README.md) |
| 总管拆卡、派工、遇到决策等答复 | 任务可以绑定管理话题，总管可创建卡片、启动构建、向用户提问。 | [create_todo](../src/core/mcp-tools.mjs#L209) · [run_build](../src/core/mcp-tools.mjs#L308) · [askUser](../src/core/orchestrator.mjs#L3199) |
| 四泳道及其计数 | 待开始含排队和待确认，执行中含构建、审查、合入，待处理含待验收及失败，已完成含已关闭。 | [阶段映射](../frontend/src/lib/api.js#L650) · [泳道中文名](../frontend/src/lib/i18n/zh.js#L374) · [已完成](../frontend/src/lib/i18n/zh.js#L1828) · [计数测试](../test/board-summary-popover.test.mjs#L15) |
| 跨列飞行、查看看板概要 | 根据位置变化选择飞行或淡入。减少动态效果时不飞行。桌面鼠标悬停，手机或无悬停能力的设备点按标签。 | [动画](../frontend/src/components/KanbanBoard.jsx#L151) · [设备判断](../frontend/src/components/WorkbenchView.jsx#L2800) · [悬停和点击](../frontend/src/components/BoardSummary/index.jsx#L153) |
| 任务卡类型 | 创建表单提供 `code`、`question`、`content`、`deploy`。接口还接受历史类型 `research`、`ops`。 | [四个选项](../frontend/src/components/CreateTodoModal.jsx#L140) · [类型定义](../src/core/text-deliverable.mjs#L13) · [工具参数](../src/core/mcp-tools.mjs#L219) |
| 依赖、并发和星图示例 | RPC 接收 `dependsOn`，MCP 把 `depends_on` 映射到同一字段。依赖未完成或并发已满时排队。示例中空状态卡依赖筛选卡。 | [RPC](../src/core/orchestrator.mjs#L7546) · [字段映射](../src/core/mcp-tools.mjs#L241) · [依赖检查](../src/core/orchestrator.mjs#L1952) · [并发测试](../test/k53-concurrency-admission.test.mjs#L77) · [示例卡片](../scripts/readme-shots.mjs#L92) |
| Git 仓库模式的隔离范围 | `repo` 代码卡按任务创建分支和工作树，主程会话在工作树中运行。非代码卡不据此获得隔离。 | [创建工作树及会话目录](../src/core/orchestrator.mjs#L2064) · [本地仓库测试](../test/k60-workspace-github.test.mjs#L265) |
| 文件夹模式的验收范围 | `workspace` 即使含 `.git` 也直接操作指定目录。代码卡比较前后文件清单，可执行项目测试，完成验收不走 Git 合入。 | [模式判断](../src/core/orchestrator.mjs#L2056) · [工作目录](../src/core/orchestrator.mjs#L2099) · [清单和测试](../src/core/orchestrator.mjs#L4717) · [验收测试](../test/k60-workspace-github.test.mjs#L169) · [含 .git 的测试](../test/k60-workspace-github.test.mjs#L230) |
| 确定性测试门禁 | 测试在项目文件夹或任务工作树运行，记录耗时、退出码和输出。空命令返回 `executed: false`、`exitCode: 0` 和 `Skipped`。 | [文件夹测试](../src/core/orchestrator.mjs#L4721) · [工作树测试](../src/core/orchestrator.mjs#L4781) · [跳过分支](../src/core/gate-runner.mjs#L231) · [执行结果](../src/core/gate-runner.mjs#L316) |
| 跨引擎独立审查 | 审查官根据自己的配置选择引擎并创建独立会话，可与主程使用不同引擎。 | [主程会话](../src/core/orchestrator.mjs#L2096) · [审查官选择](../src/core/orchestrator.mjs#L2850) · [审查会话](../src/core/orchestrator.mjs#L2912) |
| 概览与门禁、审查结论绑定提交 | 详情展示审查的短 SHA、门禁退出码、摘要和可用输出。Git 代码卡常规合入时会校验已通过审查的 SHA、HEAD 和工作树状态。未审查合入另有确认流程。 | [页签](../frontend/src/components/TodoDetailDrawer.jsx#L365) · [审查与门禁区域](../frontend/src/components/TodoDetailDrawer.jsx#L907) · [绑定 SHA](../src/core/orchestrator.mjs#L5001) · [合入检查](../src/core/orchestrator.mjs#L3031) · [过期判定](../src/core/git-engine.mjs#L467) · [回归测试](../test/core-orchestrator-mcp.test.mjs#L358) |
| 差异、合入或退回修改 | 差异按文件展开。待验收的仓库代码卡可请求审查、确认合入或补充修改意见。文件夹卡只有完成验收路径。 | [差异文件](../frontend/src/components/TodoDetailDrawer.jsx#L72) · [差异页签](../frontend/src/components/TodoDetailDrawer.jsx#L378) · [验收操作](../frontend/src/components/TodoDetailDrawer.jsx#L440) · [请求修改](../frontend/src/components/TodoDetailDrawer.jsx#L969) |
| 自动合入和人工放行 | 项目默认关闭内核的审查后自动合入，开启后按仓库串行处理。新话题默认开启 AUTO，总管仍可在审查通过后调用 `merge_build`。关闭项目开关不强制人工审批。首次体验建议用临时仓库，需要亲自验收时明确要求总管等待确认。受人工放行约束的部署仍需确认。 | [项目默认值](../frontend/src/components/ProjectModal.jsx#L126) · [话题默认值](../src/core/db.mjs#L580) · [两条合入路径](../src/core/prompts.mjs#L69) · [审查通过后的指令](../src/core/prompts.mjs#L689) · [总管调用](../src/core/mcp-tools.mjs#L530) · [合入测试](../test/core-orchestrator-mcp.test.mjs#L223) · [部署放行](../src/core/orchestrator.mjs#L5087) · [按仓库排队](../src/core/orchestrator.mjs#L326) |
| 品牌定位中的可回滚 | Git 合入记录合并提交，开发者可自行使用 Git 回滚。文件夹模式没有此保障。 | [合并和提交记录](../src/core/git-engine.mjs#L680) · [完成文件夹验收](../src/core/orchestrator.mjs#L3172) |

## 话题、模型和工作台页面

| README 描述 | 核对结果与边界 | 实现或测试 |
| --- | --- | --- |
| Agent 团队与模型配置 | 总管、主程、审查官可分别配置首选、备用、引擎和模型。 | [导航名](../frontend/src/lib/i18n/zh.js#L1765) · [配置保存](../frontend/src/components/AgentsView.jsx#L464) · [首选与备用](../frontend/src/components/AgentsView.jsx#L953) · [引擎和模型](../frontend/src/components/AgentsView.jsx#L1023) |
| 输入框模型选择器 | 模型名打开菜单，可搜索、按供应商筛选。可见的当前模型及其引擎组置顶，界面排序保留原配置的首选和备用身份。 | [模型按钮](../frontend/src/components/WorkbenchView.jsx#L2387) · [供应商筛选](../frontend/src/components/ModelPicker.jsx#L143) · [排序](../frontend/src/lib/model-picker.js#L205) · [搜索和置顶测试](../test/k68-chat-motion-model-picker.test.mjs#L105) |
| 模型切换时机 | 空闲时保存选择，运行中记录下一轮选择。当前轮继续，跨引擎切换在下一轮新建会话。 | [选择请求](../frontend/src/components/WorkbenchView.jsx#L1369) · [空闲切换](../test/k68-set-topic-model.test.mjs#L106) · [运行中切换](../test/k68-set-topic-model.test.mjs#L145) · [跨引擎](../test/k68-set-topic-model.test.mjs#L179) |
| 推理档位 | 团队配置和总管输入框均按所选模型上报的能力列出原生档位，未上报时保留 `default`。 | [档位列表](../frontend/src/lib/model-picker.js#L231) · [团队配置](../frontend/src/components/AgentsView.jsx#L1067) · [输入框](../frontend/src/components/WorkbenchView.jsx#L2656) · [原生值测试](../test/k35-agent-avatars.test.mjs#L218) · [按模型测试](../test/platform-ux-helpers.test.mjs#L196) |
| 话题、简报和关联任务 | 话题保存消息和简报，任务可关联话题。开启 AUTO 后，关联卡进展可唤醒总管，已归档话题不唤醒。 | [话题存储](../src/core/db.mjs#L277) · [简报](../frontend/src/components/WorkbenchView.jsx#L1866) · [AUTO 开关](../frontend/src/components/WorkbenchView.jsx#L2558) · [唤醒条件](../src/core/orchestrator.mjs#L1227) · [唤醒测试](../test/k64-autonomy.test.mjs#L143) |
| 共享知识库和记忆范围 | 启用记忆后，按全局、项目、Agent 作用域和预算选取生效记忆。可按 ID 查原文，也可在知识库选择并合并条目。 | [冷启动](../src/core/orchestrator.mjs#L1360) · [筛选与截断](../src/core/memory-home.mjs#L27) · [读取全文](../src/core/mcp-tools.mjs#L1041) · [合并](../frontend/src/components/DocsMemoriesView.jsx#L306) · [作用域测试](../test/k62-memory-governance.test.mjs#L57) · [溯源测试](../test/k37-memory-governance.test.mjs#L187) |
| 设置 → 通知 | 飞书自定义机器人和 Server酱（SendKey）各自启用，共用事件开关。可订阅待决策、构建失败、门禁失败、合入失败、已合入、部署待放行六类事件。通用 Webhook 已下线，旧配置保留但不发送。 | [设置入口](../frontend/src/components/SettingsView.jsx#L1483) · [飞书通道](../frontend/src/components/NotificationSettings.jsx#L37) · [Server酱 通道](../frontend/src/components/NotificationSettings.jsx#L56) · [事件开关](../frontend/src/components/NotificationSettings.jsx#L175) · [通道与事件映射](../src/core/webhook-notify.mjs#L8) · [Server酱 测试](../test/k38-webhook-notify.test.mjs#L180) · [下线测试](../test/k38-webhook-notify.test.mjs#L243) |
| 定时调度 | 表单按 `Asia/Shanghai` 保存，支持一次、每小时、每天、每周。目标为卡片或话题。话题 AUTO 关闭时仅记录唤醒消息。 | [表单请求](../frontend/src/components/SchedulesView.jsx#L144) · [频率选项](../frontend/src/components/SchedulesView.jsx#L441) · [触发时间计算](../src/core/schedule-engine.mjs#L193) · [AUTO 开](../test/k61-schedule-target.test.mjs#L126) · [AUTO 关](../test/k61-schedule-target.test.mjs#L162) |
| 额度与用量 → 添加提供方 | 空列表也可点「添加第一个监控源」。新增时检测本机可添加的源，可单独刷新。检测可用来源和发起用量探测是两个操作。 | [两个入口](../frontend/src/components/QuotaView.jsx#L737) · [检测](../frontend/src/components/QuotaView.jsx#L161) · [新增弹窗](../frontend/src/components/QuotaView.jsx#L376) · [单独刷新](../frontend/src/components/QuotaView.jsx#L641) · [检测测试](../test/quota-detect.test.mjs#L16) |
| 额度与用量 → 额度暂停闸门 → 暂停历史 | 历史表的原因列显示暂停派发原因，长文本在标题提示中保留全文。 | [中文标签](../frontend/src/lib/i18n/zh.js#L2050) · [闸门](../frontend/src/components/QuotaView.jsx#L65) · [历史与原因](../frontend/src/components/QuotaView.jsx#L115) · [暂停测试](../test/k75-quota-gate.test.mjs#L84) |
| 设置 → 高级与诊断 | 此页展示运行环境自检。额度区只有摘要和跳转，不含暂停闸门。 | [高级入口](../frontend/src/lib/settings-view.js#L15) · [额度摘要](../frontend/src/components/SettingsView.jsx#L1566) · [嵌入诊断](../frontend/src/components/SettingsView.jsx#L1656) · [自检](../frontend/src/components/DiagnosticsView.jsx#L30) · [浏览器断言](../test/k78-quota-page.test.mjs#L243) |
| 设置 → 安全与数据 → 登录保护 → 要求登录 | 登录默认关闭。可设置账号密码、启用登录、调整会话期限、注销所有会话。保存后下次请求生效。 | [设置页签](../frontend/src/lib/settings-view.js#L11) · [安全分区](../frontend/src/components/SettingsView.jsx#L1489) · [登录保护](../frontend/src/components/SettingsView.jsx#L515) · [会话期限](../frontend/src/components/SettingsView.jsx#L575) · [全部注销](../frontend/src/components/SettingsView.jsx#L612) · [即时生效测试](../test/k72-auth.test.mjs#L435) |

已知文案偏差：[密码设置命令的成功提示](../src/auth-cli.mjs#L83)仍引用旧入口。登录路径以上表中的实际设置页为准。

## 快速开始、架构和安全边界

| README 描述 | 核对结果与边界 | 实现或测试 |
| --- | --- | --- |
| 安装与启动 | Node.js 最低 22.13，根包无第三方运行时依赖。前端单独安装 React 19、esbuild 等依赖。Git 工作树使用 Git CLI。 | [根包及命令](../package.json#L15) · [前端包](../frontend/package.json#L9) · [Git 调用](../src/core/git-engine.mjs#L314) · [依赖断言](../test/k92-web-dist-untracked.test.mjs#L77) |
| 新建 → 新建项目 → 本地仓库 | 本地导入要求 Git 仓库。表单可设默认主分支、测试命令、专属主程和审查官。导入时留空可自动检测测试命令。 | [新建菜单](../frontend/src/components/Sidebar.jsx#L757) · [新建项目](../frontend/src/components/Sidebar.jsx#L798) · [来源](../frontend/src/components/ProjectModal.jsx#L13) · [项目字段](../frontend/src/components/ProjectModal.jsx#L472) · [命令检测](../src/core/orchestrator.mjs#L6939) · [本地导入测试](../test/k60-workspace-github.test.mjs#L265) |
| 新建 → 新建话题 | 侧栏触发创建，默认建立独立话题（`projectId` 为空），选中新话题并进入工作台；需要归属项目时可通过聊天头归属胶囊或总管三态分诊设置。 | [菜单项](../frontend/src/components/Sidebar.jsx#L948) · [创建处理](../frontend/src/App.jsx#L770) · [独立载荷](../frontend/src/lib/topic-ownership.js#L6) |
| 初始化、自检与前端构建 | `--init` 幂等创建目录，`--doctor` 只读检查 Node、前端产物、数据目录、注册表和 CLI。二者支持 JSON。 | [CLI 分流](../main.mjs#L51) · [初始化](../src/init.mjs#L38) · [自检](../src/doctor.mjs#L441) · [幂等测试](../test/init-lock-state.test.mjs#L108) |
| 启动及 pretest 检查 web/dist | 产物不入库。监听前及 pretest 校验三个文件与源码、构建配置、包和锁文件的时间戳。按需同步构建。`--no-build-web` 或 `INFINITE_CODE_SKIP_WEB_BUILD=1` 跳过，单次 CLI 不触发构建。 | [启动条件](../main.mjs#L201) · [输入清单](../scripts/ensure-web-dist.mjs#L23) · [构建及跳过](../scripts/ensure-web-dist.mjs#L124) · [产物测试](../test/k92-web-dist-untracked.test.mjs#L44) |
| 临时体验和单次 RPC | `--no-engine` 不挂引擎。`--rpc` 用输入 JSON 调用一次并退出。两者都不监听 MCP 桥，仍占数据目录锁、恢复中断状态，可能回填队列和重置话题。 | [引擎与监听](../main.mjs#L230) · [恢复及 RPC](../main.mjs#L325) · [真实进程测试](../test/k52-restart-recovery.test.mjs#L611) |
| HTTP、SSE 和两个数据库 | 单个内核进程托管前端、RPC、文件浏览和会话流。工作台状态写入 `infinite-code.sqlite`，会话及运行写入 `kernel.sqlite`。 | [静态页面](../src/server.mjs#L412) · [文件浏览](../src/server.mjs#L449) · [会话流](../src/server.mjs#L696) · [RPC](../src/server.mjs#L807) · [工作台库](../src/core/db.mjs#L69) · [会话库](../src/session-runtime.mjs#L257) |
| Harness 注册表与引擎选择 | 扫描 `harnesses/*/harness.json`，按协议创建适配器。`--harness` 或 `INFINITE_CODE_HARNESS` 可选 ID 或引擎名，默认 `hermes-acp`。清单数不代表已安装或已登录。 | [注册与协议分派](../src/harness/registry.mjs#L34) · [默认值](../main.mjs#L147) · [引擎选择](../main.mjs#L209) · [探测](../src/harness/registry.mjs#L173) |
| 串行、终态与时间预算 | 每会话串行，每次运行一个终态。MCP 调用和出队句柄预算 120 秒。测试门禁单独计时，默认 300 秒，项目 0 继承，正值限制为 30–3600 秒。 | [会话测试](../test/runtime.test.mjs#L78) · [MCP 预算](../src/mcp-bridge.mjs#L21) · [出队句柄](../src/core/orchestrator.mjs#L6521) · [时间常量](../src/shared/limits.mjs#L5) · [继承规则](../src/core/orchestrator.mjs#L435) |
| 存储位置与默认工作目录 | `INFINITE_CODE_HOME` 默认指向 `~/.infinite-code`。`--data-dir` 和 `--workspace` 及对应环境变量可覆盖数据库、工作树和默认会话目录。 | [默认目录](../src/config.mjs#L6) · [参数解析](../main.mjs#L145) · [工作树位置](../src/core/orchestrator.mjs#L224) |
| HTTP 与 MCP 监听 | HTTP 默认 `127.0.0.1:47100`。MCP 固定回环，端口默认加一，HTTP 端口为 0 时默认也用 0。命令行参数优先于环境变量。 | [地址与端口](../main.mjs#L134) · [MCP 回环绑定](../main.mjs#L265) · [局域网模式](../main.mjs#L381) |
| Host 允许名单、Origin 和代理 | 自定义 Host 名单与设置合并，改设置后重启生效。API 校验请求中提供的 Host 和 Origin。启用可信代理后读取转发协议和 IP。 | [名单与代理开关](../main.mjs#L365) · [请求检查](../src/server.mjs#L394) · [转发头](../src/auth.mjs#L283) · [域名测试](../test/k71-attachments-hosts.test.mjs#L119) |
| 密码和登录会话 | scrypt 随机盐，签名 Cookie。登录启用后，API 仅公开登录、注销和认证状态三个指定方法，静态页面可访问。同一 IP 和用户名失败 5 次锁定 60 秒。 | [散列](../src/auth.mjs#L54) · [公开路由](../src/auth.mjs#L30) · [签名测试](../test/k72-auth.test.mjs#L177) · [失败锁定](../test/k72-auth.test.mjs#L193) · [API 和静态页面](../test/k72-auth.test.mjs#L328) |
| 命令行改密、启用及关闭登录 | `--set-password` 从标准输入或 `IC_PASSWORD` 读取，交互终端隐藏并确认两次，直接传入参数返回 2。可指定用户名并启用登录，改密撤销旧会话。`--disable-auth` 保留用户及密码哈希。 | [输入和分支](../src/auth-cli.mjs#L48) · [CLI 测试](../test/k72-auth.test.mjs#L505) |
| 引擎权限与每会话身份 | 默认 Hermes 继承当前 profile 和全局 MCP 配置。内核按会话签发、解析和吊销自己的令牌。工作树隔离不限制外部工具权限。 | [Hermes 适配器](../src/adapters/hermes-acp.mjs#L3) · [令牌生命周期](../main.mjs#L275) · [身份测试](../test/runtime.test.mjs#L177) · [吊销测试](../test/init-lock-state.test.mjs#L381) |
| 本机数据保护 | 内核按数据目录持有 `kernel.lock`。启动和初始化检查 Studio 插件路径。通道凭据保存在本地设置中，应保护数据库和备份。 | [互斥锁](../src/lock.mjs#L63) · [启动保护](../main.mjs#L156) · [初始化保护](../src/init.mjs#L60) · [私密配置](../src/core/db.mjs#L595) · [通道持久化测试](../test/k38-webhook-notify.test.mjs#L165) |
| 50 个原生 MCP 工具、只读审查与连接同步 | 单一清单共 50 个原生工具（含 7 个总管专用救卡 / 排障工具、总管专用 `delete_todo`、只读 `get_topic_messages` 及支持话题目标的 `create_schedule` / `update_schedule`）；`evaluatePermissionPolicy` 按清单解析 `antigravity-cli` 只读权限；`dsh-acp` 目录刷新后同步常驻连接并单次自愈。 | [工具清单](../src/core/mcp-tools.mjs#L32) · [get_topic_messages](../src/core/mcp-tools.mjs#L1919) · [delete_todo](../src/core/mcp-tools.mjs#L2017) · [定时工具](../src/core/mcp-tools.mjs#L1444) · [救卡 / 排障工具](../src/core/mcp-tools.mjs#L2131) · [权限策略](../src/harness/acp/adapter.mjs#L279) · [目录一致性](../src/harness/acp/model-options.mjs#L89) |
| 看板增量同步、话题编号与可选自动压缩 | `get-state` 经摘要比对下发增量并保留全量兜底；话题永久顺序编号 `T-xx` 与最近未解决故障快照 `lastError` 落库并带入故障事件、日志与通知；`INFINITE_CODE_AUTO_COMPACT=1`（默认关）控制总管回合后后台自动压缩。 | [摘要协议](../src/shared/state-delta.mjs#L43) · [前端合并](../frontend/src/lib/state-sync.js#L110) · [编号格式](../src/shared/topic-code.mjs#L5) · [编号回填](../src/core/db.mjs#L242) · [故障快照](../src/core/db.mjs#L5151) · [自动压缩开关](../main.mjs#L359) |
| 话题编号前端、归属胶囊、可调尺寸与未读筛选 | 侧栏/聊天头/命令面板展示 `T-xx` 编号与故障定位并支持一键复制排障信息；聊天头归属胶囊联动看板跟随与总管三态分诊；桌面端支持拖拽/键盘调节侧栏、输入框与抽屉尺寸；侧栏支持未读回复圆点与「待看」筛选。 | [故障与排障](../frontend/src/lib/topic-locator.js#L196) · [归属胶囊](../frontend/src/components/TopicOwnershipPill.jsx#L12) · [三态分诊](../src/core/prompts.mjs#L911) · [可调分隔条](../frontend/src/components/PaneResizeHandle.jsx#L21) · [未读游标](../frontend/src/lib/topic-unread.js#L185) |
| ACP 引擎实时跟随本机最新版 | 11 个 ACP 引擎按安装身份与统一启动解析实时跟随本机已安装 CLI，调用前检查叠加 20 秒后台轮询，旧进程在飞回合收尾后回收，新版失败不回退旧版，可用 `INFINITE_CODE_FOLLOW_LOCAL=0` 关闭。 | [安装身份](../src/harness/install-identity.mjs#L88) · [启动解析](../src/harness/launch-resolver.mjs#L79) · [跟随层](../src/harness/acp/follow.mjs#L40) · [回退开关](../src/harness/launch-resolver.mjs#L27) |

用仓库根目录的注册表复核 README 引擎计数。当前为 11 个 ACP、4 个 stream-json，跳过 0 个清单。

```sh
node --input-type=module <<'NODE'
import { createHarnessRegistry, protocolOf } from './src/harness/registry.mjs'
const registry = createHarnessRegistry()
for (const [protocol, entries] of Object.entries(Object.groupBy(registry.list(), protocolOf))) {
  console.log(protocol, entries.length)
}
console.log('skipped', registry.skipped().length)
NODE
```

## 品牌与五张截图

| README 描述 | 核对结果与边界 | 实现或测试 |
| --- | --- | --- |
| 品牌名称、Slogan、标志和配色 | 品牌名 `WishRun`、主 Slogan「念起，即行。」、承接句、痛点副标和三条人群短句取自 i18n 的 `brand.*` 键，页面标题由品牌名和主 Slogan 拼出。彩色 SVG 有固定浅底，单色 SVG 继承文字色，界面星球图标使用主题变量。米白、叶绿、字体和圆角是品牌设计参考，实际默认主题为月青。 | [品牌名](../frontend/src/lib/i18n/zh.js#L469) · [主 Slogan](../frontend/src/lib/i18n/zh.js#L474) · [品牌文案测试](../test/k57-brand-ia.test.mjs#L67) · [彩色标志](../web/logo.svg) · [单色标志](../web/logo-mono.svg) · [主题图标](../frontend/src/components/BrandIllustrations.jsx#L75) · [默认配色](../frontend/src/lib/theme.js#L6) · [月青明色](../frontend/src/styles/tokens.css#L658) · [月青暗色](../frontend/src/styles/tokens.css#L707) |
| 隔离渲染与虚构数据 | 临时内核、独立浏览器配置、回环端口。核对数据库路径后，通过 RPC 配置 3 个 Agent、1 个项目、2 个话题和 6 张卡。临时库补充阶段、对话和示例审查，没有启动模型。 | [内核和浏览器](../test/helpers/real-render.mjs#L497) · [临时环境](../scripts/readme-shots.mjs#L302) · [数据和边界](../scripts/readme-shots.mjs#L63) |
| board-light、board-dark | 同一话题分别切换两种主题，确认 6 张卡覆盖 4 条泳道。两张图的 SHA-256 必须不同。 | [主题循环与断言](../scripts/readme-shots.mjs#L150) · [静态门禁](../test/readme.test.mjs) |
| card-detail、card-diff | 同一临时 Git 提交，审查为演示文案。实跑门禁，断言两个收藏项相对顺序、空列表和完整恢复。核对 SHA、两个文件、10 行新增测试、概览和差异页。 | [示例仓库和测试](../scripts/readme-shots.mjs#L20) · [差异断言](../scripts/readme-shots.mjs#L127) · [界面断言](../scripts/readme-shots.mjs#L168) |
| composer-model | 备选 #2 为 `sky-pro`，配置含 `low`、`medium`、`high`、`xhigh`。搜索 `sky` 前后检查当前项置顶及 `high` 标签。 | [模型配置](../scripts/readme-shots.mjs#L74) · [真实输入和选择器](../scripts/readme-shots.mjs#L157) |
| 截图生成与发布 | 1440×900、2 倍缩放，Pillow 压缩，每张 2880×1800 且不超过 400000 字节。首次发布重命名，更新时交换前后复核旧目录。意外变更先回滚，发布成功但清理失败时保留旧图 ZIP。 | [浏览器发现](../test/helpers/real-render.mjs#L354) · [尺寸](../scripts/readme-shots.mjs#L150) · [压缩](../scripts/readme-shots.mjs#L178) · [交换与回滚](../scripts/readme-shots.mjs#L248) · [失败场景测试](../test/readme-shots.test.mjs) |
| 脱敏和通用渲染检查 | 截图前检查页面文字。默认脱敏命令只扫描 `evidence/` 文本，不检查像素。通用脚本支持临时启动和双主题输出。 | [页面检查](../scripts/readme-shots.mjs#L142) · [扫描范围](../scripts/redact-evidence.mjs#L26) · [排除图片](../scripts/redact-evidence.mjs#L44) · [通用渲染](../scripts/a3-screenshot.py#L232) |
