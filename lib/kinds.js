/**
 * Kind 注册表：Host 唯一的数据源，`catalog.kinds` 整体下发给 Client 动态渲染。
 *
 * 字段描述符必须与 docs/contract.md §3 完全一致；将来新增 kind 只改这里。
 * 本文件不读取任何配置，纯静态数据 + 少量派生辅助函数。
 */

/** 五个 kind 的完整描述符（顺序即 catalog / 工具里的展示顺序）。 */
export const KINDS = [
  {
    id: 'mysql',
    label: 'MySQL',
    description: '连接 MySQL 数据库，执行 SQL 查询（默认只读）。',
    connectable: true,
    fields: [
      { key: 'host', label: '主机', type: 'text', required: true, placeholder: '127.0.0.1' },
      { key: 'port', label: '端口', type: 'number', default: 3306, min: 1, max: 65535 },
      { key: 'user', label: '用户名', type: 'text', required: true, placeholder: 'root' },
      { key: 'password', label: '密码', type: 'secret' },
      { key: 'database', label: '数据库', type: 'text', placeholder: 'demo_db' },
      {
        key: 'charset',
        label: '字符集',
        type: 'select',
        default: 'utf8mb4',
        options: [
          { value: 'utf8mb4', label: 'utf8mb4' },
          { value: 'utf8', label: 'utf8' },
          { value: 'utf8mb4_general_ci', label: 'utf8mb4_general_ci' },
          { value: 'utf8mb4_unicode_ci', label: 'utf8mb4_unicode_ci' },
          { value: 'utf8_general_ci', label: 'utf8_general_ci' },
          { value: 'latin1', label: 'latin1' },
        ],
      },
      {
        key: 'readOnly',
        label: '只读',
        type: 'boolean',
        default: true,
        help: '只允许 SELECT/SHOW/DESC/EXPLAIN；关闭后才能执行写操作',
      },
    ],
  },
  {
    id: 'nacos',
    label: 'Nacos',
    description: '读取 Nacos 的配置、命名空间、服务与实例。',
    connectable: true,
    fields: [
      {
        key: 'baseUrl',
        label: '服务地址',
        type: 'text',
        required: true,
        placeholder: 'http://127.0.0.1:31878/nacos',
        help: '要带上下文路径 /nacos',
      },
      { key: 'namespace', label: '命名空间', type: 'text', default: '', help: '命名空间 ID，public 留空' },
      { key: 'group', label: '分组', type: 'text', default: 'DEFAULT_GROUP' },
      { key: 'username', label: '用户名', type: 'text' },
      { key: 'password', label: '密码', type: 'secret' },
    ],
  },
  {
    id: 'redis',
    label: 'Redis',
    description: '连接 Redis，执行只读命令。',
    connectable: true,
    fields: [
      { key: 'host', label: '主机', type: 'text', required: true, placeholder: '127.0.0.1' },
      { key: 'port', label: '端口', type: 'number', default: 6379 },
      { key: 'username', label: '用户名', type: 'text' },
      { key: 'password', label: '密码', type: 'secret' },
      { key: 'database', label: '数据库编号', type: 'number', default: 0, min: 0, max: 15 },
      { key: 'tls', label: '加密连接', type: 'boolean', default: false },
      {
        key: 'readOnly',
        label: '只读',
        type: 'boolean',
        default: true,
        help: '只允许读命令；关闭后才能 SET/DEL 等',
      },
    ],
  },
  {
    id: 'mongodb',
    label: 'MongoDB',
    description: '配置 MongoDB 连接（v1 仅支持端口连通测试）。',
    connectable: false,
    fields: [
      {
        key: 'uri',
        label: '连接串',
        type: 'text',
        required: true,
        placeholder: 'mongodb://user:pass@host:27017/db',
      },
    ],
  },
  {
    id: 'mqtt',
    label: 'MQTT',
    description: '配置 MQTT 连接（v1 仅支持端口连通测试）。',
    connectable: false,
    fields: [
      { key: 'host', label: '主机', type: 'text', required: true, placeholder: '127.0.0.1' },
      { key: 'port', label: '端口', type: 'number', default: 1883 },
      { key: 'username', label: '用户名', type: 'text' },
      { key: 'password', label: '密码', type: 'secret' },
      { key: 'clientId', label: '客户端 ID', type: 'text', default: 'dsh-integration-env' },
      { key: 'tls', label: '加密连接', type: 'boolean', default: false },
    ],
  },
]

/** id → Kind 的索引。 */
export const KIND_MAP = new Map(KINDS.map((kind) => [kind.id, kind]))

/** 允许出现在 `kind` 参数里的 id 列表（工具 enum 复用）。 */
export const KIND_IDS = KINDS.map((kind) => kind.id)

/** 取一个 kind 描述符；未知返回 undefined。 */
export function getKind(id) {
  return KIND_MAP.get(String(id ?? ''))
}

/** kind 的展示名；未知时回退成 id 本身。 */
export function kindLabel(kindId) {
  return getKind(kindId)?.label ?? String(kindId ?? '')
}

/** 一个 kind 的所有 secret 字段 key。 */
export function secretKeysOf(kindId) {
  const kind = getKind(kindId)
  if (!kind) return []
  return kind.fields.filter((field) => field.type === 'secret').map((field) => field.key)
}

/** 把「带冒号的主机:端口」拼出来；端口缺失时只给主机。 */
function hostPort(config, fallbackPort) {
  const host = String(config.host ?? '').trim()
  const port = config.port === undefined || config.port === null || config.port === '' ? fallbackPort : config.port
  return port === undefined || port === '' ? host : `${host}:${port}`
}

/** mongodb 连接串去掉密码（只用于展示，绝不回传明文）。 */
export function redactMongoUri(uri) {
  const text = String(uri ?? '')
  // mongodb://user:pass@host/db → mongodb://user:***@host/db
  const redacted = text.replace(/^(mongodb(?:\+srv)?:\/\/[^:@/]+:)[^@/]+@/i, '$1***@')
  if (redacted !== text) return redacted
  // 没有用户名时也可能出现 :pass@，统一兜底。
  return text.replace(/^(mongodb(?:\+srv)?:\/\/[^@/]*?:)[^@/]+@/i, '$1***@')
}

/**
 * catalog / 工具里的实例短摘要（契约 §3）。
 * @param instance - 存储态实例。
 * @returns 单行摘要字符串。
 */
export function summarize(instance) {
  const config = instance?.config && typeof instance.config === 'object' ? instance.config : {}
  switch (instance?.kind) {
    case 'mysql': {
      const base = hostPort(config, 3306)
      const database = String(config.database ?? '').trim()
      return database ? `${base} / ${database}` : base
    }
    case 'nacos': {
      const baseUrl = String(config.baseUrl ?? '').trim()
      const namespace = String(config.namespace ?? '').trim()
      return `${baseUrl || '(未填写地址)'} · ns=${namespace || 'public'}`
    }
    case 'redis': {
      const database = config.database === undefined || config.database === '' ? 0 : config.database
      return `${hostPort(config, 6379)} / db${database}`
    }
    case 'mongodb':
      return redactMongoUri(config.uri)
    case 'mqtt':
      return hostPort(config, 1883)
    default:
      return ''
  }
}

/**
 * 提示块（§5）里的展示摘要：nacos 用「命名空间 public」而不是「ns=public」。
 * 与 summarize() 分开，是因为两处文案在契约里是分别规定的。
 */
export function displaySummary(instance) {
  const config = instance?.config && typeof instance.config === 'object' ? instance.config : {}
  if (instance?.kind === 'nacos') {
    const baseUrl = String(config.baseUrl ?? '').trim()
    const namespace = String(config.namespace ?? '').trim()
    return `${baseUrl || '(未填写地址)'} · 命名空间 ${namespace || 'public'}`
  }
  return summarize(instance)
}

/** mongodb 的 TCP 探测目标（从连接串里取 host/port）。 */
export function mongoTarget(uri) {
  const text = String(uri ?? '')
  const match = /:\/\/(?:[^@/]+@)?([^:/?#,]+)(?::(\d+))?/.exec(text)
  return {
    host: match?.[1] ?? '',
    port: match?.[2] ? Number(match[2]) : 27017,
  }
}
