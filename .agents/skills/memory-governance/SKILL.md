---
name: memory-governance
description: 修改 infinite-code 记忆首页、审核权限或整理逻辑时，在隔离内核验证首轮输入、会话身份和原文溯源。
---

1. 在当前工作树运行 `npm run build:web` 和 `node --test test/k37-memory-governance.test.mjs test/k62-memory-governance.test.mjs test/orca-upgrade.test.mjs`。测试会在临时目录启动回环内核和 MCP 桥，无需接入模型。
2. 验收首轮看 `--no-engine project=...` 诊断行。它从新 Agent 的会话消息读取首条输入。仅记录规范 ID 和测试短句，完整主程输入包含本轮记忆令牌。模型是否理解或执行规范须另行实测。
3. 首页计数包含分组、围栏和提示。检查 `src/core/memory-home.mjs` 返回的 `memories` 保持原始正文，`knownMemory` 只对原文计算哈希。缩小预算后用 `get_memory` 核实长文末段。
4. 权限测试用独立的总管话题、主程和审查会话。分别检查本项目生效、全局待审、跨项目与提示词写入被拒。合并批次末尾插入跨作用域组，确认前面的合并、归档和报告一起回滚。
5. 在临时实例的「设置 → 记忆」验证筛选、待审、冲突、归档恢复和整理报告。最终跑 `npm test`，保持旧索引与简报回归通过。
