import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DeepSeekAuthError,
  DeepSeekChatClient,
  DeepSeekWebError,
  timestampMs,
} from '../lib/api.js'

const TOKEN = 'test-token-aaaaaaaaaaaaaaaa'

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

test('chat list pages use the live website cursor', async () => {
  const calls = []
  const client = new DeepSeekChatClient({
    token: TOKEN,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return jsonResponse({
        code: 0,
        data: {
          biz_code: 0,
          biz_data: {
            chat_sessions: [
              { id: 's1', title: '第一个对话', pinned: false, updated_at: 1798000000.5, model_type: 'chat' },
              { id: 's2', title: '第二个对话', pinned: true, updated_at: 1797000000 },
            ],
            has_more: true,
          },
        },
      })
    },
  })
  const first = await client.listPage({ count: 2 })
  assert.equal(first.sessions.length, 2)
  assert.equal(first.sessions[0].updatedAt, 1798000000500)
  assert.equal(first.sessions[0].updatedAtSeconds, 1798000000.5)
  assert.equal(first.hasMore, true)
  assert.deepEqual(first.last, { pinned: true, updatedAtSeconds: 1797000000 })
  const firstUrl = calls[0].url
  assert.equal(firstUrl.pathname, '/api/v0/chat_session/fetch_page')
  assert.equal(firstUrl.searchParams.get('count'), '2')
  assert.equal(calls[0].init.headers.authorization, `Bearer ${TOKEN}`)
  assert.equal(calls[0].init.headers['x-client-platform'], 'web')

  await client.listPage({ count: 2, cursor: first.last })
  const secondUrl = calls[1].url
  assert.equal(secondUrl.searchParams.get('mode'), 'lte')
  assert.equal(secondUrl.searchParams.get('lte_cursor.pinned'), 'true')
  assert.equal(secondUrl.searchParams.get('lte_cursor.updated_at'), '1797000000')
  assert.equal(timestampMs(1797000000), 1797000000000)
  assert.equal(timestampMs(1797000000000), 1797000000000)
})

test('current user ignores the response token, and auth errors stay token-free', async () => {
  const client = new DeepSeekChatClient({
    token: TOKEN,
    fetchImpl: async () => jsonResponse({
      code: 0,
      data: {
        biz_code: 0,
        biz_data: {
          id: 'user-1',
          email: 'a***@example.test',
          mobile_number: '1**********',
          token: 'server-should-not-leak',
        },
      },
    }),
  })
  const user = await client.currentUser()
  assert.deepEqual(user, { id: 'user-1', email: 'a***@example.test', mobileNumber: '1**********' })
  assert.ok(!JSON.stringify(user).includes('server-should-not-leak'))

  const invalid = new DeepSeekChatClient({
    token: TOKEN,
    fetchImpl: async () => jsonResponse({ code: 40003, msg: 'INVALID_TOKEN', data: null }),
  })
  await assert.rejects(
    () => invalid.currentUser(),
    (error) => error instanceof DeepSeekAuthError && !error.message.includes(TOKEN),
  )

  const missing = new DeepSeekChatClient({
    token: TOKEN,
    fetchImpl: async () => new Response('', { status: 401 }),
  })
  await assert.rejects(() => missing.currentUser(), DeepSeekAuthError)

  const restricted = new DeepSeekChatClient({
    token: TOKEN,
    fetchImpl: async () => jsonResponse({ code: 40029, msg: 'IP_ACCESS_RESTRICTED', data: null }),
  })
  await assert.rejects(
    () => restricted.currentUser(),
    (error) => error instanceof DeepSeekWebError && /网络出口/.test(error.message),
  )
})

test('history endpoint validates the session id and response binding', async () => {
  const calls = []
  const client = new DeepSeekChatClient({
    token: TOKEN,
    fetchImpl: async (url) => {
      calls.push(url)
      return jsonResponse({
        code: 0,
        data: {
          biz_code: 0,
          biz_data: {
            chat_session: { id: 'session-1', title: 'T', current_message_id: 2 },
            chat_messages: [{ message_id: 1 }, { message_id: 2 }],
          },
        },
      })
    },
  })
  const history = await client.history('session-1')
  assert.equal(history.session.id, 'session-1')
  assert.equal(history.messages.length, 2)
  assert.equal(calls[0].searchParams.get('chat_session_id'), 'session-1')

  await assert.rejects(() => client.history('../bad'), DeepSeekWebError)
  assert.equal(calls.length, 1)

  const mismatched = new DeepSeekChatClient({
    token: TOKEN,
    fetchImpl: async () => jsonResponse({
      code: 0,
      data: {
        biz_code: 0,
        biz_data: { chat_session: { id: 'other' }, chat_messages: [] },
      },
    }),
  })
  await assert.rejects(() => mismatched.history('session-1'), /不一致/)
})

test('search stream parses split SSE events and stops at close', async () => {
  const encoder = new TextEncoder()
  const text = [
    'event: item\ndata: {"chat_session_id":"s1","message_id":7,"content":{"parts":[{"text":"物理化学"}]}}\n\n',
    'event: chat_session_title_item\ndata: {"id":"s2","title":{"parts":[{"text":"标题"}]}}\n\n',
    'event: status\ndata: {"queried_seq_id":"12345"}\n\n',
    'event: close\ndata: {"close_reason":"success"}\n\n',
    'event: item\ndata: {"should":"not arrive"}\n\n',
  ].join('')
  const bytes = encoder.encode(text)
  const chunks = [bytes.slice(0, 17), bytes.slice(17, 95), bytes.slice(95, 96), bytes.slice(96)]
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  const client = new DeepSeekChatClient({
    token: TOKEN,
    fetchImpl: async () => new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    }),
  })
  const events = []
  for await (const event of client.searchEvents({ query: '物理化学' })) events.push(event)
  assert.equal(events.length, 4)
  assert.equal(events[0].event, 'item')
  assert.equal(events[0].data.chat_session_id, 's1')
  assert.equal(events[1].event, 'chat_session_title_item')
  assert.equal(events[1].data.title.parts[0].text, '标题')
  assert.equal(events[2].data.queried_seq_id, '12345')
  assert.equal(events[3].event, 'close')
})

test('breaking out of the search stream cancels the underlying reader', async () => {
  let cancelled = false
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('event: item\ndata: {"chat_session_id":"s1"}\n\n'))
    },
    cancel() {
      cancelled = true
    },
  })
  const client = new DeepSeekChatClient({
    token: TOKEN,
    fetchImpl: async () => new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
  })
  for await (const event of client.searchEvents({ query: 'x' })) {
    assert.equal(event.event, 'item')
    break
  }
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(cancelled, true)
})

test('search endpoint reports JSON auth errors', async () => {
  const client = new DeepSeekChatClient({
    token: TOKEN,
    fetchImpl: async () => jsonResponse({ code: 40003, msg: 'INVALID_TOKEN', data: null }),
  })
  await assert.rejects(
    async () => {
      for await (const _event of client.searchEvents({ query: 'x' })) { /* empty */ }
    },
    (error) => error instanceof DeepSeekAuthError && !error.message.includes(TOKEN),
  )
})
