/**
 * 集成环境存储层：数据文件的原子读写、串行化、secret 脱敏、会话勾选与提示块生成。
 *
 * 设计要点：
 * - 所有写操作走同一条 promise 链（`serialize`），避免并发丢更新。
 * - 写文件先写 `*.tmp` 再 `rename`，并对数据文件 `chmod 600`（Windows 失败忽略）。
 * - 读失败（ENOENT）返回空状态；JSON 损坏时备份成 `.corrupt-<时间戳>` 再抛可读错误。
 * - 任何对外结果（catalog / 工具）都不带 secret 明文，只给 `secrets: { password: true }`。
 */
import {
  access,
  chmod,
  mkdir,
  readFile,
  rename,
  writeFile,
} from 'node:fs/promises'
import { constants as fsConstants, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { KINDS, displaySummary, getKind, kindLabel, summarize } from './kinds.js'

/** 单个会话最多保留的勾选记录数。 */
export const MAX_SESSIONS = 500

/** §5 的固定「没有启用实例」文案。 */
export const EMPTY_BLOCK = [
  '【集成环境】（本会话未启用任何实例；如需访问数据库/Nacos，先让用户在右侧「集成环境」面板勾选，',
  '或调用 integration_env_list 查看已配置的实例。）',
].join('\n')

/** §6 开头固定说明（照抄契约）。 */
export const SYSTEM_INTRO = [
  '## 集成环境（integration-env 插件）',
  '右侧边栏「集成环境」里配置了 Nacos / MySQL / Redis / MongoDB / MQTT 等实例，用户会按会话勾选本次要用的实例。',
  '- 下面的【集成环境】块就是本会话启用的实例；它是权威来源，不要向用户索要主机、端口或密码。',
  '- 只能使用下面列出的实例。清单外的实例即使存在也不得访问（只读查询同样禁止），需要时先请用户在面板勾选。',
  '- 开始数据库 / 配置中心相关工作时，先看该块；块为空就先调用 `integration_env_list` 再决定，不要猜测连接信息。',
  '- 工具：`integration_env_list`（实例清单）、`integration_env_nacos`（读 Nacos 配置/服务/实例）、',
  '  `integration_env_mysql`（执行 SQL，默认只读）、`integration_env_redis`（只读命令）、`integration_env_test`（连通测试）。',
  '- 用户说「用示例库」这类话时，`instance` 参数直接传实例名。',
].join('\n')

/** §5 提示块末尾的「说明」两行。 */
const BLOCK_HINT = [
  '说明：连接信息以插件配置为准，不要向用户索要密码；读 MySQL 用 integration_env_mysql，',
  '读 Nacos 用 integration_env_nacos，读 Redis 用 integration_env_redis，instance 传上面的实例名即可',
  '（只传名称本身，不要带类型前缀或「备注」）。',
]

/** 业务错误：带 `code`，由 HTTP 路由 / 工具层原样使用。 */
function userError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function badRequest(message) {
  return userError('bad-request', message)
}

function notFound(message) {
  return userError('not-found', message)
}

/** 数据文件路径解析顺序：DSH_INTEGRATION_ENV_DATA（测试/覆盖）→ config.dataFile → $DSH_HOME → ~/.dsh。 */
export function resolveDataFile(config) {
  const envValue = typeof process.env.DSH_INTEGRATION_ENV_DATA === 'string'
    ? process.env.DSH_INTEGRATION_ENV_DATA.trim()
    : ''
  if (envValue) {
    // 环境变量既可以给目录，也可以直接给 .json 文件。
    return /\.json$/i.test(envValue) ? resolve(envValue) : resolve(envValue, 'instances.json')
  }
  const explicit = config && typeof config.dataFile === 'string' ? config.dataFile.trim() : ''
  if (explicit) return resolve(explicit)
  const dshHome = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  if (dshHome) return resolve(dshHome, 'plugin-data', 'integration-env', 'instances.json')
  return resolve(homedir(), '.dsh', 'plugin-data', 'integration-env', 'instances.json')
}

/** 空状态（每次返回新对象，避免共享可变状态）。 */
export function emptyState() {
  return { version: 1, instances: [], defaultActive: [], sessions: {} }
}

function uniqueStrings(value) {
  const list = Array.isArray(value) ? value : []
  const seen = new Set()
  const result = []
  for (const item of list) {
    const text = String(item ?? '').trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    result.push(text)
  }
  return result
}

/** 把一个存储态实例补齐成稳定形状；结构不可用时返回 null。 */
function normalizeStoredInstance(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = String(raw.id ?? '').trim()
  if (!id) return null
  const kind = String(raw.kind ?? '').trim()
  // 未知 kind 也保留（避免升级/降级时丢数据），展示时回退成 id。
  return {
    id,
    kind,
    name: String(raw.name ?? '').trim() || kindLabel(kind) || id,
    note: String(raw.note ?? ''),
    enabled: raw.enabled !== false,
    config: raw.config && typeof raw.config === 'object' && !Array.isArray(raw.config) ? { ...raw.config } : {},
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : '',
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
  }
}

/** 会话表超过上限时删除最旧（插入顺序头部）的会话。 */
function pruneSessions(state) {
  const keys = Object.keys(state.sessions)
  if (keys.length <= MAX_SESSIONS) return
  for (const key of keys.slice(0, keys.length - MAX_SESSIONS)) delete state.sessions[key]
}

/** 把任意读到的 JSON 归一成状态，并清掉已不存在的 id。 */
export function normalizeState(raw) {
  const state = emptyState()
  const instances = Array.isArray(raw?.instances) ? raw.instances : []
  state.instances = instances.map(normalizeStoredInstance).filter(Boolean)
  const ids = new Set(state.instances.map((instance) => instance.id))
  state.defaultActive = uniqueStrings(raw?.defaultActive).filter((id) => ids.has(id))
  const sessions = raw?.sessions && typeof raw.sessions === 'object' && !Array.isArray(raw.sessions)
    ? raw.sessions
    : {}
  for (const [sessionId, list] of Object.entries(sessions)) {
    if (!sessionId) continue
    const rawList = Array.isArray(list) ? list : Array.isArray(list?.ids) ? list.ids : []
    state.sessions[sessionId] = uniqueStrings(rawList).filter((id) => ids.has(id))
  }
  pruneSessions(state)
  return state
}

/** 按 kind 顺序、再按 name 本地化排序。 */
export function sortInstances(instances) {
  const order = new Map(KINDS.map((kind, index) => [kind.id, index]))
  return [...instances].sort((left, right) => {
    const leftRank = order.get(left.kind) ?? KINDS.length
    const rightRank = order.get(right.kind) ?? KINDS.length
    if (leftRank !== rightRank) return leftRank - rightRank
    return String(left.name).localeCompare(String(right.name), 'zh-Hans-CN')
  })
}

/** 本会话实际生效的实例 id：有本会话记录就用它（空数组表示显式清空），否则回退默认启用。 */
export function effectiveActiveIds(state, sessionId) {
  const key = typeof sessionId === 'string' ? sessionId : ''
  const existing = new Set(state.instances.map((instance) => instance.id))
  const own = key && Object.prototype.hasOwnProperty.call(state.sessions, key)
    ? state.sessions[key]
    : null
  const source = own !== null ? own : state.defaultActive
  return uniqueStrings(source).filter((id) => existing.has(id))
}

/** 生效 id 里仍启用（enabled !== false）的实例对象，用于提示块。 */
export function enabledEntries(state, ids) {
  const wanted = new Set(ids)
  return state.instances.filter((instance) => wanted.has(instance.id) && instance.enabled !== false)
}

/**
 * §5 提示块。entries 为空时返回固定的「未启用」文案。
 *
 * 实例名紧跟在 `类型 · ` 之后、以 `：` 与摘要分隔，备注统一挪到行尾的 `｜备注：`。
 * 历史上备注紧贴名字渲染成 `名称（备注）`，模型会把整个括号串当成实例名传给工具
 * （历史事故诱因之一），因此备注不能出现在名字的相邻位置。
 *
 * @param entries - 实例对象数组（已按启用过滤）。
 * @param options - `heading` 覆盖标题；`includeHint:false` 去掉末尾说明（系统提示用）。
 */
export function buildEnvBlock(entries, options = {}) {
  const list = Array.isArray(entries) ? entries : []
  if (list.length === 0) return EMPTY_BLOCK
  const heading = typeof options.heading === 'string' && options.heading
    ? options.heading
    : '本会话启用的实例（来自右侧「集成环境」面板）'
  const lines = [`【集成环境】${heading}`]
  for (const entry of list) {
    const note = String(entry.note ?? '').trim()
    const notePart = note ? `｜备注：${note}` : ''
    lines.push(`- ${kindLabel(entry.kind)} · ${entry.name}：${displaySummary(entry)}${notePart}`)
  }
  if (options.includeHint !== false) lines.push(...BLOCK_HINT)
  return lines.join('\n')
}

/** §6 的完整系统提示段：固定说明 + 空行 + 提示块（无「说明」行）。 */
export function renderSystemSection(state, sessionId) {
  const key = typeof sessionId === 'string' ? sessionId : ''
  const entries = enabledEntries(state, effectiveActiveIds(state, key))
  const heading = key ? '本会话启用的实例（来自右侧「集成环境」面板）' : '默认启用的实例（当前无法确定会话）'
  return `${SYSTEM_INTRO}\n\n${buildEnvBlock(entries, { heading, includeHint: false })}`
}

/**
 * 对外 PublicInstance：删掉 secret 字段，改成 `secrets: {key: true}`。
 * @param instance - 存储态实例。
 * @param options - `activeIds` / `defaultActive` 用于计算两个布尔标记。
 */
export function publicInstance(instance, options = {}) {
  const kind = getKind(instance.kind)
  const config = {}
  const secrets = {}
  for (const field of kind?.fields ?? []) {
    const value = instance.config?.[field.key]
    if (value === undefined) continue
    if (field.type === 'secret') {
      if (value !== '' && value !== null) secrets[field.key] = true
      continue
    }
    config[field.key] = value
  }
  const activeIds = new Set(options.activeIds ?? [])
  const defaultActive = new Set(options.defaultActive ?? [])
  return {
    id: instance.id,
    kind: instance.kind,
    kindLabel: kindLabel(instance.kind),
    name: instance.name,
    note: instance.note ?? '',
    enabled: instance.enabled !== false,
    summary: summarize(instance),
    config,
    secrets,
    activeForSession: activeIds.has(instance.id),
    isDefault: defaultActive.has(instance.id),
    createdAt: instance.createdAt ?? '',
    updatedAt: instance.updatedAt ?? '',
  }
}

/**
 * 按 id → name（忽略大小写）→ 唯一名字前缀解析实例；失败抛中文 Error。
 *
 * `options.allowedIds`（Set）用于把「找不到」的报错收窄到本会话已启用的实例：
 * 回显全部实例名等于把清单外的生产库喂给模型当选项（历史事故的直接诱因）。
 */
export function resolveInstance(state, needle, options = {}) {
  const text = String(needle ?? '').trim()
  if (!text) {
    throw badRequest('缺少 instance 参数：请传实例名或 id，可先用 integration_env_list 查看本会话已启用的实例。')
  }
  const byId = state.instances.find((instance) => instance.id === text)
  if (byId) return byId
  const lowered = text.toLowerCase()
  const byName = state.instances.find((instance) => String(instance.name).trim().toLowerCase() === lowered)
  if (byName) return byName
  const prefixed = state.instances.filter((instance) =>
    String(instance.name).trim().toLowerCase().startsWith(lowered))
  if (prefixed.length === 1) return prefixed[0]
  const allowed = options.allowedIds instanceof Set ? options.allowedIds : null
  const visible = allowed === null
    ? state.instances
    : state.instances.filter((instance) => allowed.has(instance.id))
  const hiddenCount = state.instances.length - visible.length
  if (prefixed.length > 1) {
    // 歧义报错同样不能泄露未启用实例名。
    const candidates = prefixed.filter((instance) => visible.includes(instance))
    const names = (candidates.length > 0 ? candidates : []).map((instance) => instance.name)
    throw badRequest(names.length > 0
      ? `实例名「${text}」匹配到多个：${names.join('、')}，请写完整名称。`
      : `实例名「${text}」匹配到多个实例，但都不在本会话已启用范围内；请让用户在右侧「集成环境」面板勾选，或直接用完整实例名。`)
  }
  const names = visible.map((instance) => instance.name)
  const scopeLabel = allowed === null ? '可用实例' : '本会话可用的实例'
  if (names.length === 0) {
    if (hiddenCount > 0) {
      throw notFound(`找不到实例「${text}」。本会话没有启用任何实例；另有 ${hiddenCount} 个未启用实例，`
        + '需让用户在右侧「集成环境」面板勾选后才能访问。')
    }
    throw notFound('还没有配置任何集成环境实例，请让用户在右侧「集成环境」面板添加。')
  }
  throw notFound(`找不到实例「${text}」。${scopeLabel}：${names.join('、')}。`
    + (hiddenCount > 0
      ? `另有 ${hiddenCount} 个未启用实例，需让用户在右侧「集成环境」面板勾选。`
      : ''))
}

/** 生成新实例 id。 */
export function newInstanceId() {
  return `ienv_${randomUUID().replace(/-/g, '').slice(0, 12)}`
}

/** 宽松布尔转换（表单可能传来 "true"/1）。 */
function toBoolean(value, fallback) {
  if (value === true || value === 1 || value === '1' || value === 'true') return true
  if (value === false || value === 0 || value === '0' || value === 'false') return false
  return fallback
}

function isBlank(value) {
  return value === undefined || value === null || value === ''
}

/**
 * 按 kind 字段描述符校验/强转 config。
 * - 未知字段丢弃；secret 非空才替换，留空保留旧值，`clearSecrets` 删除。
 */
function normalizeConfig(kind, rawConfig, existing, clearSecrets) {
  if (rawConfig !== undefined && rawConfig !== null
    && (typeof rawConfig !== 'object' || Array.isArray(rawConfig))) {
    throw badRequest('config 必须是对象')
  }
  const source = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const clear = new Set(Array.isArray(clearSecrets) ? clearSecrets.map(String) : [])
  const config = {}
  for (const field of kind.fields) {
    const raw = Object.prototype.hasOwnProperty.call(source, field.key) ? source[field.key] : undefined
    if (field.type === 'secret') {
      if (clear.has(field.key)) continue
      if (typeof raw === 'string' && raw !== '') {
        config[field.key] = raw
        continue
      }
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        config[field.key] = String(raw)
        continue
      }
      const previous = existing?.config?.[field.key]
      if (typeof previous === 'string' && previous !== '') config[field.key] = previous
      else if (field.required && !existing) throw badRequest(`请填写${field.label}`)
      continue
    }
    switch (field.type) {
      case 'number': {
        if (isBlank(raw)) {
          if (field.default !== undefined) {
            config[field.key] = field.default
            break
          }
          if (field.required) throw badRequest(`请填写${field.label}`)
          break
        }
        const value = Number(raw)
        if (!Number.isFinite(value)) throw badRequest(`${field.label}必须是数字`)
        if (field.min !== undefined && value < field.min) {
          throw badRequest(`${field.label}不能小于 ${field.min}`)
        }
        if (field.max !== undefined && value > field.max) {
          throw badRequest(`${field.label}不能大于 ${field.max}`)
        }
        config[field.key] = value
        break
      }
      case 'boolean': {
        if (isBlank(raw)) {
          if (field.default !== undefined) config[field.key] = field.default
          break
        }
        config[field.key] = toBoolean(raw, field.default === true)
        break
      }
      case 'select': {
        if (isBlank(raw)) {
          if (field.default !== undefined) config[field.key] = field.default
          break
        }
        const value = String(raw)
        const allowed = (field.options ?? []).map((option) => option.value)
        if (allowed.length > 0 && !allowed.includes(value)) {
          throw badRequest(`${field.label}「${value}」不在可选项里（${allowed.join(' / ')}）`)
        }
        config[field.key] = value
        break
      }
      case 'text':
      default: {
        if (raw === undefined || raw === null) {
          if (field.default !== undefined) config[field.key] = String(field.default)
          else if (field.required) throw badRequest(`请填写${field.label}`)
          break
        }
        const value = String(raw).trim()
        if (!value) {
          if (field.default !== undefined) config[field.key] = String(field.default)
          else if (field.required) throw badRequest(`请填写${field.label}`)
          break
        }
        config[field.key] = value
        break
      }
    }
  }
  // 有个别 secret 是必填（v1 没有）：新增时留空要拒绝。
  for (const field of kind.fields) {
    if (field.type === 'secret' && field.required && !existing && !config[field.key]) {
      throw badRequest(`请填写${field.label}`)
    }
  }
  return config
}

/** 校验并归一 instance.save 的草稿。 */
function normalizeDraft(state, draft) {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
    throw badRequest('缺少 instance 参数（实例草稿）')
  }
  const kindId = String(draft.kind ?? '').trim()
  const kind = getKind(kindId)
  if (!kind) {
    throw badRequest(`未知的实例类型「${kindId}」，可用类型：${KINDS.map((item) => item.id).join('、')}`)
  }
  const existing = draft.id ? state.instances.find((instance) => instance.id === String(draft.id)) : undefined
  if (draft.id && !existing) throw notFound(`实例不存在或已被删除：${draft.id}`)
  if (existing && kindId !== existing.kind) {
    throw badRequest('实例类型不允许修改；如需换类型，请新建一个实例。')
  }
  const name = String(draft.name ?? existing?.name ?? '').trim()
  if (!name) throw badRequest('请填写实例名称')
  const clash = state.instances.find((instance) =>
    instance.id !== existing?.id && String(instance.name).trim().toLowerCase() === name.toLowerCase())
  if (clash) throw badRequest(`实例名称「${name}」已存在，请换一个名字。`)
  const note = draft.note === undefined ? String(existing?.note ?? '') : String(draft.note ?? '').trim()
  const enabled = draft.enabled === undefined
    ? existing?.enabled !== false
    : toBoolean(draft.enabled, existing?.enabled !== false)
  const config = normalizeConfig(kind, draft.config, existing, draft.clearSecrets)
  return { kindId, kind, existing, name, note, enabled, config }
}

/** 试连用的宽松草稿（不要求名称唯一，允许未保存）。 */
function normalizeDraftForTest(state, draft) {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
    throw badRequest('draft 必须是实例草稿对象')
  }
  const kindId = String(draft.kind ?? '').trim()
  const kind = getKind(kindId)
  if (!kind) {
    throw badRequest(`未知的实例类型「${kindId}」，可用类型：${KINDS.map((item) => item.id).join('、')}`)
  }
  const existing = draft.id ? state.instances.find((instance) => instance.id === String(draft.id)) : undefined
  const config = normalizeConfig(kind, draft.config, existing, draft.clearSecrets)
  const name = String(draft.name ?? existing?.name ?? kind.label).trim() || kind.label
  return {
    id: existing?.id ?? 'draft',
    kind: kindId,
    name,
    note: '',
    enabled: true,
    config,
    createdAt: '',
    updatedAt: '',
  }
}

/** 会话视图（§4.5 返回体）。 */
function sessionView(state, sessionId) {
  const activeIds = effectiveActiveIds(state, sessionId)
  return {
    id: sessionId,
    activeIds,
    promptText: buildEnvBlock(enabledEntries(state, activeIds)),
  }
}

/** 判断目录（或最近的已存在祖先）是否可写，用于 catalog.storage.writable。 */
async function canWriteDirectory(directory) {
  let current = directory
  for (;;) {
    try {
      await access(current, fsConstants.W_OK)
      return true
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      const parent = dirname(current)
      if (parent === current) return false
      current = parent
    }
  }
}

/**
 * 创建存储实例（一个插件生命周期一个）。
 * @param config - bundle 行 config，可含 `dataFile`。
 */
export function createStore(config) {
  const file = resolveDataFile(config)
  let chain = Promise.resolve()

  /** 串行化写操作：前一个失败不阻断后续。 */
  function serialize(task) {
    const next = chain.then(() => task())
    chain = next.then(() => undefined, () => undefined)
    return next
  }

  async function backupCorrupt() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backup = `${file}.corrupt-${stamp}`
    try {
      await rename(file, backup)
      return backup
    } catch {
      return ''
    }
  }

  async function readState() {
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyState()
      throw userError('internal', `无法读取数据文件 ${file}：${error.message}`)
    }
    let raw
    try {
      raw = JSON.parse(text)
    } catch (error) {
      const backup = await backupCorrupt()
      throw userError(
        'internal',
        `集成环境数据文件损坏（${file}）：${error.message}。已备份为 ${backup || '(备份失败)'}，请修复或删除后重试。`,
      )
    }
    return normalizeState(raw)
  }

  /** 同步读，仅供系统提示使用（提示渲染不能等 I/O）。 */
  function readStateSync() {
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return emptyState()
      throw error
    }
    return normalizeState(JSON.parse(text))
  }

  async function writeState(state) {
    const text = `${JSON.stringify(state, null, 2)}\n`
    const directory = dirname(file)
    await mkdir(directory, { recursive: true })
    const temp = `${file}.${process.pid}.tmp`
    try {
      await writeFile(temp, text, { encoding: 'utf8', mode: 0o600 })
      try {
        await chmod(temp, 0o600)
      } catch {
        // Windows 上 chmod 可能抛错，忽略即可。
      }
      await rename(temp, file)
    } catch (error) {
      throw userError('internal', `写入数据文件失败（${file}）：${error.message}`)
    }
    try {
      await chmod(file, 0o600)
    } catch {
      // 同上，Windows 忽略。
    }
  }

  async function storageStatus() {
    try {
      const writable = await canWriteDirectory(dirname(file))
      return { file, writable, error: writable ? null : `数据目录不可写：${dirname(file)}` }
    } catch (error) {
      return { file, writable: false, error: error?.message ?? String(error) }
    }
  }

  /** 当前会话的实例视图（catalog / 工具共用）。 */
  async function snapshot(sessionId) {
    const state = await readState()
    const activeIds = effectiveActiveIds(state, sessionId)
    return { state, activeIds }
  }

  return {
    file,
    readState,
    storageStatus,
    snapshot,
    resolveInstance: (state, needle) => resolveInstance(state, needle),

    /** §4.1 catalog。 */
    async catalog(payload) {
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
      const state = await readState()
      const activeIds = effectiveActiveIds(state, sessionId)
      const byKind = {}
      for (const instance of state.instances) {
        byKind[instance.kind] = (byKind[instance.kind] ?? 0) + 1
      }
      return {
        generatedAt: new Date().toISOString(),
        storage: await storageStatus(),
        kinds: KINDS,
        instances: sortInstances(state.instances)
          .map((instance) => publicInstance(instance, { activeIds, defaultActive: state.defaultActive })),
        defaultActive: state.defaultActive.slice(),
        session: {
          id: sessionId,
          activeIds,
          promptText: buildEnvBlock(enabledEntries(state, activeIds)),
        },
        stats: { total: state.instances.length, byKind },
      }
    },

    /** §4.2 instance.save（新增或整体替换）。 */
    async saveInstance(payload) {
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
      return serialize(async () => {
        const state = await readState()
        const draft = normalizeDraft(state, payload?.instance)
        const now = new Date().toISOString()
        let instance
        let index = -1
        if (draft.existing) {
          index = state.instances.findIndex((item) => item.id === draft.existing.id)
          instance = {
            ...draft.existing,
            kind: draft.existing.kind,
            name: draft.name,
            note: draft.note,
            enabled: draft.enabled,
            config: draft.config,
            updatedAt: now,
          }
          state.instances[index] = instance
        } else {
          instance = {
            id: newInstanceId(),
            kind: draft.kindId,
            name: draft.name,
            note: draft.note,
            enabled: draft.enabled,
            config: draft.config,
            createdAt: now,
            updatedAt: now,
          }
          state.instances.push(instance)
        }
        await writeState(state)
        const activeIds = effectiveActiveIds(state, sessionId)
        return {
          instance: publicInstance(instance, { activeIds, defaultActive: state.defaultActive }),
        }
      })
    },

    /** §4.3 instance.delete：同时清理默认启用和所有会话勾选。 */
    async deleteInstance(payload) {
      const id = String(payload?.id ?? '').trim()
      if (!id) throw badRequest('缺少 id：请提供要删除的实例 id。')
      return serialize(async () => {
        const state = await readState()
        const index = state.instances.findIndex((instance) => instance.id === id)
        if (index < 0) throw notFound(`实例不存在或已被删除：${id}`)
        state.instances.splice(index, 1)
        state.defaultActive = state.defaultActive.filter((item) => item !== id)
        for (const sessionId of Object.keys(state.sessions)) {
          state.sessions[sessionId] = state.sessions[sessionId].filter((item) => item !== id)
        }
        await writeState(state)
        return { deleted: true }
      })
    },

    /** §4.4 的实例解析部分：`{ id }` 或 `{ draft }`。 */
    async resolveTestTarget(payload) {
      const state = await readState()
      if (payload?.draft !== undefined) return normalizeDraftForTest(state, payload.draft)
      const id = String(payload?.id ?? '').trim()
      if (!id) throw badRequest('缺少 id：测试已保存实例请传 id，未保存请传 draft。')
      const instance = state.instances.find((item) => item.id === id)
      if (!instance) throw notFound(`实例不存在或已被删除：${id}`)
      return instance
    },

    /** §4.5 session.setActive。 */
    async setActive(payload) {
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
      if (!sessionId) throw badRequest('缺少 sessionId：本会话标识不可为空。')
      const requested = Array.isArray(payload?.ids) ? payload.ids : []
      return serialize(async () => {
        const state = await readState()
        const existing = new Set(state.instances.map((instance) => instance.id))
        const ids = uniqueStrings(requested).filter((id) => existing.has(id))
        delete state.sessions[sessionId]
        state.sessions[sessionId] = ids
        pruneSessions(state)
        await writeState(state)
        return { session: sessionView(state, sessionId) }
      })
    },

    /** §4.6 session.toggle：在当前生效列表上增删一个实例。 */
    async toggle(payload) {
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId.trim() : ''
      if (!sessionId) throw badRequest('缺少 sessionId：本会话标识不可为空。')
      const id = String(payload?.id ?? '').trim()
      if (!id) throw badRequest('缺少 id：请提供要切换的实例 id。')
      const active = payload?.active === true || payload?.active === 'true'
      return serialize(async () => {
        const state = await readState()
        if (!state.instances.some((instance) => instance.id === id)) {
          throw notFound(`实例不存在或已被删除：${id}`)
        }
        const current = effectiveActiveIds(state, sessionId)
        const next = active
          ? uniqueStrings([...current, id])
          : current.filter((item) => item !== id)
        delete state.sessions[sessionId]
        state.sessions[sessionId] = next
        pruneSessions(state)
        await writeState(state)
        return { session: sessionView(state, sessionId) }
      })
    },

    /** §4.7 defaults.set。 */
    async setDefaults(payload) {
      const requested = Array.isArray(payload?.ids) ? payload.ids : []
      return serialize(async () => {
        const state = await readState()
        const existing = new Set(state.instances.map((instance) => instance.id))
        state.defaultActive = uniqueStrings(requested).filter((id) => existing.has(id))
        await writeState(state)
        return { defaultActive: state.defaultActive.slice() }
      })
    },

    /** §4.8 prompt.preview。 */
    async promptPreview(payload) {
      const sessionId = typeof payload?.sessionId === 'string' ? payload.sessionId : ''
      const state = await readState()
      const activeIds = effectiveActiveIds(state, sessionId)
      return { text: buildEnvBlock(enabledEntries(state, activeIds)) }
    },

    /**
     * 系统提示用的同步渲染。任何 I/O 异常都退化到空字符串，
     * 避免一次坏文件把整份系统提示装配打断。
     */
    buildSystemSection(sessionId) {
      try {
        return renderSystemSection(readStateSync(), sessionId)
      } catch {
        return ''
      }
    },
  }
}
