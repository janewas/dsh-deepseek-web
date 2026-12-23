import assert from 'node:assert/strict'
import test from 'node:test'
import {
  branchIndexOf,
  cleanTitle,
  clipSnippet,
  renderConversationPage,
  renderMessage,
  richText,
  selectBranch,
} from '../lib/render.js'

const SESSION = {
  id: 'session-1',
  title: '物理化学复习',
  current_message_id: 4,
  inserted_at: 1798000000,
  updated_at: 1798001000,
  pinned: false,
}

const MESSAGES = [
  {
    message_id: 1,
    parent_id: null,
    role: 'USER',
    status: 'FINISHED',
    inserted_at: 1798000001,
    fragments: [
      { type: 'REQUEST', content: '帮我总结热力学第一定律' },
      { type: 'FILE', files: [{ file_name: '笔记.pdf', file_size: 2048, is_image: false }] },
    ],
  },
  {
    message_id: 2,
    parent_id: 1,
    role: 'ASSISTANT',
    status: 'FINISHED',
    inserted_at: 1798000002,
    fragments: [
      { type: 'THINK', content: '用户想复习热力学第一定律。' },
      { type: 'RESPONSE', content: '热力学第一定律是能量守恒定律在热现象中的表述。' },
      {
        type: 'TOOL_SEARCH',
        status: 'FINISHED',
        queries: [{ query: '热力学第一定律' }],
        results: [{ title: '热力学', url: 'https://example.test/thermo' }],
      },
    ],
  },
  {
    message_id: 3,
    parent_id: 2,
    role: 'USER',
    status: 'FINISHED',
    inserted_at: 1798000003,
    fragments: [{ type: 'REQUEST', content: '再给我一个公式' }],
  },
  {
    message_id: 4,
    parent_id: 3,
    role: 'ASSISTANT',
    status: 'FINISHED',
    inserted_at: 1798000004,
    fragments: [
      { type: 'RESPONSE', content: '公式为 ΔU = Q + W。' },
      { type: 'TOOL_OPEN', status: 'FINISHED', result: { title: '热力学课程', url: 'https://example.test/lesson' } },
      { type: 'READ_LINK', results: [{ title: '参考资料', url: 'https://example.test/ref' }] },
    ],
  },
  {
    message_id: 5,
    parent_id: 2,
    role: 'ASSISTANT',
    status: 'FINISHED',
    inserted_at: 1798000005,
    fragments: [{ type: 'RESPONSE', content: '旁支回答：不在当前分支。' }],
  },
]

test('live history selects the current branch, not the newest branch', () => {
  const branch = selectBranch(MESSAGES, SESSION.current_message_id)
  assert.deepEqual(branch.map((message) => message.message_id), [1, 2, 3, 4])
  const fallback = selectBranch(MESSAGES, null)
  assert.deepEqual(fallback.map((message) => message.message_id), [1, 2, 5])
  assert.equal(branchIndexOf(branch, 3), 3)
  assert.equal(branchIndexOf(branch, 99), 0)
})

test('message rendering keeps tool and thinking details optional', () => {
  const plain = renderMessage(MESSAGES[1], 2, {})
  assert.match(plain, /### \[2\] DeepSeek/)
  assert.match(plain, /热力学第一定律/)
  assert.doesNotMatch(plain, /思考过程/)
  assert.doesNotMatch(plain, /网页搜索/)
  const detailed = renderMessage(MESSAGES[1], 2, { includeThinking: true, includeToolCalls: true })
  assert.match(detailed, /\*\*思考过程\*\*/)
  assert.match(detailed, /\*\*网页搜索\*\*：热力学第一定律/)
  const linked = renderMessage(MESSAGES[3], 4, { includeToolCalls: true })
  assert.match(linked, /\*\*打开网页\*\*：热力学课程（https:\/\/example\.test\/lesson）/)
  assert.match(linked, /\[参考资料\]\(https:\/\/example\.test\/ref\)/)
  const attached = renderMessage(MESSAGES[0], 1, {})
  assert.match(attached, /\[附件\] 笔记\.pdf（2048 字节）/)
  assert.equal(cleanTitle('  a \n b  '), 'a b')
  assert.match(cleanTitle(''), /无标题/)
})

test('get pages through messages and offers a next messageStart', () => {
  const page = renderConversationPage({
    session: SESSION,
    branch: MESSAGES.slice(0, 4),
    fetchedAt: 1798002000000,
    options: {
      start: 1,
      messageLimit: 1,
      maxChars: 60_000,
      includeThinking: false,
      includeToolCalls: false,
    },
  })
  assert.match(page.text, /来源: chat\.deepseek\.com/)
  assert.match(page.text, /messageStart=2/)
  assert.equal(page.truncated, false)
  assert.equal(page.nextStart, 2)
})

test('truncating a long message tells the caller to reread the same messageStart', () => {
  const huge = {
    message_id: 1,
    parent_id: null,
    role: 'ASSISTANT',
    status: 'FINISHED',
    inserted_at: 1798000002,
    fragments: [{ type: 'RESPONSE', content: '很长'.repeat(3000) }],
  }
  const page = renderConversationPage({
    session: { ...SESSION, title: '长回复' },
    branch: [huge],
    fetchedAt: 1798002000000,
    options: {
      start: 1,
      messageLimit: 5,
      maxChars: 1000,
      includeThinking: false,
      includeToolCalls: false,
    },
  })
  assert.equal(page.truncated, true)
  assert.match(page.text, /相同的 messageStart=1/)
  assert.doesNotMatch(page.text, /messageStart=2/)
  assert.ok(page.text.length <= 1100)
})

test('search snippets collapse whitespace and stay bounded', () => {
  assert.equal(richText({ parts: [{ text: '热' }, { text: '力学' }] }), '热力学')
  assert.equal(richText({ parts: [{ text: '热力学' }], is_begin: false, is_end: false }), '…热力学…')
  assert.equal(richText(null), '')
  const clipped = clipSnippet('x'.repeat(2000))
  assert.equal(clipped.length, 500)
})
