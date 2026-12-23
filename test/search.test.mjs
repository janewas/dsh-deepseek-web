import assert from 'node:assert/strict'
import test from 'node:test'
import { searchConversations } from '../lib/search.js'
import { DeepSeekWebError } from '../lib/api.js'

function item(overrides = {}) {
  return {
    event: 'item',
    data: {
      chat_session_id: 's1',
      message_id: 2,
      message_role: 'ASSISTANT',
      timestamp: 1798000002,
      seq_id: '10',
      chat_session_title: { parts: [{ text: '标题一' }] },
      content: { parts: [{ text: '热力学' }, { text: '第一定律' }] },
      is_think: false,
      files: [],
      ...overrides,
    },
  }
}

function fakeClient(events, onPrepare = () => {}) {
  return {
    async prepareSearch() {
      onPrepare()
    },
    async *searchEvents() {
      for (const event of events) yield event
    },
  }
}

test('search groups message hits, skips thinking by default, and bounds chats', async () => {
  let prepared = 0
  const client = fakeClient([
    item({ chat_session_id: 's1', message_id: 2, is_think: true, content: { parts: [{ text: '隐藏思考' }] } }),
    item({ chat_session_id: 's1', message_id: 2, is_think: false }),
    item({ chat_session_id: 's1', message_id: 2, is_think: false }),
    {
      event: 'chat_session_title_item',
      data: { id: 's2', title: { parts: [{ text: '标题命中' }] }, timestamp: 1798000001 },
    },
    item({ chat_session_id: 's3', message_id: 1, content: { parts: [{ text: '另一个对话' }] } }),
    { event: 'status', data: { queried_seq_id: '5' } },
    { event: 'close', data: { close_reason: 'success' } },
  ], () => { prepared++ })
  const result = await searchConversations(client, {
    query: '热力学',
    limit: 2,
    includeThinking: false,
  })
  assert.equal(prepared, 1)
  assert.equal(result.returned, 2)
  assert.equal(result.hasMore, true)
  assert.deepEqual(result.items.map((group) => group.id), ['s1', 's2'])
  assert.equal(result.items[0].title, '标题一')
  assert.equal(result.items[0].matches.length, 1)
  assert.equal(result.items[0].matches[0].messageId, 2)
  assert.equal(result.items[0].matches[0].snippet, '热力学第一定律')
  assert.equal(result.items[1].titleMatched, true)
  assert.deepEqual(result.items[1].matches, [])

  const withThinking = await searchConversations(fakeClient([
    item({ is_think: true, content: { parts: [{ text: '隐藏思考' }] } }),
    { event: 'status', data: { queried_seq_id: '0' } },
    { event: 'close', data: { close_reason: 'success' } },
  ]), { query: '思考', limit: 1, includeThinking: true })
  assert.equal(withThinking.items[0].matches[0].isThinking, true)
})

test('search sends a close error as a readable failure', async () => {
  const client = fakeClient([
    { event: 'close', data: { close_reason: 'timeout' } },
  ])
  await assert.rejects(
    () => searchConversations(client, { query: 'x', limit: 1 }),
    (error) => error instanceof DeepSeekWebError && /超时/.test(error.message),
  )
})
