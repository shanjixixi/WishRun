# 额度源：本机检测口径与 Antigravity 风险说明

「额度与用量」页的「添加提供方」默认先列出本机已检测到的智能体（`list-detected-quota-sources`，实现见 `src/core/quota-engine.mjs` 的 `LOCAL_AGENTS` 与 `listDetectedQuotaSources()`）。本文说明检测看什么、不做什么，以及 Antigravity 额度源的合规风险。

## 检测原则

- **零网络**：检测阶段不发任何 HTTP 请求，不调用 provider 的额度接口，也不验证 token。
- **不执行 CLI**：命令行只按 `PATH` 解析可执行文件是否存在（`resolveBinary`），从不运行它，包括 `npx`。
- **不读凭据内容**：凭据文件只检查是否存在且是普通文件（`statSync`），不读取、不解析、不回显。
- **路径只回显目录名与文件名**：例如 `…/bin/agy`、`…/.gemini/oauth_creds.json`，不暴露用户目录或自定义的 `*_HOME` 路径。
- **添加不探测**：点「添加」只保存一条监控源（`enabled=true`，状态为「未探测」）；只有用户点「立即探测」才会联网。

## 各 provider 的检测依据

满足任一条件就会列出该行（Antigravity 例外，见表下说明）。凭据路径的完整候选见 `src/core/credential-paths.mjs` 的 `credentialCandidates()`。

| 列表名称 | provider | 关联 harness | 命令行 | 凭据文件（按顺序取第一个存在的） |
| --- | --- | --- | --- | --- |
| Codex | `codex` | `codex-acp` | `codex` | `$CODEX_HOME/auth.json`、`~/.codex/auth.json`、`$XDG_CONFIG_HOME/codex/auth.json` |
| Hermes Agent | `hermes` | `hermes-acp` | `hermes` | `$HERMES_HOME` 与 `~/.hermes` 下的 `config.yaml`、`.env`、`auth.json` |
| Claude Code | `claude` | `claude-acp` | `claude` | `$CLAUDE_CONFIG_DIR/.credentials.json`、`~/.claude/.credentials.json`、`~/.claude.json`（Linux 另查 XDG） |
| Kimi Code | `kimi` | `kimi-acp` | `kimi` | `$KIMI_SHARE_DIR/credentials/kimi-code.json`、`~/.kimi/credentials/kimi-code.json`、`~/.kimi/config.json`、`~/.kimi/config.toml` 等 |
| Antigravity | `antigravity` | `antigravity-cli` | `agy`（必需） | `$GEMINI_CLI_HOME/.gemini/oauth_creds.json`、`~/.gemini/oauth_creds.json`、`$XDG_CONFIG_HOME/gemini/credentials.json` |
| Gemini CLI | `gemini` | （无） | `gemini` | 与 Antigravity 相同 |
| Grok CLI | `grok` | （无） | `grok` | `$GROK_HOME/auth.json`、`~/.grok/auth.json`、`$XDG_CONFIG_HOME/grok/credentials.json`、`~/.xai/config.json` |
| DeepSeek Harness | `deepseek` | `dsh-acp` | `dsh` | （无本机凭据文件，只看命令行） |

Antigravity 与 Gemini CLI 共用同一组 Google OAuth 凭据文件：

- 本机有 `agy` 时，凭据文件归给 Antigravity 行。Gemini CLI 行只在本机也有 `gemini` 命令时才出现。
- 本机没有 `agy` 时，不列 Antigravity；凭据文件归给 Gemini CLI 行。

Windows 下命令行依次尝试 `.exe`、`.cmd`、`.bat` 和无后缀。

## Antigravity 额度源的合规风险

**Google 未授权第三方工具以这种方式读取额度。** 探测时，内核用本机 Gemini 登录凭据（`~/.gemini/oauth_creds.json` 中的 OAuth access token）自动请求 Google 的内部接口 `daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels`。这类自动化访问可能违反 Google 的服务条款，账号存在被限制或封禁的风险。

本工具的处理方式：

- **默认不建议使用，但保留该额度源**。是否添加、是否探测由用户自行决定。检测列表、默认预设（`qp-antigravity`）与已保存的记录都不会被删除或隐藏。
- **警示不阻断操作**。界面在三处展示同一组文案：检测列表的 Antigravity 行（摘要一行，展开看全文）、已添加的 Antigravity 监控源卡片，以及「立即探测」按钮旁的提示。「添加」与「立即探测」按钮照常可用。
- **只给 Antigravity 加警示**。共用凭据文件的 Gemini CLI 行不显示该警示。

### 实现位置

- 后端：`listDetectedQuotaSources()` 给 Antigravity 行附加结构化字段 `notice: { level: 'warning', risk: 'policy', textKey: 'quota.antigravityPolicyWarning' }`。该字段只用于展示，不改 RPC、DB schema 或 `enabled` 默认值。
- 前端：`frontend/src/lib/quota-view.js` 的 `quotaPolicyNotice()` 用封闭表把 `textKey` 解析为摘要、全文和探测提示；已保存的监控源没有 `notice` 字段，按 `provider === 'antigravity'` 映射到同一组文案。
- 文案：`frontend/src/lib/i18n/{zh,en}.js` 的 `quota.antigravityPolicyWarning`、`quota.antigravityPolicyDetail`、`quota.antigravityProbeWarning`，以及展开控件的 `quota.policyNoticeMore` / `quota.policyNoticeLess`，中英文成对。
- 用例：`test/quota-antigravity-notice.test.mjs` 用临时 `home` 和假 `agy` 构造命中，断言警示字段、零出网、不执行 `agy`、i18n 成对、默认预设不变，并在 Chromium 中检查三处展示与「添加」「立即探测」不被阻断。设置 `IC_K74_SHOTS=<目录>` 时会把截图写到该目录。
