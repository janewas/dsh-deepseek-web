/**
 * Discovery of the chat.deepseek.com userToken.
 *
 * DSH's DeepSeek account grant is a Platform credential and the chat website
 * rejects it. On this phone the DeepSeek Android app already holds the chat
 * website's live userToken in its MMKV store. The import below reads that file
 * through the local Termux/root bridge, extracts only entries for the requested
 * DSH account id, and keeps the token in memory until validation. It is never
 * written to a log or returned in a tool result.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const TOKEN_PATTERN = /^[A-Za-z0-9+/=_.\-]{16,4096}$/
const SAFE_DEVICE_FIELD = /^[A-Za-z0-9][A-Za-z0-9._@:+-]*$/
const SAFE_DEVICE_PATH = /^\/[A-Za-z0-9._/-]+$/

function safeDevicePath(value, label) {
  if (typeof value !== 'string' || !SAFE_DEVICE_PATH.test(value) ||
    value.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new Error(`${label} 必须是绝对路径`)
  }
  return value
}

/**
 * Validate and normalize the token-import part of the plugin settings.
 * @param {Record<string, unknown>} [config] - raw plugin config.
 * @returns {{ deviceSshHost: string, suPath: string, appTokenPath: string, appImport: boolean }}
 */
export function normalizeTokenSettings(config = {}) {
  const deviceSshHost = config.deviceSshHost ?? 'termux'
  const suPath = config.suPath ?? '/system/bin/su'
  const appTokenPath = config.appTokenPath ?? '/data/data/com.deepseek.chat/files/mmkv/mmkv.default'
  const appImport = config.appImport ?? true
  if (typeof deviceSshHost !== 'string' || !SAFE_DEVICE_FIELD.test(deviceSshHost)) {
    throw new Error('deviceSshHost 必须是 SSH 配置里的主机别名')
  }
  safeDevicePath(suPath, 'suPath')
  safeDevicePath(appTokenPath, 'appTokenPath')
  if (typeof appImport !== 'boolean') throw new Error('appImport 必须是布尔值')
  return { deviceSshHost, suPath, appTokenPath, appImport }
}

function findObjectEnd(text, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth++
    else if (char === '}') {
      depth--
      if (depth === 0) return index + 1
    }
  }
  return -1
}

/**
 * Pull the `key_user_info` JSON objects out of the DeepSeek app's MMKV file and
 * return only entries whose `id` equals the requested account id.
 * @param {Buffer|Uint8Array} bytes - MMKV file bytes.
 * @param {string} userId - current DSH DeepSeek account id.
 * @returns {{ token: string, id: string, email: string|null }[]} matching entries, in file order.
 */
export function extractUserTokensFromMmkv(bytes, userId) {
  if (typeof userId !== 'string' || userId === '') return []
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const text = buffer.toString('latin1')
  const matches = []
  const seen = new Set()
  const pattern = /\{\s*"token"\s*:/g
  let found
  while ((found = pattern.exec(text)) !== null) {
    const start = found.index
    const end = findObjectEnd(text, start)
    if (end < 0) continue
    let object
    try {
      object = JSON.parse(buffer.subarray(start, end).toString('utf8'))
    } catch {
      continue
    }
    if (object === null || typeof object !== 'object' ||
      object.id !== userId || typeof object.token !== 'string' || object.token === '') continue
    if (!TOKEN_PATTERN.test(object.token)) continue
    if (seen.has(object.token)) continue
    seen.add(object.token)
    matches.push({
      token: object.token,
      id: object.id,
      email: typeof object.email === 'string' ? object.email : null,
    })
  }
  return matches
}

function findTokenValue(value, depth = 0) {
  if (typeof value === 'string') return TOKEN_PATTERN.test(value) ? value : null
  if (depth > 4 || value === null || typeof value !== 'object') return null
  for (const key of ['value', 'token', 'userToken', 'accessToken']) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      const found = findTokenValue(value[key], depth + 1)
      if (found !== null) return found
    }
  }
  return null
}

/**
 * Accept the common ways a website userToken is copied: the raw value, the
 * localStorage JSON (`{"value":"..."}`), or `userToken: ...`.
 * @param {string} text - file contents.
 * @returns {string|null} the token, or null when the text does not contain one.
 */
export function parseTokenFileText(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.replace(/^\uFEFF/, '').trim()
  if (trimmed === '') return null
  try {
    const parsed = JSON.parse(trimmed)
    const token = findTokenValue(parsed)
    if (token !== null) return token
  } catch {
    // Not JSON; try the labelled form below.
  }
  const labelled = /(?:^|\s)userToken\s*[:=]\s*["']?([A-Za-z0-9+/=_.\-]{16,4096})["']?/i.exec(trimmed)
  if (labelled !== null) return labelled[1]
  if (TOKEN_PATTERN.test(trimmed)) return trimmed
  return null
}

/**
 * Read the DeepSeek app's MMKV file through the configured Termux SSH host and
 * root shell. The data crosses only the local Host process's memory.
 * @param {{ deviceSshHost: string, suPath: string, appTokenPath: string }} settings
 * @returns {Promise<Buffer>} raw MMKV bytes.
 */
export async function readAppTokenFile(settings) {
  const command = `${settings.suPath} -c 'cat ${settings.appTokenPath}' | base64`
  let stdout
  try {
    const result = await run('ssh', [
      '-o', 'BatchMode=yes',
      '-o', 'ConnectTimeout=5',
      settings.deviceSshHost,
      command,
    ], { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' })
    stdout = result.stdout
  } catch (error) {
    const reason = error?.killed ? '超时' : (typeof error?.code === 'number' ? `退出码 ${error.code}` : '无法连接')
    throw new Error(`无法从本机 DeepSeek App 读取登录态（${reason}）。需要本机 Termux SSH 通道和 root；也可以改用 login 的 tokenFile 方式。`)
  }
  const compact = stdout.replace(/\s+/g, '')
  if (compact === '') {
    throw new Error('本机 DeepSeek App 没有返回登录数据；请确认 App 已登录，或改用 login 的 tokenFile 方式。')
  }
  return Buffer.from(compact, 'base64')
}
