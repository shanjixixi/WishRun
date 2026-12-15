# WishRun

简体中文 | [English](README.en.md)

**念起，即行。**<br>
<sub>Wish it. Run it.</sub>

WishRun 在本机组建**一个人的 AI 工程团队**，让多个 Agent 拆解需求、分工编码、运行测试并独立审查，由你验收交付。从想法到项目，一个 WishRun 就可以完成。

`零第三方后端依赖`　`Harness 无关`　`repo 模式隔离 worktree`　`跨引擎独立审查`

![明色工作台，左侧是星图收藏话题，右侧六张任务卡分布在四条泳道](docs/assets/readme/board-light.png)

<sub>演示数据为虚构。左侧与总管讨论需求，右侧跟踪从待开始到已完成的任务。</sub>

[快速开始](#快速开始) · [功能全景](#功能全景) · [任务验收](#任务验收) · [品牌与视觉](#品牌与视觉) · [文档索引](#文档索引)

## 它是什么 / 不是什么

WishRun 是**本机单用户、多 Agent 自主编码工作台**。你在话题里提出目标、补充约束、查看进度，总管负责拆卡和派工。遇到需要判断的取舍，任务可以停下来等你答复。添加项目时，先选定工作方式。

- **Git 仓库（`repo`）模式**下，主程在每张代码卡的独立工作树里实现功能，审查官可对指定提交给出结论。
- **文件夹（`workspace`）模式**下，Agent 直接在指定目录工作，即使目录含有 `.git` 也不建工作树。代码卡以文件变更清单验收，不提供工作树隔离与 Git 合入回滚保障。

适合这样的人：

- **AI 创业者**：想做什么直接许愿，不用懂技术黑话，总管先追问补齐边界，再自动跑出完整项目。
- **个人开发者**：许下需求卡片，DeepSeek、Qoder、Claude、Codex 后台并行干活，醒来直接验收。
- **专业维护者**：许愿不等于盲跑——隔离分支、确定性测试门禁、绑定提交 SHA 独立审查，跑得快也守得住主干。

以图中的星空图鉴为例，「记住上次浏览的星区」可以和手势调研同时推进。「为收藏列表添加空状态」依赖收藏筛选，先等上游卡完成。打开筛选卡就能核对哪些文件变了、测试是否通过、审查针对哪次提交。

工作台不是 SaaS，不提供云端多人协作，也不内置模型订阅。编排、会话记录和任务库在本机，实际推理由你配置并登录的外部引擎提供。使用远程模型时，请按引擎和供应商的数据策略选择可以交给它的代码。

## 功能全景

| 功能 | 用法 | 界面或实现 |
| --- | --- | --- |
| 四泳道看板 | 在「待开始、执行中、待处理、已完成」之间跟踪卡片。跨列有飞行动效，减少动态效果时淡入。鼠标悬停「看板」标签或在手机上点按可查看概要。 | [明色看板](docs/assets/readme/board-light.png) |
| 任务卡 | 新建卡片可选代码 `code`、调研问答 `question`、内容 `content`、部署 `deploy`。内核还兼容调研 `research` 和运维 `ops`。 | [新建卡片](frontend/src/components/CreateTodoModal.jsx) · [类型定义](src/core/text-deliverable.mjs) |
| 依赖与并发 | 用 RPC 的 `dependsOn` 或 MCP 的 `depends_on` 指定前置卡，前置卡完成且有空闲名额时才派发构建。 | [编排器](src/core/orchestrator.mjs) |
| 隔离 Git worktree | `repo` 模式的代码卡各有分支和工作目录，可逐文件检查变更。 | [差异页](docs/assets/readme/card-diff.png) |
| 确定性测试门禁 | 代码卡在独立工作树或指定文件夹执行项目配置的测试命令，记录退出码、耗时和输出摘要。 | [门禁执行器](src/core/gate-runner.mjs) |
| 跨引擎独立审查 | 可为审查官选择与主程不同的引擎。`repo` 代码卡的审查结论绑定提交，常规合入时会核对 HEAD 和未提交改动。 | [卡片概览](docs/assets/readme/card-detail.png) |
| 自动合入 | `repo` 项目可开启审查通过后自动合入，同一仓库的自动合入串行执行。受人工放行约束的部署仍需确认。 | [合入逻辑](src/core/orchestrator.mjs) |
| 多引擎 | 通过 Harness 清单接入 ACP 和 stream-json 两族命令行引擎，按会话选择适配器。 | [引擎清单](harnesses/README.md) |
| Agent 团队与模型 | 为总管、主程和审查官配置首选及备用模型，推理档位随各模型上报的能力调整。 | [模型选择器](docs/assets/readme/composer-model.png) |
| 话题与总管 | 每个话题保留对话、简报和关联任务，开启 AUTO 后，卡片进展可唤醒总管继续处理。 | [总管工作区](frontend/src/components/WorkbenchView.jsx) |
| 共享知识库 | 启用记忆后，新会话按预算载入全局、当前项目和当前 Agent 的生效记忆，可查阅原文并合并重复条目。 | [知识库](frontend/src/components/DocsMemoriesView.jsx) · [记忆首页](src/core/memory-home.mjs) |
| 外部通知 | 在「设置 → 通知」启用飞书自定义机器人或 Server酱（填 SendKey，推送到微信），两个通道共用事件开关，可选待决策、构建失败、门禁失败、合入失败、已合入或部署待放行事件。 | [通知与去重](docs/ARCHITECTURE.md#外部通知) · [Server酱 通道](docs/notifications-serverchan.md) |
| 定时调度 | 在「定时调度」按北京时间设置一次性、每小时、每天或每周触发。可启动任务卡或向话题发送唤醒消息，话题关闭 AUTO 时只记录消息。 | [调度表单](frontend/src/components/SchedulesView.jsx) · [调度引擎](src/core/schedule-engine.mjs) |
| 额度监控与诊断 | 自动检测本机可添加的额度源，支持单独刷新用量。在「额度与用量 → 额度暂停闸门 → 暂停历史」查看暂停派发原因，在「设置 → 高级与诊断」检查运行环境。 | [额度与用量](frontend/src/components/QuotaView.jsx) · [高级与诊断](frontend/src/components/SettingsView.jsx) |
| 可选登录与安全边界 | 默认仅监听本机，可启用单用户登录，MCP 桥始终留在回环地址。 | [安全策略](SECURITY.md) |

## 任务验收

在 **Git 仓库（`repo`）模式**下，打开代码卡的「概览与门禁」。独立审查结论旁的 SHA 标识审查针对的提交。若工作树有未提交的改动，或 HEAD 已变化，常规合入时不能沿用原来的通过结论。

核对门禁时，请同时看摘要、输出和退出码。两种模式都能运行项目测试。未配置测试命令时，摘要显示 `Skipped`，即使显示 `exit=0` 也表示跳过。文件夹模式请按文件变更清单验收。

![星图收藏任务详情，展示执行主程、审查官、绑定提交的审查结论和测试门禁](docs/assets/readme/card-detail.png)

<sub>演示数据为虚构。审查结论为示例，门禁输出来自临时仓库里实际执行的测试。</sub>

切到「差异」，可对照同一张卡的实现与测试。这里新增了收藏筛选，并检查空列表、只看收藏和恢复全部三种情况。

![同一张任务卡的差异页，展开筛选函数与对应的测试文件](docs/assets/readme/card-diff.png)

<sub>演示数据为虚构。两份文件的差异由临时 Git 工作树生成。</sub>

## 在话题中切换模型

点击总管输入框里的模型名，可搜索模型或按供应商筛选。若结果包含当前模型，它和所属引擎组会置顶，Agent 的备用配置顺序不变。切换对下一轮生效，不打断正在运行的会话。推理档位沿用上游的英文值，未上报档位时可选 `default`。

![总管会话中的模型选择器，当前备用模型 sky-pro 置顶，推理档位显示 high、medium、low 和 xhigh](docs/assets/readme/composer-model.png)

<sub>演示数据为虚构。搜索 sky 后，标为「备选 #2」的当前模型仍排在首位。</sub>

## 快速开始

准备 **Node.js ≥ 22.13**、npm 和 Git。后端仅使用 Node.js 内置模块与 Git CLI。前端依赖单独安装在 `frontend/`，根目录无需 `npm install`。

macOS 是主力开发平台，`launchd` 常驻指南仅适用于 macOS。CI 仅在 Linux（`ubuntu-latest`）上运行。

**Windows 支持不完善（best-effort）。** WishRun 保留现有兼容代码，CI 不再验证 Windows。

在 Windows 上安装前端依赖后，可在 PowerShell 中运行 `npm run init`，再用 `node main.mjs` 或 `npm start` 启动。引擎 CLI 本身须支持 Windows。`scripts/*.sh` 和下方 Bash 临时目录示例需用 Git Bash 或 WSL，项目未提供 Windows 常驻服务指南。

```bash
npm ci --prefix frontend
npm run init
npm start
```

浏览器打开 `http://127.0.0.1:47100`。启动时会按需构建 `web/dist/`。

只想体验界面时，安装前端依赖后直接用临时目录启动，避免改动已有任务和话题。

```bash
demo_home=$(mktemp -d) && INFINITE_CODE_HOME="$demo_home" node main.mjs --no-engine --data-dir "$demo_home/data"
```

### Docker 部署

已安装 Docker 和 Compose 时，在仓库根目录运行以下命令即可构建并启动 WishRun。

```bash
docker compose up -d --build
docker compose logs -f wishrun
```

打开 `http://127.0.0.1:47100`。默认仅向宿主机本地发布工作台，命名卷挂载到 `/data`。镜像不含引擎 CLI，登录保护默认关闭。详见 [Docker 部署指南](docs/docker.md)，包括 `--no-engine` 临时演示、引擎与凭据配置、升级和备份。

### 跑通第一张代码卡

1. 按[引擎说明](harnesses/README.md)安装并登录所选 CLI。在「Agent 团队」为总管、主程和审查官选择引擎及模型。默认引擎为 `hermes-acp`。
2. 首次体验建议使用临时 Git 仓库。在侧栏选择「新建 → 新建项目 → 本地仓库」，确认默认主分支、专属主程、审查官和项目测试命令。新建时留空可能自动检测出测试命令。
3. 选择「新建 → 新建话题」，给总管一项小改动和可检查的验收条件。需要亲自验收时，请明确要求总管「审查通过后先等我确认，再合入」。

项目默认关闭内核的「审查通过后自动合入」。**关闭这个开关不等于强制人工审批。** 新话题默认开启 AUTO，总管仍可在审查通过后调用 `merge_build` 合入。

### 初始化与诊断

`npm run init` 可重复执行，默认创建 `~/.infinite-code/{data,logs,workspace}`。`npm run doctor` 只读检查环境，首次启动前如需自检，可先用 `npm run build:web` 生成前端产物。

**`--no-engine` 和 `--rpc` 仍会执行启动恢复。** 即使只调用 `get-diagnostics`，内核也可能把上次中断的任务标为失败、重置话题运行状态或补回排队记录。单次 RPC 也会占用数据目录锁，请先停止使用同一目录的服务。

```bash
node main.mjs --init --json
node main.mjs --doctor --json
node main.mjs --no-engine --rpc get-diagnostics
```

## 核心架构

一个 Node.js 进程托管工作台、任务编排和会话。外部引擎通过适配器接收任务，再通过每会话独立的 MCP 身份调用内核工具。

```text
浏览器      frontend/ → web/dist/     React 19 + esbuild
   ↕ HTTP / SSE
服务        src/server.mjs            静态资源、RPC、会话流和文件浏览
   ↕
编排        src/core/                 SQLite 状态机、队列、worktree、门禁、审查与合入
   ↕                                 infinite-code.sqlite 保存项目、话题和任务
会话        src/session-runtime.mjs   kernel.sqlite 保存会话与运行历史
   ↕        src/mcp-bridge.mjs        回环 HTTP MCP 桥，按会话验证工具调用身份
适配        src/harness/registry.mjs  加载 harnesses/*/harness.json
   ↕        src/harness/{acp,stream-json}/adapter.mjs
外部进程    编码引擎 CLI              11 个 ACP + 4 个 stream-json
```

注册表中的 15 份清单代表可接入的引擎，实际可用性取决于本机安装和登录状态。参见[多引擎验收](docs/engine-audit.md)。

同一会话的请求串行，每次运行只发一次终态。工具调用句柄的预算为 **120 秒**。项目测试门禁单独计时，默认 300 秒，项目可设为 30–3600 秒或用 0 继承。详见[运行期不变量](docs/ARCHITECTURE.md#关键运行期不变量)。

## 品牌与视觉

**念起，即行。**（Wish it. Run it.）

许愿式入口，30 年大厂工程交付——不会提需求？AI 总管帮你把天马行空的愿望聊透、拆清、做成能上线的代码。WishRun 为单个开发者提供一支「AI 工程团队」。在 **Git 仓库（`repo`）模式**下，代码卡按任务隔离，你能核验测试输出和审查所针对的提交，合入后也可自行用 Git 回滚。

[星环标志](web/logo.svg) 自带浅色底板，浅色背景直接使用，深色背景保留底板和外缘以凸显轮廓。需要跟随文字变色时可内联[单色版](web/logo-mono.svg)，由 `currentColor` 控制颜色。工作台内的[星球图标](frontend/src/components/BrandIllustrations.jsx)会随主题配色。

| 品牌设计参考 | 用法 |
| --- | --- |
| 米白 `#FCFFE7` × 新叶绿 `#67B970` | 米白留作大面积背景，新叶绿用于按钮、选中态和强调色块。绿色填充上必须配深色字。 |
| 文字 | 正文用墨绿 `#16261A`，次要文字用 `#4E6B55`。避免用新叶绿在米白底上排正文。 |
| 暗色 | 背景 `#10190F`，卡片表面 `#17231A`，文字 `#F3F8E0`。中性色保留暖调或绿调，禁用纯白和纯黑。 |
| 排版与空间 | 标题用衬线体，正文用无衬线体。大容器圆角 16px，控件圆角 8–12px，用暖色浅阴影与大面积留白分隔层次。 |

品牌名只有英文 `WishRun`，界面文案统一取自 i18n 的 `brand.*` 键。包名、仓库目录、MCP 服务名、环境变量前缀 `INFINITE_CODE_*` 与数据目录 `~/.infinite-code` 沿用原标识符 `infinite-code`，改名不影响已有数据和脚本。

当前界面默认使用[月青配色](frontend/src/lib/theme.js)。首屏和下图分别展示它的明暗主题，实际颜色以[主题样式](frontend/src/styles/tokens.css)为准。

![暗色看板，星图收藏对话与四泳道任务进度同屏显示](docs/assets/readme/board-dark.png)

<sub>演示数据为虚构。暗色与首屏明色使用同一组任务。</sub>

## 命令行参数与环境变量

| 参数或环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `INFINITE_CODE_HOME` | `~/.infinite-code` | 数据、日志与工作区的根目录 |
| `--host` / `INFINITE_CODE_HOST` | `127.0.0.1` | HTTP 监听地址，显式设置 `0.0.0.0` 会监听所有 IPv4 接口 |
| `--allowed-hosts` / `INFINITE_CODE_ALLOWED_HOSTS` | 空 | 逗号分隔的额外主机名，与设置页的 Host 允许名单合并。通过自定义域名访问时需列入名单，设置页的改动重启后生效 |
| `--port` / `INFINITE_CODE_PORT` | `47100` | HTTP 工作台端口 |
| `--mcp-port` / `INFINITE_CODE_MCP_PORT` | `port + 1` | MCP 桥只监听 `127.0.0.1`。若 HTTP 端口为 0，MCP 默认也用 0，由系统分配端口 |
| `--data-dir` / `INFINITE_CODE_DATA_DIR` | `~/.infinite-code/data` | 两个 SQLite 数据库与工作树的存放目录 |
| `--workspace` / `INFINITE_CODE_WORKSPACE` | `~/.infinite-code/workspace` | 会话默认工作目录 |
| `--harness` / `INFINITE_CODE_HARNESS` | `hermes-acp` | 注册的 Harness ID 或引擎名，见[引擎清单](harnesses/README.md) |
| `--no-build-web` / `INFINITE_CODE_SKIP_WEB_BUILD=1` | 关 | 跳过启动前的自动构建，产物缺失或落后时只警告 |
| `--no-engine` | 关 | 不挂载外部引擎适配器，不监听 MCP 桥。仍会执行[启动恢复](#初始化与诊断)，体验界面建议使用临时数据目录 |
| `--rpc <name> [--input '<json>']` | 无 | 执行[启动恢复](#初始化与诊断)后调用一次工作台 RPC，输出 JSON 后退出，不监听 MCP 桥 |
| `--init [--json]` | 关 | 幂等初始化目录 |
| `--doctor [--json]` | 关 | 只读自检，检查 Node.js、构建产物、数据目录、注册表和 CLI |
| `--set-password [--username <名>] [--enable-auth]` | 关 | 设置密码并使旧会话失效。只从标准输入或 `IC_PASSWORD` 读取密码，在终端中输入两次且不回显，命令行传密码会以退出码 2 拒绝 |
| `--disable-auth` | 关 | 忘记密码时可在本机关闭登录，保留用户名和密码哈希 |
| `--trust-proxy` / `INFINITE_CODE_TRUST_PROXY=1` | 关 | 信任代理的 `X-Forwarded-Proto` 和 `X-Forwarded-For`，仅在可信代理后开启 |

## 开发与测试

```bash
npm ci --prefix frontend
npm run build:web
node --check main.mjs
npm test
node scripts/redact-evidence.mjs
```

`web/dist/` 不入库。内核开始监听前和 `npm test` 的 `pretest` 都会运行[产物检查](scripts/ensure-web-dist.mjs)。当 `index.html`、`app.js`、`app.css` 缺失、为空或比前端源码、构建配置、锁文件、`src/shared/` 更旧时，检查程序使用当前 Node.js 同步构建，失败则退出。单次 CLI 命令不触发构建。

### 复现 README 截图

完成前端依赖安装后，准备本机 Chromium 或 Chrome、中文字体，以及装有 Pillow 的 Python 3。Pillow 只用于 PNG 调色板压缩。若检测不到浏览器，可将 `INFINITE_CODE_CHROMIUM` 设为可执行文件的绝对路径。

```bash
node scripts/readme-shots.mjs
```

[截图脚本](scripts/readme-shots.mjs)使用随机回环端口、全新的浏览器配置、临时 `--data-dir` 和 `--no-engine`。它先检查内核返回的数据库路径，再通过 HTTP RPC 配置 3 个示例 Agent，创建 1 个项目、2 个话题和 6 张任务卡。离线演示所需的卡片阶段、对话和审查示例只写入临时库，未调用模型。Git 差异和测试输出来自临时项目。

脚本在 1440×900、2 倍缩放下操作真实界面，检查页面文本、尺寸和文件大小。5 张 PNG 先写入同一文件系统的临时目录，全部通过后一次替换 [docs/assets/readme/](docs/assets/readme/)。更新已有图库需要 macOS 或 Linux 的文件系统支持目录原子交换。交换前会复核目标目录，交换后若发现旧目录有意外文件会先尝试回滚。若新图已发布但旧图清理失败，脚本会报告完整备份的路径。

时间、提交哈希和字体渲染可能随运行环境变化。脱敏脚本默认只扫描 `evidence/` 中的文本，提交前还需逐张检查图片。

已有的[通用渲染检查](scripts/a3-screenshot.py)使用 Python Playwright，可单独运行 `python3 scripts/a3-screenshot.py --spawn --themes light,dark --out-dir /tmp/ic-ui`。

## 安全边界与已知限制

- **网络与登录**　默认只监听本机，登录默认关闭。首次使用时先设置用户名和密码，再打开「设置 → 安全与数据 → 登录保护 → 要求登录」。同一区域可修改密码、调整会话期限或注销所有会话，保存即生效。登录不能替代网络边界。局域网模式仍校验 Host 和 Origin，仅限可信网络，不要直接暴露到公网。详见[安全策略](SECURITY.md)。
- **会话**　开启登录后，除 `POST /api/login`、`POST /api/logout` 和 `GET /api/auth/state` 外，`/api/*` 都需要有效的签名 Cookie，静态页面仍可公开访问。密码使用 scrypt 加盐哈希保存，同一 IP 和用户名连续失败 5 次锁定 60 秒。详见[登录实现](src/auth.mjs)。登录不会为明文 HTTP 增加传输加密。
- **引擎与工具**　默认 `hermes-acp` 继承当前 Hermes profile（`HERMES_HOME`，默认 `~/.hermes`）的模型配置和全局 `mcp_servers`。内核另为每个会话注入独立的工具令牌，移除会话时吊销。开始任务前应检查引擎现有权限，Git 工作树只隔离代码改动。
- **本机数据**　每个数据目录由 `kernel.lock` 限制为单实例。`--data-dir` 和 `--init` 拒绝写入 `~/.hermes-web-ui/plugins/**`。请保护本机数据库和备份，尤其是启用外部通知后保存的通道凭据。

## 文档索引

| 文档 | 适合查阅的内容 |
| --- | --- |
| [CHANGELOG.md](CHANGELOG.md) | 近期变更与历史版本 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 开发环境、构建、测试与提交要求 |
| [SECURITY.md](SECURITY.md) | 网络边界、凭据处理与私密报告渠道 |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | 运行期不变量、内核模块、工具、知识库与通知 |
| [README 事实核对清单](docs/readme-fact-check.md) | 逐项复核界面入口、适用范围、命令和截图依据 |
| [harnesses/README.md](harnesses/README.md) | 引擎接入方式、登录、能力和超时 |
| [docs/engine-audit.md](docs/engine-audit.md) | 多引擎实测、异常恢复与复测步骤 |
| [docs/errors.md](docs/errors.md) | JSON-RPC 与内部错误码登记表 |
| [docs/docker.md](docs/docker.md) | Docker 部署、数据卷、引擎配置、升级与备份 |
| [docs/local-launchd-ops.md](docs/local-launchd-ops.md) | macOS LaunchAgent 常驻、日志、自检与停机 |

### 历史归档

[docs/archive/](docs/archive/) 收录 2026-12 之前的阶段文档，可能含已废设计。当前运行方式以架构文档和引擎清单为准。

| 文档 | 内容 |
| --- | --- |
| [01-feasibility.md](docs/archive/01-feasibility.md) | 独立运行可行性论证 |
| [02-kernel-minimal.md](docs/archive/02-kernel-minimal.md) | 最小内核与每会话 MCP 注入实测 |
| [03-a4-spec.md](docs/archive/03-a4-spec.md) | 未施工的 A4 阶段规格 |
| [04-mcp-isolation.md](docs/archive/04-mcp-isolation.md) | 已废弃的 Hermes profile 隔离方案 |
| [04-oss-alignment.md](docs/archive/04-oss-alignment.md) | 开源对标、harness.json 字段表（§4.2）与 K6 施工规格 |
| [05-k5-contracts.md](docs/archive/05-k5-contracts.md) | K5 契约测试与修复 |

## 许可证

[Apache-2.0](LICENSE)。历史取证材料的来源与脱敏范围见[安全策略](SECURITY.md)。
