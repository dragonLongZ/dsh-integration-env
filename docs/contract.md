# 集成环境插件（@zxlll/dsh-integration-env）实现契约 v1

这是 Host 半与 Client 半唯一的共享契约。两边都必须严格按本文件实现，不得各自发明字段。
所有讨论中的"实例"= 一条连接配置（一个 MySQL 库 / 一个 Nacos 集群 / 一个 Redis ……）。

## 0. 硬性约束

- **零外部依赖**：只能 `import` `node:` 内置模块。不允许 `import '@deepseek-ai/...'`，也不允许
  `require('@deepseek-ai/dsh-client-ui-primitives')`。DSH 的包从 profile 解析不到。
- ESM（`"type": "module"`），Node 24。
- 不写 profile 的 `package.json` / `cordis.patch.yml`。插件自己的数据写到数据文件（见 §2）。
- Host 半面向中文用户，错误信息给中文 + 明确的下一步动作。
- Client 半不得依赖任何 Host 文件；它只能通过 HTTP 接口通信。

## 1. 文件与归属（写作用域，勿越界）

| 文件 | 归属 | 说明 |
|---|---|---|
| `package.json` `cordis.patch.yml` `locale/*` `icon.svg` `README.md` | Lead | 不要动 |
| `index.js` `lib/*.js` | Host 队友 | Host 半 |
| `client.js` | Client 队友 | Client 半 |

## 2. 数据文件（Host 独占）

路径解析顺序：`config.dataFile`（bundle 行 config）→ `$DSH_HOME/plugin-data/integration-env/instances.json`
→ `~/.dsh/plugin-data/integration-env/instances.json`。
首次写入自动建目录，写完 `chmod 600`。原子写：写 `*.tmp` 再 `rename`。
所有写入串行化（一个 promise 链），避免并发丢更新。读失败（不存在）返回空状态，不要抛错；
JSON 损坏时抛可读错误并把坏文件备份成 `.corrupt-<时间戳>`。

```json
{
  "version": 1,
  "instances": [ Instance ],
  "defaultActive": ["<instanceId>"],
  "sessions": { "<sessionId>": ["<instanceId>"] }
}
```

`Instance`（存储态，可含明文 secret）：

```json
{
  "id": "ienv_1a2b3c4d",
  "kind": "mysql",
  "name": "示例库",
  "note": "demo_db",
  "enabled": true,
  "config": { "host": "127.0.0.1", "port": 32336, "user": "root", "password": "***", "database": "demo_db" },
  "createdAt": "2026-11-14T05:00:00.000Z",
  "updatedAt": "2026-11-14T05:00:00.000Z"
}
```

- `id` 生成：`'ienv_' + crypto.randomUUID().replace(/-/g,'').slice(0,12)`。
- `name` 全局唯一（忽略大小写）；重名返回 `bad-request`，提示改个名字。
- `sessions` 里只保留仍然存在的 id；删除实例时全表清理。`sessions` 超过 500 个会话时删最旧的
  （没有 `updatedAt` 就按插入顺序删头部）。

**Secret 规则（必须严格遵守）**

- 一个字段在 kind 描述里 `"type": "secret"` 时，它就是 secret。
- 对外（HTTP `catalog` / 工具结果）**永远不返回 secret 明文**。返回时把该字段从 `config` 中删掉，
  并在实例对象上加 `"secrets": { "password": true }` 表示已设置。
- 写入：payload 里该字段是**非空字符串** → 替换；是 `""` / `undefined` → 保留原值；
  payload 带 `"clearSecrets": ["password"]` → 删除该 secret。

## 3. Kind 注册表（Host 提供，Client 只渲染）

Host 通过 `lib/kinds.js` 导出 `KINDS`，并在 `catalog.kinds` 里整体下发给 Client。
Client **不硬编码字段**，一律按描述符动态渲染。将来加 Redis2/MongoDB/MQTT 只需要改 Host。

字段描述符：

```ts
interface Field {
  key: string
  label: string            // 中文
  type: 'text' | 'secret' | 'number' | 'select' | 'boolean'
  required?: boolean
  default?: string | number | boolean
  placeholder?: string
  help?: string            // 一行说明
  options?: { value: string; label: string }[]   // 仅 select
  min?: number             // 仅 number
  max?: number
}
interface Kind {
  id: string
  label: string            // 'MySQL'
  description: string      // 一句话说明这个 kind 能干什么
  connectable: boolean     // 是否支持真实连通 + 数据查询
  fields: Field[]
  // 不建议在这里下发函数；summary 由 Host 算好后放进 publicInstance.summary
}
```

v1 五个 kind（字段必须完全一致）：

- **mysql** `label='MySQL'` `connectable=true`
  `host`(text,必填) `port`(number,默认 3306,1..65535) `user`(text,必填) `password`(secret)
  `database`(text) `charset`(select: utf8mb4/utf8/utf8mb4_general_ci…) 默认 `utf8mb4`
  `readOnly`(boolean, 默认 true, help='只允许 SELECT/SHOW/DESC/EXPLAIN；关闭后才能执行写操作')
- **nacos** `label='Nacos'` `connectable=true`
  `baseUrl`(text,必填, placeholder='http://127.0.0.1:31878/nacos', help='要带上下文路径 /nacos')
  `namespace`(text, 默认 '', help='命名空间 ID，public 留空') `group`(text, 默认 'DEFAULT_GROUP')
  `username`(text) `password`(secret)
- **redis** `label='Redis'` `connectable=true`
  `host`(text,必填) `port`(number,默认 6379) `username`(text) `password`(secret)
  `database`(number,默认 0,0..15) `tls`(boolean,默认 false)
  `readOnly`(boolean,默认 true, help='只允许读命令；关闭后才能 SET/DEL 等')
- **mongodb** `label='MongoDB'` `connectable=false`（v1 只做配置与端口连通测试）
  `uri`(text,必填, placeholder='mongodb://user:pass@host:27017/db')
- **mqtt** `label='MQTT'` `connectable=false`
  `host`(text,必填) `port`(number,默认 1883) `username`(text) `password`(secret)
  `clientId`(text, 默认 'dsh-integration-env') `tls`(boolean, 默认 false)

`summary` 每个实例一行短摘要（Host 算）：
`mysql → '127.0.0.1:32336 / demo_db'`、`nacos → 'http://.../nacos · ns=public'`、
`redis → '127.0.0.1:6379 / db0'`、`mongodb → uri 去掉密码后的部分`、`mqtt → 'host:port'`。

## 4. HTTP 接口

`POST /integration-env/api`，请求体 `{ method: string, payload: object }`。

- 先做同源校验：`ctx.connection.requestRejection({ headers: req.headers })`，非 `undefined` 时
  返回该状态码 + `{ ok:false, error:{ code:'forbidden', message } }`。
- 非 POST → 405。请求体非法 JSON → 400。
- 成功：`200 { ok: true, value }`；业务失败：`200 { ok:false, error:{ code, message } }`。
- 错误码：`bad-request` `not-found` `kind-unsupported` `connection-failed` `read-only`
  `unknown-method` `internal`。

### 4.1 `catalog`

payload：`{ sessionId?: string }`

```json
{
  "generatedAt": "…",
  "storage": { "file": "C:\\Users\\…\\instances.json", "writable": true, "error": null },
  "kinds": [ Kind ],
  "instances": [ PublicInstance ],
  "defaultActive": ["ienv_…"],
  "session": { "id": "sess-…", "activeIds": ["ienv_…"], "promptText": "【集成环境】…" },
  "stats": { "total": 3, "byKind": { "mysql": 2, "nacos": 1 } }
}
```

`PublicInstance`：

```json
{
  "id": "ienv_…", "kind": "mysql", "kindLabel": "MySQL", "name": "示例库", "note": "…",
  "enabled": true, "summary": "127.0.0.1:32336 / demo_db",
  "config": { "host": "…", "port": 32336, "user": "root" },
  "secrets": { "password": true },
  "activeForSession": true, "isDefault": false,
  "createdAt": "…", "updatedAt": "…"
}
```

`session.id` 缺失时用 `""`；`session.activeIds` 在 payload 没给 sessionId 时取 `defaultActive`。
`session.promptText` 见 §5。`instances` 排序：kind 按 KINDS 顺序，kind 内按 `name` 本地化排序。

### 4.2 `instance.save`

payload：`{ sessionId?, instance: InstanceDraft }`，`InstanceDraft` =
`{ id?, kind, name, note?, enabled?, config: object, clearSecrets?: string[] }`

- 无 `id` → 新增；有 `id` → 整体替换（`kind` 不允许改，改了报 `bad-request`）。
- 校验：`kind` 必须在 KINDS；必填字段非空（`password` 除外；`secret` 只在新增时必填，
  编辑时留空表示保留）；`number` 字段转 number 并检查 min/max；`boolean` 转 boolean；
  未知字段丢弃。
- 返回 `{ instance: PublicInstance }`。

### 4.3 `instance.delete`

payload `{ id }` → `{ deleted: true }`。同时从 `defaultActive` 和所有 `sessions` 里清除。

### 4.4 `instance.test`

payload `{ id }`（已存实例）或 `{ draft: InstanceDraft }`（未保存时试连，编辑态用）。

```json
{ "ok": true, "latencyMs": 42, "detail": "MySQL 8.0.36 · utf8mb4", "kind": "mysql", "summary": "…" }
```

失败也是 `ok:false` 不是异常：`{ "ok": false, "latencyMs": 3000, "error": "连接超时（3000ms）：…" }`。
超时 5s。

### 4.5 `session.setActive`

payload `{ sessionId, ids: string[] }` → `{ session: { id, activeIds, promptText } }`。
`sessionId` 为空 → `bad-request`。不存在的 id 静默丢弃。

### 4.6 `session.toggle`

payload `{ sessionId, id, active: boolean }` → 同 `session.setActive` 的返回。

### 4.7 `defaults.set`

payload `{ ids: string[] }` → `{ defaultActive: string[] }`。

### 4.8 `prompt.preview`

payload `{ sessionId }` → `{ text: string }`（§5 的块）。

## 5. 【集成环境】提示块（Host 与 Client 共用的唯一格式）

Host 用 `buildEnvBlock(entries)` 生成；`session.promptText` 和 `prompt.preview` 都返回它。
Client「插入到输入框」插入 `prompt.preview` 的返回值。

有启用实例时（`enabled !== false`）：

```
【集成环境】本会话启用的实例（来自右侧「集成环境」面板）
- MySQL · 示例库：127.0.0.1:32336 / demo_db｜备注：demo_db
- Nacos · 示例 Nacos：http://127.0.0.1:31878/nacos · 命名空间 public
说明：连接信息以插件配置为准，不要向用户索要密码；读 MySQL 用 integration_env_mysql，
读 Nacos 用 integration_env_nacos，读 Redis 用 integration_env_redis，instance 传上面的实例名即可
（只传名称本身，不要带类型前缀或「备注」）。
```

没有启用实例时：

```
【集成环境】（本会话未启用任何实例；如需访问数据库/Nacos，先让用户在右侧「集成环境」面板勾选，
或调用 integration_env_list 查看已配置的实例。）
```

行格式恒为 `- {kindLabel} · {name}：{displaySummary}`，末尾按需追加 `｜备注：{note}`（`note` 为空时整段省略）。
**`note` 绝不能紧贴 `name` 渲染**（如 `名称（备注）`）：模型会把整个括号串当成实例名传给工具。
输出末尾**不加**额外空行，行间用 `\n`。

## 6. 系统提示（Host）

`ctx.systemPrompt.section({ name: 'integration-env', order: 58, text })`，`text` 是函数：

```js
text: (context) => {
  const sessionId = typeof context?.scope?.id === 'string' ? context.scope.id : ''
  return buildSystemSection(sessionId)   // 见下
}
```

`buildSystemSection(sessionId)`：

1. 开头固定说明（下面是全部文案，照抄，`${…}` 处替换）：

```
## 集成环境（integration-env 插件）
右侧边栏「集成环境」里配置了 Nacos / MySQL / Redis / MongoDB / MQTT 等实例，用户会按会话勾选本次要用的实例。
- 下面的【集成环境】块就是本会话启用的实例；它是权威来源，不要向用户索要主机、端口或密码。
- 只能使用下面列出的实例。清单外的实例即使存在也不得访问（只读查询同样禁止），需要时先请用户在面板勾选。
- 开始数据库 / 配置中心相关工作时，先看该块；块为空就先调用 `integration_env_list` 再决定，不要猜测连接信息。
- 工具：`integration_env_list`（实例清单）、`integration_env_nacos`（读 Nacos 配置/服务/实例）、
  `integration_env_mysql`（执行 SQL，默认只读）、`integration_env_redis`（只读命令）、`integration_env_test`（连通测试）。
- 用户说「用示例库」这类话时，`instance` 参数直接传实例名。
```

2. 空行，然后 §5 的块（这里的版本不带末尾"说明"行；说明已经在上面第 1 段里）。
   即：`buildSystemSection` 里的块只保留标题行和 `- ` 行。
3. 本会话没有会话 id（例如无 agent 的装配）时，用 `defaultActive` 的实例，并在块首行改为
   `【集成环境】默认启用的实例（当前无法确定会话）`。

## 7. Agent 工具（Host，`ctx.tools.register`）

`parameters` 必须是**已编译好的标准 JSON Schema**（`{ type:'object', properties, required }`），
不要用 `defineTool` 的 `required: true` DSL。`output.schema` 同样是标准 JSON Schema。
`output.render(args, value)` 返回 `[{ type:'text', text }]`，文本要短（一行摘要 + 关键结果）。

工具名与契约：

### 7.1 `integration_env_list`
description（照抄）：
`列出 DSH 集成环境里配置的实例，以及本会话已启用的实例。开始任何 Nacos / MySQL / Redis / MongoDB / MQTT 相关操作前先调用它。`

parameters：`{ kind?: enum[五个 kind], includeInactive?: boolean }`（都非必填）

返回：

```json
{
  "session": { "id": "…", "activeIds": ["ienv_…"] },
  "instances": [{ "id","kind","kindLabel","name","note","enabled","summary","activeForSession","readOnly" }],
  "kinds": [{ "id","label","connectable" }]
}
```

`activeForSession` 判断：本会话 `sessions[id]` 的列表（没有就用 `defaultActive`）。
`includeInactive=false`（默认）只返回 `enabled !== false` 的实例。
没有任何实例时返回 `instances: []` 且 `render` 文案提示用户去右侧面板添加。

### 7.2 `integration_env_nacos`
description：`读取 Nacos 的配置、服务列表或服务实例。instance 传实例名（数据库叫法同右侧面板显示的名字）。只能对本会话已启用的实例操作，未勾选的实例会被拒绝。`
parameters：
`instance`(string,必填, '实例名或 id')
`action`(enum: `get_config` `list_namespaces` `list_services` `list_instances` `server_info`, 必填)
`dataId` `group` `namespace` `serviceName` `pageNo`(integer) `pageSize`(integer)

实现：`baseUrl` 后缀拼登录接口（username/password 非空时先登录拿 accessToken，缓存到内存，
按 tokenTtl 过期；缓存键含密码，改密码后不会复用旧 token）。登录先试 `/v1/auth/login`，
拿不到 accessToken 再试 `/v1/auth/users/login`（3.x 改了这个路径）。

每个动作都按 **v1 → `/v3/console/*` → `/v3/admin/*`** 依次尝试，谁能用用谁：

| action | v1（2.x / 3.x 兼容模式） | v3 |
|---|---|---|
| `get_config` | `GET /v1/cs/configs?dataId&group&tenant` | `/v3/client/cs/config`、`/v3/admin/cs/config`（`dataId&groupName&namespaceId`） |
| `list_namespaces` | `GET /v1/console/namespaces` | `/v3/console/core/namespace/list`、`/v3/admin/core/namespace/list` |
| `list_services` | `GET /v1/ns/service/list?pageNo&pageSize&namespaceId` | `/v3/console/ns/service/list`、`/v3/admin/ns/service/list` |
| `list_instances` | `GET /v1/ns/catalog/instances?serviceName&groupName&namespaceId` | `/v3/console/ns/instance/list`、`/v3/admin/ns/instance/list` |
| `server_info` | `GET /v1/console/server/state` | `/v3/console/server/state`、`/v3/admin/core/state` |

**为什么要有 `/v3/admin/*`**：Nacos 3.x 把 v1 控制台接口标记为废弃（HTTP 410，响应体建议改用
`/v3/console/*`），但实测 3.0.3 部署上 `/v3/console/*` 一律 404，真正可用的是 `/v3/admin/*`。

**业务码必须校验**：v3 把业务数据包在 `{ code, message, data }` 里，且**业务失败时 HTTP 仍是 200**
（配置不存在 = `code:20004`）。不校验 `code` 就会把错误信封当成配置正文返回（历史 bug）。
成功时取 `data.content`（`/v3/client` 与 `/v3/admin` 都是这个结构）。

失败处理：
- 401 / 403 `authorization failed` / `User not found` → 立即失败（换路径无用）；`authorization failed`
  提示去控制台授或换管理员账号。
- 404「没有这个路由」→ 换下一个候选；404 但带业务码（资源不存在）→ 记为 not-found 继续确认。
- 410 → 记下「接口已废弃」，换下一个候选。
- 全部候选失败 → 优先抛 not-found，其次 410，最后第一个错误，并在末尾列出已尝试的路径。

**分组回退**：实例的 `group` 最常见的填错方式是填成命名空间名，而配置/服务几乎都在 `DEFAULT_GROUP` 下。
因此仅当调用方**没有显式传 `group`** 时，`get_config` / `list_instances` 查不到会回退到 `DEFAULT_GROUP`
重试，成功则返回结果并附 `warning` + `requestedGroup` 说明发生了回退。调用方显式传了 `group` 就**不回退**
（答非所问比报错更糟），直接报 not-found。

超时 8s。HTTP 非 2xx → `connection-failed`（资源不存在为 `not-found`），
message 带状态码、路径和响应体前 500 字符。

### 7.3 `integration_env_mysql`
description：`在指定的 MySQL 实例上执行只读 SQL（默认只读，写语句会被拒绝）。只能对本会话已启用的实例操作，未勾选的实例会被拒绝。`
parameters：
`instance`(string,必填) `action`(enum: `query` `databases` `tables` `describe`, 必填)
`sql`(string, action=query 时必填) `database`(string, 覆盖实例默认库) `limit`(integer, 默认 200, 最大 1000)

- `readOnly !== false` 时，SQL 必须以 `select` / `show` / `desc` / `describe` / `explain` / `with` 开头
  （大小写不敏感，忽略前导注释和空白），否则 `read-only` 错误。
- 结果：`{ "columns": ["a","b"], "rows": [[1,"x"],…], "rowCount": 2, "truncated": false, "database": "…" }`
- 行数超过 limit → 截断并 `truncated: true`。
- `databases` → `show databases`；`tables` → `show tables`；`describe` → `describe \`<table>\``（从 `sql` 或 `table` 取）。

### 7.4 `integration_env_redis`
description：`在指定的 Redis 实例上执行只读命令（INFO / SCAN / GET / TYPE / TTL）。只能对本会话已启用的实例操作，未勾选的实例会被拒绝。`
parameters：`instance`(必填) `action`(enum: `info` `scan` `get` `type` `ttl`, 必填)
`pattern`(string, scan 用，默认 '*') `key`(string, get/type/ttl 必填) `cursor`(string, 默认 '0')
`count`(integer, 默认 100, 最大 1000)

返回 `{ "action": "scan", "cursor": "0", "keys": ["a","b"], "truncated": false }` 等。

### 7.5 `integration_env_test`
description：`测试一个集成环境实例的连通性。只能对本会话已启用的实例操作，未勾选的实例会被拒绝。`
parameters：`instance`(string,必填)
返回同 §4.4。

### 7.6 工具公共行为

**会话授权（硬约束，第一优先级）**

- 每个执行型工具（`nacos` / `mysql` / `redis` / `test`）的 `execute(args, exec)` 必须从
  `exec.agent.id` 取当前会话 id，并交给 `requireInstance(store, needle, expectedKind, sessionId)`
  做授权校验。工具签名漏了 `exec` 就没有会话身份，授权无从谈起。
- 取不到会话 id → 直接报错拒绝，**不得**退回 `defaultActive`。
- 实例不在本会话 `activeIds` 内 → 报错「未在本会话启用，禁止访问」，**只读查询同样禁止**。
  这是面板勾选生效的唯一保证；缺了它，「按会话启用」只是提示词层面的软约束。
- 授权校验顺序：会话身份 → 解析实例 → `activeIds` 检查 → `kind` 匹配 → `enabled` 检查。

**实例解析**

- `instance` 解析：先按 `id` 精确匹配，再按 `name`（忽略大小写、去首尾空格）匹配，
  再按 name 的唯一前缀匹配。找不到 → `Error`（message 列出可用名字），工具失败即可。
- 找不到时的报错**只能列出本会话已启用的实例名**，未启用的以「另有 N 个未启用实例，需让用户在面板勾选」
  带过。回显全量实例名等于把清单外的生产库当成合法选项喂给模型。
- 前缀歧义（`匹配到多个`）的报错同样只列本会话范围内的名字。
- 实例 `enabled === false` → 报错"该实例已停用"。
- `kind` 不匹配（例如对 mysql 实例调 nacos 工具）→ 报错，提示正确工具名。
- 永远不要把 secret 放进工具返回值。
- 所有工具失败都用 `throw new Error('中文说明')`，模型能看到 message。

## 8. 连接器实现要点（Host）

统一签名：`async function run(instance, payload, ctx) → 结果对象`，抛 `Error` 表示失败。

- **mysql**（`lib/mysql.js`）：自己实现 MySQL 线协议，只用 `node:net` + `node:crypto`。
  必须支持：握手 v10、`mysql_native_password`、`caching_sha2_password`
  （fast auth 0x03 → 直接成功；0x04 full auth → 发 0x02 要公钥，用
  `crypto.publicEncrypt({ key: pem, padding: RSA_PKCS1_OAEP_PADDING, oaepHash:'sha1' }, xorPassword)`）。
  不设 `CLIENT_DEPRECATE_EOF`，按 EOF 包解析结果集；`CLIENT_PROTOCOL_41 | CLIENT_SECURE_CONNECTION |
  CLIENT_PLUGIN_AUTH | CLIENT_LONG_PASSWORD`；charset 45(utf8mb4)。
  值一律返回字符串或 `null`（数字可用 Number 转换，超出安全整数保持字符串）。
  每连接用完即关（`socket.destroy()`），不做连接池。
- **nacos**（`lib/nacos.js`）：`fetch` + `AbortSignal.timeout`。
- **redis**（`lib/redis.js`）：RESP2，`node:net`；`AUTH`（username 非空用两参数）、`SELECT`、
  然后执行动作；读一条完整回复即可，然后 `end()`。
- **mongodb / mqtt**：`connectable=false`。`instance.test` 只做 TCP 连通性（`node:net`
  `connect` + 2s 超时），detail 写"端口可达（v1 仅做连通性探测）"。工具调用报
  `kind-unsupported`："该类型 v1 只支持在面板里配置与连通探测"。

`lib/probe.js`：`tcpProbe(host, port, timeoutMs)` → `{ ok, latencyMs, error }`。

## 9. Client 半

### 9.1 注册（照 log-context 的写法，id 必须一致）

- `window.__ModuleLoader__.load({ id: '@zxlll/dsh-integration-env', factory(require) {…} })`
- `KIND = 'integration-env'`，`IMPL_ID = '@zxlll/dsh-integration-env'`，
  `API_URL = '/integration-env/api'`。
- `inject: ['slots']`，`apply(ctx)` 里 `ctx.inject(['sidebarRightTabs','sidebarRight'], …)`：
  - `tabs.register({ id: IMPL_ID, kind: KIND, keepMounted: true, priority: 'extension',
    title: () => '集成环境', guide: [{ id: 'integration-env', order: 21, title: () => '集成环境',
    description: () => '在这里管理 Nacos / MySQL / Redis 等实例，并按会话勾选要用的实例' }] })`
  - `ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name:'sidebar.right.pane.tab', key: IMPL_ID }, IntegrationEnvTab))`
  - `ctx.slots.inject('conversation.input.left', () => ctx.slots.register({ name:'conversation.input.left', id:'integration-env', order: 21 }, makeOpenButton(sidebarRight)))`
  - 返回一个释放全部注册的 cleanup（参考 log-context 的 disposers 写法）。
- 组件 props：`props.sessionId`（SessionId 字符串）、`props.useInput`、`props.inputActions`、
  可选 `props.useTabInfo`。**全部按可选处理**，拿不到不能崩。

### 9.2 交互

1. 挂载 → `catalog({ sessionId })`。切到本标签（`useTabInfo().tab.visible` 变 true）时刷新。
2. 顶部：标题「集成环境」、存储状态点（`storage.writable===false` 时 hover 显示 `storage.error`）、
   「刷新」按钮。
3. 「本会话启用（N）」：已启用实例 chip，右侧 ×；下方一行灰色小字
   「勾选下面的实例，本会话就会用它们；模型通过 `integration_env_list` 读取同一份选择」。
   右侧两个按钮：「插入上下文」（插入 `prompt.preview` 的 text 到输入框）、「清空」。
4. Kind 筛选 chips：`全部` + `kinds`（显示 `label`，右侧 `byKind` 计数），最右「新增实例」。
5. 实例行（`instances` 过滤后）：左侧勾选框（= 是否 `activeForSession`，点击 → `session.toggle`），
   中间两行：`name` + `kindLabel` 小徽标；第二行 `summary` + `note`。右侧：`编辑` 按钮、
   `测试` 按钮（测试中显示「测试中…」，结果用 1s 内可见的状态点 + title）。停用实例整行 `opacity:.55`。
6. 点「编辑」或「新增实例」→ 展开**内联表单**（在列表下方，不弹 modal），字段按 `kind.fields` 渲染：
   - `text` → `<input>`；`secret` → `<input type="password">`，placeholder 为
     `已设置（留空保持不变）`（`secrets[key]` 为 true 时）；`number` → `<input type="number">`；
     `select` → `<select>`；`boolean` → 自绘开关（`role="switch"` `aria-checked`，参考 host 样式，
     不要引第三方组件）。
   - 顶部：`名称`（必填）、`备注`、`启用` 开关、`类型`（新增时可选，编辑时只读展示）。
   - 底部按钮：`保存` / `取消` / `测试连接` / `删除`（仅编辑态，删除需二次点击确认，
     即按钮文案变成「确认删除」）。
   - 保存成功 → 关闭表单 + 刷新 catalog + 底部提示；失败 → 表单内红字显示错误 message。
7. 底部提示区一行 `notice`，显示操作结果；`busy` 时禁用对应按钮。
8. 「插入上下文」：`callApi('prompt.preview', { sessionId })` →
   `inputActions.captureInsertion()` + `inputActions.insertText(text, span)`；
   失败回退 `inputActions.setDraft((draft ? draft+'\n' : '') + text)`（照 log-context 的写法）。
9. 记住上次筛选（localStorage `dsh.integration-env.v1`：`{ kindFilter }`），**不要**把选择存 localStorage，
   选择以 Host 为准。

### 9.3 样式

- 全部用 `--dsw-alias-*` token（参考 log-context `STYLE_TEXT` 的写法，类名前缀 `ie-`）。
- 面板容器 `display:flex; flex-direction:column; height:100%; min-height:0`，主体区 `overflow:auto`。
- 字号 12–13px，控件高度 24–28px，圆角 6–8px，与 log-context 视觉一致。

## 10. 自检（两个队友都要给）

- `node --check` 不适用于 ESM 顶层 await，用 `node --input-type=module --check` 或
  `node -e "import('file:///…')"`；至少保证 `node --check <file>`（Node 24 支持 ESM 语法检查）。
- Host：写一个 `check-host.mjs`（可留在工作区但**不要**放进 bundle 的 `files`），
  用假 ctx 调 `apply`，断言 disposer 数量、catalog 的 secret 脱敏、建/删/勾选流程、SQL 只读拦截。
  用真实 `instances.json` 临时目录（`DSH_INTEGRATION_ENV_DATA` 环境变量可覆盖数据文件路径，便于测试）。
- Client：`check-client.mjs` 里 stub `window.__ModuleLoader__` 与 `require('react')`，
  断言 factory 返回 `{ inject, apply }` 且 `apply` 里注册了 3 个位置（用假 ctx 记录调用）。
