/**
 * Account binding and the live chat website session.
 *
 * DSH owns the DeepSeek Platform login and its user id. The chat website needs
 * its own userToken, which this phone's DeepSeek Android app already has. The
 * token is imported (or supplied as a file), validated against the live chat
 * API, and stored only when its account id equals the signed-in DSH account.
 */
import { promises as fs, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { DeepSeekAuthError, DeepSeekChatClient, DeepSeekWebError } from './api.js'
import { extractUserTokensFromMmkv, parseTokenFileText, readAppTokenFile } from './token.js'

export const SESSION_RECORD_KEY = 'dsh-deepseek-web/session'
export const PREFS_RECORD_KEY = 'dsh-deepseek-web/preferences'

export class SessionError extends Error {
  constructor(message, options) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'SessionError'
    this.code = options?.code ?? null
  }
}

function readDshVersion() {
  const installDirectory = process.env.DSH_INSTALL_DIR?.trim()
  if (installDirectory !== undefined && installDirectory !== '') {
    try {
      const version = JSON.parse(readFileSync(path.join(installDirectory, 'package.json'), 'utf8')).version
      if (typeof version === 'string' && version.trim() !== '') return version
    } catch {
      // The client-version header only needs a plausible value.
    }
  }
  return '0.3.0'
}

const DSH_VERSION = readDshVersion()

function accountClient() {
  return {
    version: DSH_VERSION,
    locale: 'zh_CN',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
  }
}

function parseRecord(record) {
  if (record === null || record === undefined || record.kind !== 'grant') return null
  const payload = record.payload
  if (payload === null || typeof payload !== 'object' ||
    payload.version !== 1 ||
    typeof payload.token !== 'string' || payload.token === '' ||
    typeof payload.userId !== 'string' || payload.userId === '') return null
  return {
    version: 1,
    token: payload.token,
    userId: payload.userId,
    email: typeof payload.email === 'string' ? payload.email : null,
    source: typeof payload.source === 'string' ? payload.source : 'unknown',
    updatedAt: Number.isFinite(payload.updatedAt) ? payload.updatedAt : null,
  }
}

function publicSession(session) {
  return {
    userId: session.userId,
    email: session.email,
    source: session.source,
    updatedAt: session.updatedAt === null ? null : new Date(session.updatedAt).toISOString(),
  }
}

function errorText(error) {
  if (error instanceof Error && error.message !== '') return error.message
  return String(error)
}

export class DeepSeekSessionManager {
  /**
   * @param {{ ctx: object, tokenSettings: object, requestTimeoutMs: number, appTokenReader?: (settings: object) => Promise<Buffer> }} options
   */
  constructor(options) {
    this.ctx = options.ctx
    this.tokenSettings = options.tokenSettings
    this.requestTimeoutMs = options.requestTimeoutMs
    this.appTokenReader = options.appTokenReader ?? readAppTokenFile
  }

  get credentials() {
    const credentials = this.ctx.get('credentials')
    if (credentials === undefined || credentials === null ||
      typeof credentials.readRecord !== 'function' || typeof credentials.modifyRecord !== 'function') {
      throw new SessionError('DSH 凭据服务不可用，无法保存 DeepSeek 网页登录态。')
    }
    return credentials
  }

  get accountService() {
    const account = this.ctx.get('deepseekAccount')
    if (account === undefined || account === null || typeof account.getPlatformSession !== 'function') {
      throw new SessionError('当前 profile 没有挂载 DeepSeek 账号服务。')
    }
    return account
  }

  /**
   * Resolve the DeepSeek account currently signed in to DSH.
   * @returns {Promise<{ account: object, userId: string }>}
   */
  async resolveDshAccount() {
    const account = this.accountService
    let platform
    try {
      platform = await account.getPlatformSession()
    } catch (error) {
      throw new SessionError(`读取 DSH 的 DeepSeek 登录状态失败：${errorText(error)}`, { cause: error })
    }
    if (platform === null || platform === undefined) {
      throw new SessionError('尚未在 DSH 登录 DeepSeek 账号。请打开「设置 → 账号与余额」登录，再重试；本插件会直接使用这个账号。', { code: 'dsh-signed-out' })
    }
    let userId = typeof platform.userId === 'string' && platform.userId !== '' ? platform.userId : null
    if (userId === null && typeof account.getDeviceIdentity === 'function') {
      try {
        const identity = await account.getDeviceIdentity()
        if (typeof identity?.userId === 'string' && identity.userId !== '') userId = identity.userId
      } catch {
        // Fall through to a profile read.
      }
    }
    if (userId === null) {
      throw new SessionError('无法读取当前 DSH DeepSeek 账号的 ID。请打开「设置 → 账号与余额」确认已登录（让页面读取一次账号资料）后再重试。', { code: 'dsh-identity-unavailable' })
    }
    return { account, userId }
  }

  async readStoredSession() {
    const record = await this.credentials.readRecord(SESSION_RECORD_KEY)
    return parseRecord(record)
  }

  async writeStoredSession(session) {
    await this.credentials.modifyRecord(SESSION_RECORD_KEY, async () => ({
      kind: 'grant',
      payload: {
        version: 1,
        token: session.token,
        userId: session.userId,
        email: session.email,
        source: session.source,
        updatedAt: Date.now(),
      },
    }))
  }

  async saveSession(session) {
    await this.writeStoredSession({
      token: session.token,
      userId: session.userId,
      email: session.email ?? null,
      source: session.source,
    })
  }

  async deleteStoredSession() {
    const credentials = this.credentials
    if (typeof credentials.deleteRecord === 'function') {
      await credentials.deleteRecord(SESSION_RECORD_KEY)
      return
    }
    await credentials.modifyRecord(SESSION_RECORD_KEY, async () => undefined)
  }

  async autoImportSuppressed() {
    const record = await this.credentials.readRecord(PREFS_RECORD_KEY)
    return record?.kind === 'grant' &&
      record.payload?.version === 1 &&
      record.payload?.autoImportSuppressed === true
  }

  async suppressAutoImport() {
    await this.credentials.modifyRecord(PREFS_RECORD_KEY, async () => ({
      kind: 'grant',
      payload: { version: 1, autoImportSuppressed: true },
    }))
  }

  async clearAutoImportSuppression() {
    const credentials = this.credentials
    if (typeof credentials.deleteRecord === 'function') {
      await credentials.deleteRecord(PREFS_RECORD_KEY)
      return
    }
    await credentials.modifyRecord(PREFS_RECORD_KEY, async () => undefined)
  }

  createClient(token, fetchImpl) {
    return new DeepSeekChatClient({
      token,
      timeoutMs: this.requestTimeoutMs,
      fetchImpl,
    })
  }

  /**
   * Validate a website token with the live profile endpoint.
   * @param {string} token - chat.deepseek.com userToken.
   * @returns {Promise<{ userId: string, email: string|null }>}
   */
  async validateToken(token, fetchImpl) {
    const client = this.createClient(token, fetchImpl)
    let profile
    try {
      profile = await client.currentUser()
    } catch (error) {
      if (error instanceof DeepSeekAuthError) {
        throw new SessionError('DeepSeek 网页凭据无效或已过期。', { code: 'web-token-invalid', cause: error })
      }
      throw error
    }
    return { userId: profile.id, email: profile.email }
  }

  async readTokenFile(tokenFile, cwd) {
    if (typeof tokenFile !== 'string' || tokenFile.trim() === '') {
      throw new SessionError('tokenFile 必须是非空文件路径。')
    }
    const resolved = path.resolve(cwd || process.cwd(), tokenFile)
    let stat
    try {
      stat = await fs.stat(resolved)
    } catch {
      throw new SessionError('找不到 tokenFile 指定的文件。')
    }
    if (!stat.isFile()) throw new SessionError('tokenFile 不是普通文件。')
    if (stat.size > 64 * 1024) throw new SessionError('tokenFile 过大（最多 64 KiB）。')
    const text = await fs.readFile(resolved, 'utf8')
    const token = parseTokenFileText(text)
    if (token === null) {
      throw new SessionError('tokenFile 里没有找到 DeepSeek 网页 userToken。支持原始 token、localStorage JSON（{"value":"..."}）或 userToken: ...。')
    }
    return token
  }

  /**
   * Import the chat website login from this phone's DeepSeek Android app for
   * the DSH account currently signed in. At least one token must validate and
   * belong to that account.
   * @param {string} dshUserId - current DSH account id.
   * @param {typeof fetch} [fetchImpl] - test injection.
   * @returns {Promise<{ token: string, userId: string, email: string|null, source: string }>}
   */
  async importFromApp(dshUserId, fetchImpl) {
    if (!this.tokenSettings.appImport) {
      throw new SessionError('本插件配置关闭了从 DeepSeek App 导入登录态，请使用 login 并传 tokenFile。')
    }
    let bytes
    try {
      bytes = await this.appTokenReader(this.tokenSettings)
    } catch (error) {
      throw new SessionError(errorText(error), { cause: error })
    }
    const candidates = extractUserTokensFromMmkv(bytes, dshUserId)
    if (candidates.length === 0) {
      throw new SessionError(
        '本机 DeepSeek App 里没有当前 DSH 账号的网页登录态。请让 DeepSeek App 与 DSH 使用同一个 DeepSeek 账号，或使用 login 并传 tokenFile（从 chat.deepseek.com 的 localStorage 复制 userToken）。',
        { code: 'app-account-mismatch' },
      )
    }
    let lastError
    for (const candidate of candidates.slice().reverse()) {
      try {
        const profile = await this.validateToken(candidate.token, fetchImpl)
        if (profile.userId !== dshUserId) continue
        return {
          token: candidate.token,
          userId: profile.userId,
          email: profile.email ?? candidate.email,
          source: 'deepseek-app',
        }
      } catch (error) {
        if (error instanceof SessionError && error.code === 'web-token-invalid') {
          lastError = error
          continue
        }
        if (error instanceof DeepSeekWebError) {
          throw new SessionError(`无法验证 DeepSeek 网页登录态：${error.message}`, { cause: error })
        }
        throw error
      }
    }
    throw new SessionError(
      '本机 DeepSeek App 的网页凭据已失效，或不属于当前 DSH 账号。请在 App 中重新登录这个账号，或使用 login 的 tokenFile。',
      { cause: lastError },
    )
  }

  /**
   * Store a website login after validating it against the live API and the DSH
   * account. Used by both the App import and the tokenFile path.
   * @param {{ token: string, source: string, dshUserId: string, fetchImpl?: typeof fetch }} input
   */
  async storeValidatedToken(input) {
    const profile = await this.validateToken(input.token, input.fetchImpl)
    if (profile.userId !== input.dshUserId) {
      throw new SessionError('这个 DeepSeek 网页 userToken 属于另一个 DeepSeek 账号，不是当前 DSH 登录的账号。')
    }
    await this.writeStoredSession({
      token: input.token,
      userId: profile.userId,
      email: profile.email,
      source: input.source,
    })
    return {
      userId: profile.userId,
      email: profile.email,
      source: input.source,
      updatedAt: new Date().toISOString(),
    }
  }

  /**
   * Explicit login: import from the App, or validate and store a token file.
   * @param {{ tokenFile?: string, cwd?: string, fetchImpl?: typeof fetch }} [options]
   * @returns {Promise<object>} public session info.
   */
  async login(options = {}) {
    const { userId } = await this.resolveDshAccount()
    if (options.tokenFile !== undefined) {
      const token = await this.readTokenFile(options.tokenFile, options.cwd)
      const result = await this.storeValidatedToken({
        token,
        source: 'token-file',
        dshUserId: userId,
        fetchImpl: options.fetchImpl,
      })
      await this.clearAutoImportSuppression()
      return result
    }
    const imported = await this.importFromApp(userId, options.fetchImpl)
    await this.saveSession({
      token: imported.token,
      userId,
      email: imported.email,
      source: imported.source,
    })
    const session = await this.readStoredSession()
    if (session === null) throw new SessionError('保存 DeepSeek 网页登录态失败。')
    await this.clearAutoImportSuppression()
    return publicSession(session)
  }

  /**
   * Forget only this plugin's website credential. The DSH account and the
   * DeepSeek Android app login are left untouched.
   * @returns {Promise<{ removed: boolean }>}
   */
  async logout() {
    const stored = await this.readStoredSession()
    if (stored !== null) await this.deleteStoredSession()
    await this.suppressAutoImport()
    return { removed: stored !== null, autoImportSuppressed: true }
  }

  /**
   * Ensure there is a website token for the current DSH account. A missing or
   * other-account token is replaced from the App when auto-login is allowed.
   * @param {{ autoLogin?: boolean, fetchImpl?: typeof fetch }} [options]
   * @returns {Promise<{ session: object, DshAccountId: string, imported: boolean }>}
   */
  async ensureSession(options = {}) {
    const { userId } = await this.resolveDshAccount()
    const stored = await this.readStoredSession()
    if (stored !== null && stored.userId === userId) {
      return { session: stored, dshAccountId: userId, imported: false }
    }
    if (stored !== null) {
      await this.deleteStoredSession().catch(() => {})
    }
    if (options.autoLogin === false) {
      throw new SessionError('尚未同步当前 DSH 账号的 DeepSeek 网页登录态，请先调用 deepseek_web action=login。')
    }
    if (await this.autoImportSuppressed()) {
      throw new SessionError('已通过 logout 退出 DeepSeek 网页登录，自动导入已暂停；请调用 deepseek_web action=login 重新连接。')
    }
    if (!this.tokenSettings.appImport) {
      throw new SessionError('尚未同步当前 DSH 账号的 DeepSeek 网页登录态，请调用 deepseek_web action=login 并传 tokenFile。')
    }
    let imported
    try {
      imported = await this.importFromApp(userId, options.fetchImpl)
    } catch (error) {
      throw new SessionError(
        error instanceof SessionError
          ? `${error.message} 也可以调用 deepseek_web action=login（或 login 时传 tokenFile）显式同步。`
          : `自动同步 DeepSeek 网页登录态失败：${errorText(error)}`,
        { cause: error },
      )
    }
    await this.saveSession({
      token: imported.token,
      userId,
      email: imported.email,
      source: imported.source,
    })
    const session = await this.readStoredSession()
    if (session === null || session.userId !== userId) {
      throw new SessionError('同步 DeepSeek 网页登录态后未能验证本地记录。')
    }
    return { session, dshAccountId: userId, imported: true }
  }

  /**
   * Run a live API operation with the current website session. An auth
   * rejection clears the token and retries once with a freshly imported App
   * login, so login rotation and expiry stay automatic.
   * @template T
   * @param {(client: DeepSeekChatClient, session: object, dshAccountId: string) => Promise<T>} operation
   * @param {{ signal?: AbortSignal, fetchImpl?: typeof fetch }} [options]
   * @returns {Promise<{ value: T, session: object, dshAccountId: string, autoImported: boolean }>}
   */
  async withSession(operation, options = {}) {
    const first = await this.ensureSession({ fetchImpl: options.fetchImpl })
    let client = this.createClient(first.session.token, options.fetchImpl)
    try {
      return {
        value: await operation(client, first.session, first.dshAccountId),
        session: first.session,
        dshAccountId: first.dshAccountId,
        autoImported: first.imported,
      }
    } catch (error) {
      if (!(error instanceof DeepSeekAuthError)) throw error
    }
    await this.deleteStoredSession().catch(() => {})
    if (!this.tokenSettings.appImport) {
      throw new SessionError('DeepSeek 网页登录已失效；请调用 deepseek_web action=login 并传 tokenFile 重新同步。', { code: 'web-token-expired' })
    }
    const { userId } = await this.resolveDshAccount()
    const imported = await this.importFromApp(userId, options.fetchImpl)
    await this.saveSession({
      token: imported.token,
      userId,
      email: imported.email,
      source: imported.source,
    })
    const session = await this.readStoredSession()
    if (session === null) throw new SessionError('重新同步 DeepSeek 网页登录态失败。')
    client = this.createClient(session.token, options.fetchImpl)
    return {
      value: await operation(client, session, userId),
      session,
      dshAccountId: userId,
      autoImported: true,
    }
  }

  /**
   * State for the status action. Never returns a token.
   * @param {{ fetchImpl?: typeof fetch }} [options]
   * @returns {Promise<object>}
   */
  async describeStatus(options = {}) {
    const result = {
      dshAccount: { signedIn: false, userId: null, error: null },
      webSession: {
        synced: false,
        valid: null,
        accountId: null,
        email: null,
        source: null,
        updatedAt: null,
        autoImportSuppressed: false,
        error: null,
      },
      notes: [],
    }
    let userId = null
    try {
      const resolved = await this.resolveDshAccount()
      userId = resolved.userId
      result.dshAccount = { signedIn: true, userId, error: null }
    } catch (error) {
      result.dshAccount = {
        signedIn: false,
        userId: null,
        error: errorText(error),
      }
      result.notes.push(errorText(error))
      return result
    }
    let stored
    try {
      stored = await this.readStoredSession()
    } catch (error) {
      result.webSession.error = `读取本地 DeepSeek 网页登录态失败：${errorText(error)}`
      result.notes.push(result.webSession.error)
      return result
    }
    try {
      result.webSession.autoImportSuppressed = await this.autoImportSuppressed()
    } catch (error) {
      result.notes.push(`读取网页登录自动导入设置失败：${errorText(error)}`)
    }
    if (stored === null) {
      if (result.webSession.autoImportSuppressed) {
        result.notes.push('已通过 logout 退出 DeepSeek 网页登录，自动导入已暂停；调用 action=login 重新连接。')
      } else {
        result.notes.push(this.tokenSettings.appImport
          ? '尚未同步 DeepSeek 网页登录；第一次 list/search/get 会自动从本机 DeepSeek App 同步当前 DSH 账号。'
          : '尚未同步 DeepSeek 网页登录；请用 login 并传 tokenFile。')
      }
      return result
    }
    result.webSession = {
      synced: true,
      valid: null,
      accountId: stored.userId,
      email: stored.email,
      source: stored.source,
      updatedAt: stored.updatedAt === null ? null : new Date(stored.updatedAt).toISOString(),
      autoImportSuppressed: result.webSession.autoImportSuppressed,
      error: null,
    }
    if (stored.userId !== userId) {
      result.webSession.valid = false
      result.webSession.error = '本地网页登录属于另一个 DeepSeek 账号，下一次查询会自动重新同步。'
      result.notes.push(result.webSession.error)
      return result
    }
    try {
      const profile = await this.validateToken(stored.token, options.fetchImpl)
      result.webSession.valid = profile.userId === stored.userId
      result.webSession.accountId = profile.userId
      result.webSession.email = profile.email ?? stored.email
    } catch (error) {
      if (error instanceof SessionError && error.code === 'web-token-invalid') {
        result.webSession.valid = false
        result.webSession.error = 'DeepSeek 网页登录已失效；下一次查询会自动从 App 重新同步。'
      } else {
        result.webSession.error = `暂时无法验证 DeepSeek 网页登录：${errorText(error)}`
      }
      result.notes.push(result.webSession.error)
    }
    return result
  }
}

export { publicSession }
