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
