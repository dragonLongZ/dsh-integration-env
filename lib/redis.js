/**
 * 极简 Redis RESP2 客户端：只用 `node:net`（可选 `node:tls`），不依赖第三方库。
 *
 * 契约 §7.4 / §8：AUTH（有 username 时两参数）→ SELECT → 执行一个只读动作 → 读一条完整回复 → end()。
 * 支持 `+ - : $ *` 五种回复；`$-1` / `*-1` 表示 null。
 */
import net from 'node:net'
import tls from 'node:tls'

const CRLF = Buffer.from('\r\n')
const DEFAULT_TIMEOUT_MS = 8000
const DEFAULT_SCAN_COUNT = 100
const MAX_SCAN_COUNT = 1000

function userError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function withTimeout(promise, timeoutMs, message) {
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(userError('connection-failed', message)), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function mapNetError(error, host, port) {
  if (error?.code === 'connection-failed' || error?.code === 'bad-request') return error
  switch (error?.code) {
    case 'ECONNREFUSED':
      return userError('connection-failed', `无法连接 Redis ${host}:${port}：连接被拒绝（服务未启动或端口不对）。`)
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return userError('connection-failed', `无法解析 Redis 主机「${host}」，请检查地址是否正确。`)
    case 'ETIMEDOUT':
    case 'ESOCKETTIMEDOUT':
      return userError('connection-failed', `连接 Redis 超时：${host}:${port}`)
    case 'ECONNRESET':
      return userError('connection-failed', `Redis 连接被重置：${host}:${port}`)
    default:
      return userError('connection-failed', `Redis 连接失败（${host}:${port}）：${error?.message ?? String(error)}`)
  }
}

/** RESP2 编码：`*N\r\n` + 每个参数的 `$len\r\n<bytes>\r\n`。 */
function encodeCommand(args) {
  const chunks = [Buffer.from(`*${args.length}\r\n`, 'utf8')]
  for (const arg of args) {
    const body = Buffer.from(String(arg), 'utf8')
    chunks.push(Buffer.from(`$${body.length}\r\n`, 'utf8'), body, CRLF)
  }
  return Buffer.concat(chunks)
}

/**
 * 尝试从 buffer 里解析一条完整回复。
 * @returns `{ value, offset }`；数据不完整时返回 null。
 */
function parseReply(buffer, offset = 0) {
  if (offset >= buffer.length) return null
  const marker = buffer[offset]
  const lineEnd = buffer.indexOf(CRLF, offset + 1)
  if (marker === 0x2b || marker === 0x2d) {
    if (lineEnd < 0) return null
    const line = buffer.toString('utf8', offset + 1, lineEnd)
    if (marker === 0x2d) throw userError('connection-failed', `Redis 返回错误：${line}`)
    return { value: line, offset: lineEnd + 2 }
  }
  if (marker === 0x3a) {
    if (lineEnd < 0) return null
    return { value: Number(buffer.toString('utf8', offset + 1, lineEnd)), offset: lineEnd + 2 }
  }
  if (marker === 0x24) {
    if (lineEnd < 0) return null
    const length = Number(buffer.toString('utf8', offset + 1, lineEnd))
    if (!Number.isFinite(length)) throw userError('connection-failed', 'Redis 回复格式错误（bulk length 非法）')
    if (length === -1) return { value: null, offset: lineEnd + 2 }
    const start = lineEnd + 2
    const end = start + length
    if (buffer.length < end + 2) return null
    return { value: buffer.toString('utf8', start, end), offset: end + 2 }
  }
  if (marker === 0x2a) {
    if (lineEnd < 0) return null
    const count = Number(buffer.toString('utf8', offset + 1, lineEnd))
    if (!Number.isFinite(count)) throw userError('connection-failed', 'Redis 回复格式错误（array length 非法）')
    if (count === -1) return { value: null, offset: lineEnd + 2 }
    const values = []
    let cursor = lineEnd + 2
    for (let index = 0; index < count; index += 1) {
      const child = parseReply(buffer, cursor)
      if (!child) return null
      values.push(child.value)
      cursor = child.offset
    }
    return { value: values, offset: cursor }
  }
  throw userError('connection-failed', `Redis 回复格式错误：未知类型标记 0x${marker.toString(16)}`)
}

/** 把 socket 数据流变成可 await 的 RESP 回复。 */
class RespReader {
  constructor(socket) {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    this.waiters = []
    this.failure = null
    socket.on('data', (chunk) => {
      if (this.failure) return
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
      const waiters = this.waiters
      this.waiters = []
      for (const waiter of waiters) waiter.resolve()
    })
    socket.on('error', (error) => this.fail(error))
    socket.on('close', () => this.fail(userError('connection-failed', 'Redis 连接已关闭')))
  }

  fail(error) {
    if (this.failure) return
    this.failure = error
    const waiters = this.waiters
    this.waiters = []
    for (const waiter of waiters) waiter.reject(error)
  }

  async readReply() {
    for (;;) {
      const parsed = parseReply(this.buffer)
      if (parsed) {
        this.buffer = this.buffer.subarray(parsed.offset)
        return parsed.value
      }
      if (this.failure) throw this.failure
      await new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
    }
  }
}

class RedisClient {
  constructor(options) {
    this.host = options.host
    this.port = options.port
    this.username = options.username
    this.password = options.password
    this.database = options.database
    this.useTls = options.tls
    this.socket = null
    this.reader = null
  }

  async open() {
    const socket = this.useTls
      ? tls.connect({ host: this.host, port: this.port, servername: this.host })
      : net.createConnection({ host: this.host, port: this.port })
    this.socket = socket
    this.reader = new RespReader(socket)
    socket.setNoDelay?.(true)
    try {
      await new Promise((resolve, reject) => {
        socket.once(this.useTls ? 'secureConnect' : 'connect', resolve)
        socket.once('error', reject)
      })
    } catch (error) {
      throw mapNetError(error, this.host, this.port)
    }
  }

  async command(...args) {
    this.socket.write(encodeCommand(args))
    return this.reader.readReply()
  }

  /** AUTH（有 username 两参数）→ SELECT。 */
  async prepare() {
    if (this.password) {
      const reply = this.username
        ? await this.command('AUTH', this.username, this.password)
        : await this.command('AUTH', this.password)
      if (reply !== 'OK') {
        throw userError('connection-failed', `Redis 认证失败：${String(reply)}。请检查用户名和密码。`)
      }
    }
    if (this.database !== 0) {
      const reply = await this.command('SELECT', String(this.database))
      if (reply !== 'OK') throw userError('connection-failed', `Redis 选择 db${this.database} 失败：${String(reply)}`)
    }
  }

  /** 读完后优雅关闭：先 end()，再用 unref 定时器兜底 destroy()。 */
  destroy() {
    const socket = this.socket
    if (!socket) return
    try {
      socket.end()
    } catch {
      // 忽略关闭异常。
    }
    const timer = setTimeout(() => {
      try {
        socket.destroy()
      } catch {
        // 忽略销毁异常。
      }
    }, 100)
    if (typeof timer.unref === 'function') timer.unref()
  }
}

/** INFO 文本 → 键值对象（`# Section` 行丢弃）。 */
function parseInfo(text) {
  const info = {}
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const index = trimmed.indexOf(':')
    if (index <= 0) continue
    info[trimmed.slice(0, index)] = trimmed.slice(index + 1)
  }
  return info
}

function clampCount(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return DEFAULT_SCAN_COUNT
  return Math.min(MAX_SCAN_COUNT, Math.max(1, Math.trunc(number)))
}

/**
 * 连接器统一入口：`run(instance, payload)` → 结果对象；失败抛 Error。
 * 只暴露只读动作（info/scan/get/type/ttl），因此 readOnly 开关在工具层天然满足。
 */
export async function runRedis(instance, payload = {}) {
  const config = instance?.config ?? {}
  const host = String(config.host ?? '').trim()
  if (!host) throw userError('bad-request', `实例「${instance?.name ?? ''}」缺少主机地址，请先在面板里补全。`)
  const port = Number(config.port ?? 6379)
  if (!Number.isFinite(port) || port <= 0) {
    throw userError('bad-request', `实例「${instance?.name ?? ''}」的端口不合法：${config.port}`)
  }
  const database = config.database === undefined || config.database === '' ? 0 : Number(config.database)
  if (!Number.isFinite(database) || database < 0 || database > 15) {
    throw userError('bad-request', `实例「${instance?.name ?? ''}」的数据库编号必须在 0..15。`)
  }
  const action = String(payload.action ?? 'info')
  const key = String(payload.key ?? '').trim()
  let command
  switch (action) {
    case 'info':
      command = ['INFO']
      break
    case 'scan': {
      const pattern = String(payload.pattern ?? '*') || '*'
      const cursor = String(payload.cursor ?? '0') || '0'
      command = ['SCAN', cursor, 'MATCH', pattern, 'COUNT', String(clampCount(payload.count))]
      break
    }
    case 'get':
      if (!key) throw userError('bad-request', 'get 动作需要 key 参数。')
      command = ['GET', key]
      break
    case 'type':
      if (!key) throw userError('bad-request', 'type 动作需要 key 参数。')
      command = ['TYPE', key]
      break
    case 'ttl':
      if (!key) throw userError('bad-request', 'ttl 动作需要 key 参数。')
      command = ['TTL', key]
      break
    default:
      throw userError('bad-request', `未知的 redis 动作「${action}」，可用：info / scan / get / type / ttl。`)
  }

  const client = new RedisClient({
    host,
    port,
    username: String(config.username ?? '').trim(),
    password: String(config.password ?? ''),
    database,
    tls: config.tls === true,
  })
  const timeoutMs = Number(payload.timeoutMs) > 0 ? Number(payload.timeoutMs) : DEFAULT_TIMEOUT_MS
  try {
    const reply = await withTimeout(
      (async () => {
        await client.open()
        await client.prepare()
        return client.command(...command)
      })(),
      timeoutMs,
      `连接 Redis 超时（${timeoutMs}ms）：${host}:${port}`,
    )
    switch (action) {
      case 'info':
        return { action, info: parseInfo(reply) }
      case 'scan': {
        const list = Array.isArray(reply) ? reply : []
        const cursor = String(list[0] ?? '0')
        const keys = Array.isArray(list[1]) ? list[1].map((item) => String(item)) : []
        return { action, cursor, keys, truncated: cursor !== '0' }
      }
      case 'get':
        return { action, key, value: reply === null ? null : String(reply) }
      case 'type':
        return { action, key, type: String(reply ?? '') }
      case 'ttl':
        return { action, key, ttl: Number(reply) }
      default:
        return { action, value: reply }
    }
  } finally {
    client.destroy()
  }
}
