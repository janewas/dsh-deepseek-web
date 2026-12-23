/**
 * Minimal read-only ZIP reader for DeepSeek chat export archives.
 *
 * Only stored and deflated entries are supported, which is what the export
 * uses. The central directory is read once; entries are decompressed on
 * demand, so a large export is never loaded into memory as a whole.
 */
import { open } from 'node:fs/promises'
import { crc32, inflateRawSync } from 'node:zlib'

const SIG_EOCD = 0x06054b50
const SIG_EOCD64 = 0x06064b50
const SIG_EOCD64_LOCATOR = 0x07064b50
const SIG_CENTRAL = 0x02014b50
const SIG_LOCAL = 0x04034b50
const ZIP64_EXTRA = 0x0001
const MAX_ENTRIES = 200_000
const MAX_CENTRAL_DIRECTORY_BYTES = 256 * 1024 * 1024

export class ZipError extends Error {
  constructor(message, options) {
    super(message, options)
    this.name = 'ZipError'
  }
}

function u16(buffer, offset) {
  return buffer.readUInt16LE(offset)
}

function u32(buffer, offset) {
  return buffer.readUInt32LE(offset)
}

function u64(buffer, offset) {
  const value = buffer.readBigUInt64LE(offset)
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ZipError('ZIP 文件中的数值超出支持范围')
  }
  return Number(value)
}

async function readExact(fd, length, position) {
  const buffer = Buffer.alloc(length)
  let read = 0
  while (read < length) {
    const result = await fd.read(buffer, read, length - read, position + read)
    if (result.bytesRead === 0) {
      throw new ZipError('ZIP 文件在读取过程中提前结束')
    }
    read += result.bytesRead
  }
  return buffer
}

/**
 * Parse the ZIP64 extended information extra field for an entry whose classic
 * fields hold sentinel values.
 * @param extra - central directory extra-field bytes.
 * @param sentinels - which classic fields are sentinels.
 * @returns resolved values.
 */
function readZip64Extra(extra, sentinels) {
  let cursor = 0
  while (cursor + 4 <= extra.length) {
    const id = extra.readUInt16LE(cursor)
    const size = extra.readUInt16LE(cursor + 2)
    const start = cursor + 4
    const end = start + size
    if (end > extra.length) break
    if (id === ZIP64_EXTRA) {
      let at = start
      const take64 = () => {
        if (at + 8 > end) throw new ZipError('ZIP64 扩展字段不完整')
        const value = u64(extra, at)
        at += 8
        return value
      }
      const result = {}
      if (sentinels.uncompressedSize) result.uncompressedSize = take64()
      if (sentinels.compressedSize) result.compressedSize = take64()
      if (sentinels.localOffset) result.localOffset = take64()
      if (sentinels.diskStart) {
        if (at + 4 > end) throw new ZipError('ZIP64 扩展字段不完整')
        result.diskStart = extra.readUInt32LE(at)
      }
      return result
    }
    cursor = end
  }
  return {}
}

function parseExtraValues(extra, fields) {
  if (fields.uncompressedSize === 0xffffffff || fields.compressedSize === 0xffffffff ||
    fields.localOffset === 0xffffffff || fields.diskStart === 0xffff) {
    const z = readZip64Extra(extra, {
      uncompressedSize: fields.uncompressedSize === 0xffffffff,
      compressedSize: fields.compressedSize === 0xffffffff,
      localOffset: fields.localOffset === 0xffffffff,
      diskStart: fields.diskStart === 0xffff,
    })
    return { ...fields, ...z }
  }
  return fields
}

/** One read-only ZIP archive backed by an open file descriptor. */
export class ZipArchive {
  /**
   * @param {import('node:fs/promises').FileHandle} fd - open descriptor; the archive owns and closes it.
   * @param {Map<string, object>} entries - central-directory records by name.
   * @param {number} maxEntryBytes - largest uncompressed entry accepted.
   */
  constructor(fd, entries, maxEntryBytes) {
    this.fd = fd
    this.entries = entries
    this.maxEntryBytes = maxEntryBytes
    this.closed = false
  }

  /**
   * Open an archive and parse its central directory.
   * @param {string} path - ZIP file path.
   * @param {{ maxEntryBytes?: number }} [options] - entry size limit.
   * @returns {Promise<ZipArchive>} the open archive.
   */
  static async open(path, options = {}) {
    const maxEntryBytes = options.maxEntryBytes ?? 256 * 1024 * 1024
    const fd = await open(path, 'r')
    try {
      const entries = await readCentralDirectory(fd, maxEntryBytes)
      return new ZipArchive(fd, entries, maxEntryBytes)
    } catch (error) {
      await fd.close().catch(() => {})
      throw error
    }
  }

  /**
   * Whether the archive lists an entry with this exact name.
   * @param {string} name - ZIP entry name.
   * @returns {boolean} true when present.
   */
  has(name) {
    return this.entries.has(name)
  }

  /**
   * The listed entry names.
   * @returns {string[]} entry names in central-directory order.
   */
  names() {
    return [...this.entries.keys()]
  }

  /**
   * Read and decompress one entry.
   * @param {string} name - ZIP entry name.
   * @returns {Promise<Buffer>} entry bytes.
   */
  async read(name) {
    if (this.closed) throw new ZipError('ZIP 文件已关闭')
    const entry = this.entries.get(name)
    if (entry === undefined) throw new ZipError(`ZIP 文件里没有 ${name}`)
    if (entry.uncompressedSize > this.maxEntryBytes) {
      throw new ZipError(`${name} 解压后超过大小上限`)
    }
    if (entry.flags & 0x1) throw new ZipError(`${name} 已加密，无法读取`)
    let header
    try {
      header = await readExact(this.fd, 30, entry.localOffset)
    } catch (error) {
      throw new ZipError(`无法读取 ${name} 的本地文件头`, { cause: error })
    }
    if (u32(header, 0) !== SIG_LOCAL) throw new ZipError(`${name} 的本地文件头无效`)
    const nameLength = u16(header, 26)
    const extraLength = u16(header, 28)
    const dataOffset = entry.localOffset + 30 + nameLength + extraLength
    let compressed
    try {
      compressed = await readExact(this.fd, entry.compressedSize, dataOffset)
    } catch (error) {
      throw new ZipError(`无法读取 ${name} 的数据`, { cause: error })
    }
    let data
    if (entry.method === 0) {
      data = compressed
    } else if (entry.method === 8) {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: this.maxEntryBytes })
      } catch (error) {
        throw new ZipError(`${name} 解压失败`, { cause: error })
      }
    } else {
      throw new ZipError(`${name} 使用了不支持的压缩方式 ${entry.method}`)
    }
    if (data.length !== entry.uncompressedSize) {
      throw new ZipError(`${name} 的解压大小与目录记录不一致`)
    }
    if (crc32(data) !== entry.crc32) {
      throw new ZipError(`${name} 的 CRC 校验失败`)
    }
    return data
  }

  /** Close the underlying descriptor. */
  async close() {
    if (this.closed) return
    this.closed = true
    await this.fd.close()
  }
}

async function readCentralDirectory(fd, maxEntryBytes) {
  const stat = await fd.stat()
  if (stat.size < 22) throw new ZipError('文件不是有效的 ZIP 压缩包')
  const tailLength = Math.min(stat.size, 0xffff + 22)
  const tail = await readExact(fd, tailLength, stat.size - tailLength)
  let eocd = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (u32(tail, i) === SIG_EOCD) {
      const commentLength = u16(tail, i + 20)
      if (i + 22 + commentLength <= tail.length) {
        eocd = i
        break
      }
    }
  }
  if (eocd < 0) throw new ZipError('未找到 ZIP 目录结束记录')
  if (u16(tail, eocd + 4) !== 0 || u16(tail, eocd + 6) !== 0) {
    throw new ZipError('不支持分卷 ZIP 文件')
  }
  let entryCount = u16(tail, eocd + 10)
  let cdSize = u32(tail, eocd + 12)
  let cdOffset = u32(tail, eocd + 16)
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const eocdAbsolute = stat.size - tailLength + eocd
    if (eocdAbsolute < 20) throw new ZipError('ZIP64 目录结束定位器不存在')
    const locator = await readExact(fd, 20, eocdAbsolute - 20)
    if (u32(locator, 0) !== SIG_EOCD64_LOCATOR) throw new ZipError('ZIP64 目录结束定位器无效')
    const recordOffset = u64(locator, 8)
    const record = await readExact(fd, 56, recordOffset)
    if (u32(record, 0) !== SIG_EOCD64) throw new ZipError('ZIP64 目录结束记录无效')
    entryCount = u64(record, 32)
    cdSize = u64(record, 40)
    cdOffset = u64(record, 48)
  }
  if (entryCount > MAX_ENTRIES) throw new ZipError('ZIP 文件条目过多')
  if (cdSize > MAX_CENTRAL_DIRECTORY_BYTES) throw new ZipError('ZIP 中央目录过大')
  if (cdOffset + cdSize > stat.size) throw new ZipError('ZIP 中央目录超出文件范围')
  const directory = await readExact(fd, cdSize, cdOffset)
  const entries = new Map()
  let cursor = 0
  for (let index = 0; index < entryCount; index++) {
    if (cursor + 46 > directory.length || u32(directory, cursor) !== SIG_CENTRAL) {
      throw new ZipError('ZIP 中央目录损坏')
    }
    const flags = u16(directory, cursor + 8)
    const method = u16(directory, cursor + 10)
    const entry = {
      flags,
      method,
      crc32: u32(directory, cursor + 16),
      compressedSize: u32(directory, cursor + 20),
      uncompressedSize: u32(directory, cursor + 24),
      localOffset: u32(directory, cursor + 42),
      diskStart: u16(directory, cursor + 34),
    }
    const nameLength = u16(directory, cursor + 28)
    const extraLength = u16(directory, cursor + 30)
    const commentLength = u16(directory, cursor + 32)
    const nameStart = cursor + 46
    const extraStart = nameStart + nameLength
    const end = extraStart + extraLength + commentLength
    if (end > directory.length) throw new ZipError('ZIP 中央目录条目损坏')
    const name = directory.subarray(nameStart, extraStart).toString('utf8')
    const extra = directory.subarray(extraStart, extraStart + extraLength)
    const resolved = parseExtraValues(extra, entry)
    if (resolved.diskStart !== 0) throw new ZipError('不支持分卷 ZIP 文件')
    const record = {
      ...resolved,
      name,
    }
    if (entries.has(name)) throw new ZipError(`ZIP 文件里有重复条目 ${name}`)
    entries.set(name, record)
    cursor = end
  }
  return entries
}
