---
name: readme-shots
description: 在隔离内核重拍 README 的明暗看板、总管模型菜单和任务验收截图，检查虚构数据、真实差异和脱敏边界。
---

在目标工作树根目录运行 `node scripts/readme-shots.mjs`。使用 Node.js ≥ 22.13、Git、本机 Chromium、中文字体和装有 Pillow 的 Python 3。缺少前端构建依赖时先执行 `npm ci --prefix frontend`。浏览器未被发现时用 `INFINITE_CODE_CHROMIUM` 指定可执行文件。

- 脚本会覆盖 `docs/assets/readme/` 下的五张同名 PNG。它复用 `test/helpers/real-render.mjs` 的互斥锁，使用随机端口和临时目录。若数据库路径断言失败，先核对临时内核的启动情况，不要改接常驻服务。
- 更新样例时通过 RPC 配置项目、话题、Agent 和卡片。仅在临时数据库补充离线展示状态，审查文案明确标为示例。差异用临时 Git 工作树生成，门禁用 `runDeterministicTestGate` 执行，不编写引擎事件、用量或工具日志。
- 界面改版后按当前控件更新选择器。保留真实点击与搜索，确认四条泳道都有卡片、备选模型在搜索前后都置顶、英文档位可读、同一张卡的概览和差异都能打开。
- 检查原图为 2880×1800 且每张不超过 400 KB。逐张查看项目、人名、端点、令牌与本机路径，尤其注意模型菜单下方的已安装或未安装列表。运行 `node scripts/redact-evidence.mjs` 检查文本证据，该脚本不扫描 PNG。
- 核对 README 的相对路径、中文替代文本和「演示数据为虚构」说明。报告截图脚本和测试的退出码，区分界面演示与真实引擎验收。
