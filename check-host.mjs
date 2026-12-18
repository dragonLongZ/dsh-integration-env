/**
 * Host 半冒烟测试：用假 ctx 调 `apply`，覆盖可重复的数据目录、secret 脱敏、增删改、
 * 会话勾选、默认启用、系统提示、SQL 只读拦截、实例名解析与工具渲染。
 *
 * 运行：node check-host.mjs   （退出码 0 表示全部通过）
 * 数据文件固定落在临时目录，并通过 DSH_INTEGRATION_ENV_DATA 覆盖，重复运行互不影响。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

// 必须在 import 插件之前设置，store 在 apply 时解析路径。
const dataDir = mkdtempSync(join(tmpdir(), 'dsh-integration-env-check-'))
process.env.DSH_INTEGRATION_ENV_DATA = dataDir

const { apply, name, inject } = await import('./index.js')
const { createStore, resolveInstance } = await import('./lib/store.js')
const { assertReadOnlySql, stripLeadingComments } = await import('./lib/mysql.js')

let passed = 0
function check(label, fn) {
  fn()
  passed += 1
  console.log(`  ✓ ${label}`)
}
async function checkAsync(label, fn) {
  await fn()
  passed += 1
  console.log(`  ✓ ${label}`)
}

/** 假 ctx：记录所有注册与 disposer。 */
function makeCtx() {
  const state = { rejection: undefined }
  const effects = []
  const routes = []
  const sections = []
  const tools = []
  const ctx = {
    effect(fn) {
      const disposer = fn()
      effects.push(disposer)
      return () => {
        if (typeof disposer === 'function') disposer()
      }
    },
    get() {
      return undefined
    },
    webServer: {
      register(definition) {
        routes.push(definition)
        return () => {}
      },
    },
    systemPrompt: {
      section(definition) {
        sections.push(definition)
        return () => {}
      },
    },
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
    },
    connection: {
      requestRejection() {
        return state.rejection
      },
    },
  }
  return { ctx, state, effects, routes, sections, tools }
}

/** 用 Readable 伪造 req，捕获 writeHead/end。 */
function invoke(route, method, rawBody) {
  const req = Readable.from(rawBody === undefined || rawBody === '' ? [] : [Buffer.from(rawBody, 'utf8')])
  req.method = method
  req.headers = { host: '127.0.0.1:3080' }
  return new Promise((resolve, reject) => {
    const res = {
      status: 0,
      headers: null,
      body: '',
      writeHead(status, headers) {
        this.status = status
        this.headers = headers
      },
      end(chunk) {
        if (chunk !== undefined && chunk !== null) this.body += String(chunk)
        let json = null
        try {
          json = JSON.parse(this.body)
        } catch {
          json = null
        }
        resolve({ status: this.status, headers: this.headers, body: this.body, json })
      },
    }
    Promise.resolve(route.handler(req, res)).catch(reject)
  })
}

async function main() {
  const env = makeCtx()
  apply(env.ctx, {})
  const route = env.routes[0]
  const api = async (method, payload = {}) => {
    const response = await invoke(route, 'POST', JSON.stringify({ method, payload }))
    assert.equal(response.status, 200, `${method} HTTP ${response.status}: ${response.body}`)
    return response.json
  }
  const ok = (response) => {
    assert.equal(response.ok, true, JSON.stringify(response.error ?? response))
    return response.value
  }
  const fail = (response, code) => {
    assert.equal(response.ok, false, `期望失败但成功：${JSON.stringify(response)}`)
    assert.equal(response.error.code, code, `错误码不符：${JSON.stringify(response.error)}`)
    return response.error
  }

  console.log(`数据目录：${dataDir}`)

  // ── 1. 注册形状 ──────────────────────────────────────────────
  console.log('\n[1] 注册形状')
  check('name / inject', () => {
    assert.equal(name, 'integration-env')
    assert.deepEqual(inject, ['webServer', 'connection', 'systemPrompt', 'tools'])
  })
  check('disposer 数量 = 1 路由 + 1 系统提示 + 5 工具', () => {
    assert.equal(env.effects.length, 7)
    for (const disposer of env.effects) assert.equal(typeof disposer, 'function')
  })
  check('HTTP 路由', () => {
    assert.equal(env.routes.length, 1)
    assert.equal(env.routes[0].kind, 'exact')
    assert.equal(env.routes[0].path, '/integration-env/api')
    assert.equal(typeof env.routes[0].handler, 'function')
  })
  check('系统提示 section（order 58，text 是函数）', () => {
    assert.equal(env.sections.length, 1)
    assert.equal(env.sections[0].name, 'integration-env')
    assert.equal(env.sections[0].order, 58)
    assert.equal(typeof env.sections[0].text, 'function')
  })
  check('5 个工具与标准 JSON Schema', () => {
    assert.deepEqual(
      env.tools.map((tool) => tool.name).sort(),
      ['integration_env_list', 'integration_env_mysql', 'integration_env_nacos', 'integration_env_redis', 'integration_env_test'],
    )
    for (const tool of env.tools) {
      assert.equal(tool.parameters.type, 'object', `${tool.name} parameters 不是标准 JSON Schema`)
      assert.ok(Array.isArray(tool.parameters.required), `${tool.name} required 不是数组`)
      assert.equal(tool.output.schema.type, 'object', `${tool.name} output.schema 不是标准 JSON Schema`)
      assert.equal(typeof tool.output.render, 'function')
      assert.equal(typeof tool.execute, 'function')
    }
  })

  // ── 2. 空 catalog ───────────────────────────────────────────
  console.log('\n[2] 空 catalog')
  const dataFile = join(dataDir, 'instances.json')
  const emptyCatalog = ok(await api('catalog', { sessionId: 'sess-a' }))
  check('storage 指向临时数据文件且可写', () => {
    assert.equal(emptyCatalog.storage.file, dataFile)
    assert.equal(emptyCatalog.storage.writable, true)
    assert.equal(emptyCatalog.storage.error, null)
  })
  check('kinds 下发 5 个且字段完整', () => {
    assert.deepEqual(emptyCatalog.kinds.map((kind) => kind.id), ['mysql', 'nacos', 'redis', 'mongodb', 'mqtt'])
    const mysql = emptyCatalog.kinds[0]
    assert.equal(mysql.connectable, true)
    assert.deepEqual(mysql.fields.map((field) => field.key), ['host', 'port', 'user', 'password', 'database', 'charset', 'readOnly'])
    assert.equal(mysql.fields.find((field) => field.key === 'password').type, 'secret')
  })
  check('空会话提示', () => {
    assert.equal(emptyCatalog.session.id, 'sess-a')
    assert.deepEqual(emptyCatalog.session.activeIds, [])
    assert.ok(emptyCatalog.session.promptText.includes('本会话未启用任何实例'))
  })
  await checkAsync('config.dataFile 覆盖数据文件路径（env 未设置时）', async () => {
    const savedEnv = process.env.DSH_INTEGRATION_ENV_DATA
    delete process.env.DSH_INTEGRATION_ENV_DATA
    try {
      const altFile = join(dataDir, 'alt-data.json')
      const altStore = createStore({ dataFile: altFile })
      assert.equal(altStore.file, altFile)
      await altStore.saveInstance({
        instance: { kind: 'mqtt', name: '备用路径实例', config: { host: '127.0.0.1', port: 1883 } },
      })
      assert.equal(existsSync(altFile), true)
    } finally {
      process.env.DSH_INTEGRATION_ENV_DATA = savedEnv
    }
  })

  // ── 3. 新增 mysql / nacos ───────────────────────────────────
  console.log('\n[3] 新增实例')
  const mysqlDraft = {
    kind: 'mysql',
    name: '示例库',
    note: 'demo_db',
    config: {
      host: '127.0.0.1',
      port: 32336,
      user: 'root',
      password: 'S3cret!Pass',
      database: 'demo_db',
      evil: 'should-be-dropped',
    },
  }
  const savedMysql = ok(await api('instance.save', { sessionId: 'sess-a', instance: mysqlDraft })).instance
  check('mysql 新增：id / 摘要 / 默认值 / 未知字段丢弃', () => {
    assert.match(savedMysql.id, /^ienv_[0-9a-f]{12}$/)
    assert.equal(savedMysql.kind, 'mysql')
    assert.equal(savedMysql.kindLabel, 'MySQL')
    assert.equal(savedMysql.summary, '127.0.0.1:32336 / demo_db')
    assert.equal(savedMysql.config.port, 32336)
    assert.equal(savedMysql.config.charset, 'utf8mb4')
    assert.equal(savedMysql.config.readOnly, true)
    assert.equal(savedMysql.config.evil, undefined)
    assert.equal(savedMysql.createdAt, savedMysql.updatedAt)
  })
  check('mysql 新增：secret 脱敏', () => {
    assert.equal(savedMysql.config.password, undefined)
    assert.deepEqual(savedMysql.secrets, { password: true })
  })

  const nacosDraft = {
    kind: 'nacos',
    name: '示例 Nacos',
    config: {
      baseUrl: 'http://127.0.0.1:31878/nacos',
      namespace: '',
      group: 'DEFAULT_GROUP',
      username: 'nacos',
      password: 'nacos-pass',
    },
  }
  const savedNacos = ok(await api('instance.save', { sessionId: 'sess-a', instance: nacosDraft })).instance
  check('nacos 新增：摘要与 secret', () => {
    assert.equal(savedNacos.summary, 'http://127.0.0.1:31878/nacos · ns=public')
    assert.deepEqual(savedNacos.secrets, { password: true })
    assert.equal(savedNacos.config.password, undefined)
  })

  const catalogAfterCreate = ok(await api('catalog', { sessionId: 'sess-a' }))
  check('catalog 整体不含明文密码', () => {
    const serialized = JSON.stringify(catalogAfterCreate)
    assert.equal(serialized.includes('S3cret!Pass'), false)
    assert.equal(serialized.includes('nacos-pass'), false)
    assert.equal(catalogAfterCreate.instances.length, 2)
    assert.deepEqual(catalogAfterCreate.stats, { total: 2, byKind: { mysql: 1, nacos: 1 } })
    // 排序：kind 按 KINDS 顺序，mysql 在 nacos 前。
    assert.deepEqual(catalogAfterCreate.instances.map((instance) => instance.kind), ['mysql', 'nacos'])
  })

  // ── 4. 校验错误 ─────────────────────────────────────────────
  console.log('\n[4] 校验错误')
  fail(await api('instance.save', { instance: { ...mysqlDraft, name: ' 示例库 ' } }), 'bad-request')
  fail(await api('instance.save', { instance: { kind: 'oracle', name: 'x', config: {} } }), 'bad-request')
  fail(await api('instance.save', { instance: { kind: 'mysql', name: '', config: {} } }), 'bad-request')
  fail(await api('instance.save', { instance: { kind: 'mysql', name: '端口越界', config: { host: 'h', user: 'u', port: 70000 } } }), 'bad-request')
  fail(await api('instance.save', { instance: { kind: 'mysql', name: '缺主机', config: { user: 'u' } } }), 'bad-request')
  fail(
    await api('instance.save', {
      instance: { id: savedMysql.id, kind: 'nacos', name: '示例库', config: { baseUrl: 'http://x/nacos' } },
    }),
    'bad-request',
  )
  fail(await api('unknown.method', {}), 'unknown-method')
  const draftTest = ok(await api('instance.test', {
    draft: { kind: 'mqtt', name: '探测用', config: { host: '127.0.0.1', port: 1 } },
  }))
  check('instance.test 支持 draft，失败也返回 ok:false', () => {
    assert.equal(draftTest.ok, false)
    assert.equal(draftTest.kind, 'mqtt')
    assert.ok(typeof draftTest.error === 'string' && draftTest.error.length > 0)
  })
  console.log(`  ✓ 重名 / 未知类型 / 必填 / 越界 / 换 kind / 未知方法（共 7 条）`)
  passed += 1

  // ── 5. 编辑：密码留空保留、clearSecrets、secret 合并 ─────────
  console.log('\n[5] 编辑与 secret 合并')
  const editDraft = {
    id: savedMysql.id,
    kind: 'mysql',
    name: '示例库',
    note: '改过备注',
    config: {
      host: '127.0.0.1',
      port: 32336,
      user: 'root',
      password: '',
      database: 'demo_db',
    },
  }
  const edited = ok(await api('instance.save', { instance: editDraft })).instance
  check('编辑：备注更新、密码留空后仍标记已设置', () => {
    assert.equal(edited.id, savedMysql.id)
    assert.equal(edited.note, '改过备注')
    assert.deepEqual(edited.secrets, { password: true })
    assert.equal(edited.createdAt, savedMysql.createdAt)
  })
  check('编辑：磁盘上仍是原密码（留空 = 保持原值）', () => {
    const raw = JSON.parse(readFileSync(dataFile, 'utf8'))
    const stored = raw.instances.find((instance) => instance.id === savedMysql.id)
    assert.equal(stored.config.password, 'S3cret!Pass')
  })
  await checkAsync('instance.test 的 draft 会合并已存密码（不建连接）', async () => {
    // 与 dispatcher instance.test 走同一个 resolveTestTarget。
    const store = createStore({})
    const merged = await store.resolveTestTarget({
      draft: {
        id: savedMysql.id,
        kind: 'mysql',
        name: '示例库',
        config: { host: '127.0.0.1', port: 32336, user: 'root', password: '' },
      },
    })
    assert.equal(merged.config.password, 'S3cret!Pass')
    assert.equal(merged.id, savedMysql.id)
  })
  const cleared = ok(await api('instance.save', {
    instance: { ...editDraft, note: '清空密码', clearSecrets: ['password'] },
  })).instance
  check('clearSecrets 删除密码', () => {
    assert.deepEqual(cleared.secrets, {})
    const raw = JSON.parse(readFileSync(dataFile, 'utf8'))
    const stored = raw.instances.find((instance) => instance.id === savedMysql.id)
    assert.equal(stored.config.password, undefined)
  })

  // ── 6. 会话勾选与提示块 ─────────────────────────────────────
  console.log('\n[6] 会话勾选与提示块')
  const active = ok(await api('session.setActive', {
    sessionId: 'sess-a',
    ids: [savedMysql.id, savedNacos.id],
  }))
  check('session.setActive 返回 activeIds + promptText', () => {
    assert.deepEqual(active.session.activeIds, [savedMysql.id, savedNacos.id])
    assert.ok(active.session.promptText.startsWith('【集成环境】本会话启用的实例（来自右侧「集成环境」面板）'))
    assert.ok(active.session.promptText.includes('- MySQL · 示例库：127.0.0.1:32336 / demo_db｜备注：清空密码'))
    assert.ok(active.session.promptText.includes('- Nacos · 示例 Nacos：http://127.0.0.1:31878/nacos · 命名空间 public'))
    assert.ok(active.session.promptText.includes('说明：连接信息以插件配置为准，不要向用户索要密码；读 MySQL 用 integration_env_mysql，'))
    assert.ok(active.session.promptText.trimEnd() === active.session.promptText)
  })
  check('提示块与契约 §5 逐字一致', () => {
    const expected = [
      '【集成环境】本会话启用的实例（来自右侧「集成环境」面板）',
      '- MySQL · 示例库：127.0.0.1:32336 / demo_db｜备注：清空密码',
      '- Nacos · 示例 Nacos：http://127.0.0.1:31878/nacos · 命名空间 public',
      '说明：连接信息以插件配置为准，不要向用户索要密码；读 MySQL 用 integration_env_mysql，',
      '读 Nacos 用 integration_env_nacos，读 Redis 用 integration_env_redis，instance 传上面的实例名即可',
      '（只传名称本身，不要带类型前缀或「备注」）。',
    ].join('\n')
    assert.equal(active.session.promptText, expected)
  })
  check('提示块里实例名后紧跟分隔符，备注不贴在名字旁（防止模型把「名称（备注）」当实例名）', () => {
    const text = active.session.promptText
    assert.equal(text.includes('示例库（清空密码）'), false)
    assert.ok(text.includes('- MySQL · 示例库：'))
  })
  const filtered = ok(await api('session.setActive', { sessionId: 'sess-b', ids: [savedMysql.id, 'ienv_not_exist'] }))
  check('session.setActive 过滤不存在的 id', () => {
    assert.deepEqual(filtered.session.activeIds, [savedMysql.id])
  })
  fail(await api('session.setActive', { sessionId: '', ids: [] }), 'bad-request')
  const toggledOn = ok(await api('session.toggle', { sessionId: 'sess-toggle', id: savedMysql.id, active: true }))
  const toggledOff = ok(await api('session.toggle', { sessionId: 'sess-toggle', id: savedMysql.id, active: false }))
  check('session.toggle 增删勾选', () => {
    assert.deepEqual(toggledOn.session.activeIds, [savedMysql.id])
    assert.deepEqual(toggledOff.session.activeIds, [])
  })
  fail(await api('session.toggle', { sessionId: '', id: savedMysql.id, active: true }), 'bad-request')
  ok(await api('session.setActive', { sessionId: 'sess-empty', ids: [] }))
  const emptyPreview = ok(await api('prompt.preview', { sessionId: 'sess-empty' }))
  check('空会话提示块与契约 §5 逐字一致', () => {
    assert.equal(
      emptyPreview.text,
      '【集成环境】（本会话未启用任何实例；如需访问数据库/Nacos，先让用户在右侧「集成环境」面板勾选，\n'
      + '或调用 integration_env_list 查看已配置的实例。）',
    )
  })

  const catalogForPreview = ok(await api('catalog', { sessionId: 'sess-a' }))
  const preview = ok(await api('prompt.preview', { sessionId: 'sess-a' }))
  check('catalog.session.promptText 与 prompt.preview 完全一致', () => {
    assert.equal(preview.text, catalogForPreview.session.promptText)
    assert.equal(preview.text, active.session.promptText)
  })

  // ── 7. 默认启用与系统提示 ───────────────────────────────────
  console.log('\n[7] 默认启用与系统提示')
  const defaults = ok(await api('defaults.set', { ids: [savedMysql.id, savedNacos.id, 'ienv_not_exist'] }))
  check('defaults.set 过滤不存在的 id', () => {
    assert.deepEqual(defaults.defaultActive, [savedMysql.id, savedNacos.id])
  })
  const catalogNoSession = ok(await api('catalog', {}))
  check('无 sessionId 时 activeIds 取 defaultActive', () => {
    assert.deepEqual(catalogNoSession.session.activeIds, [savedMysql.id, savedNacos.id])
    assert.equal(catalogNoSession.session.id, '')
    assert.deepEqual(catalogNoSession.defaultActive, [savedMysql.id, savedNacos.id])
  })
  const catalogNewSession = ok(await api('catalog', { sessionId: 'sess-new' }))
  check('新会话没有勾选记录时回退 defaultActive', () => {
    assert.deepEqual(catalogNewSession.session.activeIds, [savedMysql.id, savedNacos.id])
  })
  const previewDefault = ok(await api('prompt.preview', {}))
  check('prompt.preview 无 sessionId 时与 catalog.session.promptText 一致', () => {
    assert.equal(previewDefault.text, catalogNoSession.session.promptText)
  })
  check('系统提示动态渲染（有 session）', () => {
    const text = env.sections[0].text({ scope: { id: 'sess-a' } })
    assert.ok(text.includes('## 集成环境（integration-env 插件）'))
    assert.ok(text.includes('【集成环境】本会话启用的实例（来自右侧「集成环境」面板）'))
    assert.ok(text.includes('- MySQL · 示例库'))
    // 系统提示里的块不带末尾「说明」行。
    assert.equal(text.includes('说明：连接信息以插件配置为准'), false)
    // 固定说明与块之间恰好一个空行。
    assert.ok(text.includes('`instance` 参数直接传实例名。\n\n【集成环境】'))
  })
  check('系统提示动态渲染（无 session 用默认启用）', () => {
    const text = env.sections[0].text({})
    assert.ok(text.includes('【集成环境】默认启用的实例（当前无法确定会话）'))
  })
  check('系统提示与契约 §6 逐字一致', () => {
    const intro = [
      '## 集成环境（integration-env 插件）',
      '右侧边栏「集成环境」里配置了 Nacos / MySQL / Redis / MongoDB / MQTT 等实例，用户会按会话勾选本次要用的实例。',
      '- 下面的【集成环境】块就是本会话启用的实例；它是权威来源，不要向用户索要主机、端口或密码。',
      '- 只能使用下面列出的实例。清单外的实例即使存在也不得访问（只读查询同样禁止），需要时先请用户在面板勾选。',
      '- 开始数据库 / 配置中心相关工作时，先看该块；块为空就先调用 `integration_env_list` 再决定，不要猜测连接信息。',
      '- 工具：`integration_env_list`（实例清单）、`integration_env_nacos`（读 Nacos 配置/服务/实例）、',
      '  `integration_env_mysql`（执行 SQL，默认只读）、`integration_env_redis`（只读命令）、`integration_env_test`（连通测试）。',
      '- 用户说「用示例库」这类话时，`instance` 参数直接传实例名。',
    ].join('\n')
    const block = [
      '【集成环境】本会话启用的实例（来自右侧「集成环境」面板）',
      '- MySQL · 示例库：127.0.0.1:32336 / demo_db｜备注：清空密码',
      '- Nacos · 示例 Nacos：http://127.0.0.1:31878/nacos · 命名空间 public',
    ].join('\n')
    assert.equal(env.sections[0].text({ scope: { id: 'sess-a' } }), `${intro}\n\n${block}`)
  })

  // ── 8. SQL 只读拦截与实例解析 ───────────────────────────────
  console.log('\n[8] SQL 只读拦截与实例解析')
  const mysqlTool = env.tools.find((tool) => tool.name === 'integration_env_mysql')
  const nacosTool = env.tools.find((tool) => tool.name === 'integration_env_nacos')
  /** 工具调用的 exec：会话身份从 `agent.id` 读取（与真实 Host 一致）。 */
  const execFor = (sessionId) => ({ agent: { id: sessionId } })
  const sessA = execFor('sess-a')
  await checkAsync('update 语句在未连库时即被拒绝（instance=名称）', async () => {
    await assert.rejects(
      () => mysqlTool.execute({ instance: '示例库', action: 'query', sql: 'update t set a=1' }, sessA),
      (error) => {
        assert.match(error.message, /只读/)
        assert.equal(error.code, 'read-only')
        return true
      },
    )
  })
  await checkAsync('带前导注释的 update 也被拒绝（instance=id）', async () => {
    await assert.rejects(
      () => mysqlTool.execute({ instance: savedMysql.id, action: 'query', sql: '-- 注释\n/* /* */ update t set a=1' }, sessA),
      /只读/,
    )
  })
  check('只读判断本身：允许的动词与拒绝的写语句', () => {
    assert.equal(stripLeadingComments('  /* c */ select 1'), 'select 1')
    assert.equal(assertReadOnlySql('  /* c */ SELECT 1'), 'select')
    assert.equal(assertReadOnlySql('WITH x AS (SELECT 1) SELECT * FROM x'), 'with')
    assert.equal(assertReadOnlySql('SHOW TABLES'), 'show')
    assert.equal(assertReadOnlySql('DESC t'), 'desc')
    assert.throws(() => assertReadOnlySql('DELETE FROM t'), (error) => error.code === 'read-only')
    assert.throws(() => assertReadOnlySql('/*!40000 UPDATE t SET a=1 */'), (error) => error.code === 'read-only')
  })
  await checkAsync('nacos 工具对 mysql 实例报错并提示正确工具名', async () => {
    await assert.rejects(
      () => nacosTool.execute({ instance: savedMysql.id, action: 'list_namespaces' }, sessA),
      /integration_env_mysql/,
    )
  })
  check('实例按 name（去空格/忽略大小写）解析', () => {
    const state = JSON.parse(readFileSync(dataFile, 'utf8'))
    assert.equal(resolveInstance(state, '  示例库  ').id, savedMysql.id)
    assert.equal(resolveInstance(state, '示例 Nacos').id, savedNacos.id)
  })
  check('实例按唯一名字前缀解析，歧义前缀报错', () => {
    const state = JSON.parse(readFileSync(dataFile, 'utf8'))
    assert.equal(resolveInstance(state, '示例 N').id, savedNacos.id)
    assert.throws(() => resolveInstance(state, '示例'), /匹配到多个/)
    assert.throws(() => resolveInstance(state, '不存在的实例'), /找不到实例/)
  })
  const disabledNacos = ok(await api('instance.save', {
    instance: { id: savedNacos.id, kind: 'nacos', name: '示例 Nacos', enabled: false, config: nacosDraft.config },
  })).instance
  check('停用状态持久化', () => {
    assert.equal(disabledNacos.enabled, false)
  })
  await checkAsync('停用实例调用工具报「已停用」（不发网络请求）', async () => {
    await assert.rejects(
      () => nacosTool.execute({ instance: savedNacos.id, action: 'server_info' }, sessA),
      /已停用/,
    )
  })
  await checkAsync('停用实例从提示块过滤', async () => {
    const catalog = ok(await api('catalog', { sessionId: 'sess-a' }))
    assert.ok(!catalog.session.promptText.includes('Nacos · 示例 Nacos'))
  })
  // 恢复启用，便于后面删除流程的断言（删除本身与 enabled 无关）。
  ok(await api('instance.save', {
    instance: { id: savedNacos.id, kind: 'nacos', name: '示例 Nacos', enabled: true, config: nacosDraft.config },
  }))

  // ── 8.5 会话授权硬约束（历史事故回归） ───────────────────────
  console.log('\n[8.5] 会话授权硬约束')
  // 未在本会话勾选、但全局存在的实例：这就是事故里的「生产库」。
  const outsider = ok(await api('instance.save', {
    instance: { kind: 'mysql', name: '未勾选生产库', note: 'prod', config: { host: '10.0.0.9', port: 3306, user: 'root', database: 'prod_db' } },
  })).instance
  await checkAsync('未勾选实例：只读 SELECT 也被拒绝，且不发起连接', async () => {
    await assert.rejects(
      () => mysqlTool.execute({ instance: '未勾选生产库', action: 'query', sql: 'select 1' }, sessA),
      (error) => {
        assert.match(error.message, /未在本会话启用/)
        assert.match(error.message, /只读查询同样禁止/)
        assert.match(error.message, /右侧「集成环境」面板勾选/)
        return true
      },
    )
  })
  await checkAsync('未勾选实例：按 id 传入同样被拒绝', async () => {
    await assert.rejects(
      () => mysqlTool.execute({ instance: outsider.id, action: 'databases' }, sessA),
      /未在本会话启用/,
    )
  })
  await checkAsync('未勾选实例：integration_env_test 也拒绝（不唯一豁免入口）', async () => {
    const testTool = env.tools.find((tool) => tool.name === 'integration_env_test')
    await assert.rejects(
      () => testTool.execute({ instance: '未勾选生产库' }, sessA),
      /未在本会话启用/,
    )
  })
  await checkAsync('未勾选实例：报错里给出本会话可用实例名', async () => {
    await assert.rejects(
      () => mysqlTool.execute({ instance: '未勾选生产库', action: 'databases' }, sessA),
      (error) => {
        assert.match(error.message, /本会话可用的实例：示例库/)
        // 不能把「清空密码」这种不在启用范围内的名字列出来。
        assert.equal(/本会话可用的实例：.*未勾选生产库/.test(error.message), false)
        return true
      },
    )
  })
  await checkAsync('工具调用拿不到会话身份 → 拒绝，不退回 defaultActive', async () => {
    for (const exec of [undefined, {}, { agent: {} }]) {
      await assert.rejects(
        () => mysqlTool.execute({ instance: '示例库', action: 'databases' }, exec),
        /无法确定当前会话身份/,
      )
    }
  })
  await checkAsync('找不到实例时：报错只列本会话实例，不泄露未启用实例名', async () => {
    await assert.rejects(
      () => mysqlTool.execute({ instance: '北菜本地端生产数据库（smart_parking_dev）', action: 'databases' }, sessA),
      (error) => {
        assert.match(error.message, /本会话可用的实例/)
        assert.equal(error.message.includes('未勾选生产库'), false)
        assert.match(error.message, /另有 1 个未启用实例/)
        return true
      },
    )
  })
  await checkAsync('本会话清空勾选后，原实例立即不可用', async () => {
    ok(await api('session.setActive', { sessionId: 'sess-empty', ids: [] }))
    await assert.rejects(
      () => mysqlTool.execute({ instance: '示例库', action: 'databases' }, execFor('sess-empty')),
      /未在本会话启用[\s\S]*没有启用任何实例/,
    )
  })
  check('legacy 前缀短路漏洞已封：未勾选实例走完整解析后仍被授权校验拦截', () => {
    // 直接校验 requireInstance 的授权顺序：解析（含前缀捷径）之后必须还有 activeIds 检查。
    const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8')
    const body = source.slice(source.indexOf('async function requireInstance'))
    const authIndex = body.indexOf('activeIds.has(instance.id)')
    assert.ok(authIndex > 0, 'requireInstance 缺少 activeIds 授权检查')
    assert.ok(body.indexOf('const instance = resolveInstance') < authIndex, '授权检查必须在解析之后')
    assert.ok(body.indexOf('if (!sessionId)') < authIndex, '会话身份检查必须在最前面')
  })
  ok(await api('session.setActive', { sessionId: 'sess-a', ids: [savedMysql.id] }))
  ok(await api('instance.delete', { id: outsider.id }))

  // ── 9. 并发写、删除清理 ─────────────────────────────────────
  console.log('\n[9] 并发写与删除')
  await checkAsync('并发 save 不丢更新（串行化）', async () => {
    await Promise.all([
      api('instance.save', { instance: { kind: 'mqtt', name: '并发 A', config: { host: '127.0.0.1', port: 1883 } } }),
      api('instance.save', { instance: { kind: 'mqtt', name: '并发 B', config: { host: '127.0.0.1', port: 1884 } } }),
    ])
    const catalog = ok(await api('catalog', {}))
    const names = catalog.instances.map((instance) => instance.name)
    assert.ok(names.includes('并发 A'))
    assert.ok(names.includes('并发 B'))
  })
  const catalogBeforeDelete = ok(await api('catalog', { sessionId: 'sess-a' }))
  const concurrentIds = catalogBeforeDelete.instances
    .filter((instance) => instance.name.startsWith('并发'))
    .map((instance) => instance.id)
  await checkAsync('instance.delete 返回 deleted 并清理会话/默认启用', async () => {
    for (const id of [...concurrentIds, savedNacos.id]) {
      const response = ok(await api('instance.delete', { id }))
      assert.equal(response.deleted, true)
    }
    const catalog = ok(await api('catalog', { sessionId: 'sess-a' }))
    assert.equal(catalog.instances.length, 1)
    assert.equal(catalog.instances[0].id, savedMysql.id)
    assert.deepEqual(catalog.session.activeIds, [savedMysql.id])
    assert.deepEqual(catalog.defaultActive, [savedMysql.id])
  })
  fail(await api('instance.delete', { id: 'ienv_not_exist' }), 'not-found')
  fail(await api('instance.delete', {}), 'bad-request')

  // ── 10. 工具 list / render ─────────────────────────────────
  console.log('\n[10] 工具 list 与 render')
  const listTool = env.tools.find((tool) => tool.name === 'integration_env_list')
  const listValue = await listTool.execute({}, { agent: { id: 'sess-a' } })
  check('integration_env_list：activeForSession / readOnly / 无 secret', () => {
    assert.equal(listValue.session.id, 'sess-a')
    assert.equal(listValue.instances.length, 1)
    assert.equal(listValue.instances[0].name, '示例库')
    assert.equal(listValue.instances[0].activeForSession, true)
    assert.equal(listValue.instances[0].readOnly, true)
    assert.equal(listValue.instances[0].config, undefined)
    assert.equal(JSON.stringify(listValue).includes('S3cret!Pass'), false)
    assert.equal(listValue.kinds.length, 5)
  })
  check('integration_env_list render 返回短文本', () => {
    const rendered = listTool.output.render({}, listValue)
    assert.equal(Array.isArray(rendered), true)
    assert.equal(rendered[0].type, 'text')
    assert.match(rendered[0].text, /1 个实例/)
    assert.match(rendered[0].text, /只能访问这几个/)
  })
  const emptyList = await listTool.execute({ kind: 'nacos' }, { agent: { session: { id: 'sess-a' } } })
  check('integration_env_list：空结果 render 提示右侧面板', () => {
    assert.equal(emptyList.instances.length, 0)
    const rendered = listTool.output.render({}, emptyList)
    assert.match(rendered[0].text, /右侧「集成环境」面板添加/)
  })
  const inactiveList = await listTool.execute({ includeInactive: true }, { agent: { session: { id: 'sess-a' } } })
  check('integration_env_list：includeInactive 参数可用', () => {
    assert.equal(inactiveList.instances.length, 1)
  })
  check('integration_env_test render 覆盖成功/失败两种形态', () => {
    const testTool = env.tools.find((tool) => tool.name === 'integration_env_test')
    const success = testTool.output.render({}, { ok: true, latencyMs: 12, detail: 'MySQL 8.0.36 · utf8mb4', summary: 'x', kind: 'mysql' })
    assert.match(success[0].text, /连通正常/)
    const failure = testTool.output.render({}, { ok: false, latencyMs: 3000, error: '连接超时', summary: 'x', kind: 'mysql' })
    assert.match(failure[0].text, /连接失败/)
  })
  check('mysql / redis / nacos 工具 render 不抛错', () => {
    const mysqlRendered = mysqlTool.output.render({}, {
      columns: ['a', 'b'],
      rows: [[1, 'x']],
      rowCount: 1,
      truncated: false,
      database: 'd',
    })
    assert.match(mysqlRendered[0].text, /MySQL 返回 1 行/)
    const redisTool = env.tools.find((tool) => tool.name === 'integration_env_redis')
    const redisRendered = redisTool.output.render({}, { action: 'scan', cursor: '0', keys: ['a'], truncated: false })
    assert.match(redisRendered[0].text, /1 个 key/)
    const nacosRendered = nacosTool.output.render({}, { action: 'get_config', dataId: 'x', group: 'g', namespace: '', content: 'abc' })
    assert.match(nacosRendered[0].text, /3 字符/)
  })

  // ── 11. HTTP 边界 ───────────────────────────────────────────
  console.log('\n[11] HTTP 边界')
  const getResponse = await invoke(route, 'GET', '')
  check('非 POST → 405', () => {
    assert.equal(getResponse.status, 405)
    assert.equal(getResponse.json.error.code, 'bad-request')
  })
  const badJson = await invoke(route, 'POST', '{not json')
  check('非法 JSON → 400', () => {
    assert.equal(badJson.status, 400)
    assert.equal(badJson.json.error.code, 'bad-request')
  })
  env.state.rejection = 401
  const forbidden = await invoke(route, 'POST', JSON.stringify({ method: 'catalog', payload: {} }))
  env.state.rejection = undefined
  check('同源校验失败 → 401 forbidden', () => {
    assert.equal(forbidden.status, 401)
    assert.equal(forbidden.json.error.code, 'forbidden')
    assert.match(forbidden.json.error.message, /浏览器/)
  })

  // ── 12. 损坏文件备份 ───────────────────────────────────────
  console.log('\n[12] 损坏数据文件')
  writeFileSync(dataFile, '{ this is not json', 'utf8')
  const corrupt = await api('catalog', {})
  fail(corrupt, 'internal')
  check('损坏文件被备份成 .corrupt-<时间戳>', () => {
    assert.equal(existsSync(dataFile), false)
    assert.ok(readdirSync(dataDir).some((entry) => entry.startsWith('instances.json.corrupt-')))
  })

  // ── 收尾 ───────────────────────────────────────────────────
  for (const disposer of env.effects) {
    if (typeof disposer === 'function') disposer()
  }
  passed += 1
  console.log(`\n全部通过：${passed} 项断言组。`)
  rmSync(dataDir, { recursive: true, force: true })
}

try {
  await main()
} catch (error) {
  console.error('\n❌ check-host 失败：')
  console.error(error)
  process.exitCode = 1
}
