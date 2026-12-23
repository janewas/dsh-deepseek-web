# DeepSeek 网页聊天（DSH 插件）

让 DSH 的 agent **在线**访问 DeepSeek 网页端（chat.deepseek.com）：实时获取对话列表、使用网页端自己的全文搜索、按需读取一条对话的完整消息。

- **不下载导出包，不建立聊天缓存。** 每次 `list` / `search` / `get` 都是对 chat.deepseek.com 的在线请求；读取到的内容会作为工具结果进入当前会话记录。
- **账号跟 DSH 走。** 以 DSH 当前登录的 DeepSeek 账号 ID 为准；插件把本机 DeepSeek Android App 中同一账号的网页登录态同步过来，并调用网页端接口验证账号一致。
- **只读。** 不发消息、不改标题、不删除对话。

## 快速开始

1. 确保 DSH 已在 **设置 → 账号与余额** 登录 DeepSeek 账号；同时手机上的 **DeepSeek App** 也登录这个账号。自动导入依赖本机 Termux SSH 通道和 root；不可用或 App 不是当前账号时，用 `login` + `tokenFile` 手动提供。
2. 直接对 agent 说：

   > 用 deepseek_web 在线看看我 DeepSeek 网页端最近的聊天。
   >
   > 在 DeepSeek 网页端搜索「物理化学」相关的聊天。
   >
   > 读一下 DeepSeek 网页端对话 `<id>` 的第 1 到 20 条消息。

第一次查询时，如果还没有网页登录态，插件会自动从本机 DeepSeek App 导入并验证；之后的查询直接使用已经保存的网页登录态。登录失效时，下一次查询会自动重新导入一次。

> 为什么需要同步一次：DSH 保存的是 DeepSeek **Platform** 授权，而 chat.deepseek.com 使用独立的 **userToken**。把 DSH 的 Platform 授权直接发给 chat.deepseek.com 会返回 `40003 INVALID_TOKEN`，这是实测结果。所以插件读取的是同一账号在 DeepSeek App 里的网页登录态，而不是复用 Platform 授权。

## 工具

一个工具 `deepseek_web`，用 `action` 选择操作。全部为在线只读。

| action | 作用 | 主要参数 |
|---|---|---|
| `status` | 查看 DSH 账号、网页登录态、账号是否一致，并在线验证网页登录态 | 无 |
| `login` | 同步/更新网页登录态。默认从本机 DeepSeek App 导入当前 DSH 账号；也可以传入 `tokenFile` | `tokenFile` |
| `logout` | 删除本插件保存的网页登录态，并暂停自动导入，直到再次 `login`；不会退出 DSH 或 DeepSeek App | 无 |
| `list` | 在线列出最近对话；`query` 只过滤标题（空格分隔的词需全部出现） | `query`、`limit`、`offset` |
| `search` | 在线搜索网页端消息正文和标题，返回命中的对话和消息片段 | `query`（必填）、`limit`、`includeThinking` |
| `get` | 在线读取一条对话的消息 | `id`、`messageStart`、`messageId`、`messageLimit`、`maxChars`、`includeThinking`、`includeToolCalls` |

调用示例：

```json
{ "action": "list", "query": "物理", "limit": 10 }
{ "action": "search", "query": "物理化学 作业", "limit": 5 }
{ "action": "get", "id": "<对话 id>", "messageStart": 1, "messageLimit": 20, "includeThinking": true }
{ "action": "get", "id": "<对话 id>", "messageId": 12 }
```

### 在线行为

- **list**：调用网页端的对话列表接口，按最近更新时间倒序返回。标题过滤会按网页游标继续向后翻页，最多扫描 30 页（3000 个对话）；返回数之外还有结果时 `hasMore` 为真。在线列表接口不提供可靠的总数，所以结果里没有 `total`。
- **search**：先让网页端准备搜索索引，再读取网页端的 SSE 搜索结果流。结果按对话分组，每个对话最多保留 3 条消息片段；`limit` 限制返回的对话数。默认跳过思考内容（`is_think`），`includeThinking=true` 时一并返回。若正文命中不足 `limit` 个对话，插件还会实时翻对话列表，补上标题包含这些关键词的对话（标记 `titleMatched: true`，没有消息片段）；正文命中排在标题命中之前。
- **get**：请求对话的在线历史，按 `current_message_id` 跟随父节点还原网页当前显示的分支。`messageStart` 从 1 开始；`messageId`（搜索结果里的那条消息）存在时从该消息开始，优先于 `messageStart`。`includeThinking` / `includeToolCalls` 默认关闭，开启后显示思考过程、网页搜索、打开网页和阅读链接；附件只显示文件名和大小。`maxChars` 默认 60000，超过时会截断，并提示继续读取的位置。
- **status / login / logout**：`status` 会用网页端 `/api/v0/users/current` 检查登录态是否仍然有效，并显示自动导入是否已暂停；`login` 在写入前验证 userToken 属于当前 DSH 账号，成功后恢复自动导入；`logout` 删除 DSH 凭据库里的 `dsh-deepseek-web/session` 记录，并写入暂停自动导入的标记。

## 账号同步与登录来源

- 插件通过 DSH 的 `deepseekAccount.getPlatformSession()` 取得当前 DSH 账号 ID，缺少时再读 `getDeviceIdentity()`。插件不会主动调用 Platform 的资料接口，也不会把 Platform 授权发给 chat.deepseek.com。
- 自动导入在手机本机进行：经 `ssh termux` 进入 Termux，再用 `/system/bin/su` 读取 DeepSeek App 的 MMKV 登录文件，提取其中 `id` 等于当前 DSH 账号的 `token`。文件内容只经过 Host 进程内存，不写日志、不出现在工具结果里。
- 导入的 token 会立刻请求 `https://chat.deepseek.com/api/v0/users/current` 验证；返回账号 ID 必须等于 DSH 账号 ID，才会保存到 DSH 凭据库。
- 如果 DSH 切换了 DeepSeek 账号，本地保存的网页登录态会因为账号 ID 不一致而失效；下一次查询或 `login` 会自动查找 App 里对应新账号的登录态。App 还停留在旧账号时，登录会失败并提示先让 App 与 DSH 使用同一个账号。
- `logout` 会暂停自动导入，因此退出后下一次查询不会静默重新读取 App。再次调用 `login` 才会恢复；如果想永久禁止自动读取 App，把配置里的 `appImport` 设为 `false`。
- 网页接口返回 `40002` / `40003` 时，当前查询会清掉旧 token、从 App 重新导入一次并重试一次；仍失败则提示重新登录。
- 可关闭自动导入（`appImport: false`），改用 `login` 的 `tokenFile`。

### 手动提供 userToken

如果自动导入不可用，可以从 chat.deepseek.com 的 localStorage 复制 `userToken`，保存到一个仅本人可读的文件（建议 `chmod 600`），然后调用：

```json
{ "action": "login", "tokenFile": "/path/to/token.txt" }
```

支持三种文件内容：单独的 token、localStorage 的 JSON（`{"value":"..."}`），或 `userToken: ...`。插件读取并验证账号后写入凭据库；token 不会出现在工具结果里。用完建议删除这个临时文件。

## 隐私与权限

- 网页 userToken 只保存在 DSH 凭据库的 `dsh-deepseek-web/session` 记录里（`.credentials.yaml`，权限由 DSH 凭据存储管理）。`status`、`login`、`list`、`search`、`get` 都不会返回它。
- 自动导入需要：本机 Termux SSH 通道（SSH 别名默认 `termux`）和 root（默认 `/system/bin/su`）。关闭 `appImport` 后插件不会读取 App 数据。
- 插件不下载官方聊天记录导出包，也不在磁盘上缓存聊天记录。聊天内容只在一次调用的响应中传给 agent，因此会进入当前会话日志；这是让 agent 读取记录的必然结果。
- `logout` 只清除本插件的网页登录态并暂停自动导入，不撤销 DeepSeek App 或 DSH 的登录；再次 `login` 会恢复自动导入。

## 配置

`cordis.patch.yml` 的 `deepseek-web` 行支持以下配置。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `deviceSshHost` | `termux` | 读取 DeepSeek App 登录态使用的 SSH 别名（来自 `~/.ssh/config`） |
| `appImport` | `true` | 是否允许从本机 DeepSeek App 自动导入网页登录态 |
| `appTokenPath` | `/data/data/com.deepseek.chat/files/mmkv/mmkv.default` | DeepSeek App 保存登录态的 MMKV 文件 |
| `suPath` | `/system/bin/su` | 在 Termux 侧取得 root 的 `su` 路径 |
| `requestTimeoutMs` | `30000` | 单次网页请求超时，5000–120000 毫秒 |

## 安装

```text
plugin_manager action=install_bundle target=/root/dsh/dsh-deepseek-web
```

或在 **设置 → 插件** 里「添加插件」选择本地目录 `/root/dsh/dsh-deepseek-web`。插件行 id 为 `deepseek-web`。

## 行为与限制

- **网页登录凭据独立**：这是 DeepSeek 网页端的协议现实，不是设置问题。自动导入依赖同一台手机上已登录同一账号的 DeepSeek App；否则需要 `tokenFile`。
- **私有网页接口**：对话列表、全文搜索、历史消息都来自 chat.deepseek.com 的网站接口（`/api/v0/chat_session/fetch_page`、`/api/v0/index/prepare`、`/api/v0/index/query`、`/api/v0/chat/history_messages`）。这些接口不是公开 SDK，DeepSeek 改版后可能需要更新；也受网页端限流影响。
- **只读当前分支**：`get` 只展示 `current_message_id` 指向的分支。全文搜索可能返回其他分支的消息；此时 `messageId` 可能不在当前分支，`get` 会明确报错，让你改用 `messageStart`。
- **搜索结果有上限**：`search` 返回的对话数由 `limit` 限制，且最多 50；结果里同时计正文命中和标题命中。如果 `hasMore` 为真，可以缩小关键词再搜。
- **列表标题过滤**：最多向后扫描 3000 个对话；超过这个范围的旧对话没有参与标题过滤。`list` 不提供总数。
- **附件**：只显示名称和大小，不下载文件内容。
- **账户导出/导入**：本插件不负责把 DeepSeek 聊天导入成 DSH 会话，也不使用官方导出接口。

## 文件

| 路径 | 作用 |
|---|---|
| `index.js` | Host 入口：`deepseek_web` 工具、action 分发、在线列表分页 |
| `lib/api.js` | chat.deepseek.com 在线 API 客户端（JSON + SSE 解析） |
| `lib/token.js` | 从 DeepSeek App 的 MMKV 提取同一账号 token；tokenFile 解析 |
| `lib/session.js` | DSH 账号绑定、凭据库读写、App 导入校验、认证失效重试 |
| `lib/search.js` | 处理网页端全文搜索流，分组和限流 |
| `lib/render.js` | 当前分支选择、消息 Markdown 渲染、分页/截断 |
| `cordis.patch.yml` | 插件行与导入/超时配置 |
| `locale/{zh,en}.json` | 插件管理器标题与说明 |
| `icon.svg` | 两个聊天气泡图标 |
| `test/` | 26 个离线测试（假 fetch、假账号、假 App 登录数据） |

## 测试

```bash
cd /root/dsh/dsh-deepseek-web
node --test test/*.test.mjs
```

测试覆盖：网页列表游标、账号身份校验（忽略服务端回显 token）、认证错误不泄漏 token、历史接口绑定校验、SSE 分片解析与提前取消、当前分支选择、`get` 分页和长消息截断提示、搜索流分组/思考过滤/上限、标题补充命中、MMKV 账号隔离、tokenFile 解析、自动导入、认证失效重试一次、DSH 账号切换后的重新匹配、logout 后暂停自动导入、缺少 DSH 登录时的报错，以及工具层 `status/login/logout/list/search/get` 的完整调用。测试不访问真实 DeepSeek 接口，也不需要 root 或 DeepSeek App。
