# stream-json 录制样本（#65）

真进程 stdout 原样逐行录制（本机 2026-12-11），只做了三处删减：init 行里 tools/skills/plugins/agents/slash_commands
超过 3 项的清单截短（标注 `trimmed in fixture`）、`memory_paths`/`messaging_socket_path` 置为 `<trimmed>`、scratch 绝对路径换成 `<scratch>`。
事件本身（顺序、字段、取值）未改。

| 文件 | 来源命令 | 说明 |
| --- | --- | --- |
| `claude-2.1.304-tool-turn.jsonl` | `claude -p --setting-sources project --output-format stream-json --verbose --include-partial-messages --model vendor/claude-opus-5.5 "Run the shell command: echo hello-k65 . Then reply DONE." --allowedTools Bash` | 经自定义 Anthropic 兼容网关；含 partial 增量、tool_use、tool_result、result |
| `codex-0.138.0-tool-turn.jsonl` | `codex exec --json --skip-git-repo-check -s read-only -c model_provider=mg …（自定义 responses 网关） -m vendor/claude-opus-5.5 "Run the shell command: echo hello-k65 . Then reply DONE."` | thread.started → command_execution → agent_message → turn.completed |
| `agy-1.5.28-account-disabled.jsonl` | `agy -p "Reply with the single word OK. Do not call tools." --output-format stream-json` | 账号被服务端停用：init → step_update → result(status=ERROR, 403 ToS) |

模拟器 `../stream-json-mock.mjs` 是测试用脚本，不是真 harness。
