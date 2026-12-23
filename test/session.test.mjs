import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PREFS_RECORD_KEY, SESSION_RECORD_KEY, DeepSeekSessionManager } from '../lib/session.js'

const TOKEN_A = 'pretend-old-token-aaaaaaaaaaaa'
const TOKEN_A2 = 'pretend-new-token-aaaaaaaaaaaa'
const TOKEN_B = 'pretend-token-bbbbbbbbbbbbbbbb'

function mmkvBytes(entries) {
  return Buffer.concat(entries.map((entry) => Buffer.from(JSON.stringify(entry))))
}

function makeMmkv(entries = [
  { token: TOKEN_A2, id: 'user-a', email: 'a***@example.test' },
  { token: TOKEN_B, id: 'user-b', email: 'b***@example.test' },
]) {
  return mmkvBytes(entries)
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeFetch(validTokens, userForToken) {
  const calls = []
  const fetchImpl = async (url, init) => {
    const pathname = new URL(String(url)).pathname
    calls.push({ pathname, auth: init?.headers?.authorization })
    if (pathname === '/api/v0/users/current') {
      const token = String(init?.headers?.authorization ?? '').replace(/^Bearer /, '')
      const user = userForToken[token]
      if (!validTokens.has(token) || user === undefined) {
        return jsonResponse({ code: 40003, msg: 'INVALID_TOKEN', data: null })
      }
      return jsonResponse({
        code: 0,
        data: {
          biz_code: 0,
          biz_data: {
            id: user.id,
            email: user.email,
            mobile_number: null,
            token: 'response-token-must-not-be-used',
          },
        },
      })
    }
    throw new Error(`unexpected test request ${pathname}`)
  }
  return { calls, fetchImpl }
}

function makeCredentials(initial = []) {
  const records = new Map(initial)
  return {
    records,
    async readRecord(key) {
      return records.get(key)
    },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
    async deleteRecord(key) {
      records.delete(key)
    },
  }
}

function record(token, userId, source = 'deepseek-app') {
  return {
    kind: 'grant',
    payload: {
      version: 1,
      token,
      userId,
      email: `${userId[0]}***@example.test`,
      source,
      updatedAt: 1798000000000,
    },
  }
}

function makeManager({ credentials, userId = 'user-a', appImport = true, appTokenReader, signedOut = false, profileId = null }) {
  const account = {
    async getPlatformSession() {
      if (signedOut) return null
      return { origin: 'https://platform.deepseek.com', token: 'platform-token', userId }
    },
    async getDeviceIdentity() {
      return { userId: profileId ?? userId, osVersion: 'test' }
    },
    async getProfile() {
      return { status: 'ready', value: { id: profileId ?? userId, name: '测试', contact: null } }
    },
  }
  const ctx = {
    get(name) {
      if (name === 'credentials') return credentials
      if (name === 'deepseekAccount') return account
      return undefined
    },
  }
  return new DeepSeekSessionManager({
    ctx,
    tokenSettings: {
      appImport,
      deviceSshHost: 'termux',
      suPath: '/system/bin/su',
      appTokenPath: '/data/data/com.deepseek.chat/files/mmkv/mmkv.default',
    },
    requestTimeoutMs: 5000,
    appTokenReader: appTokenReader ?? (async () => makeMmkv()),
  })
}

test('a stored token for the same DSH account is used without re-importing', async () => {
  const credentials = makeCredentials([[SESSION_RECORD_KEY, record(TOKEN_A, 'user-a')]])
  let readApp = 0
  const manager = makeManager({
    credentials,
    appTokenReader: async () => {
      readApp++
      return makeMmkv()
    },
  })
  const { fetchImpl, calls } = makeFetch(new Set([TOKEN_A]), { [TOKEN_A]: { id: 'user-a', email: 'a***@example.test' } })
  const result = await manager.withSession(async (client) => client.currentUser(), { fetchImpl })
  assert.equal(result.value.id, 'user-a')
  assert.equal(result.autoImported, false)
  assert.equal(readApp, 0)
  assert.equal(calls[0].pathname, '/api/v0/users/current')
})

test('an auth failure clears the token and retries once with the App token', async () => {
  const credentials = makeCredentials([[SESSION_RECORD_KEY, record(TOKEN_A, 'user-a')]])
  let readApp = 0
  const manager = makeManager({
    credentials,
    appTokenReader: async () => {
      readApp++
      return makeMmkv()
    },
  })
  const { fetchImpl } = makeFetch(
    new Set([TOKEN_A2]),
    { [TOKEN_A2]: { id: 'user-a', email: 'a***@example.test' } },
  )
  const result = await manager.withSession(async (client) => client.currentUser(), { fetchImpl })
  assert.equal(result.value.id, 'user-a')
  assert.equal(result.autoImported, true)
  assert.equal(readApp, 1)
  assert.equal(credentials.records.get(SESSION_RECORD_KEY).payload.token, TOKEN_A2)
  assert.equal(credentials.records.get(SESSION_RECORD_KEY).payload.userId, 'user-a')
  assert.ok(!JSON.stringify(result.value).includes(TOKEN_A2))
})

test('switching the DSH account replaces the website login with the matching App account', async () => {
  const credentials = makeCredentials([[SESSION_RECORD_KEY, record(TOKEN_A, 'user-a')]])
  const manager = makeManager({ credentials, userId: 'user-b' })
  const { fetchImpl } = makeFetch(
    new Set([TOKEN_A2, TOKEN_B]),
    {
      [TOKEN_A2]: { id: 'user-a', email: 'a***@example.test' },
      [TOKEN_B]: { id: 'user-b', email: 'b***@example.test' },
    },
  )
  const result = await manager.withSession(async (client) => client.currentUser(), { fetchImpl })
  assert.equal(result.value.id, 'user-b')
  assert.equal(credentials.records.get(SESSION_RECORD_KEY).payload.token, TOKEN_B)
  assert.equal(credentials.records.get(SESSION_RECORD_KEY).payload.userId, 'user-b')
  assert.equal(result.autoImported, true)
})

test('a missing login auto-imports only when the App has the current DSH account', async () => {
  const credentials = makeCredentials()
  const manager = makeManager({
    credentials,
    appTokenReader: async () => makeMmkv([{ token: TOKEN_A2, id: 'user-a', email: 'a***@example.test' }]),
  })
  const { fetchImpl } = makeFetch(
    new Set([TOKEN_A2]),
    { [TOKEN_A2]: { id: 'user-a', email: 'a***@example.test' } },
  )
  const result = await manager.ensureSession({ fetchImpl })
  assert.equal(result.session.userId, 'user-a')
  assert.equal(result.imported, true)

  const wrongAccount = makeCredentials()
  const missing = makeManager({
    credentials: wrongAccount,
    userId: 'user-c',
    appTokenReader: async () => makeMmkv(),
  })
  await assert.rejects(() => missing.ensureSession({ fetchImpl }), /没有当前 DSH 账号的网页登录态/)
  assert.equal(wrongAccount.records.has(SESSION_RECORD_KEY), false)
})

test('tokenFile login validates token and account before saving', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-deepseek-web-test-'))
  try {
    const tokenFile = path.join(directory, 'token.txt')
    const credentials = makeCredentials()
    const manager = makeManager({ credentials })
    const wrong = makeFetch(
      new Set([TOKEN_B]),
      { [TOKEN_B]: { id: 'user-b', email: 'b***@example.test' } },
    )
    await fs.writeFile(tokenFile, JSON.stringify({ value: TOKEN_B, __version: '0' }))
    await assert.rejects(
      () => manager.login({ tokenFile, fetchImpl: wrong.fetchImpl }),
      /另一个 DeepSeek 账号/,
    )
    assert.equal(credentials.records.has(SESSION_RECORD_KEY), false)

    const right = makeFetch(
      new Set([TOKEN_A]),
      { [TOKEN_A]: { id: 'user-a', email: 'a***@example.test' } },
    )
    await fs.writeFile(tokenFile, `userToken: ${TOKEN_A}`)
    const result = await manager.login({ tokenFile, fetchImpl: right.fetchImpl })
    assert.equal(result.userId, 'user-a')
    assert.equal(result.source, 'token-file')
    assert.equal(credentials.records.get(SESSION_RECORD_KEY).payload.token, TOKEN_A)
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
})

test('status validates the stored token without exposing it', async () => {
  const credentials = makeCredentials([[SESSION_RECORD_KEY, record(TOKEN_A, 'user-a')]])
  const manager = makeManager({ credentials })
  const { fetchImpl } = makeFetch(
    new Set([TOKEN_A]),
    { [TOKEN_A]: { id: 'user-a', email: 'a***@example.test' } },
  )
  const status = await manager.describeStatus({ fetchImpl })
  assert.equal(status.dshAccount.signedIn, true)
  assert.equal(status.webSession.synced, true)
  assert.equal(status.webSession.valid, true)
  assert.equal(status.webSession.accountId, 'user-a')
  assert.ok(!JSON.stringify(status).includes(TOKEN_A))

  const invalid = makeFetch(new Set(), {})
  const invalidStatus = await manager.describeStatus({ fetchImpl: invalid.fetchImpl })
  assert.equal(invalidStatus.webSession.valid, false)
  assert.match(invalidStatus.webSession.error, /失效/)
})

test('login and queries fail cleanly without a DSH DeepSeek account', async () => {
  const credentials = makeCredentials()
  const manager = makeManager({ credentials, signedOut: true })
  await assert.rejects(() => manager.login({}), /尚未在 DSH 登录 DeepSeek 账号/)
  const status = await manager.describeStatus()
  assert.equal(status.dshAccount.signedIn, false)
  assert.match(status.dshAccount.error, /尚未在 DSH 登录 DeepSeek 账号/)
})

test('auto import can be disabled for tokenFile-only setups', async () => {
  const credentials = makeCredentials()
  const manager = makeManager({ credentials, appImport: false })
  await assert.rejects(() => manager.ensureSession({}), /尚未同步当前 DSH 账号/)
  await assert.rejects(() => manager.importFromApp('user-a'), /关闭了/)
})

test('logout pauses auto-import until an explicit login', async () => {
  const credentials = makeCredentials([[SESSION_RECORD_KEY, record(TOKEN_A, 'user-a')]])
  let readApp = 0
  const manager = makeManager({
    credentials,
    appTokenReader: async () => {
      readApp++
      return makeMmkv()
    },
  })
  const logout = await manager.logout()
  assert.deepEqual(logout, { removed: true, autoImportSuppressed: true })
  assert.equal(credentials.records.has(SESSION_RECORD_KEY), false)
  assert.equal(credentials.records.has(PREFS_RECORD_KEY), true)
  await assert.rejects(
    () => manager.ensureSession({}),
    /自动导入已暂停/,
  )
  assert.equal(readApp, 0)

  const { fetchImpl } = makeFetch(
    new Set([TOKEN_A2]),
    { [TOKEN_A2]: { id: 'user-a', email: 'a***@example.test' } },
  )
  const loggedIn = await manager.login({ fetchImpl })
  assert.equal(loggedIn.userId, 'user-a')
  assert.equal(credentials.records.has(PREFS_RECORD_KEY), false)
  assert.equal(readApp, 1)
  const status = await manager.describeStatus({ fetchImpl })
  assert.equal(status.webSession.valid, true)
})
