---
name: render-lock-stress
description: 门禁出现渲染锁等待超时、或修改 test/helpers/real-render.mjs 的锁/队列逻辑时，用多工作树并发真实 npm test 与锁 trace 验证命名空间隔离、FIFO 和残留。
---

# 渲染锁：按工作树隔离 + FIFO 排队

## 机制（#143 起）

- `renderTest` / `acquireRenderLock()` 默认锁目录 = `<tmpdir>/infinite-code-render-<uid>-<key>.lock`，`key` 是 helper 所在仓库/工作树真实路径的 sha256 前 12 位（`renderLockDir()`）。不同工作树（并行任务卡的构建、门禁、复审）互不阻塞；同一工作树内所有渲染用例仍互斥串行。
- `IC_RENDER_LOCK_KEY=<任意串>` 替换身份：给所有工作树设同一个值，就退回全部串行（机器资源吃紧时的兜底开关）。
- 排队：`<lock>.queue/` 里每个等待者一个空文件 `<seq>-<pid>-<since>-<id>`，只有最小票据可以抢 mutex，后到者不能插队。取消/超时/进程退出撤票；死 PID 票据、30s 未刷新的票据被任何人回收；自己的票被回收的等待者重新排到队尾。首次取锁时清扫 tmpdir 里已死的命名空间（持有者已死或过期、空队列、孤儿暂存目录）。
- 默认等锁 240s（`IC_RENDER_LOCK_WAIT_MS` 覆盖），Node 用例超时 = 等锁 + body。实测单套件最长等锁 50s，三个工作树并发 55s。
- 一个文件里循环注册的多个 `renderTest`（如 `chief-session-ui` 有 32 个），每个都在上一个结束后重新排到队尾：这是 FIFO 的预期行为，不要为了“热文件连续拿锁”去破坏排队。

## 验证

```sh
node --test test/render-lock.test.mjs                 # 锁/队列回归（私有锁目录，不碰真实命名空间）
.agents/tools/render-lock-stress 3                    # 本工作树 + 2 个同提交临时克隆并发真实 npm test，跑完删克隆
.agents/tools/render-lock-trace <log>...              # 汇总已有的 IC_RENDER_TRACE=lock 日志
```

判据：每路 rc=0、`lockTimeouts=0`；每路 `namespaces` 只有一个且互不相同；`sameNamespaceOverlaps=0`（同工作树仍互斥）；`parallel hold seconds` 明显大于 0（跨工作树确实并行渲染）；`new temp entries` 里 chromium 与 render-lock 为 0。

## 坑

- 证明“按工作树隔离”时必须共用默认 TMPDIR。给每路设独立 `TMPDIR` 会让锁天然分开，什么也证明不了；独立 TMPDIR 只适合测旧代码基线、避免占用全机共享的旧全局锁。
- 旧代码（#143 之前的工作树）仍用全局 `infinite-code-render-<uid>.lock`，与新命名空间互不可见；新旧混跑时旧工作树之间照样会互相排队。
- trace 行在 TAP 输出里带 `# ` 前缀；`render-lock.test.mjs` 及其子进程只操作私有锁（`ns=render.lock` 或非 `.test.mjs` 进程名），统计渲染用例时要排除。
- macOS 的 Chrome for Testing 临时目录写在 `getconf DARWIN_USER_TEMP_DIR`，不跟 `TMPDIR`；残留只能看前后差集，且同时段其他卡的运行也会产生条目，要结合 `pgrep -f 'node --test'` 判断归属。
- 进程内等待者在用例里一律传 `t.signal`（用例结束时无论成败都会 abort）；否则断言失败后挂着的等待者会在 `t.after` 删目录后继续轮询。
- 改锁逻辑后逐项做变异：全局命名空间、去掉“只有队首可抢”、取消不撤票、不回收死票/停更票、票被清后不重排、退出不撤票、释放不整理队列、不清扫死命名空间、不刷新心跳、队列目录改回递归 mkdir——每项都应让 `render-lock.test.mjs` 至少一条用例变红。变异要在独立 TMPDIR 下跑，跑完检查该目录没有残留：别的卡的旧版测试也用 `ic-lock-test-` 前缀写系统临时目录，不能去清共享目录。
