---
name: verify-mcp-response
description: WishRun 的 MCP 工具在内核记为成功、客户端却报 Connection closed 时，在隔离实例核对握手、响应大小和重启后的会话身份。
---

# 验证 MCP 工具返回链路

1. 把两端日志换算到同一时区。按时间、工具、会话和 ACP 帧中的筛选参数匹配调用。检查重启前有没有相同报错。先查只读工具，写操作可能已经生效，核实状态后再决定是否重试。
2. 运行 `node --test test/mcp-list-todos.test.mjs`。该测试构造超过 10 MiB 的历史对话，检查完整 HTTP 响应、旧地址拒绝、摘要翻页及单卡详情。测试数据由临时库创建。
3. 要验证真实重启，使用临时 HOME、独立的 `INFINITE_CODE_HOME`、`HERMES_HOME` 和工作目录。用 `INFINITE_CODE_HERMES_BIN` 指向启动 `test/fixtures/fake-acp-agent.mjs` 的临时可执行脚本，设置 `FAKE_ACP_LIST=1`，`FAKE_ACP_LOG` 指向仅自己可读的临时目录。启动 `node main.mjs --host 127.0.0.1 --port 0 --mcp-port 0`。通过 `send-topic-message` 触发临时总管会话，从夹具收到的 `session/new` 读取 `mcpServers`。仅在内存中传递测试地址，退出后清理夹具日志。
4. 验证 `initialize`、`notifications/initialized`、GET、`tools/list` 和多次 `tools/call`。对照小结果和大结果，记录 UTF-8 编码后完整 JSON-RPC 响应的字节数。GET 405 后等待至少一次重连间隔再调用。先让临时内核退出，再用同一数据目录重启并向同一话题发消息。核对会话 ID 保留、地址轮换、新地址可用，以及新端口收到旧路径上的工具调用时返回 `-32001`。

## 核对 Hermes 传输层

使用 Hermes 对应的 Python 环境，以 `-IB` 只读导入已安装源码，在临时 HOME 中运行。只连接测试进程签发的回环地址。用 `tools.mcp.connection.MCPServerTask` 的 `start({"url": url, "skip_preflight": True})`、`session.call_tool` 和 `shutdown()`，三者都需要 await。分别测 `protocol` 为 `auto` 和 `legacy`，记录请求前后的 session 对象是否相同。普通 HTTP 客户端无法复现 Hermes 额外施加的响应上限。

- 从本机 `tools/mcp/errors.py` 核对 `_MCP_HTTP_MAX_BODY_BYTES`。可用合成工具结果控制序列化后的响应正好等于上限，再多 1 字节，保持其余条件一致。
- 仅在内存里过滤 `tools.mcp.client` 的 DEBUG 记录，提取异常类型和字节上限。禁止输出原始调试日志、会话地址、请求头或工具正文。
- 区分发现协议回退、GET 通道重试和 POST 读取异常。若 `ReadError` 导致传输任务组退出，SDK 可能只向等待中的调用返回 `Connection closed`。检查分页游标、轻量查询和大字段读取路径。
