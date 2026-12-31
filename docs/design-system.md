# WishRun 双端视觉规范

桌面和手机共用 [设计变量](../frontend/src/styles/tokens.css) 与 [组件样式](../frontend/src/styles/app.css)。[主题选择](../frontend/src/lib/theme.js) 提供月青、星岚、素笺、玄墨和晴蓝，每套均有亮暗模式。月青为默认。修改色值时同步两份 README 的品牌表，组件通过语义变量取色。

## 从变量到界面

| 用途 | 变量 | 应用 |
| --- | --- | --- |
| 底色 | `--surface-base`、`--surface-panel`、`--surface-canvas`、`--surface-raised` | 顶栏与对话底板、侧栏与抽屉、看板画布、卡片与表单依次取色。普通分隔线用 `--border-subtle`，卡片用 `--border-default`。 |
| 强调 | `--accent-block` 配 `--text-on-accent`，`--accent-soft` 配 `--text-accent` | 用户消息与底栏选中图标使用实底。导航行和标签使用浅底，保留文字和位置标记。主操作使用 `--action-primary` 与 `--action-primary-text`。 |
| 输入与进度 | `--text-placeholder`、`--border-field`、`--border-indicator` | 占位文字用不透明次级字色。字段边线、关闭的开关和未开始的空心刻度共用指示色，由次级字色 84% 与内容面 16% 混合。 |
| 状态 | `--status-todo/info/current/warn/danger` 及对应背景 | 阶段文字与列归属沿用 [看板定义](../frontend/src/lib/api.js)。待验收卡在 `--surface-review` 与 `--border-review` 上保留阶段签。悬停使用 `--surface-record-hover`。计数用等宽数字。 |
| 字体 | `--font-display`、`--font-ui`、`--font-mono` | 内容页标题和新话题引导用衬线体。手机导航标题、启动提示、表单和阅读正文用无衬线体。代码使用等宽字。均从本机字体栈回退。 |
| 行高 | `--line-title`、`--line-label`、`--line-reading` | 主标题 1.25，标签 1.5，对话与摘要 1.6。 |
| 间距 | `--page-gutter`、`--gap-section`、`--gap-card` | 普通内容页两侧桌面 32、手机 16。常规设置分组间距桌面 24、手机 16。列表卡间距 12，紧凑列与手机看板 8。 |
| 圆角 | `--radius-xs/sm/md`、`--radius-record`、`--radius-group`、`--radius-card` | 阶段签 6，小按钮 8，常规按钮和输入域 10，记录卡与气泡 12，泳道、输入区与设置分组 16，弹窗外壳 18。 |
| 层次 | `--shadow-control`、`--shadow-primary-button`、`--shadow-floating`、`--shadow-modal` | 重复卡片以留白和边线区分。主按钮保留轻微明暗，底栏、菜单、通知和弹窗按浮层取影。暗色使用独立的表面亮度与阴影。 |
| 图形 | `--icon-detail`、`--icon-tool`、`--icon-nav` | 辅助标记 12，常用工具 16，主导航 20。引擎标识走 [EngineLogo](../frontend/src/components/EngineLogo.jsx) 本地图形与原有回退。独立引导保留星环，已有对话在空闲时用平底。 |

尺寸单位为 CSS 像素。六级字号 `--fs-xs/sm/md/lg/xl/2xl` 依次为 12、13、14、16、18、24，分别用于元信息、控件、正文、分组、弹窗和主标题。手机任务输入框正文 16，占位提示 14。

## 组件与适配

- 宽度超过 860 时使用侧栏和顶栏。手机使用抽屉、页头和底栏，知识库和设置从「更多」进入。手机看板按列切换，桌面紧凑列仍按看板容器宽度适配。知识库记录和任务卡共用记录圆角，设置常规内容区最大宽度 820。
- 桌面端可以在设置里把界面比例调到 75%–125%，每档 5%。样式照 100% 的尺寸写 px，构建时由 [ui-scale-css.js](../frontend/src/lib/ui-scale-css.js) 接上比例，新规则不用另外处理。`tokens.css` 新增尺寸变量时，在 `app.css` 开头补上同名的比例值。图片不跟着比例变，新的图片容器要加进 `UNSCALED`。默认的 100% 和手机端就是上面写的尺寸，最小 12。只有用户选了更小的比例，最小字号才会降到 11。
- 焦点沿用全局 `:focus-visible` 的 2px 轮廓。带外框的搜索和数值输入由外框代画。普通字段和这些外框聚焦时让原边线透明，偏移为 0，避免轮廓有一半覆盖较深的静态边线。编辑器由原有外框标记焦点。
- 项目提交使用 [BusyButton](../frontend/src/components/BusyButton.jsx)。保存和克隆各用原有提示，等待期间保留按钮宽度和键盘焦点。通知沿用 [ToastStack](../frontend/src/components/ToastStack.jsx)。对话更新、滚动定位和底栏滑块沿用原组件。

## 复核方式与边界

[双端渲染测试](../test/k546-design-system.test.mjs) 在隔离内核中打开同一组合成数据。1440×900 和 390×844 各跑亮暗两种模式，覆盖引导、对话、看板、任务表单、记忆、文档、设置及手机抽屉。逐页检查页面宽度、本地资源和关键组件样式。五套配色另查代表性文字与占位提示至少 4.5∶1、字段内外边界至少 3∶1。焦点像素由 [键盘与焦点测试](../test/k457-unslop-a11y-focus.test.mjs) 单独验证。

截图使用中文月青。其他配色检查选定控件，项目按钮另测中英文等待和失败重试。覆盖范围不含全站所有弹层、逐项读屏、200% 缩放或实体手机软键盘。
