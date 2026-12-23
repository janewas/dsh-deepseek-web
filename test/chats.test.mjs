import assert from 'node:assert/strict'
import test from 'node:test'
import { ZipArchive } from '../lib/zip.js'
import {
  makeSnippet,
  parseConversation,
  readConversation,
  readExportHeader,
  renderMessage,
  searchConversation,
  tokenizeQuery,
  visibleMessageText,
} from '../lib/chats.js'
import { chatThermo, chatTravel, makeExportZip } from './helpers.mjs'

test('ZIP reader and export header', async () => {
  const fixture = await makeExportZip()
  try {
    const archive = await ZipArchive.open(fixture.zipPath)
    try {
      assert.equal(archive.has('manifest.json'), true)
      const header = await readExportHeader(archive)
      assert.equal(header.chatCount, 2)
      assert.equal(header.skippedIndexRows, 1)
      assert.deepEqual(header.entries.map((entry) => entry.title), ['旅行计划', '物理化学复习'])
      const manifestBytes = await archive.read('manifest.json')
      assert.deepEqual(JSON.parse(manifestBytes.toString('utf8')), { export_format_version: 3 })
    } finally {
      await archive.close()
    }
  } finally {
    await fixture.cleanup()
  }
})

test('selects the current branch instead of the newest branch', () => {
  const conversation = parseConversation(Buffer.from(JSON.stringify(chatTravel)), chatTravel.id)
  assert.equal(conversation.messages.length, 4)
  assert.equal(conversation.totalMessageCount, 5)
  assert.deepEqual(conversation.messages.map((message) => message.id), [1, 2, 3, 4])
  assert.ok(!visibleMessageText(conversation.messages[3]).includes('旁支'))
})

test('root fallback picks the greatest message id when current_message_id is absent', () => {
  const file = { ...chatTravel, current_message_id: null }
  const conversation = parseConversation(Buffer.from(JSON.stringify(file)), chatTravel.id)
  assert.deepEqual(conversation.messages.map((message) => message.id), [1, 2, 5])
})

test('search matches title or message text and requires every term', async () => {
  const fixture = await makeExportZip()
  try {
    const archive = await ZipArchive.open(fixture.zipPath)
    try {
      const thermo = await readConversation(archive, chatThermo.id)
      const travel = await readConversation(archive, chatTravel.id)
      const titleOnly = searchConversation(travel, tokenizeQuery('旅行'))
      assert.ok(titleOnly)
      assert.equal(titleOnly.titleMatched, true)
      assert.equal(titleOnly.matchCount, 0)
      assert.ok(searchConversation(thermo, tokenizeQuery('热力学')))
      assert.ok(searchConversation(thermo, tokenizeQuery('热力学 公式')))
      assert.equal(searchConversation(thermo, tokenizeQuery('热力学 杭州')), null)
      assert.equal(searchConversation(travel, tokenizeQuery('旁支')), null)
      assert.ok(searchConversation(travel, tokenizeQuery('杭州')))
      const snippet = makeSnippet('  ' + '前'.repeat(300) + '热力学' + '后'.repeat(300) + '  ', ['热力学'])
      assert.ok(snippet.includes('热力学'))
      assert.ok(snippet.length <= 242)
    } finally {
      await archive.close()
    }
  } finally {
    await fixture.cleanup()
  }
})

test('message rendering includes optional thinking and tool steps', () => {
  const reply = chatThermo.messages[1]
  const plain = renderMessage(reply, 2, {})
  assert.ok(plain.includes('热力学第一定律'))
  assert.ok(!plain.includes('思考过程'))
  assert.ok(!plain.includes('网页搜索'))
  const detailed = renderMessage(reply, 2, { includeThinking: true, includeToolCalls: true })
  assert.ok(detailed.includes('**思考过程**'))
  assert.ok(detailed.includes('**网页搜索**'))
  assert.ok(detailed.includes('### [2] DeepSeek'))
  const user = renderMessage(chatThermo.messages[2], 3, {})
  assert.ok(user.includes('[附件] 笔记.pdf'))
  const linked = renderMessage(chatThermo.messages[3], 4, { includeToolCalls: true })
  assert.ok(linked.includes('[热力学课程](https://example.test/lesson)'))
})
