# DeepSeek 网页聊天（DSH 插件）

让 DSH 的 agent 通过 **当前已登录的 DeepSeek 账号**，只读查询 DeepSeek 网页端（chat.deepseek.com）的聊天记录。不需要单独登录网页端、导入 Cookie 或手动下载导出包；账号与 DSH 账号保持同步。

插件提供一个 `deepseek_web` 工具。首次查询会自动向 DeepSeek 请求聊天记录导出并缓存到本机；之后默认读取缓存。DeepSeek 网页端有新聊天时，调用 `action=sync`（或给 `list` / `search` / `get` 传 `refresh=true`）刷新缓存。

## 前置条件

- DSH 已挂载 DeepSeek 账号服务，并且已经在 **设置 → 账号与余额** 登录 DeepSeek 账号（使用 API Key 不算登录账号）。
- DSH 登录的这个 DeepSeek 账号就是网页端有聊天记录的账号。
- 代理、网络等需要能让 Host 访问 DeepSeek 的账号导出接口和签名下载地址。

未登录时工具会直接返回登录指引，不会尝试使用另一个账号。

## 工具

`deepseek_web` 只有一个工具，用 `action` 选择操作。全部只读。

| action | 作用 | 主要参数 |
|---|---|---|
| `status` | 查看 DeepSeek 登录是否可用、本地缓存是否存在、缓存属于哪个账号、导出时间；不访问网络 | 无 |
| `sync` | 向 DeepSeek 请求最新聊天记录导出，等待、下载并替换本地缓存 | `waitSeconds` |
| `list` | 按最近更新时间列出对话 | `query`（标题过滤）、`limit`、`offset`、`refresh`、`waitSeconds` |
| `search` | 在对话正文中搜索关键词，返回命中的对话和消息片段 | `query`（必填，空格分隔表示全部出现）、`limit`、`offset`、`refresh`、`waitSeconds` |
| `get` | 按对话 id 读取消息，支持消息分页和字符数上限 | `id`、`messageStart`、`messageLimit`、`maxChars`、`includeThinking`、`includeToolCalls`、`refresh`、`waitSeconds` |

示例（由 agent 调用）：

```json
{ "action": "status" }
{ "action": "list", "query": "物理", "limit": 20 }
{ "action": "search", "query": "物理化学 作业", "limit": 10 }
{ "action": "get", "id": "<对话 id>", "messageStart": 1, "messageLimit": 20, "includeThinking": true }
{ "action": "sync", "waitSeconds": 60 }
```

### 查询与缓存语义

- `list` / `search` / `get` 优先使用本地缓存。
- 本地没有缓存、或缓存属于另一个 DeepSeek 登录时，会自动同步一次当前账号的导出；如果此时 DeepSeek 还没生成完，工具会返回“仍在生成”的错误，稍后重试即可。
- `refresh=true` 会先同步。同步还没完成时，若已有当前账号的旧缓存，会在结果里带 `syncPending: true` 并继续返回旧缓存；若没有可用缓存则报错。
- `search` 的多个关键词需全部出现在同一对话的标题或正文里（可以分散在不同消息），按最近更新时间返回命中对话；每个对话最多附 3 条正文片段。
- `get` 只读取当前分支：以导出中的 `current_message_id` 为准，缺失时取最大消息 id。`messageStart` 从 1 开始；消息编号对应分支中的消息序号。`includeThinking` 和 `includeToolCalls` 默认关闭，开启后会多返回思考过程、网页搜索、打开网页和阅读链接；用户消息里的附件名称和大小始终显示。
- `maxChars` 默认 60000，达到上限时截断并给出下一次 `messageStart` 提示。

## 账号同步与隐私

- 导出请求使用 DSH 账号服务 `openChatHistoryExport()` 和当前 DeepSeek 账号的授权，不读取也不打印 Cookie、令牌或导出包中的 `user.json`。
- 本地缓存按 **当前账号授权的指纹** 绑定。切换 DSH 的 DeepSeek 登录后，旧缓存不会被继续用于查询；下一次查询会自动为新账号同步并替换缓存。
- 缓存目录默认为 `$DSH_HOME/cache/dsh-deepseek-web`（当前环境是 `/root/.dsh/cache/dsh-deepseek-web`），目录权限 700、文件权限 600。缓存是 DeepSeek 导出的原始 ZIP（`archive.zip`）和少量元数据（`meta.json`）。ZIP 里保留导出包自带的 `user.json`、图片等全部条目；插件只读取 `manifest.json`、`chat_session_index.json` 和 `chat_sessions/*.json`，不读取 `user.json`，也不展示附件内容。需要彻底移除聊天和账号数据副本时，删除这个缓存目录。
- 缓存在停用或卸载插件后仍然保留。要清除聊天记录副本，停用插件后删除上述缓存目录即可。
- 工具输出中的聊天内容会进入当前会话日志；这是 agent 读取记录所必需的。

## 配置

`cordis.patch.yml` 的 `deepseek-web` 行支持以下配置；不写时使用默认值。

| 字段 | 默认值 | 说明 |
|---|---|---|
| `cacheDirectory` | `$DSH_HOME/cache/dsh-deepseek-web` | 缓存目录。随包 patch 显式设置为 DSH 主目录下的 `cache/dsh-deepseek-web` |
| `maxArchiveBytes` | `1073741824`（1 GiB） | 允许下载的导出 ZIP 最大字节数。DeepSeek 服务端上限为 5 GiB |
| `maxEntryBytes` | `268435456`（256 MiB） | 单个 ZIP 条目解压后的最大字节数 |
| `syncWaitSeconds` | `60` | 未显式传 `waitSeconds` 时，等待 DeepSeek 完成导出的最长时间；最多 600 秒 |
| `pollIntervalMs` | `2000` | 轮询导出任务的间隔，200–60000 毫秒 |

导出 ZIP 可能很大；修改 `maxArchiveBytes` 前请确认 DSH 缓存所在磁盘有足够空间。

## 安装

在 DSH 工作区里交给 agent，或使用插件管理器：

```text
plugin_manager action=install_bundle target=/root/dsh/dsh-deepseek-web
```

也可以在 **设置 → 插件** 里通过「添加插件」选择本地目录 `/root/dsh/dsh-deepseek-web`。安装后插件行 id 为 `deepseek-web`。

安装完成后，直接让 agent 查询即可，例如：

> 用 deepseek_web 看看 DeepSeek 网页端最近聊了什么。
>
> 搜索我在 DeepSeek 网页端关于「物理化学」的聊天。

## 行为与限制

- **快照**：查询的是最近一次导出，不是网页端的实时页面。网页端有新内容后需要 `sync` / `refresh=true`。
- **导出频率**：DeepSeek 可能拒绝短时间内的新导出，此时会复用最近一次已完成的导出；结果里的导出时间仍是那次导出的时间。
- **只读**：不会发送消息、修改或删除网页端聊天，也不会创建 DSH 会话。需要把聊天导入成 DSH 会话时，请使用 DSH 自带的「导入 DeepSeek 聊天」设置。
- **分支**：只暴露 `current_message_id` 指向的分支（或最大消息 id 的回退分支），其他重试分支不显示。
- **格式**：只接受 DeepSeek 导出的 `export_format_version: 3`；DeepSeek 改动导出结构后可能需要更新解析。
- **搜索范围**：搜索标题和正文（用户消息与 DeepSeek 的回复）；默认不搜索思考过程或工具记录。`get` 可按需显示这些过程。
- **附件**：工具只显示导出里的图片/文件名称和大小；原始导出 ZIP 仍可能包含附件文件，但插件不会使用它们。
- **服务端变化**：依赖 DSH 账号服务的 `openChatHistoryExport()` 接口。账号服务不存在或版本不支持时，工具会明确报错。
- **无 Web UI**：本插件只有 Host 工具，没有侧边栏面板；通过 agent 对话使用。

## 文件

| 路径 | 作用 |
|---|---|
| `index.js` | Host 入口，注册 `deepseek_web` 工具并分发 action |
| `lib/store.js` | 账号绑定、导出请求/轮询/下载、缓存读写和状态 |
| `lib/zip.js` | 零依赖只读 ZIP 解析器（central directory、ZIP64、stored/deflate、CRC） |
| `lib/chats.js` | 导出索引、当前分支选择、正文搜索、Markdown 渲染 |
| `cordis.patch.yml` | 插件行与缓存目录配置 |
| `locale/{zh,en}.json` | 插件管理器标题与说明 |
| `icon.svg` | 双聊天气泡图标 |
| `test/` | 离线测试（合成导出 ZIP + 假的 DeepSeek 账号/下载） |

## 测试

```bash
cd /root/dsh/dsh-deepseek-web
node --test test/*.test.mjs
```

测试覆盖：ZIP 读取与导出索引校验、当前分支选择、标题/正文搜索与多词匹配、消息 Markdown 渲染、缓存命中不重复导出、切换登录后自动失效并重新同步、导出未完成时的等待/报错，以及缺少账号服务时的提示。测试不访问真实 DeepSeek 接口；需要系统有 `zip` 命令来生成合成导出包。
