/**
 * Live client for chat.deepseek.com.
 *
 * This deliberately does not use DSH's DeepSeek Platform grant: that grant is
 * accepted by platform.deepseek.com and the account export API, while the chat
 * website issues and expects its own userToken. All reads here go to the chat
 * website's live APIs and no chat archive is downloaded.
 */

export const CHAT_ORIGIN = 'https://chat.deepseek.com'

const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const AUTH_CODES = new Set([40002, 40003])

export class DeepSeekWebError extends Error {
  /**
   * @param {string} message - safe, user-facing message.
   * @param {{ code?: number|null, status?: number|null, kind?: string, cause?: unknown }} [options]
   */
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'DeepSeekWebError'
    this.code = options.code ?? null
    this.status = options.status ?? null
    this.kind = options.kind ?? 'api'
  }
}

export class DeepSeekAuthError extends DeepSeekWebError {
  constructor(message = 'DeepSeek 网页登录已失效，需要重新同步登录态。', options = {}) {
    super(message, { ...options, kind: 'auth' })
    this.name = 'DeepSeekAuthError'
  }
}

function shortText(value, limit = 120) {
  if (typeof value !== 'string') return ''
  return value.replace(/\s+/g, ' ').trim().slice(0, limit)
}

function makeApiError(code, message, status, cause) {
  const text = shortText(message)
  if (code !== null && AUTH_CODES.has(code)) {
    return new DeepSeekAuthError('DeepSeek 网页登录已失效，需要重新同步登录态。', { code, status, cause })
  }
  if (code === 40029) {
    return new DeepSeekWebError('当前网络出口被 DeepSeek 网页端限制，请检查网络或代理。', { code, status, cause })
  }
  if (code === 40012) {
    return new DeepSeekWebError('DeepSeek 账号当前不可用。', { code, status, cause })
  }
  if (code === 50006) {
    return new DeepSeekWebError('DeepSeek 账号当前被禁言，暂时无法读取。', { code, status, cause })
  }
  const detail = code !== null ? `（${code}${text === '' ? '' : `：${text}`}）` : (text === '' ? '' : `（${text}）`)
  return new DeepSeekWebError(`DeepSeek 网页接口返回错误${detail}`, { code, status, cause })
}

function checkPayload(payload, status) {
  if (payload === null || typeof payload !== 'object') {
    throw new DeepSeekWebError('DeepSeek 网页接口返回了空响应。', { status })
  }
  const topCode = Number(payload.code ?? 0)
  if (Number.isFinite(topCode) && topCode !== 0) {
    throw makeApiError(topCode, payload.msg, status)
  }
  const data = payload.data
  if (data !== null && typeof data === 'object' && data.biz_code !== undefined) {
    const bizCode = Number(data.biz_code)
    if (Number.isFinite(bizCode) && bizCode !== 0) {
      throw makeApiError(bizCode, data.biz_msg, status)
    }
  }
  return payload
}

function bizDataOf(payload) {
  const data = payload?.data
  if (data === null || typeof data !== 'object') return null
  return data.biz_data ?? null
}

function responseText(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value)
    if (Number.isFinite(number)) return number
  }
  return null
}

/**
 * Convert an API timestamp to epoch milliseconds. The chat APIs return Unix
 * seconds; a value already in milliseconds is left alone.
 * @param {unknown} value - timestamp field.
 * @returns {number|null} epoch milliseconds.
 */
export function timestampMs(value) {
  const number = responseText(value)
  if (number === null) return null
  return number < 1e11 ? Math.round(number * 1000) : Math.round(number)
}

function parseSession(raw) {
  if (raw === null || typeof raw !== 'object' || typeof raw.id !== 'string' || raw.id === '') {
    throw new DeepSeekWebError('DeepSeek 网页返回了无效的对话摘要。')
  }
  return {
    id: raw.id,
    title: typeof raw.title === 'string' ? raw.title : '',
    pinned: raw.pinned === true,
    updatedAt: timestampMs(raw.updated_at),
    updatedAtSeconds: responseText(raw.updated_at),
    modelType: typeof raw.model_type === 'string' ? raw.model_type : null,
  }
}

function headersFor(token, extra = {}) {
  return {
    authorization: `Bearer ${token}`,
    accept: 'application/json',
    'x-client-platform': 'web',
    'x-client-locale': 'zh_CN',
    'x-client-timezone-offset': String(-new Date().getTimezoneOffset() * 60),
    origin: CHAT_ORIGIN,
    referer: `${CHAT_ORIGIN}/`,
    'user-agent': USER_AGENT,
    ...extra,
  }
}

function combineSignals(signals) {
  const active = signals.filter((signal) => signal !== undefined && signal !== null)
  if (active.length === 0) return undefined
  if (active.length === 1) return active[0]
  return AbortSignal.any(active)
}

function abortReason(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const error = new Error('操作已取消')
  error.name = 'AbortError'
  return error
}

function requestSignal(callerSignal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return {
    signal: combineSignals([callerSignal, timeout]),
    timeout,
  }
}

function parseSseBlock(block) {
  let event = 'message'
  const data = []
  for (const rawLine of block.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '' || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  return { event, data: data.join('\n') }
}

/**
 * Live DeepSeek chat website client.
 */
export class DeepSeekChatClient {
  /**
   * @param {{ token: string, fetchImpl?: typeof fetch, timeoutMs?: number, origin?: string }} options
   */
  constructor(options) {
    if (typeof options?.token !== 'string' || options.token === '') {
      throw new DeepSeekWebError('缺少 DeepSeek 网页端登录凭据。')
    }
    this.token = options.token
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.timeoutMs = Number.isInteger(options.timeoutMs) ? options.timeoutMs : 30_000
    this.origin = options.origin ?? CHAT_ORIGIN
  }

  headers(extra) {
    return headersFor(this.token, extra)
  }

  async requestJson(path, options = {}) {
    const method = options.method ?? 'GET'
    const url = new URL(path, this.origin)
    if (options.query !== undefined) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value))
      }
    }
    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.timeoutMs)
    const signal = combineSignals([options.signal, timeout])
    let response
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: this.headers({
          ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(options.headers ?? {}),
        }),
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal,
      })
    } catch (error) {
      if (options.signal?.aborted) throw abortReason(options.signal)
      if (timeout.aborted) throw new DeepSeekWebError('DeepSeek 网页请求超时。')
      throw new DeepSeekWebError('无法连接 DeepSeek 网页端，请检查网络后重试。', { cause: error })
    }
    let text
    try {
      text = await response.text()
    } catch (error) {
      if (options.signal?.aborted) throw abortReason(options.signal)
      if (timeout.aborted) throw new DeepSeekWebError('DeepSeek 网页请求超时。')
      throw new DeepSeekWebError('读取 DeepSeek 网页响应失败。', { cause: error })
    }
    if (!response.ok) {
      let payload
      try { payload = JSON.parse(text) } catch { /* The status is enough. */ }
      if (payload !== null && typeof payload === 'object') {
        const code = Number(payload.code ?? payload.data?.biz_code ?? 0)
        if (Number.isFinite(code) && code !== 0) throw makeApiError(code, payload.msg ?? payload.data?.biz_msg, response.status)
      }
      if (response.status === 401) {
        throw new DeepSeekAuthError(undefined, { status: 401 })
      }
      if (response.status === 429) {
        throw new DeepSeekWebError('DeepSeek 网页端请求过于频繁，请稍后重试。', { status: 429 })
      }
      throw new DeepSeekWebError(`DeepSeek 网页接口返回 HTTP ${response.status}。`, { status: response.status })
    }
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      throw new DeepSeekWebError('DeepSeek 网页接口返回了无法解析的响应。', { status: response.status })
    }
    return checkPayload(payload, response.status)
  }

  /**
   * The account behind the current website token.
   * @returns {Promise<{ id: string, email: string|null, mobileNumber: string|null }>}
   */
  async currentUser() {
    const payload = await this.requestJson('/api/v0/users/current')
    const data = bizDataOf(payload)
    if (data === null || typeof data !== 'object' || typeof data.id !== 'string' || data.id === '') {
      throw new DeepSeekWebError('DeepSeek 网页没有返回当前账号信息。')
    }
    return {
      id: data.id,
      email: typeof data.email === 'string' ? data.email : null,
      mobileNumber: typeof data.mobile_number === 'string' ? data.mobile_number : null,
    }
  }

  /**
   * One page of the website's conversation list.
   * @param {{ count?: number, cursor?: { pinned: boolean, updatedAtSeconds: number|null }, signal?: AbortSignal }} [options]
   * @returns {Promise<{ sessions: object[], hasMore: boolean, last: object|null }>}
   */
  async listPage(options = {}) {
    const count = options.count ?? 100
    if (!Number.isInteger(count) || count < 2 || count > 100) {
      throw new DeepSeekWebError('对话列表每页数量必须在 2–100 之间。')
    }
    const query = { count }
    if (options.cursor !== undefined) {
      query.mode = 'lte'
      query['lte_cursor.pinned'] = options.cursor.pinned ? 'true' : 'false'
      query['lte_cursor.updated_at'] = options.cursor.updatedAtSeconds ?? undefined
    }
    const payload = await this.requestJson('/api/v0/chat_session/fetch_page', { query, signal: options.signal })
    const biz = bizDataOf(payload)
    if (biz === null || typeof biz !== 'object' || !Array.isArray(biz.chat_sessions)) {
      throw new DeepSeekWebError('DeepSeek 网页返回了无效的对话列表。')
    }
    const sessions = biz.chat_sessions.map(parseSession)
    return {
      sessions,
      hasMore: biz.has_more === true,
      last: sessions.length === 0 ? null : {
        pinned: sessions[sessions.length - 1].pinned,
        updatedAtSeconds: sessions[sessions.length - 1].updatedAtSeconds,
      },
    }
  }

  /**
   * Read one conversation and all of its branches from the live website.
   * @param {string} sessionId - conversation id.
   * @param {AbortSignal} [signal] - caller cancellation.
   * @returns {Promise<{ session: object, messages: object[] }>}
   */
  async history(sessionId, signal) {
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
      throw new DeepSeekWebError('对话 id 格式无效。')
    }
    const payload = await this.requestJson('/api/v0/chat/history_messages', {
      query: { chat_session_id: sessionId },
      signal,
    })
    const biz = bizDataOf(payload)
    if (biz === null || typeof biz !== 'object' || biz.chat_session === null ||
      typeof biz.chat_session !== 'object' || !Array.isArray(biz.chat_messages)) {
      throw new DeepSeekWebError('DeepSeek 网页返回了无效的对话内容。')
    }
    if (biz.chat_session.id !== sessionId) {
      throw new DeepSeekWebError('DeepSeek 网页返回的对话与请求的 id 不一致。')
    }
    return { session: biz.chat_session, messages: biz.chat_messages }
  }

  /**
   * Ask the website to prepare its conversation search index.
   * @param {AbortSignal} [signal] - caller cancellation.
   */
  async prepareSearch(signal) {
    await this.requestJson('/api/v0/index/prepare', { signal })
  }

  /**
   * Stream raw events from the website's conversation search. The caller must
   * parse and bound the events; the stream is cancelled when iteration stops.
   * @param {{ query: string, beforeSeqId?: string|null, signal?: AbortSignal }} options
   * @returns {AsyncGenerator<{ event: string, data: unknown }>}
   */
  async *searchEvents(options) {
    const url = new URL('/api/v0/index/query', this.origin)
    const timeout = AbortSignal.timeout(options.timeoutMs ?? Math.max(this.timeoutMs, 45_000))
    const signal = combineSignals([options.signal, timeout])
    let response
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: this.headers({
          accept: 'text/event-stream',
          'content-type': 'application/json',
        }),
        body: JSON.stringify({
          query: options.query,
          before_seq_id: options.beforeSeqId ?? null,
        }),
        signal,
      })
    } catch (error) {
      if (options.signal?.aborted) throw abortReason(options.signal)
      if (timeout.aborted) throw new DeepSeekWebError('DeepSeek 网页搜索请求超时。')
      throw new DeepSeekWebError('无法连接 DeepSeek 网页端，请检查网络后重试。', { cause: error })
    }
    if (!response.ok || (response.headers.get('content-type') ?? '').includes('application/json')) {
      let text
      try { text = await response.text() } catch { text = '' }
      let payload
      try { payload = JSON.parse(text) } catch { payload = null }
      if (payload !== null && typeof payload === 'object') checkPayload(payload, response.status)
      if (response.status === 401) throw new DeepSeekAuthError(undefined, { status: 401 })
      if (response.status === 429) {
        throw new DeepSeekWebError('DeepSeek 网页端请求过于频繁，请稍后重试。', { status: 429 })
      }
      throw new DeepSeekWebError(`DeepSeek 网页搜索接口返回 HTTP ${response.status}。`, { status: response.status })
    }
    if (response.body === null) throw new DeepSeekWebError('DeepSeek 网页搜索响应没有正文。')
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let eventName = null
    let dataLines = []
    const dispatch = () => {
      if (eventName === null && dataLines.length === 0) return null
      const event = eventName ?? 'message'
      const raw = dataLines.join('\n')
      eventName = null
      dataLines = []
      let data = raw
      if (raw !== '') {
        try { data = JSON.parse(raw) } catch { data = raw }
      }
      return { event, data }
    }
    try {
      let done = false
      while (!done) {
        const chunk = await reader.read()
        if (chunk.done) {
          buffer += decoder.decode()
          done = true
        } else {
          buffer += decoder.decode(chunk.value, { stream: true })
        }
        let newline
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          const clean = line.endsWith('\r') ? line.slice(0, -1) : line
          if (clean === '') {
            const parsed = dispatch()
            if (parsed !== null) {
              yield parsed
              if (parsed.event === 'close') return
            }
            continue
          }
          if (clean.startsWith(':')) continue
          const colon = clean.indexOf(':')
          const field = colon < 0 ? clean : clean.slice(0, colon)
          let value = colon < 0 ? '' : clean.slice(colon + 1)
          if (value.startsWith(' ')) value = value.slice(1)
          if (field === 'event') eventName = value
          else if (field === 'data') dataLines.push(value)
        }
        if (done) {
          if (buffer !== '') {
            const parsed = parseSseBlock(buffer)
            buffer = ''
            if (parsed.data !== '') yield { event: parsed.event, data: parsed.data }
          }
          const parsed = dispatch()
          if (parsed !== null) yield parsed
        }
      }
    } catch (error) {
      if (options.signal?.aborted) throw abortReason(options.signal)
      if (timeout.aborted) throw new DeepSeekWebError('DeepSeek 网页搜索请求超时。')
      throw new DeepSeekWebError('读取 DeepSeek 网页搜索响应失败。', { cause: error })
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock?.()
    }
  }
}
