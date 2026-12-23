/**
 * Live full-text conversation search. The website streams JSON events over SSE;
 * this keeps only the first bounded set of conversations and cancels the rest
 * of the stream instead of accumulating everything in memory.
 */
import { DeepSeekWebError, timestampMs } from './api.js'
import { cleanTitle, clipSnippet, richText, toIso } from './render.js'

const ROLE_LABEL = { USER: '用户', ASSISTANT: 'DeepSeek' }
const MAX_MATCHES_PER_CHAT = 3

function roleLabel(role) {
  return ROLE_LABEL[role] ?? String(role ?? '未知')
}

function richTitle(rich) {
  const title = richText(rich)
  return title === '' ? '' : title.replace(/\s+/g, ' ').trim()
}

function attachmentNames(files) {
  if (!Array.isArray(files)) return []
  return files
    .map((file) => (file !== null && typeof file === 'object' && typeof file.file_name === 'string' ? file.file_name : ''))
    .filter((name) => name !== '')
}

function ensureGroup(groups, id, limit, initialTitle = '') {
  let group = groups.get(id)
  if (group !== undefined) {
    if (group.title === '' && initialTitle !== '') group.title = initialTitle
    return group
  }
  if (groups.size >= limit) return null
  group = {
    id,
    title: initialTitle,
    matches: [],
    seen: new Set(),
    titleMatched: false,
  }
  groups.set(id, group)
  return group
}

function addTitleMatch(groups, id, title, limit) {
  const group = ensureGroup(groups, id, limit, title)
  if (group === null) return false
  if (title !== '') group.title = title
  group.titleMatched = true
  return true
}

/**
 * Search the signed-in chat website's conversation index.
 * @param {import('./api.js').DeepSeekChatClient} client - authenticated live client.
 * @param {{ query: string, limit?: number, includeThinking?: boolean, signal?: AbortSignal }} options
 * @returns {Promise<{ query: string, returned: number, hasMore: boolean, items: object[] }>}
 */
export async function searchConversations(client, options) {
  const limit = options.limit ?? 10
  const includeThinking = options.includeThinking === true
  await client.prepareSearch(options.signal)
  const groups = new Map()
  let hasMore = false
  for await (const event of client.searchEvents({
    query: options.query,
    signal: options.signal,
  })) {
    if (event.event === 'status') {
      const cursor = event.data?.queried_seq_id
      hasMore = cursor !== undefined && cursor !== null && String(cursor) !== '0'
      continue
    }
    if (event.event === 'close') {
      const reason = event.data?.close_reason
      if (reason === 'success') break
      if (reason === 'invalid_query') throw new DeepSeekWebError('DeepSeek 网页搜索无法识别这个搜索词。')
      if (reason === 'timeout') throw new DeepSeekWebError('DeepSeek 网页搜索超时，请稍后重试。')
      throw new DeepSeekWebError('DeepSeek 网页搜索失败。')
    }
    if (event.event === 'chat_session_title_item') {
      const data = event.data
      if (data === null || typeof data !== 'object' || typeof data.id !== 'string') continue
      const title = richTitle(data.title)
      if (ensureGroup(groups, data.id, limit, title) === null) {
        hasMore = true
        break
      }
      addTitleMatch(groups, data.id, title, limit)
      continue
    }
    if (event.event !== 'item') continue
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    if (data.is_think === true && !includeThinking) continue
    const sessionId = typeof data.chat_session_id === 'string' ? data.chat_session_id : null
    if (sessionId === null) continue
    const title = richTitle(data.chat_session_title)
    const content = clipSnippet(richText(data.content))
    const files = attachmentNames(data.files)
    if (content === '' && files.length === 0) continue
    const group = ensureGroup(groups, sessionId, limit, title)
    if (group === null) {
      hasMore = true
      break
    }
    const messageId = Number.isInteger(data.message_id) ? data.message_id : null
    const dedupeKey = `${String(data.message_id)}:${data.is_think === true ? 'think' : 'text'}`
    if (messageId !== null && !group.seen.has(dedupeKey) && group.matches.length < MAX_MATCHES_PER_CHAT) {
      group.seen.add(dedupeKey)
      group.matches.push({
        messageId,
        role: typeof data.message_role === 'string' ? data.message_role : null,
        roleLabel: roleLabel(data.message_role),
        timestamp: toIso(timestampMs(data.timestamp)),
        isThinking: data.is_think === true,
        snippet: content !== '' ? content : `（附件：${files.join('、')}）`,
        ...(Number.isInteger(data.total_branches) && data.total_branches > 1 ? {
          branchIndex: data.branch_index,
          totalBranches: data.total_branches,
        } : {}),
      })
    }
  }
  const items = [...groups.values()].map((group) => ({
    id: group.id,
    title: cleanTitle(group.title),
    ...(group.titleMatched ? { titleMatched: true } : {}),
    matches: group.matches,
  }))
  return {
    query: options.query,
    returned: items.length,
    hasMore,
    items,
  }
}
