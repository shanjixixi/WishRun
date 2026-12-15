---
name: verify-board-motion
description: 排查看板卡片跨列时的闪现、遮挡、错位或残影，用临时内核和 Chromium 分别验证自然播放与指定时刻的画面。
---

在当前工作树运行 `npm run build:web` 和 `node --test test/board-flight.test.mjs test/k55-board-motion.test.mjs`。确认真渲染用例有执行。找不到浏览器时可用 `INFINITE_CODE_CHROMIUM` 指向本机 Chromium 可执行文件。

沿用 `test/helpers/real-render.mjs` 的 `renderTest` 串行锁和临时数据目录。看板用例通过 `db.updateTodo` 改临时卡片，再用独立话题的归档 RPC 触发真实 SSE 刷新。无需启动外部引擎。

- 先看自然播放。用 `MutationObserver` 在换列提交后立即取样，再用 `requestAnimationFrame` 记录真卡和副本的位置、尺寸、计算样式、动画时间与恢复可见的时刻。用视口和滚动区域判断可见性，`checkVisibility()` 对视口外元素也能返回真。
- 再重放同一状态变化。暂停实际 Web Animation，设置 `currentTime` 后用 CDP 截图，逐帧核对列间隙、遮挡和样式。截图耗时不能用于推算播放时长。窄栏要检查挂到 body 后丢失的容器查询样式。
- 飞行中再次换列时核对新起点与上一副本的瞬时位置。滚动、折叠、完成和减少动态效果分别检查落点、清理、彩纸时机与淡入。

需要重录时，`IC_FLIGHT_EVIDENCE=after node --test test/board-flight.test.mjs` 会覆盖 `evidence/board-flight/after/`。仅在基线代码上使用 `before`。核对 `timeline.json` 中自然采样的 `frames` 和定时截图的 `shots` 后同步更新证据说明。
