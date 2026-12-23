/**
 * DeepSeek web chats for DSH — Host half.
 *
 * The DeepSeek account already signed in to DSH is reused to request the
 * account's chat-history export. This plugin caches that export and exposes a
 * single read-only `deepseek_web` tool to list, search and read conversations.
 * No separate DeepSeek website login or cookie is needed.
 *
 * @module @local/dsh-deepseek-web
 */
import { ZipArchive } from './lib/zip.js'
import {
  readConversation,
  readExportHeader,
  renderMessage,
  searchConversation,
  toIso,
  tokenizeQuery,
} from './lib/chats.js'
import { DeepseekWebStore, cacheMetaView, normalizeSettings } from './lib/store.js'

export const inject = ['tools']

function jsonText(value) {
  return JSON.stringify(value, null, 2)
}

function cleanTitle(value) {
  const title = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (title === '') return '（无标题）'
  return title.length > 200 ? `${title.slice(0, 199)}…` : title
}

function integerArg(value, fallback, minimum, maximum, label) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} 必须是 ${minimum}–${maximum} 的整数`)
  }
  return value
}

function booleanArg(value, fallback, label) {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new Error(`${label} 必须是布尔值`)
  return value
}

function stringArg(value, fallback, label) {
  if (value === undefined) return fallback
  if (typeof value !== 'string') throw new Error(`${label} 必须是字符串`)
  return value
}

function cacheInfo(cache) {
  return cacheMetaView(cache.meta)
}

async function openArchive(cache, settings, fn) {
  const archive = await ZipArchive.open(cache.archivePath, { maxEntryBytes: settings.maxEntryBytes })
  try {
    return await fn(archive)
  } finally {
    await archive.close()
  }
}

function queryOptions(args, store, signal) {
  return {
    signal,
    refresh: booleanArg(args.refresh, false, 'refresh'),
    waitSeconds: integerArg(args.waitSeconds, store.settings.syncWaitSeconds, 0, 600, 'waitSeconds'),
  }
}

async function runList(args, exec, store, settings) {
  const query = stringArg(args.query, '', 'query').trim()
  const terms = tokenizeQuery(query)
  const limit = integerArg(args.limit, 20, 1, 50, 'limit')
  const offset = integerArg(args.offset, 0, 0, 1_000_000, 'offset')
  const { cache, pendingRefresh } = await store.ensureCache(queryOptions(args, store, exec?.signal))
  return openArchive(cache, settings, async (archive) => {
    const header = await readExportHeader(archive)
    let entries = header.entries
    if (terms.length > 0) {
      entries = entries.filter((entry) => {
        const title = entry.title.toLowerCase()
        return terms.every((term) => title.includes(term))
      })
    }
    const total = entries.length
    const page = entries.slice(offset, offset + limit)
    const data = {
      cache: cacheInfo(cache),
      ...(query === '' ? {} : { query, terms }),
      total,
      offset,
      returned: page.length,
      hasMore: offset + page.length < total,
      items: page.map((entry) => ({
        id: entry.id,
        title: cleanTitle(entry.title),
        pinned: entry.pinned,
        updatedAt: toIso(entry.updatedAt),
        insertedAt: toIso(entry.insertedAt),
        messageCount: entry.messageCount,
      })),
      ...(pendingRefresh === true ? {
        syncPending: true,
        note: '刷新仍在 DeepSeek 服务端进行；以上是上一次导出的缓存，稍后可用相同参数重试。',
      } : {}),
      ...(header.skippedIndexRows > 0 ? { skippedIndexRows: header.skippedIndexRows } : {}),
      ...(page.length === 0 && total > 0 ? { note: 'offset 超出了结果范围。' } : {}),
      ...(total === 0 ? { note: query === '' ? '缓存里没有对话。' : '没有标题包含全部关键词的对话。' } : {}),
    }
    return jsonText(data)
  })
}

async function runSearch(args, exec, store, settings) {
  const rawQuery = stringArg(args.query, undefined, 'query')
  if (rawQuery === undefined || rawQuery.trim() === '') {
    throw new Error('action=search 需要 query（至少一个关键词，空格分隔表示同时出现）。')
  }
  const query = rawQuery.trim()
  const terms = tokenizeQuery(query)
  if (terms.length === 0) throw new Error('query 里没有可搜索的关键词。')
  const limit = integerArg(args.limit, 10, 1, 50, 'limit')
  const offset = integerArg(args.offset, 0, 0, 1_000_000, 'offset')
  const { cache, pendingRefresh } = await store.ensureCache(queryOptions(args, store, exec?.signal))
  return openArchive(cache, settings, async (archive) => {
    const header = await readExportHeader(archive)
    const matched = []
    let skippedConversations = 0
    for (const entry of header.entries) {
      exec?.signal?.throwIfAborted()
      let conversation
      try {
        conversation = await readConversation(archive, entry.id)
      } catch (error) {
        exec?.signal?.throwIfAborted()
        skippedConversations++
        continue
      }
      const result = searchConversation(conversation, terms)
      if (result === null) continue
      matched.push({
        id: entry.id,
        title: cleanTitle(conversation.title || entry.title),
        updatedAt: toIso(conversation.updatedAt ?? entry.updatedAt),
        messageCount: entry.messageCount,
        titleMatched: result.titleMatched,
        matchCount: result.matchCount,
        matches: result.matches,
      })
    }
    const total = matched.length
    const page = matched.slice(offset, offset + limit)
    return jsonText({
      cache: cacheInfo(cache),
      query,
      terms,
      total,
      offset,
      returned: page.length,
      hasMore: offset + page.length < total,
      items: page,
      ...(pendingRefresh === true ? {
        syncPending: true,
        note: '刷新仍在 DeepSeek 服务端进行；以上是上一次导出的缓存，稍后可用相同参数重试。',
      } : {}),
      ...(skippedConversations > 0 ? { skippedConversations } : {}),
      ...(header.skippedIndexRows > 0 ? { skippedIndexRows: header.skippedIndexRows } : {}),
      ...(page.length === 0 && total > 0 ? { note: 'offset 超出了结果范围。' } : {}),
      ...(total === 0 ? { note: '没有命中这些关键词的对话。' } : {}),
    })
  })
}

async function runGet(args, exec, store, settings) {
  const id = stringArg(args.id, undefined, 'id')
  if (id === undefined || id.trim() === '') throw new Error('action=get 需要 id（来自 list 或 search 的结果）。')
  const messageStart = integerArg(args.messageStart, 1, 1, 1_000_000_000, 'messageStart')
  const messageLimit = integerArg(args.messageLimit, 20, 1, 100, 'messageLimit')
  const maxChars = integerArg(args.maxChars, 60_000, 1_000, 200_000, 'maxChars')
  const includeThinking = booleanArg(args.includeThinking, false, 'includeThinking')
  const includeToolCalls = booleanArg(args.includeToolCalls, false, 'includeToolCalls')
  const { cache, pendingRefresh } = await store.ensureCache(queryOptions(args, store, exec?.signal))
  return openArchive(cache, settings, async (archive) => {
    const header = await readExportHeader(archive)
    const indexEntry = header.entries.find((entry) => entry.id === id)
    if (indexEntry === undefined) {
      throw new Error(`导出包里没有 id 为 ${id} 的对话；用 action=list 或 action=search 查看可用 id。`)
    }
    const conversation = await readConversation(archive, id)
    const total = conversation.messages.length
    if (messageStart > total) {
      throw new Error(`messageStart=${messageStart} 超出了对话总消息数 ${total}。`)
    }
    const page = conversation.messages.slice(messageStart - 1, messageStart - 1 + messageLimit)
    const title = cleanTitle(conversation.title || indexEntry.title)
    const updatedAt = toIso(conversation.updatedAt ?? indexEntry.updatedAt)
    const pinned = conversation.pinned || indexEntry.pinned
    const lines = [
      `# ${title}`,
      '',
      `- ID: ${id}`,
      `- 更新时间: ${updatedAt ?? '未知'}`,
      `- 导出时间: ${new Date(cache.meta.exportedAt).toISOString()}`,
      `- 分支消息: ${total} 条（消息树共 ${conversation.totalMessageCount} 条）`,
      ...(pinned ? ['- 置顶: 是'] : []),
      ...(pendingRefresh === true ? ['- 提示: 刷新仍在进行，以下为上一次导出的缓存'] : []),
      '',
    ]
    let text = lines.join('\n')
    let shown = 0
    let omittedByChars = false
    let truncatedMessage = false
    for (const [position, message] of page.entries()) {
      const index = messageStart + position
      const block = renderMessage(message, index, { includeThinking, includeToolCalls })
      const candidate = `${text}\n${block}`
      if (candidate.length > maxChars) {
        if (shown === 0) {
          const room = Math.max(0, maxChars - text.length - 30)
          text += `\n${block.slice(0, room)}${room < block.length ? '\n…（本条消息超过 maxChars，已截断）' : ''}`
          shown = 1
          truncatedMessage = room < block.length
        } else {
          omittedByChars = true
        }
        break
      }
      text = candidate
      shown++
    }
    if (truncatedMessage) {
      text += '\n\n> 本条消息超过 maxChars 上限，已截断；可提高 maxChars 或减小 messageLimit 后再读。\n'
    }
    if (omittedByChars) {
      text += '\n\n> 本次已达到 maxChars 上限；可提高 maxChars 或减小 messageLimit。\n'
    }
    const nextStart = messageStart + shown
    if (nextStart <= total) {
      text += `\n> 还有消息未显示：用 messageStart=${nextStart} 继续（messageLimit=${messageLimit}）。\n`
    }
    return text
  })
}

async function runSync(args, exec, store) {
  const waitSeconds = integerArg(args.waitSeconds, store.settings.syncWaitSeconds, 0, 600, 'waitSeconds')
  const result = await store.sync({ signal: exec?.signal, waitSeconds })
  if (result.synced) {
    return jsonText({
      ...result,
      cacheDirectory: store.settings.cacheDirectory,
    })
  }
  const existing = await store.readCache()
  return jsonText({
    ...result,
    cacheDirectory: store.settings.cacheDirectory,
    existingCache: existing === null ? null : cacheInfo(existing),
    hint: 'DeepSeek 仍在生成导出，导出会在服务端继续；稍后再次调用 deepseek_web action=sync。',
  })
}

/**
 * Mount the plugin.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis context.
 * @param {Record<string, unknown>} [config] - plugin row config.
 */
export function apply(ctx, config = {}) {
  const settings = normalizeSettings(config)
  const store = new DeepseekWebStore(ctx, settings)

  const definition = {
    name: 'deepseek_web',
    description:
      '只读访问与 DSH 登录账号同步的 DeepSeek 网页端（chat.deepseek.com）聊天记录，不需要单独登录网页端。' +
      'action=status 查看登录与缓存；sync 向 DeepSeek 请求最新导出；list 列出对话（可按标题过滤）；search 搜索对话正文；get 按 id 分页读取对话（可选思考/工具过程）。' +
      '首次查询没有缓存时会自动同步；之后读本地快照，网页端有新聊天时先 sync 或传 refresh=true。切换登录后缓存自动失效。缓存含完整聊天内容，保存在 DSH 主目录的 cache/dsh-deepseek-web。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'sync', 'list', 'search', 'get'],
          description: '要执行的操作。status：查看登录和缓存状态；sync：刷新最新导出；list：列出对话；search：全文搜索；get：读取一条对话。',
        },
        query: {
          type: 'string',
          description: 'list：按标题过滤（空格分隔的词需全部出现）；search：搜索对话正文（空格分隔的词需全部出现）。',
        },
        id: {
          type: 'string',
          description: 'get：对话 id，来自 list 或 search 的结果。',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'list 和 search 每页最多返回多少条对话；list 默认 20，search 默认 10。',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          description: 'list 和 search 从第几条结果开始，默认 0。',
        },
        refresh: {
          type: 'boolean',
          description: 'list/search/get 查询前先向 DeepSeek 请求最新导出；默认 false。没有缓存时无论是否设置都会自动同步。',
        },
        waitSeconds: {
          type: 'integer',
          minimum: 0,
          maximum: 600,
          description: '同步时最多等待 DeepSeek 生成导出多少秒；默认使用插件配置的 syncWaitSeconds（60）。超时后导出仍在服务端继续。',
        },
        messageStart: {
          type: 'integer',
          minimum: 1,
          description: 'get：从对话分支的第几条消息开始，1 表示第一条，默认 1。',
        },
        messageLimit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'get：本次最多读取多少条消息，默认 20。',
        },
        maxChars: {
          type: 'integer',
          minimum: 1000,
          maximum: 200000,
          description: 'get：返回文本的最大字符数，默认 60000。超出时会截断并提示继续读取的位置。',
        },
        includeThinking: {
          type: 'boolean',
          description: 'get：是否包含 DeepSeek 的思考过程（THINK 片段），默认 false。',
        },
        includeToolCalls: {
          type: 'boolean',
          description: 'get：是否包含网页搜索、打开网页和阅读链接等工具过程，默认 false。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      const action = args?.action
      if (typeof action !== 'string' || !['status', 'sync', 'list', 'search', 'get'].includes(action)) {
        throw new Error('action 必须是 status、sync、list、search 或 get')
      }
      if (action === 'status') return jsonText(await store.status())
      if (action === 'sync') return runSync(args, exec, store)
      if (action === 'list') return runList(args, exec, store, settings)
      if (action === 'search') return runSearch(args, exec, store, settings)
      return runGet(args, exec, store, settings)
    },
  }

  ctx.effect(() => ctx.tools.register(definition), 'deepseek-web: tool')
  ctx.effect(() => async () => {
    store.abortSync()
    await store.syncTask?.catch(() => {})
  }, 'deepseek-web: stop sync on unload')
}
