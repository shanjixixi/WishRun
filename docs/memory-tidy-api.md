# WishRun 记忆整理 RPC 契约（P0-2）

知识库和设置共用内核 RPC。前端用 `rpc(name, input)`，HTTP 为 `POST /api/rpc/<name>`，请求体为 `{ "input": { ... } }`。时间点是 Unix 毫秒，时长单位为毫秒。入口见 [orchestrator.mjs](../src/core/orchestrator.mjs) 的 `dispatchRpc` 和 `tidyMemories`。本契约覆盖手动整理，后台调度和技能评测另行处理。

## 1. 每次只选一个范围

| 目标 | 新预览的 input |
| --- | --- |
| 当前项目（默认） | `{"dryRun":true,"background":true,"projectId":"proj-example"}` |
| 明选项目 | `{"dryRun":true,"scope":"project","scopeId":"proj-example"}` |
| 全局 | `{"dryRun":true,"scope":"global"}` |
| 一个角色 | `{"dryRun":true,"scope":"agent","scopeId":"agent-builder"}` |

用 `tidy-memories` 启动。**始终显式传 dryRun 为 true**。没有当前项目时，先让用户选择。项目的 `scopeId` 和 `projectId` 同传时必须相同。全局不传归属 ID。角色归属用 `scopeId`，已有的 `agentId` 仍指定整理用的总管。其他范围只提示可独立运行。无选择或参数矛盾返回 400，归属不存在返回 404。

列表、搜索、统计、历史、证据和导出以宿主会话绑定为准，见 [knowledge-scope.mjs](../src/core/knowledge-scope.mjs)。总管可以跨范围读取。主程、审查员和执行会话只读全局、绑定项目和自身角色，审查按审查员绑定。客户端传的角色、身份、只读标志、勾选项和视图都不能扩大权限。工作台用户负责整理、确认和撤销。绑定会话使用原 MCP 权限，工作台写 RPC 不接受代签（403）。

## 2. 运行和覆盖数

后台受理返回 `inProgress:true`、`runId` 和状态快照。同步返回或不足两条时直接处理终态。轮询 `get-memory-tidy-status`，传**同一范围**和 `runId`，断线恢复可只传范围。原工作台不带条件轮询时，运行中只返回当前可见运行所在域，空闲时可查看全部可见历史。不同范围不得复用上次快照。全内核同一时间只有一个整理回合，重复启动同域返回现有进度，其他域忙时返回 409。

- `status` 为 `preparing`、`waiting_engine`、`analyzing`、`stopping` 或 `idle`。空闲时用 `lastRun`，当前 `runId` 会清空。进度时间看 `startedAt / elapsedMs / timeoutMs`，禁止用耗时推算百分比。
- `counts.visible` 是该域含待审、拒绝和归档在内的记录数。`eligible` 是已批准且未归档的条数。`protected` 是其中受保护的条数，与检查数有交集。`checked` 是按更新时间、创建时间倒序选进本轮本地检查的条数，也即 `candidates`。`uncheckedBudget = eligible - checked`。先按授权和归属筛选再取至多 `limit=200` 条。`truncated` 为真时提示上限和未检查数。上述数字无法证明供应商已读取任何内容。
- `filters.search=false`、`filters.selection=false`，整理忽略列表搜索和勾选。确认时可单独勾选**建议**。`separateScopes=true` 表示各域单独运行。
- `canCancel` 为真时用 `cancel-memory-tidy` 传 `{runId}`。旧 ID 不会取消下一轮。检查 `cancelled`、`held`、`stopUnconfirmed`。保留 #535 的 180 秒默认分析预算、独立停机等待和人工确认流程。引擎未确认停止时禁止再启动。工具调用时限仍为 120 秒。

## 3. 建议、证据与确认

同步预览读 `accepted / skipped`，轮询读 `lastRun.operations / lastRun.skipped`。两者都有 `index`，对应原建议数组从零起的位置。停用看 `id / title`，合并看 `keepId / keepTitle / archiveIds / archiveTitles`，已执行合并用 `archivedIds`。标题按当前权限和修订读取，失效时允许为空。`reason` 是机器码，`why` 是短说明。跳过项逐条展示 `index / reason` 和已有证据，非法输入可能没有可引用来源。

| `evidence` 字段 | 含义 |
| --- | --- |
| `code / explanation / ruleVersion` | 原因码、已核说明、规则版本。跳过项用外层 `reason` 表示拒绝依据 |
| `sources[]` | 原记忆 `id / revision / fingerprint / range / truncated / protected`。短引用只用于模型选项，复查用完整修订和指纹 |
| `keepId / impact` | 保留目标、影响的 `scope / scopeId / archiveIds` |
| `differences[]` | 每个字段首个差异至公共后缀前的位置。保留项 `[start, keepEnd)`，来源项 `[start, end)`，完全相同为空数组 |
| `checks` | 是否核过全文、比较的标记及 `counterexamples`。覆盖数字、否定、版本与权限措辞 |
| `fact / replacement / counterexample` | 完成事实位置、替代来源和生效条件位置、反证来源与位置 |

所有位置按原文 UTF-16 计，左闭右开。按需调用 `get-memory-tidy-evidence`，传 `{runId, index, memoryId}` 并附同一范围。只可读取该建议引用的同域记录，返回 `{id,revision,title,content,range}`。每次重验权限和修订，应用后仅在本批写入仍是末次修订且历史可逆时回看原文。无权、缺失、过期统一返回 404。关闭原文并重新预览，勿将正文写入日志、本地缓存或导出。

- `duplicate` 要求同归属、同类、全文逐字相同且关键条件一致。提示里的 100 字标题、280 字正文只用于提名。有尾部差异时返回 `full_text_conflict`，截断停用返回 `truncated_source`。
- `done` 要有明确完成事实，遇到持续约束或不确定措辞弃权。`stale` 和 `wrong` 需同范围更新的记录明确指向原条目。模型用 `evidence.ref` 指向另一条记忆，`quote` 须逐字可查，前者另需 `condition`，后者须有可核实的纠错记录。`not-a-lesson` 只返回 `suggest_work_journal`，不会自动移入流水。
- `invalid_why / invalid_reason / protected_keep / source_expired / missing_evidence / completion_unverified / persistent_constraint / replacement_unverified / counterexample_unverified / delete_cap_exceeded` 等均为跳过原因。未识别机器码按原值展示，禁止当成功处理。
- `comparison` 给出固定探针版本、各题前五个匹配中不同正文的数量和丢失数、关键约束的保留情况。`phase=preview` 比较虚拟归档，`transaction` 比较实际写入。按同域相同预算检查约束全文及首页可见量。`regression` 拦截，`manual_review` 表示探针没有足够依据，只能请用户核实。`no_regression` 仅指这些检查未发现退步，不代表语义正确。所有新预览都要人确认。

确认使用 `tidy-memories`，传同一范围、`dryRun:false` 和非空 `planId`。可附 `indices:[0,2]` 选择完整建议，省略则确认全部。合并组不可拆。客户端不得回传操作正文代替计划。单次计划最多保留 15 分钟，重启失效。计划由内核持有，在同一 SQLite 写事务中复查整域快照、来源、保护标记和保留关系。任一冲突整批拒绝，409 后重新预览。成功返回 `batchId / modified / archivedCount / applied / skipped`，无需再调模型。网络中断先按 `runId` 查结果，严禁以无计划提交重试。

## 4. 按批次查历史与撤销

`get-memory-tidy-status` 加 `history:true`，可按 `scope / scopeId`、`runId`、`batchId`、`outcome` 筛选。默认 20 条，`limit` 上限 100，`offset` 从 0 起。批次包含关联的补偿记录，运行 ID 只查该次。相同筛选调用 `export-memory-tidy` 得到 `{history}` 元数据，排除计划、原文、标题、自由说明和旧无域回执。`list-memory-history` 传 `batchId` 查原历史行。

- `outcome` 包括 `preview / empty / rejected / failed / invalid / timeout / cancelled / stale / applied / rolled_back / compensation_proposed`。同次预览和确认分别留痕。空结果或跳过不表示已归档。原 #535 无域历史在工作台未筛选查询中标 `evidenceStatus="历史未记录"`。
- 运行记录含 `trigger / initiator / policyVersion / templateVersion / engine / harness / agentId / requestedModel / actualModel / budget / timeline / counts`。模型未知为 `null`，`modelEvidence=runtime_route` 只表示本机路由，`unverified` 表示没有可核实的模型。停机证据区分 `not_started / local_terminal / runtime_settled / unconfirmed / unknown / restart_unknown`。不得据此声称供应商执行或停机。
- `changes[]` 记录 `memoryId / historyId / beforeRevision / afterRevision / actor / changedAt / batchId / compensationBatchId`。确认另有 `confirmedBy / confirmedAt`。SQLite 的 `memory_tidy_runs`、`memory_tidy_suggestions`、`memory_tidy_changes` 只存元数据，恢复依赖原 `memory_history`，沿用 1000 行上限。最近 20 份兼容回执只缓存经脱敏和原文检查的短说明，删除来源时清掉关联说明。
- 调用 `rollback-memory-tidy` 传 `{batchId}`，返回 `versions[]` 中的 `memoryId / historyId / from / to / action / archived / sources / restoreSources` 和 `rollbackPlanId`。向用户展示撤销顺序、原归档状态和将恢复的来源。确认传 `{batchId, rollbackPlanId, confirm:true}`。两次可附相同范围。按修订逆序恢复，产生新批次并通过 `parentBatchId` 关联原批次。检索索引随事务更新，下一轮会话按原有 `knownMemory` 差量同步。
- 两步都必须检查 `ok / modified / blockers`。阻挡时返回 `ok:false, modified:false` 和独立的 `compensationProposalId`。按该批次查人工复核提案。后续编辑、范围变化、脱敏、删除、历史过期、已撤销或批次不完整均禁止覆盖。提案仅供复核。旧撤销计划失效返回 409。

## 5. 兼容边界与复核

原 `tidy-memories` 省略 `planId` 且 `dryRun:false`（含省略）仍可直接写入，未传新字段 `scope / scopeId` 时保持原项目加全局或全部归属口径。旧短文本逐项处理，漂移只跳该项。混合域记录标为 `legacy`，沿用 `undo-memory-history` 单行撤销。使用新范围字段时，即使无计划请求直写，遇到 `manual_review` 也只返回预览，请以 `outcome / modified` 为准。`curate-memories` 和总管 MCP `curate_memories` 的 `exact:true` 仍立即按原规则去重，沿用原摘要和历史。二者均不作为 P0-2 确认或重试入口。没有新增执行者工具、后台调度或审批授权。

可在隔离环境执行 `node --test test/k539-memory-tidy.test.mjs test/k535-memory-tidy.test.mjs test/k535-memory-reasons.test.mjs`。范围定义见 [memory-tidy-scope.mjs](../src/core/memory-tidy-scope.mjs)，证据和固定问题见 [memory-tidy-evidence.mjs](../src/core/memory-tidy-evidence.mjs)，事务与恢复见 [memory-tidy-store.mjs](../src/core/memory-tidy-store.mjs) 和 [db.mjs](../src/core/db.mjs)。
