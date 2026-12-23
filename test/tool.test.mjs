import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply } from '../index.js'
import { chatThermo, createFakeContext, makeExportZip } from './helpers.mjs'

function makeAccount() {
  const state = {
    token: 'secret-token-one',
    exports: 0,
    reads: 0,
    downloads: 0,
    status: 'finished',
    exportedAt: 1796000000000,
    client: null,
  }
  const account = {
    async getPlatformSession() {
      return { origin: 'https://platform.deepseek.com', token: state.token, userId: 'user-1' }
    },
    async getDeviceIdentity() {
      return { userId: 'user-1', osVersion: 'test' }
    },
    openChatHistoryExport(client) {
      state.client = client
      return {
        async request() {
          state.exports++
          return state.exports === 1 ? 'created' : 'exists'
        },
        async read() {
          state.reads++
          if (state.status === 'running') return { status: 'running' }
          if (state.status === 'none') return { status: 'none' }
          return { status: 'finished', downloadUrl: 'https://export.example.test/archive.zip', exportedAt: state.exportedAt }
        },
      }
    },
  }
  return { state, account }
}

function installFetch(fixture, state) {
  const previous = globalThis.fetch
  globalThis.fetch = async (input) => {
    assert.equal(String(input), 'https://export.example.test/archive.zip')
    state.downloads++
    return new Response(new Uint8Array(fixture.bytes), {
      status: 200,
      headers: { 'content-length': String(fixture.bytes.length), 'content-type': 'application/zip' },
    })
  }
  return () => {
    globalThis.fetch = previous
  }
}

async function call(tool, name, args, signal = AbortSignal.timeout(30_000)) {
  return tool.execute({ action: name, ...args }, { signal })
}

test('tool reuses the DSH DeepSeek account, caches, lists, searches and reads', async () => {
  const fixture = await makeExportZip()
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-deepseek-web-cache-'))
  const { state, account } = makeAccount()
  const restoreFetch = installFetch(fixture, state)
  try {
    const { ctx, tools } = createFakeContext(account)
    apply(ctx, { cacheDirectory, maxArchiveBytes: 10_000_000, syncWaitSeconds: 0, pollIntervalMs: 200 })
    const tool = tools.get('deepseek_web')
    assert.ok(tool)
    assert.deepEqual(tool.parameters.required, ['action'])

    const status = JSON.parse(await call(tool, 'status'))
    assert.equal(status.account.signedIn, true)
    assert.equal(status.account.serviceAvailable, true)
    assert.equal(status.cache.available, false)
    assert.match(status.notes.join(' '), /自动向 DeepSeek 请求导出/)
    assert.equal(status.account.userId, 'user-1')

    const firstList = JSON.parse(await call(tool, 'list', {}))
    assert.equal(firstList.total, 2)
    assert.equal(firstList.returned, 2)
    assert.equal(firstList.items[0].title, '旅行计划')
    assert.equal(firstList.items[1].title, '物理化学复习')
    assert.equal(firstList.items[1].pinned, true)
    assert.equal(state.exports, 1)
    assert.equal(state.downloads, 1)
    assert.equal(state.client.locale, 'zh_CN')
    assert.equal(typeof state.client.version, 'string')
    assert.equal(typeof state.client.timezoneOffsetSeconds, 'number')

    const secondList = JSON.parse(await call(tool, 'list', {}))
    assert.equal(secondList.total, 2)
    assert.equal(state.exports, 1)
    assert.equal(state.downloads, 1)

    const filtered = JSON.parse(await call(tool, 'list', { query: '物理' }))
    assert.equal(filtered.total, 1)
    assert.equal(filtered.items[0].title, '物理化学复习')

    const search = JSON.parse(await call(tool, 'search', { query: '热力学 公式' }))
    assert.equal(search.total, 1)
    assert.equal(search.items[0].id, chatThermo.id)
    assert.ok(search.items[0].matches.length >= 1)
    assert.ok(search.items[0].matches.some((match) => match.snippet.includes('公式')))

    const titleOnlySearch = JSON.parse(await call(tool, 'search', { query: '旅行' }))
    assert.equal(titleOnlySearch.total, 1)
    assert.equal(titleOnlySearch.items[0].titleMatched, true)

    const head = await call(tool, 'get', { id: chatThermo.id, messageStart: 1, messageLimit: 1 })
    assert.match(head, /# 物理化学复习/)
    assert.match(head, /### \[1\] 用户/)
    assert.match(head, /messageStart=2/)
    assert.doesNotMatch(head, /旁支/)

    const full = await call(tool, 'get', { id: chatThermo.id, includeThinking: true })
    assert.match(full, /思考过程/)
    assert.match(full, /公式为 ΔU = Q \+ W/)

    const detailed = await call(tool, 'get', { id: chatThermo.id, includeToolCalls: true })
    assert.match(detailed, /网页搜索/)
    assert.match(detailed, /热力学课程/)

    // A different DSH DeepSeek grant retires the cache instead of serving the
    // previous account's conversations.
    state.token = 'secret-token-two'
    const afterSwitch = JSON.parse(await call(tool, 'list', {}))
    assert.equal(afterSwitch.total, 2)
    assert.equal(state.exports, 2)
    assert.equal(state.downloads, 2)
    const afterStatus = JSON.parse(await call(tool, 'status'))
    assert.equal(afterStatus.cache.accountMatches, true)

    const allOutputs = [JSON.stringify(status), JSON.stringify(firstList), search ? JSON.stringify(search) : '', head, full]
    assert.ok(!allOutputs.join('\n').includes('secret-token'))
    assert.ok(!allOutputs.join('\n').includes('secret-token-two'))
  } finally {
    restoreFetch()
    await fixture.cleanup()
    await fs.rm(cacheDirectory, { recursive: true, force: true })
  }
})

test('a pending export is reported without throwing away the existing cache', async () => {
  const fixture = await makeExportZip()
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-deepseek-web-cache-'))
  const { state, account } = makeAccount()
  const restoreFetch = installFetch(fixture, state)
  try {
    const { ctx, tools } = createFakeContext(account)
    apply(ctx, { cacheDirectory, maxArchiveBytes: 10_000_000, syncWaitSeconds: 0, pollIntervalMs: 200 })
    const tool = tools.get('deepseek_web')
    await call(tool, 'list', {}) // populate the cache

    state.status = 'running'
    const pending = JSON.parse(await call(tool, 'sync', { waitSeconds: 0 }))
    assert.equal(pending.synced, false)
    assert.equal(pending.pending, true)
    assert.equal(pending.serverStatus, 'running')
    assert.equal(pending.existingCache.chatCount, 2)

    const refreshPending = JSON.parse(await call(tool, 'list', { refresh: true, waitSeconds: 0 }))
    assert.equal(refreshPending.total, 2)
    assert.equal(refreshPending.syncPending, true)
    assert.match(refreshPending.note, /上一次导出/)

    state.status = 'finished'
    const refreshed = JSON.parse(await call(tool, 'sync', { waitSeconds: 0 }))
    assert.equal(refreshed.synced, true)
    assert.equal(refreshed.chatCount, 2)
    assert.equal(state.downloads, 2)
  } finally {
    restoreFetch()
    await fixture.cleanup()
    await fs.rm(cacheDirectory, { recursive: true, force: true })
  }
})

test('a first query with a pending export fails with a retry hint, then succeeds', async () => {
  const fixture = await makeExportZip()
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-deepseek-web-cache-'))
  const { state, account } = makeAccount()
  const restoreFetch = installFetch(fixture, state)
  try {
    const { ctx, tools } = createFakeContext(account)
    apply(ctx, { cacheDirectory, maxArchiveBytes: 10_000_000, syncWaitSeconds: 0, pollIntervalMs: 200 })
    const tool = tools.get('deepseek_web')
    state.status = 'running'
    await assert.rejects(
      () => call(tool, 'list', {}),
      /DeepSeek 仍在生成聊天记录导出/,
    )
    state.status = 'finished'
    const result = JSON.parse(await call(tool, 'list', {}))
    assert.equal(result.total, 2)
  } finally {
    restoreFetch()
    await fixture.cleanup()
    await fs.rm(cacheDirectory, { recursive: true, force: true })
  }
})

test('status and queries explain a missing DeepSeek account service', async () => {
  const cacheDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-deepseek-web-cache-'))
  try {
    const { ctx, tools } = createFakeContext(undefined)
    apply(ctx, { cacheDirectory })
    const tool = tools.get('deepseek_web')
    const status = JSON.parse(await call(tool, 'status'))
    assert.equal(status.account.serviceAvailable, false)
    assert.equal(status.account.signedIn, false)
    assert.match(status.notes.join(' '), /没有挂载 DeepSeek 账号服务/)
    await assert.rejects(() => call(tool, 'list', {}), /没有挂载 DeepSeek 账号服务/)
  } finally {
    await fs.rm(cacheDirectory, { recursive: true, force: true })
  }
})
