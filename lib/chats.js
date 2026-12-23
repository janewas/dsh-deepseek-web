/**
 * Read and query a DeepSeek chat export (`export_format_version: 3`).
 *
 * The archive keeps every conversation as a JSON file under `chat_sessions/`.
 * A conversation is a message tree; only the branch ending at
 * `current_message_id` (or at the greatest message id when that field is
 * absent) is exposed, matching what the DeepSeek website shows.
 */
export const EXPORT_FORMAT_VERSION = 3
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const MAX_SNIPPET_CHARS = 240
const MAX_SEARCH_MATCHES = 3
const ROLE_LABEL = { USER: '用户', ASSISTANT: 'DeepSeek' }

export class ExportFormatError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'ExportFormatError'
  }
}

function parseTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'string' || value.trim() === '') return null
  const time = Date.parse(value)
  return Number.isSafeInteger(time) && time >= 0 ? time : null
}

function timestamp(value) {
  const time = parseTime(value)
  return time === null ? null : new Date(time).toISOString()
}

/**
 * Render epoch milliseconds or an ISO timestamp for tool output.
 * @param {number|null|undefined} value - epoch milliseconds.
 * @returns {string|null} an ISO timestamp, or null.
 */
export function toIso(value) {
  if (value === null || value === undefined) return null
  return timestamp(new Date(value).toISOString())
}

/**
 * Check that a conversation id is safe to use as one archive entry name.
 * @param {unknown} id - candidate id.
 * @returns {boolean} true when it has the expected shape.
 */
export function isSafeId(id) {
  return typeof id === 'string' && SAFE_ID.test(id)
}

/**
 * Normalize timestamp text from a conversation file.
 * @param {unknown} value - exported ISO timestamp.
 * @returns {number|null} epoch milliseconds or null.
 */
export function parseExportTime(value) {
  return parseTime(value)
}

/**
 * Read and validate the manifest and the conversation index of an export.
 * @param {import('./zip.js').ZipArchive} archive - open export archive.
 * @returns {Promise<{ manifest: object, entries: object[], skippedIndexRows: number, chatCount: number }>}
 */
export async function readExportHeader(archive) {
  let rawManifest
  try {
    rawManifest = JSON.parse((await archive.read('manifest.json')).toString('utf8'))
  } catch (error) {
    throw new ExportFormatError('导出包缺少可读取的 manifest.json', { cause: error })
  }
  if (rawManifest === null || typeof rawManifest !== 'object' ||
    rawManifest.export_format_version !== EXPORT_FORMAT_VERSION) {
    throw new ExportFormatError(
      `不支持的导出格式版本 ${String(rawManifest?.export_format_version)}（仅支持 ${EXPORT_FORMAT_VERSION}）`,
    )
  }
  let rows
  try {
    rows = JSON.parse((await archive.read('chat_session_index.json')).toString('utf8'))
  } catch (error) {
    throw new ExportFormatError('导出包缺少可读取的 chat_session_index.json', { cause: error })
  }
  if (!Array.isArray(rows)) throw new ExportFormatError('chat_session_index.json 不是数组')
  const entries = []
  let skippedIndexRows = 0
  for (const [order, row] of rows.entries()) {
    if (row === null || typeof row !== 'object' || !isSafeId(row.id)) {
      skippedIndexRows++
      continue
    }
    entries.push({
      id: row.id,
      title: typeof row.title === 'string' ? row.title : '',
      pinned: row.pinned === true,
      messageCount: Number.isInteger(row.message_count) && row.message_count >= 0 ? row.message_count : null,
      insertedAt: parseTime(row.inserted_at),
      updatedAt: parseTime(row.updated_at),
      order,
    })
  }
  entries.sort((a, b) => {
    const updated = (b.updatedAt ?? -1) - (a.updatedAt ?? -1)
    if (updated !== 0) return updated
    const inserted = (b.insertedAt ?? -1) - (a.insertedAt ?? -1)
    if (inserted !== 0) return inserted
    return a.order - b.order
  })
  return {
    manifest: rawManifest,
    entries,
    skippedIndexRows,
    chatCount: entries.length,
  }
}

/**
 * Parse one conversation file and return the selected branch.
 * @param {Buffer|Uint8Array} bytes - `chat_sessions/<id>.json` bytes.
 * @param {string} id - expected conversation id.
 * @returns {object} selected conversation.
 */
export function parseConversation(bytes, id) {
  let file
  try {
    file = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch (error) {
    throw new ExportFormatError(`对话 ${id} 的 JSON 无法解析`, { cause: error })
  }
  if (file === null || typeof file !== 'object' || !Array.isArray(file.messages)) {
    throw new ExportFormatError(`对话 ${id} 缺少 messages 数组`)
  }
  if (file.id !== undefined && file.id !== id) {
    throw new ExportFormatError(`对话文件 id 与条目名不一致：${String(file.id)} != ${id}`)
  }
  return {
    id,
    title: typeof file.title === 'string' ? file.title : '',
    pinned: file.pinned === true,
    insertedAt: parseTime(file.inserted_at),
    updatedAt: parseTime(file.updated_at),
    messages: selectBranch(file, id),
    totalMessageCount: file.messages.length,
  }
}

/**
 * Select the visible branch of a conversation tree.
 * @param {{ messages: unknown[], current_message_id?: unknown }} file - parsed conversation.
 * @param {string} id - conversation id used in diagnostics.
 * @returns {object[]} messages from root to the selected leaf.
 */
export function selectBranch(file, id) {
  const byId = new Map()
  let newest
  for (const message of file.messages) {
    if (message === null || typeof message !== 'object' || !Number.isInteger(message.id) || message.id < 0) {
      throw new ExportFormatError(`对话 ${id} 含有无效消息 id`)
    }
    if (byId.has(message.id)) throw new ExportFormatError(`对话 ${id} 含有重复消息 id ${message.id}`)
    byId.set(message.id, message)
    if (newest === undefined || message.id > newest.id) newest = message
  }
  if (newest === undefined) throw new ExportFormatError(`对话 ${id} 没有任何消息`)
  const current = Number.isInteger(file.current_message_id) ? byId.get(file.current_message_id) : undefined
  const chain = []
  for (let message = current ?? newest; ;) {
    if (chain.length === byId.size) throw new ExportFormatError(`对话 ${id} 的消息树存在循环`)
    chain.push(message)
    const parentId = message.parent_id
    if (parentId === null || parentId === undefined) break
    const parent = byId.get(parentId)
    if (parent === undefined) throw new ExportFormatError(`对话 ${id} 缺少消息父节点 ${String(parentId)}`)
    message = parent
  }
  chain.reverse()
  return chain
}

/**
 * Read one conversation by id from an open export archive.
 * @param {import('./zip.js').ZipArchive} archive - open export archive.
 * @param {string} id - conversation id.
 * @returns {Promise<object>} selected conversation.
 */
export async function readConversation(archive, id) {
  if (!isSafeId(id)) throw new ExportFormatError('对话 id 格式无效')
  const name = `chat_sessions/${id}.json`
  if (!archive.has(name)) throw new ExportFormatError(`导出包中没有对话 ${id}；请先同步再试`)
  const bytes = await archive.read(name)
  return parseConversation(bytes, id)
}

function fragmentText(fragment) {
  if (fragment === null || typeof fragment !== 'object') return ''
  if (fragment.type === 'REQUEST' || fragment.type === 'RESPONSE') {
    return typeof fragment.content === 'string' ? fragment.content : ''
  }
  return ''
}

/**
 * The visible text of one message, used for full-text search.
 * @param {object} message - selected-branch message.
 * @returns {string} visible text fragments joined by blank lines.
 */
export function visibleMessageText(message) {
  if (!Array.isArray(message?.fragments)) return ''
  const parts = []
  for (const fragment of message.fragments) {
    const text = fragmentText(fragment)
    if (text !== '') parts.push(text)
  }
  return parts.join('\n\n')
}

/**
 * Split a search query into lowercase terms.
 * @param {unknown} query - user-provided search string.
 * @returns {string[]} terms in input order.
 */
export function tokenizeQuery(query) {
  if (typeof query !== 'string') return []
  const seen = new Set()
  const terms = []
  for (const term of query.trim().toLowerCase().split(/\s+/)) {
    if (term === '' || seen.has(term)) continue
    seen.add(term)
    terms.push(term)
    if (terms.length === 10) break
  }
  return terms
}

/**
 * Make a compact snippet around the first matching term.
 * @param {string} text - message text.
 * @param {string[]} terms - lowercase search terms.
 * @returns {string} whitespace-normalized snippet.
 */
export function makeSnippet(text, terms) {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized === '') return ''
  const lower = normalized.toLowerCase()
  let first = -1
  let termLength = 0
  for (const term of terms) {
    const at = lower.indexOf(term)
    if (at >= 0 && (first < 0 || at < first)) {
      first = at
      termLength = term.length
    }
  }
  if (first < 0) return normalized.slice(0, MAX_SNIPPET_CHARS)
  if (normalized.length <= MAX_SNIPPET_CHARS) return normalized
  const radius = Math.max(40, Math.floor((MAX_SNIPPET_CHARS - termLength) / 2))
  const start = Math.max(0, first - radius)
  const end = Math.min(normalized.length, start + MAX_SNIPPET_CHARS)
  return `${start > 0 ? '…' : ''}${normalized.slice(start, end)}${end < normalized.length ? '…' : ''}`
}

/**
 * Find a conversation for a query. Every query term must occur somewhere in
 * its title or selected-branch messages; snippets show up to three messages
 * that contain at least one term.
 * @param {object} conversation - selected conversation.
 * @param {string[]} terms - lowercase terms.
 * @returns {{ titleMatched: boolean, matchCount: number, matches: object[] }|null}
 */
export function searchConversation(conversation, terms) {
  if (terms.length === 0) return null
  const title = conversation.title.toLowerCase()
  let titleMatched = false
  let combined = title
  let matchCount = 0
  const matches = []
  for (const [index, message] of conversation.messages.entries()) {
    const text = visibleMessageText(message)
    if (text === '') continue
    const lower = text.toLowerCase()
    combined += `\n${lower}`
    const hit = terms.some((term) => lower.includes(term))
    if (!hit) continue
    matchCount++
    if (matches.length < MAX_SEARCH_MATCHES) {
      matches.push({
        messageIndex: index + 1,
        role: String(message.role ?? '').toLowerCase(),
        roleLabel: ROLE_LABEL[message.role] ?? String(message.role ?? '未知'),
        snippet: makeSnippet(text, terms),
      })
    }
  }
  titleMatched = terms.some((term) => title.includes(term))
  if (!terms.every((term) => combined.includes(term))) return null
  return { titleMatched, matchCount, matches }
}

/**
 * Render one message as Markdown for the `get` action.
 * @param {object} message - selected-branch message.
 * @param {number} index - 1-based message index on the selected branch.
 * @param {{ includeThinking?: boolean, includeToolCalls?: boolean }} options - detail switches.
 * @returns {string} Markdown block.
 */
export function renderMessage(message, index, options = {}) {
  const label = ROLE_LABEL[message.role] ?? String(message.role ?? '未知')
  const lines = [`### [${index}] ${label}`, '']
  if (message.status !== undefined && message.status !== 'FINISHED') {
    lines.push(`> 回复状态：${String(message.status)}`, '')
  }
  if (!Array.isArray(message.fragments) || message.fragments.length === 0) {
    lines.push('（没有可显示的内容）', '')
    return lines.join('\n')
  }
  let rendered = 0
  for (const fragment of message.fragments) {
    if (fragment === null || typeof fragment !== 'object') continue
    if (fragment.type === 'REQUEST' || fragment.type === 'RESPONSE') {
      const content = typeof fragment.content === 'string' ? fragment.content : ''
      if (content !== '') {
        lines.push(content.replace(/\s+$/, ''), '')
        rendered++
      }
      continue
    }
    if (fragment.type === 'THINK' && options.includeThinking === true) {
      const content = typeof fragment.content === 'string' ? fragment.content : ''
      if (content !== '') {
        lines.push('**思考过程**', '', content.replace(/\s+$/, ''), '')
        rendered++
      }
      continue
    }
    if (fragment.type === 'FILE' && message.role === 'USER') {
      const files = Array.isArray(fragment.files) ? fragment.files : []
      for (const file of files) {
        if (file === null || typeof file !== 'object') continue
        const name = typeof file.file_name === 'string' ? file.file_name : '未命名附件'
        const size = Number.isInteger(file.file_size) && file.file_size > 0 ? `（${file.file_size} 字节）` : ''
        lines.push(`[附件] ${name}${size}`, '')
        rendered++
      }
      continue
    }
    if (options.includeToolCalls !== true) continue
    if (fragment.type === 'TOOL_SEARCH') {
      const queries = Array.isArray(fragment.queries) ? fragment.queries.filter((item) => typeof item === 'string') : []
      if (queries.length > 0) {
        lines.push(`**网页搜索**：${queries.join('；')}`, '')
        rendered++
      }
      continue
    }
    if (fragment.type === 'TOOL_OPEN') {
      const url = typeof fragment.url === 'string' ? fragment.url : ''
      const title = typeof fragment.title === 'string' ? fragment.title : ''
      if (url !== '' || title !== '') {
        const labelText = title !== '' && url !== '' && title !== url ? `${title}（${url}）` : (title || url)
        lines.push(`**打开网页**：${labelText}`, '')
        rendered++
      }
      continue
    }
    if (fragment.type === 'READ_LINK') {
      const results = Array.isArray(fragment.results) ? fragment.results : []
      let links = 0
      for (const result of results) {
        if (result === null || typeof result !== 'object') continue
        const title = typeof result.title === 'string' && result.title.trim() !== '' ? result.title.trim() : ''
        const url = typeof result.url === 'string' && result.url.trim() !== '' ? result.url.trim() : ''
        if (url === '' && title === '') continue
        lines.push(title !== '' && url !== '' ? `- [${title}](${url})` : `- ${title || url}`)
        rendered++
        links++
      }
      if (links > 0) lines.push('')
      continue
    }
  }
  if (rendered === 0) lines.push('（没有可显示的文本；可用 includeThinking / includeToolCalls 查看过程）', '')
  return lines.join('\n')
}
