# Server酱 通知通道

WishRun 的第二个外部通知通道是 [Server酱 Turbo](https://sct.ftqq.com/r/1000083)，它把任务事件推送到微信（服务号、企业微信等）。配置只需要一个 SendKey。

## 获取 SendKey

1. 打开 [https://sct.ftqq.com/r/1000083](https://sct.ftqq.com/r/1000083)，用微信扫码登录。
2. 进入「SendKey」页面复制密钥。Turbo 版的 SendKey 以 `SCT` 开头。
3. 在工作台「设置 → 通知 → Server酱」粘贴 SendKey，打开开关并保存，再点「测试发送」。

输入框也接受整条 `https://sctapi.ftqq.com/<SendKey>.send` 链接，内核会从中取出 SendKey。`sct.ftqq.com` 的网页地址、推荐链接以及 `sctp` 开头的 Server酱³ 密钥都会被拒绝，并返回 400 `NOTIFY_SENDKEY_INVALID`。

SendKey 等同推送凭证。它只保存在本机数据库 `settings.notifications_json` 中，界面和 `GET /api/notifications` 只回显 `SCT****`，投递记录与日志都不含 SendKey。泄露后请到 Server酱 控制台重置。

## 消息内容

- 发送地址：`https://sctapi.ftqq.com/<SendKey>.send`，方法 POST，`Content-Type: application/json;charset=utf-8`。
- `title`：事件名加卡片编号与标题，例如 `任务已合入 · #12 修复登录`。按字符截断到 32 个以内，超长时以 `…` 结尾，不会截出半个字。免费账号的微信卡片只显示标题。
- `desp`：Markdown 正文，包含项目、任务与阶段、事件摘要、累计次数、北京时间和看板链接，上限 32 KB。内容和飞书通道一样来自脱敏摘要，不包含原始错误、会话转写、规格正文或仓库路径。
- `short`：默认不发送。通过 `save-notifications` 传 `serverchan.short: true` 后附带事件摘要，用于 App 卡片预览。

Server酱 返回 `{ code, message, data: { pushid, readkey } }`。`code` 为 0 计为发送成功，否则计为拒收，`message` 去掉 SendKey 等敏感片段后显示在投递记录里。HTTP 错误和超时按通知通道的通用规则重试（1、2、4 秒）。

## 通道号

「消息通道」下拉框对应 Server酱 的 `channel` 参数：

| 选项 | `channel` | 说明 |
| --- | --- | --- |
| 不指定 | 不发送 | 使用 Server酱 网站「消息通道」页的设置，推荐 |
| 方糖服务号 | `9` | 微信服务号，零配置 |
| 企业微信应用消息 | `66` | 需先在 Server酱 控制台绑定企业微信自建应用 |
| 测试号 | `0` | 早期微信测试号通道 |

通过 RPC 保存时也可以传一到两个通道号，用竖线分隔，例如 `9|66`。其他通道（钉钉、飞书群机器人、Bark 等）请在 Server酱 网站上选择。

## 限制

- 不支持端到端加密。消息以明文经 Server酱 服务器转发到微信，请不要订阅含敏感内容的项目。内核只发送上面列出的摘要字段。
- 免费账号每天 5 条、每分钟 50 条，失败的请求也计数。建议只订阅「需你拍板」「部署待放行」等关键事件，并保留默认的 10 分钟聚合窗口。
- 只支持 Server酱 Turbo（`SCT` 开头的 SendKey），不支持 Server酱³ 的 `sctp` 密钥。

## 通用 Webhook 已下线

旧版本的第二个通道是通用 Webhook，发送本系统事件 JSON。它的报文结构与 Server酱 不同，因此不做自动迁移：

- 数据库中已有的 `webhook` 配置原样保留，不会再发送。
- 设置页 Server酱 面板顶部显示「通用 Webhook 已下线（旧配置已保留，不再发送）」。
- 调用 `test-notification` 时传 `channel: 'webhook'`，或保存时带 `webhook` 字段，返回 400 `NOTIFY_CHANNEL_RETIRED`。
