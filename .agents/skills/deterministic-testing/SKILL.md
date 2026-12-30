---
name: deterministic-testing
description: 编写或排查 WishRun 异步、子进程、ACP 假代理或 Chromium 真渲染测试时，用 test/helpers/deterministic.mjs 替代 slow<ms>、固定 setTimeout 与单帧 rAF，并在多路真并发下验证稳定性。
---

# 确定性测试同步与并行抗抖规范（#237 起）

## 统一原语（`test/helpers/deterministic.mjs`）

- **跨进程握手门 `createFileGate(dir, name)`**：替代 `slow<毫秒>`、`sleep 0.4`、`setTimeout(250)` 门禁脚本。
  - ACP 假代理回合：`promptTokens`（`ready=<path> until=<path>`）配合 `await gate.waitReady()` → 执行观测/替换/取消 → `gate.release()`（放 `finally` 兜底）。
  - Shell 假 CLI：`gate.shWait('echo 2.13.0')`（先原子写 `ready` 再轮询 `release`）。
  - 项目 `testCommand`：`gate.nodeWaitCommand({ exitCode: 0 })`——写入临时目录 `.cjs` 辅脚本，命令长度 < 200 字符（远低于 `diff-budget.mjs` 500 字符上限），避免内联脚本引号与长度问题。
- **进程内异步门 `createDeferredGate()`**：拦截 `core.dispatchRpc('get-state', ...)` 或假适配器回合，先 `waitEntered()` 再断言中间态，最后在 `finally` 中 `release()`。
- **有界条件等待 `waitUntil(fn, { timeoutMs, intervalMs, label, signal })`**：替代裸 `while` 循环与“固定 `setTimeout` 后立即断言”。
- **浏览器真渲染观测**：
  - `settleFrames(evaluate, n)` / `waitFramesExpr(n)`：仅用于状态已就绪后的绘制/滚动事件提交；检测到 `document.hidden === true` 自动退化为宏任务，避免后台标签页暂停 rAF 导致 CDP `Runtime.evaluate` 超时。
  - `waitCssSettled(evaluate, selector, { extraExpr })`：校验元素存在、自身及所有祖先无运行中 CSS 动画/过渡（祖先上的无限循环动画除外），且连续两帧几何稳定。只看两帧不够：祖先的过渡可能还没起步，或只剩最后零点几像素（#459）。
  - `reopenMidExit(evaluate, { selector, closeExpr | triggerClose, reopenExpr })`：以 `MutationObserver` 精确捕获 `data-presence="closing"` 瞬间重开，替代 `setTimeout(30~35)` 盲赌退场窗口。
  - `armInPageObserver(evaluate, { key, readyExpr, triggerExpr, captureExpr })`：在页内以 `MutationObserver + performance.now()` 计时/采样，剔除 Node 侧 100ms 轮询与 CDP 往返抖动。

## `test/fixtures/fake-acp-agent.mjs` 确定性控制

- 提示词令牌：`ready=<path>`（入场即原子落盘 PID）、`until=<path>`（等文件出现再回包；取消时清理句柄且不发迟到重复 `end_turn`）。禁止新增 `slow<毫秒>` 断言。
- 环境变量：`FAKE_ACP_CANCEL_RELEASE_FILE`（配 `FAKE_ACP_CANCEL_USAGE=1` 附带样本用量）替代 `FAKE_ACP_CANCEL_DELAY_MS`；`FAKE_ACP_BUSY_REJECT_COUNT=N` 确定性返回 N 次 `session_busy` 后清除 busy 文件，替代 300ms 定时赛跑。

## 真并发验证与常见坑

1. **三路真并发压测**：对渲染测试为每路分配独立 `IC_RENDER_LOCK_KEY` 并包裹 `./.agents/tools/run-with-temp -- ...`，制造真实的 3 路 Chromium + 内核 CPU 争抢；纯逻辑/子进程测试直接 3 路并发跑 2 轮。
2. **W3C Observer 顺序零作弊**：等待 `IntersectionObserver`（如官网 `[data-story]`）或 `ResizeObserver`（如隐藏切显示后的 `QuotaStrip`）驱动的派生状态时，在页内新建同目标 Observer（按规范排在业务 Observer 之后触发）再等 2 帧，不硬编码期望值、不削弱断言。
3. **勿在 `Promise.race` 前 `await` 触发 RPC**：如双页签实时 SSE 竞态与短窗口后台冻结（烟花波次 260/560ms），应先在页内挂载观察者并启动监听 Promise，再并发发起 RPC，命中后零中间 CDP 往返直接切换前台冻结。
4. **切视口先判已导航**：`about:blank` 在移动模拟下无 `<meta name="viewport">`，默认 `innerWidth=980`；仅在 `http:/https:` 加载后再等 `innerWidth === width`。
5. **macOS 首次执行扫描开销**：新写入的 `chmod +x` 临时脚本在 macOS 上首次 `execve` 存在 ~400–500ms 系统扫描延迟，任何 100–400ms 墙钟窗口在并行负载下都会双边失配，必须改文件握手门。
6. **负向收紧防掩盖**：检查后台立即停表（如 `runningTimers === 0`）时，先 `waitFor(document.hidden === true)` 再立刻断言，勿把 `runningTimers === 0` 放进 `waitFor` 轮询以免等到定时器自然过期才变 0 而掩盖失效。
7. **闸门按内容认请求，不按次序**（#326）：`++count === 1` 会挂住恰好先到的无关请求。工作台在全局流关闭后 180ms 内仍可能发出一次防抖 `get-state`，它没有截止信号，会占掉闸门，让真正的补查一次成功。应按应答内容挂住目标请求（如「首个能带回正式回复的补查」），并在关流的同一段脚本里静音无关来源。
8. **探针的 `TMPDIR` 放在假工作树旁边，不放里面**（#326）：Linux Chromium 把单例目录建在 `$TMPDIR` 且从不自删，而 `safeRemove` 拒删仓库内路径（`protected-inside`），放在里面必然残留。macOS 的单例目录在 `DARWIN_USER_TEMP_DIR`，本机跑不出这个问题。
9. **SQLite 可选模块先探测**：`dbstat` 用 `test/helpers/dbstat.mjs`，FTS5 用 `test/helpers/fts5.mjs`。Node 22.13 两者都没有。缺失时断言回退行为，不要整条跳过；`node --import ./test/helpers/no-fts5.mjs <脚本>` 可在新版 Node 上模拟缺 FTS5。
10. **按键偶发无反应，先查监听是否在派发途中被重挂**（#328）：真实按键在两个 `window` 监听之间会跑微任务，React 可能就在此时提交重渲染。若监听的 effect 依赖了父组件的内联回调，旧监听被摘掉，新监听又不在本次派发名单里，这次按键就丢了。产品侧用 ref 存最新回调，让 effect 只依赖开关状态。测试侧用 CDP 发真实按键，并在目标监听之前注册一个会触发 App 重渲染的监听；脚本里 `dispatchEvent` 的合成事件不会在监听之间跑微任务，复现不了。
11. **组合条件超时要能看出哪一项不对，且等待与断言用同一次读数**（#390）：`waitFor` / `waitUntil` 遇真值即通过，直接返回 `{ ok, dy }` 对象会秒过。写法见 `test/k173-adv-nav-clip.test.mjs` 的 `waitState()`：只把 `ok` 交给等待，超时时把最后一次现场值拼进报错。等待通过后不要再单独取一次值来断言，第二次读数可能落在 React 已提交、`ResizeObserver` 还没跑的间隙，那是从未绘制过的状态。
12. **「滚动途中」不要靠首个 `scroll` 事件或已滚距离判断**（#390）：首个事件可能是上一次平滑滚动的尾巴，慢帧下也可能一帧就快到了。从外部包装 `Element.prototype.scrollIntoView`，在它刚被调用后触发动作。验证布局变化后的重新对齐时，另跑一组 `overflow-anchor: none`，否则 Chromium 自带的滚动锚定会掩盖缺失的 `ResizeObserver`。
13. **本机假服务会收到发给别人的请求**（#395）：临时端口会被系统复用，别的进程可能还在查询它的上一个主人。假服务一律 `listen(0)` 后读 `server.address().port`，按方法和路径认请求，解析请求体要有兜底，其余回 4xx 且不计数。推送类用例直接用 `test/helpers/webhook-receiver.mjs`，它把无关请求放进 `strays`。
14. **shell 脚本里抢「谁先到」用 `(set -C; : > "$file") 2>/dev/null`，不要用 `mkdir`**（#401）：CI 固定用 `ubuntu-26.04`，它的 `mkdir` 是 uutils 0.10，先查存在、再创建，创建时遇到 `EEXIST` 只要目录在就返回 0，两个进程同时抢会都「成功」（上游 #13970，0.11 修复）。macOS 自带的 `mkdir` 是原子的，本机跑不出来。放在子 shell 里是因为 `:` 是特殊内建命令，重定向失败会让整个脚本退出。Node 里的 `mkdirSync` 直接走系统调用，不受影响。
15. **替身程序要留下每次启动的记录**（#401）：替身走了哪条分支、属于哪个槽位、进程号是多少，事后从断言里看不出来。预期失败的探针反而成功时，也要在清场之前把现场写进报错，只剩一句 `Missing expected rejection.` 无法定位。现成写法见 `test/helpers/k253-slots-probe.mjs` 的 `standInChromium()` 与 `launchesOf()`。
16. **一条用例走很多步时，失败要说出是哪一步**（#565）：用 `test/helpers/render-steps.mjs`。每步开始前 `mark('组·动作')`，`catch` 里 `throw await failure(err, 取样)`。步骤名排在报错最前，因为失败摘要只留开头一两百字。取样读页面现状，取样自己出错也不会盖掉原错误。要跑完全表再断言的用例（如 `test/k207-knowledge-tabs-stability.test.mjs`），得把步骤名拨回首个不符的地方，否则报出来的是最后一步。
17. **点按钮后等它自己的回执**（#565）：查看与点击放在同一次 `evaluate` 里，两次往返之间下一张卡可能已经自动补上来。回执按卡号和动作认，并断言只有一份，不看「最近一次请求」。写法见 `test/k255-delivery-cards-render.test.mjs` 的 `decide()`。
18. **两帧读数相同不等于已经静止**（#571）：负载高时两次 `requestAnimationFrame` 可能带同一个时刻，动画在它们之间一步都没走。减少动态效果时每个元素都有 0.01 ms 过渡，改宽度后会连续两次读到旧宽度。要等 `document.timeline.currentTime` 也前进了才算数。优先用 `test/helpers/page-at-rest.mjs` 的 `still` / `look` / `tap`，它们已经处理，守护用例见 `test/k571-page-at-rest.test.mjs`。
19. **点真实坐标前，先等没有请求在途**（#579）：`waitCssSettled` 和两帧稳定只说明「现在没动」。随后到的应答会把下面的内容整体推走，量好的坐标就点到了别的元素上，之后等多久都等不到结果，看起来却像超时太短。页面刚打开、刚切换时用 `page-at-rest.mjs` 的 `still('true', 数据已到的条件)`，再 `tap`。不要加长超时，也不要重复点击。
20. **一次断言多处数字前，先等各路应答都到**（#579）：同一次操作后，许愿台列表、顶栏计数和侧栏各自请求，先后不定。等到其中一处变了就断言其余几处，会读到中间状态。同样用 `still()` 等到没有请求在途，断言原样保留，不要把期望值写进等待条件。顶栏比主体先画出来，「页面已打开」要看 `.ic-shell[data-ic-ready="true"]`。
21. **偶发失败先放大时序，再改代码**（#579）：在页面脚本里包一层 `fetch` 和 `EventSource`，让每个应答随机晚到 0～800 ms、事件晚到 600 ms，几轮就能把几十次全量才出一次的竞态逐个逼出来，比加 CPU 负载有效。同一个等待轮询超过 12 秒时存下截图、最近的点击落点和请求时间线，点偏了一眼就能看出来。改完在同样的延迟下重跑。
