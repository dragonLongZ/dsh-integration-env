# 集成环境（@zxlll/dsh-integration-env）

给 DSH 加一个右栏「集成环境」面板：把 **Nacos / MySQL / Redis / MongoDB / MQTT** 这些连接实例集中
配置一次，然后**按会话勾选**本次要用哪些。模型通过工具读取同一份选择，不需要你把连接信息贴进对话里。

替代散落在各个 `.mcp.json` 里的 `mcp_server_mysql-*` / `nacos-*`：一个实例一条配置，
想加几个加几个；加新实例不用改任何 JSON 文件，也不用改 `cordis.patch.yml`。

- 仓库：<https://github.com/dragonLongZ/dsh-integration-env>
- 包名：`@zxlll/dsh-integration-env`
- 环境要求：DSH `>=0.2.0-rc.1 <0.3.0`、Node.js `>=20`
- 运行时依赖：无（只用 `node:` 内置模块）

## 安装

从 npm 公共源装进某个 profile（把 `web` 换成你在用的 profile 名）：

```bash
dsh plugin --profile web add @zxlll/dsh-integration-env
```

装完重启一次 DSH 进程，右栏就会出现「集成环境」标签页。新的依赖会自动追加到该 profile
`package.json` 的 `dsh.profile.bundles` 里，不需要手工改配置。

在 Web 界面里也可以让 Agent 直接装：

```
plugin_manager action=install_bundle target=@zxlll/dsh-integration-env
```

升级 / 卸载同样走 profile 的包管理：

```bash
dsh plugin --profile web update @zxlll/dsh-integration-env
dsh plugin --profile web remove @zxlll/dsh-integration-env
```

也可以直接从源码目录（`link:` 本地开发 / 未发布时）：

```bash
git clone https://github.com/dragonLongZ/dsh-integration-env.git
dsh plugin --profile web add link:/path/to/dsh-integration-env
```

## 装上之后能看到什么

- 右栏多一个「集成环境」标签页（输入框左侧也有一个入口按钮）。
- 面板里能：新增 / 编辑 / 删除实例，测试连通性，按 kind 筛选。
- 每个实例左侧有一个勾选框：**勾上就代表"当前会话用这个实例"**。切换会话，勾选互不影响。
- 「插入上下文」按钮把【集成环境】块写进输入框（不点也可以，模型会用工具自己读你已勾选的）。
- 模型侧工具：`integration_env_list`、`integration_env_nacos`、`integration_env_mysql`、
  `integration_env_redis`、`integration_env_test`。

## 两种用法

**按会话勾选（推荐）**

1. 右栏「集成环境」→ 配置好实例。
2. 每次开新会话，勾上这次要用的实例。
3. 直接问，例如「示例库里 `parking_order` 最近 10 条数据」——模型会看到本会话启用的实例，
   直接用 `integration_env_mysql` 查，不再反问你库在哪。

**插入上下文（更明确）**

勾完点「插入上下文」，输入框会出现：

```
【集成环境】本会话启用的实例（来自右侧「集成环境」面板）
- MySQL · 示例库：127.0.0.1:3306 / demo_db｜备注：demo_db
说明：连接信息以插件配置为准……
```

补一句问题就能发。这块内容和模型自己读到的配置是同一份。

**勾选是硬约束，不是提示**

勾选结果在工具层强制生效：`integration_env_mysql` / `_nacos` / `_redis` / `_test`
对本会话未勾选的实例一律拒绝（只读 SELECT 也不行），报错只列本会话可用的实例名。
清单外实例（尤其生产库）拿不到连接，也不出现在报错回显里。

## 支持的 kind

| kind | 配置字段 | 能力 |
|---|---|---|
| MySQL | host / port / user / password / database / charset / readOnly | 执行 SQL；`readOnly` 默认开，只放行 SELECT/SHOW/DESC/EXPLAIN/WITH |
| Nacos | baseUrl（含 `/nacos`）/ namespace / group / username / password | 表单编码登录后读配置、命名空间、服务列表、服务实例、集群状态；v1（2.x）与 v3（3.x）路径自动回退 |
| Redis | host / port / username / password / database / tls / readOnly | 只读命令 INFO / SCAN / GET / TYPE / TTL |
| MongoDB | uri | v1 只做配置与端口连通探测 |
| MQTT | host / port / username / password / clientId / tls | v1 只做配置与端口连通探测 |

MongoDB / MQTT 的数据面工具是下一步的事：kind 注册表在 `lib/kinds.js`，加一个 kind 就是加一段
字段描述 + 一个 connector，面板表单会自动长出来（Client 按描述符动态渲染，不写死字段）。

## 配置存在哪

默认 `$DSH_HOME/plugin-data/integration-env/instances.json`（Windows 上通常是
`C:\Users\<你>\.dsh\plugin-data\integration-env\instances.json`），首次保存时自动创建，权限 600。

- 不在 profile 的 `package.json` / `cordis.patch.yml` 里，所以升级或重装插件不会覆盖。
- 想换位置：在 profile 的 `cordis.patch.yml` 里给 `integration-env` 这行加
  `config: { dataFile: 'D:/somewhere/instances.json' }`。
- 也可以用环境变量 `DSH_INTEGRATION_ENV_DATA` 覆盖（测试用）。
- **密码是明文存在这个文件里的**（和 `.mcp.json` 里的 env 一样），别把它提交到 git。

## 安全边界

- 面板接口只接受同源、本机浏览器请求（走 DSH 的 `connection.requestRejection`）。
- secret 字段（password）**永远不会**出现在 `catalog` 返回值或任何工具结果里；
  编辑时留空表示保持原密码不变。
- SQL 默认只读；只有把实例的「只读模式」关掉才能写。
- 工具结果里不带密码，模型也拿不到。

## 开发

```bash
npm run check            # 语法检查 + Host / Client 两套冒烟测试
```

也可以分开跑：

```
node --check index.js && node --check client.js
node check-host.mjs      # Host 冒烟：存储 / 脱敏 / 勾选 / 只读拦截 / 实例解析
node check-client.mjs    # Client 冒烟：Loader 契约 / 注册数量 / cleanup
```

两个脚本都不需要浏览器、不连真实数据库，全部走假 ctx 与 stub。

改完代码后：

- **Client 半**（`client.js`）改动只需刷新页面。
- **Host 半**（`index.js`、`lib/*.js`）改动需要重启 DSH 进程；用 `link:` 安装时同样如此
  （直接改文件不会热更 Host 半）。

## 兼容性验证

在真实环境里跑过以下场景，不是只有 mock：

- **MySQL 8**：`mysql_native_password` 与 `caching_sha2_password` 两种认证插件、RSA 公钥
  full auth、文本结果集都跑通；只读拦截实测有效（`UPDATE` 被拒绝并提示去面板关闭「只读」）。
- **Nacos 2.x / 3.x**：能读配置、服务、实例、服务状态。3.x 有两个坑已修：
  - 配置不存在时 v3 返回 **HTTP 200 + `code:20004`**。旧实现不校验 `code`，会把错误 JSON
    当成配置正文返回（「假成功」）；现在校验业务码并优先取 `data.content`。
  - 控制台面接口从 `/v1/console/*`（已 `410 Gone`）迁到 `/v3/console/*`，部分部署的实际前缀是
    **`/v3/admin/*`**；插件按 v1 → v3 console → v3 admin 依次回退。
  - 3.x token 登录路径从 `/v1/auth/login` 迁到了 `/v1/auth/users/login`，两个都试。
  - `/v1/ns/catalog/instances` 已 `410`，实例列表走 `/v1/ns/service/list` + 实例接口。
- **Redis**：RESP2 手写协议，`AUTH`（含用户名）/ `SELECT` / 只读命令均可用。

## 发布

这个包发布在 `@zxlll` scope 下，`publishConfig.access = public` 已在 `package.json` 声明。
维护者本地流程：

```bash
npm run check          # 先跑自检
npm publish            # 带 2FA 的账号用 npm publish --otp <6 位验证码>
```

发新版：`npm version patch`（或 `minor` / `major`）再 `npm publish`。

`files` 白名单只包含运行时需要的文件，`perf/`、`docs/`、`.preview/`、`.probe/` 和两个
`check-*.mjs` 不会进包（15 个文件、约 55 kB）。

## 许可

[MIT](LICENSE)
