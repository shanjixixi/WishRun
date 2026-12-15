---
name: verify-windows-ci
description: 排查 WishRun 在 Windows CI 独有的路径断言、目录占用、触屏误点和测试进程挂起，在其他平台验证修复。
---

1. 只读获取同一提交的 Windows 和 Ubuntu 作业日志。可用 `gh api repos/{owner}/{repo}/actions/jobs/{job_id}/logs`。核对每条 `not ok` 的堆栈、最后一条输出与取消时间。并发运行时 TAP 按文件顺序输出，对照成功作业找下一个测试文件，单独运行它验证，不能仅凭序号归因。
2. 只读根和返回路径按 `realpathSync.native` 比较。Windows 临时目录可能包含 8.3 短名，普通 `realpathSync` 可能保留短名。过滤临时根也要用同一形式。用目录别名同时验证根内缺失返回 404、根外缺失返回 403。文件路径用 `resolve` 和 `join`，环境变量路径列表用 `delimiter`。
3. 用 `test/helpers/temp-dir.mjs` 的 `tempDir(t, prefix)` 建临时目录，资源创建后立即用 `defer` 登记释放。清理按逆序等待，最后删目录。Node 22 的多个 `t.after` 按注册顺序执行，前一个抛错可能留下 HTTP 监听。若要在异步准备期间替换目录，选 Git 子进程退出后、业务复核前的同步位置。用 `process.getActiveResourcesInfo()` 查残留句柄。
4. 触屏测试用 `IC_RENDER_TRACE=1 node --test test/board-summary-popover.test.mjs` 跟踪。跨 860px 断点时可在临时探针中放慢侧栏动画，核对两帧后按钮位置及 `elementFromPoint` 命中，再发真实触摸事件，保留浮层和无障碍属性断言。
5. 运行 `npm test`，分别记录退出码、失败、取消和跳过数。模拟结果和 Windows 实跑分开报告。排除挂起后，根据完整作业耗时评估超时预算。
