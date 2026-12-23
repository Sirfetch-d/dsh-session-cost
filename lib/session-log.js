/**
 * 会话日志的读取与「今日消费」统计。
 *
 * 与 `lib/usage-fold.js` 的区别：那里折叠的是**当前这一个**会话的内存对象，这里要跨会话
 * 统计本机磁盘上的会话日志，所以需要自己读文件。
 *
 * 几个刻意的口径：
 * - **每个会话目录只取最新的一份日志**。同一会话在格式升级后可能留下
 *   `session.jsonl.zstd` / `session.v3.jsonl.zstd` / `session.v4.jsonl.zstd` 多份，
 *   实测最新一代是旧一代的超集（事件起点相同、终点更晚），取最新既不会漏也不会重。
 * - **按文件 mtime 预筛**：日志是追加写的，含有今日事件的文件其 mtime 必然落在今日窗口内，
 *   所以 mtime 早于窗口起点的文件可以直接跳过，不必解压。
 * - **每个文件单独折叠再合并**：不同会话的 turn/step 编号各成体系，若混在一个折叠状态里，
 *   「同一 (turn, step) 后写覆盖先写」的规则会跨会话误伤。
 * - **按事件自身时间过滤**：只统计 `time` 落在窗口内的结算，峰谷价也由该时间决定。
 *
 * @module dsh-session-cost/session-log
 */

import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { createUsageState, foldEvent, mergeUsageStates } from './usage-fold.js'

/** zstd 帧魔数。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 续读前用来确认旧前缀没被改写的尾部字节数。 */
const FINGERPRINT_BYTES = 256

/** 文件级缓存最多保留几个不同窗口（今日、近 7 天、近 30 天…），避免 `days` 任意值把它撑大。 */
const MAX_CACHED_WINDOWS = 4

/** 会话日志文件名：`session.jsonl` / `session.v3.jsonl.zstd` 等各代写法。 */
const LOG_FILE = /^session(?:\.[a-z0-9]+)?\.jsonl(?:\.zstd)?$/u

/** 一天毫秒数。 */
const DAY_MS = 86_400_000

/**
 * 计算包含 `now` 的「今日」窗口。
 * @param {number} now - 当前毫秒时间戳。
 * @param {number} offsetMinutes - 时区相对 UTC 的分钟偏移（北京 = 480）。
 * @returns {{start: number, end: number, offsetMinutes: number, label: string}} 窗口与展示用的时区标签。
 */
export function dayWindow(now, offsetMinutes) {
  const offset = Number.isFinite(offsetMinutes) ? Math.trunc(offsetMinutes) : 480
  const start = Math.floor((now + offset * 60_000) / DAY_MS) * DAY_MS - offset * 60_000
  const sign = offset < 0 ? '-' : '+'
  const abs = Math.abs(offset)
  const hours = Math.floor(abs / 60)
  const minutes = abs % 60
  return {
    start,
    end: start + DAY_MS,
    offsetMinutes: offset,
    label: `UTC${sign}${hours}${minutes === 0 ? '' : `:${String(minutes).padStart(2, '0')}`}`,
  }
}

/**
 * 读出一个会话日志文件里的全部 JSONL 行。
 *
 * 兼容三种落盘形态：多帧 zstd、纯文本 jsonl、以及后缀与内容不符的情况（按魔数判断）。
 * @param {string} file - 日志文件绝对路径。
 * @returns {object[]} 解析出的行；坏行被跳过。
 */
export function readLogRows(file) {
  const buffer = readFileSync(file)
  const texts = []
  if (buffer.subarray(0, ZSTD_MAGIC.length).equals(ZSTD_MAGIC)) {
    const offsets = []
    for (let at = buffer.indexOf(ZSTD_MAGIC); at !== -1; at = buffer.indexOf(ZSTD_MAGIC, at + 1)) offsets.push(at)
    for (let index = 0; index < offsets.length; index += 1) {
      const start = offsets[index]
      const end = index + 1 < offsets.length ? offsets[index + 1] : buffer.length
      try {
        texts.push(zstdDecompressSync(buffer.subarray(start, end)).toString('utf8'))
      } catch {
        /* 单帧损坏不影响其余帧 */
      }
    }
  } else {
    texts.push(buffer.toString('utf8'))
  }
  const rows = []
  for (const text of texts) {
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        rows.push(JSON.parse(line))
      } catch {
        /* 跳过坏行 */
      }
    }
  }
  return rows
}

/**
 * 从 `start` 起读出 `length` 个字节；文件在这里被截短时返回已读到的部分。
 * @param {number} fd - 已打开的文件描述符。
 * @param {number} start - 起始偏移。
 * @param {number} length - 要读的字节数。
 * @returns {Buffer} 读到的字节。
 */
function readRange(fd, start, length) {
  if (length <= 0) return Buffer.alloc(0)
  const buffer = Buffer.allocUnsafe(length)
  let offset = 0
  while (offset < length) {
    const read = readSync(fd, buffer, offset, length - offset, start + offset)
    if (read <= 0) break
    offset += read
  }
  return offset === length ? buffer : buffer.subarray(0, offset)
}

/**
 * 取 `offset` 前的若干字节，续读时用它确认旧前缀仍是原来的内容。
 * @param {Buffer} buffer - 文件内容。
 * @param {number} offset - 已消费到的字节位置。
 * @returns {Buffer} 独立的指纹副本。
 */
function fingerprintOf(buffer, offset) {
  return Buffer.from(buffer.subarray(Math.max(0, offset - FINGERPRINT_BYTES), offset))
}

/**
 * 取最前面的若干字节；与尾部指纹一起用来识别日志被重写。
 * @param {Buffer} buffer - 文件内容。
 * @param {number} offset - 已消费到的字节位置。
 * @returns {Buffer} 独立的指纹副本。
 */
function headFingerprintOf(buffer, offset) {
  return Buffer.from(buffer.subarray(0, Math.min(FINGERPRINT_BYTES, offset)))
}

/**
 * 把一行 JSON 按窗口过滤后折叠进状态。
 * @param {unknown} row - JSON.parse 结果。
 * @param {object} state - 文件级折叠状态。
 * @param {number} windowStart - 窗口起点。
 * @param {number} windowEnd - 窗口终点。
 * @param {number} fallbackTime - 行里没有 `time` 时使用的 mtime。
 * @returns {void}
 */
function acceptRow(row, state, windowStart, windowEnd, fallbackTime) {
  if (row === null || typeof row !== 'object') return
  const at = Number.isFinite(row.time) ? row.time : fallbackTime
  if (at < windowStart || at >= windowEnd) return
  foldEvent(state, row)
}

/**
 * 折叠一段文本里的完整 JSONL 行；末尾还没换行的半行原样返回，留给下次追加。
 * @param {string} text - 待消费文本。
 * @param {object} state - 文件级折叠状态。
 * @param {number} windowStart - 窗口起点。
 * @param {number} windowEnd - 窗口终点。
 * @param {number} fallbackTime - 行里没有 `time` 时使用的 mtime。
 * @returns {string} 尚未成行的尾巴。
 */
function consumeLines(text, state, windowStart, windowEnd, fallbackTime) {
  let from = 0
  for (;;) {
    const newline = text.indexOf('\n', from)
    if (newline === -1) break
    const line = text.slice(from, newline)
    from = newline + 1
    if (line.trim() === '') continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    acceptRow(row, state, windowStart, windowEnd, fallbackTime)
  }
  const rest = text.slice(from)
  if (rest.trim() === '') return ''
  // 文件可以没有结尾换行：末行本身是完整 JSON 时照旧计入（与 readLogRows 一致）。
  try {
    acceptRow(JSON.parse(rest), state, windowStart, windowEnd, fallbackTime)
    return ''
  } catch {
    return rest
  }
}

/**
 * 逐帧解压一段从帧边界开始的 zstd 字节并折叠其中的行。
 * @param {Buffer} buffer - 从某一帧魔数开始的字节。
 * @param {object} state - 文件级折叠状态。
 * @param {number} windowStart - 窗口起点。
 * @param {number} windowEnd - 窗口终点。
 * @param {number} fallbackTime - 行里没有 `time` 时使用的 mtime。
 * @returns {number} 成功消费的字节数；末尾不完整/损坏的帧不计入。
 */
function consumeZstdFrames(buffer, state, windowStart, windowEnd, fallbackTime) {
  const offsets = []
  for (let at = buffer.indexOf(ZSTD_MAGIC); at !== -1; at = buffer.indexOf(ZSTD_MAGIC, at + 1)) offsets.push(at)
  let consumed = 0
  for (let index = 0; index < offsets.length; index += 1) {
    const start = offsets[index]
    const end = index + 1 < offsets.length ? offsets[index + 1] : buffer.length
    let text
    try {
      text = zstdDecompressSync(buffer.subarray(start, end)).toString('utf8')
    } catch {
      // 最后一帧可能还没写完：不推进 offset，下次从帧头重试。中间的坏帧跳过。
      if (index === offsets.length - 1) break
      consumed = end
      continue
    }
    consumeLines(text, state, windowStart, windowEnd, fallbackTime)
    consumed = end
  }
  return consumed
}

/**
 * 完整读一个文件并建立缓存条目。
 * @param {{path: string, size: number, mtimeMs: number}} file - 文件信息。
 * @param {number} windowStart - 窗口起点。
 * @param {number} windowEnd - 窗口终点。
 * @returns {object} 新的文件级缓存条目。
 */
function freshEntry(file, windowStart, windowEnd) {
  const buffer = readFileSync(file.path)
  const state = createUsageState()
  let format = 'text'
  let offset = buffer.length
  let tail = ''
  try {
    if (buffer.length >= ZSTD_MAGIC.length && buffer.subarray(0, ZSTD_MAGIC.length).equals(ZSTD_MAGIC)) {
      format = 'zstd'
      offset = consumeZstdFrames(buffer, state, windowStart, windowEnd, file.mtimeMs)
    } else {
      tail = consumeLines(buffer.toString('utf8'), state, windowStart, windowEnd, file.mtimeMs)
    }
  } catch {
    /* 与旧行为一致：单个文件读/解析失败不拖累其余文件；已折叠的部分保留。 */
  }
  return {
    path: file.path,
    windowStart,
    windowEnd,
    size: file.size,
    mtimeMs: file.mtimeMs,
    format,
    offset,
    tail,
    state,
    routes: state.routes,
    fingerprint: fingerprintOf(buffer, offset),
    headFingerprint: headFingerprintOf(buffer, offset),
    usedAt: 0,
  }
}

/**
 * 文件只追加时，从上次消费的位置继续读，而不是重读整份日志。
 * 旧前缀指纹对不上、文件被截短或换了格式时返回 undefined，由调用方整份重读。
 * @param {object} entry - 上一次的文件级缓存条目。
 * @param {{path: string, size: number, mtimeMs: number}} file - 文件信息。
 * @returns {object|undefined} 更新后的同一个条目，或放弃增量读。
 */
function extendEntry(entry, file) {
  if (file.size <= entry.offset || file.size < entry.size) return undefined
  const fd = openSync(file.path, 'r')
  try {
    const prefixStart = entry.offset - entry.fingerprint.length
    if (prefixStart < 0) return undefined
    if (entry.headFingerprint.length > 0
      && !readRange(fd, 0, entry.headFingerprint.length).equals(entry.headFingerprint)) return undefined
    if (!readRange(fd, prefixStart, entry.fingerprint.length).equals(entry.fingerprint)) return undefined
    const appended = readRange(fd, entry.offset, file.size - entry.offset)
    if (appended.length !== file.size - entry.offset) return undefined
    let offset = entry.offset
    let tail = entry.tail
    if (entry.format === 'zstd') {
      if (appended.length < ZSTD_MAGIC.length || !appended.subarray(0, ZSTD_MAGIC.length).equals(ZSTD_MAGIC)) return undefined
      offset = entry.offset + consumeZstdFrames(appended, entry.state, entry.windowStart, entry.windowEnd, file.mtimeMs)
    } else {
      tail = consumeLines(entry.tail + appended.toString('utf8'), entry.state, entry.windowStart, entry.windowEnd, file.mtimeMs)
      offset = file.size
    }
    let fingerprint = entry.fingerprint
    if (offset !== entry.offset) {
      const start = Math.max(0, offset - FINGERPRINT_BYTES)
      fingerprint = Buffer.from(readRange(fd, start, offset - start))
      entry.headFingerprint = Buffer.from(readRange(fd, 0, Math.min(FINGERPRINT_BYTES, offset)))
    }
    // 全部成功后才提交，失败时调用方会整份重读并替换这个条目。
    entry.size = file.size
    entry.mtimeMs = file.mtimeMs
    entry.offset = offset
    entry.tail = tail
    entry.fingerprint = fingerprint
    return entry
  } finally {
    closeSync(fd)
  }
}

/**
 * 只保留最近的几个窗口的缓存；当前窗口永不淘汰。
 * @param {Map<string, object>} cache - 以「窗口起点 + 路径」为键的缓存。
 * @param {number} currentWindowStart - 本次使用的窗口起点。
 * @returns {void}
 */
function pruneWindowCache(cache, currentWindowStart) {
  const usedAtByWindow = new Map()
  for (const entry of cache.values()) {
    usedAtByWindow.set(entry.windowStart, Math.max(usedAtByWindow.get(entry.windowStart) ?? 0, entry.usedAt ?? 0))
  }
  if (usedAtByWindow.size <= MAX_CACHED_WINDOWS) return
  let excess = usedAtByWindow.size - MAX_CACHED_WINDOWS
  const drop = new Set()
  for (const [windowStart] of [...usedAtByWindow].sort((left, right) => left[1] - right[1])) {
    if (excess <= 0) break
    if (windowStart === currentWindowStart) continue
    drop.add(windowStart)
    excess -= 1
  }
  if (drop.size === 0) return
  for (const [key, entry] of cache) {
    if (drop.has(entry.windowStart)) cache.delete(key)
  }
}

/**
 * 列出窗口内可能有事件的会话日志：每个会话目录取最新的一份，并按 mtime 预筛。
 * @param {string} root - 会话根目录（`<dsh home>/sessions`）。
 * @param {number} windowStart - 窗口起点毫秒时间戳。
 * @param {object} [limits] - `{ maxFiles }`。
 * @returns {{files: object[], skippedOld: number, truncated: boolean}} 文件清单与统计。
 */
export function listWindowLogs(root, windowStart, limits = {}) {
  const maxFiles = Number.isSafeInteger(limits.maxFiles) && limits.maxFiles > 0 ? limits.maxFiles : 200
  const files = []
  let skippedOld = 0
  let truncated = false
  let workspaces
  try {
    workspaces = readdirSync(root, { withFileTypes: true })
  } catch {
    return { files, skippedOld, truncated, missing: true }
  }
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    const workspacePath = join(root, workspace.name)
    let sessions
    try {
      sessions = readdirSync(workspacePath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const session of sessions) {
      if (!session.isDirectory()) continue
      const sessionPath = join(workspacePath, session.name)
      let entries
      try {
        entries = readdirSync(sessionPath, { withFileTypes: true })
      } catch {
        continue
      }
      // 同一会话可能有多代日志：取 mtime 最新的那一份。
      let newest
      for (const entry of entries) {
        if (!entry.isFile() || !LOG_FILE.test(entry.name)) continue
        const path = join(sessionPath, entry.name)
        let info
        try {
          info = statSync(path)
        } catch {
          continue
        }
        if (newest === undefined || info.mtimeMs > newest.mtimeMs) {
          newest = { path, size: info.size, mtimeMs: info.mtimeMs }
        }
      }
      if (newest === undefined) continue
      if (newest.mtimeMs < windowStart) {
        skippedOld += 1
        continue
      }
      if (files.length >= maxFiles) {
        truncated = true
        continue
      }
      files.push(newest)
    }
  }
  return { files, skippedOld, truncated, missing: false }
}

/**
 * 统计窗口内所有会话的计费 token（按模型路由分桶）。
 *
 * 每个文件单独折叠后合并；文件级缓存保存折叠状态、已消费的字节位置和末尾未成行的尾巴。
 * 未变化的文件直接复用；只追加的文件从上次位置续读（纯文本按行、多帧 zstd 按帧），
 * 因此稳定状态下每轮只看新追加的那一小段。缓存按窗口隔开，最多保留
 * `MAX_CACHED_WINDOWS` 个窗口。
 * @param {object} options - `{ root, windowStart, windowEnd, cache, maxFiles }`。
 * @returns {{routes: object, files: number, bytes: number, parsed: number, skippedOld: number, truncated: boolean, missing: boolean}} 汇总结果。
 */
export function collectWindowUsage(options) {
  const windowStart = options.windowStart
  const windowEnd = options.windowEnd
  const cache = options.cache instanceof Map ? options.cache : new Map()
  const listing = listWindowLogs(options.root, windowStart, { maxFiles: options.maxFiles })
  const routes = {}
  let bytes = 0
  let parsed = 0
  const seen = new Set()
  const now = Date.now()
  for (const file of listing.files) {
    seen.add(file.path)
    bytes += file.size
    const key = `${String(windowStart)}\u0000${file.path}`
    const cached = cache.get(key)
    if (cached !== undefined && cached.windowEnd === windowEnd && cached.offset === cached.size
      && cached.size === file.size && cached.mtimeMs === file.mtimeMs) {
      cached.usedAt = now
      mergeUsageStates(routes, cached.routes)
      continue
    }
    let entry
    if (cached !== undefined && cached.windowStart === windowStart && cached.windowEnd === windowEnd) {
      try {
        entry = extendEntry(cached, file)
      } catch {
        entry = undefined
      }
    }
    if (entry === undefined) {
      try {
        entry = freshEntry(file, windowStart, windowEnd)
      } catch {
        cache.delete(key)
        continue
      }
    }
    entry.usedAt = now
    cache.set(key, entry)
    mergeUsageStates(routes, entry.routes)
    parsed += 1
  }
  // 清掉本窗口里已消失的条目；其他窗口的条目留给下一次查询，但只保留最近几个。
  for (const path of [...cache.keys()]) {
    const entry = cache.get(path)
    if (entry === undefined) continue
    if (entry.windowStart === windowStart && !seen.has(entry.path)) cache.delete(path)
  }
  pruneWindowCache(cache, windowStart)
  return {
    routes,
    files: listing.files.length,
    bytes,
    parsed,
    skippedOld: listing.skippedOld,
    truncated: listing.truncated === true,
    missing: listing.missing === true,
  }
}
