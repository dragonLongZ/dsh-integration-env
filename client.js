/**
 * Client 半：Web GUI 右栏「集成环境」面板（@zxlll/dsh-integration-env）。
 *
 * 职责：把 Host 半管理的实例（MySQL / Nacos / Redis / MongoDB / MQTT）
 * 渲染成可筛选、可勾选、可编辑、可试连的面板；勾选结果按会话保存在 Host，
 * 「插入上下文」把 Host 生成的【集成环境】提示块写进当前会话输入框。
 *
 * 只通过 POST /integration-env/api 与 Host 通信，不依赖任何 Host 文件；
 * 只用 require('react')，不 import 任何 @deepseek-ai/* 包（profile 里解析不到，会白屏）。
 */
window.__ModuleLoader__.load({
  id: '@zxlll/dsh-integration-env',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** 右栏标签类型，sidebarRight.openTab 用它打开页面。 */
    const KIND = 'integration-env'
    /** 标签实现 id，也是 sidebar.right.pane.tab 槽的 key，必须全局唯一。 */
    const IMPL_ID = '@zxlll/dsh-integration-env'
    const API_URL = '/integration-env/api'
    /** 只记住筛选条件；实例选择一律以 Host 为准，不写 localStorage。 */
    const STORAGE_KEY = 'dsh.integration-env.v1'

    // ───────────────────────── 数据访问 ─────────────────────────

    /** 调用 Host 半的接口；失败时抛出可直接展示的错误。 */
    async function callApi(method, payload, signal) {
      let response
      try {
        response = await fetch(API_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ method, payload: payload ?? {} }),
          signal,
        })
      } catch (error) {
        if (error && error.name === 'AbortError') throw error
        throw new Error(`无法连接插件 Host 半：${error && error.message ? error.message : String(error)}`)
      }
      let envelope
      try {
        envelope = await response.json()
      } catch {
        throw new Error(`Host 返回了非 JSON 响应（HTTP ${response.status}）`)
      }
      if (!envelope || envelope.ok !== true) {
        const message = envelope && envelope.error && envelope.error.message ? envelope.error.message : `HTTP ${response.status}`
        throw new Error(message)
      }
      return envelope.value
    }

    /** 读取上次的筛选条件。 */
    function loadPrefs() {
      try {
        const raw = window.localStorage.getItem(STORAGE_KEY)
        if (!raw) return {}
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' ? parsed : {}
      } catch {
        return {}
      }
    }

    /** 记住筛选条件（只有 kindFilter，实例选择不落盘）。 */
    function savePrefs(next) {
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
      } catch {
        /* 隐私模式等场景下忽略 */
      }
    }

    function isAbort(error) {
      return Boolean(error && error.name === 'AbortError')
    }

    function errorMessage(error) {
      if (!error) return '未知错误'
      if (typeof error === 'string') return error
      if (error.message) return error.message
      return String(error)
    }

    /** busy 状态码 → 底部提示文案。 */
    function busyText(key) {
      if (!key) return ''
      if (key.indexOf('test:') === 0) return '正在测试连接…'
      if (key.indexOf('toggle:') === 0) return '正在保存本会话的启用选择…'
      const map = {
        save: '正在保存…',
        delete: '正在删除…',
        'test-form': '正在测试连接…',
        insert: '正在生成并插入上下文…',
        clear: '正在清空本会话启用…',
      }
      return map[key] || '处理中…'
    }

    /** 一条测试结果的展示文案（状态点 title / 行内提示共用）。 */
    function testSummary(result) {
      if (!result) return ''
      if (result.ok) {
        const latency = typeof result.latencyMs === 'number' ? ` · ${result.latencyMs}ms` : ''
        const detail = result.detail ? ` · ${result.detail}` : ''
        return `连接成功${latency}${detail}`
      }
      const latency = typeof result.latencyMs === 'number' ? `（${result.latencyMs}ms）` : ''
      return `连接失败${latency}：${result.error || '未知错误'}`
    }

    // ───────────── 表单纯函数（也导出到 internals 供自检） ─────────────

    /** 按 kind.fields 生成一份默认 config；Client 永远不硬编码字段。 */
    function defaultConfigForKind(kind) {
      const config = {}
      if (!kind || !Array.isArray(kind.fields)) return config
      for (const field of kind.fields) {
        if (!field || typeof field.key !== 'string') continue
        const hasDefault = field.default !== undefined && field.default !== null
        if (field.type === 'boolean') {
          config[field.key] = field.default === true
        } else if (field.type === 'select') {
          const options = Array.isArray(field.options) ? field.options : []
          config[field.key] = hasDefault ? field.default : options.length ? options[0].value : ''
        } else if (field.type === 'number') {
          config[field.key] = hasDefault ? field.default : ''
        } else {
          config[field.key] = hasDefault ? field.default : ''
        }
      }
      return config
    }

    /** 编辑态：公开 config 里有的字段用存的值，secret 一律留空（留空 = 保持）。 */
    function configForInstance(kind, instance) {
      const config = defaultConfigForKind(kind)
      const fields = kind && Array.isArray(kind.fields) ? kind.fields : []
      const stored = instance && instance.config && typeof instance.config === 'object' ? instance.config : {}
      for (const field of fields) {
        if (!field || field.type === 'secret') continue
        if (Object.prototype.hasOwnProperty.call(stored, field.key)) config[field.key] = stored[field.key]
      }
      return config
    }

    /** 表单草稿 → InstanceDraft（契约 §4.2）。 */
    function buildDraftFromForm(form, kind) {
      if (!form) return null
      const fields = kind && Array.isArray(kind.fields) ? kind.fields : []
      const source = form.config && typeof form.config === 'object' ? form.config : {}
      const clearSecrets = Array.isArray(form.clearSecrets) ? form.clearSecrets.slice() : []
      const config = {}
      for (const field of fields) {
        if (!field || typeof field.key !== 'string') continue
        const raw = source[field.key]
        if (field.type === 'boolean') {
          config[field.key] = raw === true
          continue
        }
        if (field.type === 'number') {
          // 空值不传，交给 Host 用默认值；其余转 number。
          if (raw === '' || raw === undefined || raw === null || Number.isNaN(Number(raw))) continue
          config[field.key] = Number(raw)
          continue
        }
        const text = raw === undefined || raw === null ? '' : String(raw)
        if (field.type === 'secret') {
          // 空字符串 = 保留原值；显式清除时传空串 + clearSecrets。
          if (clearSecrets.indexOf(field.key) !== -1) {
            config[field.key] = ''
          } else if (text !== '') {
            config[field.key] = text
          }
          continue
        }
        config[field.key] = text
      }
      const draft = {
        kind: String(form.kind || (kind && kind.id) || ''),
        name: String(form.name || '').trim(),
        note: String(form.note || '').trim(),
        enabled: form.enabled !== false,
        config,
      }
      if (form.mode === 'edit' && form.id) draft.id = form.id
      // 只有用户显式点「清除密码」的 secret 才进 clearSecrets。
      const cleared = clearSecrets.filter((key) => fields.some((field) => field && field.key === key && field.type === 'secret'))
      if (cleared.length) draft.clearSecrets = cleared
      return draft
    }

    // ───────────────────────── 样式（只用 --dsw-alias-* token） ─────────────────────────

    const STYLE_TEXT = `
      .ie-root { display:flex; flex-direction:column; height:100%; min-height:0; color:var(--dsw-alias-label-primary); font-size:13px; }
      .ie-head { display:flex; align-items:center; gap:8px; padding:10px 12px 8px; border-bottom:1px solid var(--dsw-alias-border-l1); }
      .ie-head-title { font-size:13px; font-weight:600; flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .ie-dot { width:7px; height:7px; border-radius:50%; flex:none; }
      .ie-body { flex:1; min-height:0; overflow:auto; padding:8px 12px 12px; display:flex; flex-direction:column; gap:10px; }
      .ie-group { display:flex; flex-direction:column; gap:6px; }
      .ie-label-row { display:flex; align-items:center; gap:6px; }
      .ie-label-row .ie-label { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .ie-label { font-size:11px; font-weight:600; letter-spacing:.04em; color:var(--dsw-alias-label-secondary); text-transform:uppercase; }
      .ie-hint { font-size:11px; color:var(--dsw-alias-label-secondary); line-height:1.5; }
      .ie-icon-btn { display:inline-flex; align-items:center; justify-content:center; height:24px; min-width:24px; padding:0 6px; border-radius:6px; border:1px solid transparent; background:transparent; color:var(--dsw-alias-label-secondary); font-size:12px; cursor:pointer; flex:none; }
      .ie-icon-btn:hover { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
      .ie-icon-btn:disabled { opacity:.45; cursor:default; }
      .ie-btn { flex:1; padding:6px 10px; border-radius:7px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); font-size:12px; font-weight:500; cursor:pointer; }
      .ie-btn:hover { border-color:var(--dsw-alias-border-l2); }
      .ie-btn[data-primary='true'] { background:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); color:#fff; }
      .ie-btn[data-danger='true'] { color:var(--dsw-alias-state-error-primary); border-color:var(--dsw-alias-state-error-primary); }
      .ie-btn:disabled { opacity:.5; cursor:default; }
      .ie-body .ie-btn { flex:none; padding:5px 10px; }
      .ie-actions { display:flex; gap:6px; }
      .ie-chips { display:flex; flex-wrap:wrap; gap:5px; }
      .ie-chip { display:inline-flex; align-items:center; gap:5px; padding:3px 9px; border-radius:999px; border:1px solid var(--dsw-alias-border-l1); background:transparent; color:var(--dsw-alias-label-secondary); font-size:12px; cursor:pointer; line-height:18px; }
      .ie-chip:hover { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
      .ie-chip[data-active='true'] { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); background:var(--dsw-alias-bg-layer-2); }
      .ie-chip-count { font-size:10.5px; opacity:.75; }
      .ie-session { border:1px solid var(--dsw-alias-border-l1); border-radius:8px; padding:8px; background:var(--dsw-alias-bg-layer-1); display:flex; flex-direction:column; gap:6px; }
      .ie-session-chips { display:flex; flex-wrap:wrap; gap:5px; }
      .ie-session-chip { display:inline-flex; align-items:center; gap:2px; padding:2px 4px 2px 8px; border-radius:999px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); font-size:11.5px; max-width:100%; }
      .ie-session-chip-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .ie-session-chip-x { display:inline-flex; align-items:center; justify-content:center; width:16px; height:16px; padding:0; border:none; border-radius:999px; background:transparent; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:1; cursor:pointer; }
      .ie-session-chip-x:hover { background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); }
      .ie-session-chip-x:disabled { opacity:.45; cursor:default; }
      .ie-list { display:flex; flex-direction:column; gap:4px; }
      .ie-row { display:flex; align-items:center; gap:8px; padding:7px 8px; border-radius:8px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-1); }
      .ie-row:hover { background:var(--dsw-alias-bg-layer-2); }
      .ie-row[data-disabled='true'] { opacity:.55; }
      .ie-check { width:14px; height:14px; flex:none; accent-color:var(--dsw-alias-brand-primary); cursor:pointer; }
      .ie-row-main { flex:1; min-width:0; display:flex; flex-direction:column; gap:2px; }
      .ie-row-line { display:flex; align-items:center; gap:6px; min-width:0; }
      .ie-row-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12.5px; font-weight:500; }
      .ie-kind { flex:none; padding:1px 5px; border-radius:4px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-size:10.5px; }
      .ie-row-sub { display:flex; align-items:center; gap:2px; min-width:0; color:var(--dsw-alias-label-secondary); font-size:11px; }
      .ie-row-sub > span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .ie-empty { padding:12px 10px; text-align:center; color:var(--dsw-alias-label-secondary); font-size:12px; }
      .ie-form { border:1px solid var(--dsw-alias-border-l2); border-radius:8px; padding:10px; background:var(--dsw-alias-bg-layer-1); display:flex; flex-direction:column; gap:8px; }
      .ie-form-head { font-size:12.5px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .ie-form-grid { display:flex; flex-direction:column; gap:8px; }
      .ie-field { display:flex; flex-direction:column; gap:3px; min-width:0; }
      .ie-field-label { display:flex; align-items:center; gap:4px; color:var(--dsw-alias-label-secondary); font-size:11.5px; }
      .ie-req { color:var(--dsw-alias-state-error-primary); }
      .ie-two-col { display:flex; align-items:center; gap:8px; min-width:0; }
      .ie-two-col > .ie-field { flex:1; min-width:0; }
      .ie-two-col > .ie-field-label { flex:1; min-width:0; }
      .ie-input { width:100%; box-sizing:border-box; height:26px; padding:0 8px; border-radius:6px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); font-size:12px; outline:none; }
      .ie-input:focus { border-color:var(--dsw-alias-brand-primary); }
      .ie-switch { position:relative; width:34px; height:20px; flex:none; padding:0; border-radius:999px; border:1px solid var(--dsw-alias-border-l1); background:var(--dsw-alias-bg-layer-2); cursor:pointer; transition:background .15s; }
      .ie-switch[data-on='true'] { background:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); }
      .ie-switch-thumb { position:absolute; top:2px; left:2px; width:14px; height:14px; border-radius:50%; background:#fff; transition:transform .15s; }
      .ie-switch[data-on='true'] .ie-switch-thumb { transform:translateX(14px); }
      .ie-form-error { color:var(--dsw-alias-state-error-primary); font-size:11.5px; line-height:1.5; }
      .ie-test-ok { color:var(--dsw-alias-state-success-primary); font-size:11.5px; line-height:1.5; }
      .ie-test-fail { color:var(--dsw-alias-state-error-primary); font-size:11.5px; line-height:1.5; }
      .ie-notice { font-size:11.5px; color:var(--dsw-alias-label-secondary); min-height:16px; line-height:1.5; }
      .ie-error { border:1px solid var(--dsw-alias-state-error-primary); border-radius:8px; padding:10px; font-size:12px; color:var(--dsw-alias-state-error-primary); display:flex; flex-direction:column; gap:8px; }
      .ie-open-btn { display:inline-flex; align-items:center; gap:5px; height:26px; padding:0 9px; border-radius:6px; border:1px solid var(--dsw-alias-border-l1); background:transparent; color:var(--dsw-alias-label-secondary); font-size:12px; cursor:pointer; }
      .ie-open-btn:hover { background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
    `

    // ───────────────────────── 面板主体 ─────────────────────────

    /** 右栏标签页主体。所有 props 都按可选处理，拿不到不能崩。 */
    function IntegrationEnvTab(props) {
      const safeProps = props && typeof props === 'object' ? props : {}
      const sessionId = typeof safeProps.sessionId === 'string' ? safeProps.sessionId : ''
      const useInput = safeProps.useInput
      const inputActions = safeProps.inputActions
      const useTabInfo = safeProps.useTabInfo

      // 框架提供的 tab 信息钩子；缺失时当作可见，保证不会因为它而崩。
      const tabInfo = typeof useTabInfo === 'function' ? useTabInfo() : null
      const visible = tabInfo && tabInfo.tab ? tabInfo.tab.visible !== false : true

      // 输入框草稿：编辑器拒绝插入时回退为整段替换。
      const draft = typeof useInput === 'function' ? useInput((state) => (state ? state.draft : '')) : ''

      const prefs = React.useRef(loadPrefs())
      const mountedAbort = React.useRef(null)
      const lastVisible = React.useRef(visible)

      const [catalog, setCatalog] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [error, setError] = React.useState(null)
      const [refreshTick, setRefreshTick] = React.useState(0)
      const [kindFilter, setKindFilter] = React.useState(
        prefs.current && typeof prefs.current.kindFilter === 'string' ? prefs.current.kindFilter : 'all',
      )
      const [form, setForm] = React.useState(null)
      const [formError, setFormError] = React.useState('')
      const [formTest, setFormTest] = React.useState(null)
      const [deleteArmed, setDeleteArmed] = React.useState(false)
      const [busy, setBusy] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [testResults, setTestResults] = React.useState({})

      // 组件级 AbortController：卸载时中断所有进行中的请求。
      React.useEffect(() => {
        const controller = new AbortController()
        mountedAbort.current = controller
        return () => {
          mountedAbort.current = null
          controller.abort()
        }
      }, [])

      // 挂载 + 每次刷新 tick 拉一次 catalog。
      React.useEffect(() => {
        const controller = new AbortController()
        let alive = true
        setLoading(true)
        setError(null)
        callApi('catalog', sessionId ? { sessionId } : {}, controller.signal)
          .then((value) => {
            if (!alive) return
            setCatalog(value)
            setLoading(false)
          })
          .catch((failure) => {
            if (!alive || isAbort(failure)) return
            setError(errorMessage(failure))
            setLoading(false)
          })
        return () => {
          alive = false
          controller.abort()
        }
      }, [refreshTick, sessionId])

      // 切到本标签（不可见 → 可见）时刷新一次。
      React.useEffect(() => {
        const wasVisible = lastVisible.current
        lastVisible.current = visible
        if (visible && !wasVisible) setRefreshTick((tick) => tick + 1)
      }, [visible])

      // 只持久化筛选条件。
      React.useEffect(() => {
        savePrefs({ kindFilter })
      }, [kindFilter])

      // 上次筛选的 kind 被删掉后回到「全部」。
      React.useEffect(() => {
        if (!catalog) return
        const list = Array.isArray(catalog.kinds) ? catalog.kinds : []
        if (kindFilter !== 'all' && !list.some((item) => item && item.id === kindFilter)) setKindFilter('all')
      }, [catalog, kindFilter])

      const kinds = catalog && Array.isArray(catalog.kinds) ? catalog.kinds : []
      const instances = catalog && Array.isArray(catalog.instances) ? catalog.instances : []
      const storage = (catalog && catalog.storage) || {}
      const session = (catalog && catalog.session) || {}
      const stats = (catalog && catalog.stats) || {}
      const byKind = stats && stats.byKind && typeof stats.byKind === 'object' ? stats.byKind : {}
      const activeIds = Array.isArray(session.activeIds) ? session.activeIds : []
      const storageWritable = storage.writable !== false
      const sessionIdValue = sessionId || (typeof session.id === 'string' ? session.id : '')

      function kindById(id) {
        return kinds.find((item) => item && item.id === id) || null
      }

      function instanceById(id) {
        return instances.find((item) => item && item.id === id) || null
      }

      const activeInstances = activeIds.map((id) => instanceById(id)).filter(Boolean)
      const visibleInstances = kindFilter === 'all' ? instances : instances.filter((item) => item && item.kind === kindFilter)

      const filterChips = [{ id: 'all', label: '全部', count: instances.length }].concat(
        kinds.map((item) => {
          const counted = typeof byKind[item.id] === 'number' ? byKind[item.id] : instances.filter((one) => one.kind === item.id).length
          return { id: item.id, label: item.label || item.id, count: counted }
        }),
      )

      /** 统一取请求信号；卸载后为 undefined，交给 fetch 自己处理。 */
      function actionSignal() {
        return mountedAbort.current ? mountedAbort.current.signal : undefined
      }

      /** 把 session.setActive / session.toggle 的结果合并回 catalog。 */
      function applySession(sessionValue) {
        if (!sessionValue || typeof sessionValue !== 'object') return
        const ids = Array.isArray(sessionValue.activeIds) ? sessionValue.activeIds : []
        setCatalog((prev) => {
          if (!prev) return prev
          return {
            ...prev,
            session: { ...(prev.session || {}), ...sessionValue },
            instances: (prev.instances || []).map((item) => ({ ...item, activeForSession: ids.indexOf(item.id) !== -1 })),
          }
        })
      }

      function handleRefresh() {
        if (busy) return
        setRefreshTick((tick) => tick + 1)
      }

      /** 勾选框 = 本会话启用；调 session.toggle。 */
      async function handleToggle(instance) {
        if (!instance || busy) return
        if (!sessionIdValue) {
          setNotice('当前拿不到会话 id，无法保存本会话的启用选择（请在实际会话里打开这个面板）')
          return
        }
        const target = activeIds.indexOf(instance.id) === -1
        setBusy(`toggle:${instance.id}`)
        try {
          const value = await callApi(
            'session.toggle',
            { sessionId: sessionIdValue, id: instance.id, active: target },
            actionSignal(),
          )
          applySession(value && value.session)
          setNotice(`${target ? '已启用' : '已停用'}「${instance.name}」`)
        } catch (failure) {
          if (!isAbort(failure)) setNotice(`切换失败：${errorMessage(failure)}`)
        } finally {
          setBusy('')
        }
      }

      /** 清空本会话启用（不影响 Host 的默认启用）。 */
      async function handleClear() {
        if (busy) return
        if (!sessionIdValue) {
          setNotice('当前拿不到会话 id，无法修改本会话启用')
          return
        }
        setBusy('clear')
        try {
          const value = await callApi('session.setActive', { sessionId: sessionIdValue, ids: [] }, actionSignal())
          applySession(value && value.session)
          setNotice('已清空本会话启用')
        } catch (failure) {
          if (!isAbort(failure)) setNotice(`清空失败：${errorMessage(failure)}`)
        } finally {
          setBusy('')
        }
      }

      /** 插入上下文：prompt.preview 的文本写进输入框，失败按 log-context 的方式回退 setDraft。 */
      async function handleInsert() {
        if (busy) return
        if (!inputActions) {
          setNotice('当前没有可写入的输入框')
          return
        }
        setBusy('insert')
        try {
          let text = ''
          if (sessionIdValue) {
            const value = await callApi('prompt.preview', { sessionId: sessionIdValue }, actionSignal())
            if (value && typeof value.text === 'string') text = value.text
          }
          if (!text && session && typeof session.promptText === 'string') text = session.promptText
          if (!text) throw new Error('Host 没有返回可插入的上下文内容')
          try {
            const span = inputActions.captureInsertion()
            if (inputActions.insertText(text, span)) {
              setNotice('已插入到输入框，补一句问题即可发送')
              return
            }
          } catch {
            /* 落到下面的回退路径 */
          }
          inputActions.setDraft((draft ? draft + '\n' : '') + text)
          setNotice('已写入输入框')
        } catch (failure) {
          if (isAbort(failure)) return
          // 接口失败时至少用 catalog 里已有的提示块，不让用户白点一次。
          const fallbackText = session && typeof session.promptText === 'string' ? session.promptText : ''
          if (fallbackText) {
            try {
              inputActions.setDraft((draft ? draft + '\n' : '') + fallbackText)
              setNotice(`prompt.preview 调用失败（${errorMessage(failure)}），已用面板里的上下文写入输入框`)
              return
            } catch (writeFailure) {
              setNotice(`写入失败：${errorMessage(writeFailure)}`)
              return
            }
          }
          setNotice(`插入失败：${errorMessage(failure)}`)
        } finally {
          setBusy('')
        }
      }

      /** 打开新增表单。 */
      function openCreate() {
        const fallback = kindFilter !== 'all' ? kindById(kindFilter) : kinds[0]
        if (!fallback) {
          setNotice('Host 没有返回可用的实例类型（kinds），先刷新试试')
          return
        }
        setForm({
          mode: 'create',
          id: '',
          kind: fallback.id,
          name: '',
          note: '',
          enabled: true,
          config: defaultConfigForKind(fallback),
          secrets: {},
          clearSecrets: [],
        })
        setFormError('')
        setFormTest(null)
        setDeleteArmed(false)
        setNotice('')
      }

      /** 打开编辑表单。 */
      function openEdit(instance) {
        const kind = kindById(instance.kind)
        setForm({
          mode: 'edit',
          id: instance.id,
          kind: instance.kind,
          name: instance.name || '',
          note: instance.note || '',
          enabled: instance.enabled !== false,
          config: configForInstance(kind, instance),
          secrets: instance.secrets && typeof instance.secrets === 'object' ? { ...instance.secrets } : {},
          clearSecrets: [],
        })
        setFormError('')
        setFormTest(null)
        setDeleteArmed(false)
        setNotice('')
      }

      function closeForm() {
        setForm(null)
        setFormError('')
        setFormTest(null)
        setDeleteArmed(false)
      }

      /** 表单顶层字段（名称 / 备注 / 启用）。 */
      function updateForm(patch) {
        setForm((prev) => (prev ? { ...prev, ...patch } : prev))
        setFormError('')
        setFormTest(null)
        setDeleteArmed(false)
      }

      /** 动态字段值变化：保留原始输入（number 在提交时再转）。 */
      function setFieldValue(key, value) {
        setForm((prev) => (prev ? { ...prev, config: { ...(prev.config || {}), [key]: value } } : prev))
        setFormError('')
        setFormTest(null)
      }

      /** 显式标记清除某个 secret（再点一次取消）。 */
      function toggleClearSecret(key) {
        setForm((prev) => {
          if (!prev) return prev
          const list = Array.isArray(prev.clearSecrets) ? prev.clearSecrets.slice() : []
          const index = list.indexOf(key)
          if (index >= 0) list.splice(index, 1)
          else list.push(key)
          return { ...prev, clearSecrets: list, config: { ...(prev.config || {}), [key]: '' } }
        })
        setFormError('')
        setFormTest(null)
      }

      /** 新增时切换 kind：整份 config 换成新 kind 的默认值。 */
      function handleKindChange(kindIdValue) {
        const kind = kindById(kindIdValue)
        setForm((prev) =>
          prev ? { ...prev, kind: kindIdValue, config: defaultConfigForKind(kind), secrets: {}, clearSecrets: [] } : prev,
        )
        setFormError('')
        setFormTest(null)
      }

      /** 保存：新增 / 整体替换。 */
      async function handleSave() {
        if (!form || busy) return
        const kind = kindById(form.kind)
        if (!kind) {
          setFormError('请选择实例类型')
          return
        }
        const instanceDraft = buildDraftFromForm(form, kind)
        if (!instanceDraft.name) {
          setFormError('请填写名称：模型和其它工具都用它来引用这个实例')
          return
        }
        setBusy('save')
        setFormError('')
        try {
          const payload = Object.assign({}, sessionIdValue ? { sessionId: sessionIdValue } : {}, { instance: instanceDraft })
          const value = await callApi('instance.save', payload, actionSignal())
          const saved = value && value.instance ? value.instance : null
          closeForm()
          setNotice(saved ? `已保存「${saved.name}」` : '已保存')
          setRefreshTick((tick) => tick + 1)
        } catch (failure) {
          if (!isAbort(failure)) setFormError(errorMessage(failure))
        } finally {
          setBusy('')
        }
      }

      /** 表单内试连：未保存用 draft（编辑态带上 id，Host 可复用已存 secret）。 */
      async function handleTestForm() {
        if (!form || busy) return
        const kind = kindById(form.kind)
        if (!kind) {
          setFormError('请选择实例类型')
          return
        }
        setBusy('test-form')
        setFormTest(null)
        setFormError('')
        try {
          const value = await callApi('instance.test', { draft: buildDraftFromForm(form, kind) }, actionSignal())
          if (value && value.ok) {
            const latency = typeof value.latencyMs === 'number' ? ` · ${value.latencyMs}ms` : ''
            const detail = value.detail ? ` · ${value.detail}` : ''
            setFormTest({ ok: true, text: `连接成功${latency}${detail}` })
          } else {
            setFormTest({ ok: false, text: value && value.error ? value.error : '连接失败（Host 没有给出原因）' })
          }
        } catch (failure) {
          if (!isAbort(failure)) setFormTest({ ok: false, text: errorMessage(failure) })
        } finally {
          setBusy('')
        }
      }

      /** 删除：第一次点击只进入确认态，第二次才真的删。 */
      async function handleDelete() {
        if (!form || busy) return
        if (form.mode !== 'edit' || !form.id) return
        if (!deleteArmed) {
          setDeleteArmed(true)
          setFormError('删除不可恢复：再点一次「确认删除」才会真正删除')
          return
        }
        setBusy('delete')
        setFormError('')
        try {
          const name = form.name || form.id
          await callApi('instance.delete', { id: form.id }, actionSignal())
          closeForm()
          setNotice(`已删除「${name}」`)
          setRefreshTick((tick) => tick + 1)
        } catch (failure) {
          if (!isAbort(failure)) setFormError(errorMessage(failure))
        } finally {
          setBusy('')
        }
      }

      /** 实例行上的连通测试。 */
      async function handleTest(instance) {
        if (!instance || busy) return
        setBusy(`test:${instance.id}`)
        try {
          const value = await callApi('instance.test', { id: instance.id }, actionSignal())
          if (value && typeof value === 'object') {
            setTestResults((prev) => ({ ...prev, [instance.id]: value }))
            setNotice(`「${instance.name}」${testSummary(value)}`)
          } else {
            setTestResults((prev) => ({ ...prev, [instance.id]: { ok: false, error: 'Host 返回了空结果' } }))
            setNotice(`「${instance.name}」测试失败：Host 返回了空结果`)
          }
        } catch (failure) {
          if (!isAbort(failure)) {
            setTestResults((prev) => ({ ...prev, [instance.id]: { ok: false, error: errorMessage(failure) } }))
            setNotice(`「${instance.name}」测试失败：${errorMessage(failure)}`)
          }
        } finally {
          setBusy('')
        }
      }

      /** 一个实例行：勾选框 + 名称/类型/摘要/备注 + 测试/编辑。 */
      function renderInstanceRow(instance) {
        const active = activeIds.indexOf(instance.id) !== -1
        const result = testResults[instance.id] || null
        const testing = busy === `test:${instance.id}`
        return h(
          'div',
          { key: instance.id, className: 'ie-row', 'data-disabled': instance.enabled === false ? 'true' : 'false' },
          h('input', {
            type: 'checkbox',
            className: 'ie-check',
            checked: active,
            disabled: busy !== '',
            'aria-label': `本会话启用「${instance.name}」`,
            title: active ? '本会话已启用，取消勾选可移除' : '勾选后本会话启用该实例',
            onChange: () => handleToggle(instance),
          }),
          h(
            'div',
            { className: 'ie-row-main' },
            h(
              'div',
              { className: 'ie-row-line' },
              h('span', { className: 'ie-row-name', title: instance.name }, instance.name),
              h('span', { className: 'ie-kind' }, instance.kindLabel || instance.kind),
              instance.enabled === false ? h('span', { className: 'ie-kind' }, '已停用') : null,
            ),
            h(
              'div',
              { className: 'ie-row-sub' },
              h('span', { title: instance.summary || '' }, instance.summary || '（无摘要）'),
              instance.note ? h('span', { title: instance.note }, ` · ${instance.note}`) : null,
            ),
          ),
          result
            ? h('span', {
                className: 'ie-dot',
                style: {
                  background: result.ok
                    ? 'var(--dsw-alias-state-success-primary)'
                    : 'var(--dsw-alias-state-error-primary)',
                },
                title: testSummary(result),
              })
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'ie-icon-btn',
              disabled: busy !== '',
              title: '测试这个实例的连通性',
              onClick: () => handleTest(instance),
            },
            testing ? '测试中…' : '测试',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'ie-icon-btn',
              disabled: busy !== '',
              title: `编辑「${instance.name}」`,
              onClick: () => openEdit(instance),
            },
            '编辑',
          ),
        )
      }

      /** 按 kind.fields 动态渲染一个字段。 */
      function renderField(field) {
        if (!field || typeof field.key !== 'string') return null
        const value = form.config ? form.config[field.key] : undefined
        const labelNode = h(
          'span',
          { className: 'ie-field-label' },
          field.label || field.key,
          field.required ? h('span', { className: 'ie-req' }, '*') : null,
        )
        if (field.type === 'boolean') {
          const on = value === true
          return h(
            'div',
            { className: 'ie-field', key: field.key },
            h(
              'div',
              { className: 'ie-two-col' },
              labelNode,
              h(
                'button',
                {
                  type: 'button',
                  className: 'ie-switch',
                  role: 'switch',
                  'aria-checked': on,
                  'aria-label': field.label || field.key,
                  'data-on': on ? 'true' : 'false',
                  title: field.help || '',
                  onClick: () => setFieldValue(field.key, !on),
                },
                h('span', { className: 'ie-switch-thumb' }),
              ),
            ),
            field.help ? h('span', { className: 'ie-hint' }, field.help) : null,
          )
        }
        const isSecret = field.type === 'secret'
        const secretSet = Boolean(form.secrets && form.secrets[field.key])
        const clearArmed = Array.isArray(form.clearSecrets) && form.clearSecrets.indexOf(field.key) !== -1
        let control
        if (field.type === 'select') {
          const options = Array.isArray(field.options) ? field.options : []
          control = h(
            'select',
            {
              className: 'ie-input',
              value: value === undefined || value === null ? '' : String(value),
              onChange: (event) => setFieldValue(field.key, event.target.value),
            },
            options.map((option) =>
              h('option', { key: String(option.value), value: String(option.value) }, String(option.label === undefined ? option.value : option.label)),
            ),
          )
        } else if (field.type === 'number') {
          control = h('input', {
            className: 'ie-input',
            type: 'number',
            value: value === undefined || value === null ? '' : String(value),
            min: field.min === undefined ? undefined : field.min,
            max: field.max === undefined ? undefined : field.max,
            placeholder: field.placeholder || '',
            onChange: (event) => setFieldValue(field.key, event.target.value),
          })
        } else {
          control = h('input', {
            className: 'ie-input',
            type: isSecret ? 'password' : 'text',
            autoComplete: isSecret ? 'new-password' : undefined,
            value: value === undefined || value === null ? '' : String(value),
            placeholder: isSecret
              ? clearArmed
                ? '标记清除，保存后生效'
                : secretSet
                  ? '已设置（留空保持不变）'
                  : field.placeholder || ''
              : field.placeholder || '',
            onChange: (event) => setFieldValue(field.key, event.target.value),
          })
        }
        return h(
          'div',
          { className: 'ie-field', key: field.key },
          h(
            'div',
            { className: 'ie-two-col' },
            labelNode,
            isSecret
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'ie-icon-btn',
                    title: secretSet ? '保存时清除已保存的值' : '当前没有已保存的值',
                    disabled: busy !== '',
                    onClick: () => toggleClearSecret(field.key),
                  },
                  clearArmed ? '取消清除' : '清除密码',
                )
              : null,
          ),
          control,
          field.help ? h('span', { className: 'ie-hint' }, field.help) : null,
        )
      }

      /** 内联新增 / 编辑表单。 */
      function renderForm() {
        if (!form) return null
        const kind = kindById(form.kind)
        const fields = kind && Array.isArray(kind.fields) ? kind.fields : []
        return h(
          'div',
          { className: 'ie-form', key: 'form' },
          h('div', { className: 'ie-form-head' }, form.mode === 'edit' ? `编辑「${form.name || form.id}」` : '新增实例'),
          h(
            'div',
            { className: 'ie-field' },
            h('span', { className: 'ie-field-label' }, '名称', h('span', { className: 'ie-req' }, '*')),
            h('input', {
              className: 'ie-input',
              value: form.name,
              placeholder: '例如：示例库',
              onChange: (event) => updateForm({ name: event.target.value }),
            }),
          ),
          h(
            'div',
            { className: 'ie-field' },
            h('span', { className: 'ie-field-label' }, '备注'),
            h('input', {
              className: 'ie-input',
              value: form.note,
              placeholder: '可选，例如：demo_db',
              onChange: (event) => updateForm({ note: event.target.value }),
            }),
          ),
          h(
            'div',
            { className: 'ie-two-col' },
            h(
              'div',
              { className: 'ie-field' },
              h('span', { className: 'ie-field-label' }, '类型'),
              form.mode === 'edit'
                ? h('span', { className: 'ie-kind', style: { alignSelf: 'flex-start' } }, kind ? kind.label || kind.id : form.kind)
                : h(
                    'select',
                    {
                      className: 'ie-input',
                      value: form.kind,
                      onChange: (event) => handleKindChange(event.target.value),
                    },
                    kinds.map((item) => h('option', { key: item.id, value: item.id }, item.label || item.id)),
                  ),
              kind && kind.connectable === false ? h('span', { className: 'ie-hint' }, '该类型 v1 只做配置与端口连通测试') : null,
            ),
            h(
              'div',
              { className: 'ie-field' },
              h('span', { className: 'ie-field-label' }, '启用'),
              h(
                'button',
                {
                  type: 'button',
                  className: 'ie-switch',
                  role: 'switch',
                  'aria-checked': form.enabled !== false,
                  'aria-label': '实例启用',
                  'data-on': form.enabled !== false ? 'true' : 'false',
                  title: '停用后不会出现在工具和提示块里',
                  onClick: () => updateForm({ enabled: form.enabled === false }),
                },
                h('span', { className: 'ie-switch-thumb' }),
              ),
            ),
          ),
          fields.length === 0
            ? h('div', { className: 'ie-hint' }, '该类型没有可配置字段')
            : h('div', { className: 'ie-form-grid' }, fields.map((field) => renderField(field))),
          formError ? h('span', { className: 'ie-form-error' }, formError) : null,
          formTest ? h('span', { className: formTest.ok ? 'ie-test-ok' : 'ie-test-fail' }, formTest.text) : null,
          h(
            'div',
            { className: 'ie-actions' },
            h(
              'button',
              { type: 'button', className: 'ie-btn', 'data-primary': 'true', disabled: busy !== '', onClick: handleSave },
              busy === 'save' ? '保存中…' : '保存',
            ),
            h('button', { type: 'button', className: 'ie-btn', disabled: busy !== '', onClick: closeForm }, '取消'),
          ),
          h(
            'div',
            { className: 'ie-actions' },
            h(
              'button',
              { type: 'button', className: 'ie-btn', disabled: busy !== '', onClick: handleTestForm },
              busy === 'test-form' ? '测试中…' : '测试连接',
            ),
            form.mode === 'edit'
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'ie-btn',
                    'data-danger': 'true',
                    disabled: busy !== '',
                    onClick: handleDelete,
                  },
                  busy === 'delete' ? '删除中…' : deleteArmed ? '确认删除' : '删除',
                )
              : null,
          ),
        )
      }

      return h(
        'div',
        { className: 'ie-root' },
        h('style', null, STYLE_TEXT),
        h(
          'div',
          { className: 'ie-head' },
          h('span', {
            className: 'ie-dot',
            style: {
              background: !catalog
                ? 'var(--dsw-alias-state-idle-primary)'
                : storageWritable
                  ? 'var(--dsw-alias-state-success-primary)'
                  : 'var(--dsw-alias-state-error-primary)',
            },
            title: !catalog
              ? '正在读取存储状态'
              : storageWritable
                ? `数据文件可写${storage.file ? `：${storage.file}` : ''}`
                : `数据文件不可写${storage.error ? `：${storage.error}` : storage.file ? `：${storage.file}` : ''}`,
          }),
          h('span', { className: 'ie-head-title' }, '集成环境'),
          h(
            'button',
            {
              type: 'button',
              className: 'ie-icon-btn',
              title: '刷新实例列表与存储状态',
              disabled: loading || busy !== '',
              onClick: handleRefresh,
            },
            loading ? '刷新中' : '刷新',
          ),
        ),
        h(
          'div',
          { className: 'ie-body' },
          error
            ? h(
                'div',
                { className: 'ie-error' },
                h('span', null, error),
                h('span', { className: 'ie-hint' }, '请确认 Host 半已随插件启用；改完配置后再重试一次。'),
                h('button', { type: 'button', className: 'ie-btn', onClick: handleRefresh }, '重试'),
              )
            : null,
          !catalog && loading ? h('div', { className: 'ie-empty' }, '正在读取集成环境配置…') : null,
          catalog
            ? [
                // 本会话启用
                h(
                  'div',
                  { className: 'ie-group', key: 'session' },
                  h(
                    'div',
                    { className: 'ie-label-row' },
                    h('span', { className: 'ie-label' }, `本会话启用（${activeIds.length}）`),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'ie-icon-btn',
                        disabled: busy !== '',
                        title: '把 Host 生成的【集成环境】提示块插入输入框',
                        onClick: handleInsert,
                      },
                      busy === 'insert' ? '插入中…' : '插入上下文',
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'ie-icon-btn',
                        disabled: busy !== '' || activeIds.length === 0,
                        title: '清空本会话的启用选择（不影响默认启用）',
                        onClick: handleClear,
                      },
                      '清空',
                    ),
                  ),
                  h(
                    'div',
                    { className: 'ie-session' },
                    activeInstances.length === 0
                      ? h('div', { className: 'ie-empty' }, '本会话还没有启用实例')
                      : h(
                          'div',
                          { className: 'ie-session-chips' },
                          activeInstances.map((item) =>
                            h(
                              'span',
                              {
                                key: item.id,
                                className: 'ie-session-chip',
                                title: `${item.kindLabel || item.kind} · ${item.summary || ''}`,
                              },
                              h('span', { className: 'ie-session-chip-name' }, item.name),
                              h(
                                'button',
                                {
                                  type: 'button',
                                  className: 'ie-session-chip-x',
                                  title: `从本会话移除「${item.name}」`,
                                  disabled: busy !== '',
                                  onClick: () => handleToggle(item),
                                },
                                '×',
                              ),
                            ),
                          ),
                        ),
                  ),
                  h(
                    'span',
                    { className: 'ie-hint' },
                    '勾选下面的实例，本会话就会用它们；模型通过 integration_env_list 读取同一份选择。',
                  ),
                ),
                // 筛选 + 实例列表
                h(
                  'div',
                  { className: 'ie-group', key: 'instances' },
                  h(
                    'div',
                    { className: 'ie-label-row' },
                    h('span', { className: 'ie-label' }, `实例（${visibleInstances.length}）`),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'ie-icon-btn',
                        disabled: busy !== '' || kinds.length === 0,
                        title: '新增一个实例',
                        onClick: openCreate,
                      },
                      '新增实例',
                    ),
                  ),
                  h(
                    'div',
                    { className: 'ie-chips' },
                    filterChips.map((chip) =>
                      h(
                        'button',
                        {
                          key: chip.id,
                          type: 'button',
                          className: 'ie-chip',
                          'data-active': kindFilter === chip.id ? 'true' : 'false',
                          onClick: () => setKindFilter(chip.id),
                        },
                        h('span', null, chip.label),
                        h('span', { className: 'ie-chip-count' }, String(chip.count)),
                      ),
                    ),
                  ),
                  visibleInstances.length === 0
                    ? h(
                        'div',
                        { className: 'ie-empty' },
                        instances.length === 0 ? '还没有配置实例，点「新增实例」开始' : '这个类型下还没有实例',
                      )
                    : h('div', { className: 'ie-list' }, visibleInstances.map((item) => renderInstanceRow(item))),
                ),
                // 内联表单放在列表下方
                renderForm(),
              ]
            : null,
          h('div', { className: 'ie-notice' }, busyText(busy) || notice),
        ),
      )
    }

    // ───────────────────────── 输入框入口按钮 ─────────────────────────

    /** 输入框左侧的入口按钮：打开右栏标签。 */
    function makeOpenButton(sidebarRight) {
      return function OpenIntegrationEnvButton() {
        return h(
          React.Fragment,
          null,
          h('style', null, STYLE_TEXT),
          h(
            'button',
            {
              type: 'button',
              className: 'ie-open-btn',
              title: '打开集成环境面板（配置 Nacos / MySQL / Redis 实例并按会话勾选）',
              onClick: () => {
                try {
                  sidebarRight.openTab(KIND)
                } catch (failure) {
                  console.error('[integration-env] 打开右栏标签失败:', failure)
                }
              },
            },
            '集成环境',
          ),
        )
      }
    }

    return {
      inject: ['slots'],
      // 自检用的纯函数出口；Loader 只读取 inject / apply，忽略其余字段。
      internals: { KIND, IMPL_ID, API_URL, defaultConfigForKind, configForInstance, buildDraftFromForm, testSummary },
      apply(ctx) {
        ctx.inject(['sidebarRightTabs', 'sidebarRight'], (injected) => {
          const tabs = injected.get('sidebarRightTabs')
          const sidebarRight = injected.get('sidebarRight')
          if (!tabs || !sidebarRight) return undefined

          const disposers = []
          disposers.push(
            tabs.register({
              id: IMPL_ID,
              kind: KIND,
              keepMounted: true,
              priority: 'extension',
              title: () => '集成环境',
              guide: [
                {
                  id: 'integration-env',
                  order: 21,
                  title: () => '集成环境',
                  description: () => '在这里管理 Nacos / MySQL / Redis 等实例，并按会话勾选要用的实例',
                },
              ],
            }),
          )
          disposers.push(
            ctx.slots.inject('sidebar.right.pane.tab', () =>
              ctx.slots.register({ name: 'sidebar.right.pane.tab', key: IMPL_ID }, IntegrationEnvTab),
            ),
          )
          disposers.push(
            ctx.slots.inject('conversation.input.left', () =>
              ctx.slots.register(
                { name: 'conversation.input.left', id: 'integration-env', order: 21 },
                makeOpenButton(sidebarRight),
              ),
            ),
          )
          return () => {
            for (const dispose of disposers.reverse()) {
              try {
                dispose()
              } catch (failure) {
                console.error('[integration-env] 释放注册失败:', failure)
              }
            }
          }
        })
      },
    }
  },
})
