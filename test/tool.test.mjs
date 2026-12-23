import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'
import { SESSION_RECORD_KEY } from '../lib/session.js'

const TOKEN = 'tool-test-token-aaaaaaaaaaaaaaaa'
const TOKEN_FILE_VALUE = 'tool-file-token-bbbbbbbbbbbbbbbbb'

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function sseResponse(text) {
  return new Response(text, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  })
}

function makeFetch() {
  const users = {
    [TOKEN]: { id: 'user-a', email: 'a***@example.test' },
    [TOKEN_FILE_VALUE]: { id: 'user-a', email: 'a***@example.test' },
  }
  return async (url, init) => {
    const parsed = new URL(String(url))
    if (parsed.pathname === '/api/v0/users/current') {
      const token = String(init?.headers?.authorization ?? '').replace(/^Bearer /, '')
      const user = users[token]
      return user === undefined
        ? jsonResponse({ code: 40003, msg: 'INVALID_TOKEN', data: null })
        : jsonResponse({
          code: 0,
          data: { biz_code: 0, biz_data: { ...user, mobile_number: null, token: 'server-echo' } },
        })
    }
    if (parsed.pathname === '/api/v0/chat_session/fetch_page') {
      return jsonResponse({
        code: 0,
        data: {
          biz_code: 0,
          biz_data: {
            chat_sessions: [
              { id: 's1', title: '今晚聊的物理化学', pinned: false, updated_at: 1798000000 },
              { id: 's2', title: '旅行计划', pinned: false, updated_at: 1797000000 },
            ],
            has_more: false,
          },
        },
      })
    }
    if (parsed.pathname === '/api/v0/chat/history_messages') {
      return jsonResponse({
        code: 0,
        data: {
          biz_code: 0,
          biz_data: {
            chat_session: {
              id: 's1',
              title: '今晚聊的物理化学',
              current_message_id: 2,
              updated_at: 1798000000,
              pinned: false,
            },
            chat_messages: [
              {
                message_id: 1,
                parent_id: null,
                role: 'USER',
                status: 'FINISHED',
                fragments: [{ type: 'REQUEST', content: '帮我总结热力学第一定律' }],
              },
              {
                message_id: 2,
                parent_id: 1,
                role: 'ASSISTANT',
                status: 'FINISHED',
                fragments: [
                  { type: 'THINK', content: '先回忆能量守恒。' },
                  { type: 'RESPONSE', content: '热力学第一定律是能量守恒定律在热现象中的表述。' },
                ],
              },
            ],
          },
        },
      })
    }
    if (parsed.pathname === '/api/v0/index/prepare') {
      return jsonResponse({ code: 0, data: { biz_code: 0, biz_data: null } })
    }
    if (parsed.pathname === '/api/v0/index/query') {
      const request = JSON.parse(init.body)
      if (request.query === '旅行') {
        return sseResponse([
          'event: status\ndata: {"queried_seq_id":"0"}\n\n',
          'event: close\ndata: {"close_reason":"success"}\n\n',
        ].join(''))
      }
      const item = {
        chat_session_id: 's1',
        message_id: 2,
        message_role: 'ASSISTANT',
        timestamp: 1798000002,
        seq_id: '1',
        chat_session_title: { parts: [{ text: '今晚聊的物理化学' }], is_begin: true, is_end: true },
        content: {
          parts: [{ text: '热力学', highlight: true }, { text: '第一定律是能量守恒', highlight: false }],
          is_begin: true,
          is_end: true,
        },
        is_think: false,
        files: [],
        branch_index: 1,
        total_branches: 1,
      }
      return sseResponse([
        'event: item\ndata: ' + JSON.stringify(item) + '\n\n',
        'event: status\ndata: {"queried_seq_id":"0"}\n\n',
        'event: close\ndata: {"close_reason":"success"}\n\n',
      ].join(''))
    }
    throw new Error(`unexpected test request ${parsed.pathname}`)
  }
}

function makeCtx() {
  const records = new Map([[
    SESSION_RECORD_KEY,
    {
      kind: 'grant',
      payload: {
        version: 1,
        token: TOKEN,
        userId: 'user-a',
        email: 'a***@example.test',
        source: 'deepseek-app',
        updatedAt: 1798000000000,
      },
    },
  ]])
  const credentials = {
    async readRecord(key) { return records.get(key) },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
    async deleteRecord(key) { records.delete(key) },
  }
  const account = {
    async getPlatformSession() {
      return { origin: 'https://platform.deepseek.com', token: 'platform-token', userId: 'user-a' }
    },
    async getDeviceIdentity() {
      return { userId: 'user-a', osVersion: 'test' }
    },
  }
  const tools = new Map()
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    effect(effect) {
      effect()
    },
    get(name) {
      if (name === 'credentials') return credentials
      if (name === 'deepseekAccount') return account
      return undefined
    },
  }
  return { ctx, tools, records }
}

test('deepseek_web reads live list, search, history and login through the DSH account', async () => {
  const previousFetch = globalThis.fetch
  const fetchImpl = makeFetch()
  globalThis.fetch = fetchImpl
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-deepseek-web-tool-'))
  const { ctx, tools, records } = makeCtx()
  try {
    apply(ctx, { requestTimeoutMs: 5000, deviceSshHost: 'termux' })
    const tool = tools.get('deepseek_web')
    assert.ok(tool)
    assert.deepEqual(tool.parameters.required, ['action'])
    assert.deepEqual(tool.parameters.properties.action.enum, ['status', 'login', 'logout', 'list', 'search', 'get'])

    const status = JSON.parse(await tool.execute({ action: 'status' }, {}))
    assert.equal(status.dshAccount.signedIn, true)
    assert.equal(status.dshAccount.userId, 'user-a')
    assert.equal(status.webSession.valid, true)
    assert.equal(status.webSession.accountId, 'user-a')
    assert.ok(!JSON.stringify(status).includes(TOKEN))

    const list = JSON.parse(await tool.execute({ action: 'list', query: '物理' }, {}))
    assert.equal(list.query, '物理')
    assert.equal(list.returned, 1)
    assert.equal(list.hasMore, false)
    assert.equal(list.items[0].id, 's1')
    assert.equal(list.items[0].title, '今晚聊的物理化学')
    assert.match(list.items[0].updatedAt, /^2026-/)
    assert.ok(!JSON.stringify(list).includes(TOKEN))

    const search = JSON.parse(await tool.execute({ action: 'search', query: '热力学' }, {}))
    assert.equal(search.query, '热力学')
    assert.equal(search.returned, 1)
    assert.equal(search.hasMore, false)
    assert.equal(search.items[0].id, 's1')
    assert.equal(search.items[0].matches[0].messageId, 2)
    assert.equal(search.items[0].matches[0].roleLabel, 'DeepSeek')
    assert.match(search.items[0].matches[0].snippet, /热力学/)
    assert.ok(!JSON.stringify(search).includes(TOKEN))

    const titleSearch = JSON.parse(await tool.execute({ action: 'search', query: '旅行' }, {}))
    assert.equal(titleSearch.returned, 1)
    assert.equal(titleSearch.items[0].id, 's2')
    assert.equal(titleSearch.items[0].titleMatched, true)
    assert.deepEqual(titleSearch.items[0].matches, [])

    const got = await tool.execute({ action: 'get', id: 's1', messageId: 2, includeThinking: true }, {})
    assert.match(got, /# 今晚聊的物理化学/)
    assert.match(got, /在线读取于/)
    assert.match(got, /### \[2\] DeepSeek/)
    assert.match(got, /先回忆能量守恒/)
    assert.match(got, /热力学第一定律是能量守恒定律/)

    const tokenFile = path.join(directory, 'token.txt')
    await fs.writeFile(tokenFile, `userToken: ${TOKEN_FILE_VALUE}`)
    const login = JSON.parse(await tool.execute({
      action: 'login',
      tokenFile,
    }, { agent: { session: { header: { cwd: directory } } } }))
    assert.equal(login.ok, true)
    assert.equal(login.account.userId, 'user-a')
    assert.equal(login.account.source, 'token-file')
    assert.equal(records.get(SESSION_RECORD_KEY).payload.token, TOKEN_FILE_VALUE)
    assert.ok(!JSON.stringify(login).includes(TOKEN_FILE_VALUE))

    const logout = JSON.parse(await tool.execute({ action: 'logout' }, {}))
    assert.equal(logout.ok, true)
    assert.equal(logout.removed, true)
    assert.equal(records.has(SESSION_RECORD_KEY), false)
    await assert.rejects(
      () => tool.execute({ action: 'list' }, {}),
      /自动导入已暂停/,
    )
  } finally {
    globalThis.fetch = previousFetch
    await fs.rm(directory, { recursive: true, force: true })
  }
})
