/**
 * Host 半：把「集成环境」面板里配置的实例，变成 DSH 可读的 HTTP 接口 + 系统提示 + 5 个 agent 工具。
 *
 * 职责：
 * 1. `POST /integration-env/api`：同源接口，`{ method, payload }` 分发到 catalog / 实例增删改测试 /
 *    会话勾选 / 默认启用 / 提示预览。
 * 2. 系统提示 section（order 58）：按会话动态渲染【集成环境】块。
 * 3. 5 个 agent 工具：integration_env_list / _nacos / _mysql / _redis / _test。
 *
 * 只 import `node:` 内置模块与同目录 lib/ 文件，不依赖任何 @deepseek-ai 包。
 */
import { KIND_IDS, KINDS, getKind, kindLabel, mongoTarget, summarize } from './lib/kinds.js'
import {
  buildEnvBlock,
  createStore,
  effectiveActiveIds,
  enabledEntries,
  publicInstance,
  renderSystemSection,
  resolveInstance,
  sortInstances,
} from './lib/store.js'
import { runMysql } from './lib/mysql.js'
import { runNacos } from './lib/nacos.js'
import { runRedis } from './lib/redis.js'
import { tcpProbe, withTimeout } from './lib/probe.js'

/** Loader 行 id。 */
export const name = 'integration-env'

/** 依赖的 Host 服务：HTTP 路由、同源校验、系统提示、工具注册。 */
export const inject = ['webServer', 'connection', 'systemPrompt', 'tools']

const API_PATH = '/integration-env/api'
const MAX_BODY_BYTES = 1 << 20
const TEST_TIMEOUT_MS = 5000
/**
 * 工具结果里单块文本的上限。DSH 只把 `output.render` 的返回值交给模型，
 * 因此 render 必须输出真实数据；这里只是防止单个配置/结果把上下文撑爆。
 */
const MAX_CONFIG_CHARS = 20000

/** 超长文本截断并说明，避免模型以为内容就这么多。 */
function truncateText(text, limit) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  return `${value.slice(0, limit)}\n...（已截断，原文 ${value.length} 字符，上限 ${limit}）`
}

/** MySQL 行结果转成紧凑表格文本，供模型直接阅读。 */
function formatRows(columns, rows, limit = 200) {
  const head = `| ${columns.join(' | ')} |`
  const divider = `| ${columns.map(() => '---').join(' | ')} |`
  const body = rows.slice(0, limit).map((row) =>
    `| ${row.map((cell) => (cell === null ? 'NULL' : String(cell))).join(' | ')} |`)
  return truncateText([head, divider, ...body].join('\n'), MAX_CONFIG_CHARS)
}

/** kind → 该类型应使用的工具名（kind 不匹配时提示模型）。 */
const TOOL_NAME_BY_KIND = {
  mysql: 'integration_env_mysql',
  nacos: 'integration_env_nacos',
  redis: 'integration_env_redis',
}

// ─────────────────────────── HTTP 基础 ───────────────────────────

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolvePromise, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大（上限 1MB）'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (!text.trim()) {
        resolvePromise({})
        return
      }
      try {
        resolvePromise(JSON.parse(text))
      } catch (error) {
        reject(new Error(`请求体不是合法 JSON：${error.message}`))
      }
    })
    req.on('error', reject)
  })
}

// ─────────────────────────── 实例测试（§4.4） ───────────────────────────

/** 按 kind 跑一次真实连通测试，返回 `{ detail }`；失败抛 Error。 */
async function runKindTest(kindId, instance) {
  if (kindId === 'mysql') {
    const result = await runMysql(instance, {
      action: 'query',
      sql: 'SELECT VERSION() AS version, @@character_set_connection AS charset',
      limit: 1,
    })
    const row = Array.isArray(result.rows?.[0]) ? result.rows[0] : []
    const version = row[0] === undefined || row[0] === null ? '' : String(row[0])
    const charset = row[1] === undefined || row[1] === null ? '' : String(row[1])
    return { detail: `MySQL ${version || '连接成功'}${charset ? ` · ${charset}` : ''}` }
  }
  if (kindId === 'nacos') {
    // 先只验证登录：Nacos 3.x 的控制台接口不一定在同端口，不能因为拿不到 server_state 就判定连不通。
    const auth = await runNacos(instance, { action: 'login_only' })
    const who = auth.authenticated ? '登录成功' : '未配置账号（匿名）'
    try {
      const result = await runNacos(instance, { action: 'server_info' })
      const state = result.state
      const version = state && typeof state === 'object' ? state.version : undefined
      return { detail: `Nacos ${version || '服务可访问'}（${who}）` }
    } catch (error) {
      const reason = String(error?.message ?? '').split('原始响应：')[0].trim()
      return { detail: `${who}；控制台状态接口不可用：${reason.slice(0, 160)}` }
    }
  }
  if (kindId === 'redis') {
    const result = await runRedis(instance, { action: 'info' })
    const version = result.info?.redis_version
    const database = instance.config?.database ?? 0
    return { detail: `Redis ${version || '连接成功'} · db${database}` }
  }
  throw new Error(`该类型 v1 只支持在面板里配置与连通探测（kind=${kindId}）。`)
}

/**
 * 测试一个实例。失败也返回 `{ ok:false }`，不抛异常。
 * @returns `{ ok, latencyMs, detail?, error?, kind, summary }`
 */
export async function testInstance(instance) {
  const kind = getKind(instance?.kind)
  const base = { kind: instance?.kind ?? '', summary: summarize(instance) }
  if (!kind) {
    return { ok: false, latencyMs: 0, error: `未知的实例类型「${instance?.kind ?? ''}」。`, ...base }
  }
  const startedAt = Date.now()
  if (!kind.connectable) {
    const target = kind.id === 'mongodb'
      ? mongoTarget(instance.config?.uri)
      : {
          host: String(instance.config?.host ?? '').trim(),
          port: Number(instance.config?.port ?? 1883),
        }
    if (!target.host) {
      return { ok: false, latencyMs: 0, error: '实例缺少主机地址，请先在面板里补全。', ...base }
    }
    const probe = await tcpProbe(target.host, target.port, 2000)
    if (!probe.ok) {
      return { ok: false, latencyMs: probe.latencyMs, error: probe.error ?? '端口不可达', ...base }
    }
    return {
      ok: true,
      latencyMs: probe.latencyMs,
      detail: '端口可达（v1 仅做连通性探测）',
      ...base,
    }
  }
  try {
    const outcome = await withTimeout(
      runKindTest(kind.id, instance),
      TEST_TIMEOUT_MS,
      `连接超时（${TEST_TIMEOUT_MS}ms）：${summarize(instance)}`,
    )
    return {
      ok: true,
      latencyMs: Date.now() - startedAt,
      detail: outcome.detail,
      ...base,
    }
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error?.message ?? String(error),
      ...base,
    }
  }
}

// ─────────────────────────── HTTP 方法分发 ───────────────────────────

/** 构造 JSON-RPC 风格的方法表。 */
function createDispatcher(store) {
  return {
    async catalog(payload) {
      return store.catalog(payload)
    },
    async 'instance.save'(payload) {
      return store.saveInstance(payload)
    },
    async 'instance.delete'(payload) {
      return store.deleteInstance(payload)
    },
    async 'instance.test'(payload) {
      const target = await store.resolveTestTarget(payload)
      return testInstance(target)
    },
    async 'session.setActive'(payload) {
      return store.setActive(payload)
    },
    async 'session.toggle'(payload) {
      return store.toggle(payload)
    },
    async 'defaults.set'(payload) {
      return store.setDefaults(payload)
    },
    async 'prompt.preview'(payload) {
      return store.promptPreview(payload)
    },
  }
}

// ─────────────────────────── Agent 工具 ───────────────────────────

function sessionIdOfExec(exec) {
  // `Agent.id` 是身份本体；`agent.session.id` 是同一份头的派生读法，留作兜底。
  const id = exec?.agent?.id ?? exec?.agent?.session?.id
  return typeof id === 'string' ? id : ''
}

/**
 * 解析实例并检查会话授权 / 启用状态 / kind 匹配（§7.6）。
 *
 * 会话授权是第一道硬约束：面板勾选必须在工具层生效，否则「按会话启用」只是提示词层面的
 * 软约束，模型可以随意访问未勾选实例（含生产库）。只读查询同样受此限制。
 */
async function requireInstance(store, needle, expectedKind, sessionId) {
  if (!sessionId) {
    // 不能退回 defaultActive：拿不到会话身份就无法证明任何实例被授权。
    throw new Error('无法确定当前会话身份，已拒绝访问集成环境实例；请在本会话中重新发起这次操作。')
  }
  const state = await store.readState()
  const activeIds = new Set(effectiveActiveIds(state, sessionId))
  const instance = resolveInstance(state, needle, { allowedIds: activeIds })
  if (!activeIds.has(instance.id)) {
    const usable = enabledEntries(state, [...activeIds]).map((entry) => entry.name)
    throw new Error(
      `实例「${instance.name}」未在本会话启用，禁止访问（只读查询同样禁止）。`
      + (usable.length > 0
        ? `本会话可用的实例：${usable.join('、')}。`
        : '本会话当前没有启用任何实例。')
      + '需要访问它，请让用户在右侧「集成环境」面板勾选。',
    )
  }
  if (expectedKind && instance.kind !== expectedKind) {
    const toolName = TOOL_NAME_BY_KIND[instance.kind]
    throw new Error(toolName
      ? `实例「${instance.name}」是 ${kindLabel(instance.kind)} 类型，请改用 ${toolName}。`
      : `实例「${instance.name}」是 ${kindLabel(instance.kind)} 类型，该类型 v1 只支持在面板里配置与连通探测。`)
  }
  if (instance.enabled === false) {
    throw new Error(`实例「${instance.name}」已停用；请让用户在右侧「集成环境」面板启用它。`)
  }
  return instance
}

/** integration_env_list。 */
function makeListTool(store) {
  return {
    name: 'integration_env_list',
    description: '列出 DSH 集成环境里配置的实例，以及本会话已启用的实例。开始任何 Nacos / MySQL / Redis / MongoDB / MQTT 相关操作前先调用它。',
    parameters: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: KIND_IDS,
          description: '只列出某个类型（可选）',
        },
        includeInactive: {
          type: 'boolean',
          description: '是否包含已停用的实例，默认 false',
        },
      },
      required: [],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          session: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              activeIds: { type: 'array', items: { type: 'string' } },
            },
            required: ['id', 'activeIds'],
          },
          instances: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                kind: { type: 'string' },
                kindLabel: { type: 'string' },
                name: { type: 'string' },
                note: { type: 'string' },
                enabled: { type: 'boolean' },
                summary: { type: 'string' },
                activeForSession: { type: 'boolean' },
                readOnly: { oneOf: [{ type: 'boolean' }, { type: 'null' }] },
              },
              required: ['id', 'kind', 'kindLabel', 'name', 'note', 'enabled', 'summary', 'activeForSession', 'readOnly'],
            },
          },
          kinds: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                label: { type: 'string' },
                connectable: { type: 'boolean' },
              },
              required: ['id', 'label', 'connectable'],
            },
          },
        },
        required: ['session', 'instances', 'kinds'],
      },
      render(_args, value) {
        const instances = Array.isArray(value?.instances) ? value.instances : []
        const session = value?.session ?? { id: '', activeIds: [] }
        if (instances.length === 0) {
          return [{
            type: 'text',
            text: '还没有配置任何集成环境实例。请让用户在右侧「集成环境」面板添加实例后再继续。',
          }]
        }
        const activeNames = instances
          .filter((instance) => instance.activeForSession && instance.enabled)
          .map((instance) => `${instance.name}（${instance.kindLabel}）`)
        const activeText = activeNames.length > 0
          ? `本会话启用 ${activeNames.length} 个：${activeNames.join('、')}。只能访问这几个，清单外实例会被工具拒绝`
          : '本会话未启用实例；下面的实例都不能访问，需要请用户先勾选'
        // 模型要用这些名字调用工具，必须把实例清单（含 name / id / 摘要）真实给出。
        const rows = instances.map((instance) => {
          const flags = [
            instance.activeForSession ? '本会话启用' : '本会话未启用',
            instance.enabled ? '' : '已停用',
            instance.readOnly === false ? '可写' : '',
          ].filter(Boolean).join('，')
          return `- ${instance.name}（${instance.kindLabel}）：${instance.summary || '(无摘要)'}｜id=${instance.id}｜${flags}`
        })
        return [{
          type: 'text',
          text: `集成环境共 ${instances.length} 个实例（会话 ${session.id || '(未提供)'}）；${activeText}。\n${rows.join('\n')}`,
        }]
      },
    },
    async execute(args, exec) {
      const state = await store.readState()
      const sessionId = sessionIdOfExec(exec)
      const requestedKind = typeof args?.kind === 'string' && args.kind ? args.kind : ''
      if (requestedKind && !getKind(requestedKind)) {
        throw new Error(`未知的类型「${requestedKind}」，可用：${KIND_IDS.join('、')}。`)
      }
      const includeInactive = args?.includeInactive === true
      const activeSet = new Set(effectiveActiveIds(state, sessionId))
      const instances = sortInstances(state.instances)
        .filter((instance) => (requestedKind ? instance.kind === requestedKind : true))
        .filter((instance) => includeInactive || instance.enabled !== false)
        .map((instance) => {
          const kind = getKind(instance.kind)
          return {
            id: instance.id,
            kind: instance.kind,
            kindLabel: kindLabel(instance.kind),
            name: instance.name,
            note: instance.note ?? '',
            enabled: instance.enabled !== false,
            summary: summarize(instance),
            activeForSession: activeSet.has(instance.id),
            readOnly: (kind?.fields ?? []).some((field) => field.key === 'readOnly')
              ? instance.config?.readOnly !== false
              : null,
          }
        })
      return {
        session: { id: sessionId, activeIds: [...activeSet] },
        instances,
        kinds: KINDS.map((kind) => ({ id: kind.id, label: kind.label, connectable: kind.connectable })),
      }
    },
  }
}

/** integration_env_nacos。 */
function makeNacosTool(store) {
  return {
    name: 'integration_env_nacos',
    description: '读取 Nacos 的配置、服务列表或服务实例。instance 传实例名（数据库叫法同右侧面板显示的名字）。只能对本会话已启用的实例操作，未勾选的实例会被拒绝。',
    parameters: {
      type: 'object',
      properties: {
        instance: { type: 'string', description: '实例名或 id' },
        action: {
          type: 'string',
          enum: ['get_config', 'list_namespaces', 'list_services', 'list_instances', 'server_info'],
          description: '要执行的动作',
        },
        dataId: { type: 'string', description: '配置 dataId（get_config 必填）' },
        group: { type: 'string', description: '分组，默认用实例配置（DEFAULT_GROUP）' },
        namespace: { type: 'string', description: '命名空间 ID，默认用实例配置（public 留空）' },
        serviceName: { type: 'string', description: '服务名（list_instances 必填）' },
        pageNo: { type: 'integer', description: '页码，默认 1' },
        pageSize: { type: 'integer', description: '每页条数，默认 20' },
      },
      required: ['instance', 'action'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          dataId: { type: 'string' },
          group: { type: 'string' },
          namespace: { type: 'string' },
          content: { type: 'string' },
          path: { type: 'string' },
          requestedGroup: { type: 'string' },
          warning: { type: 'string' },
          namespaces: { type: 'array', items: {} },
          pageNo: { type: 'integer' },
          pageSize: { type: 'integer' },
          namespaceId: { type: 'string' },
          count: { type: 'integer' },
          services: { type: 'array', items: {} },
          serviceName: { type: 'string' },
          groupName: { type: 'string' },
          hosts: { type: 'array', items: {} },
          state: {},
        },
        required: ['action'],
      },
      render(args, value) {
        const action = value?.action ?? args?.action ?? ''
        // 分组回退时补一句提示，避免模型以为用的是实例配置的分组。
        const groupNote = value?.warning ? `\n注意：${value.warning}` : ''
        switch (action) {
          case 'get_config': {
            // 关键：DSH 只把 render 的返回值交给模型。这里必须给出配置正文，
            // 只报「N 字符」会让模型完全看不到配置内容（历史 bug）。
            const content = String(value?.content ?? '')
            const header = `Nacos 配置 ${value?.dataId ?? ''}（group=${value?.group ?? ''}，namespace=${value?.namespace || 'public'}）：${content.length} 字符`
            return [{
              type: 'text',
              text: `${header}${groupNote}\n\n${truncateText(content, MAX_CONFIG_CHARS)}`,
            }]
          }
          case 'list_namespaces':
            return [{
              type: 'text',
              text: `Nacos 命名空间：${Array.isArray(value?.namespaces) ? value.namespaces.length : 0} 个。`
                + '\n' + JSON.stringify(value?.namespaces ?? [], null, 2),
            }]
          case 'list_services':
            return [{
              type: 'text',
              text: `Nacos 服务列表：第 ${value?.pageNo ?? 1} 页，共 ${value?.count ?? 0} 个服务。`
                + '\n' + JSON.stringify(value?.services ?? [], null, 2),
            }]
          case 'list_instances':
            return [{
              type: 'text',
              text: `Nacos 服务 ${value?.serviceName ?? ''}：${Array.isArray(value?.hosts) ? value.hosts.length : 0} 个实例。${groupNote}`
                + '\n' + JSON.stringify(value?.hosts ?? [], null, 2),
            }]
          case 'server_info':
            return [{
              type: 'text',
              text: 'Nacos 服务状态：\n' + JSON.stringify(value?.state ?? {}, null, 2),
            }]
          default:
            return [{ type: 'text', text: 'Nacos 请求完成。' }]
        }
      },
    },
    async execute(args, exec) {
      const instance = await requireInstance(store, args?.instance, 'nacos', sessionIdOfExec(exec))
      return runNacos(instance, args ?? {})
    },
  }
}

/** integration_env_mysql。 */
function makeMysqlTool(store) {
  return {
    name: 'integration_env_mysql',
    description: '在指定的 MySQL 实例上执行只读 SQL（默认只读，写语句会被拒绝）。只能对本会话已启用的实例操作，未勾选的实例会被拒绝。',
    parameters: {
      type: 'object',
      properties: {
        instance: { type: 'string', description: '实例名或 id' },
        action: {
          type: 'string',
          enum: ['query', 'databases', 'tables', 'describe'],
          description: '要执行的动作',
        },
        sql: { type: 'string', description: 'SQL 语句（action=query 时必填）' },
        table: { type: 'string', description: '表名（action=describe 时可用）' },
        database: { type: 'string', description: '覆盖实例默认数据库' },
        limit: { type: 'integer', description: '返回行数上限，默认 200，最大 1000' },
      },
      required: ['instance', 'action'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          columns: { type: 'array', items: { type: 'string' } },
          rows: {
            type: 'array',
            items: {
              type: 'array',
              items: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }] },
            },
          },
          rowCount: { type: 'integer' },
          truncated: { type: 'boolean' },
          database: { type: 'string' },
          affectedRows: { type: 'integer' },
        },
        required: ['columns', 'rows', 'rowCount', 'truncated', 'database'],
      },
      render(_args, value) {
        const columns = Array.isArray(value?.columns) ? value.columns : []
        const rows = Array.isArray(value?.rows) ? value.rows : []
        const lines = [
          `MySQL 返回 ${value?.rowCount ?? rows.length} 行 / ${columns.length} 列${value?.truncated ? '（已按 limit 截断）' : ''}`,
          `数据库：${value?.database ?? ''}`,
        ]
        if (columns.length > 0 && rows.length > 0) {
          // 模型只能看到 render 的返回值，必须带上实际数据行。
          lines.push('', formatRows(columns, rows))
        } else if (columns.length > 0) {
          lines.push('', `列：${columns.join(', ')}`, '（无数据行）')
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      const instance = await requireInstance(store, args?.instance, 'mysql', sessionIdOfExec(exec))
      return runMysql(instance, args ?? {})
    },
  }
}

/** integration_env_redis。 */
function makeRedisTool(store) {
  return {
    name: 'integration_env_redis',
    description: '在指定的 Redis 实例上执行只读命令（INFO / SCAN / GET / TYPE / TTL）。只能对本会话已启用的实例操作，未勾选的实例会被拒绝。',
    parameters: {
      type: 'object',
      properties: {
        instance: { type: 'string', description: '实例名或 id' },
        action: {
          type: 'string',
          enum: ['info', 'scan', 'get', 'type', 'ttl'],
          description: '要执行的动作',
        },
        pattern: { type: 'string', description: "scan 的匹配模式，默认 '*'" },
        key: { type: 'string', description: 'get / type / ttl 必填的 key' },
        cursor: { type: 'string', description: "scan 游标，默认 '0'" },
        count: { type: 'integer', description: 'scan 每次返回条数，默认 100，最大 1000' },
      },
      required: ['instance', 'action'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          info: { type: 'object' },
          cursor: { type: 'string' },
          keys: { type: 'array', items: { type: 'string' } },
          truncated: { type: 'boolean' },
          key: { type: 'string' },
          value: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          type: { type: 'string' },
          ttl: { type: 'integer' },
        },
        required: ['action'],
      },
      render(_args, value) {
        switch (value?.action) {
          case 'info':
            return [{
              type: 'text',
              // INFO 字段很多，只挑模型常用的几项 + 完整键值压缩呈现，避免整段 INFO 撑爆上下文。
              text: `Redis ${value?.info?.redis_version ?? '连接成功'}：已读取 INFO。\n`
                + '```\n' + truncateText(Object.entries(value?.info ?? {})
                  .map(([key, val]) => `${key}: ${val}`)
                  .join('\n'), MAX_CONFIG_CHARS) + '\n```',
            }]
          case 'scan':
            return [{
              type: 'text',
              text: `SCAN 返回 ${Array.isArray(value?.keys) ? value.keys.length : 0} 个 key，cursor=${value?.cursor ?? '0'}${value?.truncated ? '（还有下一页）' : ''}。\n`
                + (Array.isArray(value?.keys) && value.keys.length > 0
                  ? truncateText(value.keys.join('\n'), MAX_CONFIG_CHARS)
                  : '(无匹配 key)'),
            }]
          case 'get':
            return [{
              type: 'text',
              text: `GET ${value?.key ?? ''} → ${value?.value === null
                ? '(nil)'
                : `${String(value?.value ?? '').length} 字符\n\n${truncateText(value?.value, MAX_CONFIG_CHARS)}`}`,
            }]
          case 'type':
            return [{ type: 'text', text: `TYPE ${value?.key ?? ''} → ${value?.type ?? ''}。` }]
          case 'ttl':
            return [{ type: 'text', text: `TTL ${value?.key ?? ''} → ${value?.ttl ?? -1}。` }]
          default:
            return [{ type: 'text', text: 'Redis 命令完成。' }]
        }
      },
    },
    async execute(args, exec) {
      const instance = await requireInstance(store, args?.instance, 'redis', sessionIdOfExec(exec))
      return runRedis(instance, args ?? {})
    },
  }
}

/** integration_env_test。 */
function makeTestTool(store) {
  return {
    name: 'integration_env_test',
    description: '测试一个集成环境实例的连通性。只能对本会话已启用的实例操作，未勾选的实例会被拒绝。',
    parameters: {
      type: 'object',
      properties: {
        instance: { type: 'string', description: '实例名或 id' },
      },
      required: ['instance'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          latencyMs: { type: 'number' },
          detail: { type: 'string' },
          error: { type: 'string' },
          kind: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['ok', 'latencyMs'],
      },
      render(_args, value) {
        const summary = value?.summary || '实例'
        if (value?.ok) {
          return [{
            type: 'text',
            text: `${summary} 连通正常（${value?.latencyMs ?? 0}ms）：${value?.detail ?? ''}`,
          }]
        }
        return [{
          type: 'text',
          text: `${summary} 连接失败（${value?.latencyMs ?? 0}ms）：${value?.error ?? '未知错误'}`,
        }]
      },
    },
    async execute(args, exec) {
      const instance = await requireInstance(store, args?.instance, undefined, sessionIdOfExec(exec))
      return testInstance(instance)
    },
  }
}

/** 5 个工具定义（供 apply 注册）。 */
function buildToolDefinitions(store) {
  return [
    makeListTool(store),
    makeNacosTool(store),
    makeMysqlTool(store),
    makeRedisTool(store),
    makeTestTool(store),
  ]
}

// ─────────────────────────── 插件入口 ───────────────────────────

/**
 * 注册 HTTP 路由、系统提示与 5 个工具；所有注册都包在 `ctx.effect()` 里。
 * @param ctx - Host 插件上下文。
 * @param config - bundle 行 config，可含 `dataFile`。
 */
export function apply(ctx, config) {
  const store = createStore(config)
  const dispatch = createDispatcher(store)

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: API_PATH,
    handler: async (req, res) => {
      const rejection = typeof ctx.connection?.requestRejection === 'function'
        ? ctx.connection.requestRejection({ headers: req.headers })
        : undefined
      if (rejection !== undefined) {
        const message = rejection === 401
          ? '未通过浏览器鉴权：请用打开 DSH 页面的同一浏览器会话访问（刷新页面后重试）。'
          : '请求被拒绝：只接受同源、本机浏览器的请求。'
        sendJson(res, rejection, { ok: false, error: { code: 'forbidden', message } })
        return
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: { code: 'bad-request', message: '仅支持 POST 请求。' } })
        return
      }
      let payload
      try {
        payload = await readJsonBody(req)
      } catch (error) {
        sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: error.message } })
        return
      }
      const method = String(payload?.method ?? '')
      const handler = Object.prototype.hasOwnProperty.call(dispatch, method) ? dispatch[method] : undefined
      if (typeof handler !== 'function') {
        sendJson(res, 200, {
          ok: false,
          error: { code: 'unknown-method', message: `未知方法：${method || '(空)'}` },
        })
        return
      }
      try {
        const value = await handler.call(dispatch, payload?.payload ?? {})
        sendJson(res, 200, { ok: true, value })
      } catch (error) {
        sendJson(res, 200, {
          ok: false,
          error: { code: error?.code ?? 'internal', message: error?.message ?? String(error) },
        })
      }
    },
  }))

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'integration-env',
    order: 58,
    text: (context) => {
      const sessionId = typeof context?.scope?.id === 'string' ? context.scope.id : ''
      return store.buildSystemSection(sessionId)
    },
  }))

  for (const definition of buildToolDefinitions(store)) {
    ctx.effect(() => ctx.tools.register(definition))
  }
}

// 导出内部函数，便于 check-host.mjs 直接断言（不影响插件运行）。
export const internals = {
  createDispatcher,
  testInstance,
  buildEnvBlock,
  renderSystemSection,
  publicInstance,
  enabledEntries,
}
