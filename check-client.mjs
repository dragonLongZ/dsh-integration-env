/**
 * check-client.mjs —— Client 半（client.js）自检，不依赖浏览器。
 *
 * 做法：
 * 1) stub window.__ModuleLoader__ 与 require('react')（最小 React：createElement + 可用的 hooks）。
 * 2) 用 node:vm 真实执行 client.js，拿到 Loader 捕获的插件定义。
 * 3) 用假 ctx 调 apply，断言注册数量、注册参数与 cleanup 释放。
 * 4) 用假 catalog + 假 fetch 真正渲染面板，断言列表、勾选、筛选、表单、插入上下文等关键交互。
 *
 * 说明：面板自己的副作用（fetch / localStorage）全部被 stub 接管，所以这里能跑出真实代码路径；
 * 真实浏览器里的 CSS、布局与视觉效果不在本脚本覆盖范围内。
 */
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.join(here, 'client.js'), 'utf8')

let failures = 0
function expect(name, condition, detail) {
  if (condition) {
    console.log(`  ok  ${name}`)
  } else {
    failures += 1
    console.log(`FAIL  ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// ───────────────────────── 1. Loader / React 双 stub ─────────────────────────

let captured = null
const localStorageData = new Map()
const windowStub = {
  __ModuleLoader__: {
    load(definition) {
      captured = definition
    },
  },
  localStorage: {
    getItem(key) {
      return localStorageData.has(key) ? localStorageData.get(key) : null
    },
    setItem(key, value) {
      localStorageData.set(key, String(value))
    },
    removeItem(key) {
      localStorageData.delete(key)
    },
  },
}

function createHookStore() {
  return { hooks: [], cursor: 0, pendingEffects: [], dirty: false, cleanups: [] }
}

/** 迷你 React：够 client.js 用（无并发、无 key 校验），但 hooks 真的跨渲染保留状态。 */
function makeMiniReact(store) {
  return {
    Fragment: Symbol.for('react.fragment'),
    createElement(type, props, ...children) {
      const flat = []
      const push = (child) => {
        if (Array.isArray(child)) child.forEach(push)
        else if (child !== null && child !== undefined && typeof child !== 'boolean') flat.push(child)
      }
      children.forEach(push)
      return { type, props: props || {}, children: flat }
    },
    useState(initial) {
      const index = store.cursor++
      if (!store.hooks[index]) store.hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
      const slot = store.hooks[index]
      return [
        slot.value,
        (next) => {
          const value = typeof next === 'function' ? next(slot.value) : next
          if (Object.is(value, slot.value)) return
          slot.value = value
          store.dirty = true
        },
      ]
    },
    useRef(initial) {
      const index = store.cursor++
      if (!store.hooks[index]) store.hooks[index] = { ref: { current: initial } }
      return store.hooks[index].ref
    },
    useEffect(effect, deps) {
      const index = store.cursor++
      const previous = store.hooks[index]
      const changed =
        !previous ||
        !deps ||
        !previous.deps ||
        deps.length !== previous.deps.length ||
        deps.some((item, position) => !Object.is(item, previous.deps[position]))
      store.hooks[index] = { deps: deps ? deps.slice() : null }
      if (changed) store.pendingEffects.push(effect)
    },
    useMemo(fn) {
      store.cursor += 1
      return fn()
    },
    useCallback(fn) {
      store.cursor += 1
      return fn
    },
  }
}

// ───────────────────────── 2. 真实执行 client.js ─────────────────────────

globalThis.window = windowStub
vm.runInThisContext(source, { filename: 'client.js' })

if (!captured) {
  console.error('FAIL  client.js 没有调用 window.__ModuleLoader__.load')
  process.exit(1)
}

// ───────────────────────── 3. 假 ctx：注册与释放 ─────────────────────────

const lifecycle = { injects: [], tabs: [], slots: [], slotInjects: [], disposed: [], openTabCalls: [] }

function makeDisposer(label) {
  let done = false
  return () => {
    if (done) return
    done = true
    lifecycle.disposed.push(label)
  }
}

const tabsService = {
  register(definition) {
    lifecycle.tabs.push(definition)
    return makeDisposer('tabs.register')
  },
}

const sidebarRightService = {
  openTab(kind) {
    lifecycle.openTabCalls.push(kind)
  },
}

let cleanup = null
const fakeCtx = {
  inject(services, callback) {
    lifecycle.injects.push(services.slice())
    const map = new Map([
      ['sidebarRightTabs', tabsService],
      ['sidebarRight', sidebarRightService],
    ])
    cleanup = callback({ get: (name) => map.get(name) })
    return cleanup
  },
  slots: {
    inject(name, callback) {
      lifecycle.slotInjects.push(name)
      const inner = callback()
      return () => {
        inner()
      }
    },
    register(options, component) {
      lifecycle.slots.push({ options, component })
      if (typeof component !== 'function') throw new Error(`slot ${options && options.name} 注册的不是组件`)
      return makeDisposer(`slots.register:${options && options.name}`)
    },
  },
}

// ───────────────────────── 4. 假数据 / 假 fetch ─────────────────────────

const KINDS_FIXTURE = [
  {
    id: 'mysql',
    label: 'MySQL',
    description: 'MySQL 数据库',
    connectable: true,
    fields: [
      { key: 'host', label: '主机', type: 'text', required: true, placeholder: '127.0.0.1' },
      { key: 'port', label: '端口', type: 'number', default: 3306, min: 1, max: 65535 },
      { key: 'user', label: '用户', type: 'text', required: true },
      { key: 'password', label: '密码', type: 'secret' },
      { key: 'database', label: '数据库', type: 'text' },
      {
        key: 'charset',
        label: '字符集',
        type: 'select',
        default: 'utf8mb4',
        options: [
          { value: 'utf8mb4', label: 'utf8mb4' },
          { value: 'utf8', label: 'utf8' },
        ],
      },
      { key: 'readOnly', label: '只读', type: 'boolean', default: true, help: '只允许 SELECT/SHOW/DESC/EXPLAIN' },
    ],
  },
  {
    id: 'nacos',
    label: 'Nacos',
    description: 'Nacos 配置中心',
    connectable: true,
    fields: [
      { key: 'baseUrl', label: '地址', type: 'text', required: true, placeholder: 'http://127.0.0.1:31878/nacos' },
      { key: 'namespace', label: '命名空间', type: 'text', default: '' },
      { key: 'group', label: '分组', type: 'text', default: 'DEFAULT_GROUP' },
      { key: 'username', label: '用户名', type: 'text' },
      { key: 'password', label: '密码', type: 'secret' },
    ],
  },
]

let activeIdsFixture = ['ienv_mysql1']
const instancesFixture = [
  {
    id: 'ienv_mysql1',
    kind: 'mysql',
    kindLabel: 'MySQL',
    name: '示例库',
    note: 'demo_db',
    enabled: true,
    summary: '127.0.0.1:32336 / demo_db',
    config: {
      host: '127.0.0.1',
      port: 32336,
      user: 'root',
      database: 'demo_db',
      charset: 'utf8mb4',
      readOnly: true,
    },
    secrets: { password: true },
    activeForSession: true,
    isDefault: true,
    createdAt: '2026-11-14T05:00:00.000Z',
    updatedAt: '2026-11-14T05:00:00.000Z',
  },
  {
    id: 'ienv_nacos1',
    kind: 'nacos',
    kindLabel: 'Nacos',
    name: '示例 Nacos',
    note: '',
    enabled: true,
    summary: 'http://127.0.0.1:31878/nacos · ns=public',
    config: { baseUrl: 'http://127.0.0.1:31878/nacos', namespace: '', group: 'DEFAULT_GROUP', username: 'nacos' },
    secrets: { password: true },
    activeForSession: false,
    isDefault: false,
    createdAt: '2026-11-14T05:00:00.000Z',
    updatedAt: '2026-11-14T05:00:00.000Z',
  },
]

function sessionFixture() {
  return {
    id: 'sess-1',
    activeIds: activeIdsFixture.slice(),
    promptText: '【集成环境】本会话启用的实例（来自右侧「集成环境」面板）\n- MySQL · 示例库：127.0.0.1:32336',
  }
}

function catalogFixture() {
  return {
    generatedAt: '2026-11-14T05:00:00.000Z',
    storage: { file: 'C:\\tmp\\instances.json', writable: true, error: null },
    kinds: KINDS_FIXTURE,
    instances: instancesFixture.map((item) => ({ ...item, activeForSession: activeIdsFixture.indexOf(item.id) !== -1 })),
    defaultActive: ['ienv_mysql1'],
    session: sessionFixture(),
    stats: {
      total: instancesFixture.length,
      byKind: { mysql: 1, nacos: 1 },
    },
  }
}

const apiCalls = []
async function fetchStub(url, options) {
  const body = JSON.parse(options.body)
  apiCalls.push({ url, method: body.method, payload: body.payload, credentials: options.credentials })
  const reply = (value) => ({ status: 200, ok: true, json: async () => ({ ok: true, value }) })
  if (body.method === 'catalog') return reply(catalogFixture())
  if (body.method === 'session.toggle') {
    const id = body.payload.id
    const position = activeIdsFixture.indexOf(id)
    if (body.payload.active && position === -1) activeIdsFixture.push(id)
    if (!body.payload.active && position !== -1) activeIdsFixture.splice(position, 1)
    return reply({ session: sessionFixture() })
  }
  if (body.method === 'session.setActive') {
    activeIdsFixture = Array.isArray(body.payload.ids) ? body.payload.ids.slice() : []
    return reply({ session: sessionFixture() })
  }
  if (body.method === 'prompt.preview') return reply({ text: '【集成环境】预览块' })
  if (body.method === 'instance.test') return reply({ ok: true, latencyMs: 12, detail: 'MySQL 8.0.36 · utf8mb4' })
  if (body.method === 'instance.save') return reply({ instance: { ...instancesFixture[0], name: body.payload.instance.name } })
  if (body.method === 'instance.delete') return reply({ deleted: true })
  return reply({})
}
globalThis.fetch = fetchStub

// ───────────────────────── 5. 渲染/遍历工具 ─────────────────────────

const store = createHookStore()
const React = makeMiniReact(store)
const requireFn = (name) => {
  if (name === 'react') return React
  throw new Error(`check-client 不允许 require(${name})`)
}

async function renderComponent(component, props, rounds = 25) {
  let tree = null
  for (let round = 0; round < rounds; round += 1) {
    store.dirty = false
    store.cursor = 0
    tree = component(props)
    const pending = store.pendingEffects
    store.pendingEffects = []
    for (const effect of pending) {
      const disposer = effect()
      if (typeof disposer === 'function') store.cleanups.push(disposer)
    }
    // 等 fetch / Promise 链落地后，看 setState 是否触发了下一轮。
    await new Promise((resolve) => setTimeout(resolve, 0))
    if (!store.dirty) break
  }
  return tree
}

function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    node.forEach((item) => walk(item, visit))
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  const children = Array.isArray(node.children) ? node.children : []
  children.forEach((child) => walk(child, visit))
}

function textOf(node) {
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (Array.isArray(node.children) ? node.children : []).map(textOf).join('')
}

function findAll(tree, predicate) {
  const found = []
  walk(tree, (node) => {
    if (predicate(node)) found.push(node)
  })
  return found
}

function byClass(tree, className) {
  return findAll(tree, (node) => typeof node.props.className === 'string' && node.props.className.split(/\s+/).indexOf(className) !== -1)
}

function buttons(tree, label) {
  return findAll(tree, (node) => node.type === 'button' && textOf(node).trim() === label)
}

function labelsText(tree) {
  return byClass(tree, 'ie-label').map((node) => textOf(node).trim())
}

async function main() {
  // ── 5.1 Loader 定义 ──
  expect('captured.id === @zxlll/dsh-integration-env', captured.id === '@zxlll/dsh-integration-env', String(captured.id))
  expect('factory 是函数', typeof captured.factory === 'function')

  const plugin = captured.factory(requireFn)
  expect('factory 返回 { inject, apply }', Boolean(plugin) && typeof plugin.apply === 'function' && Array.isArray(plugin.inject))
  expect('inject 包含 slots', Array.isArray(plugin.inject) && plugin.inject.indexOf('slots') !== -1)

  // 静态约束：只 require('react')，且 fetch 带 same-origin。
  const requiredNames = [...source.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((match) => match[2])
  expect('client.js 只 require(react)', requiredNames.length > 0 && requiredNames.every((name) => name === 'react'), requiredNames.join(','))
  expect("client.js 不含 import 语句", !/^\s*import\s+/m.test(source))
  expect("fetch 使用 credentials:'same-origin'", (source.match(/fetch\(/g) || []).length === 1 && source.includes("credentials: 'same-origin'"))

  // ── 5.2 apply：注册与释放 ──
  plugin.apply(fakeCtx)
  expect("ctx.inject 注入 ['sidebarRightTabs','sidebarRight']", lifecycle.injects.length === 1 && lifecycle.injects[0].join(',') === 'sidebarRightTabs,sidebarRight')

  expect('tabs.register 调用 1 次', lifecycle.tabs.length === 1, String(lifecycle.tabs.length))
  const tabDefinition = lifecycle.tabs[0] || {}
  expect('tab id / kind 正确', tabDefinition.id === '@zxlll/dsh-integration-env' && tabDefinition.kind === 'integration-env')
  expect('tab keepMounted / priority 正确', tabDefinition.keepMounted === true && tabDefinition.priority === 'extension')
  expect('tab 标题为「集成环境」', typeof tabDefinition.title === 'function' && tabDefinition.title() === '集成环境')
  expect(
    'guide 一项 order 21',
    Array.isArray(tabDefinition.guide) && tabDefinition.guide.length === 1 && tabDefinition.guide[0].order === 21 && tabDefinition.guide[0].title() === '集成环境',
  )

  expect(
    'slots.register 注册 2 个槽位 + tabs 共 3 个位置',
    lifecycle.slots.length + lifecycle.tabs.length === 3,
    `tabs=${lifecycle.tabs.length} slots=${lifecycle.slots.length}`,
  )
  const paneSlot = lifecycle.slots.find((item) => item.options && item.options.name === 'sidebar.right.pane.tab')
  const inputSlot = lifecycle.slots.find((item) => item.options && item.options.name === 'conversation.input.left')
  expect('slots.register: sidebar.right.pane.tab（key=IMPL_ID）', Boolean(paneSlot) && paneSlot.options.key === '@zxlll/dsh-integration-env')
  expect(
    'slots.register: conversation.input.left（id=integration-env, order=21）',
    Boolean(inputSlot) && inputSlot.options.id === 'integration-env' && inputSlot.options.order === 21,
  )
  expect(
    'slots.inject 注入两个槽位',
    lifecycle.slotInjects.join(',') === 'sidebar.right.pane.tab,conversation.input.left',
    lifecycle.slotInjects.join(','),
  )

  expect('apply 返回 cleanup 函数', typeof cleanup === 'function')
  if (typeof cleanup === 'function') cleanup()
  expect('cleanup 释放全部 3 个位置', lifecycle.disposed.length === 3, lifecycle.disposed.join(' | '))
  expect(
    'cleanup 释放到具体注册',
    ['tabs.register', 'slots.register:sidebar.right.pane.tab', 'slots.register:conversation.input.left'].every(
      (label) => lifecycle.disposed.indexOf(label) !== -1,
    ),
    lifecycle.disposed.join(' | '),
  )

  // ── 5.3 入口按钮 ──
  const OpenButton = inputSlot && inputSlot.component
  if (typeof OpenButton === 'function') {
    const buttonTree = OpenButton()
    const openButtons = buttons(buttonTree, '集成环境')
    expect('入口按钮文案「集成环境」', openButtons.length === 1)
    if (openButtons.length === 1) {
      openButtons[0].props.onClick()
      expect('点击入口按钮 → sidebarRight.openTab(integration-env)', lifecycle.openTabCalls.join(',') === 'integration-env', lifecycle.openTabCalls.join(','))
    }
  } else {
    expect('入口按钮组件已注册', false)
  }

  // ── 5.4 面板：挂载、列表、存储状态 ──
  const Tab = paneSlot && paneSlot.component
  expect('面板组件已注册', typeof Tab === 'function')
  if (typeof Tab !== 'function') return

  const inserted = []
  const draftWrites = []
  const inputActions = {
    captureInsertion: () => ({ start: 0, end: 0 }),
    insertText: (text, span) => {
      inserted.push({ text, span })
      return true
    },
    setDraft: (value) => {
      draftWrites.push(value)
    },
  }

  let tree = await renderComponent(Tab, { sessionId: 'sess-1', inputActions })

  const firstCatalogCall = apiCalls[0] || {}
  expect('挂载即调用 catalog', firstCatalogCall.method === 'catalog', JSON.stringify(firstCatalogCall.method))
  expect('catalog 携带 sessionId', firstCatalogCall.payload && firstCatalogCall.payload.sessionId === 'sess-1')
  expect('catalog 请求带 same-origin', firstCatalogCall.credentials === 'same-origin')

  const rows = byClass(tree, 'ie-row')
  expect('实例行渲染 2 条', rows.length === 2, String(rows.length))
  expect('实例行显示 name', rows.some((row) => textOf(row).includes('示例库')) && rows.some((row) => textOf(row).includes('示例 Nacos')))
  expect('实例行显示 kindLabel 徽标', byClass(tree, 'ie-kind').some((node) => textOf(node) === 'MySQL'))
  expect('实例行显示 summary', rows.some((row) => textOf(row).includes('127.0.0.1:32336 / demo_db')))
  expect('实例行显示 note', rows.some((row) => textOf(row).includes('demo_db')))

  expect('本会话启用计数 = 1', labelsText(tree).indexOf('本会话启用（1）') !== -1, labelsText(tree).join(' | '))
  expect('本会话启用 chip 显示实例名', byClass(tree, 'ie-session-chip').some((node) => textOf(node).includes('示例库')))
  expect('存储状态点存在', byClass(tree, 'ie-dot').length >= 1)
  const storageDots = findAll(tree, (node) => node.props && typeof node.props.title === 'string' && node.props.title.indexOf('数据文件可写') === 0)
  expect('存储状态点 title 可写', storageDots.length === 1)

  const chips = byClass(tree, 'ie-chip')
  expect('筛选 chip = 全部 + 2 个 kind', chips.length === 3, String(chips.length))
  expect('筛选 chip 带计数', chips.some((chip) => textOf(chip).replace(/\s+/g, '') === 'MySQL1') && chips.some((chip) => textOf(chip).replace(/\s+/g, '') === '全部2'))

  // ── 5.5 勾选 = session.toggle ──
  const nacosCheckbox = findAll(
    tree,
    (node) => node.type === 'input' && node.props.type === 'checkbox' && typeof node.props['aria-label'] === 'string' && node.props['aria-label'].includes('示例 Nacos'),
  )
  expect('实例行勾选框存在', nacosCheckbox.length === 1)
  if (nacosCheckbox.length === 1) {
    await nacosCheckbox[0].props.onChange({ target: { checked: true } })
    tree = await renderComponent(Tab, { sessionId: 'sess-1', inputActions })
    const toggleCall = apiCalls.find((call) => call.method === 'session.toggle')
    expect('勾选 → session.toggle(active=true)', Boolean(toggleCall) && toggleCall.payload.active === true && toggleCall.payload.id === 'ienv_nacos1')
    expect('勾选后本会话启用计数 = 2', labelsText(tree).indexOf('本会话启用（2）') !== -1, labelsText(tree).join(' | '))
    expect('勾选后 session chip 2 个', byClass(tree, 'ie-session-chip').length === 2, String(byClass(tree, 'ie-session-chip').length))
  }

  // ── 5.6 kind 筛选 ──
  const nacosChip = chips.find((chip) => textOf(chip).replace(/\s+/g, '') === 'Nacos1')
  if (nacosChip) {
    nacosChip.props.onClick()
    tree = await renderComponent(Tab, { sessionId: 'sess-1', inputActions })
    const filteredRows = byClass(tree, 'ie-row')
    expect('筛选 Nacos 后只剩 1 行', filteredRows.length === 1, String(filteredRows.length))
    expect('筛选后列表是 Nacos', textOf(filteredRows[0]).includes('示例 Nacos'))
    expect('筛选条件写入 localStorage', (localStorageData.get('dsh.integration-env.v1') || '').includes('nacos'), localStorageData.get('dsh.integration-env.v1'))
    const allChip = byClass(tree, 'ie-chip').find((chip) => textOf(chip).replace(/\s+/g, '') === '全部2')
    if (allChip) {
      allChip.props.onClick()
      tree = await renderComponent(Tab, { sessionId: 'sess-1', inputActions })
    }
  } else {
    expect('找到 Nacos 筛选 chip', false)
  }

  // ── 5.7 新增表单：按 kind.fields 动态渲染 ──
  const addButtons = buttons(tree, '新增实例')
  expect('「新增实例」按钮存在', addButtons.length === 1)
  if (addButtons.length === 1) {
    addButtons[0].props.onClick()
    tree = await renderComponent(Tab, { sessionId: 'sess-1', inputActions })
    expect('新增表单展开', byClass(tree, 'ie-form').length === 1)
    const form = byClass(tree, 'ie-form')[0]
    const formInputs = findAll(form, (node) => node.type === 'input')
    const formSelects = findAll(form, (node) => node.type === 'select')
    const switches = findAll(form, (node) => node.type === 'button' && node.props.role === 'switch')
    expect('表单含名称输入', formInputs.some((node) => node.props.placeholder === '例如：示例库'))
    expect('表单含 number 字段（port=3306）', formInputs.some((node) => node.props.type === 'number' && String(node.props.value) === '3306'))
    expect('表单含 password 字段', formInputs.some((node) => node.props.type === 'password'))
    expect('表单含 select 字段（charset=utf8mb4）', formSelects.some((node) => String(node.props.value) === 'utf8mb4'))
    expect('boolean 字段自绘开关 role=switch', switches.length === 2 && switches.every((node) => Object.prototype.hasOwnProperty.call(node.props, 'aria-checked')))
    expect('readOnly 默认开启（aria-checked=true）', switches.some((node) => node.props['aria-label'] === '只读' && node.props['aria-checked'] === true))
    expect('表单按钮：保存 / 取消 / 测试连接', buttons(form, '保存').length === 1 && buttons(form, '取消').length === 1 && buttons(form, '测试连接').length === 1)
  }

  // 关闭新增表单
  let cancelButton = buttons(tree, '取消')[0]
  if (cancelButton) {
    cancelButton.props.onClick()
    tree = await renderComponent(Tab, { sessionId: 'sess-1', inputActions })
    expect('取消后表单关闭', byClass(tree, 'ie-form').length === 0)
  } else {
    expect('找到「取消」按钮', false)
  }

  // ── 5.8 编辑表单：secret 留空保持、删除二次确认 ──
  const currentRows = byClass(tree, 'ie-row')
  const mysqlRow = currentRows.find((row) => textOf(row).includes('示例库'))
  const editButton = mysqlRow ? buttons(mysqlRow, '编辑')[0] : null
  expect('实例行有「编辑」按钮', Boolean(editButton))
  if (editButton) {
    editButton.props.onClick()
    tree = await renderComponent(Tab, { sessionId: 'sess-1', inputActions })
    const form = byClass(tree, 'ie-form')[0]
    expect('编辑表单展开', Boolean(form))
    if (form) {
      const passwordInput = findAll(form, (node) => node.type === 'input' && node.props.type === 'password')[0]
      expect('secret 已设置时 placeholder「已设置（留空保持不变）」', Boolean(passwordInput) && passwordInput.props.placeholder === '已设置（留空保持不变）', passwordInput && passwordInput.props.placeholder)
      expect('编辑态显示「删除」', buttons(form, '删除').length === 1)
      const firstDelete = buttons(form, '删除')[0]
      if (firstDelete) {
        firstDelete.props.onClick()
        tree = await renderComponent(Tab, { sessionId: 'sess-1', inputActions })
        const formAfterFirstClick = byClass(tree, 'ie-form')[0]
        expect('删除第一次点击 → 文案变「确认删除」', Boolean(formAfterFirstClick) && buttons(formAfterFirstClick, '确认删除').length === 1)
        const confirmButton = formAfterFirstClick ? buttons(formAfterFirstClick, '确认删除')[0] : null
        if (confirmButton) {
          await confirmButton.props.onClick()
          tree = await renderComponent(Tab, { sessionId: 'sess-1', inputActions })
          const deleteCall = apiCalls.find((call) => call.method === 'instance.delete')
          expect('二次确认后调用 instance.delete', Boolean(deleteCall) && deleteCall.payload.id === 'ienv_mysql1')
          expect('删除成功后表单关闭', byClass(tree, 'ie-form').length === 0)
        }
      }
    }
  }

  // ── 5.9 插入上下文：prompt.preview → insertText ──
  const insertButton = buttons(tree, '插入上下文')[0]
  expect('「插入上下文」按钮存在', Boolean(insertButton))
  if (insertButton) {
    await insertButton.props.onClick()
    tree = await renderComponent(Tab, { sessionId: 'sess-1', inputActions })
    const previewCall = apiCalls.find((call) => call.method === 'prompt.preview')
    expect('插入前调用 prompt.preview(sessionId)', Boolean(previewCall) && previewCall.payload.sessionId === 'sess-1')
    expect('insertText 收到 prompt.preview 的文本', inserted.length === 1 && inserted[0].text === '【集成环境】预览块', JSON.stringify(inserted))
    expect('没有走 setDraft 回退', draftWrites.length === 0)
  }

  // ── 5.10 清空本会话启用（session.setActive） ──
  const clearButton = buttons(tree, '清空')[0]
  expect('「清空」按钮存在', Boolean(clearButton))
  if (clearButton) {
    await clearButton.props.onClick()
    tree = await renderComponent(Tab, { sessionId: 'sess-1', inputActions })
    const clearCall = apiCalls.find((call) => call.method === 'session.setActive')
    expect('清空 → session.setActive(ids=[])', Boolean(clearCall) && Array.isArray(clearCall.payload.ids) && clearCall.payload.ids.length === 0)
    expect('清空后本会话启用计数 = 0', labelsText(tree).indexOf('本会话启用（0）') !== -1, labelsText(tree).join(' | '))
  }

  // ── 5.11 行内测试 + 编辑表单（开关 / 测试连接 / 清除密码 / 保存） ──
  const refreshTree = () => renderComponent(Tab, { sessionId: 'sess-1', inputActions })

  const mysqlRowNow = byClass(tree, 'ie-row').find((row) => textOf(row).includes('示例库'))
  const rowTestButton = mysqlRowNow ? buttons(mysqlRowNow, '测试')[0] : null
  expect('实例行有「测试」按钮', Boolean(rowTestButton))
  if (rowTestButton) {
    await rowTestButton.props.onClick()
    tree = await refreshTree()
    const testCall = apiCalls.find((call) => call.method === 'instance.test' && call.payload && call.payload.id === 'ienv_mysql1')
    expect('行内测试 → instance.test({ id })', Boolean(testCall))
    const successDots = findAll(tree, (node) => node.props && typeof node.props.title === 'string' && node.props.title.indexOf('连接成功') === 0)
    expect('测试结果显示状态点 + title', successDots.length >= 1)
  }

  const nacosRowNow = byClass(tree, 'ie-row').find((row) => textOf(row).includes('示例 Nacos'))
  const nacosEditButton = nacosRowNow ? buttons(nacosRowNow, '编辑')[0] : null
  expect('Nacos 行有「编辑」按钮', Boolean(nacosEditButton))
  if (nacosEditButton) {
    nacosEditButton.props.onClick()
    tree = await refreshTree()
    let form = byClass(tree, 'ie-form')[0]
    const enabledSwitch = form ? findAll(form, (node) => node.type === 'button' && node.props.role === 'switch')[0] : null
    expect('表单启用开关初始 aria-checked=true', Boolean(enabledSwitch) && enabledSwitch.props['aria-checked'] === true)
    if (enabledSwitch) {
      enabledSwitch.props.onClick()
      tree = await refreshTree()
      form = byClass(tree, 'ie-form')[0]
      const enabledSwitchAfter = form ? findAll(form, (node) => node.type === 'button' && node.props.role === 'switch')[0] : null
      expect('点击开关后 aria-checked=false', Boolean(enabledSwitchAfter) && enabledSwitchAfter.props['aria-checked'] === false)
    }
    // 表单内试连：编辑态按契约用 draft（带 id）
    const formTestButton = form ? buttons(form, '测试连接')[0] : null
    if (formTestButton) {
      await formTestButton.props.onClick()
      tree = await refreshTree()
      form = byClass(tree, 'ie-form')[0]
      const draftTestCall = apiCalls.filter((call) => call.method === 'instance.test' && call.payload && call.payload.draft).slice(-1)[0]
      expect('表单测试连接 → instance.test({ draft })', Boolean(draftTestCall))
      expect('编辑态 draft 带 id', Boolean(draftTestCall) && draftTestCall.payload.draft.id === 'ienv_nacos1')
      expect('测试成功提示显示在表单内', byClass(tree, 'ie-test-ok').length === 1)
    }
    // 只有显式点「清除密码」才进 clearSecrets
    const clearSecretButton = form ? buttons(form, '清除密码')[0] : null
    expect('secret 字段有「清除密码」按钮', Boolean(clearSecretButton))
    if (clearSecretButton) {
      clearSecretButton.props.onClick()
      tree = await refreshTree()
      form = byClass(tree, 'ie-form')[0]
      const passwordAfter = form ? findAll(form, (node) => node.type === 'input' && node.props.type === 'password')[0] : null
      expect(
        '清除密码后 placeholder「标记清除，保存后生效」',
        Boolean(passwordAfter) && passwordAfter.props.placeholder === '标记清除，保存后生效',
        passwordAfter && passwordAfter.props.placeholder,
      )
      const saveButton = form ? buttons(form, '保存')[0] : null
      if (saveButton) {
        await saveButton.props.onClick()
        tree = await refreshTree()
        const saveCall = apiCalls.filter((call) => call.method === 'instance.save').slice(-1)[0]
        expect(
          '保存 payload 带 clearSecrets（显式清除时）',
          Boolean(saveCall) && Array.isArray(saveCall.payload.instance.clearSecrets) && saveCall.payload.instance.clearSecrets.join(',') === 'password',
        )
        expect('保存后表单关闭', byClass(tree, 'ie-form').length === 0)
      }
    }
  }

  // ── 5.12 新增表单切换 kind：字段随 catalog.kinds 动态变化 ──
  const addAgain = buttons(tree, '新增实例')[0]
  if (addAgain) {
    addAgain.props.onClick()
    tree = await refreshTree()
    let form = byClass(tree, 'ie-form')[0]
    const kindSelect = form
      ? findAll(form, (node) => node.type === 'select' && findAll(node, (option) => option.type === 'option' && option.props.value === 'nacos').length > 0)[0]
      : null
    expect('新增表单含类型选择', Boolean(kindSelect))
    if (kindSelect) {
      kindSelect.props.onChange({ target: { value: 'nacos' } })
      tree = await refreshTree()
      form = byClass(tree, 'ie-form')[0]
      const baseUrlInput = form
        ? findAll(form, (node) => node.type === 'input' && node.props.placeholder === 'http://127.0.0.1:31878/nacos')[0]
        : null
      expect('切换 kind 后字段随 kinds 动态变化', Boolean(baseUrlInput))
      const cancelAgain = form ? buttons(form, '取消')[0] : null
      if (cancelAgain) {
        cancelAgain.props.onClick()
        tree = await refreshTree()
      }
    }
  }

  // ── 5.13 纯函数（表单 → InstanceDraft） ──
  const { internals } = plugin
  expect('internals 暴露纯函数', Boolean(internals) && typeof internals.defaultConfigForKind === 'function' && typeof internals.buildDraftFromForm === 'function')
  if (internals) {
    const mysqlKind = KINDS_FIXTURE[0]
    const defaults = internals.defaultConfigForKind(mysqlKind)
    expect('默认 config：port=3306, charset=utf8mb4, readOnly=true', defaults.port === 3306 && defaults.charset === 'utf8mb4' && defaults.readOnly === true)

    const createDraft = internals.buildDraftFromForm(
      {
        mode: 'create',
        kind: 'mysql',
        name: ' 测试库 ',
        note: ' 备注 ',
        enabled: true,
        config: { ...defaults, host: '127.0.0.1', port: '3307', user: 'root', password: '' },
        secrets: {},
        clearSecrets: [],
      },
      mysqlKind,
    )
    expect('草稿：name/note 去首尾空格', createDraft.name === '测试库' && createDraft.note === '备注')
    expect('草稿：number 转 number', createDraft.config.port === 3307)
    expect('草稿：空 secret 不传（保持原值）', !Object.prototype.hasOwnProperty.call(createDraft.config, 'password'))
    expect('草稿：新增无 id、无 clearSecrets', createDraft.id === undefined && createDraft.clearSecrets === undefined)
    expect('草稿：kind/name/note/enabled 齐全', createDraft.kind === 'mysql' && createDraft.enabled === true)

    const editDraft = internals.buildDraftFromForm(
      {
        mode: 'edit',
        id: 'ienv_mysql1',
        kind: 'mysql',
        name: '示例库',
        note: '',
        enabled: false,
        config: { ...defaults },
        secrets: { password: true },
        clearSecrets: ['password'],
      },
      mysqlKind,
    )
    expect('编辑草稿带 id', editDraft.id === 'ienv_mysql1')
    expect('显式清除 secret：clearSecrets + 空串', Array.isArray(editDraft.clearSecrets) && editDraft.clearSecrets.join(',') === 'password' && editDraft.config.password === '')
    expect('编辑草稿 enabled=false 保留', editDraft.enabled === false)

    const editDefaults = internals.configForInstance(mysqlKind, instancesFixture[0])
    expect('编辑默认值来自已存公开 config', editDefaults.host === '127.0.0.1' && editDefaults.port === 32336)
    expect('编辑态 secret 留空（不预填已存密码）', editDefaults.password === '')
  }

  console.log('')
  if (failures === 0) {
    console.log('check-client: 全部通过')
    process.exitCode = 0
  } else {
    console.log(`check-client: ${failures} 项失败`)
    process.exitCode = 1
  }
}

await main()
