/**
 * 极简 MySQL 线协议客户端：只用 `node:net` + `node:crypto`，不依赖任何第三方驱动。
 *
 * 范围（契约 §8）：
 * - 握手 v10 解析；`mysql_native_password` / `caching_sha2_password`（含 0x03 fast auth、
 *   0x04 full auth + RSA 公钥加密）。
 * - 不设 `CLIENT_DEPRECATE_EOF`，结果集按 EOF 包边界解析。
 * - 每连接用完即 `socket.destroy()`，不做连接池。
 * - 只读实例在前置检查阶段拒绝写 SQL（不需要真实数据库就能拒绝）。
 */
import net from 'node:net'
import crypto from 'node:crypto'

// ─────────────────────────── 协议常量 ───────────────────────────

const CLIENT_LONG_PASSWORD = 0x00000001
const CLIENT_CONNECT_WITH_DB = 0x00000008
const CLIENT_PROTOCOL_41 = 0x00000200
const CLIENT_SECURE_CONNECTION = 0x00008000
const CLIENT_PLUGIN_AUTH = 0x00080000

const COM_INIT_DB = 0x02
const COM_QUERY = 0x03

/** 45 = utf8mb4_general_ci（契约 §8 指定）。 */
const CHARSET_UTF8MB4 = 45
const MAX_PACKET_LENGTH = 0xffffff
const DEFAULT_QUERY_LIMIT = 200
const MAX_QUERY_LIMIT = 1000
const DEFAULT_TIMEOUT_MS = 8000

/** 只读模式下允许的 SQL 首关键字。 */
const READ_ONLY_PREFIXES = new Set(['select', 'show', 'desc', 'describe', 'explain', 'with'])

// ─────────────────────────── 错误与工具函数 ───────────────────────────

function userError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

/** 给任意 promise 加超时，超时消息统一成中文。 */
function withTimeout(promise, timeoutMs, message) {
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(userError('connection-failed', message)), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function sha1(buffer) {
  return crypto.createHash('sha1').update(buffer).digest()
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest()
}

/** 两段等长 buffer 逐字节 XOR（b 不够长时从头循环）。 */
function xorBuffers(left, right) {
  const result = Buffer.allocUnsafe(left.length)
  for (let index = 0; index < left.length; index += 1) {
    result[index] = left[index] ^ right[index % right.length]
  }
  return result
}

/** 去掉 SQL 前导空白与注释，返回第一条语句的起始文本。 */
export function stripLeadingComments(sql) {
  let text = String(sql ?? '')
  let previous
  do {
    previous = text
    text = text.replace(/^\s+/, '')
    if (text.startsWith('--')) {
      const end = text.indexOf('\n')
      text = end < 0 ? '' : text.slice(end + 1)
      continue
    }
    if (text.startsWith('#')) {
      const end = text.indexOf('\n')
      text = end < 0 ? '' : text.slice(end + 1)
      continue
    }
    if (text.startsWith('/*')) {
      const end = text.indexOf('*/', 2)
      text = end < 0 ? '' : text.slice(end + 2)
      continue
    }
  } while (text !== previous)
  return text
}

/**
 * 只读 SQL 校验：必须以 select/show/desc/describe/explain/with 开头（忽略前导注释与空白）。
 * 该检查不建立连接，编辑态也能立刻拒绝。
 */
export function assertReadOnlySql(sql) {
  const text = stripLeadingComments(sql)
  const match = /^([A-Za-z]+)/.exec(text)
  const verb = match ? match[1].toLowerCase() : ''
  if (!READ_ONLY_PREFIXES.has(verb)) {
    throw userError(
      'read-only',
      '该 MySQL 实例是只读模式：只允许 SELECT / SHOW / DESC / DESCRIBE / EXPLAIN / WITH 开头的语句。'
      + '若确实需要写入，请用户在右侧「集成环境」面板关闭该实例的「只读」开关。',
    )
  }
  return verb
}

/** 把网络层错误翻译成中文并保留可操作提示。 */
function mapNetError(error, host, port) {
  if (error?.code === 'connection-failed' || error?.code === 'read-only' || error?.code === 'bad-request') {
    return error
  }
  switch (error?.code) {
    case 'ECONNREFUSED':
      return userError('connection-failed', `无法连接 MySQL ${host}:${port}：连接被拒绝（服务未启动或端口不对）。`)
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return userError('connection-failed', `无法解析 MySQL 主机「${host}」，请检查地址是否正确。`)
    case 'ETIMEDOUT':
    case 'ESOCKETTIMEDOUT':
      return userError('connection-failed', `连接 MySQL 超时：${host}:${port}`)
    case 'ECONNRESET':
      return userError('connection-failed', `MySQL 连接被重置：${host}:${port}（可能是服务端关闭了空闲连接）。`)
    default:
      break
  }
  return userError('connection-failed', `MySQL 连接失败（${host}:${port}）：${error?.message ?? String(error)}`)
}

/** 服务端 ERR 包 → 中文错误（`stage` 是「认证失败」/「执行失败」等前缀）。 */
function serverError(payload, stage) {
  const code = payload.length >= 3 ? payload.readUInt16LE(1) : 0
  let offset = 3
  let sqlstate = ''
  if (payload[offset] === 0x23 && payload.length >= offset + 6) {
    sqlstate = payload.toString('ascii', offset + 1, offset + 6)
    offset += 6
  }
  const message = payload.toString('utf8', offset) || '(无错误信息)'
  const sqlstatePart = sqlstate ? `（${sqlstate}）` : ''
  const hint = code === 1045
    ? '（用户名或密码不正确）'
    : code === 1044
      ? '（该用户无权访问指定数据库）'
      : ''
  return userError('connection-failed', `${stage}：MySQL 错误 ${code}${sqlstatePart}：${message}${hint}`)
}

// ─────────────────────────── 长度编码（lenenc） ───────────────────────────

/** 读一个 lenenc 整数（0xfb 不在此处理）。 */
function readLenEncInt(payload, offset) {
  if (offset >= payload.length) return { value: 0, offset }
  const first = payload[offset]
  if (first < 0xfb) return { value: first, offset: offset + 1 }
  if (first === 0xfc) return { value: payload.readUInt16LE(offset + 1), offset: offset + 3 }
  if (first === 0xfd) return { value: payload.readUIntLE(offset + 1, 3), offset: offset + 4 }
  if (first === 0xfe) {
    const value = payload.readBigUInt64LE(offset + 1)
    return { value: value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value), offset: offset + 9 }
  }
  return { value: 0, offset: offset + 1 }
}

/** 读一个 lenenc 字符串；0xfb 返回 null。 */
function readLenEncString(payload, offset) {
  if (offset >= payload.length) return { value: '', offset }
  const first = payload[offset]
  if (first === 0xfb) return { value: null, offset: offset + 1 }
  const lengthInfo = readLenEncInt(payload, offset)
  const start = lengthInfo.offset
  const end = Math.min(payload.length, start + lengthInfo.value)
  return { value: payload.toString('utf8', start, end), offset: end }
}

// ─────────────────────────── 认证 ───────────────────────────

/** mysql_native_password：SHA1(pwd) XOR SHA1(salt + SHA1(SHA1(pwd)))。 */
function nativeScramble(password, salt) {
  if (!password) return Buffer.alloc(0)
  const pwd = Buffer.from(password, 'utf8')
  const stage1 = sha1(pwd)
  const stage2 = sha1(stage1)
  const stage3 = sha1(Buffer.concat([salt, stage2]))
  return xorBuffers(stage1, stage3)
}

/** caching_sha2_password：SHA256(pwd) XOR SHA256(SHA256(SHA256(pwd)) + salt)。 */
function cachingSha2Scramble(password, salt) {
  if (!password) return Buffer.alloc(0)
  const pwd = Buffer.from(password, 'utf8')
  const stage1 = sha256(pwd)
  const stage2 = sha256(stage1)
  const stage3 = sha256(stage2)
  const salted = sha256(Buffer.concat([stage3, salt]))
  return xorBuffers(stage1, salted)
}

/** 按插件名生成认证响应。 */
function buildAuthResponse(plugin, password, salt) {
  switch (plugin) {
    case 'caching_sha2_password':
      return cachingSha2Scramble(password, salt)
    case 'mysql_native_password':
      return nativeScramble(password, salt)
    case 'mysql_clear_password':
      throw userError(
        'connection-failed',
        'MySQL 要求使用 mysql_clear_password（明文密码）插件，出于安全考虑本插件不支持；'
        + '请改用 mysql_native_password 或 caching_sha2_password。',
      )
    default:
      throw userError(
        'connection-failed',
        `MySQL 认证插件「${plugin || '未知'}」暂不支持（支持 mysql_native_password / caching_sha2_password）。`,
      )
  }
}

/**
 * caching_sha2_password full auth：password+'\0' 与 salt 循环 XOR，再用服务端 PEM 公钥加密。
 */
function encryptPasswordWithPublicKey(password, salt, pem) {
  const plain = Buffer.from(`${password}\0`, 'utf8')
  const xored = Buffer.allocUnsafe(plain.length)
  for (let index = 0; index < plain.length; index += 1) {
    xored[index] = plain[index] ^ salt[index % salt.length]
  }
  return crypto.publicEncrypt(
    { key: pem, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha1' },
    xored,
  )
}

/** 解析握手 v10 包。 */
function parseHandshake(payload) {
  if (payload.length < 1) throw userError('connection-failed', 'MySQL 握手包为空')
  const protocolVersion = payload[0]
  if (protocolVersion !== 0x0a && protocolVersion !== 0x09) {
    throw userError('connection-failed', `不支持的 MySQL 协议版本：${protocolVersion}`)
  }
  let offset = 1
  const versionEnd = payload.indexOf(0, offset)
  if (versionEnd < 0) throw userError('connection-failed', 'MySQL 握手包缺少 server version')
  const serverVersion = payload.toString('utf8', offset, versionEnd)
  offset = versionEnd + 1
  offset += 4 // connection id
  if (payload.length < offset + 8) throw userError('connection-failed', 'MySQL 握手包不完整')
  const salt1 = payload.subarray(offset, offset + 8)
  offset += 8
  offset += 1 // filler
  if (payload.length < offset + 2) throw userError('connection-failed', 'MySQL 握手包不完整')
  const capabilitiesLower = payload.readUInt16LE(offset)
  offset += 2
  const charset = payload[offset] ?? CHARSET_UTF8MB4
  offset += 1
  offset += 2 // status flags
  const capabilitiesUpper = payload.length >= offset + 2 ? payload.readUInt16LE(offset) : 0
  offset += 2
  const authPluginDataLength = payload[offset] ?? 0
  offset += 1
  offset += 10 // reserved
  const capabilities = (capabilitiesUpper << 16) | capabilitiesLower
  // 第二段 salt：长度 max(13, len-8)，以 0x00 结尾。
  const wantSalt = authPluginDataLength > 8 ? authPluginDataLength - 8 : 12
  const salt2 = []
  while (salt2.length < wantSalt && offset < payload.length) {
    const byte = payload[offset]
    offset += 1
    if (byte === 0) break
    salt2.push(byte)
  }
  while (offset < payload.length && payload[offset] === 0) offset += 1
  let pluginName = ''
  if (capabilities & CLIENT_PLUGIN_AUTH) {
    let end = payload.indexOf(0, offset)
    if (end < 0) end = payload.length
    pluginName = payload.toString('utf8', offset, end)
    offset = end + 1
  }
  return {
    protocolVersion,
    serverVersion,
    capabilities,
    charset,
    authPluginDataLength,
    salt: Buffer.concat([salt1, Buffer.from(salt2)]),
    pluginName,
  }
}

/** 解析 AuthSwitchRequest（0xfe + 插件名 \0 + salt）。 */
function parseAuthSwitch(payload) {
  let offset = 1
  let end = payload.indexOf(0, offset)
  if (end < 0) end = payload.length
  const plugin = payload.toString('utf8', offset, end)
  offset = end + 1
  let salt = payload.subarray(offset)
  let saltEnd = salt.length
  while (saltEnd > 0 && salt[saltEnd - 1] === 0) saltEnd -= 1
  salt = salt.subarray(0, saltEnd)
  return { plugin, salt }
}

// ─────────────────────────── 封包流 ───────────────────────────

/** 把 TCP 字节流切成 MySQL 包，并处理 >16MB 的续包。 */
class PacketStream {
  constructor(socket) {
    this.socket = socket
    this.buffer = Buffer.alloc(0)
    this.packets = []
    this.waiters = []
    this.failure = null
    this.pendingChunks = []
    this.pendingLength = -1
    socket.on('data', (chunk) => {
      if (this.failure) return
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
      this.pump()
    })
    socket.on('error', (error) => this.fail(error))
    socket.on('close', () => this.fail(userError('connection-failed', 'MySQL 连接已关闭')))
  }

  fail(error) {
    if (this.failure) return
    this.failure = error
    const waiters = this.waiters
    this.waiters = []
    for (const waiter of waiters) waiter.reject(error)
  }

  deliver(packet) {
    const waiter = this.waiters.shift()
    if (waiter) waiter.resolve(packet)
    else this.packets.push(packet)
  }

  pump() {
    for (;;) {
      if (this.failure) return
      if (this.buffer.length < 4) return
      const length = this.buffer.readUIntLE(0, 3)
      if (this.buffer.length < 4 + length) return
      const sequence = this.buffer[3]
      const payload = this.buffer.subarray(4, 4 + length)
      this.buffer = this.buffer.subarray(4 + length)
      if (this.pendingLength >= 0) {
        this.pendingChunks.push(payload)
        this.pendingLength += length
        if (length < MAX_PACKET_LENGTH) {
          const full = Buffer.concat(this.pendingChunks)
          this.pendingChunks = []
          this.pendingLength = -1
          this.deliver({ sequence, payload: full })
        }
        continue
      }
      if (length === MAX_PACKET_LENGTH) {
        this.pendingLength = length
        this.pendingChunks = [payload]
        continue
      }
      this.deliver({ sequence, payload })
    }
  }

  next() {
    if (this.packets.length > 0) return Promise.resolve(this.packets.shift())
    if (this.failure) return Promise.reject(this.failure)
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
  }
}

// ─────────────────────────── 连接 ───────────────────────────

class MysqlConnection {
  constructor(options) {
    this.host = options.host
    this.port = options.port
    this.user = options.user
    this.password = options.password ?? ''
    this.database = options.database ?? ''
    this.socket = null
    this.stream = null
    this.sequence = 0
    this.serverVersion = ''
  }

  /** 建立 TCP、完成握手与认证；失败抛已翻译的错误。 */
  async open() {
    const socket = net.createConnection({ host: this.host, port: this.port })
    this.socket = socket
    this.stream = new PacketStream(socket)
    socket.setNoDelay(true)
    try {
      await new Promise((resolve, reject) => {
        socket.once('connect', resolve)
        socket.once('error', reject)
      })
      const handshakePacket = await this.nextPacket()
      const handshake = parseHandshake(handshakePacket.payload)
      this.serverVersion = handshake.serverVersion
      await this.authenticate(handshake)
    } catch (error) {
      throw mapNetError(error, this.host, this.port)
    }
  }

  /** 发送一个客户端包（长度<16MB 足够 SQL 场景）。 */
  send(payload) {
    if (payload.length > MAX_PACKET_LENGTH) {
      throw userError('bad-request', 'SQL 语句过长（超过 16MB），暂不支持。')
    }
    const header = Buffer.allocUnsafe(4)
    header.writeUIntLE(payload.length, 0, 3)
    header[3] = this.sequence
    this.sequence = (this.sequence + 1) & 0xff
    this.socket.write(Buffer.concat([header, payload]))
  }

  async nextPacket() {
    const packet = await this.stream.next()
    this.sequence = (packet.sequence + 1) & 0xff
    return packet
  }

  /** 构造 HandshakeResponse41。 */
  buildHandshakeResponse(handshake, authResponse) {
    let capabilities = CLIENT_LONG_PASSWORD | CLIENT_PROTOCOL_41 | CLIENT_SECURE_CONNECTION | CLIENT_PLUGIN_AUTH
    if (this.database) capabilities |= CLIENT_CONNECT_WITH_DB
    const header = Buffer.alloc(4 + 4 + 1 + 23)
    header.writeUInt32LE(capabilities >>> 0, 0)
    header.writeUInt32LE(0x01000000, 4)
    header[8] = CHARSET_UTF8MB4
    // 后面 23 字节 filler 保持 0。
    const chunks = [
      header,
      Buffer.from(this.user, 'utf8'),
      Buffer.from([0]),
      Buffer.from([authResponse.length]),
      authResponse,
    ]
    if (this.database) chunks.push(Buffer.from(this.database, 'utf8'), Buffer.from([0]))
    chunks.push(Buffer.from(handshake.pluginName || 'mysql_native_password', 'utf8'), Buffer.from([0]))
    return Buffer.concat(chunks)
  }

  async authenticate(handshake) {
    let plugin = handshake.pluginName || 'mysql_native_password'
    let salt = handshake.salt
    let authResponse
    try {
      authResponse = buildAuthResponse(plugin, this.password, salt)
    } catch (error) {
      throw mapNetError(error, this.host, this.port)
    }
    this.send(this.buildHandshakeResponse(handshake, authResponse))
    for (;;) {
      const packet = await this.nextPacket()
      const payload = packet.payload
      if (payload.length === 0) continue
      const first = payload[0]
      if (first === 0x00) return
      if (first === 0xff) throw serverError(payload, 'MySQL 认证失败')
      if (first === 0xfe) {
        // AuthSwitchRequest：换插件后重发响应。
        const switched = parseAuthSwitch(payload)
        plugin = switched.plugin
        salt = switched.salt
        this.send(buildAuthResponse(plugin, this.password, salt))
        continue
      }
      if (first === 0x01) {
        const data = payload.subarray(1)
        if (data.length === 0) continue
        if (data[0] === 0x03) {
          // fast auth success，下一包通常是 OK。
          continue
        }
        if (data[0] === 0x04) {
          // full auth：请求公钥（本实现不走 TLS）。
          this.send(Buffer.from([0x02]))
          const keyPacket = await this.nextPacket()
          if (keyPacket.payload[0] === 0xff) throw serverError(keyPacket.payload, 'MySQL 认证失败')
          const pem = keyPacket.payload[0] === 0x01
            ? keyPacket.payload.subarray(1).toString('utf8')
            : keyPacket.payload.toString('utf8')
          this.send(encryptPasswordWithPublicKey(this.password, salt, pem))
          continue
        }
        if (data[0] === 0x2d) {
          // 少数服务端直接回 PEM。
          this.send(encryptPasswordWithPublicKey(this.password, salt, data.toString('utf8')))
          continue
        }
        continue
      }
      throw userError('connection-failed', `MySQL 认证失败：收到无法识别的认证报文（0x${first.toString(16)}）`)
    }
  }

  /** COM_INIT_DB：切换数据库（payload.database 覆盖实例默认库时用）。 */
  async useDatabase(database) {
    // 认证结束后，每个命令包的序号必须从 0 重新开始，否则服务端回 1156 Got packets out of order。
    this.sequence = 0
    this.send(Buffer.concat([Buffer.from([COM_INIT_DB]), Buffer.from(database, 'utf8')]))
    const packet = await this.nextPacket()
    if (packet.payload[0] === 0xff) throw serverError(packet.payload, 'MySQL 切换数据库失败')
  }

  /**
   * 执行一条 SQL，返回 `{ columns, rows, truncated, affectedRows? }`。
   * 行数达到 limit 时停止读取并标记 truncated。
   */
  async query(sql, limit) {
    // 同上：新命令的包序号从 0 起算（握手/认证用的序号不延续到命令阶段）。
    this.sequence = 0
    this.send(Buffer.concat([Buffer.from([COM_QUERY]), Buffer.from(sql, 'utf8')]))
    const first = await this.nextPacket()
    const firstByte = first.payload[0]
    if (firstByte === 0xff) throw serverError(first.payload, 'MySQL 执行失败')
    if (firstByte === 0x00) {
      const ok = this.parseOk(first.payload)
      return { columns: [], rows: [], truncated: false, affectedRows: ok.affectedRows }
    }
    const columnCount = readLenEncInt(first.payload, 0).value
    const columns = []
    for (let index = 0; index < columnCount; index += 1) {
      const packet = await this.nextPacket()
      if (packet.payload[0] === 0xff) throw serverError(packet.payload, 'MySQL 执行失败')
      columns.push(parseColumnName(packet.payload))
    }
    await this.readEof()
    const rows = []
    let truncated = false
    for (;;) {
      const packet = await this.nextPacket()
      const payload = packet.payload
      const byte = payload[0]
      if (byte === 0xfe && payload.length < 9) break
      if (byte === 0xff) throw serverError(payload, 'MySQL 执行失败')
      rows.push(parseTextRow(payload, columnCount))
      if (rows.length >= limit) {
        const next = await this.nextPacket()
        const nextByte = next.payload[0]
        if (nextByte === 0xff) throw serverError(next.payload, 'MySQL 执行失败')
        const ended = nextByte === 0xfe && next.payload.length < 9
        truncated = !ended
        break
      }
    }
    return { columns, rows, truncated }
  }

  parseOk(payload) {
    let offset = 1
    const affected = readLenEncInt(payload, offset)
    offset = affected.offset
    const inserted = readLenEncInt(payload, offset)
    return { affectedRows: affected.value, lastInsertId: inserted.value }
  }

  async readEof() {
    const packet = await this.nextPacket()
    if (packet.payload[0] === 0xff) throw serverError(packet.payload, 'MySQL 执行失败')
    // 0xfe EOF；若服务端仍发 OK(0x00) 也接受。
    return packet
  }

  destroy() {
    try {
      this.socket?.destroy()
    } catch {
      // 忽略销毁异常。
    }
  }
}

/** 读取 column definition 里的列名（第 5 个 lenenc 字符串）。 */
function parseColumnName(payload) {
  let offset = 0
  let name = ''
  for (let index = 0; index < 5; index += 1) {
    const item = readLenEncString(payload, offset)
    if (index === 4) name = item.value ?? ''
    offset = item.offset
    if (offset >= payload.length) break
  }
  return name
}

/** 一行文本结果集：lenenc 字符串，0xfb 表示 NULL。 */
function parseTextRow(payload, columnCount) {
  const values = []
  let offset = 0
  for (let index = 0; index < columnCount; index += 1) {
    if (offset >= payload.length) {
      values.push(null)
      continue
    }
    if (payload[offset] === 0xfb) {
      values.push(null)
      offset += 1
      continue
    }
    const item = readLenEncString(payload, offset)
    values.push(convertValue(item.value))
    offset = item.offset
  }
  return values
}

/** 文本协议值：能安全转数字就转，超出安全整数保持字符串，NULL → null。 */
export function convertValue(text) {
  if (text === null || text === undefined) return null
  if (text === '') return ''
  if (/^[+-]?\d+$/.test(text)) {
    const number = Number(text)
    return Number.isSafeInteger(number) ? number : text
  }
  if (/^[+-]?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    const number = Number(text)
    return Number.isFinite(number) && Math.abs(number) < 1e15 ? number : text
  }
  return text
}

function escapeIdentifier(name) {
  return String(name).replace(/`/g, '``')
}

function clampLimit(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return DEFAULT_QUERY_LIMIT
  return Math.min(MAX_QUERY_LIMIT, Math.max(1, Math.trunc(number)))
}

/**
 * 连接器统一入口：`run(instance, payload)` → 结果对象；失败抛 Error。
 * @param instance - 存储态实例（含明文 config）。
 * @param payload - `{ action, sql?, database?, table?, limit? }`。
 */
export async function runMysql(instance, payload = {}) {
  const config = instance?.config ?? {}
  const host = String(config.host ?? '').trim()
  if (!host) throw userError('bad-request', `实例「${instance?.name ?? ''}」缺少主机地址，请先在面板里补全。`)
  const port = Number(config.port ?? 3306)
  if (!Number.isFinite(port) || port <= 0) {
    throw userError('bad-request', `实例「${instance?.name ?? ''}」的端口不合法：${config.port}`)
  }
  const user = String(config.user ?? '').trim()
  if (!user) throw userError('bad-request', `实例「${instance?.name ?? ''}」缺少用户名，请先在面板里补全。`)
  const action = String(payload.action ?? 'query')
  const limit = clampLimit(payload.limit)
  const defaultDatabase = String(config.database ?? '').trim()
  const overrideDatabase = String(payload.database ?? '').trim()
  const effectiveDatabase = overrideDatabase || defaultDatabase

  let sql
  switch (action) {
    case 'query': {
      sql = String(payload.sql ?? '').trim()
      if (!sql) throw userError('bad-request', 'query 动作需要 sql 参数。')
      if (config.readOnly !== false) assertReadOnlySql(sql)
      break
    }
    case 'databases':
      sql = 'SHOW DATABASES'
      break
    case 'tables':
      sql = 'SHOW TABLES'
      break
    case 'describe': {
      const table = String(payload.table ?? payload.sql ?? '').trim()
      if (!table) throw userError('bad-request', 'describe 动作需要 table 或 sql 参数（表名）。')
      sql = `DESCRIBE \`${escapeIdentifier(table)}\``
      break
    }
    default:
      throw userError('bad-request', `未知的 mysql 动作「${action}」，可用：query / databases / tables / describe。`)
  }

  const connection = new MysqlConnection({
    host,
    port,
    user,
    password: String(config.password ?? ''),
    database: defaultDatabase,
  })
  const timeoutMs = Number(payload.timeoutMs) > 0 ? Number(payload.timeoutMs) : DEFAULT_TIMEOUT_MS
  try {
    const result = await withTimeout(
      (async () => {
        await connection.open()
        if (overrideDatabase && overrideDatabase !== defaultDatabase) {
          await connection.useDatabase(overrideDatabase)
        }
        return connection.query(sql, limit)
      })(),
      timeoutMs,
      `连接 MySQL 超时（${timeoutMs}ms）：${host}:${port}`,
    )
    return {
      columns: result.columns,
      rows: result.rows,
      rowCount: result.rows.length,
      truncated: result.truncated,
      database: effectiveDatabase,
      ...(result.affectedRows === undefined ? {} : { affectedRows: result.affectedRows }),
    }
  } finally {
    connection.destroy()
  }
}
