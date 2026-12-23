/**
 * DeepSeek web chats for DSH — Host half.
 *
 * All reads go live to chat.deepseek.com: the conversation list, the website's
 * full-text search stream, and individual conversation history. No chat export
 * is downloaded and no chat history is cached on disk.
 *
 * DSH's DeepSeek Platform grant is not accepted by chat.deepseek.com. Instead,
 * the signed-in DSH account id is compared with the live DeepSeek Android app
 * login, whose website userToken is imported (or supplied as a tokenFile), then
 * validated against the chat API. The token lives only in DSH's credential
 * store and is never printed.
 *
 * @module @local/dsh-deepseek-web
 */
import { DeepSeekSessionManager } from './lib/session.js'
import { normalizeTokenSettings } from './lib/token.js'
import {
  branchIndexOf,
  cleanTitle,
  renderConversationPage,
  requireSessionId,
  selectBranch,
  toIso,
} from './lib/render.js'
import { searchConversations } from './lib/search.js'

export const inject = ['tools']

const MAX_LIST_PAGES = 30
const LIST_PAGE_SIZE = 100

function jsonText(value) {
  return JSON.stringify(value, null, 2)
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

function normalizeSettings(config = {}) {
  const tokenSettings = normalizeTokenSettings(config)
  const requestTimeoutMs = integerArg(
    config.requestTimeoutMs,
    30_000,
    5_000,
    120_000,
    'requestTimeoutMs',
  )
  return { ...tokenSettings, requestTimeoutMs }
}

function titleTerms(query) {
  const terms = []
  const seen = new Set()
  for (const term of query.trim().toLowerCase().split(/\s+/)) {
    if (term === '' || seen.has(term)) continue
    seen.add(term)
    terms.push(term)
    if (terms.length === 10) break
  }
  return terms
}

function sessionCwd(exec) {
  return exec?.agent?.session?.header?.cwd ?? process.cwd()
}

/**
 * Read live list pages until one result page is available. The cursor returned
 * by the website is inclusive, so ids are de-duplicated here.
 */
async function collectListPage(client, options) {
  const { limit, offset, query, signal } = options
  const terms = titleTerms(query)
  const needed = offset + limit
  const seen = new Set()
  const matched = []
  let scanned = 0
  let cursor
  let hasMore = false
  let pages = 0
  for (; pages < MAX_LIST_PAGES; pages++) {
    const page = await client.listPage({ count: LIST_PAGE_SIZE, cursor, signal })
    let fresh = 0
    for (const session of page.sessions) {
      if (seen.has(session.id)) continue
      seen.add(session.id)
      scanned++
      fresh++
      const title = session.title.toLowerCase()
      if (terms.length === 0 || terms.every((term) => title.includes(term))) matched.push(session)
    }
    hasMore = page.hasMore
    if (matched.length >= needed) {
      hasMore = hasMore || matched.length > needed
      break
    }
    if (!page.hasMore || page.last === null || page.last.updatedAtSeconds === null) {
      hasMore = false
      break
    }
    if (fresh === 0) {
      hasMore = false
      break
    }
    cursor = page.last
    signal?.throwIfAborted()
  }
  if (pages === MAX_LIST_PAGES && hasMore) hasMore = true
  const pageItems = matched.slice(offset, offset + limit)
  return {
    items: pageItems.map((session) => ({
      id: session.id,
      title: cleanTitle(session.title),
      pinned: session.pinned,
      updatedAt: toIso(session.updatedAt),
    })),
    returned: pageItems.length,
    hasMore: hasMore || matched.length > offset + pageItems.length,
    scanned,
  }
}

/**
 * Supplement a sparse message search with title matches. This reuses the
 * live conversation list; it only runs when fewer than `limit` conversations
 * already have message hits.
 */
async function scanTitleMatches(client, options) {
  const { terms, limit, exclude, signal } = options
  const matched = []
  const seen = new Set(exclude)
  let scanned = 0
  let cursor
  let hasMore = false
  let pages = 0
  for (; pages < MAX_LIST_PAGES; pages++) {
    const page = await client.listPage({ count: LIST_PAGE_SIZE, cursor, signal })
    for (const session of page.sessions) {
      if (seen.has(session.id)) continue
      seen.add(session.id)
      scanned++
      const title = session.title.toLowerCase()
      if (terms.every((term) => title.includes(term))) matched.push(session)
    }
    hasMore = page.hasMore
    if (matched.length >= limit) {
      hasMore = hasMore || matched.length > limit
      break
    }
    if (!page.hasMore || page.last === null || page.last.updatedAtSeconds === null) {
      hasMore = false
      break
    }
    cursor = page.last
    signal?.throwIfAborted()
  }
  return {
    items: matched.slice(0, limit).map((session) => ({
      id: session.id,
      title: cleanTitle(session.title),
      titleMatched: true,
      matches: [],
    })),
    hasMore: hasMore || matched.length > limit,
    scanned,
  }
}

async function runList(args, exec, manager) {
  const query = stringArg(args.query, '', 'query').trim()
  const limit = integerArg(args.limit, 20, 1, 50, 'limit')
  const offset = integerArg(args.offset, 0, 0, 5_000, 'offset')
  const result = await manager.withSession(
    (client) => collectListPage(client, { limit, offset, query, signal: exec?.signal }),
    { signal: exec?.signal },
  )
  return jsonText({
    ...(query === '' ? {} : { query }),
    readAt: new Date().toISOString(),
    returned: result.value.returned,
    hasMore: result.value.hasMore,
    ...(query === '' ? {} : { scanned: result.value.scanned }),
    items: result.value.items,
    ...(result.value.returned === 0
      ? { note: query === '' ? '没有可显示的对话。' : '没有标题包含这些关键词的对话。' }
      : {}),
  })
}

async function runSearch(args, exec, manager) {
  const query = stringArg(args.query, undefined, 'query')
  if (query === undefined || query.trim() === '') {
    throw new Error('action=search 需要 query（至少一个关键词，空格分隔表示同时出现）。')
  }
  if (query.length > 300) throw new Error('query 不能超过 300 个字符。')
  const limit = integerArg(args.limit, 10, 1, 50, 'limit')
  const includeThinking = booleanArg(args.includeThinking, false, 'includeThinking')
  const result = await manager.withSession(
    async (client) => {
      const content = await searchConversations(client, {
        query: query.trim(),
        limit,
        includeThinking,
        signal: exec?.signal,
      })
      const terms = titleTerms(query)
      if (content.returned >= limit || terms.length === 0) return content
      const titles = await scanTitleMatches(client, {
        terms,
        limit: limit - content.returned,
        exclude: content.items.map((item) => item.id),
        signal: exec?.signal,
      })
      if (titles.items.length === 0) return content
      return {
        ...content,
        returned: content.returned + titles.items.length,
        hasMore: content.hasMore || titles.hasMore,
        items: [...content.items, ...titles.items],
      }
    },
    { signal: exec?.signal },
  )
  return jsonText({
    ...result.value,
    readAt: new Date().toISOString(),
    ...(result.value.returned === 0 ? { note: '没有命中这些关键词的聊天消息。' } : {}),
  })
}

async function runGet(args, exec, manager) {
  const id = requireSessionId(args.id)
  const messageStart = integerArg(args.messageStart, 1, 1, 1_000_000_000, 'messageStart')
  const messageId = args.messageId === undefined
    ? undefined
    : integerArg(args.messageId, undefined, 0, 1_000_000_000, 'messageId')
  const messageLimit = integerArg(args.messageLimit, 20, 1, 100, 'messageLimit')
  const maxChars = integerArg(args.maxChars, 60_000, 1_000, 200_000, 'maxChars')
  const includeThinking = booleanArg(args.includeThinking, false, 'includeThinking')
  const includeToolCalls = booleanArg(args.includeToolCalls, false, 'includeToolCalls')
  const result = await manager.withSession(async (client) => {
    const history = await client.history(id, exec?.signal)
    const branch = selectBranch(history.messages, history.session.current_message_id)
    let start = messageStart
    if (messageId !== undefined) {
      const found = branchIndexOf(branch, messageId)
      if (found === 0) {
        throw new Error(`当前分支里找不到 messageId=${messageId}；搜索命中的消息可能位于另一个分支，请用 messageStart 读取当前分支。`)
      }
      start = found
    }
    if (start > branch.length) {
      throw new Error(`messageStart=${start} 超出了对话总消息数 ${branch.length}。`)
    }
    return renderConversationPage({
      session: history.session,
      branch,
      fetchedAt: Date.now(),
      options: {
        start,
        messageLimit,
        maxChars,
        messageId,
        includeThinking,
        includeToolCalls,
      },
    })
  }, { signal: exec?.signal })
  return result.value.text
}

async function runStatus(manager) {
  return jsonText(await manager.describeStatus())
}

async function runLogin(args, exec, manager) {
  const tokenFile = args.tokenFile === undefined ? undefined : stringArg(args.tokenFile, undefined, 'tokenFile')
  const account = await manager.login({ tokenFile, cwd: sessionCwd(exec) })
  return jsonText({
    ok: true,
    account,
    hint: 'DeepSeek 网页登录态已与当前 DSH 账号对齐；后续查询直接在线读取 chat.deepseek.com，不会下载导出包。',
  })
}

/**
 * Mount the plugin.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis context.
 * @param {Record<string, unknown>} [config] - plugin row config.
 */
export function apply(ctx, config = {}) {
  const settings = normalizeSettings(config)
  const manager = new DeepSeekSessionManager({
    ctx,
    tokenSettings: settings,
    requestTimeoutMs: settings.requestTimeoutMs,
  })

  const definition = {
    name: 'deepseek_web',
    description:
      '在线读取与 DSH 登录账号同步的 DeepSeek 网页端（chat.deepseek.com）聊天记录，不下载导出包、不在本地缓存聊天。' +
      'action=status 查看 DSH 登录和网页登录态；action=login 同步网页登录态（默认从本机 DeepSeek App 的同一账号导入，也可传 tokenFile）；action=logout 删除本插件保存的网页登录态并暂停自动导入，直到再次 login；' +
      'action=list 在线列出最近对话（可按标题 query 过滤）；action=search 先用网页端全文搜索查消息正文，正文命中不足时再用在线对话列表补标题命中；action=get 在线读取一条对话（支持分页、从搜索命中的 messageId 开始、可选思考与工具过程）。' +
      '首次查询缺少网页登录态时会自动从本机 DeepSeek App 同步并校验账号；切换 DSH 账号后会自动重新匹配，App 不是当前账号时需先用 login 提供该账号网页 userToken。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'login', 'logout', 'list', 'search', 'get'],
          description: '要执行的操作。status：查看登录态；login：同步/更新网页登录；logout：删除本插件的网页登录并暂停自动导入，直到再次 login；list：在线列出对话；search：在线全文搜索；get：在线读取对话。',
        },
        query: {
          type: 'string',
          description: 'list：按标题过滤（空格分隔的词需全部出现）；search：搜索消息正文和标题（空格分隔的词需全部出现）。',
        },
        id: {
          type: 'string',
          description: 'get：对话 id，来自 list 或 search 的结果。',
        },
        tokenFile: {
          type: 'string',
          description: 'login：可选。包含 chat.deepseek.com userToken 的文件路径（相对当前会话工作目录）；不传时从本机 DeepSeek App 导入当前 DSH 账号的登录态。',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'list 和 search 最多返回多少条对话；list 默认 20，search 默认 10。',
        },
        offset: {
          type: 'integer',
          minimum: 0,
          maximum: 5000,
          description: 'list：从第几条结果开始，默认 0。',
        },
        messageId: {
          type: 'integer',
          minimum: 0,
          description: 'get：可选。从该消息 id 开始读取（搜索结果的 messageId）；存在时优先于 messageStart。',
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
          description: 'get：返回文本的最大字符数，默认 60000。超出时会截断并提示如何继续。',
        },
        includeThinking: {
          type: 'boolean',
          description: 'get/search：是否包含 DeepSeek 的思考过程（THINK / is_think），默认 false。',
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
      if (typeof action !== 'string' || !['status', 'login', 'logout', 'list', 'search', 'get'].includes(action)) {
        throw new Error('action 必须是 status、login、logout、list、search 或 get')
      }
      if (action === 'status') return runStatus(manager)
      if (action === 'login') return runLogin(args, exec, manager)
      if (action === 'logout') return jsonText({ ok: true, ...(await manager.logout()) })
      if (action === 'list') return runList(args, exec, manager)
      if (action === 'search') return runSearch(args, exec, manager)
      return runGet(args, exec, manager)
    },
  }

  ctx.effect(() => ctx.tools.register(definition), 'deepseek-web: tool')
}
