/**
 * Nacos 只读连接器：`fetch` + `AbortSignal.timeout`，不依赖第三方 SDK。
 *
 * `baseUrl` 已含 `/nacos` 上下文路径，因此直接拼 `/v1/...`、`/v3/...`（契约 §7.2）。
 * accessToken 进程内缓存，按 tokenTtl 过期；token 失效时失效缓存并重登一次。
 *
 * 版本兼容（实测 Nacos 3.0.3）：
 * - 2.x，以及打开了 `nacos.core.api.compatibility.console.enabled=true` 的 3.x，走 v1 接口；
 * - 纯 3.x 上 v1 控制台接口返回 HTTP 410（提示迁移），业务接口实际落在 **`/v3/admin/*`**。
 *   部分文档写的是 `/v3/console/*`，但该部署上 `/v3/console/*` 一律 404，
 *   因此每个动作都按 v1 → v3 console → v3 admin 依次尝试，谁能用用谁。
 * - 3.x 的 v3 接口把业务数据包在 `{ code, message, data }` 里，且**业务失败时 HTTP 仍是 200**
 *   （配置不存在 = `code:20004`），所以必须校验 `code`，绝不能拿响应体当数据返回。
 */
const DEFAULT_TIMEOUT_MS = 8000
const DEFAULT_TOKEN_TTL_SECONDS = 18000
const DEFAULT_PAGE_NO = 1
const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 200
const DEFAULT_GROUP = 'DEFAULT_GROUP'
/** Nacos 3.x 业务码：资源不存在（此时 HTTP 仍为 200）。 */
const CODE_RESOURCE_NOT_FOUND = 20004

/** baseUrl + username → `{ token, expiresAt }`。 */
const TOKEN_CACHE = new Map()

function userError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** 去掉末尾斜杠，并在缺少协议时补 http://。 */
export function normalizeBaseUrl(value) {
  let url = String(value ?? '').trim()
  if (!url) return ''
  url = url.replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(url)) url = `http://${url}`
  return url
}

/** fetch 包装：统一超时与中文错误。 */
async function doFetch(url, options = {}) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS) })
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw userError('connection-failed', `请求 Nacos 超时（${DEFAULT_TIMEOUT_MS}ms）：${url}。请检查地址与网络。`)
    }
    throw userError('connection-failed', `无法连接 Nacos（${url}）：${error?.message ?? String(error)}。请检查地址与网络。`)
  }
}

/**
 * 把一次失败的 HTTP 响应归类，决定「换下一个候选路径」还是「立刻上报」。
 * - `auth`：登录/权限问题，换路径没用，立即抛。
 * - `not-found`：接口可用但资源不存在（配置/服务没有），继续试别的版本路径确认。
 * - `deprecated`：410，接口在这个版本已废弃。
 * - `unsupported`：404 且不像业务错误，说明该部署没有这个版本的接口。
 * - `other`：其它（5xx、参数错误等），继续试。
 */
function classifyHttpFailure(status, text) {
  if (status === 401) return 'auth'
  if (status === 403) return 'auth'
  if (status === 404) {
    // Spring 的「没有这个路由」：说明该部署没有这个版本的接口。
    if (/No endpoint|No message available|Whitelabel/i.test(text)) return 'unsupported'
    // 业务层的「不存在」：v1 的 get_config 返回纯文本，v3 用 code:20004 / code:30000 + not found 描述。
    if (/config data not exist|resource not found|"code"\s*:\s*20004/i.test(text)) return 'not-found'
    if (/"code"\s*:\s*\d+/.test(text) && /not\s*found|not\s*exist|不存在/i.test(text)) return 'not-found'
    return 'unsupported'
  }
  if (status === 410) return 'deprecated'
  if (status === 405 || status === 501) return 'unsupported'
  return 'other'
}

/** 把失败响应翻成中文说明（带状态码、路径与响应体前 500 字符）。 */
function describeFailure(status, text, label, path, kind) {
  const body = text.slice(0, 500) || '(空响应)'
  const where = path ? `${path} ` : ''
  // 403 authorization failed：登录是成功的，是这个账号没有该资源的权限，必须提示去授权。
  if (status === 403 && /authorization failed/i.test(text)) {
    return `Nacos ${label}失败：登录已通过，但该账号没有 ${where}的权限（HTTP 403 authorization failed）。`
      + '请在 Nacos 控制台的「权限控制」里给该用户/角色授予对应命名空间的读权限，或改用管理员账号。'
      + `原始响应：${body}`
  }
  // 401 / 403 User not found：没带 token 或 token 失效。
  if (status === 401 || (status === 403 && /User not found/i.test(text))) {
    return `Nacos ${label}失败：鉴权未通过（HTTP ${status} ${where}），请检查用户名和密码。原始响应：${body}`
  }
  // 404 + 业务码：资源（配置/服务/实例）不存在，而不是接口不存在。
  if (kind === 'not-found') {
    return `Nacos ${label}失败：目标资源不存在（HTTP ${status} ${where}）。原始响应：${body}`
  }
  // 410 Gone：Nacos 3.x 已废弃该 v1 接口，响应体会给出建议路径。
  if (status === 410) {
    const suggestion = /use API\(s\)\s*`([^`]+)`/i.exec(text)
    const hint = suggestion
      ? ` 服务端建议改用：${suggestion[1].replace('${contextPath:nacos}', '')}；若该路径返回 404，说明这个部署把接口放在 /v3/admin/* 下。`
      : ' 该接口在当前 Nacos 版本已废弃。'
    return `Nacos ${label}失败：接口已废弃（HTTP 410 ${where}）。${hint}原始响应：${body}`
  }
  if (status === 404) {
    return `Nacos ${label}失败：该部署没有这个接口（HTTP 404 ${where}）。原始响应：${body}`
  }
  return `Nacos ${label}失败（HTTP ${status} ${where}）：${body}`
}

/** 构造带分类信息的 HTTP 失败错误，供 requestFirst 决定是否继续下一个候选。 */
function httpFailure(status, text, label, path) {
  const kind = classifyHttpFailure(status, text)
  const error = userError(
    kind === 'not-found' ? 'not-found' : 'connection-failed',
    describeFailure(status, text, label, path, kind),
  )
  error.status = status
  error.nacosFailure = { kind, retryNext: kind !== 'auth' }
  return error
}

/** 读响应体文本；超时/中断翻成中文错误。 */
async function readBodyText(response, label) {
  try {
    return await response.text()
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw userError('connection-failed', `读取 Nacos ${label}响应超时（${DEFAULT_TIMEOUT_MS}ms）。`)
    }
    throw userError('connection-failed', `读取 Nacos ${label}响应失败：${error?.message ?? String(error)}`)
  }
}

/** 解析响应体：JSON 优先，失败时当纯文本（v1 的 get_config 直接返回配置正文）。 */
function parseBody(text) {
  if (!text) return { text: '', data: null }
  try {
    return { text, data: JSON.parse(text) }
  } catch {
    return { text, data: text }
  }
}

/**
 * token 缓存键。必须含密码：用户改了密码后，旧 token 不该继续被复用
 * （否则会一直拿旧凭据成功，让人误以为改密码没生效）。
 */
function tokenCacheKey(baseUrl, username, password) {
  return `${baseUrl}\u0000${username}\u0000${password}`
}

/**
 * 发一次登录请求。Nacos 的登录接口只接受 **表单编码**（`application/x-www-form-urlencoded`），
 * 传 JSON 会报 "Required parameter 'username' is not present"，因此这里用 URLSearchParams。
 */
async function postLoginForm(baseUrl, path, username, password) {
  const response = await doFetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username, password }).toString(),
  })
  const text = await readBodyText(response, '登录')
  if (!response.ok) throw httpFailure(response.status, text, '登录', path)
  return parseBody(text).data
}

/** 登录并缓存 token；force=true 时忽略缓存。 */
async function login(baseUrl, username, password, force = false) {
  const cacheKey = tokenCacheKey(baseUrl, username, password)
  if (!force) {
    const cached = TOKEN_CACHE.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) return cached.token
  }
  // Nacos 1.x/2.x 用 /v1/auth/login；3.x 起用户登录改到 /v1/auth/users/login。
  // 先试前者，拿不到 accessToken 再试后者；两个都不行时抛第一个错误（更贴近真实原因）。
  let data = null
  let firstError = null
  try {
    data = await postLoginForm(baseUrl, '/v1/auth/login', username, password)
  } catch (error) {
    firstError = error
  }
  if (!data || typeof data !== 'object' || !data.accessToken) {
    try {
      data = await postLoginForm(baseUrl, '/v1/auth/users/login', username, password)
    } catch (error) {
      throw firstError ?? error
    }
  }
  const token = data && typeof data === 'object' ? data.accessToken : undefined
  if (!token) {
    throw userError('connection-failed', 'Nacos 登录失败：响应里没有 accessToken，请检查用户名和密码。')
  }
  const ttl = Number(data.tokenTtl) > 0 ? Number(data.tokenTtl) : DEFAULT_TOKEN_TTL_SECONDS
  TOKEN_CACHE.set(cacheKey, {
    token: String(token),
    // 提前 60s 过期，避免临界失效。
    expiresAt: Date.now() + Math.max(60, ttl - 60) * 1000,
  })
  return String(token)
}

/**
 * 带 token 的 GET/POST。username/password 任一非空时先登录。
 * 「token 失效」时清缓存重登一次；「403 权限不足」重登没用，直接按失败上报。
 */
async function nacosRequest(config, path, params = {}, options = {}) {
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  if (!baseUrl) throw userError('bad-request', '实例缺少 Nacos 服务地址（baseUrl），请先在面板里补全。')
  const username = String(config.username ?? '')
  const password = String(config.password ?? '')
  const hasCredentials = Boolean(username || password)
  const label = options.label ?? '请求'

  const buildUrl = (token) => {
    const url = new URL(`${baseUrl}${path}`)
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue
      url.searchParams.set(key, String(value))
    }
    if (token) url.searchParams.set('accessToken', token)
    return url
  }

  const run = async (token) => {
    const response = await doFetch(buildUrl(token), {
      method: options.method ?? 'GET',
      ...(options.body === undefined ? {} : {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(options.body),
      }),
    })
    return { response, text: await readBodyText(response, label) }
  }

  let token = hasCredentials ? await login(baseUrl, username, password) : ''
  let outcome = await run(token)
  const { status, text } = { status: outcome.response.status, text: outcome.text }
  // 只有「token 无效/User not found」才值得重登；纯授权不足重登没用。
  const tokenProblem = status === 401 || (status === 403 && !/authorization failed/i.test(text))
  if (hasCredentials && tokenProblem) {
    TOKEN_CACHE.delete(tokenCacheKey(baseUrl, username, password))
    token = await login(baseUrl, username, password, true)
    outcome = await run(token)
  }
  if (!outcome.response.ok) {
    throw httpFailure(outcome.response.status, outcome.text, label, path)
  }
  return { baseUrl, path, ...parseBody(outcome.text) }
}

/**
 * 解包 3.x 的 `{ code, message, data }` 信封，并**校验业务码**。
 * 关键：3.x 业务失败也返回 HTTP 200，不校验 code 就会把错误当数据返回（历史 bug）。
 * 2.x 没有 `code` 字段，原样返回。
 */
function unwrapPayload(data, label, path) {
  if (!isPlainObject(data) || typeof data.code !== 'number') return data
  if (data.code === 0) return data.data
  const message = String(data.message ?? '').trim() || `业务码 ${data.code}`
  const notFound = data.code === CODE_RESOURCE_NOT_FOUND
  const isAuth = /forbidden|authoriz|auth failed|token/i.test(message)
  const error = userError(
    notFound ? 'not-found' : 'connection-failed',
    notFound
      ? `Nacos ${label}失败：${path} 返回「resource not found」（业务码 ${CODE_RESOURCE_NOT_FOUND}）。`
      : `Nacos ${label}失败：${path} 返回业务码 ${data.code}（${message}）。`,
  )
  error.nacosCode = data.code
  error.nacosFailure = { kind: notFound ? 'not-found' : isAuth ? 'auth' : 'other', retryNext: !isAuth }
  throw error
}

function requiredString(value, message) {
  const text = String(value ?? '').trim()
  if (!text) throw userError('bad-request', message)
  return text
}

function pageNoOf(value) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? Math.trunc(number) : DEFAULT_PAGE_NO
}

function pageSizeOf(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return DEFAULT_PAGE_SIZE
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(number)))
}

/**
 * 依次尝试多个 `{ path, params }` 候选（兼容 Nacos 2.x 的 v1 与 3.x 的 v3 路径）。
 * `options.parse(data, ctx)` 可以抛错（例如业务码校验），其 `nacosFailure.retryNext` 决定是否继续下一候选。
 * 全部失败时优先抛「资源不存在」，其次「410 废弃」，最后才是第一个错误，并在末尾列出已尝试的路径。
 */
async function requestFirst(config, candidates, label, options = {}) {
  const attempted = []
  let firstError = null
  let deprecatedError = null
  let notFoundError = null
  for (const candidate of candidates) {
    attempted.push(candidate.path)
    try {
      const result = await nacosRequest(config, candidate.path, candidate.params ?? {}, { label })
      if (!options.parse) return result
      return { ...result, parsed: await options.parse(result, candidate) }
    } catch (error) {
      if (!firstError) firstError = error
      const kind = error?.nacosFailure?.kind
      // 鉴权/权限问题换路径也没用。
      if (kind === 'auth') throw error
      if (kind === 'not-found') {
        notFoundError = error
        continue
      }
      if (kind === 'deprecated') deprecatedError = error
    }
  }
  const failure = notFoundError ?? deprecatedError ?? firstError
  const suffix = attempted.length > 1 ? `（已尝试：${attempted.join('、')}）` : ''
  const error = userError(failure?.code ?? 'connection-failed', `${failure?.message ?? `Nacos ${label}失败。`}${suffix}`)
  error.nacosFailure = failure?.nacosFailure
  throw error
}

/** 从解包后的载荷里取配置正文；取不到就报错，绝不把响应信封当正文返回。 */
function pickConfigContent(payload, path) {
  if (typeof payload === 'string') return payload
  if (isPlainObject(payload)) {
    for (const key of ['content', 'configInfo', 'configValue']) {
      const value = payload[key]
      if (typeof value === 'string') return value
    }
  }
  throw userError(
    'connection-failed',
    `Nacos 读取配置失败：${path} 的响应里没有 content 字段，无法识别响应结构。`,
  )
}

/** get_config 的候选路径：v1（2.x / 3.x 兼容模式）→ v3 client → v3 admin。 */
function fetchConfig(config, dataId, group, namespace) {
  return requestFirst(config, [
    { path: '/v1/cs/configs', params: { dataId, group, tenant: namespace } },
    { path: '/v3/client/cs/config', params: { dataId, groupName: group, namespaceId: namespace } },
    { path: '/v3/admin/cs/config', params: { dataId, groupName: group, namespaceId: namespace } },
  ], '读取配置', {
    parse: (result) => ({
      content: pickConfigContent(unwrapPayload(result.data, '读取配置', result.path), result.path),
      path: result.path,
    }),
  })
}

/**
 * 分组回退策略：只有「调用方没有显式传 group」时才允许回退到 DEFAULT_GROUP。
 * 实例的 group 最常见的填错方式就是填成命名空间名，而配置几乎都在 DEFAULT_GROUP 下。
 * 显式传了 group 就不许悄悄换分组——那是调用方的意图，答非所问比报错更糟。
 */
function groupFallbackInfo(config, payload, namespace) {
  const explicit = String(payload.group ?? '').trim()
  const configured = String(config.group ?? '').trim() || DEFAULT_GROUP
  const group = explicit || configured
  const canFallback = !explicit && group !== DEFAULT_GROUP
  return { group, canFallback, namespace }
}

function groupFallbackWarning(config, group) {
  return `实例「${config?.name ?? ''}」配置的分组是「${group}」，但该分组下没有目标资源；`
    + '已自动改用 DEFAULT_GROUP 读到结果。这通常是把命名空间名填成了分组，'
    + '建议到右侧「集成环境」把分组改回 DEFAULT_GROUP。'
}

/**
 * 连接器统一入口：`run(instance, payload)` → 结果对象；失败抛 Error。
 * @param payload - `{ action, dataId?, group?, namespace?, serviceName?, pageNo?, pageSize? }`。
 */
export async function runNacos(instance, payload = {}) {
  const config = instance?.config ?? {}
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  if (!baseUrl) throw userError('bad-request', `实例「${instance?.name ?? ''}」缺少 Nacos 服务地址，请先在面板里补全。`)
  const action = String(payload.action ?? '')
  const defaultGroup = String(payload.group ?? config.group ?? '').trim() || DEFAULT_GROUP
  const defaultNamespace = String(payload.namespace ?? config.namespace ?? '').trim()

  switch (action) {
    case 'get_config': {
      const dataId = requiredString(payload.dataId, 'get_config 动作需要 dataId 参数。')
      const { group, canFallback, namespace } = groupFallbackInfo(config, payload, defaultNamespace)
      const attempt = async (targetGroup) => fetchConfig(config, dataId, targetGroup, namespace)
      let found
      try {
        found = await attempt(group)
      } catch (error) {
        if (error?.code !== 'not-found') throw error
        // 诊断增强：分组填成了命名空间名时，同一 dataId 往往能在 DEFAULT_GROUP 下读到。
        const fallback = canFallback ? await attempt(DEFAULT_GROUP).catch(() => null) : null
        if (fallback) {
          return {
            action,
            dataId,
            group: DEFAULT_GROUP,
            requestedGroup: group,
            namespace,
            content: fallback.parsed.content,
            path: fallback.parsed.path,
            warning: groupFallbackWarning(config, group),
          }
        }
        if (group !== DEFAULT_GROUP && !canFallback) {
          throw userError(
            'not-found',
            `Nacos 配置 ${dataId} 在分组「${group}」下不存在（命名空间=${namespace || 'public'}）。`
              + '这是调用时显式指定的分组，因此没有自动改用别的分组。'
              + `请确认分组是否正确；多数配置在 DEFAULT_GROUP 下（可显式传 group=DEFAULT_GROUP 重试）。`,
          )
        }
        throw userError(
          'not-found',
          `Nacos 配置 ${dataId} 不存在（分组=${group}，命名空间=${namespace || 'public'}）。`
            + '请核对 dataId 是否写全（含 .yml/.properties 后缀）、分组是否为 DEFAULT_GROUP、命名空间是否正确。',
        )
      }
      return {
        action,
        dataId,
        group,
        namespace,
        content: found.parsed.content,
        path: found.parsed.path,
      }
    }
    case 'list_namespaces': {
      const result = await requestFirst(config, [
        { path: '/v1/console/namespaces' },
        { path: '/v3/console/core/namespace/list' },
        { path: '/v3/admin/core/namespace/list' },
      ], '读取命名空间', {
        parse: (r) => {
          const data = unwrapPayload(r.data, '读取命名空间', r.path)
          return Array.isArray(data)
            ? data
            : Array.isArray(data?.namespace)
              ? data.namespace
              : Array.isArray(data?.namespaceList)
                ? data.namespaceList
                : []
        },
      })
      return { action, namespaces: result.parsed }
    }
    case 'list_services': {
      const pageNo = pageNoOf(payload.pageNo)
      const pageSize = pageSizeOf(payload.pageSize)
      const namespaceId = defaultNamespace
      const result = await requestFirst(config, [
        { path: '/v1/ns/service/list', params: { pageNo, pageSize, namespaceId } },
        { path: '/v3/console/ns/service/list', params: { pageNo, pageSize, namespaceId } },
        { path: '/v3/admin/ns/service/list', params: { pageNo, pageSize, namespaceId } },
      ], '读取服务列表', {
        parse: (r) => unwrapPayload(r.data, '读取服务列表', r.path),
      })
      const data = result.parsed
      const services = Array.isArray(data)
        ? data
        : Array.isArray(data?.doms)
          ? data.doms
          : Array.isArray(data?.services)
            ? data.services
            : Array.isArray(data?.pageItems)
              ? data.pageItems
              : []
      const count = Number(data?.count ?? data?.totalCount)
      return {
        action,
        pageNo,
        pageSize,
        namespaceId,
        count: Number.isFinite(count) ? count : services.length,
        services,
      }
    }
    case 'list_instances': {
      const serviceName = requiredString(payload.serviceName, 'list_instances 动作需要 serviceName 参数。')
      const { group: groupName, canFallback, namespace: namespaceId } = groupFallbackInfo(config, payload, defaultNamespace)
      const hostsOf = (data) => (Array.isArray(data?.hosts)
        ? data.hosts
        : Array.isArray(data?.instances)
          ? data.instances
          : Array.isArray(data?.pageItems)
            ? data.pageItems
            : Array.isArray(data)
              ? data
              : [])
      const query = async (group) => hostsOf((await requestFirst(config, [
        { path: '/v1/ns/catalog/instances', params: { serviceName, groupName: group, namespaceId } },
        {
          path: '/v3/console/ns/instance/list',
          params: { serviceName, groupName: group, namespaceId, pageNo: 1, pageSize: MAX_PAGE_SIZE },
        },
        {
          path: '/v3/admin/ns/instance/list',
          params: { serviceName, groupName: group, namespaceId, pageNo: 1, pageSize: MAX_PAGE_SIZE },
        },
      ], '读取服务实例', { parse: (r) => unwrapPayload(r.data, '读取服务实例', r.path) })).parsed)

      let hosts
      try {
        hosts = await query(groupName)
      } catch (error) {
        if (error?.code !== 'not-found') throw error
        // 诊断增强：分组填成了命名空间名时，服务往往注册在 DEFAULT_GROUP 下。
        const fallback = canFallback ? await query(DEFAULT_GROUP).catch(() => null) : null
        if (fallback && fallback.length > 0) {
          return {
            action,
            serviceName,
            groupName: DEFAULT_GROUP,
            requestedGroup: groupName,
            namespaceId,
            hosts: fallback,
            warning: groupFallbackWarning(config, groupName),
          }
        }
        throw userError(
          'not-found',
          `Nacos 服务 ${serviceName} 不存在（分组=${groupName}，命名空间=${namespaceId || 'public'}）。`
            + '请先用 list_services 确认服务名与分组。',
        )
      }
      return { action, serviceName, groupName, namespaceId, hosts }
    }
    case 'login_only': {
      // 只验证「账号能不能登录」，不碰任何控制台/数据接口（供连通测试用）。
      const username = String(config.username ?? '')
      const password = String(config.password ?? '')
      if (!username && !password) return { action, authenticated: false }
      await login(baseUrl, username, password)
      return { action, authenticated: true }
    }
    case 'server_info': {
      const result = await requestFirst(config, [
        { path: '/v1/console/server/state' },
        { path: '/v3/console/server/state' },
        { path: '/v3/admin/core/state' },
      ], '读取服务状态', {
        parse: (r) => unwrapPayload(r.data, '读取服务状态', r.path),
      })
      return { action, state: result.parsed }
    }
    default:
      throw userError(
        'bad-request',
        `未知的 nacos 动作「${action}」，可用：get_config / list_namespaces / list_services / list_instances / server_info。`,
      )
  }
}
