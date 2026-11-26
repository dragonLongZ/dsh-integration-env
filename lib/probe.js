/**
 * 连通性探测：TCP 建连延迟 + 超时，供 mongodb / mqtt 这类 v1 只做端口探测的 kind 使用。
 * 另外导出 withTimeout，供 index.js 的实例测试统一加超时。
 */
import net from 'node:net'

/** 给任意 promise 加超时；超时抛中文 Error。 */
export function withTimeout(promise, timeoutMs, message) {
  let timer
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(message)
      error.code = 'connection-failed'
      reject(error)
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** 把网络错误翻成中文（探测场景尽量短）。 */
function describeNetError(error, host, port) {
  switch (error?.code) {
    case 'ECONNREFUSED':
      return `连接被拒绝（${host}:${port}，端口未监听）`
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `无法解析主机「${host}」`
    case 'ECONNRESET':
      return `连接被重置（${host}:${port}）`
    case 'ETIMEDOUT':
      return `连接超时（${host}:${port}）`
    default:
      return `${host}:${port} 连接失败：${error?.message ?? String(error)}`
  }
}

/**
 * 探测 host:port 是否可建连。
 * @returns `{ ok, latencyMs, error }`，永不 reject。
 */
export function tcpProbe(host, port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    let settled = false
    const socket = net.createConnection({ host, port })
    socket.setNoDelay?.(true)

    let timer = null
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        socket.destroy()
      } catch {
        // 忽略销毁异常。
      }
      resolve(result)
    }

    timer = setTimeout(() => {
      finish({ ok: false, latencyMs: timeoutMs, error: `连接超时（${timeoutMs}ms）：${host}:${port}` })
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    socket.once('connect', () => {
      finish({ ok: true, latencyMs: Date.now() - startedAt, error: null })
    })
    socket.once('error', (error) => {
      finish({ ok: false, latencyMs: Date.now() - startedAt, error: describeNetError(error, host, port) })
    })
  })
}
