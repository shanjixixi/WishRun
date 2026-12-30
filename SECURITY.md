# 安全策略

## 支持的版本

| 版本 | 是否接收安全修复 |
| --- | --- |
| 0.2.x | ✅ |
| 0.1.x | ✅ |
| < 0.1 | ❌ |

## 报告漏洞

请**不要**在公开 issue、PR 或讨论区里披露漏洞。

请使用 GitHub 的私密漏洞报告：打开仓库的 **Security** 页 → **Advisories** →
**Report a vulnerability**（即 `https://github.com/wuyangfan234/WishRun/security/advisories/new`）。
报告里请写明受影响的版本或提交、复现步骤、影响范围。

本项目由个人维护，没有专门的安全邮箱，私密报告是唯一渠道。

## 范围说明

- 内核按本机使用设计，默认**关闭登录鉴权**（可在设置页或经 `--set-password --enable-auth` 启用可选登录，见 README「已知限制」），**默认只绑定 `127.0.0.1`**，且对所有 `/api/*` 与 `/mcp/*` 请求强制执行回环 `Host` / `Origin` 校验。内核若在默认配置下可被本机以外访问，属于本策略范围内的漏洞。
- **多个账号（#578）不是权限边界**：账号把各人的工作在界面和总管上下文里分开，适合共用一台电脑的可信使用者。登录后拿到对方的链接或 ID 仍能打开和修改内容，普通账号派发的 Agent 也以同一系统用户运行，这些属于已知设计。系统设置、账号、引擎和 Agent 配置只接受管理员的请求，绕过这一限制，或用一个账号的 Cookie 冒充另一个账号，属于本策略范围内的漏洞。
- **局域网模式（显式 `--host 0.0.0.0` 或 `INFINITE_CODE_HOST=0.0.0.0` / 非回环地址）** 的安全边界：
  - 「设置 → 远程访问」可追加私网网卡监听。固定公网隧道要求启用登录，外部客户端由用户自行配置和停用。外部体检仅对明确的公网域名发起限定请求，匿名诊断只返回本机存活信息、登录开关或无业务数据的心跳。关闭登录前请同时停用外部转发并检查手填白名单。
  - **仅限可信局域网使用，切勿直接暴露到公网**：局域网模式默认不强制登录（即使开启 `#72` 可选登录，明文 HTTP 也不提供传输加密，且登录不替代网络边界）；未开启登录时，同一局域网内能访问该端口的设备均可操作看板与触发会话。
  - **MCP 桥始终只绑 `127.0.0.1`**：每会话 MCP 桥仅供本机 ACP 子进程连接，绝不随 `--host` 暴露到局域网，且继续只接受回环 `Host` / `Origin`。
  - **DNS Rebinding 与跨站 CSRF 防护保持启用**：开启局域网模式后，HTTP `/api/*` 仅放行回环、RFC1918 私网 IPv4（`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`）、链路本地（`169.254.0.0/16`）、IPv6 ULA/链路本地（`fc00::/7`、`fe80::/10`）、`.local` mDNS、单标签局域网主机名及有效白名单中的 `Host`。启动项、手填项、活动托管及通过体检的外部域名共同组成白名单。浏览器 `Origin` 按 `src/http.mjs` 校验，未授权的公网域名和来源返回 `403 HTTP_ORIGIN_FORBIDDEN`。仅回环对端且属于活动托管或通过体检的外部域名时采信转发头。若发现可绕过该边界（如公网域名 DNS rebinding 或跨站 `Origin` 放行），属于本策略范围内的漏洞。
  - 将无鉴权端口直接暴露到公网属于部署方配置风险，不属于内核漏洞。
- 生产目录护栏（拒绝 `~/.hermes-web-ui/plugins` 下的 `--data-dir`）被绕过，属于本策略范围内的漏洞。

## 关于 `evidence/` 里的令牌

`evidence/` 只保留在开发仓，不随公开导出树发布（导出规则见 `scripts/export-public-tree.mjs`）；测试用到的录制数据已脱敏迁到 `test/fixtures/recorded/`。下面说明开发仓 `evidence/` 里两类令牌的来源与处理（家目录都已替换为 `~`）：

- **K1–K3 探针夹具**（`evidence/acp-frames.jsonl`、`acp-mcp-requests.jsonl`、`acp-summary.json`）：`Bearer tok-S1` /
  `tok-S2` / `tok-S2b` 与 stdio MCP 令牌环境变量的值是 `acp-probe/acp-mcp-probe.mjs` 源码里写死的字面量，探针故意让
  `whoami` 回显，用来证明会话隔离。它们不是凭证，原样保留。
- **K4 真实运行令牌**（`evidence/k4-final/`）：MCP 桥给每个会话随机生成的会话级令牌（`mcp_` + 36 位十六进制，进程退出即
  失效，不是长期密钥）。早先入仓的版本保留了每枚令牌的前 10 个字符，现已统一脱敏为 `mcp_<redacted:S1>` /
  `mcp_<redacted:S2>`（S 序号 = `session/new` 顺序），记忆令牌为 `mat|mct|mrt.<redacted>`。规则见
  `scripts/redact-evidence.mjs`（扫描结果记录在开发仓的内部报告里，不随公开树发布）；`node scripts/redact-evidence.mjs` 退出码 0 即
  表示 `evidence/` 里没有未脱敏的令牌。注意：脱敏前的前缀仍留在 git 历史里（本仓不改写历史）。
- **运行时日志**：ACP / `stream-json` 帧日志（`acp-frames*.jsonl`、`stream-json-*.jsonl`）与 harness `stderr` 已通过 `src/shared/redact.mjs` 脱敏，`gh` CLI 错误文本经 `src/core/github-cli.mjs` 脱敏；但通用结构化日志（`src/shared/logger.mjs`）本身不做全局正则脱敏，请勿把本机原始日志提交进仓或外传。

如果你在 `evidence/` 里发现上述规则漏掉的真实凭证，请按上面的私密渠道报告。
