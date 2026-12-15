# 参与贡献

## 环境要求

- Node **≥ 22.13.0**（`node:sqlite` 免 flag 的起点）。仓库根的 `.nvmrc` 写的是 `22`，`nvm use` 即可。
- 后端零 npm 运行依赖：根仓库不需要 `npm install`。前端构建依赖隔离在 `frontend/`，克隆后执行一次 `npm ci --prefix frontend`。
- `web/dist/` 是构建产物，**不入库**（`.gitignore`）。首次启动自动构建；改前端源码后重启即自动重建（也可手动 `npm run build:web`）。
- macOS 是主力开发平台，`launchd` 常驻指南仅适用于 macOS。CI 仅在 Linux（`ubuntu-latest`）上运行。
- **Windows 支持不完善（best-effort）。** WishRun 保留现有兼容代码，CI 不再验证 Windows。
- Windows 安装前端依赖后可在 PowerShell 运行 `npm run init`，再运行 `node main.mjs` 或 `npm start`。项目没有内置的 Windows 常驻服务指南。`scripts/*.sh` 需要 Git Bash 或 WSL。
- 选择本身支持 Windows 的引擎 CLI。标准 npm Node 入口直接传递参数。普通 `.cmd`、`.bat` 遇到复杂引号、换行或命令控制符会拒绝启动，此时请使用原生 `.exe` 或 Node.js 入口。
- macOS 上没有 `/usr/bin/sh`，脚本和 hook 里写 `/bin/sh` 或 `bash`。

## 本地运行

```bash
npm run init                                # 幂等初始化工作台目录（~/.infinite-code/{data,logs,workspace}）
npm run doctor                              # 纯只读环境自检
node main.mjs                               # 起独立工作台，默认 127.0.0.1:47100
node main.mjs --no-engine --rpc get-diagnostics  # 单次 RPC，打印 JSON 后退出
npm test                                    # 全量自动化测试（pretest 先按需构建 web/dist）
bash scripts/evidence.sh                    # 一键取证（默认写入独立临时目录，不触碰 ~/.infinite-code/data）
```

> `scripts/evidence.sh` 默认通过 `mktemp -d` 创建临时隔离目录取证；如通过 `EVIDENCE_OUT_DIR` 或 `INFINITE_CODE_HOME` 显式指定目录且其 `data/` 中已存在 `infinite-code.sqlite` 或 `kernel.sqlite`，脚本会拒绝清空并以退出码 `2` 退出，仅在显式设置 `EVIDENCE_WIPE=1` 时才允许重置。

## 提交前自检

1. `npm test` 必须全绿（0 fail）。跑测试用 `npm test`：它的 `pretest` 会先确保 `web/dist/` 存在且不落后于源码；直接 `node --test` 不会建产物，读产物的用例会因文件不存在而报错（故意不做「缺失就跳过」）。
2. 改了 `.mjs` 入口的，跑一次 `node --check main.mjs`。
3. 改了 `src/` 错误码的，确保 `node --test test/errors-registry.test.mjs` 通过且同步更新 `src/shared/errors.mjs` 与 `docs/errors.md`。
4. 改了 `frontend/` 的，`web/dist/` 不用提交（也提交不进去）；用 `python3 scripts/a3-screenshot.py --spawn` 做真渲染验收，并按下面的配方核对构建确定性。
5. 改了 `evidence/` 或录制夹具的，运行 `node scripts/redact-evidence.mjs`（夹具用 `--dir test/fixtures/recorded`）确认 `unredacted: 0`。`evidence/` 只在开发仓里有，公开仓没有这个目录，跳过默认目录这一步。
6. `git status` 里只出现这次改动应有的文件。

向 `main` 推送提交或发起 PR 时，CI（`.github/workflows/ci.yml`）仅在 `ubuntu-latest` 上运行。测试矩阵覆盖 Node 22.13 和最新 22.x，每组依次运行 `node --check main.mjs`、`npm ci --prefix frontend`、`node frontend/build.mjs` 与 `npm test`。另有独立的 Docker 构建与冒烟测试。

### 产物一致性校验（构建确定性）

旧配方「与已提交的 `web/dist/` 逐字节比对」已作废（没有已提交产物了）。现在核的是**同一份源码两次构建结果一致**：在仓库根执行

```bash
S=$(mktemp -d); git archive HEAD | tar -x -C $S
npm ci --prefix $S/frontend
node $S/frontend/build.mjs
for f in app.js app.css index.html; do cmp -s "$S/web/dist/$f" "web/dist/$f" || echo "$f DIFF"; done
```

前提是工作树的 `web/dist/` 是从 `HEAD` 的源码构建的（`npm test` 或重启内核后即是）。没有任何 `DIFF` 输出才算通过。

## 红线

1. **后端零第三方运行依赖。** 根 `package.json` 禁止添加 `dependencies`；`src/**/*.mjs` 仅使用 Node 内置模块。
2. **不指向外部生产目录。** `~/.hermes-web-ui/plugins/**` 只读；工作台对这类 `--data-dir` 会以退出码 2 拒绝启动，不要绕过这条护栏。
3. **不伪造证据。** `evidence/` 里的事件、usage、ACP 报文、MCP 日志都必须由真实进程写出。跑不了的就写明「未运行」，不要手写或合成输出。

另外三条运行期语义是核心引擎的结构前提，改动前先充分讨论：调用句柄 120 秒过期、终态只发一次与每会话队列串行。

## Pull Request

- 从 `main` 拉分支，一个 PR 只做一件事。
- PR 描述写清楚：改了什么、怎么验证的（命令 + 输出）、有哪些没验证。
