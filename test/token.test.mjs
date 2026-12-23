import assert from 'node:assert/strict'
import test from 'node:test'
import {
  extractUserTokensFromMmkv,
  normalizeTokenSettings,
  parseTokenFileText,
} from '../lib/token.js'

const TOKEN_A = 'pretend-token-aaaaaaaaaaaaaaaa'
const TOKEN_B = 'pretend-token-bbbbbbbbbbbbbbbb'

test('MMKV import keeps only entries for the requested DSH account', () => {
  const objectA = JSON.stringify({ token: TOKEN_A, id: 'user-a', email: 'a***@example.test' })
  const objectB = JSON.stringify({ token: TOKEN_B, id: 'user-b', email: 'b***@example.test' })
  const bytes = Buffer.concat([
    Buffer.from([0x01, 0x02, 0x00, 0xff]),
    Buffer.from(objectA),
    Buffer.from([0x7f, 0x00]),
    Buffer.from(objectA),
    Buffer.from(objectB),
    Buffer.from([0x00]),
  ])
  const found = extractUserTokensFromMmkv(bytes, 'user-a')
  assert.deepEqual(found, [{ token: TOKEN_A, id: 'user-a', email: 'a***@example.test' }])
  assert.deepEqual(extractUserTokensFromMmkv(bytes, 'user-b').map((item) => item.token), [TOKEN_B])
  assert.deepEqual(extractUserTokensFromMmkv(bytes, 'user-missing'), [])
})

test('token files accept raw, localStorage JSON, and labelled forms', () => {
  assert.equal(parseTokenFileText(TOKEN_A), TOKEN_A)
  assert.equal(parseTokenFileText(`\uFEFF${TOKEN_A}\n`), TOKEN_A)
  assert.equal(parseTokenFileText(JSON.stringify({ value: TOKEN_A, __version: '0' })), TOKEN_A)
  assert.equal(parseTokenFileText(JSON.stringify({ userToken: TOKEN_A })), TOKEN_A)
  assert.equal(parseTokenFileText(`userToken: ${TOKEN_A}`), TOKEN_A)
  assert.equal(parseTokenFileText(`userToken=${TOKEN_A}`), TOKEN_A)
  assert.equal(parseTokenFileText('not a token'), null)
  assert.equal(parseTokenFileText('{"other":"value"}'), null)
})

test('token import settings reject unsafe host/path values', () => {
  assert.deepEqual(normalizeTokenSettings({}), {
    deviceSshHost: 'termux',
    suPath: '/system/bin/su',
    appTokenPath: '/data/data/com.deepseek.chat/files/mmkv/mmkv.default',
    appImport: true,
  })
  assert.throws(() => normalizeTokenSettings({ deviceSshHost: '-oProxyCommand=evil' }), /deviceSshHost/)
  assert.throws(() => normalizeTokenSettings({ appTokenPath: '/data/../etc/passwd' }), /appTokenPath/)
  assert.throws(() => normalizeTokenSettings({ suPath: 'su' }), /suPath/)
  assert.throws(() => normalizeTokenSettings({ appImport: 'yes' }), /appImport/)
})
