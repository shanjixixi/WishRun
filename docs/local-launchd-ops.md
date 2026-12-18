# 本机 macOS LaunchAgent 运维与停机逃生口

本文记录 WishRun 内核（仓库 `infinite-code`）在 macOS 上通过用户级 `launchd` LaunchAgent 常驻运行的默认配置、常用控制命令、显式停机逃生口、日志与 FD 上限，以及只读自检方法。

> 所有 `launchctl` 命令均面向当前登录用户的 GUI 域 `gui/$(id -u)`；macOS 无 `/usr/bin/sh`，配套脚本请统一使用 `/bin/sh`。

## 1. 服务配置概览

| 项目 | 值 | 说明 |
| --- | --- | --- |
| Label | `ai.infinite-code.kernel` | 服务目标为 `gui/$(id -u)/ai.infinite-code.kernel` |
| plist 路径 | `~/Library/LaunchAgents/ai.infinite-code.kernel.plist` | plist XML 内 `launchd` 不展开 `~` 与环境变量，须填写绝对路径 |
| 工作目录 | `~/projects/infinite-code` | 对应 `WorkingDirectory`，入口为 `main.mjs` |
| 运行目录 | `~/.infinite-code` | `INFINITE_CODE_HOME`；数据目录 `INFINITE_CODE_DATA_DIR=~/.infinite-code/data` |
| HTTP 监听 | `127.0.0.1:47100` | `--host 127.0.0.1 --port 47100`（`INFINITE_CODE_HOST` / `INFINITE_CODE_PORT`），默认仅本机回环 |
| MCP 桥监听 | `127.0.0.1:47101` | `--mcp-port 47101`（`INFINITE_CODE_MCP_PORT`），内核约束恒定仅绑本机回环 |
| 启动与保活 | `RunAtLoad=true`、`KeepAlive.PathState`、`ThrottleInterval=2` | 两次拉起最小间隔 2 秒 |
| 标准输出日志 | `~/.infinite-code/logs/kernel.out.log` | `StandardOutPath` |
| 标准错误日志 | `~/.infinite-code/logs/kernel.err.log` | `StandardErrorPath` |
| FD 上限 | `SoftResourceLimits=16384` / `HardResourceLimits=65536` | 对应 `NumberOfFiles` |

注意事项：
- **回环安全边界**：默认仅监听本机回环 `127.0.0.1:47100`（HTTP 工作台/API）与 `127.0.0.1:47101`（Streamable HTTP MCP 桥）。MCP 桥始终只绑回环地址；开放局域网（修改 `--host` 并配置允许的 Host/Origin）或调整端口属于部署边界变更，需先明确确认。
- **内嵌完整 `PATH`**：`launchd` 不加载交互式 shell 配置文件，`EnvironmentVariables.PATH` 必须显式包含 `node`（`>=22.13.0`）、`git` 及已启用 ACP 引擎 CLI（如 `hermes`）所在目录（例如 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin`、系统默认路径及 `~/.hermes/bin`）。
- **前端产物在进程内构建**：LaunchAgent 直接跑 `main.mjs`，`web/dist/` 的新鲜度检查与按需构建发生在内核进程内、HTTP 监听之前（`scripts/ensure-web-dist.mjs`，用当前 `node` 执行 `frontend/build.mjs`），不需要改 plist。前提是仓库里装过 `npm ci --prefix frontend`；构建失败时进程以退出码 `1` 退出，原因与修复命令写在 `kernel.err.log`，`KeepAlive` 会按 `ThrottleInterval` 反复拉起，修好后自动恢复。
- **单实例锁（G22）**：启动时会通过 `O_EXCL` 独占 `~/.infinite-code/data/kernel.lock`。异常退出残留的陈旧锁会在下次启动时自动回收；若已有存活实例持锁，第二个进程将以退出码 `2`（`KERNEL_DATADIR_LOCKED`）拒绝启动。

## 2. 常用启停与状态命令

```bash
# 首次注册并加载服务
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/ai.infinite-code.kernel.plist"

# 强制重启已加载的服务（先终止旧进程再按当前已加载定义拉起）
launchctl kickstart -k "gui/$(id -u)/ai.infinite-code.kernel"

# 停止并从当前登录会话的 launchd 卸载服务（不禁用下次登录自动加载）
launchctl bootout "gui/$(id -u)/ai.infinite-code.kernel"

# 查看服务运行状态、PID、路径、KeepAlive 条件与资源上限
launchctl print "gui/$(id -u)/ai.infinite-code.kernel"
```

运维提示：
- **修改 plist 后必须重载**：仅执行 `kickstart -k` 不会重新读取磁盘上已改动的 plist（例如 `NumberOfFiles`、`PATH` 或端口参数）；请先执行 `bootout`，再执行 `bootstrap`。
- **勿用裸 `kill` 停机**：未启用停机逃生口时，直接杀死进程会被 `KeepAlive` 在 `ThrottleInterval`（2 秒）后自动重新拉起。
- **变更切换前先卸载**：重构 SQLite schema、修改入口接线或执行人工维护前，先运行 `launchctl bootout` 停止常驻实例，确认端口与 `kernel.lock` 释放后再操作。

### 2.1 重启时避免截断在飞回复

在 WishRun 自身的部署任务卡或运行中的会话内触发常驻内核重启时，直接执行 `launchctl kickstart -k` 或延迟过短会在流式回复尚未结束时关闭内核，导致回复被截断、任务进入失败状态并依赖自动续跑兜底。建议统一按以下口径操作：

1. **先落盘交付报告，再安排延迟重启**：先在任务卡完成交付报告与变更核验落盘，再调度重启，避免在重启倒计时内持续输出长正文。
2. **延迟窗口默认/建议 45 秒（不低于 35 秒），最终回复尽量简短**：为当前回合预留足够时间完成流式输出与终态写库；调度完成后只输出简短收尾说明。
3. **恢复后只核验、不二次重启**：内核拉起或任务续跑恢复后，仅执行只读健康核验（PID、版本、端口监听、日志与 SQLite 完整性），不要再次触发 `kickstart -k` 或重复调度重启。
4. **推荐使用内置延迟重启脚本**：仓库提供 `scripts/kernel-restart-delayed.mjs`（默认 `45` 秒、硬下限 `30` 秒、以 `detached` + `stdio: ignore` + `unref` 非阻塞返回，仅传入最小系统环境变量而不透传凭据；`--dry-run` 可在非 macOS 环境校验参数与命令）：

```bash
# 仅校验参数并打印调度时间与命令，不启动后台进程（跨平台可运行）
node scripts/kernel-restart-delayed.mjs --delay 45 --dry-run

# 在 macOS 上后台分离调度 45 秒后重启（立即返回）
node scripts/kernel-restart-delayed.mjs --delay 45
```

## 3. 显式停机逃生口（`autostart.disabled`）

plist 通过 `KeepAlive.PathState` 绑定逃生口文件 `~/.infinite-code/autostart.disabled`（XML 中使用展开后的绝对路径）：

```xml
<key>KeepAlive</key>
<dict>
  <key>PathState</key>
  <dict>
    <key>/Users/YOUR_USER/.infinite-code/autostart.disabled</key>
    <false/>
  </dict>
</dict>
```

语义：仅当 `~/.infinite-code/autostart.disabled` **不存在**（`false`）时，`launchd` 才维持进程常驻并在退出后自动重启；一旦创建该文件，保活条件即失效。

### 暂停保活并停机（保留 plist 注册）

```bash
# 1. 创建逃生口标记，阻止 launchd 自动拉起
touch "$HOME/.infinite-code/autostart.disabled"

# 2. 创建标记不会停止当前进程，须手动发送 SIGTERM 使其优雅退出
launchctl kill SIGTERM "gui/$(id -u)/ai.infinite-code.kernel"

# 3. 确认监听端口已释放且服务未被拉起
lsof -nP -iTCP:47100 -iTCP:47101 -sTCP:LISTEN
```

> 说明：由于 plist 同时设置了 `RunAtLoad=true`，重新登录或重新执行 `launchctl bootstrap` 时仍会触发一次加载启动（退出后不会再被 `KeepAlive` 复活）；单独执行 `launchctl bootout` 也只会从当前登录会话卸掉服务，只要 plist 仍在 `~/Library/LaunchAgents/`，下次登录时 GUI 域会自动重新加载。若需要长期彻底停用且跨重启禁止拉起，请先执行 `launchctl disable "gui/$(id -u)/ai.infinite-code.kernel"`（禁用状态跨重启保持），再执行 `launchctl bootout "gui/$(id -u)/ai.infinite-code.kernel"`；或者将 plist 移出 `~/Library/LaunchAgents/`。

### 恢复常驻运行

```bash
# 移除逃生口标记；PathState 重新满足后 launchd 会自动拉起服务
rm -f "$HOME/.infinite-code/autostart.disabled"

# 如需立即触发或确认拉起
launchctl kickstart -k "gui/$(id -u)/ai.infinite-code.kernel"
```

> 若停机期间曾执行过 `disable`，恢复时须先执行 `launchctl enable "gui/$(id -u)/ai.infinite-code.kernel"` 再 `bootstrap`；若仅执行过 `bootout`，移除标记文件后请改用第 2 节的 `launchctl bootstrap` 重新加载（若曾移出 plist，请先移回 `~/Library/LaunchAgents/`）。

## 4. 日志、FD 上限与只读自检

### 4.1 日志路径

- 标准输出：`~/.infinite-code/logs/kernel.out.log`
- 标准错误：`~/.infinite-code/logs/kernel.err.log`

```bash
tail -n 100 -f "$HOME/.infinite-code/logs/kernel.out.log" "$HOME/.infinite-code/logs/kernel.err.log"
```

同目录 `~/.infinite-code/logs/` 下还会记录 ACP 帧日志（如 `acp-frames.jsonl`）；排查导出或共享日志前注意避免泄露会话令牌与环境凭据。

### 4.2 文件描述符（FD）上限

macOS `launchd` 默认的 `maxfiles` soft 上限仅为 `256`，多会话并发与子进程拉起时容易触发 `EMFILE` / `Errno 24`。仅调高 `HardResourceLimits` **不会**自动抬高进程的 soft 上限，plist 中需同时配置：

```xml
<key>SoftResourceLimits</key>
<dict>
  <key>NumberOfFiles</key>
  <integer>16384</integer>
</dict>
<key>HardResourceLimits</key>
<dict>
  <key>NumberOfFiles</key>
  <integer>65536</integer>
</dict>
```

核对运行中服务的生效值：

```bash
launchctl print "gui/$(id -u)/ai.infinite-code.kernel" | grep maxfiles
# 期望输出：
#   maxfiles (soft) => 16384
#   maxfiles (hard) => 65536
```

### 4.3 运行与数据自检

1. **环境与前端产物自检**（纯只读，在仓库根目录执行，不会争抢 `kernel.lock`）：

   ```bash
   cd "$HOME/projects/infinite-code"
   npm run doctor
   # 如需机器可读 JSON 输出：
   node main.mjs --doctor --json
   ```

   核查项包括 Node.js 版本（`>=22.13.0`）、`web/dist/` 构建产物（缺失 fail、落后于源码 warn）、数据目录护栏，以及已注册 Harness 清单与 CLI 可用性。

2. **SQLite 完整性只读自检**（覆盖业务编排库 `infinite-code.sqlite` 与会话运行库 `kernel.sqlite`）：

   ```bash
   sqlite3 -readonly "$HOME/.infinite-code/data/infinite-code.sqlite" "PRAGMA integrity_check;"
   sqlite3 -readonly "$HOME/.infinite-code/data/kernel.sqlite" "PRAGMA integrity_check;"
   ```

   两库均输出 `ok` 表示 B-tree 与索引完整性正常。两库运行在 WAL 模式下（伴随 `-wal` / `-shm` 文件），日常备份或迁移前应先 `bootout` 停服，避免拷贝到撕裂快照。

3. **端口监听与 HTTP 探活**：

   ```bash
   lsof -nP -iTCP:47100 -iTCP:47101 -sTCP:LISTEN
   curl -sf http://127.0.0.1:47100/api/system/info
   ```

   期望 47100 与 47101 均仅绑定 `127.0.0.1`，且 `/api/system/info` 返回包含 `"ok":true` 的 JSON。

## 5. 核心库存储布局与持久性档位（#187）：升级、备份与回滚

### 5.1 改了什么

- **运行日志独立成表**：卡片 `buildChat` 里 `role: "run"` 的运行日志行存进 `todo_run_log` 表（一行一条，按卡内追加顺序编号），`todos.build_chat_json` 只留对话行。读出来的 `buildChat`（内容、顺序、对话 24 条 / 运行日志 240 条两类上限）与之前相同；运行日志冲刷只往新表追加，不再重写整张卡片行，卡片的 `updated_at` 也不再因冲刷而变化。
- **持久性档位**：核心库连接使用 `PRAGMA synchronous = NORMAL`（`src/core/db.mjs` 的 `CORE_DB_SYNCHRONOUS`，用户已拍板）。WAL 模式下，进程崩溃或被杀不丢已提交的数据，库文件不会损坏；整机断电或操作系统崩溃时，最后几次尚未落盘的提交可能丢失，库回到稍早的一致状态（每个事务要么全有要么全无）。

### 5.2 升级：启动时自动迁移

带 #187 的版本每次打开核心库都会检查是否还有卡片行里留着运行日志行，有就在**一个事务**里搬进 `todo_run_log`：

- 只改存放位置，不裁剪内容、不改 `updated_at`；搬完后检查用的部分索引为空，之后每次启动的检查不读任何卡片行。
- 可重复执行：已搬的卡不会再搬；新库、空库无事可做。
- 失败不动旧数据：事务整体回滚，内核照常启动，日志里出现 `[core] run-log rows not moved to todo_run_log, retried at the next start`，下次启动重试。期间未搬的卡读写照常，对它的第一次追加写入会顺带把这张卡搬完。
- 成功时日志里有一行 `[core] run-log rows moved to todo_run_log`，带卡数、行数与耗时。
- 耗时（`.agents/tools/core-bench` 在合成库上实测，Apple Silicon 本机）：710 张卡、每卡约 35 KB 对话（共约 1.4 万条运行日志行）约 0.4 秒；710 张卡全部顶到 240 条上限（17 万行）约 1.2 秒。迁移期间内核尚未开始服务。

### 5.3 备份

迁移本身不自动备份，沿用部署前的人工快照（先停服，避免拷到撕裂的 WAL）：

```bash
launchctl bootout "gui/$(id -u)/ai.infinite-code.kernel"
mkdir -p "$HOME/.infinite-code/backups"
sqlite3 "$HOME/.infinite-code/data/infinite-code.sqlite" \
  ".backup '$HOME/.infinite-code/backups/infinite-code-pre187-$(date +%Y%m%d-%H%M%S).sqlite'"
```

### 5.4 回滚

**回到 #187 之前的版本**有两条路，都要先停服：

1. **保留升级后的数据（推荐）**：把运行日志行并回卡片行，再启动旧版本。

   ```bash
   node scripts/run-log-restore.mjs            # 预览：只读，报告有多少张卡、多少行
   node scripts/run-log-restore.mjs --apply    # 并回；内核仍在运行时会拒绝执行
   ```

   并回在一个事务里完成，只改存放位置（`buildChat` 读出不变、`updated_at` 不变）；留下的空表和索引旧版本不会用到，可以不管。之后再次升级到带 #187 的版本，启动时会重新迁移，结果相同。

2. **恢复 5.3 的快照**：用快照文件替换 `infinite-code.sqlite`（同时删掉旁边的 `-wal`、`-shm`）。快照之后产生的数据会丢失。

如果没有并回就直接启动了旧版本：数据不丢，但旧版本看不到表里的运行日志（卡片详情的运行日志区为空，对话行都在），它新写的运行日志行序号会从 1 重新开始。此时停服后执行一次 `--apply`，或者直接升回带 #187 的版本（启动时会把旧版本新写的行接在原有行之后）。

**只把持久性档位改回 FULL**：把 `CORE_DB_SYNCHRONOUS` 改为 `'FULL'` 后重启即可。该设置按连接生效、不写进库文件，不涉及任何数据变更。
