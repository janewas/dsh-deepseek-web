/**
 * Branch selection and presentation helpers for the live chat website data.
 * Nothing here downloads a conversation archive; the API client passes live
 * session and message objects straight in.
 */
import { DeepSeekWebError } from './api.js'

const ROLE_LABEL = { USER: '用户', ASSISTANT: 'DeepSeek' }
const MAX_TITLE_CHARS = 200
const MAX_SNIPPET_CHARS = 500

export class ConversationError extends DeepSeekWebError {
  constructor(message) {
    super(message, { kind: 'format' })
    this.name = 'ConversationError'
  }
}

/**
 * Collapse whitespace and bound a conversation title for display.
 * @param {unknown} value - raw title.
 * @returns {string} display title.
 */
export function cleanTitle(value) {
  const title = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (title === '') return '（无标题）'
  return title.length > MAX_TITLE_CHARS ? `${title.slice(0, MAX_TITLE_CHARS - 1)}…` : title
}

/**
 * Convert epoch milliseconds to an ISO string.
 * @param {number|null|undefined} value - epoch milliseconds.
 * @returns {string|null} ISO text or null.
 */
export function toIso(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return new Date(value).toISOString()
}

function asNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * Extract plain text from one search `parts` object, keeping its ellipses.
 * @param {{ parts?: { text?: string }[], is_begin?: boolean, is_end?: boolean }|null|undefined} rich
 * @returns {string} text.
 */
export function richText(rich) {
  if (rich === null || rich === undefined || !Array.isArray(rich.parts)) return ''
  let text = rich.parts
    .map((part) => (part !== null && typeof part === 'object' && typeof part.text === 'string' ? part.text : ''))
    .join('')
  if (rich.is_begin === false) text = `…${text}`
  if (rich.is_end === false) text = `${text}…`
  return text.trim()
}

/**
 * Select the visible branch from a live history response. The website keeps
 * retry branches as a message tree; this follows parent_id from
 * current_message_id back to a root, matching the page's visible thread.
 * @param {object[]} messages - live chat messages.
 * @param {unknown} currentMessageId - current_message_id from the session.
 * @returns {object[]} messages from root to the selected leaf.
 */
export function selectBranch(messages, currentMessageId) {
  if (!Array.isArray(messages)) throw new ConversationError('对话没有消息列表。')
  const byId = new Map()
  let newest
  for (const message of messages) {
    if (message === null || typeof message !== 'object' || !Number.isInteger(message.message_id) || message.message_id < 0) {
      throw new ConversationError('对话含有无效的消息 id。')
    }
    if (byId.has(message.message_id)) throw new ConversationError(`对话含有重复的消息 id ${message.message_id}。`)
    byId.set(message.message_id, message)
    if (newest === undefined || message.message_id > newest.message_id) newest = message
  }
  if (newest === undefined) throw new ConversationError('对话没有任何消息。')
  const selected = Number.isInteger(currentMessageId) ? byId.get(currentMessageId) : undefined
  const chain = []
  for (let message = selected ?? newest; ;) {
    if (chain.length === byId.size) throw new ConversationError('对话的消息树存在循环。')
    chain.push(message)
    const parentId = message.parent_id
    if (parentId === null || parentId === undefined) break
    const parent = byId.get(parentId)
    if (parent === undefined) throw new ConversationError('对话缺少消息父节点。')
    message = parent
  }
  chain.reverse()
  return chain
}

/**
 * Find the 1-based branch index of a message id.
 * @param {object[]} branch - selected branch.
 * @param {number} messageId - target message id.
 * @returns {number} 1-based index, or -1.
 */
export function branchIndexOf(branch, messageId) {
  return branch.findIndex((message) => message.message_id === messageId) + 1
}

function fileLines(files) {
  if (!Array.isArray(files)) return []
  const lines = []
  for (const file of files) {
    if (file === null || typeof file !== 'object') continue
    const name = typeof file.file_name === 'string' && file.file_name !== '' ? file.file_name : '未命名附件'
    const size = Number.isInteger(file.file_size) && file.file_size > 0 ? `（${file.file_size} 字节）` : ''
    lines.push(`[附件] ${name}${size}`)
  }
  return lines
}

function toolSearchLine(fragment) {
  const queries = Array.isArray(fragment.queries)
    ? fragment.queries
      .map((item) => {
        if (typeof item === 'string') return item
        if (item !== null && typeof item === 'object' && typeof item.query === 'string') return item.query
        return ''
      })
      .filter((item) => item !== '')
    : []
  return queries.length === 0 ? '' : `**网页搜索**：${queries.join('；')}`
}

function toolOpenLine(fragment) {
  const result = fragment.result !== null && typeof fragment.result === 'object' ? fragment.result : null
  const reference = fragment.reference !== null && typeof fragment.reference === 'object' ? fragment.reference : null
  const url = (typeof result?.url === 'string' && result.url) ||
    (typeof fragment.url === 'string' && fragment.url) ||
    (Array.isArray(reference?.urls) ? reference.urls.find((item) => typeof item === 'string') : '') || ''
  const title = (typeof result?.title === 'string' && result.title) ||
    (typeof fragment.title === 'string' && fragment.title) || ''
  if (url === '' && title === '') return ''
  const target = title !== '' && url !== '' && title !== url ? `${title}（${url}）` : (title || url)
  return `**打开网页**：${target}`
}

function readLinkLines(fragment) {
  if (!Array.isArray(fragment.results)) return []
  const lines = []
  for (const item of fragment.results) {
    if (item === null || typeof item !== 'object') continue
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    const url = typeof item.url === 'string' ? item.url.trim() : ''
    if (title === '' && url === '') continue
    lines.push(title !== '' && url !== '' ? `- [${title}](${url})` : `- ${title || url}`)
  }
  return lines
}

/**
 * Render one live message as Markdown.
 * @param {object} message - message from the selected branch.
 * @param {number} index - 1-based index in the selected branch.
 * @param {{ includeThinking?: boolean, includeToolCalls?: boolean }} [options]
 * @returns {string} Markdown block.
 */
export function renderMessage(message, index, options = {}) {
  const role = ROLE_LABEL[message.role] ?? String(message.role ?? '未知')
  const lines = [`### [${index}] ${role}`, '']
  if (typeof message.status === 'string' && message.status !== 'FINISHED') {
    lines.push(`> 回复状态：${message.status}`, '')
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
    if (fragment.type === 'FILE') {
      const attachments = fileLines(fragment.files)
      if (attachments.length > 0) {
        lines.push(...attachments, '')
        rendered += attachments.length
      }
      continue
    }
    if (options.includeToolCalls !== true) continue
    if (fragment.type === 'TOOL_SEARCH') {
      const line = toolSearchLine(fragment)
      if (line !== '') {
        lines.push(line, '')
        rendered++
      }
      continue
    }
    if (fragment.type === 'TOOL_OPEN') {
      const line = toolOpenLine(fragment)
      if (line !== '') {
        lines.push(line, '')
        rendered++
      }
      continue
    }
    if (fragment.type === 'READ_LINK') {
      const links = readLinkLines(fragment)
      if (links.length > 0) {
        lines.push(...links, '')
        rendered += links.length
      }
    }
  }
  if (rendered === 0) {
    lines.push('（这条消息没有可显示的正文；可用 includeThinking / includeToolCalls 查看过程内容）', '')
  }
  return lines.join('\n')
}

/**
 * Keep a search snippet readable and bounded.
 * @param {unknown} value - snippet text.
 * @returns {string} bounded text.
 */
export function clipSnippet(value) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text.length > MAX_SNIPPET_CHARS ? `${text.slice(0, MAX_SNIPPET_CHARS - 1)}…` : text
}

/**
 * Build the Markdown page returned by the get action.
 * @param {{ session: object, branch: object[], options: object, fetchedAt: number }} input
 * @returns {{ text: string, truncated: boolean, nextStart: number|null }}
 */
export function renderConversationPage(input) {
  const { session, branch, options, fetchedAt } = input
  const start = options.start
  const total = branch.length
  const page = branch.slice(start - 1, start - 1 + options.messageLimit)
  const title = cleanTitle(session.title)
  const updatedAt = toIso(typeof session.updated_at === 'number' ? Math.round(session.updated_at * 1000) : null)
  const lines = [
    `# ${title}`,
    '',
    `- ID: ${session.id}`,
    `- 更新时间: ${updatedAt ?? '未知'}`,
    `- 来源: chat.deepseek.com（在线读取于 ${new Date(fetchedAt).toISOString()}）`,
    `- 分支消息: ${total} 条`,
    ...(session.pinned === true ? ['- 置顶: 是'] : []),
    ...(options.messageId !== undefined ? [`- 从 messageId=${options.messageId} 开始`] : []),
    '',
  ]
  let text = lines.join('\n')
  let shown = 0
  let omittedByChars = false
  let truncatedFirst = false
  for (const [offset, message] of page.entries()) {
    const index = start + offset
    const block = renderMessage(message, index, {
      includeThinking: options.includeThinking,
      includeToolCalls: options.includeToolCalls,
    })
    const candidate = `${text}\n${block}`
    if (candidate.length > options.maxChars) {
      if (shown === 0) {
        const room = Math.max(0, options.maxChars - text.length - 40)
        const clipped = block.slice(0, room)
        text += `\n${clipped}${room < block.length ? '\n…（本条消息超过 maxChars，已截断）' : ''}`
        shown = 1
        truncatedFirst = room < block.length
      } else {
        omittedByChars = true
      }
      break
    }
    text = candidate
    shown++
  }
  if (omittedByChars) {
    text += '\n\n> 本次已达到 maxChars 上限，后面的消息尚未显示；请用更高的 maxChars 或更小的 messageLimit 再读。\n'
  }
  if (truncatedFirst) {
    text += `\n> 当前消息（第 ${start} 条）超过 maxChars 被截断；请用相同的 messageStart=${start} 和更高的 maxChars 读取本条剩余内容，不要直接跳到后面的消息。\n`
  }
  const nextStart = start + shown
  if (!truncatedFirst && omittedByChars === false && nextStart <= total) {
    text += `\n> 还有消息未显示：用 messageStart=${nextStart} 继续（messageLimit=${options.messageLimit}）。\n`
  } else if (!truncatedFirst && omittedByChars) {
    text += `\n> 后面的消息从 messageStart=${nextStart} 开始。\n`
  }
  return {
    text: text.trimEnd() + '\n',
    truncated: omittedByChars || truncatedFirst,
    nextStart: nextStart <= total ? nextStart : null,
  }
}

/**
 * Safely extract text from an arbitrary id-like field.
 * @param {unknown} value - candidate.
 * @param {string} label - field label for errors.
 * @returns {string} a safe conversation id.
 */
export function requireSessionId(value, label = '对话 id') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new ConversationError(`${label} 格式无效。`)
  }
  return value
}

/**
 * A message timestamp from live seconds.
 * @param {unknown} value - seconds or milliseconds.
 * @returns {number|null} epoch milliseconds.
 */
export function messageTimestampMs(value) {
  return asNumber(value) === null ? null : (value < 1e11 ? Math.round(value * 1000) : Math.round(value))
}
