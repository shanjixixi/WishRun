# 用 Docker 部署 WishRun

准备支持 Linux 容器的 Docker 和 Compose v2 或更新版本。在仓库根目录运行下列命令。构建时需要访问 Node 官方镜像、Debian 软件源和前端锁文件指定的 npm 源，宿主机无需安装 Node.js。

## 构建、启动与查看日志

```bash
docker compose up -d --build
docker compose ps
docker compose logs --tail 100 -f wishrun
```

打开 [http://127.0.0.1:47100](http://127.0.0.1:47100)。按 Ctrl+C 退出日志跟踪，服务继续运行。`docker compose stop` 停止服务，`docker compose start` 再次启动。`docker compose down` 会删除容器并保留命名卷，**加上 `-v` 会删除卷内数据**。

[Dockerfile](../Dockerfile) 在构建阶段生成 `web/dist/`。运行镜像 `wishrun:local` 使用 Node.js 22、Git 和系统 CA 证书，以 `node` 用户运行，时区为 `Asia/Shanghai`。健康检查通过容器内的 HTTP 首页判断服务是否可达。模型能否调用还取决于引擎的安装和登录状态。

## 只体验界面

以下命令独立启动一个前台容器。若 Compose 已占用端口，先停止它，或只修改映射中的宿主端口。

```bash
docker build -t wishrun:local .
docker run --rm --init -p 127.0.0.1:47100:47100 wishrun:local --no-engine
```

`--no-engine` 关闭引擎适配器和 MCP 桥，仍会执行启动恢复。这里使用全新的匿名卷，按 Ctrl+C 退出后容器和匿名卷一并删除。不要把已有工作台的数据卷挂到演示容器。

## 数据卷与项目目录

[Compose 配置](../docker-compose.yml) 把命名卷 `wishrun-data` 挂到 `INFINITE_CODE_HOME=/data`。用 `docker volume ls --filter label=com.docker.compose.volume=wishrun-data` 查看卷名，默认带 Compose 项目前缀。升级时保持相同的项目名和卷映射。

| 容器内路径 | 内容 |
| --- | --- |
| `/data/data/` | `infinite-code.sqlite`、`kernel.sqlite`、工作树与运行数据 |
| `/data/logs/` | 按需写入的引擎、MCP 和故障日志。进程输出用 `docker compose logs` 查看 |
| `/data/workspace/` | 会话的默认工作目录 |

如需使用宿主目录，按 Compose 文件中的注释替换卷映射。先创建专用目录，用 `docker compose exec wishrun id` 确认容器用户的 UID/GID，授予该用户读写权限。每个数据目录同时只运行一个实例。

### 为容器准备独立的 Git 克隆

推荐在工作台新建项目时克隆 GitHub 仓库。未指定克隆父目录时，默认克隆到数据卷内的 `/data/data/repos/`。也可以在容器里用 `git clone` 创建专用副本，再通过「本地仓库」选择它。升级时保持容器内路径不变。

**不要直接挂载带有其他活跃工作树的宿主仓库，也不要与宿主共享 Git 元数据。** [内核创建工作树](../src/core/git-engine.mjs#L302)前会执行 `git worktree prune`。容器看不到的宿主工作树可能被判定为失效，导致 Git 清除它们的登记信息，破坏宿主上仍在使用的工作树。

首次提交前，在独立克隆里配置 Git 提交身份。将示例中的仓库路径、姓名和邮箱换成自己的值。项目测试所需的编译器等工具也要装在容器里。

```bash
docker compose exec wishrun git -C /data/data/repos/demo config --local user.name "Example Developer"
docker compose exec wishrun git -C /data/data/repos/demo config --local user.email "dev@example.com"
```

## 接入引擎

基础镜像包含 [Harness 清单](../harnesses/README.md)，默认选择 `hermes-acp`。内核在容器里启动引擎子进程。宿主机已安装的 `hermes`、`codex` 或 `claude` 不会自动进入容器。请在自定义镜像中安装对应的 Linux CLI，或挂载兼容的可执行文件和依赖，确保 `node` 用户能从 `PATH` 运行它。部分 ACP 适配器还会通过 `npx` 下载清单指定的包。

下面以 Codex 为例，从基础镜像派生本地镜像。版本可按需要调整。

```bash
docker build -t wishrun:local .
docker build -t wishrun:codex - <<'EOF'
FROM wishrun:local
USER root
RUN npm install -g @openai/codex@0.138.0
USER node
EOF
```

在 Compose 的 `wishrun` 服务中移除 `build: .`，改用以下镜像、引擎和挂载，保留端口、启动参数等其他设置。先在仓库外创建供该引擎专用的配置目录并设置读写权限。

```yaml
    image: wishrun:codex
    environment:
      INFINITE_CODE_HARNESS: codex-acp
      CODEX_HOME: /config/codex
    volumes:
      - wishrun-data:/data
      - ../wishrun-codex:/config/codex
```

运行 `docker compose up -d --pull never`，用 `docker compose exec wishrun codex --version` 检查安装。按 CLI 支持的方式在容器中登录，或使用已配置的专用目录。在工作台为 Agent 选择对应引擎和模型。

各引擎的默认配置目录包括 Hermes 的 `~/.hermes`、Codex 的 `~/.codex` 和 Claude Code 的 `~/.claude`。可用 `docker compose exec wishrun printenv HOME` 确认容器用户家目录，再挂载到对应位置，或像上例一样用引擎支持的环境变量指定目录。只提供所需的配置与凭据，检查已有配置中的全局工具和权限。不要挂载整个家目录或 Docker 套接字，不要把凭据写入 Dockerfile、镜像、Compose 文件或 Git。

## 访问边界与登录

- 容器内用 `--host 0.0.0.0` 接受端口转发，宿主机仅发布 `127.0.0.1:47100:47100`。同一容器网络中的其他服务仍可能直接访问工作台。保持网络隔离，切勿直接暴露到公网。
- **登录默认关闭。** 在接入可信局域网或反向代理前，运行 `docker compose exec wishrun node main.mjs --set-password --enable-auth`，按提示输入两次密码。启用后未登录访问 `/api/system/info` 会返回 401，静态首页仍可访问。
- 使用自定义域名时，在服务的 `command` 中保留 `--host 0.0.0.0` 并追加 `--allowed-hosts workbench.example.com`，多个主机名用逗号分隔。它会扩展 Host 允许名单。修改后执行 `docker compose up -d`。
- 仅当流量必须经过可信反向代理，且代理正确设置 `X-Forwarded-For` 和 `X-Forwarded-Proto` 时，才追加 `--trust-proxy`。代理应保留外部 Host 并提供 HTTPS。登录本身不加密 HTTP。
- MCP 桥只供容器内的引擎访问，保持在 `127.0.0.1:47101`。**不要发布或反代 47101**。详见[安全策略](../SECURITY.md)。

## 异常退出后提示数据目录被锁定

遇到 `KERNEL_DATADIR_LOCKED` 时，先用 `docker compose logs --tail 100 wishrun` 查看报错。[内核](../src/lock.mjs)通常能回收失效的 `/data/data/kernel.lock`，但新容器可能复用旧进程的 PID。仅凭 PID 不能判定锁已失效。

先执行 `docker compose stop wishrun`，再用 `docker ps -a --filter volume=实际卷名` 检查其他容器。使用目录挂载时也要检查宿主进程及其他容器的挂载路径。**只有确认没有其他实例使用该卷或目录后**，才可用下面的命令移开残留锁并启动。无法确认时保留原锁，不要强行启动。

```bash
docker compose run --rm --no-deps -T --entrypoint sh wishrun -ec '
  cd /data/data
  test ! -e kernel.lock.stale
  mv kernel.lock kernel.lock.stale
' &&
docker compose up -d --no-build
```

## 备份、恢复与升级

先等任务结束，再停机备份整个 `/data`，确保两个 SQLite 数据库和关联文件来自同一时刻。以下命令在宿主机的 Bash 中执行，备份文件保存在仓库外。

```bash
backup="$HOME/wishrun-$(date +%Y%m%d-%H%M%S).tar.gz"
(
  umask 077
  set -C
  docker compose stop wishrun &&
  docker compose run --rm --no-deps -T --entrypoint sh wishrun -ec '
    cd /data
    test ! -e data/kernel.lock
    test -s data/infinite-code.sqlite
    test -s data/kernel.sqlite
    tar -czf - .
  ' > "$backup" &&
  tar -tzf "$backup" > /dev/null &&
  docker compose start wishrun
)
```

任一步失败都会中止后续操作。服务若已停机，会保持停止。请排查原因后重新备份，勿使用失败时留下的文件。归档可能包含项目内容、登录信息和通知配置，请限制访问。单独挂载的项目和引擎配置目录需另行备份。

只恢复可信归档。将 `backup` 设为已验证的归档路径，选用从未使用过的 Compose 项目名（示例为 `wishrun-restore`），让原命名卷保持不变。若使用宿主目录挂载，换项目名不会改变目录，须先停止旧服务并将恢复配置指向全新的空目录。

以下命令先检查目标卷，只接受空卷或镜像预建的三个空目录。解包成功且两个 SQLite 文件均存在、非空后才启动。失败时不要单独执行启动命令，排查后换新卷重试。

```bash
test -s "$backup" &&
docker compose stop wishrun &&
docker compose -p wishrun-restore run --rm --no-deps -T --entrypoint sh wishrun -ec '
  cd /data
  extra=$(find . -mindepth 1 ! \( -type d \( -path ./data -o -path ./logs -o -path ./workspace \) \) -print -quit)
  if [ -n "$extra" ]; then
    echo "目标卷非空，已停止恢复" >&2
    exit 1
  fi
  tar -xzf -
  for db in data/infinite-code.sqlite data/kernel.sqlite; do
    test -f "$db" && test -s "$db" || { echo "数据库缺失或为空 $db" >&2; exit 1; }
  done
' < "$backup" &&
docker compose -p wishrun-restore up -d --no-build
```

恢复到新命名卷后，后续管理命令也要使用同一项目名，例如 `docker compose -p wishrun-restore ps`。省略项目名会回到原部署。

升级默认部署时，先备份，再在原目录切换到目标版本的源码，执行下列命令。自定义镜像需重新构建基础镜像并重复派生步骤，再用 `docker compose up -d --pull never` 更新服务。

```bash
docker compose build --pull
docker compose up -d --no-build
docker compose ps
docker compose logs --tail 50 wishrun
```
