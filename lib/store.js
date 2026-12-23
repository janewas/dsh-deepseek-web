/**
 * Local cache and DeepSeek chat-history export access.
 *
 * The DeepSeek website itself is not scraped: the export API behind DSH's
 * DeepSeek account returns the same account's chat archive. The archive is
 * stored under the DSH cache directory and tagged with a fingerprint of the
 * account grant that produced it, so switching the signed-in DSH account never
 * serves another account's chats.
 */
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { ZipArchive } from './zip.js'
import { readExportHeader } from './chats.js'

const META_FILE = 'meta.json'
const ARCHIVE_FILE = 'archive.zip'
const META_VERSION = 1
const DEFAULT_MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024
const DEFAULT_MAX_ENTRY_BYTES = 256 * 1024 * 1024
const SERVER_MAX_ARCHIVE_BYTES = 5 * 1024 * 1024 * 1024

export class WebChatError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'WebChatError'
  }
}

function positiveInteger(value, fallback, minimum, maximum, label) {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new WebChatError(`${label} 必须是 ${minimum}–${maximum} 的整数`)
  }
  return value
}

/**
 * Validate plugin configuration passed through the profile patch.
 * @param {Record<string, unknown>} [config] - raw plugin row config.
 * @returns validated settings.
 */
export function normalizeSettings(config = {}) {
  const fallbackDirectory = path.join(process.env.DSH_HOME?.trim() || path.join(homedir(), '.dsh'), 'cache', 'dsh-deepseek-web')
  let cacheDirectory = fallbackDirectory
  if (config.cacheDirectory !== undefined) {
    if (typeof config.cacheDirectory !== 'string' || config.cacheDirectory.trim() === '') {
      throw new WebChatError('cacheDirectory 必须是非空字符串')
    }
    cacheDirectory = path.resolve(config.cacheDirectory)
  }
  return {
    cacheDirectory,
    maxArchiveBytes: positiveInteger(config.maxArchiveBytes, DEFAULT_MAX_ARCHIVE_BYTES, 1024 * 1024, SERVER_MAX_ARCHIVE_BYTES, 'maxArchiveBytes'),
    maxEntryBytes: positiveInteger(config.maxEntryBytes, DEFAULT_MAX_ENTRY_BYTES, 1024 * 1024, 0x7fffffff, 'maxEntryBytes'),
    syncWaitSeconds: positiveInteger(config.syncWaitSeconds, 60, 0, 600, 'syncWaitSeconds'),
    pollIntervalMs: positiveInteger(config.pollIntervalMs, 2000, 200, 60000, 'pollIntervalMs'),
  }
}

function readDshVersion() {
  const installDirectory = process.env.DSH_INSTALL_DIR?.trim()
  if (installDirectory !== undefined && installDirectory !== '') {
    try {
      const version = JSON.parse(readFileSync(path.join(installDirectory, 'package.json'), 'utf8')).version
      if (typeof version === 'string' && version.trim() !== '') return version
    } catch {
      // The fallback below is enough for the client-version header.
    }
  }
  return '0.3.0'
}

const DSH_VERSION = readDshVersion()

function fingerprint(token) {
  return createHash('sha256').update(token).digest('hex')
}

function errorText(error) {
  if (error instanceof Error && error.message !== '') return error.message
  return String(error)
}

export function cacheMetaView(meta) {
  return {
    chatCount: meta.chatCount,
    exportedAt: new Date(meta.exportedAt).toISOString(),
    syncedAt: new Date(meta.syncedAt).toISOString(),
    archiveBytes: meta.archiveBytes,
    exportFormatVersion: meta.exportFormatVersion,
  }
}

export class DeepseekWebStore {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
   * @param {ReturnType<typeof normalizeSettings>} settings - validated settings.
   */
  constructor(ctx, settings) {
    this.ctx = ctx
    this.settings = settings
    this.metaPath = path.join(settings.cacheDirectory, META_FILE)
    this.archivePath = path.join(settings.cacheDirectory, ARCHIVE_FILE)
    this.syncTask = undefined
    this.syncController = undefined
  }

  /** The DSH DeepSeek account service, when this profile mounts it. */
  get account() {
    return this.ctx.get('deepseekAccount')
  }

  /**
   * Account client identity for the chat-history export API.
   * @returns {{ version: string, locale: string, timezoneOffsetSeconds: number }}
   */
  get client() {
    return {
      version: DSH_VERSION,
      locale: 'zh_CN',
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    }
  }

  /**
   * Check whether a DeepSeek account is signed in and which grant is current.
   * @returns {Promise<{ kind: 'ready', account: object, session: object, fingerprint: string } | { kind: 'signed-out' | 'service-missing' | 'unsupported' | 'error', error?: unknown }>}
   */
  async binding() {
    const account = this.account
    if (account === undefined || account === null) return { kind: 'service-missing' }
    if (typeof account.getPlatformSession !== 'function' || typeof account.openChatHistoryExport !== 'function') {
      return { kind: 'unsupported' }
    }
    let session
    try {
      session = await account.getPlatformSession()
    } catch (error) {
      return { kind: 'error', error }
    }
    if (session === null || session === undefined || typeof session.token !== 'string' || session.token === '') {
      return { kind: 'signed-out' }
    }
    return {
      kind: 'ready',
      account,
      session,
      fingerprint: fingerprint(session.token),
    }
  }

  async accountBinding() {
    const binding = await this.binding()
    if (binding.kind === 'service-missing') {
      throw new WebChatError('当前 profile 没有挂载 DeepSeek 账号服务，无法访问 DeepSeek 网页端聊天记录。')
    }
    if (binding.kind === 'unsupported') {
      throw new WebChatError('当前 DSH 版本的 DeepSeek 账号服务不支持聊天记录导出，请升级 DSH 后重试。')
    }
    if (binding.kind === 'error') {
      throw new WebChatError(`读取 DeepSeek 登录状态失败：${errorText(binding.error)}`, { cause: binding.error })
    }
    if (binding.kind === 'signed-out') {
      throw new WebChatError('尚未在 DSH 登录 DeepSeek 账号。请打开「设置 → 账号与余额」登录，再重试；本插件会直接复用这个登录，不需要单独登录 DeepSeek 网页端。')
    }
    return binding
  }

  /**
   * Read the cache metadata and archive only when both exist and agree.
   * @returns {Promise<{ meta: object, archivePath: string, archiveBytes: number } | null>}
   */
  async readCache() {
    let meta
    try {
      meta = JSON.parse(await fs.readFile(this.metaPath, 'utf8'))
    } catch {
      return null
    }
    if (meta === null || typeof meta !== 'object' ||
      meta.version !== META_VERSION ||
      typeof meta.credentialFingerprint !== 'string' ||
      !Number.isFinite(meta.exportedAt) ||
      !Number.isFinite(meta.syncedAt) ||
      !Number.isInteger(meta.chatCount) ||
      !Number.isInteger(meta.archiveBytes) ||
      meta.archiveBytes <= 0) {
      return null
    }
    let stat
    try {
      stat = await fs.stat(this.archivePath)
    } catch {
      return null
    }
    if (!stat.isFile() || stat.size === 0 || stat.size !== meta.archiveBytes) return null
    return { meta, archivePath: this.archivePath, archiveBytes: stat.size }
  }

  /**
   * Current cache state relative to the signed-in account.
   * @returns {Promise<{ binding: object, cache: object|null, matches: boolean }>}
   */
  async cacheState() {
    const binding = await this.binding()
    const cache = await this.readCache()
    const matches = binding.kind === 'ready' && cache !== null &&
      cache.meta.credentialFingerprint === binding.fingerprint
    return { binding, cache, matches }
  }

  /**
   * Report account and cache state without sending a request to DeepSeek.
   * @returns {Promise<object>} JSON-friendly status.
   */
  async status() {
    const { binding, cache, matches } = await this.cacheState()
    let accountUserId = null
    if (binding.kind === 'ready') {
      accountUserId = typeof binding.session.userId === 'string' ? binding.session.userId : null
      if (accountUserId === null && typeof binding.account.getDeviceIdentity === 'function') {
        try {
          const identity = await binding.account.getDeviceIdentity()
          accountUserId = typeof identity?.userId === 'string' ? identity.userId : null
        } catch {
          // Identity is informative only.
        }
      }
    }
    const notes = []
    if (binding.kind === 'signed-out') {
      notes.push('尚未在 DSH 登录 DeepSeek 账号。请打开「设置 → 账号与余额」登录；本插件复用该登录。')
    } else if (binding.kind === 'service-missing') {
      notes.push('当前 profile 没有挂载 DeepSeek 账号服务。')
    } else if (binding.kind === 'unsupported') {
      notes.push('当前 DSH 版本的 DeepSeek 账号服务不支持聊天记录导出。')
    } else if (binding.kind === 'error') {
      notes.push(`读取 DeepSeek 登录状态失败：${errorText(binding.error)}`)
    } else if (cache !== null && !matches) {
      notes.push('本地缓存属于另一个 DeepSeek 登录；下一次查询会自动重新同步当前账号的记录。')
    } else if (cache === null) {
      notes.push('还没有本地缓存；第一次查询时会自动向 DeepSeek 请求导出。')
    }
    return {
      account: {
        serviceAvailable: binding.kind !== 'service-missing',
        signedIn: binding.kind === 'ready',
        userId: accountUserId,
      },
      cache: cache === null
        ? { available: false, accountMatches: false, cacheDirectory: this.settings.cacheDirectory }
        : {
            ...cacheMetaView(cache.meta),
            available: true,
            accountMatches: matches,
            cacheDirectory: this.settings.cacheDirectory,
            ageSeconds: Math.max(0, Math.round((Date.now() - cache.meta.syncedAt) / 1000)),
          },
      notes,
    }
  }

  /**
   * Ensure a cache exists for the current account, syncing when needed.
   * @param {{ signal?: AbortSignal, refresh?: boolean, waitSeconds?: number }} options - query options.
   * @returns {Promise<{ binding: object, cache: object, pendingRefresh: boolean|null }>}
   */
  async ensureCache(options = {}) {
    const before = await this.cacheState()
    if (before.binding.kind !== 'ready') {
      // Reuse the detailed error from accountBinding.
      await this.accountBinding()
    }
    const stale = before.cache === null || !before.matches
    if (!options.refresh && !stale) {
      return { binding: before.binding, cache: before.cache, pendingRefresh: null }
    }
    const result = await this.sync({
      signal: options.signal,
      waitSeconds: options.waitSeconds ?? this.settings.syncWaitSeconds,
    })
    if (!result.synced) {
      const current = await this.cacheState()
      if (current.matches) {
        return { binding: current.binding, cache: current.cache, pendingRefresh: true }
      }
      throw new WebChatError(
        `DeepSeek 仍在生成聊天记录导出（任务状态：${String(result.serverStatus)}），已等待 ${result.waitedSeconds} 秒。` +
        '请稍后再次调用 deepseek_web action=sync；导出会在 DeepSeek 服务端继续。',
      )
    }
    const current = await this.cacheState()
    if (!current.matches) {
      throw new WebChatError('同步完成后未能验证本地缓存与当前 DeepSeek 登录一致，请重试。')
    }
    return { binding: current.binding, cache: current.cache, pendingRefresh: false }
  }

  /**
   * Request a fresh export from DeepSeek, wait for it, download it, validate it
   * and replace the local cache. At most one sync runs at a time.
   * @param {{ signal?: AbortSignal, waitSeconds?: number }} options - cancellation and wait bound.
   * @returns {Promise<object>} sync result, including `synced: false` when the server is still working.
   */
  async sync(options = {}) {
    if (this.syncTask !== undefined) return this.syncTask
    const controller = new AbortController()
    this.syncController = controller
    const waitSeconds = positiveInteger(
      options.waitSeconds ?? this.settings.syncWaitSeconds,
      60, 0, 600, 'waitSeconds',
    )
    const caller = options.signal
    const abort = () => controller.abort(caller?.reason)
    if (caller?.aborted) controller.abort(caller.reason)
    else caller?.addEventListener('abort', abort, { once: true })
    const task = this.runSync(controller.signal, waitSeconds).finally(() => {
      caller?.removeEventListener('abort', abort)
      if (this.syncController === controller) this.syncController = undefined
      if (this.syncTask === task) this.syncTask = undefined
    })
    this.syncTask = task
    return task
  }

  abortSync() {
    this.syncController?.abort()
  }

  async runSync(signal, waitSeconds) {
    const binding = await this.accountBinding()
    const { account, session } = binding
    const startedAt = Date.now()
    let requested
    let task
    try {
      const access = account.openChatHistoryExport(this.client)
      requested = await access.request(signal)
      if (requested === null) throw new WebChatError('登录状态在同步开始时发生了变化，请重试。')
      if (requested === 'no-chat-user') {
        throw new WebChatError('当前 DeepSeek 账号没有可导出的网页聊天记录（可能尚未在 chat.deepseek.com 使用过该账号）。')
      }
      const deadline = Date.now() + waitSeconds * 1000
      let requestedAgain = false
      for (;;) {
        signal.throwIfAborted()
        task = await access.read(signal)
        if (task === null) {
          throw new WebChatError('DeepSeek 登录在导出过程中发生了变化或已退出，请重新登录后重试。')
        }
        if (task.status === 'finished') break
        if (task.status === 'no-chat-user') {
          throw new WebChatError('当前 DeepSeek 账号没有可导出的网页聊天记录。')
        }
        const needRequest = task.status === 'failed' || task.status === 'none' || task.status === 'expired'
        if (needRequest) {
          if (requestedAgain) {
            throw new WebChatError(`DeepSeek 未完成导出（任务状态：${String(task.status)}）。请稍后重试。`)
          }
          requestedAgain = true
          requested = await access.request(signal)
          if (requested === null) throw new WebChatError('登录状态在同步过程中发生了变化，请重试。')
          if (requested === 'no-chat-user') {
            throw new WebChatError('当前 DeepSeek 账号没有可导出的网页聊天记录。')
          }
          continue
        }
        if (Date.now() + this.settings.pollIntervalMs > deadline) {
          return {
            synced: false,
            pending: true,
            serverStatus: task.status,
            waitedSeconds: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
            reused: requested === 'exists',
          }
        }
        await delay(this.settings.pollIntervalMs, undefined, { signal })
      }
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof WebChatError) throw error
      throw new WebChatError(`向 DeepSeek 请求聊天记录导出失败：${errorText(error)}`, { cause: error })
    }
    if (requested === 'no-chat-user') {
      throw new WebChatError('当前 DeepSeek 账号没有可导出的网页聊天记录。')
    }
    if (task === null || task === undefined || task.status !== 'finished' || typeof task.downloadUrl !== 'string') {
      throw new WebChatError('DeepSeek 返回的聊天记录导出任务无效。')
    }

    await fs.mkdir(this.settings.cacheDirectory, { recursive: true, mode: 0o700 })
    const nonce = randomUUID()
    const tempArchive = path.join(this.settings.cacheDirectory, `.archive-${nonce}.zip`)
    const tempMeta = path.join(this.settings.cacheDirectory, `.meta-${nonce}.json`)
    try {
      await this.download(task.downloadUrl, tempArchive, signal)
      let header
      let archive
      try {
        archive = await ZipArchive.open(tempArchive, { maxEntryBytes: this.settings.maxEntryBytes })
        header = await readExportHeader(archive)
      } catch (error) {
        throw new WebChatError(`DeepSeek 导出的聊天记录包无法读取：${errorText(error)}`, { cause: error })
      } finally {
        if (archive !== undefined) await archive.close().catch(() => {})
      }
      const after = await this.accountBinding()
      if (after.fingerprint !== binding.fingerprint) {
        throw new WebChatError('同步期间 DeepSeek 登录账号发生了变化，已丢弃本次导出；请重试。')
      }
      const stat = await fs.stat(tempArchive)
      const syncedAt = Date.now()
      const meta = {
        version: META_VERSION,
        credentialFingerprint: binding.fingerprint,
        accountUserId: typeof session.userId === 'string' ? session.userId : null,
        exportedAt: Number.isFinite(task.exportedAt) ? task.exportedAt : syncedAt,
        syncedAt,
        chatCount: header.chatCount,
        archiveBytes: stat.size,
        exportFormatVersion: header.manifest.export_format_version,
      }
      await fs.writeFile(tempMeta, `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o600 })
      await fs.rename(tempArchive, this.archivePath)
      await fs.rename(tempMeta, this.metaPath)
      return {
        synced: true,
        pending: false,
        waitedSeconds: Math.max(0, Math.round((Date.now() - startedAt) / 1000)),
        reused: requested === 'exists',
        chatCount: meta.chatCount,
        exportedAt: new Date(meta.exportedAt).toISOString(),
        syncedAt: new Date(meta.syncedAt).toISOString(),
        archiveBytes: meta.archiveBytes,
        exportFormatVersion: meta.exportFormatVersion,
      }
    } finally {
      await fs.rm(tempArchive, { force: true }).catch(() => {})
      await fs.rm(tempMeta, { force: true }).catch(() => {})
    }
  }

  async download(url, destination, signal) {
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      throw new WebChatError('DeepSeek 返回的下载地址无效。')
    }
    if (parsed.protocol !== 'https:') throw new WebChatError('DeepSeek 返回的下载地址不是 HTTPS。')
    let response
    try {
      response = await fetch(parsed, { signal })
    } catch (error) {
      signal.throwIfAborted()
      throw new WebChatError(`下载 DeepSeek 导出包失败：${errorText(error)}`, { cause: error })
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw new WebChatError(`下载 DeepSeek 导出包失败：HTTP ${response.status}`)
    }
    const declared = Number(response.headers.get('content-length') ?? '')
    if (Number.isFinite(declared) && declared > this.settings.maxArchiveBytes) {
      await response.body?.cancel().catch(() => {})
      throw new WebChatError(`DeepSeek 导出包超过大小上限（${this.settings.maxArchiveBytes} 字节）。可以在插件配置中提高 maxArchiveBytes。`)
    }
    let handle
    let size = 0
    try {
      handle = await fs.open(destination, 'wx', 0o600)
      if (response.body === null) throw new WebChatError('DeepSeek 下载响应没有正文。')
      for await (const chunk of response.body) {
        signal.throwIfAborted()
        size += chunk.byteLength
        if (size > this.settings.maxArchiveBytes) {
          throw new WebChatError(`DeepSeek 导出包超过大小上限（${this.settings.maxArchiveBytes} 字节）。可以在插件配置中提高 maxArchiveBytes。`)
        }
        await handle.write(chunk)
      }
      if (size === 0) throw new WebChatError('DeepSeek 导出包为空。')
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof WebChatError) throw error
      throw new WebChatError(`下载 DeepSeek 导出包失败：${errorText(error)}`, { cause: error })
    } finally {
      await handle?.close().catch(() => {})
    }
    return size
  }
}
